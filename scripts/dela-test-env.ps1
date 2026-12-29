<#
.SYNOPSIS
  Manages Dela's completely isolated local test environment (port 4100, separate DB/uploads/logs).
.DESCRIPTION
  SAFETY GUARANTEES:
  - Strictly refuses port 4000 or any path overlapping apps\server\data (production data).
  - Sets DELA_DISABLE_FCM=true so production Firebase credentials are NEVER used in test mode.
  - Only stops the exact PID tracked in $TestRoot\server.pid (never touches production node.exe).
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\dela-test-env.ps1 -Action start
  powershell -ExecutionPolicy Bypass -File scripts\dela-test-env.ps1 -Action status
  powershell -ExecutionPolicy Bypass -File scripts\dela-test-env.ps1 -Action start-windows
  powershell -ExecutionPolicy Bypass -File scripts\dela-test-env.ps1 -Action logs
  powershell -ExecutionPolicy Bypass -File scripts\dela-test-env.ps1 -Action reset
  powershell -ExecutionPolicy Bypass -File scripts\dela-test-env.ps1 -Action stop
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('start', 'status', 'stop', 'reset', 'logs', 'start-windows', 'build-android-test', 'install-android-test')]
  [string]$Action,

  [int]$Port = 4100,
  [string]$TestRoot = 'C:\Users\levi\.dela-test-env',
  [string]$RepoRoot = 'C:\Users\levi\Desktop\Dela',
  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe',
  [int]$LogTailLines = 60,
  [string]$TestFcmServiceAccountPath = '',
  [string]$AllowedTestFcmProjectId = ''
)

$ErrorActionPreference = 'Stop'

# Hard safety guards against touching production
if ($Port -eq 4000) {
  throw 'SAFETY GUARD: Port 4000 is reserved for the active production server. Use port 4100 (or another non-4000 port).'
}
$prodDataDir = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot 'apps\server\data')).TrimEnd('\')
$resolvedTestRoot = [System.IO.Path]::GetFullPath($TestRoot).TrimEnd('\')
if (
  $resolvedTestRoot.Equals($prodDataDir, [System.StringComparison]::OrdinalIgnoreCase) -or
  $resolvedTestRoot.StartsWith("$prodDataDir\", [System.StringComparison]::OrdinalIgnoreCase) -or
  $prodDataDir.StartsWith("$resolvedTestRoot\", [System.StringComparison]::OrdinalIgnoreCase)
) {
  throw "SAFETY GUARD: TestRoot ($resolvedTestRoot) overlaps production data directory ($prodDataDir)."
}

$dataDir = Join-Path $resolvedTestRoot 'data'
$logDir = Join-Path $resolvedTestRoot 'logs'
$stdoutLog = Join-Path $logDir 'test-server.out.log'
$stderrLog = Join-Path $logDir 'test-server.err.log'
$pidFile = Join-Path $resolvedTestRoot 'server.pid'
$accountsFile = Join-Path $resolvedTestRoot 'test-accounts.json'
$winClientDataDir = Join-Path $resolvedTestRoot 'windows-client'
$winWebViewDir = Join-Path $resolvedTestRoot 'windows-webview2'
$serverDir = Join-Path $RepoRoot 'apps\server'
$serverEntry = Join-Path $serverDir 'dist\index.js'
$seedScript = Join-Path $RepoRoot 'scripts\seed-test-env.mjs'
$healthUrl = "http://127.0.0.1:$Port/api/health"

function Get-LanIpv4 {
  try {
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object {
        $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)' -and
        $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|Virtual'
      } |
      Select-Object -ExpandProperty IPAddress
    if ($ips) { return @($ips)[0] }
  } catch {}
  return $null
}

function Get-TrackedTestServerProcess {
  if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
  $rawPid = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if (-not $rawPid -or $rawPid -notmatch '^\d+$') { return $null }
  $procId = [int]$rawPid
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.ProcessName -ne 'node') { return $null }
  return $proc
}

function Stop-TestServer {
  $proc = Get-TrackedTestServerProcess
  if ($proc) {
    Write-Output "Stopping isolated Dela test server (PID=$($proc.Id), port=$Port)..."
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
  } else {
    Write-Output "No tracked isolated test server running (port $Port)."
  }
  if (Test-Path -LiteralPath $pidFile) {
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  }
}

function Start-TestServer {
  $existing = Get-TrackedTestServerProcess
  if ($existing) {
    Write-Output "Isolated test server already running (PID=$($existing.Id), port=$Port)."
  } else {
    if (-not (Test-Path -LiteralPath $serverEntry)) {
      Write-Output 'Building @dela/shared and @dela/server first...'
      Set-Location -LiteralPath $RepoRoot
      & 'C:\Program Files\nodejs\npm.cmd' run build --workspace=@dela/shared
      if ($LASTEXITCODE -ne 0) { throw '@dela/shared build failed' }
      & 'C:\Program Files\nodejs\npm.cmd' run build --workspace=@dela/server
      if ($LASTEXITCODE -ne 0) { throw '@dela/server build failed' }
    }

    New-Item -ItemType Directory -Path $dataDir, $logDir -Force | Out-Null

    $envBackup = @{}
    $testVars = @{
      NODE_ENV = 'development'
      DELA_TEST_MODE = 'true'
      DELA_HOST = '0.0.0.0'
      DELA_PORT = "$Port"
      DELA_DATA_DIR = $dataDir
      DELA_ALLOW_LAN_ORIGINS = 'true'
      DELA_DISABLE_FCM = 'true'
    }
    if (-not [string]::IsNullOrWhiteSpace($TestFcmServiceAccountPath)) {
      if ([string]::IsNullOrWhiteSpace($AllowedTestFcmProjectId) -or $AllowedTestFcmProjectId -eq 'dela-3e545') {
        throw 'SAFETY GUARD: -AllowedTestFcmProjectId must be a dedicated non-production Firebase project ID (never dela-3e545).'
      }
      if (-not (Test-Path -LiteralPath $TestFcmServiceAccountPath)) {
        throw "Test FCM service account file not found: $TestFcmServiceAccountPath"
      }
      $saText = Get-Content -LiteralPath $TestFcmServiceAccountPath -Raw
      if ($saText.Contains('dela-3e545')) {
        throw 'SAFETY GUARD: Refused production Firebase service account (dela-3e545) in test environment.'
      }
      $testVars['DELA_DISABLE_FCM'] = 'false'
      $testVars['DELA_FCM_SERVICE_ACCOUNT_PATH'] = $TestFcmServiceAccountPath
      $testVars['DELA_ALLOWED_FCM_PROJECT_IDS'] = $AllowedTestFcmProjectId
    }
    foreach ($k in $testVars.Keys) {
      $envBackup[$k] = [System.Environment]::GetEnvironmentVariable($k, 'Process')
      [System.Environment]::SetEnvironmentVariable($k, $testVars[$k], 'Process')
    }

    try {
      $proc = Start-Process -FilePath $NodeExe `
        -ArgumentList "`"$serverEntry`"" `
        -WorkingDirectory $serverDir `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -WindowStyle Hidden `
        -PassThru
      Set-Content -LiteralPath $pidFile -Value $proc.Id -Encoding ASCII
    } finally {
      foreach ($k in $envBackup.Keys) {
        [System.Environment]::SetEnvironmentVariable($k, $envBackup[$k], 'Process')
      }
    }

    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep -Milliseconds 300
      try {
        $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
        if ($resp.status -eq 'ok') { $ready = $true; break }
      } catch {}
    }
    if (-not $ready) {
      Stop-TestServer
      throw "Isolated test server failed to become healthy on $healthUrl. Check $stderrLog"
    }
  }

  # Seed isolated test accounts, friendships, shared dela, and starter sticky note
  $env:DELA_TEST_SERVER_URL = "http://127.0.0.1:$Port"
  $env:DELA_TEST_ACCOUNTS_FILE = $accountsFile
  $seedOut = & $NodeExe $seedScript
  if ($LASTEXITCODE -ne 0) { throw "Failed seeding isolated test environment" }

  $lanIp = Get-LanIpv4
  Write-Output ''
  Write-Output '============================================================'
  Write-Output "DELA ISOLATED TEST SERVER READY (Port $Port - Prod Port 4000 UNTOUCHED)"
  Write-Output "  Windows URL:  http://127.0.0.1:$Port"
  if ($lanIp) {
    Write-Output "  Android URL:  http://${lanIp}:$Port  (use on same Wi-Fi with Dela Test APK)"
  }
  Write-Output "  Data dir:     $dataDir"
  Write-Output "  FCM mode:     DISABLED (DELA_DISABLE_FCM=true - zero prod Firebase calls)"
  Write-Output "  Accounts:     $accountsFile"
  Write-Output '============================================================'
  Write-Output $seedOut
}

switch ($Action) {
  'start' {
    Start-TestServer
  }
  'stop' {
    Stop-TestServer
  }
  'status' {
    $proc = Get-TrackedTestServerProcess
    $lanIp = Get-LanIpv4
    if ($proc) {
      Write-Output "PROCESS=RUNNING (PID=$($proc.Id))"
    } else {
      Write-Output 'PROCESS=STOPPED'
    }
    try {
      $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
      Write-Output "HEALTH=OK | db=$($resp.database) | fcmConfigured=$($resp.push.fcmConfigured)"
    } catch {
      Write-Output "HEALTH=UNREACHABLE ($healthUrl)"
    }
    Write-Output "DATA_DIR=$dataDir (exists=$(Test-Path -LiteralPath $dataDir))"
    if ($lanIp) { Write-Output "LAN_URL=http://${lanIp}:$Port" }
    if (Test-Path -LiteralPath $accountsFile) { Write-Output "ACCOUNTS_FILE=$accountsFile" }
  }
  'reset' {
    Stop-TestServer
    foreach ($dir in @($dataDir, $winClientDataDir, $winWebViewDir)) {
      if (Test-Path -LiteralPath $dir) {
        Remove-Item -LiteralPath $dir -Recurse -Force
      }
    }
    if (Test-Path -LiteralPath $accountsFile) {
      Remove-Item -LiteralPath $accountsFile -Force
    }
    Write-Output 'Isolated test database, uploads, and test client cache wiped cleanly.'
    Start-TestServer
  }
  'logs' {
    Write-Output "=== STDOUT ($stdoutLog) ==="
    if (Test-Path -LiteralPath $stdoutLog) { Get-Content -LiteralPath $stdoutLog -Tail $LogTailLines } else { Write-Output '(no stdout log yet)' }
    Write-Output "=== STDERR ($stderrLog) ==="
    if (Test-Path -LiteralPath $stderrLog) { Get-Content -LiteralPath $stderrLog -Tail $LogTailLines } else { Write-Output '(no stderr log yet)' }
  }
  'start-windows' {
    $debugExe = Join-Path $RepoRoot 'apps\client\src-tauri\target\debug\dela-desktop.exe'
    if (-not (Test-Path -LiteralPath $debugExe)) {
      throw "Windows test executable not found at $debugExe. Build it with: cd apps\client\src-tauri; cargo build --features tauri/custom-protocol"
    }
    New-Item -ItemType Directory -Path $winClientDataDir, $winWebViewDir -Force | Out-Null
    $cfgPath = Join-Path $winClientDataDir 'native_config.json'
    if (-not (Test-Path -LiteralPath $cfgPath)) {
      @{ serverUrl = "http://127.0.0.1:$Port" } | ConvertTo-Json | Set-Content -LiteralPath $cfgPath -Encoding UTF8
    }
    $env:DELA_TEST_DATA_DIR = $winClientDataDir
    $env:WEBVIEW2_USER_DATA_FOLDER = $winWebViewDir
    Start-Process -FilePath $debugExe -WorkingDirectory (Split-Path -Parent $debugExe)
    Write-Output "Launched isolated Windows Dela Test client against http://127.0.0.1:$Port (data: $winClientDataDir)"
  }
  'build-android-test' {
    & (Join-Path $RepoRoot 'scripts\build-android-test.ps1') -RepoRoot $RepoRoot
  }
  'install-android-test' {
    & (Join-Path $RepoRoot 'scripts\install-android-test.ps1') -RepoRoot $RepoRoot
  }
}
