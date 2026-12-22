<#
.SYNOPSIS
  Starts the Pane server in hardened production mode bound strictly to 127.0.0.1 for Cloudflare Tunnel.
.DESCRIPTION
  - Enforces NODE_ENV=production, PANE_HOST=127.0.0.1, PANE_TRUST_PROXY=loopback, PANE_ALLOW_LAN_ORIGINS=false.
  - Loads optional overrides (PANE_CORS_ORIGINS, PANE_SUPPORT_EMAIL, PANE_OPERATOR_NAME) from
    C:\Users\levi\.pane-config\server.env (outside Git repo).
  - Writes daily rotated logs under apps\server\data\logs\.
#>
param(
  [string]$ServerDir = 'C:\Users\levi\Desktop\Pane\apps\server',
  [string]$DataDir = 'C:\Users\levi\Desktop\Pane\apps\server\data',
  [string]$EnvFile = 'C:\Users\levi\.pane-config\server.env',
  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe'
)

$ErrorActionPreference = 'Stop'

# Production security defaults
$env:NODE_ENV = 'production'
$env:PANE_HOST = '127.0.0.1'
$env:PANE_PORT = '4000'
$env:PANE_TRUST_PROXY = 'loopback'
$env:PANE_ALLOW_LAN_ORIGINS = 'false'
$env:PANE_DATA_DIR = $DataDir

# Optional external env overrides (e.g. PANE_CORS_ORIGINS=https://<DIN-PERMANENTA-DOMÄN>)
if (Test-Path -LiteralPath $EnvFile) {
  Get-Content -LiteralPath $EnvFile -Encoding UTF8 | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
      $idx = $line.IndexOf('=')
      $key = $line.Substring(0, $idx).Trim()
      $val = $line.Substring($idx + 1).Trim()
      if ($key) {
        [System.Environment]::SetEnvironmentVariable($key, $val, 'Process')
      }
    }
  }
}

$logDir = Join-Path $DataDir 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

# Prune server logs older than 30 days
$logCutoff = (Get-Date).AddDays(-30)
Get-ChildItem -LiteralPath $logDir -File -Filter 'pane-server-*.log' |
  Where-Object { $_.LastWriteTime -lt $logCutoff } |
  Remove-Item -Force -ErrorAction SilentlyContinue

$logFile = Join-Path $logDir ("pane-server-{0}.log" -f (Get-Date -Format 'yyyy-MM-dd'))
$stamp = (Get-Date).ToUniversalTime().ToString('o')
Add-Content -LiteralPath $logFile -Value "[$stamp] Starting Pane production server (host=$($env:PANE_HOST), port=$($env:PANE_PORT), NODE_ENV=$($env:NODE_ENV))"

Set-Location -LiteralPath $ServerDir
& $NodeExe 'dist/index.js' *>> $logFile
exit $LASTEXITCODE
