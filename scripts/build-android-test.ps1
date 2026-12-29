<#
.SYNOPSIS
  Builds a debug-signed, 16 KB-aligned, LAN-capable standalone Android test APK (`com.dela.app.test`, "Dela Test").
.DESCRIPTION
  - Completely separate package ID (`com.dela.app.test`) so it installs side-by-side with production `com.dela.app`.
  - Disables production google-services processing so ZERO production Firebase credentials are bundled.
  - Compiles debug Rust `libdela_lib.so` WITH `tauri/custom-protocol` (embeds `apps/client/dist` cleanly while
    enabling debug LAN HTTP CSP so Android can reach http://<LAN-IP>:4100 directly on Wi-Fi).
  - Restores release `libdela_lib.so` afterward if `-RestoreReleaseSo` is passed or during release builds.
  - Verifies 16 KB ELF LOAD alignment (0x4000), `zipalign -P 16`, and debug APK signature.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\build-android-test.ps1
#>
param(
  [string]$RepoRoot = 'C:\Users\levi\Desktop\Dela',
  [string]$AndroidSdk = 'C:\Users\levi\AppData\Local\Android\Sdk',
  [switch]$Offline,
  [switch]$Minified
)

$ErrorActionPreference = 'Stop'
if (-not $env:JAVA_HOME -and (Test-Path 'C:\Users\levi\AppData\Local\Programs\jdk-21')) {
  $env:JAVA_HOME = 'C:\Users\levi\AppData\Local\Programs\jdk-21'
}
$javaBin = if ($env:JAVA_HOME) { "$env:JAVA_HOME\bin;" } else { '' }
$env:PATH = "${javaBin}C:\Program Files\nodejs;C:\Users\levi\.cargo\bin;$env:PATH"
$env:ANDROID_HOME = $AndroidSdk
$ndkDir = (Get-ChildItem -Path (Join-Path $AndroidSdk 'ndk') -Directory | Sort-Object Name -Descending | Select-Object -First 1).FullName
$env:NDK_HOME = $ndkDir
$ndkBin = Join-Path $ndkDir 'toolchains\llvm\prebuilt\windows-x86_64\bin'

# Never bake a hardcoded dev localhost or trycloudflare URL into the frontend bundle
Remove-Item Env:VITE_API_BASE_URL -ErrorAction SilentlyContinue
Remove-Item Env:DELA_DEFAULT_SERVER_URL -ErrorAction SilentlyContinue

Write-Output '[1/5] Building @dela/shared and @dela/client production frontend bundle...'
Set-Location -LiteralPath $RepoRoot
& 'C:\Program Files\nodejs\npm.cmd' run build --workspace=@dela/shared
if ($LASTEXITCODE -ne 0) { throw '@dela/shared build failed' }
& 'C:\Program Files\nodejs\npm.cmd' run build --workspace=@dela/client
if ($LASTEXITCODE -ne 0) { throw '@dela/client build failed' }

$bundle = Get-ChildItem -Path (Join-Path $RepoRoot 'apps\client\dist\assets') -Filter 'index-*.js' | Select-Object -First 1
$bundleText = Get-Content -LiteralPath $bundle.FullName -Raw
if ($bundleText.Contains('127.0.0.1') -or $bundleText.Contains('trycloudflare.com')) {
  throw "Frontend bundle $($bundle.Name) leaked dev/tunnel address!"
}

Write-Output '[2/5] Compiling 16 KB-aligned Android debug libdela_lib.so (embedded dist + LAN HTTP debug CSP)...'
Set-Location -LiteralPath (Join-Path $RepoRoot 'apps\client\src-tauri')
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = Join-Path $ndkBin 'aarch64-linux-android24-clang.cmd'
$env:CC_aarch64_linux_android = Join-Path $ndkBin 'aarch64-linux-android24-clang.cmd'
$env:AR_aarch64_linux_android = Join-Path $ndkBin 'llvm-ar.exe'
$env:TAURI_ENV_PLATFORM = 'android'
$cargoArgs = @('build', '--target', 'aarch64-linux-android', '--features', 'tauri/custom-protocol')
if ($Offline) { $cargoArgs += '--offline' }
& cargo @cargoArgs
if ($LASTEXITCODE -ne 0) { throw 'Android debug Rust build failed' }

$srcDebugSo = Join-Path $RepoRoot 'apps\client\src-tauri\target\aarch64-linux-android\debug\libdela_lib.so'
$jniDir = Join-Path $RepoRoot 'apps\client\src-tauri\gen\android\app\src\main\jniLibs\arm64-v8a'
$dstMainSo = Join-Path $jniDir 'libdela_lib.so'
$backupReleaseSo = Join-Path $RepoRoot 'apps\client\src-tauri\target\aarch64-linux-android\release\libdela_lib.so'
New-Item -ItemType Directory -Path $jniDir -Force | Out-Null
Copy-Item -LiteralPath $srcDebugSo -Destination $dstMainSo -Force

Write-Output '[3/5] Verifying 16 KB ELF LOAD alignment on debug libdela_lib.so...'
$readelf = Join-Path $ndkBin 'llvm-readelf.exe'
$loads = & $readelf -l $dstMainSo | Select-String 'LOAD'
foreach ($line in $loads) {
  Write-Output "  $line"
  if ($line.ToString() -notmatch '0x4000\s*$') {
    throw "ELF 16 KB alignment failed on debug libdela_lib.so: $line"
  }
}

$variantName = if ($Minified) { 'minifiedTest' } else { 'debug' }
$gradleTask = if ($Minified) { ':app:assembleUniversalMinifiedTest' } else { ':app:assembleUniversalDebug' }
$apkFileName = if ($Minified) { 'app-universal-minifiedTest.apk' } else { 'app-universal-debug.apk' }
$dedicatedTestGsPath = Join-Path $RepoRoot "apps\client\src-tauri\gen\android\app\src\$variantName\google-services.json"
$hasDedicatedTestGs = Test-Path -LiteralPath $dedicatedTestGsPath

Write-Output "[4/5] Assembling debug-signed Dela Test APK ($variantName, com.dela.app.test, zero prod Firebase config)..."
# Purge any stale generated test google-services resources and prior test APK (avoids zipflinger slack growth)
Get-ChildItem -Path (Join-Path $RepoRoot 'apps\client\src-tauri\gen\android\app\build\generated\res') -Directory -Filter '*GoogleServices*' -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match 'Debug|MinifiedTest' } |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
$apkOutPath = Join-Path $RepoRoot "apps\client\src-tauri\gen\android\app\build\outputs\apk\universal\$variantName\$apkFileName"
if (Test-Path -LiteralPath $apkOutPath) { Remove-Item -LiteralPath $apkOutPath -Force -ErrorAction SilentlyContinue }
Set-Location -LiteralPath (Join-Path $RepoRoot 'apps\client\src-tauri\gen\android')
$gradleArgs = @(
  $gradleTask,
  '-x', 'rustBuildArm64Debug',
  '-x', 'rustBuildUniversalDebug',
  '-PabiList=arm64-v8a',
  '-ParchList=arm64',
  '-PtargetList=aarch64',
  '--no-daemon'
)
if ($Offline) { $gradleArgs += '--offline' }
try {
  & '.\gradlew.bat' @gradleArgs
  if ($LASTEXITCODE -ne 0) { throw "Gradle $gradleTask failed" }
} finally {
  # Restore release .so in jniLibs if it exists so main/jniLibs never stays accidentally on debug
  if (Test-Path -LiteralPath $backupReleaseSo) {
    Copy-Item -LiteralPath $backupReleaseSo -Destination $dstMainSo -Force
  }
}

Write-Output "[5/5] Verifying APK zipalign -P 16 and debug signature ($variantName)..."
$apkPath = $apkOutPath
if (-not (Test-Path -LiteralPath $apkPath)) { throw "Test APK missing: $apkPath" }

$buildTools = Get-ChildItem (Join-Path $AndroidSdk 'build-tools') -Directory | Sort-Object Name -Descending | Select-Object -First 1
$zipalign = Join-Path $buildTools.FullName 'zipalign.exe'
$apksigner = Join-Path $buildTools.FullName 'apksigner.bat'
$aapt2 = Join-Path $buildTools.FullName 'aapt2.exe'

& $zipalign -c -P 16 4 $apkPath
if ($LASTEXITCODE -ne 0) { throw "zipalign -P 16 failed for $variantName test APK" }
& $apksigner verify --print-certs $apkPath
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed for $variantName test APK" }
$apkStrings = & $aapt2 dump strings $apkPath
$prodFbLeaks = $apkStrings | Select-String 'dela-3e545'
if ($prodFbLeaks) { throw "Test APK leaked production Firebase project dela-3e545: $prodFbLeaks" }
if (-not $hasDedicatedTestGs) {
  $fbLeaks = $apkStrings | Select-String 'google_app_id|gcm_defaultSenderId|firebasestorage\.app'
  if ($fbLeaks) { throw "Test APK leaked Firebase strings without a dedicated test google-services.json: $fbLeaks" }
}
$manifestTree = (& $aapt2 dump xmltree $apkPath --file AndroidManifest.xml) -join "`n"
if ($manifestTree -notmatch 'package="com\.dela\.app\.test"') { throw 'Test APK missing package="com.dela.app.test"' }
if (-not $Minified -and $manifestTree -notmatch 'debuggable\(0x0101000f\)=true') { throw 'Debug test APK is not debuggable=true' }
if ($Minified -and $manifestTree -match 'debuggable\(0x0101000f\)=true') { throw 'R8 minifiedTest APK must have debuggable=false so R8 full optimization runs' }
if ($manifestTree -notmatch 'usesCleartextTraffic\(0x010104ec\)=true') { throw 'Test APK missing usesCleartextTraffic=true' }
$resDump = (& $aapt2 dump resources $apkPath) -join "`n"
$netSecMatch = [regex]::Match($resDump, 'xml/network_security_config[\r\n]+\s+\([^\)]*\)\s+\(file\)\s+([^\s]+)')
$netSecFile = if ($netSecMatch.Success) { $netSecMatch.Groups[1].Value } else { 'res/xml/network_security_config.xml' }
$netSecTree = (& $aapt2 dump xmltree $apkPath --file $netSecFile) -join "`n"
if ($netSecTree -notmatch 'cleartextTrafficPermitted=true') { throw "Test APK missing cleartextTrafficPermitted=true in $netSecFile" }

$item = Get-Item -LiteralPath $apkPath
$sha = (Get-FileHash -LiteralPath $apkPath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Output "ANDROID_TEST_APK_OK|variant=$variantName|$($item.FullName)|bytes=$($item.Length)|sha256=$sha"
