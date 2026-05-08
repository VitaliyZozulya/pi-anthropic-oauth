// Unit tests for extensions/anthropic-oauth/index.ts — rebind + applyRefreshResult.
// Covers the B-069 provider header re-bind after proactive refresh.
// Runs via: npx tsx --test extensions/anthropic-oauth/rebind.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  rebindAnthropicOAuthProvider,
  applyRefreshResult,
  completeProactiveRefresh,
  handleAuthJsonChange,
  shouldSkipProactiveRefreshForReauth,
  noteProactiveRefreshFailure,
  clearProactiveRefreshReauthState,
} from "./index.ts";

const makeCred = (access: string, refresh: string) => ({
  access,
  refresh,
  expires: Date.now() + 60_000,
});

const makeDone = (oldRefresh: string, newAccess: string) => ({
  oldRefresh,
  newCred: makeCred(newAccess, oldRefresh),
});

// --- Subsection A: Isolated rebindAnthropicOAuthProvider tests (4) ---

describe("B-069: rebindAnthropicOAuthProvider", () => {
  it("unregisters anthropic then re-registers with fresh Authorization header", () => {
    const calls: Array<{ op: "unregister" | "register"; name: string; config?: any }> = [];
    const fakePi = {
      unregisterProvider: (name: string) => { calls.push({ op: "unregister", name }); },
      registerProvider: (name: string, config: any) => { calls.push({ op: "register", name, config }); },
    };

    rebindAnthropicOAuthProvider(fakePi as any, "sk-ant-oat-NEW-TOKEN");

    assert.equal(calls.length, 2, "expected exactly one unregister + one register call");
    assert.deepEqual(calls[0], { op: "unregister", name: "anthropic" });
    assert.equal(calls[1].op, "register");
    assert.equal(calls[1].name, "anthropic");
    assert.equal(
      calls[1].config.headers?.authorization,
      "Bearer sk-ant-oat-NEW-TOKEN",
      "next request must use the new baked header",
    );
  });

  it("unregister runs strictly before register (fresh slate before re-bind)", () => {
    let step = 0;
    let unregisterStep = -1;
    let registerStep = -1;
    const fakePi = {
      unregisterProvider: () => { unregisterStep = step++; },
      registerProvider: () => { registerStep = step++; },
    };

    rebindAnthropicOAuthProvider(fakePi as any, "sk-ant-oat-abc");

    assert.equal(unregisterStep, 0, "unregister must be the first call");
    assert.equal(registerStep, 1, "register must be the second call");
  });

  it("delegates to registerAnthropicOAuthProvider so oauth/streamSimple/models are preserved", () => {
    let capturedConfig: any = null;
    const fakePi = {
      unregisterProvider: () => {},
      registerProvider: (_name: string, config: any) => { capturedConfig = config; },
    };

    rebindAnthropicOAuthProvider(fakePi as any, "sk-ant-oat-xyz");

    assert.equal(capturedConfig.baseUrl, "https://api.anthropic.com");
    assert.equal(capturedConfig.api, "anthropic-max-api");
    assert.ok(Array.isArray(capturedConfig.models) && capturedConfig.models.length > 0);
    assert.ok(capturedConfig.oauth && typeof capturedConfig.oauth.refreshToken === "function");
    assert.equal(typeof capturedConfig.streamSimple, "function");
    assert.equal(capturedConfig.headers.authorization, "Bearer sk-ant-oat-xyz");
  });

  it("produces distinct Authorization headers for distinct tokens", () => {
    const headers: string[] = [];
    const fakePi = {
      unregisterProvider: () => {},
      registerProvider: (_name: string, config: any) => { headers.push(config.headers.authorization); },
    };

    rebindAnthropicOAuthProvider(fakePi as any, "tok1");
    rebindAnthropicOAuthProvider(fakePi as any, "tok2");
    rebindAnthropicOAuthProvider(fakePi as any, "tok3");

    assert.deepEqual(headers, ["Bearer tok1", "Bearer tok2", "Bearer tok3"]);
  });
});

// --- Subsection B: Integration applyRefreshResult tests (6) ---

describe("B-069: applyRefreshResult", () => {
  it("rebinds exactly once with the new bearer when the just-refreshed slot IS the current slot", () => {
    const creds = [makeCred("OLD-A", "r-A"), makeCred("OLD-B", "r-B")];
    let rebindCalls = 0;
    let accessSeenByRebind: string | null = null;

    applyRefreshResult({
      credentials: creds,
      currentIndex: 1,
      fallbackActive: false,
      done: makeDone("r-B", "NEW-B"),
      rebind: () => { rebindCalls++; accessSeenByRebind = creds[1].access; },
      persistPool: () => {},
    });

    assert.equal(rebindCalls, 1, "rebind must be called exactly once under the guard");
    assert.equal(accessSeenByRebind, "NEW-B", "when rebind ran, credentials[currentIndex].access must already be the new bearer (step 1 before step 2)");
    assert.equal(creds[1].access, "NEW-B", "in-memory pool was updated in place");
  });

  it("does not rebind when agent_end rotated currentIndex away from the just-refreshed slot", () => {
    const creds = [makeCred("OLD-A", "r-A"), makeCred("OLD-B", "r-B")];
    let rebindCalls = 0;

    applyRefreshResult({
      credentials: creds,
      currentIndex: 0,
      fallbackActive: false,
      done: makeDone("r-B", "NEW-B"),
      rebind: () => { rebindCalls++; },
      persistPool: () => {},
    });

    assert.equal(rebindCalls, 0, "rebind MUST NOT fire when the refreshed slot is no longer current");
    assert.equal(creds[1].access, "NEW-B", "in-memory pool is still updated for the refreshed slot");
  });

  it("rebinds when the pool has one credential and the refreshed slot is current", () => {
    const creds = [makeCred("OLD-A", "r-A")];
    let rebindCalls = 0;

    applyRefreshResult({
      credentials: creds,
      currentIndex: 0,
      fallbackActive: false,
      done: makeDone("r-A", "NEW-A"),
      rebind: () => { rebindCalls++; },
      persistPool: () => {},
    });

    assert.equal(rebindCalls, 1, "single-credential proactive refresh must rebind the baked header");
    assert.equal(creds[0].access, "NEW-A", "in-memory pool is updated before rebind");
  });

  it("does not rebind when fallbackActive is true (transient-failure fallback uses no baked header)", () => {
    const creds = [makeCred("OLD-A", "r-A"), makeCred("OLD-B", "r-B")];
    let rebindCalls = 0;

    applyRefreshResult({
      credentials: creds,
      currentIndex: 1,
      fallbackActive: true,
      done: makeDone("r-B", "NEW-B"),
      rebind: () => { rebindCalls++; },
      persistPool: () => {},
    });

    assert.equal(rebindCalls, 0, "fallback path never bakes a header, so it must never rebind");
    assert.equal(creds[1].access, "NEW-B", "in-memory pool is still updated");
  });

  it("returns cleanly when the pool is empty; call-site logic owns empty-pool rebind", () => {
    const creds: ReturnType<typeof makeCred>[] = [];
    let rebindCalls = 0;
    let persistCalls = 0;

    applyRefreshResult({
      credentials: creds,
      currentIndex: 0,
      fallbackActive: false,
      done: makeDone("r-A", "NEW-A"),
      rebind: () => { rebindCalls++; },
      persistPool: () => { persistCalls++; },
    });

    assert.equal(rebindCalls, 0, "empty pool has no current slot for applyRefreshResult to rebind");
    assert.equal(persistCalls, 0, "empty pool has no slot to persist by old refresh");
  });

  it("does not unwind the rebind when persistPool throws after the rebind has already run", () => {
    const creds = [makeCred("OLD-A", "r-A"), makeCred("OLD-B", "r-B")];
    let rebindCalls = 0;
    let persistCalls = 0;

    applyRefreshResult({
      credentials: creds,
      currentIndex: 1,
      fallbackActive: false,
      done: makeDone("r-B", "NEW-B"),
      rebind: () => { rebindCalls++; },
      persistPool: () => { persistCalls++; throw new Error("simulated EACCES on key-rotation.json"); },
    });

    assert.equal(rebindCalls, 1, "rebind must have run BEFORE persistPool (Finding 2 ordering invariant)");
    assert.equal(persistCalls, 1, "persistPool was attempted");
    assert.equal(creds[1].access, "NEW-B", "in-memory pool update was not reverted by the persistPool failure");
  });
});

// --- Subsection C: Proactive-refresh call-site edge cases (3) ---

describe("T-117: completeProactiveRefresh", () => {
  it("rebinds by refreshed access token when the rotation pool is empty", () => {
    const creds: ReturnType<typeof makeCred>[] = [];
    const accessRebinds: string[] = [];

    completeProactiveRefresh({
      credentials: creds,
      currentIndex: 0,
      fallbackActive: false,
      done: makeDone("r-A", "NEW-A"),
      rebindCurrent: () => { throw new Error("empty pool must not use current-slot rebind"); },
      rebindAccess: (access) => { accessRebinds.push(access); },
      persistPool: () => { throw new Error("empty pool has no old refresh slot to persist"); },
    });

    assert.deepEqual(accessRebinds, ["NEW-A"]);
  });

  it("does not empty-pool rebind while fallbackActive is true", () => {
    const creds: ReturnType<typeof makeCred>[] = [];
    let accessRebinds = 0;

    completeProactiveRefresh({
      credentials: creds,
      currentIndex: 0,
      fallbackActive: true,
      done: makeDone("r-A", "NEW-A"),
      rebindCurrent: () => {},
      rebindAccess: () => { accessRebinds++; },
      persistPool: () => {},
    });

    assert.equal(accessRebinds, 0);
  });

  it("single-credential proactive refresh plus the self-watch event produces exactly one rebind", () => {
    const creds = [makeCred("OLD-A", "r-A")];
    const done = makeDone("r-A", "NEW-A");
    let rebindCalls = 0;

    completeProactiveRefresh({
      credentials: creds,
      currentIndex: 0,
      fallbackActive: false,
      done,
      rebindCurrent: () => { rebindCalls++; },
      rebindAccess: () => { rebindCalls++; },
      persistPool: () => {},
    });

    handleAuthJsonChange({
      readCurrent: () => done.newCred,
      getBound: () => "NEW-A",
      getLastWritten: () => "NEW-A",
      getFallbackActive: () => false,
      getCredentials: () => creds,
      getCurrentIndex: () => 0,
      rebindWith: () => { rebindCalls++; },
      appendCredential: () => { throw new Error("self-watch must not append"); },
      persistAppendedCredential: () => { throw new Error("self-watch must not persist append"); },
      updatePoolSlot: () => { throw new Error("self-watch must not update pool"); },
    });

    assert.equal(rebindCalls, 1, "applyRefreshResult rebinds once; self-watch guard suppresses a second rebind");
  });
});

// --- Subsection D: Proactive-refresh reauth latch (5) ---

describe("T-121: proactive refresh reauth latch", () => {
  it("latches reauth-required failures for the failed refresh token", () => {
    const state = { disabledForRefresh: null as string | null };

    const latched = noteProactiveRefreshFailure(
      state,
      "r-A",
      new Error("Token refresh failed: 400 {\"error\":\"invalid_grant\"}"),
    );

    assert.equal(latched, true);
    assert.equal(state.disabledForRefresh, "r-A");
    assert.equal(shouldSkipProactiveRefreshForReauth(state, "r-A"), true);
  });

  it("skips only the same refresh token", () => {
    const state = { disabledForRefresh: "r-A" };

    assert.equal(shouldSkipProactiveRefreshForReauth(state, "r-A"), true);
    assert.equal(shouldSkipProactiveRefreshForReauth(state, "r-B"), false);
  });

  it("does not latch transient refresh failures", () => {
    const state = { disabledForRefresh: null as string | null };

    const latched = noteProactiveRefreshFailure(
      state,
      "r-A",
      new Error("Token refresh failed: 503 Service Unavailable"),
    );

    assert.equal(latched, false);
    assert.equal(state.disabledForRefresh, null);
  });

  it("does not clear on the same token but clears when auth.json has a different refresh token", () => {
    const state = { disabledForRefresh: "r-A" };

    assert.equal(clearProactiveRefreshReauthState(state, "r-A"), false);
    assert.equal(state.disabledForRefresh, "r-A");
    assert.equal(clearProactiveRefreshReauthState(state, "r-B"), true);
    assert.equal(state.disabledForRefresh, null);
  });

  it("clears after a successful refresh", () => {
    const state = { disabledForRefresh: "r-A" };

    assert.equal(clearProactiveRefreshReauthState(state), true);
    assert.equal(state.disabledForRefresh, null);
  });
});
