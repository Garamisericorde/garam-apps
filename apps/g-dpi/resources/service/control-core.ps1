$script:ControlTaskName = 'G-DPI Update'
$script:NoticeTaskName = 'G-DPI Notices'

function Move-ControlFile([string]$Source, [string]$Destination) {
  if (Test-Path -LiteralPath $Destination) {
    $backup = $Destination + '.previous-' + [guid]::NewGuid()
    try { [IO.File]::Replace($Source, $Destination, $backup) }
    finally { if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force } }
  } else { [IO.File]::Move($Source, $Destination) }
}

function Write-ControlJson($Value, [string]$Path) {
  $temporary = $Path + '.' + [guid]::NewGuid() + '.tmp'
  [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding($false)))
  Move-ControlFile $temporary $Path
}

function Read-ControlJson([string]$Path) {
  if (Test-Path -LiteralPath $Path) { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) }
  return $null
}

function Assert-ControlDirectory([string]$Path) {
  $fullPath = [IO.Path]::GetFullPath($Path)
  $cursor = $fullPath
  while ($cursor) {
    if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'G-DPI control directories must not contain junctions or symbolic links.'
    }
    $cursor = Split-Path $cursor -Parent
  }
  New-Item -ItemType Directory -Path $fullPath -Force | Out-Null
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
  $acl.SetAccessRuleProtection($true, $false)
  $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
    $rule = New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', $inheritance, 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')), 'ReadAndExecute', $inheritance, 'None', 'Allow')))
  Set-Acl -LiteralPath $fullPath -AclObject $acl
  # Remove explicit write grants on files left by earlier service packages.
  $pending = New-Object 'Collections.Generic.Queue[string]'
  $pending.Enqueue($fullPath)
  while ($pending.Count) {
    foreach ($item in Get-ChildItem -LiteralPath $pending.Dequeue() -Force) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'A control file is a reparse point.' }
      $childAcl = Get-Acl -LiteralPath $item.FullName
      $childAcl.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
      $childAcl.SetAccessRuleProtection($false, $false)
      foreach ($rule in @($childAcl.Access | Where-Object { -not $_.IsInherited })) { $childAcl.RemoveAccessRuleSpecific($rule) }
      Set-Acl -LiteralPath $item.FullName -AclObject $childAcl
      if ($item.PSIsContainer) { $pending.Enqueue($item.FullName) }
    }
  }
}

function Enter-ControlLock([string]$StateDirectory) {
  # Serialize manual installation and removal operations.
  try { return [IO.File]::Open((Join-Path $StateDirectory 'operation.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
  catch { throw 'Another G-DPI operation is running. Try again after it finishes.' }
}

function Unregister-ControlTasks {
  foreach ($name in @($script:ControlTaskName, $script:NoticeTaskName)) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
  }
}
