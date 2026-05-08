import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAnthropicAuthMode } from "./stream.ts";

describe("T-121: Anthropic stream auth mode", () => {
  it("fails fast only for the unresolved OAuth sentinel", () => {
    assert.deepEqual(getAnthropicAuthMode("ANTHROPIC_MAX_API_KEY"), {
      apiKeyIsOAuth: false,
      headerOAuthToken: undefined,
      isOAuth: false,
      missingOAuthCredential: true,
    });
  });

  it("preserves real API-key mode", () => {
    const mode = getAnthropicAuthMode("sk-ant-api03-real");
    assert.equal(mode.isOAuth, false);
    assert.equal(mode.missingOAuthCredential, false);
  });

  it("detects OAuth access tokens from apiKey", () => {
    const mode = getAnthropicAuthMode("sk-ant-oat-real");
    assert.equal(mode.apiKeyIsOAuth, true);
    assert.equal(mode.isOAuth, true);
    assert.equal(mode.missingOAuthCredential, false);
  });

  it("detects rotated OAuth bearer header even when apiKey is the sentinel", () => {
    const mode = getAnthropicAuthMode("ANTHROPIC_MAX_API_KEY", {
      authorization: "Bearer sk-ant-oat-rotated",
    });
    assert.equal(mode.apiKeyIsOAuth, false);
    assert.equal(mode.headerOAuthToken, "sk-ant-oat-rotated");
    assert.equal(mode.isOAuth, true);
    assert.equal(mode.missingOAuthCredential, false);
  });

  it("accepts canonical Authorization header casing", () => {
    const mode = getAnthropicAuthMode("ANTHROPIC_MAX_API_KEY", {
      Authorization: "Bearer sk-ant-oat-rotated",
    });
    assert.equal(mode.headerOAuthToken, "sk-ant-oat-rotated");
    assert.equal(mode.isOAuth, true);
    assert.equal(mode.missingOAuthCredential, false);
  });

  it("uses the canonical Authorization header instead of adding a stale OAuth apiKey header", () => {
    const mode = getAnthropicAuthMode("sk-ant-oat-stale", {
      Authorization: "Bearer sk-ant-oat-rotated",
    });
    assert.equal(mode.apiKeyIsOAuth, true);
    assert.equal(mode.headerOAuthToken, "sk-ant-oat-rotated");
    assert.equal(mode.isOAuth, true);
    assert.equal(mode.missingOAuthCredential, false);
  });
});
