<#
.SYNOPSIS
  Basic health and storage monitor for the local Windows Dela server.
#>
param(
  [string]$HealthUrl = 'http://127.0.0.1:4000/api/health',
  [string]$DataDir = 'C:\Users\levi\Desktop\Dela\apps\server\data',
  [double]$MinFreeGb = 15.0
)

$ErrorActionPreference = 'Stop'

$logDir = Join-Path $DataDir 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$logFile = Join-Path $logDir 'health-monitor.log'
$stamp = (Get-Date).ToUniversalTime().ToString('o')

$driveLetter = (Split-Path -Qualifier $DataDir).TrimEnd(':')
$drive = Get-PSDrive -Name $driveLetter
$freeGb = [math]::Round($drive.Free / 1GB, 2)

$dbBytes = 0L
foreach ($name in @('dela.db', 'dela.db-wal')) {
  $p = Join-Path $DataDir $name
  if (Test-Path -LiteralPath $p) { $dbBytes += (Get-Item -LiteralPath $p).Length }
}
$uploadsDir = Join-Path $DataDir 'uploads'
$uploadBytes = 0L
if (Test-Path -LiteralPath $uploadsDir) {
  $sum = (Get-ChildItem -LiteralPath $uploadsDir -File | Measure-Object -Property Length -Sum).Sum
  if ($sum) { $uploadBytes = [int64]$sum }
}

$healthStatus = 'UNREACHABLE'
$fcmConfigured = $false
try {
  $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 5
  $healthStatus = "$($resp.status)/db=$($resp.database)"
  $fcmConfigured = [bool]$resp.push.fcmConfigured
} catch {
  $healthStatus = "ERROR: $($_.Exception.Message)"
}

$diskWarn = if ($freeGb -lt $MinFreeGb) { ' LOW_DISK_WARNING' } else { '' }
$line = "[$stamp] health=$healthStatus fcm=$fcmConfigured freeGB=$freeGb dbMB=$([math]::Round($dbBytes/1MB,2)) uploadsMB=$([math]::Round($uploadBytes/1MB,2))$diskWarn"
Add-Content -LiteralPath $logFile -Value $line
Write-Output $line
