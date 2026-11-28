# pi-anthropic-oauth

Anthropic OAuth provider for [pi](https://github.com/nickarino/pi-coding-agent) with automatic API key rotation on rate-limit errors.

## Features

- **Anthropic OAuth login** — authenticate via Claude Pro/Max subscription (PKCE flow with local callback server)
- **Streaming** — full streaming support with thinking, tool use, and cache-aware token accounting
- **Key rotation** — pool multiple API keys and automatically rotate on rate-limit/overloaded errors
- **Auth error eviction** — invalid keys (401/authentication errors) are removed from the pool automatically

## Installation

Install the fork as a Pi package, pinned to a reviewed revision:

```bash
pi install git:https://github.com/VitaliyZozulya/pi-anthropic-oauth.git@<commit>
```

Restart pi or run `/reload` to activate. On Pi 1.6, the fork uses Pi’s Anthropic model catalog; a listed model is not a guarantee of access with your subscription.

## Configuration

### OAuth (auth.json)

OAuth credentials are managed automatically by pi. Run `/login` in a pi session to authenticate with your Anthropic account. Credentials are stored in `auth.json` in the active Pi profile (`PI_CODING_AGENT_DIR` when set). On Pi 1.6, Pi refreshes its own stored credential when needed; the extension does not schedule an extra proactive refresh of `auth.json`.

### Key Rotation (key-rotation.json)

To enable key rotation, create `key-rotation.json` in the active Pi profile:

```json
{
  "keys": [
    "sk-ant-oat-TOKEN_1...",
    "sk-ant-oat-TOKEN_2..."
  ]
}
```

Secure the file: `chmod 600 <profile>/key-rotation.json`

Key rotation requires at least 2 keys in the pool. With fewer than 2, the extension uses the standard OAuth flow.

## Commands

| Command | Description |
|---------|-------------|
| `/key-add` | Capture the current Anthropic OAuth token from `auth.json` and add it to the key rotation pool |
| `/key-reset` | Reset rotation back to key 1 |

### Typical workflow

1. Log in with your first account: `/login`
2. Add the token to the pool: `/key-add`
3. Log in with your second account: `/login`
4. Add that token too: `/key-add`
5. Key rotation is now active (status bar shows `🔑 1/2`)

## How Key Rotation Works

1. On `session_start`, the extension loads keys from `key-rotation.json` and registers the Anthropic provider with the first key
2. On `agent_end`, if the last assistant message was an error from the `anthropic` provider:
   - **Rate-limit/overloaded errors** (`429`, `overloaded`, `rate limit`, `too many requests`): rotate to the next key in the pool
   - **Auth errors** (`401`, `invalid api key`, `authentication_error`): remove the bad key from the pool and config file
3. Pi's retry logic fires after the `agent_end` handler, so the rotated key is used on the next attempt
4. On success after a rotation, the "rotated" indicator clears from the status bar

## Status Bar

When key rotation is active (2+ keys), the status bar shows:

- `🔑 1/3` — using key 1 of 3
- `🔑 2/3 (rotated)` — rotated to key 2 after a rate-limit error

## License

MIT
