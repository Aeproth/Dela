<#
.SYNOPSIS
  Installs the debug-signed Dela Test APK (`com.dela.app.test`, "Dela Test") onto a connected Android phone via ADB.
.DESCRIPTION
  - Uses separate package ID `com.dela.app.test`, so it will NOT conflict with or overwrite production `com.dela.app`.
  - Verifies ADB connection and APK signature before installing.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-android-test.ps1
#>
param(
  [string]$RepoRoot = 'C:\Users\levi\Desktop\Dela',
  [string]$AndroidSdk = 'C:\Users\levi\AppData\Local\Android\Sdk',
  [string]$ApkPath = ''
)

$ErrorActionPreference = 'Stop'
if (-not $env:JAVA_HOME -and (Test-Path 'C:\Users\levi\AppData\Local\Programs\jdk-21')) {
  $env:JAVA_HOME = 'C:\Users\levi\AppData\Local\Programs\jdk-21'
  $env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
}

if (-not $ApkPath) {
  $ApkPath = Join-Path $RepoRoot 'apps\client\src-tauri\gen\android\app\build\outputs\apk\universal\debug\app-universal-debug.apk'
}
if (-not (Test-Path -LiteralPath $ApkPath)) {
  throw "Android test APK not found at $ApkPath. Build it first with: powershell -ExecutionPolicy Bypass -File scripts\build-android-test.ps1"
}

$adb = Join-Path $AndroidSdk 'platform-tools\adb.exe'
if (-not (Test-Path -LiteralPath $adb)) { throw "adb.exe not found at $adb" }

$devicesOut = & $adb devices -l
Write-Output $devicesOut
$attached = $devicesOut | Select-String '\sdevice\s'
if (-not $attached) {
  throw 'No authorized Android device detected over ADB. Connect your OnePlus 9 via USB, enable USB Debugging, and accept the RSA prompt.'
}

$buildTools = Get-ChildItem (Join-Path $AndroidSdk 'build-tools') -Directory | Sort-Object Name -Descending | Select-Object -First 1
$apksigner = Join-Path $buildTools.FullName 'apksigner.bat'
if (Test-Path -LiteralPath $apksigner) {
  & $apksigner verify $ApkPath
  if ($LASTEXITCODE -ne 0) { throw "APK signature verification failed for $ApkPath" }
}

Write-Output "Installing Dela Test (com.dela.app.test) from $ApkPath ..."
& $adb install -r $ApkPath
if ($LASTEXITCODE -ne 0) {
  throw "adb install failed (exit $LASTEXITCODE). If an older test signature exists, uninstall com.dela.app.test first with: `"$adb`" uninstall com.dela.app.test"
}

Write-Output 'INSTALL_OK: "Dela Test" (com.dela.app.test) installed cleanly alongside production Dela.'
Write-Output 'Next step: Open "Dela Test", enter http://<YOUR-PC-LAN-IP>:4100 as Server URL, tap Save Server, and sign in with test_android.'
