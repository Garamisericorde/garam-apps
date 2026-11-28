$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$repoRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot '../..'))
$tools = Join-Path $repoRoot 'tools/android'
if (-not $env:JAVA_HOME) {
    $env:JAVA_HOME = (Get-ChildItem (Join-Path $tools 'java') -Directory | Select-Object -First 1).FullName
}
if (-not $env:ANDROID_HOME) { $env:ANDROID_HOME = Join-Path $tools 'sdk' }
$env:PATH = "$env:JAVA_HOME/bin;$env:PATH"
Push-Location $projectRoot
try {
    node scripts/sync-theme.mjs
    & ./gradlew.bat recordPaparazziRelease --console=plain
    if ($LASTEXITCODE -ne 0) { throw 'Android preview rendering failed.' }
    New-Item -ItemType Directory -Force release | Out-Null
    foreach ($state in @('active', 'inactive', 'info')) {
        $image = Get-ChildItem app/src/test/snapshots/images -Filter "*MainScreenPreviewTest_${state}*.png" | Select-Object -First 1
        if (-not $image) { throw "Missing $state preview" }
        Copy-Item -LiteralPath $image.FullName -Destination "release/preview-$state.png" -Force
    }
} finally { Pop-Location }
