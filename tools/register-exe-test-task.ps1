# Registers the scheduled task KartExeTest on the secondary machine: runs runs\exe-test\run.vbs (hidden) in the logged-on
# desktop session, where WebView2 can open a window. Used by tools/remote_exe_test.sh; re-runnable.
# The user is written as a SID in XML: from an SSH session, Register-ScheduledTask -UserId <name> records an
# integrity-level SID ("Medium Mandatory Level") and the task never starts.
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$vbs = (Resolve-Path "$PSScriptRoot/..").Path + '\runs\exe-test\run.vbs'
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals><Principal id="Author"><UserId>$sid</UserId><LogonType>InteractiveToken</LogonType></Principal></Principals>
  <Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT4H</ExecutionTimeLimit><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy></Settings>
  <Triggers />
  <Actions Context="Author"><Exec><Command>wscript.exe</Command><Arguments>"$vbs"</Arguments></Exec></Actions>
</Task>
"@
Register-ScheduledTask -TaskName KartExeTest -Xml $xml -Force | Out-Null
