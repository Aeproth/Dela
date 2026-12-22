<#
.SYNOPSIS
  Verifies a Pane backup (SHA-256 manifest + SQLite integrity_check) and restores it safely.
.DESCRIPTION
  STOP the Pane server before restoring into a live data directory!
  - Verifies SHA-256 checksum of pane.db and every file in uploads/ BEFORE making any changes.
  - Creates a pre-restore safety copy if TargetDataDir already contains pane.db.
  - Preserves existing secrets (.jwt-secret, firebase-service-account.json) in TargetDataDir.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$BackupDir,

  [Parameter(Mandatory = $true)]
  [string]$TargetDataDir,

  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe'
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$helperScript = Join-Path $scriptDir 'sqlite-backup-helper.mjs'
$manifestPath = Join-Path $BackupDir 'manifest.json'
$backupDb = Join-Path $BackupDir 'pane.db'
$backupUploads = Join-Path $BackupDir 'uploads'

if (-not (Test-Path -LiteralPath $manifestPath)) {
  throw "Backup manifest not found: $manifestPath"
}
if (-not (Test-Path -LiteralPath $backupDb)) {
  throw "Backup database not found: $backupDb"
}
if (-not (Test-Path -LiteralPath $NodeExe)) {
  $NodeExe = (Get-Command node -ErrorAction Stop).Source
}

# 1. Verify EVERY SHA-256 hash listed in manifest.json
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($prop in $manifest.sha256.PSObject.Properties) {
  $relPath = $prop.Name
  $expectedHash = [string]$prop.Value
  $fullPath = Join-Path $BackupDir ($relPath -replace '/', '\')
  if (-not (Test-Path -LiteralPath $fullPath)) {
    throw "Missing file listed in backup manifest: $relPath"
  }
  $actualHash = (Get-FileHash -LiteralPath $fullPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash.ToLowerInvariant()) {
    throw "SHA-256 checksum mismatch for $relPath (expected $expectedHash, got $actualHash)"
  }
}

# 2. Verify SQLite PRAGMA integrity_check on backup DB
$verifyOut = & $NodeExe $helperScript verify $backupDb
if ($LASTEXITCODE -ne 0) {
  throw "SQLite integrity verification failed on backup database"
}

# 3. Ensure target directories exist & verify database is NOT actively locked by a running server
$resolvedBackupDir = [System.IO.Path]::GetFullPath($BackupDir).TrimEnd('\')
$resolvedTargetDir = [System.IO.Path]::GetFullPath($TargetDataDir).TrimEnd('\')
if ($resolvedTargetDir.Equals($resolvedBackupDir, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Safety guard: TargetDataDir cannot be the same directory as BackupDir"
}

New-Item -ItemType Directory -Path $TargetDataDir -Force | Out-Null
$targetDb = Join-Path $TargetDataDir 'pane.db'
$targetUploads = Join-Path $TargetDataDir 'uploads'

if (Test-Path -LiteralPath $targetDb) {
  try {
    $lockStream = [System.IO.File]::Open($targetDb, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    $lockStream.Close()
  } catch {
    throw "Safety guard: $targetDb is currently locked by a running Pane server process. Stop the server before restoring."
  }
  $safetyStamp = Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'
  $safetyDir = Join-Path $TargetDataDir "pre-restore-safety-$safetyStamp"
  New-Item -ItemType Directory -Path $safetyDir -Force | Out-Null
  Copy-Item -LiteralPath $targetDb -Destination (Join-Path $safetyDir 'pane.db') -Force
  foreach ($ext in @('-wal', '-shm')) {
    $sidecar = "$targetDb$ext"
    if (Test-Path -LiteralPath $sidecar) {
      Copy-Item -LiteralPath $sidecar -Destination (Join-Path $safetyDir "pane.db$ext") -Force
    }
  }
}

# 4. Remove stale WAL/SHM files before restoring clean compacted snapshot
foreach ($ext in @('-wal', '-shm')) {
  $sidecar = "$targetDb$ext"
  if (Test-Path -LiteralPath $sidecar) {
    Remove-Item -LiteralPath $sidecar -Force
  }
}

Copy-Item -LiteralPath $backupDb -Destination $targetDb -Force

# 5. Restore uploads/ cleanly without touching secrets (.jwt-secret / firebase-service-account.json)
if (Test-Path -LiteralPath $targetUploads) {
  Remove-Item -LiteralPath $targetUploads -Recurse -Force
}
New-Item -ItemType Directory -Path $targetUploads -Force | Out-Null
$restoredUploads = 0
if (Test-Path -LiteralPath $backupUploads) {
  Get-ChildItem -LiteralPath $backupUploads -File | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $targetUploads $_.Name) -Force
    $restoredUploads += 1
  }
}

# 6. Post-restore verification
$postVerify = (& $NodeExe $helperScript verify $targetDb) | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $postVerify.ok) {
  throw "Post-restore SQLite integrity check failed!"
}

Write-Output "RESTORE_OK|$TargetDataDir|files=$restoredUploads|users=$($postVerify.counts.users)|panes=$($postVerify.counts.panes)|assets=$($postVerify.counts.assets)"
