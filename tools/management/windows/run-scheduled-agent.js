var shell = WScript.CreateObject('WScript.Shell');
var command = '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"' +
  ' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".\\' + WScript.Arguments.Item(0) + '"' +
  ' -AppId ' + WScript.Arguments.Item(1) + ' -Mode Scheduled';

// Start hidden and wait so Task Scheduler can track the agent and its exit code.
WScript.Quit(shell.Run(command, 0, true));
