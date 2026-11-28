param(
  [Parameter(Mandatory=$true)][ValidateSet('g-snap','g-note','g-vector','g-recorder','g-dpi','g-presets')][string]$AppId,
  [ValidateSet('Poll','Download','Apply','Scheduled')][string]$Mode = 'Poll',
  [string]$Version,
  [switch]$Disabled,
  [string]$Events,
  [int]$ParentPid = 0,
  [string]$AppExe,
  [switch]$HiddenStart
)
. (Join-Path $PSScriptRoot 'management-core.ps1')
$homePath = Get-ManagementHome $AppId
$installed = $null
$key = Join-Path $PSScriptRoot 'update-key.xml'
$lock = $null
$statePath = Join-Path $homePath 'state.json'
$envelope = Join-Path $homePath 'updates.json'
$status = @{ enabled=$true; ready=$false }
$AppliedEnabled = -not $Disabled

function Update-StagedRelease {
  $manifestTemp = Join-Path $homePath ('catalog-' + [guid]::NewGuid() + '.tmp')
  $artifactTemp = Join-Path $homePath ('artifact-' + [guid]::NewGuid() + '.tmp')
  try {
    Save-ReleaseDownload "$script:ReleaseRoot/catalog/updates.json" $manifestTemp 262144 20
    $release = Get-VerifiedRelease $AppId ([IO.File]::ReadAllText($manifestTemp)) $key
    if ($release -and ([version]$release.version -gt [version]$Version)) {
      $artifact = Join-Path $homePath $release.installer.fileName
      if (-not (Test-StagedArtifact $release $artifact)) {
        Save-ReleaseDownload $release.installer.url $artifactTemp $release.sizeBytes 240
        if (-not (Test-StagedArtifact $release $artifactTemp)) { throw 'Downloaded artifact hash or size differs.' }
        Move-Item -LiteralPath $artifactTemp -Destination $artifact -Force
        $state.events += 'update-ready'
      }
      Move-Item -LiteralPath $manifestTemp -Destination $envelope -Force
      $state.ready = $true
    } elseif (Test-Path -LiteralPath $envelope) {
      Remove-Item -LiteralPath $envelope -Force
    }
    $pattern = "$($script:AppNames[$AppId])-*"
    foreach ($file in Get-ChildItem -LiteralPath $homePath -File -Filter $pattern) {
      if ($file.Name -cne $release.installer.fileName -and $file.Name -match '\.(zip|exe)$') {
        Remove-Item -LiteralPath $file.FullName -Force
      }
    }
  } finally {
    foreach ($file in @($manifestTemp, $artifactTemp)) {
      if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    }
  }
}

function Get-StagedRelease {
  if (-not (Test-Path -LiteralPath $key) -or -not (Test-Path -LiteralPath $envelope)) { return }
  $release = Get-VerifiedRelease $AppId ([IO.File]::ReadAllText($envelope)) $key
  if ($release -and ([version]$release.version -gt [version]$Version)) { return $release }
}

function Install-StagedRelease($release) {
  $artifact = Join-Path $homePath $release.installer.fileName
  if (-not (Test-StagedArtifact $release $artifact)) { throw 'Staged installer hash or size differs.' }
  if ($AppId -notin @('g-dpi','g-presets')) {
    # Keep the artifact read-locked from verification through process startup.
    $guard = [IO.File]::Open($artifact, 'Open', 'Read', 'Read')
    try {
      if (-not (Test-StagedArtifact $release $artifact)) { throw 'Installer changed before launch.' }
      $target = Split-Path -Parent $AppExe
      $process = Start-Process -FilePath $artifact -ArgumentList "/S --updated /D=$target" -WindowStyle Hidden -Wait -PassThru
      if ($process.ExitCode -ne 0) { throw 'Installer reported failure.' }
    } finally { $guard.Dispose() }
    return
  }
  if ($AppId -eq 'g-presets' -and (Get-Process Discord,DiscordPTB,DiscordCanary,Vesktop -ErrorAction SilentlyContinue)) {
    return 'waiting-for-discord'
  }
  $extract = Join-Path $homePath ('extract-' + [guid]::NewGuid())
  try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($artifact, $extract)
    $folder = Join-Path $extract "$($script:AppNames[$AppId])-$($release.version)"
    $action = if ($AppId -eq 'g-dpi') {
      @('-File', (Join-Path $folder 'service/install.ps1'), '-Profile', $installed.profile)
    } else {
      @('-File', (Join-Path $folder 'scripts/install.ps1'), '-Channel', $installed.channel)
    }
    & $script:PowerShellPath -NoProfile -NonInteractive -ExecutionPolicy Bypass @action | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Package installer failed.' }
  } finally {
    $absolute = [IO.Path]::GetFullPath($extract)
    if ($absolute.StartsWith([IO.Path]::GetFullPath($homePath) + '\extract-', [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $absolute)) {
      Remove-Item -LiteralPath $absolute -Recurse -Force
    }
  }
}

function Set-DpiPolicy([bool]$Enabled) {
  $serviceScripts = Split-Path -Parent $PSScriptRoot
  . (Join-Path $serviceScripts 'control-core.ps1')
  $dpiState = Split-Path -Parent $homePath
  $operation = Enter-ControlLock $dpiState
  try {
    $service = Get-Service -Name G-DPI -ErrorAction Stop
    $startup = (Get-CimInstance Win32_Service -Filter "Name='G-DPI'").StartMode
    $dns = Join-Path $serviceScripts 'dns.ps1'
    if ($Enabled) {
      if ($startup -ne 'Disabled') { return }
      if ($installed.profile -eq 'vodafone-zapret') {
        & $script:PowerShellPath -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $dns -Action enable | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Unable to restore the installed DPI profile.' }
      }
      Set-Service -Name G-DPI -StartupType Automatic
      try {
        Start-Service -Name G-DPI
        $service.WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
      } catch {
        Set-Service -Name G-DPI -StartupType Disabled
        throw
      }
    } else {
      if ($startup -ne 'Disabled') { Set-Service -Name G-DPI -StartupType Disabled }
      if ($service.Status -ne 'Stopped') {
        Stop-Service -Name G-DPI
        $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
      }
      if (Test-Path -LiteralPath (Join-Path $dpiState 'dns-backup.json')) {
        & $script:PowerShellPath -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $dns -Action restore -KeepServiceStopped | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Unable to restore the previous DNS policy.' }
      }
    }
  } finally { $operation.Dispose() }
}

try {
  if ($Mode -eq 'Apply') {
    $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
    if ($parent -and -not $parent.WaitForExit(60000)) { exit 1 }
  }
  $cursor = $homePath
  while ($cursor) {
    if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Management directory is a reparse point.'
    }
    $cursor = Split-Path -Parent $cursor
  }
  New-Item -Path $homePath -ItemType Directory -Force | Out-Null
  $lock = [IO.File]::Open((Join-Path $homePath 'agent.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  $previous = Read-ManagementJson $statePath
  $state = @{ enabled=($previous.enabled -ne $false); nextCheck=[long]$previous.nextCheck; nextInstall=[long]$previous.nextInstall
    events=@($previous.events | Where-Object { $_ }); appVersion=$Version; ready=($previous.ready -eq $true); serviceState=$previous.serviceState }
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $status.enabled = $state.enabled

  if ($Mode -eq 'Scheduled') {
    $installFile = if ($AppId -eq 'g-dpi') { Join-Path $env:ProgramData 'G-DPI/installed.json' } else { Join-Path $homePath 'installed.json' }
    $installed = Read-ManagementJson $installFile
    if (-not $installed -or $AppId -notin @('g-dpi','g-presets')) { exit 0 }
    $Version = $installed.version
  }
  if (-not (Test-UpdateVersion $Version)) { throw 'Invalid installed version.' }
  if ($previous.appVersion -cne $Version) { $state.events += 'started'; $state.nextCheck = 0 }
  $state.appVersion = $Version
  if ($Events) { $state.events += $Events.Split(',') }

  if ($Mode -in @('Poll', 'Scheduled')) {
    if ($AppId -eq 'g-dpi') {
      try {
        Set-DpiPolicy $state.enabled
        $service = Get-Service -Name G-DPI
        $serviceState = if ($service.Status -eq 'Running') { 'service-running' } else { 'service-stopped' }
        if ($serviceState -ne $previous.serviceState) { $state.events += $serviceState }
        $state.serviceState = $serviceState
        $AppliedEnabled = ((Get-CimInstance Win32_Service -Filter "Name='G-DPI'").StartMode -ne 'Disabled' -or $service.Status -ne 'Stopped')
      } catch { $state.events += 'service-error'; $AppliedEnabled = -not $state.enabled }
    } elseif ($AppId -eq 'g-presets') {
      $AppliedEnabled = $state.enabled
    }
    $state.events = @($state.events | Select-Object -Unique -Last 12)
    try {
      $policy = Send-ManagementHeartbeat $AppId $homePath $Version $AppliedEnabled $state.events
      if ($policy) {
        $state.events = @()
        if ($policy.enabled -is [bool] -and $policy.enabled -ne $state.enabled) {
          $state.enabled = $policy.enabled
          $state.events += $(if ($state.enabled) { 'enabled' } else { 'disabled' })
          Write-ManagementJson $statePath $state
          if ($AppId -eq 'g-dpi') { Set-DpiPolicy $state.enabled }
        }
      }
    } catch { Write-Warning 'Management heartbeat failed.' }
    $status.enabled = $state.enabled
    # Return policy immediately. Release downloads run in a separate pass.
    if ($Mode -eq 'Poll') {
      # Only a staged release that is really newer than the running version is
      # ready. A flag left over from before a manual install would otherwise
      # send the app to an Apply with nothing to do, on every poll.
      $status.ready = ($previous.ready -eq $true) -and [bool](Get-StagedRelease)
      if (-not $status.ready) { $state.ready = $false }
      $status.check = $now -ge $state.nextCheck -and (Test-Path -LiteralPath $key)
      Write-ManagementJson $statePath $state
      $status | ConvertTo-Json -Compress
      exit 0
    }
  }

  if ($Mode -in @('Scheduled', 'Download') -and (Test-Path -LiteralPath $key) -and $now -ge $state.nextCheck) {
    $state.nextCheck = $now + 900
    $state.ready = $false
    Update-StagedRelease
  }
  if ($Mode -eq 'Download') {
    Write-ManagementJson $statePath $state
    exit 0
  }
  $release = Get-StagedRelease
  if ($release -and $now -ge $state.nextInstall) {
    $result = Install-StagedRelease $release
    if ($result) {
      if ($result -ne $previous.waiting) { $state.events += $result }
      $state.waiting = $result
    } else {
      $state.events += 'update-installing'
      Remove-Item -LiteralPath (Join-Path $homePath $release.installer.fileName),$envelope -Force
    }
  }
  $state.ready = $false
  Write-ManagementJson $statePath $state
} catch {
  if ($lock -and $state) {
    $state.ready = $false
    $state.nextCheck = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + 300
    $state.nextInstall = $state.nextCheck
    $state.events += 'update-failed'
    Write-ManagementJson $statePath $state
  }
  Write-Warning 'Garam management operation failed.'
} finally {
  if ($lock) { $lock.Dispose() }
  if ($Mode -eq 'Apply' -and $AppExe -and (Test-Path -LiteralPath $AppExe)) {
    if ($HiddenStart) { Start-Process -FilePath $AppExe -ArgumentList '--hidden' }
    else { Start-Process -FilePath $AppExe }
  }
}
