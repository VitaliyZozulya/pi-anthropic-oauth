// Unit tests for extensions/anthropic-oauth/index.ts — handleAuthJsonChange.
// Covers the T-095 cross-process auth.json watcher: when ANOTHER pi process
// writes a fresh OAuth access token to ~/.pi/agent/auth.json, this process's
// provider must rebind its ACTIVE credential with a baked Authorization header
// (so pi core's per-process authStorage cache is bypassed), but ONLY when the
// disk credential corresponds to the pool slot currently in use. The self-
// trigger guard (lastWrittenAccessToken) and idempotency guard
// (boundAccessToken) must both short-circuit cleanly.
//
// Runs via: node --experimental-strip-types --test extensions/anthropic-oauth/auth-watch.test.ts
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  handleAuthJsonChange,
  AUTH_WATCH_DEBOUNCE_MS,
  saveConfigLocked,
  __setKeyRotationPaths,
  __resetKeyRotationPaths,
} from "./index.ts";
import type { AuthJsonChangeCtx } from "./index.ts";

interface PoolSlotUpdate {
  idx: number;
  newCred: { access: string; refresh: string; expires: number };
  oldRefresh: string;
}

interface CtxState {
  disk: { access: string; refresh: string; expires: number } | null;
  bound: string | null;
  lastWritten: string | null;
  fallbackActive: boolean;
  credentials: Array<{ access: string; refresh: string; expires: number }>;
  currentIndex: number;
  rebindCalls: Array<{ access: string; refresh: string; expires: number }>;
  poolUpdates: PoolSlotUpdate[];
  appendCalls: Array<{ access: string; refresh: string; expires: number }>;
  persistCalls: Array<{ access: string; refresh: string; expires: number }>;
  readThrow?: Error;
}

function makeCtx(partial: Partial<CtxState>): { state: CtxState; ctx: AuthJsonChangeCtx } {
  const state: CtxState = {
    disk: null,
    bound: null,
    lastWritten: null,
    fallbackActive: false,
    credentials: [],
    currentIndex: 0,
    rebindCalls: [],
    poolUpdates: [],
    appendCalls: [],
    persistCalls: [],
    ...partial,
  };
  const ctx: AuthJsonChangeCtx = {
    readCurrent: () => {
      if (state.readThrow) throw state.readThrow;
      return state.disk;
    },
    getBound: () => state.bound,
    getLastWritten: () => state.lastWritten,
    getFallbackActive: () => state.fallbackActive,
    getCredentials: () => state.credentials,
    getCurrentIndex: () => state.currentIndex,
    rebindWith: (disk) => { state.rebindCalls.push({ ...disk }); },
    appendCredential: (newCred) => {
      state.appendCalls.push({ ...newCred });
      state.credentials.push({ ...newCred });
    },
    persistAppendedCredential: (newCred) => {
      state.persistCalls.push({ ...newCred });
    },
    updatePoolSlot: (idx, newCred, oldRefresh) => {
      state.poolUpdates.push({ idx, newCred: { ...newCred }, oldRefresh });
      // Mirror the production behavior: update the in-memory pool.
      state.credentials[idx] = { ...newCred };
    },
  };
  return { state, ctx };
}

const cred = (access: string, refresh: string) => ({ access, refresh, expires: Date.now() + 60_000 });

function readDiskPool(configPath: string): Array<{ access: string; refresh: string; expires: number }> {
  const raw = JSON.parse(readFileSync(configPath, "utf-8")) as { credentials?: Array<{ access: string; refresh: string; expires: number }> };
  return raw.credentials ?? [];
}

describe("T-095: auth.json cross-process watcher", () => {
  it("rebinds with disk token when disk differs from bound AND lastWritten, pool has >=2, diskSlot===currentIndex", () => {
    const { state, ctx } = makeCtx({
      disk: cred("DISK-NEW", "r-A"),
      bound: "OLD-BAKED",
      lastWritten: "SOMETHING-ELSE",
      credentials: [cred("OLD-BAKED", "r-A"), cred("B-ACCESS", "r-B")],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 1, "must rebind exactly once");
    assert.equal(state.rebindCalls[0].access, "DISK-NEW", "rebind must receive the fresh disk token");
    assert.equal(state.poolUpdates.length, 1, "pool slot 0 must be synced");
    assert.equal(state.poolUpdates[0].idx, 0);
    assert.equal(state.poolUpdates[0].oldRefresh, "r-A");
    assert.equal(state.poolUpdates[0].newCred.access, "DISK-NEW");
  });

  it("does NOT rebind when disk token equals lastWrittenAccessToken (self-trigger guard)", () => {
    const { state, ctx } = makeCtx({
      disk: cred("JUST-WROTE-THIS", "r-A"),
      bound: "PREVIOUS-BAKED",
      lastWritten: "JUST-WROTE-THIS",
      credentials: [cred("JUST-WROTE-THIS", "r-A"), cred("B-ACCESS", "r-B")],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 0, "self-triggered change must be a no-op");
    assert.equal(state.poolUpdates.length, 0, "self-triggered change must not touch pool");
  });

  it("does NOT rebind when disk token equals boundAccessToken (idempotency)", () => {
    const { state, ctx } = makeCtx({
      disk: cred("ALREADY-BOUND", "r-A"),
      bound: "ALREADY-BOUND",
      lastWritten: null,
      credentials: [cred("ALREADY-BOUND", "r-A"), cred("B-ACCESS", "r-B")],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 0, "no-op when provider is already bound to the disk token");
    assert.equal(state.poolUpdates.length, 0);
  });

  it("single-credential path bakes a Bearer header (authStorage cache cannot be invalidated by unregister+register)", () => {
    const { state, ctx } = makeCtx({
      disk: cred("DISK-NEW", "r-A"),
      bound: "OLD-CACHED",
      lastWritten: null,
      credentials: [cred("OLD-CACHED", "r-A")], // <2
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 1, "<2 path must bake a Bearer header to bypass authStorage cache");
    assert.equal(state.rebindCalls[0].access, "DISK-NEW");
    assert.equal(state.poolUpdates.length, 1, "<2 path should still sync the matching pool slot");
    assert.equal(state.poolUpdates[0].idx, 0);
  });

  it("fallbackActive + >=2 + diskSlot===currentIndex: does NOT rebind (in-flight fallback credential stays untouched)", () => {
    const { state, ctx } = makeCtx({
      disk: cred("DISK-NEW", "r-A"),
      bound: "OLD-CACHED",
      lastWritten: null,
      fallbackActive: true,
      credentials: [cred("OLD-CACHED", "r-A"), cred("B-ACCESS", "r-B")],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 0, "fallback path must not rebind the active provider");
    // Pool slot sync is still safe (updates memory + disk without touching the active provider binding).
    assert.equal(state.poolUpdates.length, 1, "pool slot memory/disk sync is still safe during fallback");
  });

  it("readCurrent returning null: no rebind, no pool update, warning logged", () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: unknown) => { warnings.push(String(msg)); };

    try {
      const { state, ctx } = makeCtx({
        disk: null,
        bound: "X",
        credentials: [cred("X", "r-A"), cred("Y", "r-B")],
      });

      handleAuthJsonChange(ctx);

      assert.equal(state.rebindCalls.length, 0);
      assert.equal(state.poolUpdates.length, 0);
      assert.ok(
        warnings.some((w) => w.includes("auth.json watcher") && w.toLowerCase().includes("skipping rebind")),
        `expected a 'skipping rebind' warning, got: ${JSON.stringify(warnings)}`,
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("readCurrent throwing: no rebind, no pool update, warning logged (never lets watcher crash pi)", () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: unknown) => { warnings.push(String(msg)); };

    try {
      const { state, ctx } = makeCtx({
        bound: "X",
        credentials: [cred("X", "r-A"), cred("Y", "r-B")],
        readThrow: new Error("EACCES: permission denied, open auth.json"),
      });

      handleAuthJsonChange(ctx);

      assert.equal(state.rebindCalls.length, 0);
      assert.equal(state.poolUpdates.length, 0);
      assert.ok(
        warnings.some((w) => w.includes("auth.json watcher read error")),
        `expected a 'read error' warning, got: ${JSON.stringify(warnings)}`,
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("debounce: two change events within the debounce window collapse to one rebind", async () => {
    // Simulate the debounced watcher callback the way index.ts wires it up:
    // each fs.watch 'change' event clears the pending timer and schedules a
    // fresh one, so two events inside AUTH_WATCH_DEBOUNCE_MS yield exactly
    // one handleAuthJsonChange invocation.
    assert.ok(AUTH_WATCH_DEBOUNCE_MS >= 100, "debounce must be long enough to collapse rename+chmod bursts");

    const { state, ctx } = makeCtx({
      disk: cred("DISK-NEW", "r-A"),
      bound: "OLD-BAKED",
      credentials: [cred("OLD-BAKED", "r-A"), cred("B-ACCESS", "r-B")],
    });

    let pending: ReturnType<typeof setTimeout> | null = null;
    const fire = () => {
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => {
        pending = null;
        handleAuthJsonChange(ctx);
      }, AUTH_WATCH_DEBOUNCE_MS);
    };

    fire();
    await new Promise((r) => setTimeout(r, Math.floor(AUTH_WATCH_DEBOUNCE_MS / 3)));
    fire();
    await new Promise((r) => setTimeout(r, AUTH_WATCH_DEBOUNCE_MS + 100));

    assert.equal(state.rebindCalls.length, 1, "two events within debounce window must yield exactly one rebind");
  });

  it("empty access token on disk: no rebind (defensive guard, never bake empty Bearer header)", () => {
    const { state, ctx } = makeCtx({
      // readCurrent returns null in practice when access is empty; this test
      // covers the defensive `if (!token) return` inside handleAuthJsonChange.
      disk: { access: "", refresh: "r-A", expires: Date.now() + 60_000 },
      bound: "SOMETHING",
      credentials: [cred("SOMETHING", "r-A"), cred("B", "r-B")],
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 0);
    assert.equal(state.poolUpdates.length, 0);
  });

  // --- Cross-review follow-ups (Findings 1, 2, 3) ---

  it("Finding 1: rotated parent (currentIndex=1) does NOT rebind when disk refreshes pool[0]", () => {
    // Scenario: this process rotated to pool[1] after pool[0] rate-limited.
    // auth.json still holds pool[0]'s refresh token; another pi process
    // refreshed pool[0] on disk. The watcher MUST NOT rebind the active
    // provider — rebinding would send the just-rate-limited credential
    // (pool[0]) back on the wire. Pool slot 0 is still synced in memory +
    // on disk so future rotations back to pool[0] use the fresh token.
    const A = cred("A-OLD-ACCESS", "r-A");
    const B = cred("B-ACCESS", "r-B");
    const { state, ctx } = makeCtx({
      disk: { access: "A-NEW-ACCESS", refresh: "r-A", expires: Date.now() + 60_000 },
      bound: B.access,
      lastWritten: null,
      credentials: [A, B],
      currentIndex: 1,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 0, "rotated-out slot refresh must NOT rebind the active provider");
    assert.equal(state.currentIndex, 1, "currentIndex must stay at 1");
    assert.equal(state.bound, B.access, "boundAccessToken must stay at pool[1].access");
    assert.equal(state.poolUpdates.length, 1, "pool[0] must be synced");
    assert.equal(state.poolUpdates[0].idx, 0);
    assert.equal(state.poolUpdates[0].oldRefresh, "r-A");
    assert.equal(state.poolUpdates[0].newCred.access, "A-NEW-ACCESS");
    // In-memory pool[0] was rewritten; pool[1] (the active slot) is untouched.
    assert.equal(state.credentials[0].access, "A-NEW-ACCESS");
    assert.equal(state.credentials[1].access, B.access, "active slot must not be rewritten");
  });

  it("Finding 1: diskSlot<0 (no refresh match AND bound===null so no priorBound fallback) in >=2 path: no rebind, no pool update", () => {
    // The disk credential's refresh doesn't match ANY pool slot, and
    // boundAccessToken is null (e.g., right after startup before syncProvider
    // has bound anything, or after a pi-core initialization race), so the
    // priorBound fallback is skipped. diskSlot<0 — ignore it.
    const { state, ctx } = makeCtx({
      disk: cred("FOREIGN", "r-FOREIGN"),
      bound: null,
      lastWritten: null,
      credentials: [cred("A-ACCESS", "r-A"), cred("B-ACCESS", "r-B")],
      currentIndex: 1,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 0, "untracked disk credential (>=2 path) must not rebind the active provider");
    assert.equal(state.poolUpdates.length, 0, "untracked disk credential must not touch any pool slot");
  });

  it("Finding 2: single-cred path rebinds with baked header (regression guard against the no-op reregister)", () => {
    // Pre-fix bug: the <2 path called reregisterSingleCredProvider, which
    // only mutated ModelRegistry. Pi core's AuthStorage in-memory cache was
    // NOT invalidated, so the stale access token kept flowing on the wire.
    // Post-fix: <2 path MUST bake the disk token as a Bearer header.
    const { state, ctx } = makeCtx({
      disk: cred("DISK-FRESH", "r-A"),
      bound: "STALE-FROM-CACHE",
      lastWritten: null,
      credentials: [cred("STALE-FROM-CACHE", "r-A")],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 1);
    assert.equal(state.rebindCalls[0].access, "DISK-FRESH", "must bake the FRESH disk access token");
  });

  it("empty pool /login appends, persists, and rebinds exactly once", () => {
    const { state, ctx } = makeCtx({
      disk: cred("DISK-FRESH", "r-NEW"),
      bound: "STALE",
      lastWritten: null,
      credentials: [],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.appendCalls.length, 1, "empty pool /login must append the disk credential");
    assert.equal(state.appendCalls[0].access, "DISK-FRESH");
    assert.equal(state.persistCalls.length, 1, "appendCredential must schedule persistence");
    assert.equal(state.rebindCalls.length, 1, "empty pool must rebind exactly once and return before the <2 path");
    assert.equal(state.rebindCalls[0].access, "DISK-FRESH");
    assert.equal(state.poolUpdates.length, 0, "no existing pool slot to update when credentials is empty");
  });

  it("empty pool /login race persists exactly one disk entry by refresh token", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-auth-watch-"));
    const configPath = join(tmp, "key-rotation.json");
    const lockPath = join(tmp, "key-rotation.lock");
    writeFileSync(configPath, JSON.stringify({ credentials: [] }, null, 2) + "\n", "utf-8");
    __setKeyRotationPaths({ config: configPath, lock: lockPath });

    try {
      const disk = cred("DISK-FRESH", "r-NEW");
      const persistPromises: Promise<void>[] = [];
      const makeRaceCtx = (): AuthJsonChangeCtx => {
        const credentials: Array<{ access: string; refresh: string; expires: number }> = [];
        return {
          readCurrent: () => disk,
          getBound: () => "STALE",
          getLastWritten: () => null,
          getFallbackActive: () => false,
          getCredentials: () => credentials,
          getCurrentIndex: () => 0,
          rebindWith: () => {},
          appendCredential: (newCred) => {
            credentials.push({ ...newCred });
          },
          persistAppendedCredential: (newCred) => {
            persistPromises.push(saveConfigLocked((onDisk) =>
              onDisk.some((entry) => entry.refresh === newCred.refresh) ? onDisk : [...onDisk, newCred],
            ));
          },
          updatePoolSlot: () => { throw new Error("empty pool race must not update an existing slot"); },
        };
      };

      handleAuthJsonChange(makeRaceCtx());
      handleAuthJsonChange(makeRaceCtx());
      await Promise.all(persistPromises);

      const finalDisk = readDiskPool(configPath);
      assert.equal(finalDisk.length, 1, "dedup-by-refresh mutator must leave exactly one disk entry");
      assert.equal(finalDisk[0].refresh, "r-NEW");
    } finally {
      __resetKeyRotationPaths();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Finding 3: refresh-token rotation — pool slot found via oldRefresh, new refresh persisted", () => {
    // Scenario: Anthropic rotated BOTH access AND refresh this cycle.
    // The disk credential's NEW refresh does not match any pool slot, but
    // the priorBound access token matches credentials[0].access. We must
    // find the slot via priorBound, capture oldRefresh BEFORE overwriting,
    // and pass that oldRefresh as the updatePoolSlot key so the persisted
    // key-rotation.json entry is located and updated with the new refresh.
    const A_OLD = cred("A-OLD-ACCESS", "r-A-OLD");
    const B = cred("B-ACCESS", "r-B");
    const { state, ctx } = makeCtx({
      disk: { access: "A-NEW-ACCESS", refresh: "r-A-NEW", expires: Date.now() + 60_000 },
      bound: A_OLD.access, // priorBound === credentials[0].access
      lastWritten: null,
      credentials: [A_OLD, B],
      currentIndex: 0, // active slot matches the disk credential via priorBound
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.rebindCalls.length, 1, "active slot rebind when diskSlot===currentIndex (via priorBound fallback)");
    assert.equal(state.rebindCalls[0].access, "A-NEW-ACCESS");
    assert.equal(state.poolUpdates.length, 1, "pool slot found via priorBound fallback must be persisted");
    assert.equal(state.poolUpdates[0].idx, 0);
    assert.equal(
      state.poolUpdates[0].oldRefresh,
      "r-A-OLD",
      "persist lookup key MUST be the OLD refresh token (captured before overwrite), not the new one",
    );
    assert.equal(state.poolUpdates[0].newCred.refresh, "r-A-NEW", "new refresh must be stored in the slot");
    assert.equal(state.poolUpdates[0].newCred.access, "A-NEW-ACCESS");
  });

  it("Finding 1 (residual): rotated parent + foreign double-rotate on inactive slot — ambiguous, MUST no-op", () => {
    // Scenario: rotated parent (currentIndex=1, bound to pool[1].access).
    // Another pi process refreshed pool[0] AND Anthropic rotated BOTH
    // pool[0]'s access AND refresh this cycle. disk.refresh=r-A-NEW doesn't
    // match any slot; priorBound = pool[1].access.
    //
    // The pre-fix naive `access === priorBound` fallback would match slot 1
    // (because priorBound is always credentials[currentIndex].access), then
    // the >=2 branch (diskSlot===currentIndex) would rebind slot 1 with
    // pool[0]'s freshly-refreshed credential — corrupting the pool AND
    // un-rotating the active provider to the foreign credential.
    //
    // Post-fix: fallback is guarded by safeFallback; with currentIndex=1
    // it is NOT safe, so diskSlot stays <0. Result: no rebind, no pool
    // update, a warn logged. Slot will catch up on the next refresh cycle.
    const warnCalls: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: unknown) => { warnCalls.push(String(msg)); };
    try {
      const A_OLD = cred("A-OLD-ACCESS", "r-A-OLD");
      const B = cred("B-ACCESS", "r-B");
      const { state, ctx } = makeCtx({
        disk: { access: "A-NEW-ACCESS", refresh: "r-A-NEW", expires: Date.now() + 60_000 },
        bound: B.access,
        lastWritten: null,
        credentials: [A_OLD, B],
        currentIndex: 1,
      });

      handleAuthJsonChange(ctx);

      assert.equal(state.rebindCalls.length, 0, "ambiguous disk credential must NOT rebind active provider");
      assert.equal(state.appendCalls.length, 0, "ambiguous multi-slot disk credential must NOT append");
      assert.equal(state.poolUpdates.length, 0, "ambiguous disk credential must NOT overwrite any pool slot");
      assert.equal(state.currentIndex, 1, "currentIndex must remain at 1 (no un-rotation)");
      assert.deepEqual(state.credentials[0], A_OLD, "pool[0] must be unchanged");
      assert.deepEqual(state.credentials[1], B, "pool[1] must be unchanged");
      assert.ok(
        warnCalls.some((m) => m.includes("ambiguous disk credential")),
        "must warn about ambiguous disk credential",
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("safe fallback: non-rotated parent (currentIndex=0) with priorBound===pool[0].access — fallback resolves to slot 0", () => {
    // Scenario: Anthropic double-rotated slot 0 (both access AND refresh);
    // disk.refresh does not match any slot; priorBound === pool[0].access;
    // currentIndex === 0. This is unambiguous: slot 0 is the active slot
    // and priorBound identifies it uniquely. The priorBound fallback is
    // safe to use — we resolve diskSlot=0, sync the pool slot with the old
    // refresh as the persist key, and rebind the active provider.
    const A_OLD = cred("A-OLD-ACCESS", "r-A-OLD");
    const B = cred("B-ACCESS", "r-B");
    const { state, ctx } = makeCtx({
      disk: { access: "A-NEW-ACCESS", refresh: "r-A-NEW", expires: Date.now() + 60_000 },
      bound: A_OLD.access, // priorBound === pool[0].access
      lastWritten: null,
      credentials: [A_OLD, B],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.poolUpdates.length, 1, "safe fallback must resolve diskSlot to 0 and persist");
    assert.equal(state.poolUpdates[0].idx, 0);
    assert.equal(state.poolUpdates[0].oldRefresh, "r-A-OLD", "oldRefresh must be pool[0].refresh captured before overwrite");
    assert.equal(state.poolUpdates[0].newCred.access, "A-NEW-ACCESS");
    assert.equal(state.poolUpdates[0].newCred.refresh, "r-A-NEW");
    assert.equal(state.rebindCalls.length, 1, "diskSlot===currentIndex must rebind active provider");
    assert.equal(state.rebindCalls[0].access, "A-NEW-ACCESS");
  });

  it("safe fallback: single-credential pool — priorBound fallback trivially unambiguous", () => {
    // Single-credential pool: only one slot exists, so priorBound can only
    // identify that slot. Safe fallback engages; pool is synced and the
    // <2 path bakes the fresh disk token via rebindWith.
    const A_OLD = cred("A-OLD-ACCESS", "r-A-OLD");
    const { state, ctx } = makeCtx({
      disk: { access: "A-NEW-ACCESS", refresh: "r-A-NEW", expires: Date.now() + 60_000 },
      bound: A_OLD.access,
      lastWritten: null,
      credentials: [A_OLD],
      currentIndex: 0,
    });

    handleAuthJsonChange(ctx);

    assert.equal(state.appendCalls.length, 0, "single-credential re-login must update slot 0, not append");
    assert.equal(state.poolUpdates.length, 1, "single-cred safe fallback must resolve diskSlot to 0");
    assert.equal(state.poolUpdates[0].idx, 0);
    assert.equal(state.poolUpdates[0].oldRefresh, "r-A-OLD");
    assert.equal(state.poolUpdates[0].newCred.refresh, "r-A-NEW");
    assert.equal(state.rebindCalls.length, 1, "<2 path must rebind to bake the fresh disk token as Bearer header");
    assert.equal(state.rebindCalls[0].access, "A-NEW-ACCESS");
  });
});

// Satisfy `mock` import used as a canary — keeps parity with other tests that
// lean on node:test's mock helper even when unused here.
void mock;
