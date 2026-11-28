$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($PSVersionTable.PSEdition -eq 'Desktop') {
  $env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'WindowsPowerShell/Modules')
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$script:PowerShellPath = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$script:ReleaseRoot = 'https://github.com/Garamisericorde/garam-apps/releases/download'
$script:AppNames = @{ 'g-snap'='G-Snap'; 'g-note'='G-Note'; 'g-recorder'='G-Recorder'; 'g-vector'='G-Vector'; 'g-dpi'='G-DPI'; 'g-presets'='G-Presets' }

function Get-ManagementHome([string]$AppId) {
  if ($AppId -eq 'g-snap') { return (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Garam Management/g-snap') }
  if ($AppId -eq 'g-dpi') { return (Join-Path $env:ProgramData 'G-DPI/management') }
  return (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "Garam/Management/$AppId")
}

function Read-ManagementJson([string]$File) {
  if (Test-Path -LiteralPath $File -PathType Leaf) {
    return (Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json)
  }
}

function Write-ManagementJson([string]$File, $Value) {
  $temporary = "$File.$([guid]::NewGuid()).tmp"
  try {
    [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 10 -Compress))
    if ([IO.File]::Exists($File)) { [IO.File]::Replace($temporary, $File, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $File) }
  } finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
  }
}

function Test-UpdateVersion([string]$Value) {
  return $Value -match '^(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})$'
}

function Get-VerifiedRelease([string]$AppId, [string]$Envelope, [string]$KeyFile) {
  if ($Envelope.Length -gt 262144) { throw 'Signed catalog too large.' }
  $signed = $Envelope | ConvertFrom-Json
  $payload = [Convert]::FromBase64String($signed.payload)
  $signature = [Convert]::FromBase64String($signed.signature)
  $rsa = [Security.Cryptography.RSACryptoServiceProvider]::new()
  try {
    $rsa.PersistKeyInCsp = $false
    $rsa.FromXmlString([IO.File]::ReadAllText($KeyFile))
    if (-not $rsa.VerifyData($payload, 'SHA256', $signature)) { throw 'Invalid update signature.' }
  } finally { $rsa.Dispose() }
  $catalog = [Text.Encoding]::UTF8.GetString($payload) | ConvertFrom-Json
  if ($catalog.schemaVersion -ne 1) { throw 'Unsupported signed catalog format.' }
  $matches = @($catalog.apps | Where-Object id -CEQ $AppId)
  if ($matches.Count -eq 0) { return }
  if ($matches.Count -ne 1) { throw 'Ambiguous signed catalog entry.' }
  $release = $matches[0]
  if (-not (Test-UpdateVersion $release.version)) { throw 'Invalid release version.' }
  $label = $script:AppNames[$AppId]
  $fileName = "$label-$($release.version)-setup.exe"
  if ($AppId -in @('g-dpi', 'g-presets')) { $fileName = "$label-$($release.version).zip" }
  $url = "$script:ReleaseRoot/$AppId-v$($release.version)/$fileName"
  if ($release.installer.fileName -cne $fileName -or $release.installer.url -cne $url -or
      $release.installer.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or $release.sizeBytes -lt 1 -or $release.sizeBytes -gt 1GB) {
    throw 'Invalid signed artifact metadata.'
  }
  return $release
}

function Test-StagedArtifact($Release, [string]$File) {
  $item = Get-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue
  return ($item -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
    $item.Length -eq $Release.sizeBytes -and (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Release.installer.sha256)
}

function Save-ReleaseDownload([string]$Url, [string]$Destination, [long]$Limit, [int]$Seconds) {
  Add-Type -AssemblyName System.Net.Http
  $client = [Net.Http.HttpClient]::new()
  $cancel = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds($Seconds))
  try {
    $response = $client.GetAsync($Url, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cancel.Token).GetAwaiter().GetResult()
    try {
      $null = $response.EnsureSuccessStatusCode()
      if ($response.RequestMessage.RequestUri.Scheme -ne 'https' -or $response.Content.Headers.ContentLength -gt $Limit) {
        throw 'Invalid release response.'
      }
      $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
      $target = [IO.File]::Open($Destination, 'CreateNew', 'Write', 'None')
      try {
        $buffer = New-Object byte[] 65536
        $total = 0L
        while (($count = $source.ReadAsync($buffer, 0, $buffer.Length, $cancel.Token).GetAwaiter().GetResult()) -gt 0) {
          $total += $count
          if ($total -gt $Limit) { throw 'Release download exceeds its size limit.' }
          $target.Write($buffer, 0, $count)
        }
      } finally { $target.Dispose(); $source.Dispose() }
    } finally { $response.Dispose() }
  } finally { $client.Dispose(); $cancel.Dispose() }
}

function Register-ManagementTask([string]$TaskName, [string]$AppId, [string]$ScriptPath, [switch]$System) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($System) {
    if ($existing) { return }
    $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $ScriptPath + '" -AppId ' + $AppId + ' -Mode Scheduled'
    $action = New-ScheduledTaskAction -Execute $script:PowerShellPath -Argument $arguments
  } else {
    # In an interactive session the console can appear before PowerShell parses -WindowStyle.
    $directory = Split-Path -Parent $ScriptPath
    $launcher = Join-Path $directory 'run-scheduled-agent.js'
    $wscript = Join-Path $env:SystemRoot 'System32/wscript.exe'
    $arguments = '//B //E:JScript "' + $launcher + '" "' + (Split-Path -Leaf $ScriptPath) + '" ' + $AppId
    $action = New-ScheduledTaskAction -Execute $wscript -Argument $arguments -WorkingDirectory $directory
    if ($existing) {
      $current = $existing.Actions[0]
      if ($existing.Actions.Count -ne 1 -or $current.Execute -ne $action.Execute -or
          $current.Arguments -cne $action.Arguments -or $current.WorkingDirectory -ne $action.WorkingDirectory) {
        Set-ScheduledTask -TaskName $existing.TaskName -TaskPath $existing.TaskPath -Action $action | Out-Null
      }
      return
    }
  }
  $repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  if ($System) {
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $first = New-ScheduledTaskTrigger -AtStartup
  } else {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $first = New-ScheduledTaskTrigger -AtLogOn -User $user
  }
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($first, $repeat) -Settings $settings -Principal $principal | Out-Null
}

function Invoke-ManagementApi([uri]$Server, [string]$Route, [string]$Token, $Body) {
  if (-not $Server.IsAbsoluteUri -or $Server.UserInfo -or $Server.AbsolutePath -ne '/' -or $Server.Query -or $Server.Fragment -or
      ($Server.Scheme -ne 'https' -and -not ($Server.Scheme -eq 'http' -and $Server.IsLoopback))) {
    throw 'An HTTPS panel origin is required.'
  }
  $request = @{
    UseBasicParsing=$true; Method='Post'; Uri=[uri]::new($Server, $Route); MaximumRedirection=0; TimeoutSec=8
    Headers=@{ Authorization = "Bearer $Token" }; ContentType='application/json'; Body=($Body | ConvertTo-Json -Depth 5 -Compress)
  }
  return Invoke-RestMethod @request
}

function New-ManagementToken {
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $bytes = New-Object byte[] 32
    $random.GetBytes($bytes)
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
  } finally { $random.Dispose() }
}

function Send-ManagementHeartbeat([string]$AppId, [string]$HomePath, [string]$Version, [bool]$Enabled, [string[]]$Events) {
  $configPath = Join-Path $HomePath 'enrollment.json'
  $connectionPath = Join-Path $HomePath 'connection.json'
  $config = Read-ManagementJson $configPath
  $connection = Read-ManagementJson $connectionPath
  if ($config) {
    if ($config.code -cnotmatch '^[A-Za-z0-9_-]{43}$') { throw 'Invalid enrollment code.' }
    if (-not $connection -or $connection.server -cne $config.server -or $connection.label -cne [string]$config.label) {
      $connection = @{ server=$config.server; label=[string]$config.label; token=(New-ManagementToken); enrolled=$false }
      Write-ManagementJson $connectionPath $connection
    }
    if (-not $connection.enrolled) {
      $result = Invoke-ManagementApi $connection.server '/api/enroll' $config.code @{
        app=$AppId; label=$connection.label; token=$connection.token
      }
      if ($result.enrolled -ne $true) { throw 'Panel refused enrollment.' }
      $connection.enrolled = $true
      Write-ManagementJson $connectionPath $connection
    }
    Remove-Item -LiteralPath $configPath -Force
  }
  if (-not $connection.enrolled -or $connection.token -cnotmatch '^[A-Za-z0-9_-]{43}$') { return }
  $windows = Get-ItemProperty -LiteralPath 'HKLM:/SOFTWARE/Microsoft/Windows NT/CurrentVersion'
  $os = if ([int]$windows.CurrentBuildNumber -ge 22000) { 'Windows 11' } else { 'Windows 10' }
  $mac = @([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object {
    $address = $_.GetPhysicalAddress().ToString()
    if ($address -match '^[0-9A-F]{12}$' -and $address -ne '000000000000') { $address -replace '(..)(?!$)', '$1:' }
  } | Sort-Object -Unique | Select-Object -First 12)
  return Invoke-ManagementApi $connection.server '/api/heartbeat' $connection.token @{
    version=$Version; enabled=$Enabled; device=[Environment]::MachineName
    os="$os ($($windows.CurrentBuildNumber))"; arch=$env:PROCESSOR_ARCHITECTURE.ToLowerInvariant()
    mac=$mac; events=$Events
  }
}
