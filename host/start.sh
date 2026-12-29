#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

TUNNEL=0
SHOW_TOKEN=0
for arg in "$@"; do
  case "$arg" in
    --tunnel) TUNNEL=1 ;;
    --show-token) SHOW_TOKEN=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 18+ is required." >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")"
  cat > .env <<EOF
GATEWAY_HOST=127.0.0.1
GATEWAY_PORT=8787
UPSTREAM_URL=http://127.0.0.1:18765
GATEWAY_TOKENS=friend:${TOKEN}
RATE_LIMIT_PER_MIN=30
DAILY_LIMIT_PER_TOKEN=0
MAX_INFLIGHT_PER_TOKEN=2
MAX_BODY_BYTES=10485760
UPSTREAM_TIMEOUT_MS=300000
UPSTREAM_AUTH_TOKEN=unused
TRUST_PROXY=false
EOF
  echo "Created .env with a new random token."
fi

if [[ "${SHOW_TOKEN}" -eq 1 ]]; then
  grep '^GATEWAY_TOKENS=' .env || true
fi

PORT="$(grep '^GATEWAY_PORT=' .env | head -n1 | cut -d= -f2- | tr -d '\r' || echo 8787)"
PORT="${PORT:-8787}"

TUNNEL_PID=""
cleanup() {
  if [[ -n "${TUNNEL_PID}" ]]; then
    kill "${TUNNEL_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if [[ "${TUNNEL}" -eq 1 ]]; then
  if ! command -v cloudflared >/dev/null 2>&1; then
    echo "Error: cloudflared is not installed." >&2
    exit 1
  fi
  echo "Starting Cloudflare Tunnel -> http://127.0.0.1:${PORT}"
  cloudflared tunnel --url "http://127.0.0.1:${PORT}" &
  TUNNEL_PID=$!
fi

echo "Starting ccp-gateway on http://127.0.0.1:${PORT}"
node server.mjs
