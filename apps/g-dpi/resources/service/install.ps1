param(
  [ValidateSet('superonline', 'vodafone-zapret')][string]$Profile = 'superonline'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'deployment.ps1')
. (Join-Path $PSScriptRoot 'control-core.ps1')
$operationLock = $null
$backup = $null
$backupReady = $false
$installedPath = $null
try {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Right-click the provider installation BAT and choose Run as administrator.'
  }
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'G-DPI requires Windows x64.' }
  if (Get-Service GoodbyeDPI -ErrorAction SilentlyContinue) { throw 'Remove the existing GoodbyeDPI service using its own removal script first.' }
  $stateDirectory = Join-Path $env:ProgramData 'G-DPI'
  Assert-ControlDirectory $stateDirectory
  $operationLock = Enter-ControlLock $stateDirectory
  $packageVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package-version.json') -Raw | ConvertFrom-Json).version
  $sourceEngine = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../engine'))
  $manifest = Get-Content -LiteralPath (Join-Path $sourceEngine 'manifest.json') -Raw | ConvertFrom-Json
  foreach ($name in @('goodbyedpi.exe', 'WinDivert.dll', 'WinDivert64.sys')) {
    if ((Get-FileHash -LiteralPath (Join-Path $sourceEngine $name)).Hash -ne $manifest.files.$name) { throw "Engine integrity check failed: $name" }
  }
  if ($Profile -eq 'superonline') {
    . (Join-Path $PSScriptRoot 'superonline-core.ps1')
    Assert-DiscordDomainList (Join-Path $sourceEngine 'discord-domains.txt')
  }
  $destination = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'G-DPI'
  Assert-ControlDirectory $destination
  $engineDestination = Join-Path $destination 'engine'
  $serviceDestination = Join-Path $destination 'service'
  $existing = Get-Service G-DPI -ErrorAction SilentlyContinue
  $installedPath = Join-Path $stateDirectory 'installed.json'
  $previous = Read-ControlJson $installedPath
  $managementState = Read-ControlJson (Join-Path $stateDirectory 'management/state.json')
  if ($existing -and $previous -and $PSScriptRoot -ne $serviceDestination) {
    $backup = Join-Path $stateDirectory ('update-backup-' + [guid]::NewGuid())
    Copy-Item -LiteralPath $destination -Destination $backup -Recurse
    $backupReady = $true
  }
  if ($existing -and $existing.Status -ne 'Stopped') {
    Stop-Service G-DPI
    $existing.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
  }
  Stop-InstalledEngine (Join-Path $engineDestination 'goodbyedpi.exe')
  Stop-InstalledEngine (Join-Path $destination 'zapret/winws2.exe')
  New-Item -ItemType Directory -Force $engineDestination, $serviceDestination | Out-Null
  if ($sourceEngine -ne $engineDestination) {
    foreach ($file in Get-ChildItem -LiteralPath $sourceEngine -File) {
      Copy-EngineFile $file.FullName (Join-Path $engineDestination $file.Name)
    }
    Copy-Item -LiteralPath (Join-Path $sourceEngine 'licenses') -Destination $engineDestination -Recurse -Force
  }
  if ($Profile -eq 'vodafone-zapret') {
    $sourceZapret = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../zapret'))
    $zapretManifest = Get-Content -LiteralPath (Join-Path $sourceZapret 'manifest.json') -Raw | ConvertFrom-Json
    foreach ($entry in $zapretManifest.files.PSObject.Properties) {
      if ((Get-FileHash -LiteralPath (Join-Path $sourceZapret $entry.Name)).Hash -ne $entry.Value) { throw "Zapret integrity check failed: $($entry.Name)" }
    }
    $zapretDestination = Join-Path $destination 'zapret'
    foreach ($file in Get-ChildItem -LiteralPath $sourceZapret -Recurse -File) {
      $relative = $file.FullName.Substring($sourceZapret.Length + 1)
      $target = Join-Path $zapretDestination $relative
      New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
      if ($file.FullName -ne $target) { Copy-EngineFile $file.FullName $target }
    }
  }
  if ($PSScriptRoot -ne $serviceDestination) {
    foreach ($file in Get-ChildItem -LiteralPath $PSScriptRoot -File) {
      Copy-Item -LiteralPath $file.FullName -Destination $serviceDestination -Force
    }
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'management/agent.ps1')) {
      Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'management') -Destination $serviceDestination -Recurse -Force
    }
  }
  # Remove the remote-control helpers left by earlier packages.
  foreach ($name in @('control.ps1', 'control-runner.ps1', 'suite-policy.ps1', 'control-config.json', 'control-public-key.xml', 'notice.ps1')) {
    $obsolete = Join-Path $serviceDestination $name
    if (Test-Path -LiteralPath $obsolete) { Remove-Item -LiteralPath $obsolete -Force }
  }
  $managementDir = Join-Path $serviceDestination 'management'
  $installArgs = @('-Action', 'install', '-Profile', $Profile, '-FromInstaller')
  if ($managementState.enabled -eq $false) { $installArgs += '-KeepDisabled' }
  & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $serviceDestination 'manage.ps1') @installArgs
  if ($LASTEXITCODE -ne 0) { throw 'Service installation failed.' }
  Unregister-ControlTasks
  Write-ControlJson @{ version=$packageVersion; profile=$Profile } $installedPath
  if (Test-Path -LiteralPath (Join-Path $managementDir 'agent.ps1')) {
    . (Join-Path $managementDir 'management-core.ps1')
    Register-ManagementTask 'G-DPI Management' 'g-dpi' (Join-Path $managementDir 'agent.ps1') -System
  }
  if ((Test-Path -LiteralPath (Join-Path $stateDirectory 'notice.json'))) { Remove-Item -LiteralPath (Join-Path $stateDirectory 'notice.json') -Force }
  Write-Output "Installed to $destination. You may now delete the extracted package."
  Write-Output 'The management task checks for signed application updates.'
} catch {
  $failure = $_
  if ($backupReady) {
    try {
      $service = Get-Service G-DPI -ErrorAction SilentlyContinue
      if ($service -and $service.Status -ne 'Stopped') {
        Stop-Service G-DPI
        $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
      }
      Stop-InstalledEngine (Join-Path $destination 'engine/goodbyedpi.exe')
      Stop-InstalledEngine (Join-Path $destination 'zapret/winws2.exe')
      foreach ($file in Get-ChildItem -LiteralPath $backup -File -Recurse) {
        $relative = $file.FullName.Substring($backup.Length + 1)
        $target = Join-Path $destination $relative
        New-Item -Path (Split-Path $target) -ItemType Directory -Force | Out-Null
        Copy-EngineFile $file.FullName $target
      }
      $rollbackArgs = @('-Action', 'install', '-Profile', $previous.profile, '-FromInstaller')
      if ($managementState.enabled -eq $false) { $rollbackArgs += '-KeepDisabled' }
      & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $serviceDestination 'manage.ps1') @rollbackArgs
      if ($LASTEXITCODE -ne 0) { throw 'The prior service could not be restored.' }
      Write-ControlJson $previous $installedPath
    } catch {
      Write-Error $_ -ErrorAction Continue
      Write-Warning "Recovery files retained at $backup"
      $backup = $null
    }
  }
  Write-Error $failure -ErrorAction Continue
  exit 1
} finally {
  if ($backup -and [IO.Path]::GetFullPath($backup).StartsWith([IO.Path]::GetFullPath($stateDirectory) + '\update-backup-', [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $backup)) {
    Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($operationLock) { $operationLock.Dispose() }
}
