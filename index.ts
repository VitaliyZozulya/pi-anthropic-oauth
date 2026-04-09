import { existsSync, symlinkSync, readFileSync, writeFileSync, mkdirSync, statSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import type { ExtensionAPI, AgentEndEvent } from "@mariozechner/pi-coding-agent";
import { loginAnthropic, refreshAnthropicToken } from "./auth.ts";
import { streamAnthropicOAuth } from "./stream.ts";

const MODELS = [
  {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 128000,
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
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

function ensureClaudeCodeSymlink() {
  const target = join(homedir(), ".pi");
  const link = join(homedir(), ".Claude Code");
  if (existsSync(target) && !existsSync(link)) {
    try {
      symlinkSync(target, link);
    } catch {}
  }
}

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

// --- Key Rotation ---
//
// Reads keys from ~/.pi/agent/key-rotation.json: { "keys": ["sk-ant-oat-...", ...] }
// On rate-limit errors during agent_end, rotates to the next token by re-registering
// the full Anthropic OAuth provider with an Authorization header override. Pi's retry
// logic fires AFTER extension agent_end handlers, so the rotated token is used on the
// next retry attempt.
//
// Commands:
//   /key-add   — capture current Anthropic OAuth token from auth.json into the pool
//   /key-reset — reset rotation back to key 1
//
// Config file must be chmod 600 (same security model as auth.json).

const STATUS_KEY = "key-rotation";
const AGENT_DIR = join(homedir(), ".pi", "agent");
const CONFIG_PATH = join(AGENT_DIR, "key-rotation.json");
const AUTH_PATH = join(AGENT_DIR, "auth.json");

// Matches Anthropic capacity/rate-limit errors. Intentionally narrower than pi's
// full _isRetryableError — network errors and generic 5xx won't be fixed by a
// different API key, only capacity/rate-limit issues will.
const RATE_LIMIT_RE = /overloaded|rate.?limit|429|too many requests|provider.?returned.?error/i;
const AUTH_ERROR_RE = /invalid x-api-key|authentication_error|\b401\b|unauthorized|invalid api key/i;

interface KeyRotationConfig {
  keys: string[];
}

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

/** Read keys from config file. Returns all valid keys regardless of count. */
function readConfigKeys(): string[] {
  const raw = readJsonFile(CONFIG_PATH);
  if (!raw || typeof raw !== "object") return [];
  warnIfInsecure(CONFIG_PATH);

  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.keys)) return [];

  return obj.keys.filter(
    (k): k is string => typeof k === "string" && k.trim().length > 0
  );
}

function saveConfig(config: KeyRotationConfig): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
  chmodSync(CONFIG_PATH, 0o600);
}

function readAnthropicAccessToken(): string | null {
  const raw = readJsonFile(AUTH_PATH);
  if (!raw || typeof raw !== "object") return null;
  const auth = raw as Record<string, unknown>;
  const anthropic = auth.anthropic;
  if (!anthropic || typeof anthropic !== "object") return null;
  const cred = anthropic as Record<string, unknown>;
  if (cred.type !== "oauth" || typeof cred.access !== "string") return null;
  return cred.access;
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

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT === "1") return;

  ensureClaudeCodeSymlink();
  registerAnthropicOAuthProvider(pi);

  // --- Key Rotation State ---

  let keys: string[] = [];
  let currentIndex = 0;
  let rotated = false;

  function updateStatus(ctx: { ui: { setStatus(key: string, text: string | undefined): void } }) {
    if (keys.length < 2) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const suffix = rotated ? " (rotated)" : "";
    ctx.ui.setStatus(STATUS_KEY, `🔑 ${currentIndex + 1}/${keys.length}${suffix}`);
  }

  function makeAuthOverrideHeaders(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}` };
  }

  function syncProvider(ctx: { ui: { setStatus(key: string, text: string | undefined): void } }) {
    pi.unregisterProvider("anthropic");

    if (keys.length < 2) {
      registerAnthropicOAuthProvider(pi);
      updateStatus(ctx);
      return;
    }

    registerAnthropicOAuthProvider(pi, makeAuthOverrideHeaders(keys[currentIndex]));
    updateStatus(ctx);
  }

  function removeCurrentKey(ctx: {
    ui: {
      notify(message: string, level: "info" | "warning" | "error"): void;
      setStatus(key: string, text: string | undefined): void;
    };
  }) {
    const removedKeyNumber = currentIndex + 1;
    keys.splice(currentIndex, 1);
    saveConfig({ keys });

    if (keys.length === 0) {
      currentIndex = 0;
      rotated = false;
      syncProvider(ctx);
      ctx.ui.notify(`Removed invalid key ${removedKeyNumber}; pool is now empty`, "error");
      return;
    }

    if (currentIndex >= keys.length) {
      currentIndex = 0;
    }
    rotated = false;
    syncProvider(ctx);
    ctx.ui.notify(`Removed invalid key ${removedKeyNumber}; ${keys.length} key${keys.length === 1 ? "" : "s"} remain`, "warning");
  }

  // --- Commands ---

  pi.registerCommand("key-add", {
    description: "Add current Anthropic OAuth token to key rotation pool",
    async handler(_args, ctx) {
      const token = readAnthropicAccessToken();
      if (!token) {
        ctx.ui.notify("No Anthropic OAuth token in auth.json. Run /login first.", "error");
        return;
      }

      // Load existing keys (including pools with <2 keys)
      const existing = readConfigKeys();
      if (existing.includes(token)) {
        ctx.ui.notify(`Token already in pool (${existing.length} keys total)`, "info");
        return;
      }

      existing.push(token);
      saveConfig({ keys: existing });

      // Reload into runtime
      keys = existing;
      currentIndex = 0;
      rotated = false;
      syncProvider(ctx);

      const msg = keys.length >= 2
        ? `Key added — pool now has ${keys.length} keys, rotation active`
        : `Key added — pool now has ${keys.length} key, need ≥2 for rotation`;
      ctx.ui.notify(msg, "info");
    },
  });

  pi.registerCommand("key-reset", {
    description: "Reset key rotation back to key 1",
    async handler(_args, ctx) {
      if (keys.length < 2) {
        ctx.ui.notify("Key rotation not active (need ≥2 keys)", "info");
        return;
      }
      currentIndex = 0;
      rotated = false;
      syncProvider(ctx);
      ctx.ui.notify("Key rotation reset to key 1", "info");
    },
  });

  // --- Lifecycle ---

  pi.on("session_start", async (_event, ctx) => {
    // Always reset — handles /reload and session transitions cleanly
    keys = readConfigKeys();
    currentIndex = 0;
    rotated = false;
    syncProvider(ctx);
  });

  pi.on("agent_end", async (event: AgentEndEvent, ctx) => {
    if (keys.length < 2) return;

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

    // Error path: check if the active anthropic key should be removed or rotated
    const provider = lastAssistant.provider ?? "";
    if (provider !== "anthropic") return;
    if (!lastAssistant.errorMessage) return;

    if (AUTH_ERROR_RE.test(lastAssistant.errorMessage)) {
      removeCurrentKey(ctx);
      return;
    }

    if (!RATE_LIMIT_RE.test(lastAssistant.errorMessage)) return;

    // Rotate to next key
    currentIndex = (currentIndex + 1) % keys.length;
    rotated = true;
    syncProvider(ctx);
    ctx.ui.notify(`Key rotated to ${currentIndex + 1}/${keys.length} (rate limited)`, "warning");
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
