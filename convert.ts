import type { ContentBlockParam, MessageParam, ToolResultBlockParam, ToolUnion } from "@anthropic-ai/sdk/resources/messages.js";

type ToolResultContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: {
        type: "base64";
        media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
        data: string;
      };
    };
import type {
  ImageContent,
  Message,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { sanitizeSurrogates } from "./prompt.ts";

export type IndexedBlock =
  | (TextContent & { index: number })
  | (ThinkingContent & { index: number; thinkingSignature?: string })
  | (ToolCall & { index: number; partialJson: string });

const claudeCodeTools = [
  "Read",
  "Write",
  "Edit",
  "Bash",
  "Grep",
  "Glob",
  "AskUserQuestion",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
] as const;
const claudeCodeToolLookup = new Map(claudeCodeTools.map((name) => [name.toLowerCase(), name]));

export function toClaudeCodeToolName(name: string): string {
  return claudeCodeToolLookup.get(name.toLowerCase()) ?? name;
}

export function fromClaudeCodeToolName(name: string, tools?: Tool[]): string {
  const lower = name.toLowerCase();
  return tools?.find((tool) => tool.name.toLowerCase() === lower)?.name ?? name;
}

/**
 * Convert a Pi transcript to Anthropic messages, repairing invalid tool exchanges
 * locally instead of truncating (mirrors pi-ai transformMessages semantics):
 * - errored/aborted assistant turns are skipped entirely (pi-ai does the same);
 * - every tool_use gets its own unique Anthropic id, so duplicate Pi call ids stay
 *   valid; results are paired to calls in order (first unanswered call with that id);
 * - toolCalls without a result in the immediately following toolResult run get a
 *   synthetic `No result provided` error tool_result appended to that batch;
 * - toolResults that match no unanswered call of the preceding assistant
 *   (orphan, duplicate, unknown id) are dropped individually.
 */
export function convertPiMessagesToAnthropic(
  messages: Message[],
  isOAuth: boolean,
): MessageParam[] {
  const params: MessageParam[] = [];
  const usedToolIds = new Set<string>();

  const newAnthropicToolId = (id: string): string => {
    let base = sanitizeSurrogates(id).replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!base) base = "tool";
    let candidate = base;
    let suffix = 1;
    while (usedToolIds.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    usedToolIds.add(candidate);
    return candidate;
  };

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];

    if (message.role === "user") {
      if (typeof message.content === "string") {
        if (message.content.trim()) params.push({ role: "user", content: sanitizeSurrogates(message.content) });
      } else {
        const blocks: ContentBlockParam[] = message.content.map((item) =>
          item.type === "text"
            ? { type: "text", text: sanitizeSurrogates(item.text) }
            : {
                type: "image",
                source: { type: "base64", media_type: item.mimeType as never, data: item.data },
              },
        );
        if (blocks.length > 0) params.push({ role: "user", content: blocks });
      }
      continue;
    }

    // Orphan toolResult (not directly after a replayed assistant turn): drop it.
    if (message.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;

    const blocks: ContentBlockParam[] = [];
    const calls: { piId: string; anthropicId: string; answered: boolean }[] = [];
    for (const block of message.content) {
      if (block.type === "text" && block.text.trim()) {
        blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
      } else if (block.type === "thinking" && block.thinking.trim()) {
        blocks.push({ type: "text", text: sanitizeSurrogates(block.thinking) });
      } else if (block.type === "toolCall") {
        const anthropicId = newAnthropicToolId(block.id);
        calls.push({ piId: block.id, anthropicId, answered: false });
        blocks.push({
          type: "tool_use",
          id: anthropicId,
          name: isOAuth ? toClaudeCodeToolName(block.name) : block.name,
          input: block.arguments,
        });
      }
    }
    if (blocks.length > 0) params.push({ role: "assistant", content: blocks });

    const toolResults: ToolResultBlockParam[] = [];
    while (messages[i + 1]?.role === "toolResult") {
      const result = messages[++i] as ToolResultMessage;
      const call = calls.find((c) => !c.answered && c.piId === result.toolCallId);
      if (!call) continue; // duplicate / unknown id: drop
      call.answered = true;
      toolResults.push({
        type: "tool_result",
        tool_use_id: call.anthropicId,
        content: convertToolResultContentToAnthropic(result.content),
        is_error: result.isError,
      });
    }
    for (const call of calls) {
      if (call.answered) continue;
      toolResults.push({
        type: "tool_result",
        tool_use_id: call.anthropicId,
        content: "No result provided",
        is_error: true,
      });
    }
    if (toolResults.length > 0) params.push({ role: "user", content: toolResults });
  }

  const last = params.at(-1);
  if (last?.role === "user" && Array.isArray(last.content) && last.content.length > 0) {
    const lastBlock = last.content[last.content.length - 1] as { cache_control?: { type: string } };
    lastBlock.cache_control = { type: "ephemeral" };
  }

  return params;
}

export function convertPiToolsToAnthropic(tools: Tool[], isOAuth: boolean): ToolUnion[] {
  return tools.map((tool) => ({
    name: isOAuth ? toClaudeCodeToolName(tool.name) : tool.name,
    description: tool.description,
    input_schema: {
      type: "object" as const,
      properties: (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {},
      required: (tool.parameters as { required?: string[] }).required ?? [],
    },
  }));
}

function convertToolResultContentToAnthropic(
  content: (TextContent | ImageContent)[],
): string | ToolResultContentBlock[] {
  const hasImages = content.some((block) => block.type === "image");
  if (!hasImages) {
    return sanitizeSurrogates(
      content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );
  }

  const blocks = content.map((block) => {
    if (block.type === "text") return { type: "text" as const, text: sanitizeSurrogates(block.text) };
    return {
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: block.mimeType as ToolResultContentBlock extends { type: "image"; source: infer S }
          ? S extends { media_type: infer M }
            ? M
            : never
          : never,
        data: block.data,
      },
    };
  });

  if (!blocks.some((block) => block.type === "text")) {
    blocks.unshift({ type: "text", text: "(see attached image)" });
  }

  return blocks;
}
