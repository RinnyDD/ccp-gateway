#!/usr/bin/env bash
set -euo pipefail

if ! command -v claude >/dev/null 2>&1; then
  echo "Error: Claude Code CLI ('claude') is not installed." >&2
  echo "Install it from: https://docs.anthropic.com/en/docs/claude-code/overview" >&2
  exit 1
fi

if [[ -z "${CCP_GATEWAY_URL:-}" ]]; then
  read -r -p "Gateway URL (e.g. https://xxx.trycloudflare.com): " CCP_GATEWAY_URL
fi

if [[ -z "${CCP_GATEWAY_TOKEN:-}" ]]; then
  read -r -s -p "Gateway token: " CCP_GATEWAY_TOKEN
  echo ""
fi

CCP_GATEWAY_URL="${CCP_GATEWAY_URL%/}"

if [[ -z "${CCP_GATEWAY_URL}" || -z "${CCP_GATEWAY_TOKEN}" ]]; then
  echo "Error: Both gateway URL and token are required." >&2
  exit 1
fi

if command -v curl >/dev/null 2>&1; then
  if ! curl -fsS --max-time 8 "${CCP_GATEWAY_URL}/health" >/dev/null; then
    echo "Warning: Could not reach ${CCP_GATEWAY_URL}/health — starting anyway." >&2
  fi
fi

export ANTHROPIC_BASE_URL="${CCP_GATEWAY_URL}"
export ANTHROPIC_AUTH_TOKEN="${CCP_GATEWAY_TOKEN}"
export ANTHROPIC_MODEL="${ANTHROPIC_MODEL:-gpt-6-sol[1m]}"
export ANTHROPIC_SMALL_FAST_MODEL="${ANTHROPIC_SMALL_FAST_MODEL:-gpt-6-luna[1m]}"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-272000}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1

exec claude "$@"
