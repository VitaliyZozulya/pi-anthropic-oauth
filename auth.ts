import { createServer } from "node:http";
import type {
  OAuthCredentials,
  OAuthLoginCallbacks,
} from "@earendil-works/pi-ai";

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
// Scopes for initial authorization (/login flow).
// Matches Claude Code CLI's combined authorize scope set.
export const AUTH_SCOPES = [
  "org:create_api_key",
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
].join(" ");

// Scopes for token refresh.
// Matches Claude Code CLI's refresh scope set.
// Does NOT include org:create_api_key (auth-only) or user:file_upload (invalid).
export const REFRESH_SCOPES = [
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
].join(" ");
const USER_AGENT = "claude-code/2.1.332";
const LOCAL_CALLBACK_TIMEOUT = 5 * 60 * 1000;
const MAX_TOKEN_RETRIES = 2;
const INITIAL_RETRY_DELAY_MS = 5000;
const TOKEN_EXPIRY_BUFFER_MS = 15 * 60 * 1000;

export { USER_AGENT };

export function isReauthRequiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /invalid_grant|refresh token not found or invalid/i.test(msg);
}

export function isFatalAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return isReauthRequiredError(err) || /invalid_client|\b400\b|\b401\b/i.test(msg);
}

type ParsedAuthInput = { code: string; state: string };
type LocalAuthorization = {
  redirectUri: string;
  waitForCallback: () => Promise<string | null>;
};

export function isClaudeOAuthAccessToken(apiKey: string): boolean {
  return apiKey.includes("sk-ant-oat");
}

export async function loginAnthropic(
  callbacks: OAuthLoginCallbacks,
): Promise<OAuthCredentials> {
  const { verifier, challenge } = await generatePKCE();
  const state = crypto.randomUUID().replace(/-/g, "");

  let authInput: string | null = null;
  let redirectUri = REDIRECT_URI;

  try {
    const localAuthorization = await createLocalAuthorization(state);
    redirectUri = localAuthorization.redirectUri;

    callbacks.onAuth({
      url: makeAuthorizeUrl(challenge, state, redirectUri),
      instructions:
        "Complete authorization in the browser. Pi will try to capture the callback automatically.",
    });

    authInput = await localAuthorization.waitForCallback();
  } catch {
    // Fall back to manual code entry when localhost callback setup fails.
  }

  if (!authInput) {
    redirectUri = REDIRECT_URI;
    callbacks.onAuth({
      url: makeAuthorizeUrl(challenge, state, redirectUri),
      instructions:
        "Sign in with Claude, then paste the full callback URL or the code#state value.",
    });
    authInput = await callbacks.onPrompt({
      message: "Paste the callback URL or code#state:",
    });
  }

  const parsed = parseAuthInput(authInput);
  if (!parsed) throw new Error("Could not parse authorization callback input.");
  if (parsed.state !== state) throw new Error("OAuth state mismatch.");

  const tokenResponse = await fetchWithRetry(
    TOKEN_URL,
    {
      method: "POST",
      headers: makeTokenHeaders(),
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        code: parsed.code,
        state: parsed.state,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
      signal: callbacks.signal,
    },
    "Token exchange",
  );

  const data = (await tokenResponse.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  return {
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Date.now() + data.expires_in * 1000 - TOKEN_EXPIRY_BUFFER_MS,
  };
}

export async function refreshAnthropicToken(
  credentials: OAuthCredentials,
): Promise<OAuthCredentials> {
  let response: Response;
  try {
    response = await fetchWithRetry(
      TOKEN_URL,
      {
        method: "POST",
        headers: makeTokenHeaders(),
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: CLIENT_ID,
          refresh_token: credentials.refresh,
          scope: REFRESH_SCOPES,
        }),
      },
      "Token refresh",
    );
  } catch (err) {
    if (isFatalAuthError(err)) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (credentials.expires > Date.now()) {
      return { ...credentials, expires: Date.now() + 30_000 };
    }
    throw new Error("Token refresh failed and token has expired.");
  }

  const data = (await response.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  return {
    access: data.access_token,
    refresh: data.refresh_token || credentials.refresh,
    expires: Date.now() + data.expires_in * 1000 - TOKEN_EXPIRY_BUFFER_MS,
  };
}

function makeAuthorizeUrl(
  challenge: string,
  state: string,
  redirectUri: string,
): string {
  const authParams = new URLSearchParams({
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: AUTH_SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });

  return `${AUTHORIZE_URL}?${authParams.toString()}`;
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  label: string,
): Promise<Response> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= MAX_TOKEN_RETRIES; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      // Abort is never retryable — user/caller requested cancellation.
      // Without this guard, an aborted OAuth login would loop through
      // the retry budget (~15s) before surfacing the abort to the caller.
      const signal = init.signal;
      const isAbort =
        (signal && signal.aborted) ||
        (err instanceof Error && err.name === "AbortError") ||
        (typeof err === "object" &&
          err !== null &&
          "name" in err &&
          (err as { name?: unknown }).name === "AbortError");
      if (isAbort) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      // Network-class error (DNS, ECONNRESET, socket hangup, etc.).
      // Treat these like retryable HTTP errors so a single blip doesn't
      // surface as a terminal token-refresh failure.
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < MAX_TOKEN_RETRIES) {
        const delayMs = INITIAL_RETRY_DELAY_MS * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw lastError;
    }

    if (response.ok) return response;

    const bodyText = await response.text();

    const shouldRetry = response.headers.get("x-should-retry");
    if (shouldRetry === "false") {
      throw new Error(`${label} failed: ${response.status} ${bodyText}`);
    }

    if (
      attempt < MAX_TOKEN_RETRIES &&
      (response.status === 429 || response.status >= 500)
    ) {
      const retryAfter = response.headers.get("retry-after");
      const delayMs = retryAfter
        ? Math.min(Number(retryAfter) * 1000, 30_000)
        : INITIAL_RETRY_DELAY_MS * 2 ** attempt;

      await new Promise((resolve) => setTimeout(resolve, delayMs));
      lastError = new Error(
        `${label} failed: ${response.status} ${bodyText}`,
      );
      continue;
    }

    throw new Error(`${label} failed: ${response.status} ${bodyText}`);
  }

  throw lastError ?? new Error(`${label} failed after retries`);
}

function makeTokenHeaders(): HeadersInit {
  return {
    "Content-Type": "application/json",
  };
}

async function createLocalAuthorization(
  state: string,
): Promise<LocalAuthorization> {
  const server = createServer();

  return new Promise((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let complete!: (value: string | null) => void;
    const wait = new Promise<string | null>((innerResolve) => {
      complete = innerResolve;
    });

    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      complete(value);
      if (server.listening) {
        server.closeAllConnections();
        server.close();
      }
    };

    server.on("request", (req, res) => {
      const url = new URL(
        req.url ?? "/",
        `http://${req.headers.host ?? "localhost"}`,
      );

      if (url.pathname !== "/callback") {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }

      const code = url.searchParams.get("code");
      const gotState = url.searchParams.get("state");
      if (!code || !gotState) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Missing code or state");
        return;
      }

      if (gotState !== state) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid state");
        finish(null);
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        Connection: "close",
      });
      res.end(makeCallbackPage());
      finish(url.toString());
    });

    server.once("error", reject);

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to allocate localhost callback port"));
        return;
      }

      timer = setTimeout(() => finish(null), LOCAL_CALLBACK_TIMEOUT);
      resolve({
        redirectUri: `http://localhost:${address.port}/callback`,
        waitForCallback: () => wait,
      });
    });
  });
}

function makeCallbackPage(): string {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Authorization complete</title></head>
  <body>
    <h1>Authorization complete</h1>
    <p>You can close this window and return to Pi.</p>
  </body>
</html>`;
}

async function generatePKCE(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = toBase64Url(bytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: toBase64Url(new Uint8Array(digest)),
  };
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function parseAuthInput(input: string): ParsedAuthInput | null {
  const text = input.trim();

  try {
    const url = new URL(text);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (code && state) return { code, state };
  } catch {}

  const split = text.split("#");
  if (split.length === 2 && split[0] && split[1]) {
    return { code: split[0], state: split[1] };
  }

  const params = new URLSearchParams(text);
  const code = params.get("code");
  const state = params.get("state");
  return code && state ? { code, state } : null;
}
