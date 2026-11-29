import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/messages.js";
import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import { getAnthropicAuthMode, streamAnthropicOAuth } from "./stream.ts";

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

it("replays Pi 1.6 prompt and tool state before and after a tool result", async (t) => {
  const requests: MessageCreateParamsStreaming[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    const message = {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: model.id,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const first = requests.length === 1;
    const events = [
      { type: "message_start", message },
      {
        type: "content_block_start", index: 0,
        content_block: first
          ? { type: "tool_use", id: "toolu_test", name: "Read", input: {} }
          : { type: "text", text: "Done" },
      },
      ...(first ? [{
        type: "content_block_delta", index: 0,
        delta: { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' },
      }] : []),
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      },
      { type: "message_stop" },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const model: Model<"anthropic-messages"> = {
    id: "test-opus", name: "Test Opus", api: "anthropic-messages", provider: "anthropic",
    baseUrl: "https://anthropic.invalid", reasoning: false, input: ["text"],
    contextWindow: 10000, maxTokens: 3000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const tool = (name: string, description = name) => ({
    name, description, parameters: { type: "object", properties: {} },
  });
  const initial: Message[] = [
    {
      role: "system", content: "Base instructions", timestamp: 0,
      sections: { workspace: "Initial workspace", retired: "Old instructions" },
      toolsAdded: [tool("read"), tool("bash"), tool("custom_lookup")],
    },
    { role: "user", content: "Read the fixture", timestamp: 1 },
  ];
  const options = { apiKey: "sk-ant-oat-test-fixture" };
  const response = await streamAnthropicOAuth(model, normalizeContext({ messages: initial }), options).result();
  const prompt = (request: MessageCreateParamsStreaming) => {
    assert.ok(Array.isArray(request.system));
    return request.system.map((part) => part.text).join("\n\n");
  };
  assert.match(prompt(requests[0]), /Base instructions\n\nInitial workspace\n\nOld instructions/);
  assert.deepEqual(requests[0].tools?.map((entry) => entry.name), ["Read", "Bash", "custom_lookup"]);
  assert.deepEqual(requests[0].messages, [{ role: "user", content: "Read the fixture" }]);
  assert.equal(response.stopReason, "toolUse", response.errorMessage);
  assert.deepEqual(response.content, [{
    type: "toolCall", id: "toolu_test", name: "read", arguments: { path: "fixture.txt" },
  }]);

  const followUp: Message[] = [
    ...initial,
    response,
    {
      role: "toolResult", toolCallId: "toolu_test", toolName: "read", timestamp: 3,
      content: [{ type: "text", text: "Fixture result" }], isError: false,
    },
    {
      role: "system", content: "Follow-up instructions", timestamp: 4,
      sections: { workspace: "Updated workspace", retired: null },
      toolsAdded: [tool("read", "Updated Read description"), tool("grep")],
      toolsRemoved: [{ name: "bash" }],
    },
  ];
  const final = await streamAnthropicOAuth(model, normalizeContext({ messages: followUp }), options).result();
  assert.equal(final.stopReason, "stop", final.errorMessage);
  assert.match(prompt(requests[1]), /Base instructions\n\nFollow-up instructions\n\nUpdated workspace$/);
  assert.doesNotMatch(prompt(requests[1]), /Initial workspace|Old instructions/);
  assert.deepEqual(requests[1].tools?.map((entry) => entry.name), ["Read", "custom_lookup", "Grep"]);
  assert.equal(requests[1].tools?.[0]?.description, "Updated Read description");
  assert.deepEqual(requests[1].messages, [
    { role: "user", content: "Read the fixture" },
    { role: "assistant", content: [{
      type: "tool_use", id: "toolu_test", name: "Read", input: { path: "fixture.txt" },
    }] },
    { role: "user", content: [{
      type: "tool_result", tool_use_id: "toolu_test", is_error: false,
      content: "Fixture result", cache_control: { type: "ephemeral" },
    }] },
  ]);
});
