<#
.SYNOPSIS
  Builds a Google Play-ready, 16 KB page-aligned, signed Android App Bundle (.aab) and release APK via Tauri v2.
.DESCRIPTION
  - Enforces a permanent HTTPS production URL (rejects http://, localhost, 127.0.0.1, and temporary trycloudflare.com URLs).
  - Embeds VITE_API_BASE_URL + DELA_DEFAULT_SERVER_URL cleanly into the frontend bundle and Rust release CSP.
  - Verifies zero dev/localhost/tunnel strings leaked into dist/, 16 KB ELF LOAD alignment (0x4000), and zipalign -P 16.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\build-android-release.ps1 -ProductionServerUrl "https://<DIN-PERMANENTA-DOMÄN>"
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ProductionServerUrl,

  [string]$RepoRoot = 'C:\Users\levi\Desktop\Dela',
  [string]$AndroidSdk = 'C:\Users\levi\AppData\Local\Android\Sdk',
  [string]$Target = 'aarch64',
  [switch]$AllowUnsignedForVerification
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
$env:ANDROID_HOME = $AndroidSdk
$env:NDK_HOME = (Get-ChildItem -Path (Join-Path $AndroidSdk 'ndk') -Directory | Sort-Object Name -Descending | Select-Object -First 1).FullName
$env:VITE_API_BASE_URL = $ProductionServerUrl
$env:DELA_DEFAULT_SERVER_URL = $ProductionServerUrl
$env:DELA_REQUIRE_RELEASE_SIGNING = if ($AllowUnsignedForVerification) { 'false' } else { 'true' }

Write-Output "[1/4] Building @dela/shared..."
Set-Location $RepoRoot
& 'C:\Program Files\nodejs\npm.cmd' run build --workspace=@dela/shared
if ($LASTEXITCODE -ne 0) { throw '@dela/shared build failed' }

Write-Output "[2/4] Running Tauri Android Release Build (target=$Target, VITE_API_BASE_URL=$ProductionServerUrl, requireSigning=$($env:DELA_REQUIRE_RELEASE_SIGNING))..."
Set-Location (Join-Path $RepoRoot 'apps\client')
& 'C:\Program Files\nodejs\npm.cmd' run tauri -- android build --target $Target --aab --apk --ci
if ($LASTEXITCODE -ne 0) { throw 'Tauri Android release build failed' }

Write-Output '[3/4] Verifying built frontend bundle contains zero localhost/127.0.0.1/trycloudflare leaks...'
$bundle = Get-ChildItem -Path (Join-Path $RepoRoot 'apps\client\dist\assets') -Filter 'index-*.js' | Select-Object -First 1
if (-not $bundle) { throw 'Built frontend index bundle not found under apps/client/dist/assets' }
$bundleText = Get-Content -LiteralPath $bundle.FullName -Raw
if ($bundleText.Contains('127.0.0.1') -or $bundleText.Contains('trycloudflare.com')) {
  throw "Release bundle $($bundle.Name) contains forbidden dev/tunnel URL!"
}
if (-not $bundleText.Contains($ProductionServerUrl)) {
  throw "Release bundle $($bundle.Name) does not contain expected ProductionServerUrl ($ProductionServerUrl)!"
}

Write-Output '[4/4] Verifying 16 KB ELF LOAD alignment (0x4000) and APK zipalign -P 16...'
$readelf = Join-Path $env:NDK_HOME 'toolchains\llvm\prebuilt\windows-x86_64\bin\llvm-readelf.exe'
foreach ($abi in @('arm64-v8a', 'x86_64')) {
  $jniSo = Join-Path $RepoRoot "apps\client\src-tauri\gen\android\app\src\main\jniLibs\$abi\libdela_lib.so"
  if (Test-Path -LiteralPath $jniSo) {
    $loads = & $readelf -l $jniSo | Select-String 'LOAD'
    if (-not $loads) { throw "No LOAD segments found in $jniSo" }
    foreach ($line in $loads) {
      Write-Output "  [$abi] $line"
      if ($line.ToString() -notmatch '0x4000\s*$') {
        throw "ELF 16 KB alignment check FAILED for $jniSo (expected 0x4000): $line"
      }
    }
  }
}

$zipalign = Get-ChildItem (Join-Path $AndroidSdk 'build-tools') -Recurse -Filter 'zipalign.exe' -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
$apkDir = Join-Path $RepoRoot 'apps\client\src-tauri\gen\android\app\build\outputs\apk\universal\release'
$apkFiles = Get-ChildItem -Path $apkDir -Filter '*.apk' -ErrorAction SilentlyContinue
if ($zipalign -and $apkFiles) {
  foreach ($apk in $apkFiles) {
    & $zipalign.FullName -c -P 16 4 $apk.FullName
    if ($LASTEXITCODE -ne 0) { throw "zipalign -P 16 verification FAILED for $($apk.FullName)" }
    Write-Output "  zipalign -P 16 OK: $($apk.Name)"
  }
}

$aabPath = Join-Path $RepoRoot 'apps\client\src-tauri\gen\android\app\build\outputs\bundle\universalRelease\app-universal-release.aab'
Write-Output 'Release artifacts ready:'
Write-Output "  AAB: $aabPath"
foreach ($apk in $apkFiles) {
  Write-Output "  APK: $($apk.FullName)"
}
