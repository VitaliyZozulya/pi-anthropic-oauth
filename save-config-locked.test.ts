// Unit tests for extensions/anthropic-oauth/index.ts — saveConfigLocked.
// T-095 round 3: every key-rotation.json write must go through a read-
// modify-write cycle under an O_EXCL file lock so concurrent pi processes
// cannot clobber each other's pool writes.
//
// Runs via: node --experimental-strip-types --test extensions/anthropic-oauth/save-config-locked.test.ts
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, utimesSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  saveConfigLocked,
  persistWatcherPoolSlot,
  __setKeyRotationPaths,
  __resetKeyRotationPaths,
  __setLockTunables,
  __resetLockTunables,
  __setLockAcquireOverride,
} from "./index.ts";

interface PoolCredential {
  access: string;
  refresh: string;
  expires: number;
}

function makeCred(suffix: string, expiresOffset = 60_000): PoolCredential {
  return {
    access: `access-${suffix}`,
    refresh: `refresh-${suffix}`,
    expires: Date.now() + expiresOffset,
  };
}

function readDisk(configPath: string): PoolCredential[] {
  if (!existsSync(configPath)) return [];
  const raw = JSON.parse(readFileSync(configPath, "utf-8")) as { credentials?: PoolCredential[] };
  return raw.credentials ?? [];
}

function writeDisk(configPath: string, creds: PoolCredential[]): void {
  writeFileSync(configPath, JSON.stringify({ credentials: creds }, null, 2) + "\n", "utf-8");
}

let tmp: string;
let configPath: string;
let lockPath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pi-kr-"));
  configPath = join(tmp, "key-rotation.json");
  lockPath = join(tmp, "key-rotation.lock");
  __setKeyRotationPaths({ config: configPath, lock: lockPath });
  // Fast-fail lock in most tests (overridden where timeouts matter).
  __setLockTunables({ timeoutMs: 2_000, staleMs: 10_000 });
  __setLockAcquireOverride(null);
});

afterEach(() => {
  __resetKeyRotationPaths();
  __resetLockTunables();
  __setLockAcquireOverride(null);
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe("T-095 round 3: saveConfigLocked", () => {
  it("serialises concurrent writes — second mutator sees first mutator's changes on disk", async () => {
    const A = makeCred("A");
    const B = makeCred("B");
    writeDisk(configPath, []);

    const seen: Array<PoolCredential[]> = [];
    const m1 = (onDisk: PoolCredential[]) => {
      seen.push([...onDisk]);
      return [...onDisk, A];
    };
    const m2 = (onDisk: PoolCredential[]) => {
      seen.push([...onDisk]);
      return [...onDisk, B];
    };

    await Promise.all([saveConfigLocked(m1), saveConfigLocked(m2)]);

    // Exactly one of the two mutators saw an empty onDisk; the other saw
    // the first winner's single-entry write.
    const emptyFirst = seen.filter((s) => s.length === 0).length;
    const oneFirst = seen.filter((s) => s.length === 1).length;
    assert.equal(emptyFirst, 1, "exactly one mutator must have seen the empty initial disk state");
    assert.equal(oneFirst, 1, "exactly one mutator must have seen the first winner's write before mutating");

    // Both credentials landed on disk.
    const finalDisk = readDisk(configPath);
    assert.equal(finalDisk.length, 2, "final disk must contain both credentials");
    const refreshes = finalDisk.map((c) => c.refresh).sort();
    assert.deepEqual(refreshes, ["refresh-A", "refresh-B"].sort());
  });

  it("remove-by-refresh is disk-order-safe when in-memory order differs", async () => {
    const A = makeCred("A");
    const B = makeCred("B");
    const C = makeCred("C");
    // Disk order: [A, B, C]
    writeDisk(configPath, [A, B, C]);

    // Caller simulates an in-memory order of [C, B, A] and asks to remove B by refresh.
    await saveConfigLocked((onDisk) => onDisk.filter((c) => c.refresh !== B.refresh));

    const finalDisk = readDisk(configPath);
    assert.equal(finalDisk.length, 2);
    assert.deepEqual(
      finalDisk.map((c) => c.refresh),
      [A.refresh, C.refresh],
      "disk must retain original A,C order with B removed — not index-based splice",
    );
  });

  it("/key-add dedup under race: two parallel adds of the same credential produce exactly one disk entry", async () => {
    const N = makeCred("new");
    writeDisk(configPath, []);

    // Each "call" mirrors the /key-add handler's mutator: dedup-by-refresh against onDisk.
    const addOnce = () =>
      saveConfigLocked((onDisk) => {
        if (onDisk.some((e) => e.refresh === N.refresh)) return onDisk;
        return [...onDisk, N];
      });

    await Promise.all([addOnce(), addOnce()]);

    const finalDisk = readDisk(configPath);
    assert.equal(finalDisk.length, 1, "dedup under race must yield exactly one entry");
    assert.equal(finalDisk[0].refresh, N.refresh);
  });

  it("watcher pool-sync no-ops when oldRefresh is not on disk (foreign process already advanced)", async () => {
    const A_old = makeCred("A-old");
    const A_new = makeCred("A-new");
    const B_foreign = makeCred("B-foreign");
    // Simulate: a foreign process already rewrote A's slot with a newer
    // refresh token that our in-memory state does not yet know about.
    // On-disk we have only [B_foreign] — our A_old refresh is gone.
    writeDisk(configPath, [B_foreign]);

    const warnSpy = mock.method(console, "warn", () => {});
    try {
      const outcome = await persistWatcherPoolSlot(A_old.refresh, A_new);
      assert.equal(outcome, "no-op-foreign-newer");

      const finalDisk = readDisk(configPath);
      assert.equal(finalDisk.length, 1);
      assert.equal(finalDisk[0].refresh, B_foreign.refresh, "foreign entry must be preserved untouched");

      const warned = warnSpy.mock.calls.some((c) => {
        const msg = c.arguments[0];
        return typeof msg === "string" && msg.includes("watcher pool sync") && msg.includes("no-op");
      });
      assert.ok(warned, "expected foreign-newer warning to be logged");
    } finally {
      warnSpy.mock.restore();
    }
  });

  it("falls through to unlocked saveConfig with a warning when lock acquisition fails", async () => {
    writeDisk(configPath, []);
    const N = makeCred("fallback");

    // Force acquire to reject immediately so saveConfigLocked must take
    // the fallback branch. This is a faithful simulation of the timeout
    // path without actually sleeping 5+ seconds.
    __setLockAcquireOverride(async () => {
      throw new Error("simulated lock acquisition timeout");
    });

    const warnSpy = mock.method(console, "warn", () => {});
    try {
      await saveConfigLocked((onDisk) => [...onDisk, N]);

      const finalDisk = readDisk(configPath);
      assert.equal(finalDisk.length, 1, "fallback path must still persist the write");
      assert.equal(finalDisk[0].refresh, N.refresh);

      const warned = warnSpy.mock.calls.some((c) => {
        const msg = c.arguments[0];
        return typeof msg === "string" && msg.includes("lock failed") && msg.includes("unlocked save");
      });
      assert.ok(warned, "expected lock-failure fallback warning to be logged");
    } finally {
      warnSpy.mock.restore();
    }
  });

  it("reclaims a stale lock (mtime > staleMs) and completes the write", async () => {
    writeDisk(configPath, []);
    const N = makeCred("after-stale");

    // Seed a stale lock file on disk: mtime 20 seconds in the past.
    writeFileSync(lockPath, "stale", "utf-8");
    const pastSec = Math.floor(Date.now() / 1000) - 20;
    utimesSync(lockPath, pastSec, pastSec);
    // Sanity check — the staleness check uses mtimeMs.
    const preStat = statSync(lockPath);
    assert.ok(Date.now() - preStat.mtimeMs > 10_000, "seeded lock must be older than staleMs");

    await saveConfigLocked((onDisk) => [...onDisk, N]);

    const finalDisk = readDisk(configPath);
    assert.equal(finalDisk.length, 1);
    assert.equal(finalDisk[0].refresh, N.refresh, "write must succeed after stale-lock reclamation");
    assert.equal(existsSync(lockPath), false, "lock file must be released after the write");
  });

  it("releases the lock file after a successful write", async () => {
    writeDisk(configPath, []);
    await saveConfigLocked((onDisk) => [...onDisk, makeCred("cleanup")]);
    assert.equal(existsSync(lockPath), false, "lock file must not persist past successful write");
  });

  it("releases the lock file when the mutator throws, and re-throws", async () => {
    writeDisk(configPath, [makeCred("A")]);
    const boom = new Error("mutator boom");
    await assert.rejects(
      saveConfigLocked(() => { throw boom; }),
      /mutator boom/,
    );
    assert.equal(existsSync(lockPath), false, "lock file must be released even on mutator throw");
  });
});
