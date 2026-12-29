<#
.SYNOPSIS
  Configures Windows auto-start, crash recovery, daily backups, monitoring, power settings,
  and inbound port 4000 firewall hardening for Dela production hosting.
.DESCRIPTION
  Run in an elevated (Administrator) PowerShell AFTER you have:
    1) Created a Named Cloudflare Tunnel (`cloudflared tunnel login` + `create` + `route dns`)
    2) Verified `C:\Users\levi\.dela-config\server.env` with your permanent domain and contact info.
  Supports -WhatIf to preview every action without making system changes!
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$RepoRoot = 'C:\Users\levi\Desktop\Dela',
  [string]$BackupRoot = 'C:\Users\levi\DelaBackups'
)

$ErrorActionPreference = 'Stop'

$startScript = Join-Path $RepoRoot 'scripts\start-dela-production.ps1'
$backupScript = Join-Path $RepoRoot 'scripts\server-backup.ps1'
$monitorScript = Join-Path $RepoRoot 'scripts\server-health-monitor.ps1'

# 1. Disable sleep & hibernation while plugged into AC power
if ($PSCmdlet.ShouldProcess('Windows AC Power Plan', 'Disable standby and hibernate timeouts')) {
  & powercfg /change standby-timeout-ac 0
  & powercfg /change hibernate-timeout-ac 0
}

# 2. Block external inbound TCP 4000 (defense-in-depth alongside DELA_HOST=127.0.0.1)
if ($PSCmdlet.ShouldProcess('Windows Defender Firewall', 'Block inbound TCP port 4000')) {
  $existingRule = Get-NetFirewallRule -DisplayName 'Dela Block External Port 4000' -ErrorAction SilentlyContinue
  if (-not $existingRule) {
    New-NetFirewallRule `
      -DisplayName 'Dela Block External Port 4000' `
      -Direction Inbound `
      -Protocol TCP `
      -LocalPort 4000 `
      -Action Block `
      -Profile Any | Out-Null
  }
}

# 3. Scheduled Task: Auto-start Dela Server on Windows boot + automatic crash restart (1 min interval)
if ($PSCmdlet.ShouldProcess('Task Scheduler', 'Register DelaServerProduction task with crash restart')) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`""
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Days 0) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName 'DelaServerProduction' -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest -Force | Out-Null
}

# 4. Scheduled Task: Daily secret-free SQLite + uploads backup at 03:30
if ($PSCmdlet.ShouldProcess('Task Scheduler', 'Register DelaServerDailyBackup task (03:30 daily)')) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$backupScript`" -BackupRoot `"$BackupRoot`""
  $trigger = New-ScheduledTaskTrigger -Daily -At 3:30am
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries
  Register-ScheduledTask -TaskName 'DelaServerDailyBackup' -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest -Force | Out-Null
}

# 5. Scheduled Task: Health & storage monitor every 15 minutes
if ($PSCmdlet.ShouldProcess('Task Scheduler', 'Register DelaServerHealthMonitor task (every 15 min)')) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$monitorScript`""
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries
  Register-ScheduledTask -TaskName 'DelaServerHealthMonitor' -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest -Force | Out-Null
}

Write-Output 'SETUP_COMPLETE (Remember to install Named Cloudflare Tunnel as Windows Service: cloudflared service install)'
