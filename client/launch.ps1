$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($env:CCP_GATEWAY_URL)) {
    Write-Error "CCP_GATEWAY_URL is required (e.g. https://your-gateway.example.com)"
    exit 1
}

if ([string]::IsNullOrWhiteSpace($env:CCP_GATEWAY_TOKEN)) {
    Write-Error "CCP_GATEWAY_TOKEN is required."
    exit 1
}

$env:ANTHROPIC_BASE_URL = $env:CCP_GATEWAY_URL.TrimEnd("/")
$env:ANTHROPIC_AUTH_TOKEN = $env:CCP_GATEWAY_TOKEN
if (-not $env:ANTHROPIC_MODEL) { $env:ANTHROPIC_MODEL = "gpt-6-sol[1m]" }
if (-not $env:ANTHROPIC_SMALL_FAST_MODEL) { $env:ANTHROPIC_SMALL_FAST_MODEL = "gpt-6-luna[1m]" }
if (-not $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW) { $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW = "272000" }
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
$env:CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = "1"

claude @args
