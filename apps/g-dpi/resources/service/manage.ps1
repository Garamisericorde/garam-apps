param(
  [ValidateSet('install', 'remove', 'status')][string]$Action = 'status',
  [ValidateSet('superonline', 'vodafone-zapret')][string]$Profile = 'superonline',
  [switch]$FromInstaller,
  [switch]$KeepDisabled
)
$ErrorActionPreference = 'Stop'
$serviceName = 'G-DPI'
. (Join-Path $PSScriptRoot 'control-core.ps1')
$operationLock = $null
try {
  if ($Action -eq 'install' -and -not $FromInstaller) {
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install.ps1') -Profile $Profile
    exit $LASTEXITCODE
  }
  if ($Action -eq 'status') {
    $service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if ($service) { Write-Output $service.Status } else { Write-Output 'Not installed' }
    exit 0
  }
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Administrator privileges required. Run G-DPI or the BAT file as administrator.'
  }
  $stateDirectory = Join-Path $env:ProgramData 'G-DPI'
  if ($Action -eq 'remove') {
    Assert-ControlDirectory $stateDirectory
    $operationLock = Enter-ControlLock $stateDirectory
  }
  # Only manage our own service. Other applications may share WinDivert.
  $service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  if ($Action -eq 'install') {
    if (Get-Service -Name 'GoodbyeDPI' -ErrorAction SilentlyContinue) {
      throw 'An existing GoodbyeDPI service was found. Remove it with its own uninstaller first.'
    }
    $engine = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../engine/goodbyedpi.exe'))
    if ($Profile -eq 'vodafone-zapret') {
      $engine = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../zapret/winws2.exe'))
    }
    $manifestPath = Join-Path (Split-Path $engine) 'manifest.json'
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    foreach ($entry in $manifest.files.PSObject.Properties) {
      $file = Join-Path (Split-Path $engine) $entry.Name
      if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $entry.Value) { throw "Engine integrity check failed: $($entry.Name)" }
    }
    $profiles = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'profiles.json') -Raw | ConvertFrom-Json
    $selected = $profiles.PSObject.Properties[$Profile].Value
    if (-not $selected.args) { throw 'Selected profile was not found.' }
    if ($Profile -eq 'vodafone-zapret' -and -not $KeepDisabled) {
      & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'dns.ps1') -Action enable
      if ($LASTEXITCODE -ne 0) { throw 'Encrypted DNS configuration failed; service was not started.' }
    }
    $arguments = $selected.args
    if ($Profile -eq 'superonline') {
      . (Join-Path $PSScriptRoot 'superonline-core.ps1')
      $arguments = Get-SuperonlineServiceArguments (Split-Path $engine) $selected.args
    }
    if ($Profile -eq 'vodafone-zapret') {
      . (Join-Path $PSScriptRoot 'zapret-core.ps1')
      $arguments = Get-ZapretServiceArguments (Split-Path $engine)
    }
    $binaryPath = '"' + $engine + '" ' + $arguments
    if ($service) {
      if ($service.Status -ne 'Stopped') { Stop-Service $serviceName; $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20)) }
      $cimService = Get-CimInstance Win32_Service -Filter "Name='G-DPI'"
      $result = Invoke-CimMethod -InputObject $cimService -MethodName Change -Arguments @{ PathName = $binaryPath; StartMode = 'Automatic' }
      if ($result.ReturnValue -ne 0) { throw "Service configuration failed: $($result.ReturnValue)" }
    } else {
      New-Service -Name $serviceName -BinaryPathName $binaryPath -StartupType Automatic -DisplayName 'G-DPI' -Description 'G-DPI network access service' | Out-Null
    }
    if ($KeepDisabled) {
      Set-Service $serviceName -StartupType Disabled
      Write-Output 'Installed. This installation is disabled by device policy.'
      exit 0
    }
    Start-Service $serviceName
    (Get-Service $serviceName).WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
    Start-Sleep -Seconds 2
    if ((Get-Service $serviceName).Status -ne 'Running') { throw 'The engine exited after startup. Check Windows Event Viewer.' }
    Write-Output "Running ($($selected.label)). This confirms service startup, not Discord access. Close and restart Discord to test."
  } else {
    # Stop our engine before DNS restoration; restoration must not restart it.
    if ($service -and $service.Status -ne 'Stopped') { Stop-Service $serviceName; $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20)) }
    if (Test-Path -LiteralPath (Join-Path $env:ProgramData 'G-DPI/dns-backup.json')) {
      & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'dns.ps1') -Action restore -KeepServiceStopped
      if ($LASTEXITCODE -ne 0) { throw 'Restore encrypted DNS settings before removing the service.' }
      $service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    }
    if ($service) {
      if ($service.Status -ne 'Stopped') { Stop-Service $serviceName; $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20)) }
      & sc.exe delete $serviceName | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Service deletion failed: $LASTEXITCODE" }
    }
    Unregister-ControlTasks
    if (Get-ScheduledTask -TaskName 'G-DPI Management' -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName 'G-DPI Management' -Confirm:$false
    }
    foreach ($name in @('installed.json', 'notice.json')) {
      $path = Join-Path $stateDirectory $name
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
    }
    Write-Output 'G-DPI removed. Shared WinDivert drivers and system DNS settings were left intact.'
  }
} catch { Write-Error $_ -ErrorAction Continue; exit 1 }
finally { if ($operationLock) { $operationLock.Dispose() } }
