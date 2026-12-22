<#
.SYNOPSIS
  Securely generates a permanent Google Play Upload Keystore (RSA 4096, PKCS12) OUTSIDE the Git repo.
.DESCRIPTION
  - Refuses to overwrite an existing keystore (prevents accidental key loss).
  - Prompts interactively using Read-Host -AsSecureString (never prints passwords to console or logs).
  - Restricts NTFS ACLs on C:\Users\levi\.pane-keys to the current Windows user only.
  - Prints ONLY the public SHA-256 certificate fingerprint at completion.
#>
param(
  [string]$KeyDir = 'C:\Users\levi\.pane-keys',
  [string]$KeyAlias = 'pane-upload',
  [string]$DistinguishedName = 'CN=Pane App, OU=Mobile, O=Pane, C=SE'
)

$ErrorActionPreference = 'Stop'

$keystorePath = Join-Path $KeyDir 'pane-upload-key.jks'
$propsPath = Join-Path $KeyDir 'keystore.properties'

if (Test-Path -LiteralPath $keystorePath) {
  throw "A release keystore ALREADY exists at $keystorePath. Refusing to overwrite an existing signing key!"
}

# Locate keytool from JAVA_HOME or Android Studio JBR
$keytool = $null
$candidates = @(
  $(if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin\keytool.exe' }),
  'C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe',
  'C:\Program Files\Eclipse Adoptium\jdk-21*\bin\keytool.exe',
  'C:\Program Files\Java\jdk*\bin\keytool.exe'
)
foreach ($c in $candidates) {
  if (-not $c) { continue }
  $found = Get-Item -Path $c -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $keytool = $found.FullName; break }
}
if (-not $keytool) {
  $cmd = Get-Command keytool -ErrorAction SilentlyContinue
  if ($cmd) { $keytool = $cmd.Source }
}
if (-not $keytool) {
  throw 'keytool.exe not found. Set JAVA_HOME or install Android Studio / JDK 17+.'
}

$pw1 = Read-Host 'Enter a STRONG release keystore password (min 16 characters)' -AsSecureString
$pw2 = Read-Host 'Confirm release keystore password' -AsSecureString

$bstr1 = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($pw1)
$bstr2 = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($pw2)
try {
  $plain1 = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr1)
  $plain2 = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr2)
  if ($plain1 -ne $plain2) { throw 'Passwords do not match.' }
  if ($plain1.Length -lt 16) { throw 'Password must be at least 16 characters long.' }

  New-Item -ItemType Directory -Path $KeyDir -Force | Out-Null
  $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls $KeyDir /inheritance:r /grant:r "${currentUser}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null

  # Pass password via process environment variable (avoids exposing secret in command-line history)
  $env:PANE_KEYTOOL_PASS = $plain1
  try {
    & $keytool -genkeypair -v `
      -storetype PKCS12 `
      -keystore $keystorePath `
      -alias $KeyAlias `
      -keyalg RSA `
      -keysize 4096 `
      -validity 10000 `
      -dname $DistinguishedName `
      -storepass:env PANE_KEYTOOL_PASS `
      -keypass:env PANE_KEYTOOL_PASS | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "keytool failed with exit code $LASTEXITCODE" }

    $escapedPath = $keystorePath.Replace('\', '\\')
    @(
      "storeFile=$escapedPath"
      "storePassword=$plain1"
      "keyAlias=$KeyAlias"
      "keyPassword=$plain1"
    ) | Set-Content -LiteralPath $propsPath -Encoding UTF8

    & icacls $keystorePath /inheritance:r /grant:r "${currentUser}:F" | Out-Null
    & icacls $propsPath /inheritance:r /grant:r "${currentUser}:F" | Out-Null

    Write-Output "Release upload keystore created safely at: $keystorePath"
    Write-Output "Gradle signing config saved at: $propsPath"
    Write-Output ''
    Write-Output 'Public certificate fingerprints (safe to add to Firebase Console & Google Play):'
    & $keytool -list -v -keystore $keystorePath -alias $KeyAlias -storepass:env PANE_KEYTOOL_PASS |
      Select-String -Pattern 'SHA1:|SHA256:|Valid from:'
  } finally {
    Remove-Item Env:PANE_KEYTOOL_PASS -ErrorAction SilentlyContinue
  }
} finally {
  [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr1)
  [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr2)
}
