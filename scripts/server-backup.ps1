<#
.SYNOPSIS
  Creates a WAL-safe, secret-free, integrity-verified backup of Pane's SQLite database and uploads/.
.DESCRIPTION
  - Uses SQLite VACUUM INTO via Node.js (safe while Pane server is running).
  - Strictly excludes .jwt-secret, firebase-service-account.json, .env, and logs.
  - Writes a SHA-256 manifest and restricts NTFS folder permissions to the current user + SYSTEM.
  - Prunes backup folders older than -RetentionDays (default 14).
#>
param(
  [string]$DataDir = 'C:\Users\levi\Desktop\Pane\apps\server\data',
  [string]$BackupRoot = 'C:\Users\levi\PaneBackups',
  [int]$RetentionDays = 14,
  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe'
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$helperScript = Join-Path $scriptDir 'sqlite-backup-helper.mjs'
$sourceDb = Join-Path $DataDir 'pane.db'
$sourceUploads = Join-Path $DataDir 'uploads'

if (-not (Test-Path -LiteralPath $sourceDb)) {
  throw "Source SQLite database not found at $sourceDb"
}
# Safety guard: NEVER allow BackupRoot to overlap active DataDir (prevents accidental overwrite/pruning)
$resolvedDataDir = [System.IO.Path]::GetFullPath($DataDir).TrimEnd('\')
$resolvedBackupRoot = [System.IO.Path]::GetFullPath($BackupRoot).TrimEnd('\')
if (
  $resolvedBackupRoot.Equals($resolvedDataDir, [System.StringComparison]::OrdinalIgnoreCase) -or
  $resolvedBackupRoot.StartsWith("$resolvedDataDir\", [System.StringComparison]::OrdinalIgnoreCase)
) {
  throw "Safety guard: BackupRoot ($resolvedBackupRoot) must NOT be inside active DataDir ($resolvedDataDir)"
}
if (-not (Test-Path -LiteralPath $NodeExe)) {
  $NodeExe = (Get-Command node -ErrorAction Stop).Source
}

New-Item -ItemType Directory -Path $BackupRoot -Force | Out-Null

# Restrict BackupRoot ACLs to current user + SYSTEM (best effort inside restricted shells)
try {
  $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls $BackupRoot /inheritance:r /grant:r "${currentUser}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null
} catch {
  Write-Warning "Could not update NTFS ACLs on $BackupRoot : $($_.Exception.Message)"
}

$stamp = Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'
$destDir = Join-Path $BackupRoot "pane-backup-$stamp"
$destDb = Join-Path $destDir 'pane.db'
$destUploads = Join-Path $destDir 'uploads'

New-Item -ItemType Directory -Path $destDir -Force | Out-Null
New-Item -ItemType Directory -Path $destUploads -Force | Out-Null

# 1. Crash-consistent SQLite snapshot + PRAGMA integrity_check
$helperOutput = & $NodeExe $helperScript backup $sourceDb $destDb
if ($LASTEXITCODE -ne 0) {
  throw "SQLite backup helper failed with exit code $LASTEXITCODE"
}
$dbMeta = $helperOutput | ConvertFrom-Json

# 2. Copy ONLY user media files inside uploads/ (never secrets like .jwt-secret or firebase-service-account.json)
$fileHashes = @{}
$dbHash = (Get-FileHash -LiteralPath $destDb -Algorithm SHA256).Hash.ToLowerInvariant()
$fileHashes['pane.db'] = $dbHash

$copiedUploads = 0
if (Test-Path -LiteralPath $sourceUploads) {
  $uploadFiles = Get-ChildItem -LiteralPath $sourceUploads -File | Where-Object {
    $_.Extension -in @('.png', '.jpg', '.webp')
  }
  foreach ($f in $uploadFiles) {
    $dstFile = Join-Path $destUploads $f.Name
    Copy-Item -LiteralPath $f.FullName -Destination $dstFile -Force
    $h = (Get-FileHash -LiteralPath $dstFile -Algorithm SHA256).Hash.ToLowerInvariant()
    $fileHashes["uploads/$($f.Name)"] = $h
    $copiedUploads += 1
  }
}

# 3. Write verifiable manifest
$manifest = [ordered]@{
  version = 1
  createdAt = (Get-Date).ToUniversalTime().ToString('o')
  excludedSecrets = @('.jwt-secret', 'firebase-service-account.json', '.env')
  sqliteIntegrity = $dbMeta.integrity
  counts = $dbMeta.counts
  uploadedFilesCount = $copiedUploads
  sha256 = $fileHashes
}
$manifestPath = Join-Path $destDir 'manifest.json'
$manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

# 4. Prune backups older than RetentionDays
if ($RetentionDays -gt 0) {
  $cutoff = (Get-Date).AddDays(-$RetentionDays)
  Get-ChildItem -LiteralPath $BackupRoot -Directory -Filter 'pane-backup-*' |
    Where-Object { $_.LastWriteTime -lt $cutoff } |
    ForEach-Object {
      Remove-Item -LiteralPath $_.FullName -Recurse -Force
    }
}

Write-Output "BACKUP_OK|$destDir|files=$copiedUploads|users=$($dbMeta.counts.users)|panes=$($dbMeta.counts.panes)|assets=$($dbMeta.counts.assets)"
