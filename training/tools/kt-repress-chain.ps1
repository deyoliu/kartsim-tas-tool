# Secondary only. The re-press trainer (webclone-repress, tools/kt-repress-setup.py) in three stages, one chain:
#   L1  32 ms decisions, -Hours1 h, from the 116.480 checkpoint (-Init; the fastest policy so far, which already drags and links a lot), shaping:
#       link = -MiniBoostReward metres per second of boost a restart adds (a mini-boost put back up while it still runs; a first start pays nothing, a start over a
#       running nitro costs 4 m), exceed = -Exceed1 metres per km/h gained above 8 in the 0.4 s after an exceed (upstream --low-speed-exceed-reward), walls below
#       (docs/kt-repress.md: Link reward, Exceed, Walls)
#   LS  (2026-12-07, owner) -HoursLs h from L1's last.pt, L1's shaping unchanged plus: --official -OfficialLs (half the episodes from the real start), the START-ONLY reward
#       (KT_START_SHAPE: from GO until the route reaches section -StartEnd, after the first corner: -StartGauge m per full gauge gained and -StartNitro m once for firing a nitro;
#       nothing after it) and corner practice (KT_CORNER: -CornerShare of the practice episodes start 1-5 sections before the wall corners A and B, 55-115 m before the first turn, already moving, and a head-on
#       wall hit that costs more than -CornerFail km/h ends such an episode like a fall). docs/kt-repress.md, "Stage LS".
#   L2  32 ms, no link or exceed shaping, from LS's last.pt, until the stage's own fastest TAS-exact export has not improved for -StallMinutes (max -Hours2 h)
#   L3  16 ms (--repeat 1; gamma, lambda, rollout, episode length rescale from repeat_defaults), no shaping, from L2's best.pt, same stall rule (max -Hours3 h)
# Beside the training: tools/kt-export-sweep.py --repress (exports every new checkpoint TAS-exact + link scan, publishes a faster race to
# the panel) and tools/kt-feed.py (panel.json, status.json). Runs detached (SCRIPT=kt-repress-chain.ps1 bash tools/kt-start.sh [args]).
#   walls: L1 -WallSpeed1 m per km/h lost in a decision that touches a wall (1; the measured cost of a hit is 0.22 m per km/h, see tools/wall-scan.mjs; 2 made the
#          first 22 minutes slower, 119-123 s, with no fewer hits), plus -LocalWall m per touching decision inside route sections -LocalFrom..-LocalTo (the U/Z
#          corners of desert, 88-125; L1 only, it is shaping); L2, L3 and -Smoke: -WallSpeedLate (1), no local penalty. The flat --wall-penalty (0.4 m per
#          touching decision) is the trainer's default everywhere.
#   -Smoke         one 0.08 h step kt-lsmoke (eval every 5 rounds) into -Out kt-repress-smoke, no sweeper, no feed
#   -From ls|l2|l3 start at a later stage (after a crash; its -Init is the earlier stage's checkpoint as above)
#   -AdoptL1       the L1 trainer is already running (started by an earlier chain that was stopped without killing it, tools/kt-handover.ps1): wait for it to end, then go on with LS
#   STOP-CHAIN     a file in runs/<Out>/ ends the chain after the running step; a step's own STOP file (runs/kt-lN/STOP) ends that step
#   -Watch -ChainPid N   watchdog: resumes the paused brute force if chain N has died
# The brute force (TAS repo runs/seg-pass/chain-kt.mjs) is paused by tools/bruteforce-pause.ps1 before this starts; the chain resumes it
# when it ends (finally block and watchdog), -KeepBruteForcePaused leaves it.
param([string]$Baseline = 'D:\side-project\kart-train-baseline', [string]$Ppo = 'D:\side-project\kartrider-tas-tool\training',
      [string]$Track = 'desert_R01', [int]$Kart = 1587, [int]$Procs = 12, [int]$Envs = 16,
      [string]$Init = 'D:\side-project\kartrider-tas-tool\training\runs\kt-repress\sweep\pt\1207-1326-best-b8c0923f207a.pt',
      [double]$Hours1 = 2, [double]$Hours2 = 4, [double]$Hours3 = 6, [double]$StallMinutes = 60, [double]$MiniBoostReward = 10, [double]$Exceed1 = 0.5,
      [double]$WallSpeed1 = 1, [double]$WallSpeedLate = 1, [double]$LocalWall = 50, [int]$LocalFrom = 88, [int]$LocalTo = 125,
      [double]$HoursLs = 1.5, [double]$OfficialLs = 0.5, [int]$StartEnd = 12, [double]$StartGauge = 100, [double]$StartNitro = 50,
      [double]$CornerShare = 0.5, [double]$CornerFail = 60, [string]$CornerRanges = '[[86,88,102],[94,94,102],[116,117,127]]', [string]$CornerSpeed = '[140,240]',
      [string]$Copy = 'webclone-repress', [string]$Out = 'kt-desert', [string]$TrainOpts = '', [string]$From = 'l1', [switch]$Smoke, [switch]$AdoptL1, [switch]$KeepBruteForcePaused,
      [switch]$Watch, [int]$ChainPid = 0, [string]$Adopt = '', [int]$TorchThreads = 0, [switch]$AsyncUpdate, [string]$StartKeysFile = '', [string]$FirstInit = '',
      [double]$HoursLb = 4, [double]$OfficialLb = 0.5, [string]$DemoFile = '', [int]$DemoFrom = 2400, [int]$DemoTo = 2740, [double]$DemoShare = 0.2,
      [int]$ZoneFrom = 113, [int]$ZoneTo = 131, [string]$CornerB = '[[110,112,132]]', [int]$GateSection = 118, [double]$GateKmh = 200, [double]$GateM = 0, [double]$PaceSeconds = 9.0, [double]$PaceM = 50, [double]$HitM = 200,
      [double]$HoursLt = 2, [string]$StartDemoFile = '', [int]$StartDemoTo = 176, [double]$StartDemoShare = 0.5, [double]$DemoShareLt = 0.15, [double]$CornerShareLt = 0.3, [double]$Hours4 = 6)
# Stage LT (2026-12-08, owner: the AI should do the two-swing start itself) -HoursLt h after LB, 16 ms. -StartDemoShare of the official starts replay -StartDemoFile (TAS frames
#   that begin with the swing start template) from GO up to a random frame of 0..-StartDemoTo, so the policy is handed the kart anywhere inside the swing and has to finish it;
#   LS's start-only reward (KT_START_SHAPE: gauge gained and the first nitro before section -StartEnd) pays what it finishes. LB's zone rule, B demo (-DemoShareLt) and B corner
#   practice (-CornerShareLt) stay on so corner B is not unlearnt. docs/kt-repress.md "Stage LT".
# Stage L4: L3's settings again (no shaping, stall rule, max -Hours4 h) with LB's zone rule kept, from LT's last.pt.
# Stage LB (2026-12-08, owner: corner B without the wall) -HoursLb h, 16 ms, from L3's checkpoint, no shaping. Three things teach it (kt-repress-setup.py; docs/kt-repress.md "Stage LB"):
#   KT_WALL_END  a wall hit the game counts in route sections -ZoneFrom..-ZoneTo ends a training episode with the fall penalty (the timed eval races are not touched);
#                entering -GateSection faster than -GateKmh costs -GateM metres of reward per km/h over, and a pass without a hit earns -PaceM metres per second
#                under -PaceSeconds through the zone, loses them per second over; with -HitM a hit costs that many metres and the episode goes on
#                (LB and LT; 0 turns each off; L4 has the zone rule only, where a hit ends the episode)
#   KT_DEMO      -DemoShare of the official starts replay -DemoFile (a whole race's TAS frames whose pass of B is wall-free, from tools/wall-fix.mjs) up to a random frame
#                of -DemoFrom..-DemoTo, then the policy drives on; off without -DemoFile
#   KT_CORNER    -CornerShare of the practice episodes start in -CornerB, already moving (as in LS, B only); --official -OfficialLb
#   -From lb     (with -FirstInit or after L3) runs it; -Smoke -From lb tries it for a few minutes (kt-lsmoke)
# -FirstInit <checkpoint>: the first stage this chain runs starts from it, not from the earlier stage's checkpoint (-From l3 -FirstInit <a copy of L3's last.pt> goes on with L3;
#   a copy, because the step moves the old run folder away).
# -StartKeysFile <json file>: its content is env KT_START_KEYS for L3 (and for -Smoke): a share of the official starts replay a two-swing start
#   template before the AI takes over (kt-repress-setup.py patch, docs/kt-repress.md "Training from a swing start"). The live copy is rebuilt
#   with --refresh before the first stage this chain starts (after an adopted trainer has ended), so it has the patch.
$ErrorActionPreference = 'Continue'
$outDir = Join-Path $Ppo "runs\$Out"
New-Item -ItemType Directory -Force $outDir | Out-Null
$logFile = Join-Path $outDir $(if ($Watch) { 'watchdog.log' } else { 'chain.log' })
function Log($m) { Add-Content -Path $logFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 }
function Free-Mb { [int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1KB) }
function Resume-BruteForce {
  if ($KeepBruteForcePaused) { Log 'brute force stays paused (-KeepBruteForcePaused)'; return }
  # restart it from the fastest keys there are (a verified race of this chain's AI saved as runs/demo/kt-desert-*.frames.json counts),
  # not in place from the keys it held when it was paused; in place if the restart did not happen
  $pause = Join-Path $Ppo 'tools\bruteforce-pause.ps1'
  & powershell -NoProfile -ExecutionPolicy Bypass -File $pause -Release | Out-Null  # a hold set for the stage change (tools/kt-handover.ps1) ends with this chain
  $note = & powershell -NoProfile -ExecutionPolicy Bypass -File $pause -Restart 2>&1
  if ("$note" -notmatch 'restarted|not paused') { $note = @($note) + (& powershell -NoProfile -ExecutionPolicy Bypass -File $pause -Resume 2>&1) }
  Log "brute force: $($note -join ' ')"
}

if ($Watch) {
  Log "watchdog on chain pid $ChainPid"
  while (Get-Process -Id $ChainPid -ErrorAction SilentlyContinue) { Start-Sleep 30 }
  Log 'chain is gone'
  Resume-BruteForce
  return
}

$py = Join-Path $Ppo '.venv\Scripts\python.exe'
$rl = Join-Path $Baseline "kart-train\$Copy\rl"
$speedArgs = @(if ($TorchThreads) { '--torch-threads', "$TorchThreads" }) + @(if ($AsyncUpdate) { '--async-update' })  # trainer speed flags for every step this chain starts
$env:PATH = (Join-Path $Baseline '.tools\node') + ';' + $env:PATH
$env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'
$sweepCsv = Join-Path $Ppo 'runs\kt-repress\sweep\sweep.csv'
Log "chain start: smoke=$Smoke from=$From procs=$Procs envs=$Envs reward=$MiniBoostReward hours=$Hours1/$Hours2/$Hours3 stall=$StallMinutes min free=$(Free-Mb) MB"

# Stall rule of the steps that have a patience (L2, L3): the step is stopped when neither of these has a new best for $StallMinutes minutes.
function Stage-Best($name, $since = '') {  # this step's own fastest TAS-exact export so far (replay_ok), in ticks; only sweep rows from $since (MMdd-HHmm) on
  if (-not (Test-Path $sweepCsv)) { return [int]::MaxValue }
  $t = @(Import-Csv $sweepCsv | ? { $_.ticks -and $_.run -eq $name -and $_.replay_ok -ne '0' -and $_.time -ge $since } | % { [int]$_.ticks })
  if ($t.Count) { ($t | Measure-Object -Minimum).Minimum } else { [int]::MaxValue }
}
function Stage-Eval($name) {  # the trainer's own best timed race of this step so far (progress.csv best_s, which carries the start checkpoint's best), in ticks
  $csv = Join-Path $rl "runs\$name\progress.csv"
  if (-not (Test-Path $csv)) { return [int]::MaxValue }
  try { $t = @(Import-Csv $csv | ? { $_.best_s } | % { [double]$_.best_s }) } catch { return [int]::MaxValue }  # the trainer may be writing it
  if ($t.Count) { [int][Math]::Round(($t | Measure-Object -Minimum).Minimum / 0.016) } else { [int]::MaxValue }
}

function Run-Step($name, $hours, $patience, $extra, $stepEnv = @{}) {
  $runDir = Join-Path $rl "runs\$name"
  if (Test-Path $runDir) { $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'; Move-Item $runDir "$runDir.old-$stamp" }
  $tag = $name -replace '^kt-', ''
  Set-Content -Path (Join-Path $outDir "$tag.start") -Value ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) -Encoding ASCII
  $log = Join-Path $outDir "$name.log"
  $trainArgs = @('-u', 'train.py', '--map', $Track, '--name', $name, '--hours', "$hours", '--rules', '5', '--workers', "$Procs", '--envs', "$Envs",
            '--kart', "$Kart", '--finish-aware', '--gauge-reward', '0', '--lr', '1e-4', '--entropy', '0.003') + $extra + $speedArgs + @($TrainOpts -split ' ' | ? { $_ })
  # runs/<step>/train-finishes.csv (kartrl.ts log of every stochastic training race that finishes from the official start) goes next to the step's other files
  $env:KT_FINISH_LOG = Join-Path $rl "runs\$name\train-finishes.csv"
  foreach ($k in 'KT_START_SHAPE', 'KT_CORNER', 'KT_START_KEYS', 'KT_DEMO', 'KT_WALL_END') { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
  foreach ($k in $stepEnv.Keys) { Set-Item "Env:$k" $stepEnv[$k] }
  Log "step $name start: $($trainArgs -join ' ') finishes=$($env:KT_FINISH_LOG)"
  $p = Start-Process -FilePath $py -ArgumentList $trainArgs -WorkingDirectory $rl -NoNewWindow -PassThru -RedirectStandardOutput $log -RedirectStandardError "$log.err"
  $null = $p.Handle  # keeps the exit code readable
  $since = Get-Date -Format 'MMdd-HHmm'  # sweep.csv rows of this step start here (an earlier run of the same step name does not count)
  $best, $bestEval, $improved = (Stage-Best $name $since), (Stage-Eval $name), (Get-Date)
  while (-not $p.WaitForExit(60000)) {
    if ($patience -le 0) { continue }
    $now, $nowEval = (Stage-Best $name $since), (Stage-Eval $name)
    if ($now -lt $best -or $nowEval -lt $bestEval) {
      Log "step ${name}: new best, fastest export $(if ($now -lt $best) { "$($now * 0.016) s" } else { 'unchanged' }), trainer's eval race $(if ($nowEval -lt $bestEval) { "$($nowEval * 0.016) s" } else { 'unchanged' })"
      $best, $bestEval, $improved = [Math]::Min($best, $now), [Math]::Min($bestEval, $nowEval), (Get-Date)
    }
    elseif (((Get-Date) - $improved).TotalMinutes -gt $patience -and -not (Test-Path (Join-Path $runDir 'STOP'))) {
      Set-Content (Join-Path $runDir 'STOP') 'x'; Log "step ${name}: no new best (TAS-replayed export or the trainer's own eval race) for $patience min, wrote STOP"
    }
  }
  Log "step $name exit code $($p.ExitCode); free memory $(Free-Mb) MB"
  return $p.ExitCode
}

function Checkpoint($name, $order) {  # the first of the step's checkpoints that exists
  foreach ($file in $order) { $path = Join-Path $rl "runs\$name\$file"; if (Test-Path $path) { return $path } }
  return $null
}

$sweeper = $feed = $null
# Stage LS: L1's shaping (link, exceed, walls) plus the start-only reward and the corner practice (kartrl.ts patch, env KT_START_SHAPE / KT_CORNER), half the episodes from the real start
$lsEnv = @{ KT_START_SHAPE = "{`"endSection`":$StartEnd,`"gaugeM`":$StartGauge,`"nitroM`":$StartNitro}"
            KT_CORNER = "{`"share`":$CornerShare,`"ranges`":$CornerRanges,`"speed`":$CornerSpeed,`"failKmh`":$CornerFail}" }
$lsExtra = @('--repeat', '2', '--official', "$OfficialLs", '--mini-boost-reward', "$MiniBoostReward", '--low-speed-exceed-reward', "$Exceed1", '--wall-speed-penalty', "$WallSpeed1",
             '--local-wall-penalty', "$LocalWall", '--local-section-start', "$LocalFrom", '--local-section-end', "$LocalTo")
$startKeysEnv = @{}
$lbExtra = @('--repeat', '1', '--mini-boost-reward', '0', '--wall-speed-penalty', "$WallSpeedLate", '--official', "$OfficialLb")
$zoneOnly = "{`"from`":$ZoneFrom,`"to`":$ZoneTo}"
$zoneShaped = "{`"from`":$ZoneFrom,`"to`":$ZoneTo" + $(if ($GateM -gt 0) { ",`"gate`":{`"section`":$GateSection,`"kmh`":$GateKmh,`"mPerKmh`":$GateM}" }) + $(if ($PaceM -gt 0) { ",`"pace`":{`"seconds`":$PaceSeconds,`"mPerS`":$PaceM}" }) + $(if ($HitM -gt 0) { ",`"hitM`":$HitM" }) + '}'
$lbEnv = @{ KT_WALL_END = $zoneShaped
            KT_CORNER = "{`"share`":$CornerShare,`"ranges`":$CornerB,`"speed`":$CornerSpeed,`"failKmh`":$CornerFail}" }
function Demo($name, $share, $file, $from, $to) { @{ name = $name; share = $share; file = $file.Replace('\', '/'); from = $from; to = $to } }
if ($DemoFile) { $lbEnv.KT_DEMO = ConvertTo-Json -Compress @(Demo 'demo' $DemoShare $DemoFile $DemoFrom $DemoTo) }
$ltDemos = @(if ($StartDemoFile) { Demo 'start' $StartDemoShare $StartDemoFile 0 $StartDemoTo }) + @(if ($DemoFile) { Demo 'demo' $DemoShareLt $DemoFile $DemoFrom $DemoTo })
$ltEnv = @{ KT_WALL_END = $lbEnv.KT_WALL_END; KT_START_SHAPE = $lsEnv.KT_START_SHAPE
            KT_CORNER = "{`"share`":$CornerShareLt,`"ranges`":$CornerB,`"speed`":$CornerSpeed,`"failKmh`":$CornerFail}" }
if ($ltDemos.Count) { $ltEnv.KT_DEMO = ConvertTo-Json -Compress $ltDemos }
if ($StartKeysFile) { $startKeysEnv = @{ KT_START_KEYS = (Get-Content -Raw $StartKeysFile).Trim() }; Log "start keys for L3: $($startKeysEnv.KT_START_KEYS)" }
try {
  if ($Smoke -and $From -eq 'lt') { $code = Run-Step 'kt-lsmoke' $HoursLt 0 ($lbExtra + @('--eval-every', '5', '--init', $Init)) $ltEnv; return }
  if ($Smoke -and $From -eq 'lb') { $code = Run-Step 'kt-lsmoke' $HoursLb 0 ($lbExtra + @('--eval-every', '5', '--init', $Init)) ($lbEnv + $startKeysEnv); return }
  if ($Smoke) {  # the LS stage for a few minutes (into -Copy webclone-repress-next beside a running training: -Procs 2 -Envs 2)
    $code = Run-Step 'kt-lsmoke' $HoursLs 0 ($lsExtra + @('--eval-every', '5', '--init', $Init)) ($lsEnv + $startKeysEnv)
    return
  }
  if ($AdoptL1) {
    # The L1 trainer runs on under the old chain, which ends after it (tools/kt-handover.ps1 wrote STOP-CHAIN; the brute force is on hold): LS follows L1's end.
    # The old chain's tail (feed stop, 35 s) goes first: its STOP-FEED must not stop the feed started here, and its sweeper is replaced by one that also knows kt-ls.
    $l1 = @(Get-CimInstance Win32_Process | ? { $_.Name -eq 'python.exe' -and $_.CommandLine -match 'train\.py' -and $_.CommandLine -match '--name kt-l1(\s|$)' -and $_.CommandLine -notmatch 'multiprocessing' })
    Log "adopting L1: trainer pid $(($l1 | % { $_.ProcessId }) -join ',')"
    foreach ($p in $l1) { Wait-Process -Id $p.ProcessId -ErrorAction SilentlyContinue }
    Log "L1 trainer ended; free memory $(Free-Mb) MB"
    $until = (Get-Date).AddMinutes(12)
    while ((Get-Date) -lt $until -and @(Get-CimInstance Win32_Process | ? { $_.CommandLine -match 'kt-feed\.py' }).Count) { Start-Sleep 5 }
    foreach ($p in (Get-CimInstance Win32_Process | ? { $_.CommandLine -match 'kt-export-sweep\.py' })) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    Log 'old feed and sweeper gone'
  }
  elseif ($Adopt) {
    # -Adopt <tag>: that stage's trainer runs on under a chain that has been taken away (tools/kt-chain-swap.ps1); this chain goes on after it with its own flags ($speedArgs).
    # The old feed and sweeper are replaced once the trainer has ended: STOP-FEED stops the feed, the sweeper is killed, both are started again below.
    $name = "kt-$Adopt"
    $tr = @(Get-CimInstance Win32_Process | ? { $_.Name -eq 'python.exe' -and $_.CommandLine -match 'train\.py' -and $_.CommandLine -match ('--name ' + $name + '(\s|$)') -and $_.CommandLine -notmatch 'multiprocessing' })
    Log "adopting ${Adopt}: trainer pid $(($tr | % { $_.ProcessId }) -join ','); flags for the next stages: $($speedArgs -join ' ')"
    foreach ($p in $tr) { Wait-Process -Id $p.ProcessId -ErrorAction SilentlyContinue }
    Log "$Adopt trainer ended; free memory $(Free-Mb) MB"
    Set-Content (Join-Path $outDir 'STOP-FEED') 'x'
    $until = (Get-Date).AddMinutes(12)
    while ((Get-Date) -lt $until -and @(Get-CimInstance Win32_Process | ? { $_.CommandLine -match 'kt-feed\.py' }).Count) { Start-Sleep 5 }
    foreach ($p in (Get-CimInstance Win32_Process | ? { $_.CommandLine -match 'kt-export-sweep\.py' })) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    Log 'old feed and sweeper gone'
  }
  $rebuilt = "$(& $py (Join-Path $Ppo 'tools\kt-repress-setup.py') --refresh --dest $Copy 2>&1 | ForEach-Object { "$_" } | Select-Object -Last 1)"
  Log "patched trainer rebuilt: $rebuilt"
  if ($rebuilt -notmatch '^built ') { Log 'rebuild failed: the chain ends, no stage runs on a copy without the patches'; return }
  Remove-Item (Join-Path $outDir 'STOP-FEED'), (Join-Path $outDir 'STOP-CHAIN') -ErrorAction SilentlyContinue
  $sweeper = Start-Process -FilePath $py -ArgumentList @('-u', (Join-Path $Ppo 'tools\kt-export-sweep.py'), '--repress', '--run', 'kt-l1', 'kt-ls', 'kt-l2', 'kt-l3', 'kt-lb', 'kt-lt', 'kt-l4', '--interval', '300', '--quiet', '300') `
    -WorkingDirectory $Ppo -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $outDir 'sweep.log') -RedirectStandardError (Join-Path $outDir 'sweep.err')
  $feed = Start-Process -FilePath $py -ArgumentList @('-u', (Join-Path $Ppo 'tools\kt-feed.py'), '--out', $Out, '--loop', '30') -WorkingDirectory $Ppo -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $outDir 'feed.log') -RedirectStandardError (Join-Path $outDir 'feed.err')
  $stages = @(
    @{ tag = 'l1'; name = 'kt-l1'; hours = $Hours1; patience = 0; handOn = 'last.pt'; extra = @('--repeat', '2', '--mini-boost-reward', "$MiniBoostReward", '--low-speed-exceed-reward', "$Exceed1", '--wall-speed-penalty', "$WallSpeed1",
      '--local-wall-penalty', "$LocalWall", '--local-section-start', "$LocalFrom", '--local-section-end', "$LocalTo") },
    @{ tag = 'ls'; name = 'kt-ls'; hours = $HoursLs; patience = 0; handOn = 'last.pt'; extra = $lsExtra; env = $lsEnv },
    @{ tag = 'l2'; name = 'kt-l2'; hours = $Hours2; patience = $StallMinutes; extra = @('--repeat', '2', '--mini-boost-reward', '0', '--wall-speed-penalty', "$WallSpeedLate") },
    @{ tag = 'l3'; name = 'kt-l3'; hours = $Hours3; patience = $StallMinutes; extra = @('--repeat', '1', '--mini-boost-reward', '0', '--wall-speed-penalty', "$WallSpeedLate"); env = $startKeysEnv },
    @{ tag = 'lb'; name = 'kt-lb'; hours = $HoursLb; patience = 0; handOn = 'last.pt'; extra = $lbExtra; env = $lbEnv + $startKeysEnv },
    @{ tag = 'lt'; name = 'kt-lt'; hours = $HoursLt; patience = 0; handOn = 'last.pt'; extra = $lbExtra; env = $ltEnv },
    @{ tag = 'l4'; name = 'kt-l4'; hours = $Hours4; patience = $StallMinutes; extra = @('--repeat', '1', '--mini-boost-reward', '0', '--wall-speed-penalty', "$WallSpeedLate"); env = @{ KT_WALL_END = $zoneOnly } + $startKeysEnv })
  $tags = @($stages | ForEach-Object { $_.tag })
  $init = $Init
  foreach ($stage in $stages) {
    if ($tags.IndexOf($stage.tag) -lt $tags.IndexOf($From)) {  # an earlier stage (already done): its checkpoint is the next stage's start
      $init = Checkpoint $stage.name $(if ($stage.handOn) { @($stage.handOn) } else { @('best.pt', 'last.pt') })
      continue
    }
    if ($FirstInit) { $init, $FirstInit = $FirstInit, '' }
    if (Test-Path (Join-Path $outDir 'STOP-CHAIN')) { Log "STOP-CHAIN: ending before stage $($stage.tag)"; break }
    if (-not $init -or -not (Test-Path $init)) { Log "stage $($stage.tag): no start checkpoint ($init), chain ends"; break }
    $code = Run-Step $stage.name $stage.hours $stage.patience (@($stage.extra) + @('--init', $init)) $(if ($stage.env) { $stage.env } else { @{} })
    # L1 and LS hand on their end state (they learned under shaping; best.pt would be an early near-copy of the stage's start);
    # later stages hand on their fastest timed race.
    $init = Checkpoint $stage.name $(if ($stage.handOn) { @($stage.handOn) } else { @('best.pt', 'last.pt') })
  }
} catch {
  Log "chain error: $_"
} finally {
  if (-not $Smoke) {
    if ($feed) { Set-Content (Join-Path $outDir 'STOP-FEED') 'x'; Start-Sleep 35; if (-not $feed.HasExited) { Stop-Process -Id $feed.Id -Force } }
    if ($sweeper -and -not $sweeper.HasExited) { Start-Sleep 600; if (-not $sweeper.HasExited) { Stop-Process -Id $sweeper.Id -Force } }  # it ends itself 5 min after the last write; give its last export time
    & $py (Join-Path $Ppo 'tools\kt-feed.py') --out $Out
    Resume-BruteForce
  }
  Log 'chain end'
}
