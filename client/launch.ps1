$ErrorActionPreference = "Stop"

if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Write-Error "Claude Code CLI ('claude') is not installed. See https://docs.anthropic.com/en/docs/claude-code/overview"
    exit 1
}

$gatewayUrl = $env:CCP_GATEWAY_URL
$gatewayToken = $env:CCP_GATEWAY_TOKEN

if ([string]::IsNullOrWhiteSpace($gatewayUrl)) {
    $gatewayUrl = (Read-Host "Gateway URL (e.g. https://xxx.trycloudflare.com)").Trim()
}

if ([string]::IsNullOrWhiteSpace($gatewayToken)) {
    $secure = Read-Host "Gateway token" -AsSecureString
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $gatewayToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim()
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    }
}

$gatewayUrl = $gatewayUrl.TrimEnd("/")

if ([string]::IsNullOrWhiteSpace($gatewayUrl) -or [string]::IsNullOrWhiteSpace($gatewayToken)) {
    Write-Error "Both gateway URL and token are required."
    exit 1
}

try {
    $health = Invoke-RestMethod -Uri "$gatewayUrl/health" -TimeoutSec 8 -ErrorAction Stop
    if (-not $health.ok) {
        Write-Warning "Gateway health check returned unexpected response."
    }
} catch {
    Write-Warning "Could not reach $gatewayUrl/health — starting anyway."
}

$env:ANTHROPIC_BASE_URL = $gatewayUrl
$env:ANTHROPIC_AUTH_TOKEN = $gatewayToken
if (-not $env:ANTHROPIC_MODEL) { $env:ANTHROPIC_MODEL = "gpt-6-sol[1m]" }
if (-not $env:ANTHROPIC_SMALL_FAST_MODEL) { $env:ANTHROPIC_SMALL_FAST_MODEL = "gpt-6-luna[1m]" }
if (-not $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW) { $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW = "272000" }
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
$env:CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = "1"

claude @args
