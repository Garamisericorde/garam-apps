param(
  [Parameter(Mandatory=$true)][ValidateSet('g-snap','g-note','g-vector','g-recorder','g-dpi','g-presets')][string]$AppId,
  [Parameter(Mandatory=$true)][uri]$Server,
  [string]$Label = ''
)
. (Join-Path $PSScriptRoot 'windows/management-core.ps1')
if (-not $Server.IsAbsoluteUri -or $Server.UserInfo -or $Server.AbsolutePath -ne '/' -or $Server.Query -or $Server.Fragment -or
    ($Server.Scheme -ne 'https' -and -not ($Server.Scheme -eq 'http' -and $Server.IsLoopback))) {
  throw 'Use the HTTPS origin of the panel.'
}
$homePath = Get-ManagementHome $AppId
if ($AppId -eq 'g-dpi' -and -not (Test-Path -LiteralPath (Join-Path $env:ProgramData 'G-DPI/installed.json'))) {
  throw 'Install G-DPI before enrolling it.'
}
$cursor = $homePath
while ($cursor) {
  if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The management path contains a reparse point.'
  }
  $cursor = Split-Path $cursor -Parent
}
$secret = Read-Host 'Enrollment code' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
  $code = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim()
  if ($code -cnotmatch '^[A-Za-z0-9_-]{43}$') { throw 'Invalid enrollment code.' }
  New-Item -Path $homePath -ItemType Directory -Force | Out-Null
  Write-ManagementJson (Join-Path $homePath 'enrollment.json') @{ server=$Server.AbsoluteUri; code=$code; label=$Label }
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  $secret.Dispose()
}
Write-Output 'Enrollment saved. The application registers on its next contact.'
