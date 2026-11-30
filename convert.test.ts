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

type Block = { type: string; id?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };

function roles(params: { role: string }[]): string[] {
  return params.map((m) => m.role);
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

describe("convertPiMessagesToAnthropic tool-exchange repair", () => {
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

  it("repairs a pending ask_user_question call from a closed session and keeps later turns", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "text", text: "Which option?" },
        { type: "toolCall", id: "ask-1", name: "ask_user_question", arguments: { questions: [] } },
      ] as never),
      // session closed while the picker was open: no toolResult persisted
      user("new question after reopen"),
      assistant([{ type: "text", text: "answer" }] as never),
      user("latest turn"),
    ];

    const result = convertPiMessagesToAnthropic(messages, true);

    assert.deepEqual(roles(result), ["user", "assistant", "user", "user", "assistant", "user"]);
    const toolUse = (result[1].content as Block[]).find((b) => b.type === "tool_use")!;
    assert.deepEqual(result[2].content, [
      { type: "tool_result", tool_use_id: toolUse.id, content: "No result provided", is_error: true },
    ]);
    assert.equal(result[3].content, "new question after reopen");
    assert.equal(result[5].content, "latest turn");
  });

  it("synthesizes a result at end of transcript", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([{ type: "toolCall", id: "a", name: "Read", arguments: {} }] as never),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.deepEqual(roles(result), ["user", "assistant", "user"]);
    const [block] = result[2].content as Block[];
    assert.equal(block.tool_use_id, "a");
    assert.equal(block.content, "No result provided");
    assert.equal(block.is_error, true);
  });

  it("keeps real results and synthesizes missing ones for partial coverage", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
        { type: "toolCall", id: "b", name: "Write", arguments: {} },
        { type: "toolCall", id: "c", name: "Edit", arguments: {} },
      ] as never),
      toolResult("b", "result-b"),
      user("next"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.deepEqual(roles(result), ["user", "assistant", "user", "user"]);
    const results = result[2].content as Block[];
    assert.deepEqual(
      results.map((b) => [b.tool_use_id, b.content, b.is_error]),
      [
        ["b", "result-b", false],
        ["a", "No result provided", true],
        ["c", "No result provided", true],
      ],
    );
    assert.equal(result[3].content, "next");
  });

  it("drops orphan, unknown and duplicate toolResults individually", () => {
    const messages: Message[] = [
      user("hello"),
      toolResult("orphan", "orphan"),
      assistant([{ type: "toolCall", id: "a", name: "Read", arguments: {} }] as never),
      toolResult("a", "ok"),
      toolResult("a", "dup"),
      toolResult("unknown", "unknown"),
      user("after"),
      assistant([{ type: "text", text: "done" }] as never),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.deepEqual(roles(result), ["user", "assistant", "user", "user", "assistant"]);
    assert.deepEqual(
      (result[2].content as Block[]).map((b) => [b.tool_use_id, b.content]),
      [["a", "ok"]],
    );
    assert.equal(result[3].content, "after");
  });

  it("gives duplicate toolCall IDs unique tool_use ids and pairs results in order", () => {
    const messages: Message[] = [
      user("hello"),
      assistant([
        { type: "toolCall", id: "a", name: "Read", arguments: {} },
        { type: "toolCall", id: "a", name: "Write", arguments: {} },
      ] as never),
      toolResult("a", "result-1"),
      toolResult("a", "result-2"),
      user("next"),
      assistant([{ type: "toolCall", id: "a", name: "Edit", arguments: {} }] as never),
      toolResult("a", "result-3"),
      user("last"),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.deepEqual(roles(result), ["user", "assistant", "user", "user", "assistant", "user", "user"]);
    const ids = [result[1], result[4]].flatMap((m) =>
      (m.content as Block[]).filter((b) => b.type === "tool_use").map((b) => b.id),
    );
    assert.deepEqual(ids, ["a", "a_1", "a_2"]);
    assert.deepEqual(
      [result[2], result[5]].flatMap((m) => (m.content as Block[]).map((b) => [b.tool_use_id, b.content])),
      [
        ["a", "result-1"],
        ["a_1", "result-2"],
        ["a_2", "result-3"],
      ],
    );
    assert.equal(result[6].content, "last");
  });

  it("skips aborted/error assistant turns with tool calls and keeps later messages", () => {
    const messages: Message[] = [
      user("hello"),
      { ...assistant([{ type: "toolCall", id: "a", name: "Read", arguments: {} }] as never), stopReason: "aborted" } as Message,
      toolResult("a", "partial"),
      user("retry"),
      { ...assistant([{ type: "toolCall", id: "b", name: "Read", arguments: {} }] as never), stopReason: "error" } as Message,
      user("again"),
      assistant([{ type: "text", text: "ok" }] as never),
    ];

    const result = convertPiMessagesToAnthropic(messages, false);

    assert.deepEqual(roles(result), ["user", "user", "user", "assistant"]);
    assert.ok(result.every((m) => !Array.isArray(m.content) || m.content.every((b) => b.type !== "tool_use" && b.type !== "tool_result")));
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

});
