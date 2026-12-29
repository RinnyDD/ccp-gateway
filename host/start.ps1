param(
    [switch]$Tunnel,
    [switch]$ShowToken
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js 18+ is required."
    exit 1
}

$envFile = Join-Path $repoRoot ".env"
if (-not (Test-Path $envFile)) {
    $token = node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
    $content = @"
GATEWAY_HOST=127.0.0.1
GATEWAY_PORT=8787
UPSTREAM_URL=http://127.0.0.1:18765
GATEWAY_TOKENS=friend:$token
RATE_LIMIT_PER_MIN=30
DAILY_LIMIT_PER_TOKEN=0
MAX_INFLIGHT_PER_TOKEN=2
MAX_BODY_BYTES=10485760
UPSTREAM_TIMEOUT_MS=300000
UPSTREAM_AUTH_TOKEN=unused
TRUST_PROXY=false
"@
    [System.IO.File]::WriteAllText($envFile, $content, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Created .env with a new random token." -ForegroundColor Green
}

if ($ShowToken) {
    $line = Get-Content $envFile | Where-Object { $_ -like "GATEWAY_TOKENS=*" } | Select-Object -First 1
    if ($line) {
        Write-Host "Configured GATEWAY_TOKENS: $($line.Substring('GATEWAY_TOKENS='.Length))" -ForegroundColor Cyan
    }
}

$portLine = Get-Content $envFile | Where-Object { $_ -like "GATEWAY_PORT=*" } | Select-Object -First 1
$port = if ($portLine) { ($portLine -replace '^GATEWAY_PORT=', '').Trim() } else { "8787" }

$upstreamLine = Get-Content $envFile | Where-Object { $_ -like "UPSTREAM_URL=*" } | Select-Object -First 1
$upstreamUrl = if ($upstreamLine) { ($upstreamLine -replace '^UPSTREAM_URL=', '').Trim() } else { "http://127.0.0.1:18765" }

try {
    $uri = [Uri]$upstreamUrl
    $tcp = New-Object System.Net.Sockets.TcpClient
    $async = $tcp.BeginConnect($uri.Host, $uri.Port, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(1000, $false) -or -not $tcp.Connected) {
        Write-Warning "Upstream $upstreamUrl is not listening yet. Start it with: claude-code-proxy serve --no-monitor"
    }
    $tcp.Close()
} catch {
    Write-Warning "Could not check upstream $upstreamUrl."
}

$tunnelProc = $null
try {
    if ($Tunnel) {
        $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
        if (-not $cf) {
            $fallbacks = @(
                (Join-Path $env:LOCALAPPDATA "Programs\cloudflared\cloudflared.exe"),
                "C:\Program Files (x86)\cloudflared\cloudflared.exe",
                "C:\Program Files\cloudflared\cloudflared.exe"
            )
            foreach ($fb in $fallbacks) {
                if (Test-Path $fb) { $cf = Get-Item $fb; break }
            }
        }
        if (-not $cf) {
            Write-Error "cloudflared is not installed. Run: winget install Cloudflare.cloudflared"
            exit 1
        }
        $cfPath = if ($cf.Source) { $cf.Source } else { $cf.FullName }
        Write-Host "Starting Cloudflare Tunnel -> http://127.0.0.1:$port" -ForegroundColor Cyan
        $tunnelProc = Start-Process -FilePath $cfPath -ArgumentList @("tunnel", "--url", "http://127.0.0.1:$port") -NoNewWindow -PassThru
    }

    Write-Host "Starting ccp-gateway on http://127.0.0.1:$port" -ForegroundColor Green
    node server.mjs
} finally {
    if ($tunnelProc -and -not $tunnelProc.HasExited) {
        Stop-Process -Id $tunnelProc.Id -Force -ErrorAction SilentlyContinue
    }
}
