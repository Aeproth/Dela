<#
.SYNOPSIS
  Starts the Dela server in hardened production mode bound strictly to 127.0.0.1 for Cloudflare Tunnel.
.DESCRIPTION
  - Enforces NODE_ENV=production, DELA_HOST=127.0.0.1, DELA_TRUST_PROXY=loopback, DELA_ALLOW_LAN_ORIGINS=false.
  - Loads optional overrides (DELA_CORS_ORIGINS, DELA_SUPPORT_EMAIL, DELA_OPERATOR_NAME) from
    C:\Users\levi\.dela-config\server.env (outside Git repo).
  - Writes daily rotated logs under apps\server\data\logs\.
#>
param(
  [string]$ServerDir = 'C:\Users\levi\Desktop\Dela\apps\server',
  [string]$DataDir = 'C:\Users\levi\Desktop\Dela\apps\server\data',
  [string]$EnvFile = 'C:\Users\levi\.dela-config\server.env',
  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe'
)

$ErrorActionPreference = 'Stop'

# Production security defaults
$env:NODE_ENV = 'production'
$env:DELA_HOST = '127.0.0.1'
$env:DELA_PORT = '4000'
$env:DELA_TRUST_PROXY = 'loopback'
$env:DELA_ALLOW_LAN_ORIGINS = 'false'
$env:DELA_DATA_DIR = $DataDir

# Optional external env overrides (e.g. DELA_CORS_ORIGINS=https://<DIN-PERMANENTA-DOMÄN>)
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
Get-ChildItem -LiteralPath $logDir -File -Filter 'dela-server-*.log' |
  Where-Object { $_.LastWriteTime -lt $logCutoff } |
  Remove-Item -Force -ErrorAction SilentlyContinue

$logFile = Join-Path $logDir ("dela-server-{0}.log" -f (Get-Date -Format 'yyyy-MM-dd'))
$stamp = (Get-Date).ToUniversalTime().ToString('o')
Add-Content -LiteralPath $logFile -Value "[$stamp] Starting Dela production server (host=$($env:DELA_HOST), port=$($env:DELA_PORT), NODE_ENV=$($env:NODE_ENV))"

Set-Location -LiteralPath $ServerDir
& $NodeExe 'dist/index.js' *>> $logFile
exit $LASTEXITCODE
