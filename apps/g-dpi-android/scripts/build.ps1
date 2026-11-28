param([switch]$SkipChecks)
$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$repoRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot '../..'))
$bundledTools = Join-Path $repoRoot 'tools/android'
if (-not $env:JAVA_HOME) {
    $jdk = Get-ChildItem (Join-Path $bundledTools 'java') -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($jdk) { $env:JAVA_HOME = $jdk.FullName }
}
if (-not $env:ANDROID_HOME -and (Test-Path (Join-Path $bundledTools 'sdk'))) {
    $env:ANDROID_HOME = Join-Path $bundledTools 'sdk'
}
if (-not $env:JAVA_HOME -or -not $env:ANDROID_HOME) { throw 'Set JAVA_HOME to JDK 17 and ANDROID_HOME to the Android SDK.' }
$env:PATH = "$env:JAVA_HOME/bin;$env:PATH"
$privateDir = Join-Path $projectRoot 'private'
New-Item -ItemType Directory -Force $privateDir | Out-Null
$signingFile = Join-Path $privateDir 'signing.properties'
$passwordFile = Join-Path $privateDir 'password.txt'
$keyFile = Join-Path $privateDir 'g-dpi.jks'
if (-not (Test-Path $keyFile)) {
    if (Test-Path $signingFile) { throw 'Signing key is missing. Restore private/g-dpi.jks before rebuilding updates.' }
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    $password = [Convert]::ToBase64String($bytes)
    [IO.File]::WriteAllText($passwordFile, $password)
    & "$env:JAVA_HOME/bin/keytool.exe" -genkeypair -keystore $keyFile -storepass:file $passwordFile -keypass:file $passwordFile -alias g-dpi -keyalg RSA -keysize 4096 -validity 10000 -dname 'CN=G-DPI, O=Garam, C=TR'
    if ($LASTEXITCODE -ne 0) { throw 'Signing key generation failed.' }
    [IO.File]::WriteAllText($signingFile, "password=$password`n")
}
Push-Location $projectRoot
try {
    $env:GARAM_ANDROID_UPDATE_KEY = [string](node ../../tools/release/sign-updates.mjs android-key)
    if ($LASTEXITCODE -ne 0) { throw 'Could not load the update verification key.' }
    node scripts/sync-theme.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Theme generation failed.' }
    node scripts/generate-icons.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Icon generation failed.' }
    $tasks = @('assembleRelease')
    if (-not $SkipChecks) { $tasks += @('lintRelease', 'testReleaseUnitTest') }
    & ./gradlew.bat @tasks --console=plain
    if ($LASTEXITCODE -ne 0) { throw 'Android build or checks failed.' }
    New-Item -ItemType Directory -Force release | Out-Null
    $version = [regex]::Match((Get-Content app/build.gradle.kts -Raw), 'versionName\s*=\s*"([0-9.]+)"').Groups[1].Value
    if (-not $version) { throw 'Could not find the Android release version.' }
    $apk = "release/G-DPI-Android-$version.apk"
    Copy-Item app/build/outputs/apk/release/app-release.apk $apk -Force
    & "$env:ANDROID_HOME/build-tools/34.0.0/apksigner.bat" verify --verbose $apk
    if ($LASTEXITCODE -ne 0) { throw 'APK signature verification failed.' }
    Get-FileHash $apk -Algorithm SHA256
} finally { Pop-Location }
