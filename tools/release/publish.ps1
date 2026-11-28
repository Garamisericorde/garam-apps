param([string]$Gh = 'gh', [string]$Target = 'codex/setup-release')
$ErrorActionPreference = 'Stop'
if ($Gh -eq 'gh' -and -not (Get-Command gh -ErrorAction SilentlyContinue)) {
  $Gh = Join-Path $env:LOCALAPPDATA 'Programs/GitHub CLI/gh.exe'
}
$repo = 'Garamisericorde/garam-apps'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$catalog = Get-Content -LiteralPath (Join-Path $root 'catalog.json') -Raw | ConvertFrom-Json
& node (Join-Path $PSScriptRoot 'sign-updates.mjs')
if ($LASTEXITCODE -ne 0) { throw 'The update catalog could not be signed.' }
& $Gh auth status
if ($LASTEXITCODE -ne 0) { throw 'GitHub login required: gh auth login --web --scopes workflow' }
$releaseList = & $Gh release list --repo $repo --limit 200 --json tagName
if ($LASTEXITCODE -ne 0) { throw 'Could not read GitHub releases' }
$knownTags = @((ConvertFrom-Json -InputObject ($releaseList -join "`n")).tagName)
foreach ($app in @($catalog.apps) + @($catalog.androidApps | Where-Object { $_ })) {
  $tag = "$($app.id)-v$($app.version)"
  $artifact = Join-Path $root ("apps/$($app.id)/release/$($app.installer.fileName)")
  if ($tag -in $knownTags) {
    $releaseJson = & $Gh api "repos/$repo/releases/tags/$tag"
    if ($LASTEXITCODE -ne 0) { throw "Could not verify existing release: $tag" }
    $asset = (ConvertFrom-Json -InputObject ($releaseJson -join "`n")).assets | Where-Object name -EQ $app.installer.fileName | Select-Object -First 1
    if ($asset) {
      if ($asset.digest -ne ('sha256:' + $app.installer.sha256)) { throw "Published artifact differs: $tag. Increment the version before republishing." }
      if ($app.id -eq 'g-dpi-android') {
        $sourceName = "G-DPI-Android-$($app.version)-source.zip"
        if ($sourceName -notin (ConvertFrom-Json -InputObject ($releaseJson -join "`n")).assets.name) {
          $source = Join-Path (Split-Path $artifact) $sourceName
          if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing Android source archive: $sourceName" }
          & $Gh release upload $tag $source --repo $repo
          if ($LASTEXITCODE -ne 0) { throw "Android source upload failed: $tag" }
        }
      }
      Write-Output "$tag is already published and verified."
      continue
    }
  }
  if ((Get-FileHash -LiteralPath $artifact).Hash -ne $app.installer.sha256) { throw "Artifact changed after catalog generation: $($app.name)" }
  $assets = @($artifact)
  if ($app.id -eq 'g-dpi-android') {
    $source = Join-Path (Split-Path $artifact) "G-DPI-Android-$($app.version)-source.zip"
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing Android source archive: $source" }
    $assets += $source
  }
  if ($tag -notin $knownTags) {
    & $Gh release create $tag --repo $repo --target $Target --title "$($app.name) $($app.version)" --notes "$($app.description)" --latest=false
    if ($LASTEXITCODE -ne 0) { throw "Release creation failed: $tag" }
  }
  & $Gh release upload $tag @assets --repo $repo
  if ($LASTEXITCODE -ne 0) { throw "Asset upload failed: $tag" }
}
# Publish the catalog only after every referenced asset exists.
if ('catalog' -notin $knownTags) {
  & $Gh release create catalog --repo $repo --title 'Garam app catalog' --notes 'Live application list used by Garam Setup.' --latest=false
  if ($LASTEXITCODE -ne 0) { throw 'Catalog release creation failed' }
}
& $Gh release upload catalog (Join-Path $root 'catalog.json') --repo $repo --clobber
if ($LASTEXITCODE -ne 0) { throw 'Catalog upload failed' }
& $Gh release upload catalog (Join-Path $root 'release/updates.json') --repo $repo --clobber
if ($LASTEXITCODE -ne 0) { throw 'Signed update catalog upload failed' }
Write-Output 'All installers and the live catalog are published.'
