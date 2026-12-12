# Secondary only. Stops the running kt-repress chain WITHOUT letting the brute force restart (the watchdog goes first, it would resume it),
# stops its sweeper, feed and watcher, keeps the running step's outputs under a suffix, and optionally rebuilds the patched trainer copy.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\kt-chain-stop.ps1 -Suffix wall2 [-Refresh]
# Afterwards: SCRIPT=kt-repress-chain.ps1 bash tools/kt-start.sh [args] from the main machine, and tools\kt-watch.ps1 started through WMI (see HANDOFF.md).
param([string]$Suffix = 'old', [string]$Step = 'kt-l1', [switch]$Refresh,
      [string]$Ppo = 'D:\side-project\kartrider-tas-tool\training', [string]$Baseline = 'D:\side-project\kart-train-baseline')
$ErrorActionPreference = 'Continue'
$out = "$Ppo\runs\kt-desert"
$rl = "$Baseline\kart-train\webclone-repress\rl"
function Say($m) { "{0} {1}" -f (Get-Date -Format 'HH:mm:ss'), $m }

$procs = Get-CimInstance Win32_Process
foreach ($p in ($procs | Where-Object { $_.CommandLine -match 'kt-repress-chain\.ps1.*-Watch' })) { taskkill /PID $p.ProcessId /F | Out-Null; Say "watchdog $($p.ProcessId) stopped" }
foreach ($p in ($procs | Where-Object { $_.CommandLine -match 'kt-repress-chain\.ps1' -and $_.CommandLine -notmatch '-Watch' -and $_.Name -eq 'powershell.exe' })) { taskkill /PID $p.ProcessId /T /F | Out-Null; Say "chain $($p.ProcessId) tree stopped" }
Start-Sleep 3
foreach ($p in (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'kt-export-sweep|kt-feed' })) { taskkill /PID $p.ProcessId /T /F 2>$null | Out-Null }
foreach ($p in (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'kt-watch\.ps1' })) { taskkill /PID $p.ProcessId /F | Out-Null; Say "watcher $($p.ProcessId) stopped" }
Start-Sleep 3
$left = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'kt-repress-chain|kt-export-sweep|kt-feed|train\.py|env-server|kt-watch' }
Say ("still running: " + @($left).Count)
Say ("brute force pause file: " + ((Get-Content "$Ppo\runs\bruteforce-paused.txt" -ErrorAction SilentlyContinue) -join ','))

Rename-Item "$out\$Step.log" "$Step-$Suffix.log" -ErrorAction Continue
Rename-Item "$out\$Step.log.err" "$Step-$Suffix.log.err" -ErrorAction Continue
if (Test-Path "$rl\runs\$Step") { Rename-Item "$rl\runs\$Step" "$Step-$Suffix" }
Say "outputs kept as $Step-$Suffix"
if ($Refresh) {
  Set-Location $Ppo
  & "$Ppo\.venv\Scripts\python.exe" tools\kt-repress-setup.py --refresh 2>&1 | ForEach-Object { "$_" } | Select-Object -Last 3
  Say 'webclone-repress rebuilt'
}
