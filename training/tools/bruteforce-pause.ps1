# Secondary only. Pause the TAS repo's brute-force chain (runs/seg-pass/chain-kt.mjs) at a pass boundary, and bring it back.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\bruteforce-pause.ps1 -Pause | -Resume | -Restart | -Status
# -Pause suspends only the chain's node.exe (the parent). The running segment-pass.exe keeps going and ends its pass normally
# (the chain reads its result only after it is resumed), so no pass is cut short and no new pass starts. -Resume lets the chain
# read that result and go on with the next seed, exactly where it stood. The pid is kept in runs/bruteforce-paused.txt.
# -Restart is the other way back: once the paused chain's last pass is over it ends the chain and starts tools/bruteforce-resume-kt.mjs
# with the seeds that have not run yet, so the next pass starts from the fastest keys there are (the passes' own results and the
# verified files runs/demo/kt-desert-*.frames.json of the TAS repo), not from the keys the old chain had when it was paused.
# If the chain process is gone (reboot), start it the same way by hand:
#   node <ppo>/tools/bruteforce-resume-kt.mjs <seed...>      (from the TAS repo root; see that file)
param([switch]$Pause, [switch]$Resume, [switch]$Restart, [switch]$Status, [switch]$Hold, [switch]$Release, [switch]$Force, [string]$Match = 'chain-kt.mjs', [string]$Tas = 'D:\side-project\kartrider-tas-tool')
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Kart -Name Proc -MemberDefinition @'
[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
[DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
[DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);
'@
$file = Join-Path (Join-Path $PSScriptRoot '..') 'runs\bruteforce-paused.txt'
# -Hold keeps the brute force parked across a change of training chain: while runs\bruteforce-hold.txt exists, -Resume and -Restart do nothing (so the chain that ends
# and its watchdog cannot bring it back between two stages); -Release (the next chain's end) removes it, -Force ignores it.
$holdFile = Join-Path (Join-Path $PSScriptRoot '..') 'runs\bruteforce-hold.txt'
if ($Hold) { Set-Content -Path $holdFile -Value ('held ' + (Get-Date -Format s)) -Encoding ASCII; 'hold set'; return }
if ($Release) { Remove-Item $holdFile -ErrorAction SilentlyContinue; 'hold released'; return }
if (($Resume -or $Restart) -and (Test-Path $holdFile) -and -not $Force) { 'held (' + ((Get-Content $holdFile) -join ' ') + '): the brute force stays parked'; return }
$chains = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*$Match*" -or $_.CommandLine -like '*bruteforce-resume-kt.mjs*' })
if ($Status) {
  $kids = @(Get-CimInstance Win32_Process -Filter "Name='segment-pass.exe'")
  "chain pids: $(($chains | % { $_.ProcessId }) -join ',') ; segment-pass running: $($kids.Count) ; paused file: $(if (Test-Path $file) { (Get-Content $file) -join ',' } else { 'none' })"
  return
}
if ($Pause) {
  if (Test-Path $file) { 'already paused (' + ((Get-Content $file) -join ',') + ')'; return }
  if (-not $chains) { throw "no node.exe running $Match" }
  Set-Content -Path $file -Value ($chains | % { $_.ProcessId }) -Encoding ASCII
  foreach ($c in $chains) { $p = Get-Process -Id $c.ProcessId; [void][Kart.Proc]::NtSuspendProcess($p.Handle); [void][Kart.Proc]::EmptyWorkingSet($p.Handle); "suspended chain pid $($c.ProcessId)" }
}
if ($Resume) {
  if (-not (Test-Path $file)) { 'not paused'; return }
  foreach ($line in Get-Content $file) {
    $p = Get-Process -Id ([int]$line) -ErrorAction SilentlyContinue
    if (-not $p) { "chain pid $line is gone: restart it with tools/bruteforce-resume-kt.mjs"; continue }
    for ($i = 0; $i -lt 5; $i++) {  # the suspend counter is per process: resume until no thread is suspended
      [void][Kart.Proc]::NtResumeProcess($p.Handle); $p.Refresh()
      if (-not ($p.Threads | ? { $_.ThreadState -eq 'Wait' -and $_.WaitReason -eq 'Suspended' })) { break }
    }
    "resumed chain pid $line"
  }
  Remove-Item $file
}
if ($Restart) {
  if (-not (Test-Path $file)) { 'not paused'; return }
  while (Get-Process -Name segment-pass -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 20 }  # the pass the paused chain started ends first
  $old = @(Get-Content $file | % { [int]$_ })
  $seeds = @()
  foreach ($id in $old) {
    $c = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
    if ($c) { $seeds += [regex]::Matches(($c.CommandLine -split 'chain-kt\.mjs')[1], '\d+') | % { $_.Value } }
  }
  $seeds = @($seeds | ? { -not (Test-Path (Join-Path $Tas "runs\seg-pass\kt-$_.json")) } | Select-Object -Unique)
  if (-not $seeds) {  # the old chain had run them all: eight new ones after the highest seed so far
    $top = (Get-ChildItem (Join-Path $Tas 'runs\seg-pass') -Filter 'kt-*.json' | % { if ($_.Name -match '^kt-(\d+)\.json$') { [int]$Matches[1] } } | Measure-Object -Maximum).Maximum
    $seeds = @(($top + 1)..($top + 8) | % { "$_" })
  }
  $out = Join-Path $Tas 'runs\seg-pass\chain-kt.out'
  $new = Start-Process -FilePath (Join-Path $Tas 'bin\node.exe') -ArgumentList (@((Join-Path $PSScriptRoot 'bruteforce-resume-kt.mjs')) + $seeds) -WorkingDirectory $Tas `
    -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError "$out.err" -PassThru
  foreach ($id in $old) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
  Remove-Item $file
  "restarted: chain pid $($new.Id) with seeds $($seeds -join ' ') (old chain $($old -join ',') ended)"
}
