# Secondary only. The upstream-trainer baseline chain: freeze the PPO run -> step 1 -> step 2 -> resume the PPO run.
# Run detached (tools/kt-start.sh). Windows PowerShell 5.1.
#   kt-chain.ps1                      full chain: 1 h from scratch with --gauge-reward 100, then 2 h from step 1's best.pt with 0
#   kt-chain.ps1 -Smoke -Out kt-smoke one 0.05 h step named kt-smoke, no step 2 (still freezes and resumes the PPO run)
#   -TrainOpts '--eval-every 4'           extra train.py options for every step (space separated)
#   kt-chain.ps1 -Continue <best.pt> -After 'pid,pid'   one more step -Step (default kt-s3; $Hours2 h, gauge reward 0) from that checkpoint,
#                                     started once the listed processes (an earlier chain and its watchdog) have exited
#   -PatienceMinutes 60               end a step early (its STOP file, train.py's clean stop) when the export sweep's fastest
#                                     TAS-exact time (runs/kt-export/sweep/sweep.csv) has not improved for that long
#   kt-chain.ps1 -Watch -ChainPid N   watchdog: resumes the frozen processes when chain N has died or the deadline passed
# Freezing = NtSuspendProcess + EmptyWorkingSet on the PPO run's python.exe tree (found by `train.py` and `--name <run>` in
# the command line; the upstream trainer is not touched because the PIDs are listed before it starts). The PID list is
# written to runs/<Out>/frozen-pids.txt BEFORE anything is suspended, so the watchdog can always undo it.
param([string]$Baseline = 'D:\side-project\kart-train-baseline', [string]$Ppo = 'D:\side-project\kartrider-tas-tool\training',
      [string]$Track = 'desert_R01', [int]$Kart = 1587, [int]$Procs = 12, [int]$Envs = 16,
      [double]$Hours1 = 1, [double]$Hours2 = 2, [string]$Freeze = 'desert-r24c', [string]$Out = 'kt-desert',
      [string]$TrainOpts = '', [string]$Continue = '', [string]$Step = 'kt-s3', [double]$PatienceMinutes = 0, [string]$After = '', [switch]$Smoke, [switch]$NoFreeze, [switch]$Watch, [int]$ChainPid = 0, [double]$DeadlineHours = 3.6)
$ErrorActionPreference = 'Continue'
Add-Type -Namespace Kart -Name Proc -MemberDefinition @'
[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
[DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
[DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);
'@
$outDir = Join-Path $Ppo "runs\$Out"
New-Item -ItemType Directory -Force $outDir | Out-Null
$pidFile = Join-Path $outDir 'frozen-pids.txt'
$logFile = Join-Path $outDir $(if ($Watch) { 'watchdog.log' } else { 'chain.log' })
function Log($m) { Add-Content -Path $logFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 }
function Free-Mb { [int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1KB) }

function Resume-Frozen {
  if (-not (Test-Path $pidFile)) { Log 'resume: no pid file, nothing frozen'; return }
  foreach ($line in Get-Content $pidFile) {
    $id = [int]$line
    $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
    if (-not $proc) { Log "resume: pid $id is gone"; continue }
    # resume until no thread is suspended (the counter is per process; a double suspend needs two resumes)
    for ($i = 0; $i -lt 5; $i++) {
      [void][Kart.Proc]::NtResumeProcess($proc.Handle)
      $proc.Refresh()
      if (-not ($proc.Threads | ? { $_.ThreadState -eq 'Wait' -and $_.WaitReason -eq 'Suspended' })) { break }
    }
  }
  Move-Item -Force $pidFile "$pidFile.resumed"
  Log "resume: done; free memory $(Free-Mb) MB"
}

if ($Watch) {
  $deadline = (Get-Date).AddHours($DeadlineHours)
  Log "watchdog on chain pid $ChainPid until $deadline"
  while ($true) {
    Start-Sleep 30
    $alive = Get-Process -Id $ChainPid -ErrorAction SilentlyContinue
    if (-not $alive) { Log 'chain is gone'; break }
    if ((Get-Date) -gt $deadline) { Log 'deadline passed'; break }
  }
  Resume-Frozen
  return
}

# -After: an earlier chain resumes the frozen run in its finally block and its watchdog does too, both reading the pid file;
# freezing before both exit would let that watchdog resume the run this chain just froze.
foreach ($id in ($After -split ',' | ? { $_ })) { Log "waiting for pid $id"; while (Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue) { Start-Sleep 30 } }

$py = Join-Path $Ppo '.venv\Scripts\python.exe'
$rl = Join-Path $Baseline 'kart-train\webclone\rl'
$env:PATH = (Join-Path $Baseline '.tools\node') + ';' + $env:PATH
$env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'
Log "chain start: smoke=$Smoke procs=$Procs envs=$Envs hours1=$Hours1 hours2=$Hours2 free=$(Free-Mb) MB"

function Freeze-Ppo {
  if ($NoFreeze) { return }
  $all = Get-CimInstance Win32_Process
  $roots = @($all | ? { $_.Name -eq 'python.exe' -and $_.CommandLine -like '*train.py*' -and $_.CommandLine -like "*--name $Freeze *" })
  $ids = [System.Collections.Generic.HashSet[int]]::new(); $queue = [System.Collections.Generic.Queue[int]]::new()
  foreach ($r in $roots) { [void]$ids.Add([int]$r.ProcessId); $queue.Enqueue([int]$r.ProcessId) }
  while ($queue.Count) { $p = $queue.Dequeue(); foreach ($c in $all | ? { $_.ParentProcessId -eq $p }) { if ($ids.Add([int]$c.ProcessId)) { $queue.Enqueue([int]$c.ProcessId) } } }
  if ($ids.Count -eq 0) { Log "freeze: no process of '$Freeze' found (not running?)"; return }
  Set-Content -Path $pidFile -Value ($ids | Sort-Object) -Encoding ASCII
  foreach ($id in $ids) {
    $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($proc) { [void][Kart.Proc]::NtSuspendProcess($proc.Handle); [void][Kart.Proc]::EmptyWorkingSet($proc.Handle) }
  }
  Log "freeze: $($ids.Count) processes of $Freeze suspended, free memory $(Free-Mb) MB"
}

function Sweep-Best {  # fastest TAS-exact export so far, in ticks (the sweep keeps one across all steps)
  $csv = Join-Path $Ppo 'runs\kt-export\sweep\sweep.csv'
  if (-not (Test-Path $csv)) { return [int]::MaxValue }
  $t = @(Import-Csv $csv | ? { $_.ticks } | % { [int]$_.ticks })
  if ($t.Count) { ($t | Measure-Object -Minimum).Minimum } else { [int]::MaxValue }
}

function Run-Step($name, $hours, $extra) {
  $runDir = Join-Path $rl "runs\$name"
  if (Test-Path $runDir) { $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'; Move-Item $runDir "$runDir.old-$stamp" }
  $tag = $name -replace '^kt-', ''
  Set-Content -Path (Join-Path $outDir "$tag.start") -Value ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) -Encoding ASCII
  $log = Join-Path $outDir "$name.log"
  $trainArgs = @('-u', 'train.py', '--map', $Track, '--name', $name, '--hours', "$hours", '--rules', '5', '--workers', "$Procs", '--envs', "$Envs",
            '--kart', "$Kart", '--finish-aware') + $extra + @($TrainOpts -split ' ' | ? { $_ })
  Log "step $name start: $($trainArgs -join ' ')"
  $p = Start-Process -FilePath $py -ArgumentList $trainArgs -WorkingDirectory $rl -NoNewWindow -PassThru -RedirectStandardOutput $log -RedirectStandardError "$log.err"
  $null = $p.Handle  # keeps the exit code readable
  $best, $improved = (Sweep-Best), (Get-Date)
  while (-not $p.WaitForExit(60000)) {
    if ($PatienceMinutes -le 0) { continue }
    $now = Sweep-Best
    if ($now -lt $best) { $best, $improved = $now, (Get-Date); Log "step ${name}: sweep fastest now $($now * 0.016) s" }
    elseif (((Get-Date) - $improved).TotalMinutes -gt $PatienceMinutes -and -not (Test-Path (Join-Path $runDir 'STOP'))) {
      Set-Content (Join-Path $runDir 'STOP') 'x'; Log "step ${name}: no faster export for $PatienceMinutes min, wrote STOP"
    }
  }
  Log "step $name exit code $($p.ExitCode); free memory $(Free-Mb) MB"
  return $p.ExitCode
}

$feed = $null
try {
  Freeze-Ppo
  Remove-Item (Join-Path $outDir 'STOP-FEED') -ErrorAction SilentlyContinue
  $feed = Start-Process -FilePath $py -ArgumentList @('-u', (Join-Path $Ppo 'tools\kt-feed.py'), '--out', $Out, '--loop', '30') -WorkingDirectory $Ppo -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $outDir 'feed.log') -RedirectStandardError (Join-Path $outDir 'feed.err')
  if ($Continue) {
    if (-not (Test-Path $Continue)) { $Continue = Join-Path (Split-Path $Continue) 'last.pt'; Log "no best.pt: continuing from $Continue" }
    $code = Run-Step $Step $Hours2 @('--gauge-reward', '0', '--init', $Continue)
  } elseif ($Smoke) {
    $code = Run-Step 'kt-smoke' 0.05 @('--gauge-reward', '100')
  } else {
    $code = Run-Step 'kt-s1' $Hours1 @('--gauge-reward', '100')
    $init = Join-Path $rl 'runs\kt-s1\best.pt'
    if (-not (Test-Path $init)) { $init = Join-Path $rl 'runs\kt-s1\last.pt'; Log 'step 1 has no best.pt (never finished): step 2 starts from last.pt' }
    if (Test-Path $init) {
      $code = Run-Step 'kt-s2' $Hours2 @('--gauge-reward', '0', '--init', $init)
    } else { Log 'step 1 left no checkpoint: step 2 skipped' }
  }
} catch {
  Log "chain error: $_"
} finally {
  Resume-Frozen
  if ($feed) { Set-Content (Join-Path $outDir 'STOP-FEED') 'x'; Start-Sleep 35; if (-not $feed.HasExited) { Stop-Process -Id $feed.Id -Force } }
  & $py (Join-Path $Ppo 'tools\kt-feed.py') --out $Out
  Log 'chain end'
}
