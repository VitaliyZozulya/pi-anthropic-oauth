import { readFileSync, writeFileSync, mkdirSync, statSync, chmodSync, watch, openSync, closeSync, unlinkSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { join, dirname } from "node:path";
import type { ExtensionAPI, AgentEndEvent } from "@earendil-works/pi-coding-agent";
import * as piAgent from "@earendil-works/pi-coding-agent";
import { loginAnthropic, refreshAnthropicToken, isFatalAuthError, isReauthRequiredError } from "./auth.ts";
import { streamAnthropicOAuth } from "./stream.ts";

// Context windows match pi-ai's built-in catalog
// (node_modules/@earendil-works/pi-ai/dist/models.generated.js). Because the
// extension passes `models` to `registerProvider`, pi replaces pi-ai's
// built-in anthropic catalog wholesale — we MUST mirror the real values
// here, or we silently clobber them (T-081).
const MODELS = [
  {
    id: "claude-opus-4-7",
    name: "Claude Opus 4.7",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1000000,
    maxTokens: 128000,
  },
  {
    id: "claude-opus-4-7",
    name: "Claude Opus 4.7",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1000000,
    maxTokens: 128000,
  },
  {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000000,
    maxTokens: 128000,
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000000,
    maxTokens: 64000,
  },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 64000,
  },
];

export function registerAnthropicOAuthProvider(
  pi: Pick<ExtensionAPI, "registerProvider">,
  headers?: Record<string, string>,
) {
  pi.registerProvider("anthropic", {
    baseUrl: "https://api.anthropic.com",
    apiKey: "ANTHROPIC_MAX_API_KEY",
    api: "anthropic-max-api",
    models: [...MODELS],
    oauth: {
      name: "Claude Pro/Max",
      login: loginAnthropic,
      refreshToken: refreshAnthropicToken,
      getApiKey: (credentials) => credentials.access,
    },
    streamSimple: streamAnthropicOAuth,
    ...(headers ? { headers } : {}),
  });
}

/** @internal test-only */
export function rebindAnthropicOAuthProvider(
  pi: Pick<ExtensionAPI, "registerProvider" | "unregisterProvider">,
  token: string,
): void {
  pi.unregisterProvider("anthropic");
  registerAnthropicOAuthProvider(pi, { authorization: `Bearer ${token}` });
}

// --- Key Rotation ---
//
// Reads credentials from the active Pi profile’s key-rotation.json:
//   { "credentials": [{ "access": "sk-ant-oat-...", "refresh": "...", "expires": 123 }, ...] }
//
// On rate-limit errors during agent_end, rotates to the next credential by
// re-registering the Anthropic OAuth provider with an Authorization header override.
// Pi's retry logic fires AFTER extension agent_end handlers, so the rotated token
// is used on the next retry attempt.
//
// Credentials are auto-refreshed when expired — the refresh token is stored alongside
// the access token so the pool stays alive across sessions.
//
// Commands:
//   /key-add   — capture current Anthropic OAuth credentials from auth.json into the pool
//   /key-reset — reset rotation back to credential 1
//
// Config file must be chmod 600 (same security model as auth.json).

const STATUS_KEY = "key-rotation";
const REAUTH_STATUS_KEY = "anthropic-oauth-reauth";
const REAUTH_STATUS_TEXT = "Anthropic OAuth needs /login anthropic";
const AGENT_DIR = piAgent.getAgentDir();

// Pi 1.6 no longer exports this backend. On those versions Pi owns refresh
// of its credential; never emulate its auth.json lock or write unlocked.
type LegacyAuthBackend = new (path: string) => {
  withLockAsync<T>(fn: (current: string | undefined) => Promise<{ result: T; next?: string }>): Promise<T>;
};
const LegacyFileAuthStorageBackend = (piAgent as {
  FileAuthStorageBackend?: LegacyAuthBackend;
}).FileAuthStorageBackend;
const CONFIG_PATH = join(AGENT_DIR, "key-rotation.json");
const AUTH_PATH = join(AGENT_DIR, "auth.json");

// Proactive refresh: check every 5 min; trigger refresh when within 20 min of expiry.
const REFRESH_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const REFRESH_AHEAD_MS = 20 * 60 * 1000;

// T-095: cross-process auth.json watcher debounce. Several pi processes can
// rotate/refresh in rapid succession; debouncing collapses bursts (and the
// typical atomic rename + chmod sequence) to a single rebind.
export const AUTH_WATCH_DEBOUNCE_MS = 250;

// Matches Anthropic capacity/rate-limit errors. Intentionally narrower than pi's
// full _isRetryableError — network errors and generic 5xx won't be fixed by a
// different API key, only capacity/rate-limit issues will.
const RATE_LIMIT_RE = /overloaded|rate.?limit|429|too many requests|provider.?returned.?error/i;
const AUTH_ERROR_RE = /invalid x-api-key|authentication_error|\b401\b|unauthorized|invalid api key/i;

interface PoolCredential {
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
}

interface KeyRotationConfig {
  credentials: PoolCredential[];
}

type FreshCredentialResult =
  | { ok: true; credential: PoolCredential }
  | { ok: false; transient: boolean };

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
}

function warnIfInsecure(filePath: string): void {
  try {
    const mode = statSync(filePath).mode & 0o777;
    if (mode & 0o077) {
      console.warn(`[key-rotation] ${filePath} is group/world readable (mode ${mode.toString(8)}). Run: chmod 600 ${filePath}`);
    }
  } catch {}
}

function isPoolCredential(value: unknown): value is PoolCredential {
  if (!value || typeof value !== "object") return false;
  const cred = value as Record<string, unknown>;
  return (
    typeof cred.access === "string" && cred.access.trim().length > 0 &&
    typeof cred.refresh === "string" && cred.refresh.trim().length > 0 &&
    typeof cred.expires === "number"
  );
}

// T-095 round 3: paths are `let` so tests can redirect them to a tmp dir.
// Production code never reassigns these.
let _configPath = CONFIG_PATH;
let _lockPath = join(AGENT_DIR, "key-rotation.lock");

/** @internal test-only */
export function __setKeyRotationPaths(paths: { config: string; lock: string }): void {
  _configPath = paths.config;
  _lockPath = paths.lock;
}
/** @internal test-only */
export function __resetKeyRotationPaths(): void {
  _configPath = CONFIG_PATH;
  _lockPath = join(AGENT_DIR, "key-rotation.lock");
}

// T-095 round 3: lock acquisition tunables (test-overridable).
let _lockTimeoutMs = 5_000;
let _lockStaleMs = 10_000;
const LOCK_RETRY_BASE_MS = 25;
const LOCK_RETRY_JITTER_MS = 50;

/** @internal test-only */
export function __setLockTunables(opts: { timeoutMs?: number; staleMs?: number }): void {
  if (typeof opts.timeoutMs === "number") _lockTimeoutMs = opts.timeoutMs;
  if (typeof opts.staleMs === "number") _lockStaleMs = opts.staleMs;
}
/** @internal test-only */
export function __resetLockTunables(): void {
  _lockTimeoutMs = 5_000;
  _lockStaleMs = 10_000;
}

// T-095 round 3: optional override so tests can force lock-acquisition
// failure (exercises the saveConfigLocked → saveConfig fallback path).
let _lockAcquireOverride: (() => Promise<number>) | null = null;
/** @internal test-only */
export function __setLockAcquireOverride(fn: (() => Promise<number>) | null): void {
  _lockAcquireOverride = fn;
}

/** Read credentials from config file. Legacy { keys: [] } config is ignored. */
function readConfigCredentials(): PoolCredential[] {
  const raw = readJsonFile(_configPath);
  if (!raw || typeof raw !== "object") return [];
  warnIfInsecure(_configPath);

  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.credentials)) {
    return obj.credentials.filter(isPoolCredential);
  }

  if (Array.isArray(obj.keys) && obj.keys.length > 0) {
    console.warn("[key-rotation] Legacy key-rotation.json format detected. Re-add keys with /key-add so refresh tokens are stored.");
  }

  return [];
}

/**
 * @internal test-only
 * Raw write of key-rotation.json. Production code MUST go through
 * `saveConfigLocked`; this remains exported only as the lock-failure
 * fallback inside `saveConfigLocked` and as a test seam.
 */
function saveConfig(config: KeyRotationConfig): void {
  mkdirSync(dirname(_configPath), { recursive: true });
  writeFileSync(_configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
  chmodSync(_configPath, 0o600);
}

async function acquireKeyRotationLock(): Promise<number> {
  if (_lockAcquireOverride) return _lockAcquireOverride();
  const start = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      mkdirSync(dirname(_lockPath), { recursive: true });
      // O_EXCL semantics — fails with EEXIST if file already exists.
      const fd = openSync(_lockPath, "wx");
      return fd;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;

      // Stale-lock detection: lock file older than _lockStaleMs is
      // assumed to be from a crashed process and can be reclaimed.
      // IMPORTANT: only swallow ENOENT on stat/unlink; any other error
      // (EACCES, EIO, etc.) must route through the timeout+sleep path
      // so we can't get stuck in a tight CPU loop on permission or
      // filesystem faults (T-095 round-3 cross-review).
      let staleReclaimed = false;
      try {
        const st = statSync(_lockPath);
        const age = Date.now() - st.mtimeMs;
        if (age > _lockStaleMs) {
          try {
            unlinkSync(_lockPath);
            staleReclaimed = true;
          } catch (uerr) {
            const ucode = (uerr as NodeJS.ErrnoException)?.code;
            if (ucode !== "ENOENT") {
              console.warn(`[anthropic-oauth] stale lock unlink failed (${ucode ?? "unknown"}); will back off and retry`);
            } else {
              // Another process already unlinked it; retry open.
              staleReclaimed = true;
            }
          }
        }
      } catch (serr) {
        const scode = (serr as NodeJS.ErrnoException)?.code;
        if (scode === "ENOENT") {
          // Lock vanished between EEXIST and stat — race winner already
          // released. Retry the open immediately.
          continue;
        }
        console.warn(`[anthropic-oauth] lock stat failed (${scode ?? "unknown"}); will back off and retry`);
      }
      if (staleReclaimed) continue; // immediate retry after successful stale reclaim

      if (Date.now() - start > _lockTimeoutMs) {
        throw new Error(`key-rotation.json lock acquisition timed out after ${_lockTimeoutMs}ms`);
      }
      const wait = LOCK_RETRY_BASE_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

function releaseKeyRotationLock(fd: number): void {
  try {
    closeSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EBADF") {
      console.warn(`[anthropic-oauth] lock fd close failed (${code ?? "unknown"})`);
    }
  }
  try {
    unlinkSync(_lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // ENOENT is expected if another process already reclaimed via stale-lock;
    // any other error leaves a lingering lock file — surface it so ops can see.
    if (code !== "ENOENT") {
      console.warn(`[anthropic-oauth] lock file unlink failed (${code ?? "unknown"}); lock may linger until next stale reclaim`);
    }
  }
}

/**
 * Locked read-modify-write for key-rotation.json.
 *
 * Acquires a `key-rotation.lock` file via `O_EXCL` semantics, reads the
 * current on-disk pool, passes it to `mutator` for reconciliation with
 * in-memory state, then writes the mutator's result. Prevents the
 * multi-process clobber race where two pi processes splice/save
 * concurrently and the second write destroys the first.
 *
 * The mutator receives the CURRENT disk pool (possibly different from the
 * caller's in-memory `credentials` array) and returns the pool it wants
 * persisted. Mutators are responsible for reconciling against the disk
 * state (e.g., refusing to remove a credential the disk says was just
 * refreshed, or merging a foreign-process append).
 *
 * On lock acquisition failure (timeout, EACCES, etc.) falls through to
 * a single read-modify-`saveConfig` cycle WITHOUT a lock — degraded
 * behaviour, still makes progress, surfaces a warning. The fallback
 * re-introduces the original race for that specific call only; this is
 * acceptable because lock failures are rare and the warning makes the
 * regression visible.
 */
/** @internal test-only */
export async function saveConfigLocked(
  mutator: (onDisk: PoolCredential[]) => PoolCredential[],
): Promise<void> {
  let fd: number | null = null;
  try {
    fd = await acquireKeyRotationLock();
  } catch (err) {
    console.warn(`[anthropic-oauth] key-rotation.json lock failed: ${err instanceof Error ? err.message : String(err)} — falling back to unlocked save`);
    try {
      const onDisk = readConfigCredentials();
      const next = mutator(onDisk);
      saveConfig({ credentials: next });
    } catch (fallbackErr) {
      console.warn(`[anthropic-oauth] key-rotation.json fallback save failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`);
    }
    return;
  }

  try {
    const onDisk = readConfigCredentials();
    const next = mutator(onDisk);
    mkdirSync(dirname(_configPath), { recursive: true });
    writeFileSync(_configPath, JSON.stringify({ credentials: next }, null, 2) + "\n", "utf-8");
    chmodSync(_configPath, 0o600);
  } finally {
    releaseKeyRotationLock(fd);
  }
}

/**
 * @internal test-only
 * Watcher pool-sync helper extracted for unit testing. Updates the disk
 * pool slot identified by `oldRefresh` to `newCred`. If no slot matches
 * (foreign process already wrote a newer entry under a different refresh),
 * no-ops with a warning instead of clobbering the foreign write.
 */
export async function persistWatcherPoolSlot(
  oldRefresh: string,
  newCred: PoolCredential,
): Promise<"updated" | "no-op-foreign-newer"> {
  let outcome: "updated" | "no-op-foreign-newer" = "no-op-foreign-newer";
  await saveConfigLocked((onDisk) => {
    const pIdx = onDisk.findIndex((c) => c.refresh === oldRefresh);
    if (pIdx < 0) {
      console.warn(`[anthropic-oauth] watcher pool sync: slot for oldRefresh not found on disk (foreign process likely wrote newer state) — no-op`);
      return onDisk;
    }
    onDisk[pIdx] = newCred;
    outcome = "updated";
    return onDisk;
  });
  return outcome;
}

function readAnthropicCredential(): PoolCredential | null {
  const raw = readJsonFile(AUTH_PATH);
  if (!raw || typeof raw !== "object") return null;
  const auth = raw as Record<string, unknown>;
  const anthropic = auth.anthropic;
  if (!anthropic || typeof anthropic !== "object") return null;
  const cred = anthropic as Record<string, unknown>;
  if (cred.type !== "oauth") return null;

  const candidate: PoolCredential = {
    access: typeof cred.access === "string" ? cred.access : "",
    refresh: typeof cred.refresh === "string" ? cred.refresh : "",
    expires: typeof cred.expires === "number" ? cred.expires : 0,
  };

  return isPoolCredential(candidate) ? candidate : null;
}

async function ensureFreshCredential(
  credentials: PoolCredential[],
  index: number,
): Promise<FreshCredentialResult> {
  const credential = credentials[index];
  if (!credential) return { ok: false, transient: false };
  if (Date.now() < credential.expires) return { ok: true, credential };

  try {
    const refreshed = await refreshAnthropicToken(credential);
    const updated: PoolCredential = {
      access: refreshed.access,
      refresh: refreshed.refresh,
      expires: refreshed.expires,
    };
    const oldRefresh = credential.refresh;
    credentials[index] = updated;
    // Reconcile against disk — update the slot identified by oldRefresh,
    // not by index (disk order can differ from in-memory order under race).
    await saveConfigLocked((onDisk) => {
      const pIdx = onDisk.findIndex((c) => c.refresh === oldRefresh);
      if (pIdx < 0) return onDisk; // foreign process already wrote newer state
      onDisk[pIdx] = updated;
      return onDisk;
    });
    return { ok: true, credential: updated };
  } catch (err) {
    return { ok: false, transient: !isFatalAuthError(err) };
  }
}

function findLastAssistant(messages: AgentEndEvent["messages"]): {
  stopReason: string;
  errorMessage?: string;
  provider?: string;
} | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && "role" in msg && msg.role === "assistant") {
      return msg as { stopReason: string; errorMessage?: string; provider?: string };
    }
  }
  return undefined;
}

export interface ProactiveRefreshReauthState {
  disabledForRefresh: string | null;
}

/** @internal test-only */
export function shouldSkipProactiveRefreshForReauth(
  state: ProactiveRefreshReauthState,
  refresh: string,
): boolean {
  return state.disabledForRefresh === refresh;
}

/** @internal test-only */
export function noteProactiveRefreshFailure(
  state: ProactiveRefreshReauthState,
  refresh: string,
  err: unknown,
): boolean {
  if (!isReauthRequiredError(err)) return false;
  state.disabledForRefresh = refresh;
  return true;
}

/** @internal test-only */
export function clearProactiveRefreshReauthState(
  state: ProactiveRefreshReauthState,
  refresh?: string,
): boolean {
  if (state.disabledForRefresh === null) return false;
  if (refresh === state.disabledForRefresh) return false;
  state.disabledForRefresh = null;
  return true;
}

// T-095: pure handler for cross-process auth.json change. Parameterised by
// closure accessors so it stays unit-testable without standing up fs.watch.
export interface AuthJsonChangeCtx {
  readCurrent: () => PoolCredential | null;
  getBound: () => string | null;
  getLastWritten: () => string | null;
  getFallbackActive: () => boolean;
  getCredentials: () => PoolCredential[];
  getCurrentIndex: () => number;
  /** Bake Authorization: Bearer <disk.access> on the active anthropic provider. */
  rebindWith: (disk: PoolCredential) => void;
  /** Append a new credential to an empty in-memory pool. */
  appendCredential: (newCred: PoolCredential) => void;
  /** Persist an appended credential asynchronously with cross-process deduplication. */
  persistAppendedCredential: (newCred: PoolCredential) => void;
  /** Clear any proactive-refresh reauth latch when auth.json moves to a new refresh token. */
  clearProactiveReauthForCredential?: (disk: PoolCredential) => void;
  /**
   * Update credentials[idx] in-memory AND persist via saveConfig using
   * oldRefresh as the key-rotation.json lookup key. Captured BEFORE the
   * caller overwrites the in-memory slot so refresh-token rotations don't
   * lose the persisted entry (Finding 3 of T-095 cross-review).
   */
  updatePoolSlot: (idx: number, newCred: PoolCredential, oldRefresh: string) => void;
}

/** @internal test-only */
export function handleAuthJsonChange(ctx: AuthJsonChangeCtx): void {
  let disk: PoolCredential | null;
  try {
    disk = ctx.readCurrent();
  } catch (err) {
    console.warn(`[anthropic-oauth] auth.json watcher read error: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (!disk) {
    console.warn(`[anthropic-oauth] auth.json watcher: unable to read credential; skipping rebind`);
    return;
  }

  ctx.clearProactiveReauthForCredential?.(disk);

  const token = disk.access;
  if (!token) return;

  // Self-trigger guard: the process that just wrote auth.json will itself
  // receive the change event. Its applyRefreshResult caller set
  // lastWrittenAccessToken synchronously before returning.
  if (token === ctx.getLastWritten()) return;

  // Idempotency: nothing to do if we are already bound to the disk token.
  if (token === ctx.getBound()) return;

  const creds = ctx.getCredentials();
  const priorBound = ctx.getBound();
  const currentIndex = ctx.getCurrentIndex();
  const fallbackActive = ctx.getFallbackActive();

  // Determine which pool slot (if any) this disk credential corresponds to.
  // Primary match: refresh token — stable across access-token rotations.
  // Fallback match: prior bound access token — covers the case where
  // Anthropic rotated BOTH the access AND refresh tokens this cycle.
  let diskSlot = creds.findIndex((c) => c.refresh === disk.refresh);
  if (diskSlot < 0 && priorBound !== null && creds.length > 0) {
    // priorBound is always credentials[currentIndex].access, so a naive
    // `access === priorBound` fallback can only ever match the current
    // slot. In a rotated parent (currentIndex > 0), that mis-attributes a
    // foreign-process double-rotation of slot 0 to slot 1 — overwriting
    // slot 1's credential and un-rotating the pool (T-095 Finding 1).
    // Only use this fallback when the match is provably unambiguous:
    //   - Single-credential pool (trivially one slot), OR
    //   - Non-rotated parent (currentIndex === 0) AND priorBound still
    //     matches slot 0's access (so slot 0 is the active slot and
    //     priorBound identifies it uniquely).
    // Otherwise no-op: a stale in-memory slot for one refresh cycle is
    // far less harmful than un-rotating or overwriting the wrong slot.
    const safeFallback =
      creds.length === 1 ||
      (currentIndex === 0 && creds[0]?.access === priorBound);
    if (safeFallback) {
      diskSlot = creds.findIndex((c) => c.access === priorBound);
    } else {
      // Ambiguous double-rotation on rotated parent: we cannot safely determine
      // which pool slot owns this disk credential without slot-ID provenance.
      // No-op is SAFE because `saveConfigLocked` (used by every subsequent pool
      // write) reconciles against disk before writing — so a stale in-memory
      // entry here cannot clobber a valid disk entry later. The transient
      // effect is one 401 on the next request (pi core's reactive refresh
      // recovers). True zero-user-visible-error handling requires slot-ID
      // provenance; tracked by a separate backlog item.
      console.warn(`[anthropic-oauth] auth.json watcher: ambiguous disk credential (refresh rotated on non-current slot); skipping pool sync to avoid mis-attribution`);
    }
  }

  // T-117 Bug B: pool is empty and the disk credential is a fresh OAuth
  // grant (typically a /login). pi-core writes auth.json directly without
  // emitting an extension-visible "login" event, so the watcher is the only
  // hook that sees a brand-new credential. Auto-seed the rotation pool from
  // it. Restricted to creds.length === 0 because replace-vs-append for
  // creds.length >= 1 needs slot-ID provenance (B-087); the existing
  // safeFallback above already handles the size-1 re-login case correctly.
  if (diskSlot < 0 && creds.length === 0 && isPoolCredential(disk)) {
    const newCred = { access: disk.access, refresh: disk.refresh, expires: disk.expires };
    ctx.appendCredential(newCred);
    try {
      ctx.rebindWith(disk);
    } catch (err) {
      console.warn(`[anthropic-oauth] auth.json watcher rebind failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    ctx.persistAppendedCredential(newCred);
    return;
  }

  // Sync in-memory + persisted pool slot first when the disk credential is
  // one we track. Capture the OLD refresh token BEFORE updatePoolSlot
  // overwrites the in-memory slot — the persistent-pool lookup must key off
  // the old refresh to survive Anthropic rotating the refresh token this
  // cycle (T-095 Finding 3). The memory-vs-disk sync is safe in all sub-
  // paths below (current slot, rotated-out slot, fallback); it never
  // touches the active provider registration.
  if (diskSlot >= 0) {
    const oldRefresh = creds[diskSlot].refresh;
    try {
      ctx.updatePoolSlot(
        diskSlot,
        { access: disk.access, refresh: disk.refresh, expires: disk.expires },
        oldRefresh,
      );
    } catch (err) {
      console.warn(`[anthropic-oauth] auth.json watcher: key-rotation.json persist failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (creds.length >= 2) {
    // >=2 path: only rebind the ACTIVE provider when the disk credential
    // corresponds to the CURRENT slot AND we're not in fallback. If the
    // disk credential belongs to a rotated-OUT slot, rebinding would
    // un-rotate and send the just-rate-limited credential back on the
    // wire (T-095 Finding 1). If the disk credential is foreign (neither
    // refresh nor priorBound match, diskSlot < 0), ignore — not ours.
    if (diskSlot === currentIndex && !fallbackActive) {
      try {
        ctx.rebindWith(disk);
      } catch (err) {
        console.warn(`[anthropic-oauth] auth.json watcher rebind failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return;
  }

  // <2 path: pool is not rotating; the disk credential IS the active one.
  // We must bake a Bearer header via rebindWith because pi core's
  // AuthStorage.getApiKey() serves from an in-memory cache that is NOT
  // invalidated by unregister+register (cache lives on authStorage, not
  // ModelRegistry). A baked providerConfig.headers.authorization wins
  // over authStorage.getApiKey per the Anthropic SDK's defaultHeaders-
  // after-authHeaders behavior (T-083). This is a between-refresh patch,
  // not permanent: next session_start or next syncProvider clears the
  // baked header and returns to the no-header design for the <2 path.
  try {
    ctx.rebindWith(disk);
  } catch (err) {
    console.warn(`[anthropic-oauth] auth.json watcher rebind failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** @internal test-only */
export function applyRefreshResult(args: {
  credentials: PoolCredential[];
  currentIndex: number;
  fallbackActive: boolean;
  done: { oldRefresh: string; newCred: PoolCredential };
  rebind: () => void;
  persistPool: (newCred: PoolCredential, oldRefresh: string) => void;
}): void {
  const idx = args.credentials.findIndex((c) => c.refresh === args.done.oldRefresh);
  if (idx < 0) return;

  args.credentials[idx] = args.done.newCred;

  // T-117 Bug A: dropped the prior `args.credentials.length >= 2` clause.
  // For pool size 1 the proactive-refresh path persists the fresh token to
  // auth.json + key-rotation.json but the self-fired fs.watch is suppressed
  // by the lastWrittenAccessToken guard, so the watcher's <2 rebind branch
  // (line ~605, foreign-write path) never runs for self-refreshes. Without
  // rebinding here the active provider keeps serving the stale (now
  // server-invalidated) token → 401 invalid x-api-key. Pool sizes 0 are
  // handled by completeProactiveRefresh's empty-pool branch.
  if (!args.fallbackActive && idx === args.currentIndex) {
    try {
      args.rebind();
    } catch (err) {
      console.warn(`[anthropic-oauth] provider rebind after refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  try {
    args.persistPool(args.done.newCred, args.done.oldRefresh);
  } catch (err) {
    console.warn(`[anthropic-oauth] key-rotation.json persistence after refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** @internal test-only */
export function completeProactiveRefresh(args: {
  credentials: PoolCredential[];
  currentIndex: number;
  fallbackActive: boolean;
  done: { oldRefresh: string; newCred: PoolCredential };
  rebindCurrent: () => void;
  rebindAccess: (access: string) => void;
  persistPool: (newCred: PoolCredential, oldRefresh: string) => void;
}): void {
  applyRefreshResult({
    credentials: args.credentials,
    currentIndex: args.currentIndex,
    fallbackActive: args.fallbackActive,
    done: args.done,
    rebind: args.rebindCurrent,
    persistPool: args.persistPool,
  });

  // T-117 Bug A (empty-pool branch): applyRefreshResult's findIndex returns
  // -1 against an empty pool, so it returns before rebinding. Without this
  // explicit rebind, the proactive-refresh tick would persist a fresh token
  // to auth.json but leave the in-process Authorization header pointing at
  // the now-server-invalidated old token → 401 on next request. The size-1
  // case is handled inside applyRefreshResult itself (the >= 2 guard was
  // dropped); this branch covers size-0 specifically.
  if (args.credentials.length === 0 && !args.fallbackActive) {
    try {
      args.rebindAccess(args.done.newCred.access);
    } catch (err) {
      console.warn(`[anthropic-oauth] provider rebind after refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export default function (pi: ExtensionAPI) {
  // Provider registration must run in BOTH parent and subagent processes:
  //  1. pi-ai's built-in anthropic catalog does not include `claude-opus-4-7`;
  //     only this extension's MODELS array does. Without re-registering in the
  //     subagent, requests for `anthropic/claude-opus-4-7` fail model lookup.
  //  2. pi-ai's built-in `anthropic` provider uses api="anthropic-messages"
  //     with API-key auth. Our provider uses api="anthropic-max-api" with OAuth
  //     bearer tokens read from the active Pi profile’s auth.json. Skipping registration
  //     here means subagents fall back to the built-in API-key path and fail
  //     with "invalid x-api-key" on OAuth-only accounts.
  //
  // Subagent credential sourcing:
  //  - Subagents read the active Pi profile’s auth.json directly (inherited by fs path,
  //    not passed through env). auth.json must be valid or the sentinel
  //    footgun documented in config/rules/pi-extensions.md § "Provider Config
  //    apiKey Field" surfaces as `invalid x-api-key` instead of `/login`.
  //  - Key rotation is parent-only: when the parent rotates to pool[N>0] via
  //    `makeAuthOverrideHeaders`, subagents do NOT see the rotated token —
  //    they re-register from auth.json, which still holds pool[0]'s refresh.
  //    This is a known gap tracked by B-080; a subagent that hits rate-limit
  //    during parent rotation can fail while the parent has already recovered.
  registerAnthropicOAuthProvider(pi);

  // Everything below is parent-process-only: filesystem side effects, key
  // rotation pool, proactive refresh timer, /key-* commands, and UI status.
  if (process.env.PI_SUBAGENT === "1") return;

  // --- Key Rotation State ---

  let credentials: PoolCredential[] = [];
  let currentIndex = 0;
  let rotated = false;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let refreshInProgress = false;
  // When the >=2 rotation path falls back to pi core's auth.json for a cycle
  // (transient refresh failure), suppress agent_end pool bookkeeping until a
  // successful syncProvider restores the header override. Otherwise a 401/429
  // from the auth.json credential would remove/rotate the wrong pool entry.
  let fallbackActive = false;

  // T-095: cross-process auth.json watcher state.
  // boundAccessToken tracks the token currently baked into the anthropic
  // provider registration (for the >=2 path) — the watcher uses it to
  // detect external refreshes. For the <2 path we still track it to avoid
  // redundant unregister/re-register cycles.
  // lastWrittenAccessToken is set synchronously by THIS process just before
  // it writes auth.json, so the subsequent self-trigger change event is a
  // no-op.
  let authWatcher: FSWatcher | null = null;
  let authWatchDebounce: ReturnType<typeof setTimeout> | null = null;
  let boundAccessToken: string | null = null;
  let lastWrittenAccessToken: string | null = null;
  const proactiveReauthState: ProactiveRefreshReauthState = { disabledForRefresh: null };
  let proactiveRefreshCtx: UiCtx | null = null;

  type UiCtx = {
    ui: {
      notify(message: string, level: "info" | "warning" | "error"): void;
      setStatus(key: string, text: string | undefined): void;
    };
  };

  function updateStatus(ctx: { ui: { setStatus(key: string, text: string | undefined): void } }) {
    if (credentials.length < 2) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const suffix = rotated ? " (rotated)" : "";
    ctx.ui.setStatus(STATUS_KEY, `🔑 ${currentIndex + 1}/${credentials.length}${suffix}`);
  }

  function makeAuthOverrideHeaders(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}` };
  }

  function clearProactiveReauthForRefresh(ctx: UiCtx, refresh?: string): void {
    if (clearProactiveRefreshReauthState(proactiveReauthState, refresh)) {
      ctx.ui.setStatus(REAUTH_STATUS_KEY, undefined);
    }
  }

  async function syncProvider(ctx: {
    ui: {
      notify(message: string, level: "info" | "warning" | "error"): void;
      setStatus(key: string, text: string | undefined): void;
    };
  }) {
    pi.unregisterProvider("anthropic");

    if (credentials.length < 2) {
      registerAnthropicOAuthProvider(pi);
      fallbackActive = false;
      boundAccessToken = readAnthropicCredential()?.access ?? null;
      updateStatus(ctx);
      return;
    }

    const result = await ensureFreshCredential(credentials, currentIndex);
    if (result.ok) {
      registerAnthropicOAuthProvider(pi, makeAuthOverrideHeaders(result.credential.access));
      fallbackActive = false;
      boundAccessToken = result.credential.access;
      updateStatus(ctx);
      return;
    }

    if (result.transient) {
      // Don't delete — pi core's reactive refresh or our next proactive tick may succeed.
      // Register without a header override so pi core takes over auth for this cycle.
      // Mark fallbackActive so agent_end doesn't mistake auth.json-credential errors
      // for pool[currentIndex] errors and nuke the wrong entry.
      console.warn(`[key-rotation] refresh failed transiently, keeping credential ${currentIndex + 1} — will retry on next cycle`);
      registerAnthropicOAuthProvider(pi);
      fallbackActive = true;
      boundAccessToken = readAnthropicCredential()?.access ?? null;
      updateStatus(ctx);
      return;
    }

    const removedCredentialNumber = currentIndex + 1;
    const removedRefresh = credentials[currentIndex]?.refresh;
    credentials.splice(currentIndex, 1);
    if (removedRefresh) {
      // Remove BY REFRESH from the disk pool. Disk order may differ from
      // memory order; index-based splice on disk would corrupt the pool.
      await saveConfigLocked((onDisk) => onDisk.filter((c) => c.refresh !== removedRefresh));
    } else {
      await saveConfigLocked((onDisk) => onDisk);
    }
    // Re-sync in-memory from disk to pick up any foreign changes that landed.
    credentials = readConfigCredentials();
    if (currentIndex >= credentials.length) currentIndex = 0;

    if (credentials.length === 0) {
      currentIndex = 0;
      rotated = false;
      registerAnthropicOAuthProvider(pi);
      updateStatus(ctx);
      ctx.ui.notify(`Removed expired credential ${removedCredentialNumber}; pool is now empty`, "error");
      return;
    }

    rotated = false;
    ctx.ui.notify(`Removed expired credential ${removedCredentialNumber}; ${credentials.length} credential${credentials.length === 1 ? "" : "s"} remain`, "warning");
    await syncProvider(ctx);
  }

  function rebindCurrentCredential(): void {
    const active = credentials[currentIndex];
    if (!active) return;
    rebindAnthropicOAuthProvider(pi, active.access);
    boundAccessToken = active.access;
  }

  // T-095: rebind using a token observed on disk (foreign-process refresh).
  function rebindFromAuthJson(token: string): void {
    rebindAnthropicOAuthProvider(pi, token);
    boundAccessToken = token;
  }

  async function proactivelyRefreshAnthropic(ctx: UiCtx): Promise<void> {
    if (!LegacyFileAuthStorageBackend || refreshInProgress) return;
    refreshInProgress = true;
    try {
      // Cheap pre-check without holding the lock.
      const cred = readAnthropicCredential();
      if (!cred) return;
      clearProactiveReauthForRefresh(ctx, cred.refresh);
      if (shouldSkipProactiveRefreshForReauth(proactiveReauthState, cred.refresh)) return;
      if (Date.now() < cred.expires - REFRESH_AHEAD_MS) return;

      const authStorage = new LegacyFileAuthStorageBackend(AUTH_PATH);
      type Outcome = { oldRefresh: string; newCred: PoolCredential } | null;

      const outcome = await authStorage.withLockAsync<Outcome>(async (current) => {
        if (!current) return { result: null };

        let data: Record<string, unknown>;
        try {
          data = JSON.parse(current) as Record<string, unknown>;
        } catch {
          return { result: null };
        }
        if (!data || typeof data !== "object") return { result: null };

        const anthropic = data.anthropic;
        if (!anthropic || typeof anthropic !== "object") return { result: null };
        const cur = anthropic as Record<string, unknown>;
        if (cur.type !== "oauth") return { result: null };

        const candidate: PoolCredential = {
          access: typeof cur.access === "string" ? cur.access : "",
          refresh: typeof cur.refresh === "string" ? cur.refresh : "",
          expires: typeof cur.expires === "number" ? cur.expires : 0,
        };
        if (!isPoolCredential(candidate)) return { result: null };
        clearProactiveReauthForRefresh(ctx, candidate.refresh);
        if (shouldSkipProactiveRefreshForReauth(proactiveReauthState, candidate.refresh)) {
          return { result: null };
        }

        // Re-check inside the lock — another process (pi core itself) may have just refreshed.
        if (Date.now() < candidate.expires - REFRESH_AHEAD_MS) {
          return { result: null };
        }

        let refreshed;
        try {
          refreshed = await refreshAnthropicToken(candidate);
        } catch (err) {
          if (noteProactiveRefreshFailure(proactiveReauthState, candidate.refresh, err)) {
            console.warn(`[anthropic-oauth] proactive refresh disabled after permanent auth failure — run '/login anthropic' to re-authenticate`);
            ctx.ui.setStatus(REAUTH_STATUS_KEY, REAUTH_STATUS_TEXT);
            ctx.ui.notify("Anthropic OAuth needs re-authentication. Run '/login anthropic'.", "error");
            return { result: null };
          }
          console.warn(`[anthropic-oauth] proactive refresh failed: ${err instanceof Error ? err.message : String(err)}`);
          return { result: null };
        }

        // refreshAnthropicToken has a non-throw failure path that returns
        // { ...credentials, expires: Date.now() + 30_000 } — a 30-second
        // stale-grace fallback. Persisting that to auth.json would COLLAPSE
        // a still-valid credential's expiry, re-creating the exact failure
        // this fix is meant to prevent. Detect the fallback by checking if
        // the access token actually changed (a real refresh always mints a
        // new access token).
        if (refreshed.access === candidate.access) {
          console.warn(`[anthropic-oauth] proactive refresh returned stale credential (transient failure) — skipping writeback, will retry next tick`);
          return { result: null };
        }

        const updated: PoolCredential = {
          access: refreshed.access,
          refresh: refreshed.refresh,
          expires: refreshed.expires,
        };
        const newAnthropic = { ...cur, ...updated };
        const merged = { ...data, anthropic: newAnthropic };
        return {
          result: { oldRefresh: candidate.refresh, newCred: updated },
          next: JSON.stringify(merged, null, 2),
        };
      });

      if (!outcome) return;
      clearProactiveReauthForRefresh(ctx);
      const done = outcome;

      // T-095: record the token this process just wrote to auth.json so the
      // self-fired fs.watch change event is a no-op. Must be set BEFORE
      // applyRefreshResult (which may synchronously rebind in the >=2 path),
      // so boundAccessToken and lastWrittenAccessToken are both current by
      // the time the debounced watcher callback reads them.
      lastWrittenAccessToken = done.newCred.access;

      completeProactiveRefresh({
        credentials,
        currentIndex,
        fallbackActive,
        done,
        rebindCurrent: rebindCurrentCredential,
        rebindAccess: (access) => {
          rebindAnthropicOAuthProvider(pi, access);
          boundAccessToken = access;
        },
        persistPool: (newCred, oldRefresh) => {
          // Fire-and-forget: applyRefreshResult's persistPool is sync,
          // but the locked write is async. The write is best-effort
          // bookkeeping; transient errors are warned, not propagated.
          void persistWatcherPoolSlot(oldRefresh, newCred).catch((err) => {
            console.warn(`[anthropic-oauth] proactive-refresh persistPool failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        },
      });
    } catch (err) {
      console.warn(`[anthropic-oauth] proactive refresh lock error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      refreshInProgress = false;
    }
  }

  async function removeCurrentCredential(ctx: {
    ui: {
      notify(message: string, level: "info" | "warning" | "error"): void;
      setStatus(key: string, text: string | undefined): void;
    };
  }) {
    const removedCredentialNumber = currentIndex + 1;
    const removedRefresh = credentials[currentIndex]?.refresh;
    credentials.splice(currentIndex, 1);
    if (removedRefresh) {
      await saveConfigLocked((onDisk) => onDisk.filter((c) => c.refresh !== removedRefresh));
    } else {
      await saveConfigLocked((onDisk) => onDisk);
    }
    // Re-sync in-memory from disk to pick up any foreign changes that landed.
    credentials = readConfigCredentials();
    if (currentIndex >= credentials.length) currentIndex = 0;

    if (credentials.length === 0) {
      currentIndex = 0;
      rotated = false;
      await syncProvider(ctx);
      ctx.ui.notify(`Removed invalid credential ${removedCredentialNumber}; pool is now empty`, "error");
      return;
    }

    rotated = false;
    await syncProvider(ctx);
    ctx.ui.notify(`Removed invalid credential ${removedCredentialNumber}; ${credentials.length} credential${credentials.length === 1 ? "" : "s"} remain`, "warning");
  }

  // --- Commands ---

  pi.registerCommand("key-add", {
    description: "Add current Anthropic OAuth credential to key rotation pool",
    async handler(_args, ctx) {
      const credential = readAnthropicCredential();
      if (!credential) {
        ctx.ui.notify("No Anthropic OAuth credential in auth.json. Run /login first.", "error");
        return;
      }

      // Locked add-with-dedup: another pi process may race the same
      // /key-add call (or a prior add-then-refresh). Read disk INSIDE the
      // lock; dedup by refresh against disk, not in-memory state.
      let alreadyPresent = false;
      await saveConfigLocked((onDisk) => {
        if (onDisk.some((entry) => entry.refresh === credential.refresh)) {
          alreadyPresent = true;
          return onDisk;
        }
        onDisk.push(credential);
        return onDisk;
      });

      // Re-sync in-memory from disk — picks up the new entry plus any
      // concurrent foreign appends that landed during the lock wait.
      credentials = readConfigCredentials();

      if (alreadyPresent) {
        ctx.ui.notify(`Credential already in pool (${credentials.length} total)`, "info");
        return;
      }

      currentIndex = 0;
      rotated = false;
      await syncProvider(ctx);

      const msg = credentials.length >= 2
        ? `Credential added — pool now has ${credentials.length} credentials, rotation active`
        : `Credential added — pool now has ${credentials.length} credential, need ≥2 for rotation`;
      ctx.ui.notify(msg, "info");
    },
  });

  pi.registerCommand("key-reset", {
    description: "Reset key rotation back to credential 1",
    async handler(_args, ctx) {
      if (credentials.length < 2) {
        ctx.ui.notify("Key rotation not active (need ≥2 credentials)", "info");
        return;
      }
      currentIndex = 0;
      rotated = false;
      await syncProvider(ctx);
      ctx.ui.notify("Key rotation reset to credential 1", "info");
    },
  });

  // --- Lifecycle ---

  pi.on("session_start", async (_event, ctx) => {
    // Always reset — handles /reload and session transitions cleanly
    credentials = readConfigCredentials();
    currentIndex = 0;
    rotated = false;
    fallbackActive = false;
    proactiveReauthState.disabledForRefresh = null;
    proactiveRefreshCtx = ctx;
    ctx.ui.setStatus(REAUTH_STATUS_KEY, undefined);
    await syncProvider(ctx);

    if (LegacyFileAuthStorageBackend && !refreshTimer) {
      refreshTimer = setInterval(() => {
        const timerCtx = proactiveRefreshCtx;
        if (!timerCtx) return;
        proactivelyRefreshAnthropic(timerCtx).catch((err) =>
          console.warn(`[anthropic-oauth] proactive refresh tick error: ${err instanceof Error ? err.message : String(err)}`),
        );
      }, REFRESH_CHECK_INTERVAL_MS);
      refreshTimer.unref?.();
    }
    // Immediate check on versions with the legacy backend.
    if (LegacyFileAuthStorageBackend) {
      void proactivelyRefreshAnthropic(ctx).catch((err) =>
        console.warn(`[anthropic-oauth] proactive refresh initial error: ${err instanceof Error ? err.message : String(err)}`),
      );
    }

    // T-095: cross-process auth.json watcher. Set up AFTER the refresh timer
    // so the initial-tick refresh is not racing an uninitialised watcher.
    if (!authWatcher) {
      try {
        authWatcher = watch(AUTH_PATH, { persistent: false }, (eventType) => {
          if (eventType !== "change" && eventType !== "rename") return;
          if (authWatchDebounce) clearTimeout(authWatchDebounce);
          authWatchDebounce = setTimeout(() => {
            authWatchDebounce = null;
            try {
              handleAuthJsonChange({
                readCurrent: () => readAnthropicCredential(),
                getBound: () => boundAccessToken,
                getLastWritten: () => lastWrittenAccessToken,
                getFallbackActive: () => fallbackActive,
                getCredentials: () => credentials,
                getCurrentIndex: () => currentIndex,
                rebindWith: (disk) => rebindFromAuthJson(disk.access),
                appendCredential: (newCred) => {
                  credentials.push(newCred);
                  currentIndex = 0;
                },
                persistAppendedCredential: (newCred) => {
                  void saveConfigLocked((onDisk) =>
                    onDisk.some((c) => c.refresh === newCred.refresh) ? onDisk : [...onDisk, newCred],
                  ).catch((err) => {
                    console.warn(`[anthropic-oauth] watcher appendCredential failed: ${err instanceof Error ? err.message : String(err)}`);
                  });
                },
                clearProactiveReauthForCredential: (disk) => {
                  clearProactiveReauthForRefresh(ctx, disk.refresh);
                },
                updatePoolSlot: (idx, newCred, oldRefresh) => {
                  // In-memory update is synchronous; disk persist is
                  // a locked async operation that reconciles with foreign
                  // writes (no-op if disk slot already advanced).
                  credentials[idx] = newCred;
                  void persistWatcherPoolSlot(oldRefresh, newCred).catch((err) => {
                    console.warn(`[anthropic-oauth] watcher persistPool failed: ${err instanceof Error ? err.message : String(err)}`);
                  });
                },
              });
            } catch (err) {
              console.warn(`[anthropic-oauth] auth.json watcher error: ${err instanceof Error ? err.message : String(err)}`);
            }
          }, AUTH_WATCH_DEBOUNCE_MS);
          authWatchDebounce.unref?.();
        });
        authWatcher.on("error", (err) => {
          console.warn(`[anthropic-oauth] auth.json watcher error: ${err instanceof Error ? err.message : String(err)}`);
        });
      } catch (err) {
        console.warn(`[anthropic-oauth] auth.json watcher setup failed (continuing without it): ${err instanceof Error ? err.message : String(err)}`);
        authWatcher = null;
      }
    }
  });

  pi.on("agent_end", async (event: AgentEndEvent, ctx) => {
    if (credentials.length < 2) return;

    const lastAssistant = findLastAssistant(event.messages);
    if (!lastAssistant) return;

    // Success path: clear rotated indicator
    if (lastAssistant.stopReason !== "error") {
      if (rotated) {
        rotated = false;
        updateStatus(ctx);
      }
      return;
    }

    // Error path: check if the active anthropic credential should be removed or rotated
    const provider = lastAssistant.provider ?? "";
    if (provider !== "anthropic") return;
    if (!lastAssistant.errorMessage) return;

    // During fallback (transient refresh failure put us on pi core's auth.json
    // credential), any auth/rate-limit error is NOT attributable to pool[currentIndex].
    // Skip pool manipulation until a successful syncProvider clears the flag.
    if (fallbackActive) {
      console.warn(`[key-rotation] agent_end error while fallbackActive — skipping pool manipulation; error: ${lastAssistant.errorMessage.slice(0, 200)}`);
      return;
    }

    if (AUTH_ERROR_RE.test(lastAssistant.errorMessage)) {
      await removeCurrentCredential(ctx);
      return;
    }

    if (!RATE_LIMIT_RE.test(lastAssistant.errorMessage)) return;

    // Rotate to next credential
    currentIndex = (currentIndex + 1) % credentials.length;
    rotated = true;
    await syncProvider(ctx);
    ctx.ui.notify(`Key rotated to ${currentIndex + 1}/${credentials.length} (rate limited)`, "warning");
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (authWatchDebounce) {
      clearTimeout(authWatchDebounce);
      authWatchDebounce = null;
    }
    if (authWatcher) {
      try {
        authWatcher.close();
      } catch (err) {
        console.warn(`[anthropic-oauth] auth.json watcher close error: ${err instanceof Error ? err.message : String(err)}`);
      }
      authWatcher = null;
    }
    proactiveRefreshCtx = null;
    ctx.ui.setStatus(STATUS_KEY, undefined);
    ctx.ui.setStatus(REAUTH_STATUS_KEY, undefined);
  });
}
