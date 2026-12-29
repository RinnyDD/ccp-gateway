#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${CCP_GATEWAY_URL:-}" ]]; then
  echo "Error: CCP_GATEWAY_URL is required (e.g. https://your-gateway.example.com)" >&2
  exit 1
fi

if [[ -z "${CCP_GATEWAY_TOKEN:-}" ]]; then
  echo "Error: CCP_GATEWAY_TOKEN is required." >&2
  exit 1
fi

export ANTHROPIC_BASE_URL="${CCP_GATEWAY_URL%/}"
export ANTHROPIC_AUTH_TOKEN="${CCP_GATEWAY_TOKEN}"
export ANTHROPIC_MODEL="${ANTHROPIC_MODEL:-gpt-6-sol[1m]}"
export ANTHROPIC_SMALL_FAST_MODEL="${ANTHROPIC_SMALL_FAST_MODEL:-gpt-6-luna[1m]}"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-272000}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1

exec claude "$@"
