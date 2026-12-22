<#
.SYNOPSIS
  Builds the hardened Windows 11 production desktop binary (.exe) and MSI/NSIS installers with a permanent HTTPS server URL.
.DESCRIPTION
  - Enforces a permanent HTTPS production URL (rejects http://, localhost, 127.0.0.1, and temporary trycloudflare.com URLs).
  - Sets identical VITE_API_BASE_URL and PANE_DEFAULT_SERVER_URL env vars as build-android-release.ps1 so Android and Windows match.
  - Verifies zero localhost/127.0.0.1/trycloudflare leaks in the compiled frontend bundle.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\build-windows-release.ps1 -ProductionServerUrl "https://<DIN-PERMANENTA-DOMÄN>"
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ProductionServerUrl,

  [string]$RepoRoot = 'C:\Users\levi\Desktop\Pane'
)

$ErrorActionPreference = 'Stop'

$ProductionServerUrl = $ProductionServerUrl.Trim().TrimEnd('/')
if (-not $ProductionServerUrl.StartsWith('https://')) {
  throw "ProductionServerUrl MUST start with https:// (got: $ProductionServerUrl)"
}
$parsed = [Uri]$ProductionServerUrl
$isPrivateIp = $parsed.Host -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)'
if (
  $parsed.Host -in @('localhost', '127.0.0.1', '0.0.0.0', '::1') -or
  $isPrivateIp -or
  $parsed.Host.EndsWith('.trycloudflare.com') -or
  $parsed.Host.EndsWith('.local')
) {
  throw "Refusing to bake temporary, private LAN, or local host ($($parsed.Host)) into a production release build. Use your permanent HTTPS domain."
}

$env:PATH = "C:\Program Files\nodejs;C:\Users\levi\.cargo\bin;$env:PATH"
$env:VITE_API_BASE_URL = $ProductionServerUrl
$env:PANE_DEFAULT_SERVER_URL = $ProductionServerUrl

Write-Output "[1/3] Running Windows Tauri production build (VITE_API_BASE_URL=$ProductionServerUrl)..."
Set-Location $RepoRoot
& 'C:\Program Files\nodejs\npm.cmd' run tauri:build
if ($LASTEXITCODE -ne 0) { throw 'Windows Tauri production build failed' }

Write-Output '[2/3] Verifying built frontend bundle contains zero localhost/127.0.0.1/trycloudflare leaks...'
$bundle = Get-ChildItem -Path (Join-Path $RepoRoot 'apps\client\dist\assets') -Filter 'index-*.js' | Select-Object -First 1
if (-not $bundle) { throw 'Built frontend index bundle not found under apps/client/dist/assets' }
$bundleText = Get-Content -LiteralPath $bundle.FullName -Raw
if ($bundleText.Contains('127.0.0.1') -or $bundleText.Contains('trycloudflare.com')) {
  throw "Release bundle $($bundle.Name) contains forbidden dev/tunnel URL!"
}
if (-not $bundleText.Contains($ProductionServerUrl)) {
  throw "Release bundle $($bundle.Name) does not contain expected ProductionServerUrl ($ProductionServerUrl)!"
}

Write-Output '[3/3] Verifying produced Windows release artifacts...'
$artifacts = @(
  (Join-Path $RepoRoot 'apps\client\src-tauri\target\release\pane-desktop.exe'),
  (Join-Path $RepoRoot 'apps\client\src-tauri\target\release\bundle\msi\Pane_0.1.0_x64_en-US.msi'),
  (Join-Path $RepoRoot 'apps\client\src-tauri\target\release\bundle\nsis\Pane_0.1.0_x64-setup.exe')
)
foreach ($a in $artifacts) {
  if (-not (Test-Path -LiteralPath $a)) { throw "Expected release artifact missing: $a" }
  $item = Get-Item -LiteralPath $a
  Write-Output "  OK: $($item.FullName) ($($item.Length) bytes)"
}
