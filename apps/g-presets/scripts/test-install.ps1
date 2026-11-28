$ErrorActionPreference = 'Stop'
# The installer runs against isolated directories; simulate a closed Discord.
function global:Get-Process { param($Name, $ErrorAction) return @() }
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('g-presets-test-' + [guid]::NewGuid())
$roaming = Join-Path $fixture 'Roaming'
$local = Join-Path $fixture 'Local'
$vencord = Join-Path $roaming 'Vencord'
$resources = Join-Path $local 'discord/app-1.0.0/resources'
New-Item -ItemType Directory -Force (Join-Path $vencord 'dist'), $resources, (Join-Path $roaming 'discord/IndexedDB') | Out-Null
[IO.File]::WriteAllText((Join-Path $vencord 'dist/patcher.js'), 'original-patcher')
[IO.File]::WriteAllText((Join-Path $roaming 'discord/IndexedDB/original.txt'), 'original-indexeddb')
$patcher = Join-Path $vencord 'dist/patcher.js'
[IO.File]::WriteAllText((Join-Path $resources 'app.asar'), ('require(' + ($patcher | ConvertTo-Json -Compress) + ')'))
$publicPackage = Join-Path $fixture 'public-package'
New-Item -ItemType Directory -Path (Join-Path $publicPackage 'scripts') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install.ps1') -Destination (Join-Path $publicPackage 'scripts/install.ps1')
Copy-Item -LiteralPath (Join-Path (Split-Path $PSScriptRoot) 'resources') -Destination (Join-Path $publicPackage 'resources') -Recurse
& (Join-Path $publicPackage 'scripts/install.ps1') -RoamingRoot $roaming -LocalRoot $local
$settings = Get-Content (Join-Path $vencord 'settings/settings.json') -Raw | ConvertFrom-Json
if (-not $settings.plugins.ProfilePresets.enabled) { throw 'Plugin was not enabled.' }
$root = Split-Path $PSScriptRoot
$expected = (Get-FileHash (Join-Path $root 'resources/vencord/renderer.js')).Hash
if ((Get-FileHash (Join-Path $vencord 'dist/renderer.js')).Hash -ne $expected) { throw 'Incorrect renderer installed.' }
$backup = Get-ChildItem (Join-Path $local 'G-Presets/backups') -Directory | Select-Object -First 1
if ((Get-Content (Join-Path $backup.FullName 'Vencord/dist/patcher.js') -Raw) -ne 'original-patcher') { throw 'Vencord recovery backup missing.' }
if ((Get-Content (Join-Path $roaming 'discord/IndexedDB/original.txt') -Raw) -ne 'original-indexeddb') { throw 'Public installation changed the existing preset database.' }
if (Test-Path -LiteralPath (Join-Path $local 'G-Presets/control/consent.json')) { throw 'Unexpected device access consent file.' }
Write-Output 'PASS: public plugin deployment, enablement, existing preset database preservation, recovery backup and installation without device verification.'
