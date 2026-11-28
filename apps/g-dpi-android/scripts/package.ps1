param([switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$repoRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot '../..'))
if (-not $SkipBuild) { & (Join-Path $PSScriptRoot 'build.ps1') }
$release = Join-Path $projectRoot 'release'
New-Item -ItemType Directory -Force $release | Out-Null
$version = [regex]::Match((Get-Content (Join-Path $projectRoot 'app/build.gradle.kts') -Raw), 'versionName\s*=\s*"([0-9.]+)"').Groups[1].Value
if (-not $version) { throw 'Could not find the Android release version.' }
$sourceZip = Join-Path $release "G-DPI-Android-$version-source.zip"
$stream = [IO.File]::Open($sourceZip, [IO.FileMode]::Create)
$archive = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create)
$excluded = @('.git', '.gradle', '.cxx', '.externalNativeBuild', '.idea', 'build', 'release', 'private', 'jniLibs')
function Add-SourceDirectory([string]$directory) {
    foreach ($entry in Get-ChildItem -LiteralPath $directory -Force) {
        if ($entry.PSIsContainer) {
            if ($entry.Name -notin $excluded) { Add-SourceDirectory $entry.FullName }
        } elseif ($entry.Name -notin @('local.properties', '.DS_Store') -and $entry.Extension -ne '.log') {
            $relative = [IO.Path]::GetRelativePath($repoRoot, $entry.FullName).Replace('\', '/')
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $entry.FullName, $relative) | Out-Null
        }
    }
}
try {
    Add-SourceDirectory $projectRoot
    foreach ($relative in @('packages/theme/src/tokens.css', 'tools/icons/generate.mjs', 'tools/release/sign-updates.mjs', 'LICENSE')) {
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, (Join-Path $repoRoot $relative), $relative) | Out-Null
    }
} finally { $archive.Dispose(); $stream.Dispose() }
Copy-Item (Join-Path $projectRoot 'LICENSE') (Join-Path $release 'LICENSE.txt') -Force
Copy-Item (Join-Path $projectRoot 'README.md') (Join-Path $release 'README.md') -Force
Copy-Item (Join-Path $projectRoot 'THIRD_PARTY_NOTICES.md') (Join-Path $release 'THIRD_PARTY_NOTICES.md') -Force
Get-ChildItem -LiteralPath $release -File | Where-Object { $_.Extension -in @('.apk', '.zip') } | ForEach-Object {
    $hash = Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256
    [IO.File]::WriteAllText($_.FullName + '.sha256', $hash.Hash.ToLowerInvariant() + '  ' + $_.Name + "`n")
}
Get-ChildItem -LiteralPath $release | Select-Object Name,Length
