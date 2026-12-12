# Secondary only. Puts stage LS between the running L1 and L2 WITHOUT touching L1: the old chain (L1 -> L2, already parsed in memory) is told to end after L1
# (STOP-CHAIN), the brute force is put on hold (so that the old chain's tail and its watchdog cannot bring it back), and a new chain
# (kt-repress-chain.ps1 -From ls -AdoptL1) waits for the L1 trainer to end and goes on with LS, L2, L3. Its watchdog and a watcher that follows the newest stage log are started too.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\kt-handover.ps1 [-Copy webclone-repress] [-DryRun]
# Afterwards runs\kt-desert\chain.log shows "adopting L1" and, when L1 has ended, "step kt-ls start".
param([string]$Ppo = 'D:\side-project\kartrider-tas-tool\training', [string]$Out = 'kt-desert', [string]$ChainArgs = '', [switch]$DryRun)
$ErrorActionPreference = 'Continue'
$outDir = Join-Path $Ppo "runs\$Out"
$script = Join-Path $Ppo 'tools\kt-repress-chain.ps1'
function Say($m) { "{0} {1}" -f (Get-Date -Format 'HH:mm:ss'), $m }
$procs = Get-CimInstance Win32_Process
$oldChain = @($procs | ? { $_.CommandLine -match 'kt-repress-chain\.ps1' -and $_.CommandLine -notmatch '-Watch' -and $_.Name -eq 'powershell.exe' })
$trainer = @($procs | ? { $_.Name -eq 'python.exe' -and $_.CommandLine -match 'train\.py' -and $_.CommandLine -match '--name kt-l1(\s|$)' -and $_.CommandLine -notmatch 'multiprocessing' })
Say "old chain pids $(($oldChain | % { $_.ProcessId }) -join ','), L1 trainer pids $(($trainer | % { $_.ProcessId }) -join ',')"
if (-not $trainer.Count -or -not $oldChain.Count) { Say 'no running L1 trainer or old chain: nothing to hand over (start the new chain by hand: -From ls)'; return }
if ($DryRun) { Say 'dry run: stopping here'; return }

& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Ppo 'tools\bruteforce-pause.ps1') -Hold | % { Say "brute force: $_" }
Set-Content (Join-Path $outDir 'STOP-CHAIN') 'LS handover' -Encoding ASCII
Say 'STOP-CHAIN written: the old chain ends after L1'
foreach ($p in ($procs | ? { $_.CommandLine -match 'kt-watch\.ps1' })) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Say "old watcher $($p.ProcessId) stopped" }
Remove-Item (Join-Path $outDir 'STOP-WATCH') -ErrorAction SilentlyContinue

$base = "powershell -NoProfile -ExecutionPolicy Bypass -File $script"
$c = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "$base -From ls -AdoptL1 $ChainArgs"; CurrentDirectory = $Ppo }
Say "new chain pid $($c.ProcessId) rc $($c.ReturnValue)"
$w = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "$base -Watch -ChainPid $($c.ProcessId) -From ls -AdoptL1 $ChainArgs"; CurrentDirectory = $Ppo }
Say "new watchdog pid $($w.ProcessId) rc $($w.ReturnValue)"
$k = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell -NoProfile -ExecutionPolicy Bypass -File $(Join-Path $Ppo 'tools\kt-watch.ps1')"; CurrentDirectory = $Ppo }
Say "new watcher pid $($k.ProcessId) rc $($k.ReturnValue)"
