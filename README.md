# ccp-gateway

A minimal, zero-dependency Node.js authentication gateway designed to sit in front of [`raine/claude-code-proxy`](https://github.com/raine/claude-code-proxy).

By default, `claude-code-proxy` binds to `127.0.0.1:18765` with **no client authentication** and exposes a local monitor interface. `ccp-gateway` adds:

- **Per-client bearer tokens** (`alice:secret,bob:secret`) checked with SHA-256 + `crypto.timingSafeEqual`
- **Strict route allowlist** (`/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, plus `/health`) — monitor/admin routes are blocked
- **Per-token rate limits, daily caps, and concurrency caps**
- **Unbuffered SSE streaming passthrough** with client-abort propagation
- **Privacy-preserving logs** (never logs prompts, API keys, or raw tokens)
- **Ready-to-share client launchers** for macOS/Linux (`client/launch.sh`) and Windows (`client/launch.ps1`)

> **Important (Terms of Service & Security)**
> - Sharing a personal ChatGPT Plus/Pro subscription violates OpenAI's Terms of Use and may result in rate limits or account restrictions. For shared or public setups, each user should authenticate with their own subscription (`claude-code-proxy codex auth login`) or use a metered API key.
> - **Never commit `.env`, tokens, or provider credentials** to a public repository.
> - Put TLS in front of this gateway (e.g., [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), [Tailscale](https://tailscale.com/), or Caddy) before exposing it beyond localhost.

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

### 1. Install and start `claude-code-proxy`

```bash
# macOS / Linux
brew install raine/claude-code-proxy/claude-code-proxy
# or: curl -fsSL https://raw.githubusercontent.com/raine/claude-code-proxy/main/scripts/install.sh | bash

# Authenticate (keep credentials on your machine only)
claude-code-proxy codex auth login

# Run headless on loopback (127.0.0.1:18765)
claude-code-proxy serve --no-monitor
```

### 2. Configure and start `ccp-gateway`

Requires **Node.js 18+**. No `npm install` needed.

```bash
cp .env.example .env
```

Generate a strong token for each client:

```bash
node -e "console.log('friend:' + require('crypto').randomBytes(24).toString('base64url'))"
```

Edit `.env` and set `GATEWAY_TOKENS`, then start the gateway:

```bash
npm start
```

### 3. Expose securely (pick one)

- **Tailscale (private, easiest for a friend):** Share the machine/port over your tailnet or use `tailscale serve --bg 8787`.
- **Cloudflare Tunnel (public HTTPS URL, no port forwarding):**
  ```bash
  cloudflared tunnel --url http://127.0.0.1:8787
  ```
- **Docker:** See `Dockerfile` and `docker-compose.yml` (binds to `127.0.0.1:8787` on the host by default; pair with your reverse proxy/tunnel).

## Quick Start (Client / Friend)

Send your friend the `client/` script along with:
1. Your HTTPS gateway URL (e.g. `https://your-gateway.example.com`)
2. Their personal token from `GATEWAY_TOKENS`

### macOS / Linux

```bash
export CCP_GATEWAY_URL="https://your-gateway.example.com"
export CCP_GATEWAY_TOKEN="<their-token>"
./client/launch.sh
```

### Windows (PowerShell)

```powershell
$env:CCP_GATEWAY_URL = "https://your-gateway.example.com"
$env:CCP_GATEWAY_TOKEN = "<their-token>"
.\client\launch.ps1
```

Both scripts forward any extra arguments directly to `claude` and let you override `ANTHROPIC_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL`.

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
