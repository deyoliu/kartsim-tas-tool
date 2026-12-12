# Pause or resume the training on this machine (the secondary) without ending it: every train.py process and its
# node.exe simulators are suspended (NtSuspendProcess) and their memory written out to the page file, so an exe test or
# a measurement gets the CPU and the RAM. Resume continues them exactly where they were. Used by tools/remote_exe_test.sh
# and by the TAS tool's GET/POST /api/training (the overnight optimizer asks what to do when a training runs, #9).
#   powershell -NoProfile -File tools\training-pause.ps1 -Pause | -Resume | -Status
# -Status prints one JSON line: { trainers, processes, paused }.
param([switch]$Pause, [switch]$Resume, [switch]$Status)
if (-not ($Pause -or $Resume -or $Status)) { throw 'give -Pause, -Resume or -Status' }
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Kart -Name Proc -MemberDefinition @'
[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
[DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
[DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);
'@
# Suspension counts: pausing twice needs two resumes. A marker keeps both idempotent.
$marker = "$PSScriptRoot/../runs/training-paused.flag" # Windows PowerShell 5.1: Join-Path takes one child
if ($Status) {
  $all = Get-CimInstance Win32_Process -Filter "Name='python.exe' or Name='node.exe'"
  $trainers = @($all | Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -like '*train.py*' })
  $ids = @($trainers | ForEach-Object { $_.ProcessId })
  $children = @($all | Where-Object { $ids -contains $_.ParentProcessId })
  [Console]::Out.WriteLine((@{ trainers = $trainers.Count; processes = $trainers.Count + $children.Count; paused = (Test-Path $marker) } | ConvertTo-Json -Compress))
  return
}
if ($Pause -and (Test-Path $marker)) { 'already paused'; return }
if ($Resume -and -not (Test-Path $marker)) { 'not paused'; return }
$all = Get-CimInstance Win32_Process
$trainers = @($all | Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -like '*train.py*' })
$ids = [System.Collections.Generic.HashSet[int]]::new()
$queue = [System.Collections.Generic.Queue[int]]::new()
foreach ($t in $trainers) { [void]$ids.Add([int]$t.ProcessId); $queue.Enqueue([int]$t.ProcessId) }
while ($queue.Count) { $p = $queue.Dequeue(); foreach ($c in $all | Where-Object { $_.ParentProcessId -eq $p }) { if ($ids.Add([int]$c.ProcessId)) { $queue.Enqueue([int]$c.ProcessId) } } }
foreach ($id in $ids) {
  try { $proc = [System.Diagnostics.Process]::GetProcessById($id) } catch { continue }
  if ($Pause) { [void][Kart.Proc]::NtSuspendProcess($proc.Handle); [void][Kart.Proc]::EmptyWorkingSet($proc.Handle) }
  elseif ($Resume) { [void][Kart.Proc]::NtResumeProcess($proc.Handle) }
}
if ($Pause) { New-Item -ItemType File -Force $marker | Out-Null } else { Remove-Item $marker }
$free = [int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1KB)
$verb = if ($Pause) { 'paused' } else { 'resumed' }
"$verb $($ids.Count) processes of $($trainers.Count) trainers; free memory $free MB"
