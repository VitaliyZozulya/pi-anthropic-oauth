import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { convertPiMessagesToAnthropic } from "./convert.ts";
import type { Message } from "@earendil-works/pi-ai";

const ts = Date.now();

function user(text: string): Message {
  return { role: "user", content: text, timestamp: ts };
}

function assistant(blocks: Message extends { content: infer C } ? (C extends (infer B)[] ? B : never) : never): Message {
  return {
    role: "assistant",
    content: Array.isArray(blocks) ? blocks : [blocks],
    api: "anthropic" as never,
    provider: "anthropic" as never,
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: ts,
  } as Message;
}

function toolResult(toolCallId: string, text: string): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "test",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  } as Message;
}

describe("convertPiMessagesToAnthropic tool-boundary truncation", () => {
  it("preserves a valid multi-tool batch", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
        { type: "toolCall", id: "b", name: "Write", arguments: {} },
      ] as never),
      toolResult("a", "result-a"),
      toolResult("b", "result-b"),
      user("thanks"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    // Should have: user, assistant(2 tool_use), user(2 tool_result), user
    assert.equal(result.length, 4);
    assert.equal(result[0].role, "user");
    assert.equal(result[1].role, "assistant");
    const assistantContent = result[1].content as { type: string }[];
    assert.equal(assistantContent.filter((b) => b.type === "tool_use").length, 2);
    assert.equal(result[2].role, "user");
    const toolResults = (result[2].content as { type: string }[]).filter((b) => b.type === "tool_result");
    assert.equal(toolResults.length, 2);
    assert.equal(result[3].role, "user");
  });

  it("truncates an incomplete tool batch (missing result)", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
        { type: "toolCall", id: "b", name: "Write", arguments: {} },
      ] as never),
      toolResult("a", "result-a"),
      // missing toolResult for "b"
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    // Should truncate at the assistant — only user("hello") survives
    assert.equal(result.length, 1);
    assert.equal(result[0].role, "user");
  });

  it("truncates when result IDs don't match call IDs", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
      ] as never),
      toolResult("wrong-id", "result"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.equal(result.length, 1);
    assert.equal(result[0].role, "user");
  });

  it("truncates orphaned toolResult messages", () => {
    const messages: Message[] = [
      user("hello"),
      toolResult("orphan", "result"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.equal(result.length, 1);
    assert.equal(result[0].role, "user");
  });

  it("preserves valid exchange then truncates at broken one", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
      ] as never),
      toolResult("a", "ok"),
      user("next"),
      assistant([
        { type: "toolCall", id: "b", name: "Write", arguments: {} },
        { type: "toolCall", id: "c", name: "Edit", arguments: {} },
      ] as never),
      toolResult("b", "ok"),
      // missing "c"
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    // First valid exchange + "next" user msg survive; broken second exchange truncated
    // user("hello"), assistant(tool_use "a"), user(tool_result "a"), user("next")
    assert.equal(result.length, 4);
    assert.equal(result[0].role, "user");
    assert.equal(result[1].role, "assistant");
    assert.equal(result[2].role, "user"); // tool_result for "a"
    assert.equal(result[3].role, "user"); // "next"
  });

  it("keeps assistant with only text/thinking (no toolCalls)", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([{ type: "text", text: "just text" }] as never),
      user("ok"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.equal(result.length, 3);
    assert.equal(result[1].role, "assistant");
  });

  it("preserves valid mixed assistant turn (text + thinking + toolCall)", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "text", text: "Let me check" },
        { type: "thinking", thinking: "reasoning here" },
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
      ] as never),
      toolResult("a", "file contents"),
      user("thanks"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.equal(result.length, 4);
    assert.equal(result[1].role, "assistant");
    const content = result[1].content as { type: string }[];
    assert.equal(content.length, 3); // text + text(thinking) + tool_use
    assert.equal(content[0].type, "text");
    assert.equal(content[1].type, "text");
    assert.equal(content[2].type, "tool_use");
  });

  it("truncates invalid mixed assistant turn (text + toolCall with mismatched results)", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "text", text: "Let me check" },
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
        { type: "toolCall", id: "b", name: "Write", arguments: {} },
      ] as never),
      toolResult("a", "ok"),
      // missing "b"
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.equal(result.length, 1);
    assert.equal(result[0].role, "user");
  });

  it("truncates duplicate toolCall IDs", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
        { type: "toolCall", id: "a", name: "Write", arguments: {} },
      ] as never),
      toolResult("a", "result-1"),
      toolResult("a", "result-2"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.equal(result.length, 1);
    assert.equal(result[0].role, "user");
  });

  it("truncates duplicate toolResult IDs", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
        { type: "toolCall", id: "b", name: "Write", arguments: {} },
      ] as never),
      toolResult("a", "result-1"),
      toolResult("a", "result-dup"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.equal(result.length, 1);
    assert.equal(result[0].role, "user");
  });

  it("truncates extra tool results beyond what was called", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
      ] as never),
      toolResult("a", "ok"),
      toolResult("extra", "extra"), // extra result not in calls
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    // The assistant has 1 call, but 2 results follow — mismatch, truncate
    assert.equal(result.length, 1);
    assert.equal(result[0].role, "user");
  });
});
