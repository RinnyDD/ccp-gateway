# ccp-gateway

A minimal, zero-dependency Node.js authentication gateway designed to sit in front of [`raine/claude-code-proxy`](https://github.com/raine/claude-code-proxy).

By default, `claude-code-proxy` binds to `127.0.0.1:18765` with **no client authentication** and exposes a local monitor interface. `ccp-gateway` adds:

- **Per-client bearer tokens** (`alice:secret,bob:secret`) checked with SHA-256 + `crypto.timingSafeEqual`
- **Strict route allowlist** (`/v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`, `/v1/responses`, `/v1/models`, plus `/health`) — monitor/admin routes are blocked
- **Per-token rate limits, daily caps, and concurrency caps**
- **Unbuffered SSE streaming passthrough** with client-abort propagation
- **Privacy-preserving logs** (never logs prompts, API keys, or raw tokens)
- **One-command launchers** for both host (`host/start.ps1`, `host/start.sh`) and friends (`client/launch.ps1`, `client/launch.sh`)

> **Important (Terms of Service & Security)**
> - Sharing a personal ChatGPT Plus/Pro subscription violates OpenAI's Terms of Use and may result in rate limits or account restrictions. For shared or public setups, each user should authenticate with their own subscription (`claude-code-proxy codex auth login`) or use a metered API key.
> - **Never commit `.env`, tokens, or provider credentials** to a public repository.
> - Always put TLS in front of this gateway (Cloudflare Tunnel, Tailscale, or Caddy) before exposing it beyond localhost.

## Architecture

```text
Friend's Claude Code ──HTTPS + Bearer Token──▶ Tunnel / Caddy ──▶ ccp-gateway (:8787)
                                                                       │
                                                       (auth, limits, allowlist)
                                                                       │
                                                                       ▼
                                                            claude-code-proxy (127.0.0.1:18765)
                                                                       │
                                                                       ▼
                                                              Upstream Provider
```

## Quick Start (Host)

### 1. Install, sign in, and start `claude-code-proxy`

```bash
# macOS / Linux
brew install raine/claude-code-proxy/claude-code-proxy
# Windows: download claude-code-proxy-windows-amd64.zip from GitHub Releases

# Authenticate locally (credentials never leave your machine)
claude-code-proxy codex auth login

# Run headless on loopback (127.0.0.1:18765) with OpenAI-compatible routes enabled for Cline/VS Code
CCP_CODEX_RESPONSES_API=1 claude-code-proxy serve --no-monitor
# Windows PowerShell:
# $env:CCP_CODEX_RESPONSES_API="1"; claude-code-proxy serve --no-monitor
```

### 2. Start `ccp-gateway` (+ optional HTTPS tunnel)

Requires **Node.js 18+**. No `npm install` needed. The start script automatically creates `.env` with a strong random token if one doesn't exist.

**Windows (PowerShell):**
```powershell
git clone https://github.com/RinnyDD/ccp-gateway.git
cd ccp-gateway
.\host\start.ps1 -Tunnel -ShowToken
```

**macOS / Linux:**
```bash
git clone https://github.com/RinnyDD/ccp-gateway.git
cd ccp-gateway
./host/start.sh --tunnel --show-token
```

*(Drop `-Tunnel` / `--tunnel` if you prefer Tailscale or your own reverse proxy.)*

### 3. Share with your friend

Send them:
1. This repo link (`https://github.com/RinnyDD/ccp-gateway`)
2. Your HTTPS URL (e.g. `https://xxxx.trycloudflare.com`)
3. Their token from `GATEWAY_TOKENS` in `.env`

## Quick Start (Friend / Client)

### Option A: Cline (VS Code)

No terminal script or Claude Code CLI required. Make sure the host started `claude-code-proxy` with `CCP_CODEX_RESPONSES_API=1`.

1. Open **Cline** → Settings (gear icon)
2. **API Provider:** `OpenAI Compatible`
3. **Base URL:** `https://xxxx.trycloudflare.com/v1` *(note the `/v1` at the end)*
4. **API Key:** your token from `GATEWAY_TOKENS`
5. **Model ID:** `gpt-6-sol` *(or `gpt-6-luna` for faster/smaller requests)*
6. Under model options, keep **Native Tool Calling** disabled if enabled (`claude-code-proxy`'s `/v1/chat/completions` adapter rejects the `tools` parameter; Cline's default XML tool calling works out of the box).

`ccp-gateway` automatically strips `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, `presence_penalty`, and `frequency_penalty` on `/v1/chat/completions` because `claude-code-proxy` rejects them (set `STRIP_UNSUPPORTED_CHAT_PARAMS=false` to disable).

### Option B: Claude Code CLI

Just run the launcher — it checks `/health` and prompts for your URL and token if not already set in env vars.

**Windows (PowerShell):**
```powershell
.\client\launch.ps1
```

**macOS / Linux:**
```bash
./client/launch.sh
```

Or pass them via environment variables (great for scripts/aliases):
```bash
CCP_GATEWAY_URL="https://xxxx.trycloudflare.com" CCP_GATEWAY_TOKEN="<token>" ./client/launch.sh
```

Both launchers forward any extra arguments directly to `claude` and let you override `ANTHROPIC_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL`.

## Health Check Note

- Gateway health check: `GET http://127.0.0.1:8787/health` → `{"ok":true}`
- Upstream `claude-code-proxy` (`18765`) does **not** expose `/health` — that is expected.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `GATEWAY_HOST` | `127.0.0.1` | Address to listen on (`0.0.0.0` in Docker). |
| `GATEWAY_PORT` | `8787` | Port to listen on. |
| `UPSTREAM_URL` | `http://127.0.0.1:18765` | Local `claude-code-proxy` base URL. |
| `GATEWAY_TOKENS` | *(required)* | Comma-separated tokens: `alice:secret1,bob:secret2` or `secret1,secret2`. |
| `RATE_LIMIT_PER_MIN` | `30` | Max requests per minute per token (`0` disables). |
| `DAILY_LIMIT_PER_TOKEN` | `0` | Max requests per UTC day per token (`0` disables). |
| `MAX_INFLIGHT_PER_TOKEN` | `2` | Max concurrent requests per token (`0` disables). |
| `MAX_BODY_BYTES` | `10485760` | Max request payload size in bytes (10 MiB). |
| `UPSTREAM_TIMEOUT_MS` | `300000` | Upstream socket idle timeout (5 min). |
| `UPSTREAM_AUTH_TOKEN` | `unused` | Value forwarded to `claude-code-proxy` in `Authorization`/`x-api-key`. |
| `TRUST_PROXY` | `false` | Log `X-Forwarded-For` client IP when behind a trusted tunnel/proxy. |

## Development

```bash
npm test
```

## License

MIT
