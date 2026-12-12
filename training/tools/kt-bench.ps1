# Secondary only. Throughput of the official trainer (kart-train) under different train.py options: one short run per
# config, one after another, nothing else should be running. Each run is `kt-bench-<tag>` (upstream rl/runs), starts from
# -Init with the chain's settings (gauge reward 0), and its log goes to runs/kt-bench/<tag>.log. summary.csv gets one row
# per config: rounds after the first -Skip, decisions/s (total decisions / total round time), median sim/update/machineCpu.
# Run detached (WMI, no window), e.g.
#   kt-bench.ps1 -Init <best.pt> -Configs "base=;async=--async-update;t6=--torch-threads 6"   (tag=options, ';' between)
# -Python/-Script pick another interpreter or a patched copy of train.py (e.g. rl/train_dml.py with --device dml).
param([string]$Baseline = 'D:\side-project\kart-train-baseline', [string]$Ppo = 'D:\side-project\kartrider-tas-tool\training',
      [string]$Track = 'desert_R01', [int]$Kart = 1587, [int]$Procs = 12, [int]$Envs = 16, [string]$Init = '',
      [int]$Seconds = 90, [int]$Skip = 2, [string]$Configs = 'base=', [string]$Python = '', [string]$Script = 'train.py',
      [double]$DeadlineMinutes = 40)
$ErrorActionPreference = 'Continue'
$deadline = (Get-Date).AddMinutes($DeadlineMinutes)
$outDir = Join-Path $Ppo 'runs\kt-bench'
New-Item -ItemType Directory -Force $outDir | Out-Null
$summary = Join-Path $outDir 'summary.csv'
if (-not (Test-Path $summary)) { Set-Content $summary 'time,tag,options,rounds,decisions_per_s,median_fps,sim_pct,update_pct,machine_cpu_pct' -Encoding ASCII }
function Log($m) { Add-Content -Path (Join-Path $outDir 'bench.log') -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 }
function Median($xs) { $s = @($xs | Sort-Object); if ($s.Count) { $s[[int][math]::Floor(($s.Count - 1) / 2)] } else { '' } }

$py = if ($Python) { $Python } else { Join-Path $Ppo '.venv\Scripts\python.exe' }
$rl = Join-Path $Baseline 'kart-train\webclone\rl'
$env:PATH = (Join-Path $Baseline '.tools\node') + ';' + $env:PATH
$env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'

foreach ($config in ($Configs -split ';' | ? { $_ })) {
  if ((Get-Date) -gt $deadline) { Log "deadline passed: skipped $config"; continue }
  $tag, $opts = $config -split '=', 2
  $name = "kt-bench-$tag"
  $runDir = Join-Path $rl "runs\$name"
  if (Test-Path $runDir) { Move-Item $runDir "$runDir.old-$(Get-Date -Format 'yyyyMMdd-HHmmss')" }
  $log = Join-Path $outDir "$tag.log"
  $trainArgs = @('-u', $Script, '--map', $Track, '--name', $name, '--hours', ($Seconds / 3600).ToString([cultureinfo]::InvariantCulture),
                 '--rules', '5', '--workers', "$Procs", '--envs', "$Envs", '--kart', "$Kart", '--finish-aware', '--gauge-reward', '0') +
               @(if ($Init) { '--init', $Init }) + @($opts -split ' ' | ? { $_ })
  Log "$tag start: $($trainArgs -join ' ')"
  $p = Start-Process -FilePath $py -ArgumentList $trainArgs -WorkingDirectory $rl -NoNewWindow -PassThru -RedirectStandardOutput $log -RedirectStandardError "$log.err"
  $null = $p.Handle
  # a hung run must not eat the session: STOP (train.py's own stop file) a minute past its length, kill after two
  if (-not $p.WaitForExit(($Seconds + 120) * 1000)) { Set-Content (Join-Path $runDir 'STOP') 'x'; if (-not $p.WaitForExit(60000)) { Stop-Process -Id $p.Id -Force } }
  $rows = @(Get-Content $log | % { if ($_ -match '^round\s+(\d+) .*fps=\s*(\d+) .*sim=(\d+)% update=(\d+)%(?: machineCpu=(\d+)%)?') {
      [pscustomobject]@{ round = [int]$Matches[1]; fps = [double]$Matches[2]; sim = [int]$Matches[3]; update = [int]$Matches[4]; cpu = $Matches[5] } } } |
    ? { $_.round -gt $Skip })
  $rate = if ($rows.Count) { [math]::Round($rows.Count / (($rows | % { 1 / $_.fps } | Measure-Object -Sum).Sum)) } else { '' }
  $line = "{0},{1},""{2}"",{3},{4},{5},{6},{7},{8}" -f (Get-Date -Format 'HH:mm:ss'), $tag, $opts, $rows.Count, $rate,
    (Median ($rows | % fps)), (Median ($rows | % sim)), (Median ($rows | % update)), (Median ($rows | ? cpu | % { [int]$_.cpu }))
  Add-Content $summary $line -Encoding ASCII
  Log "$tag exit $($p.ExitCode): $line"
}
Log 'bench end'
