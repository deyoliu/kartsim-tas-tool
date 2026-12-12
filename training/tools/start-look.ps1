# Prints how the starts of the running forest_I04~1587 branch go: the training races (the policy as it samples) from train-starts.csv in 10-minute parts,
# and the test races (the most likely keys) from the service log since -Since seconds of training.
param([int]$Wait = 0, [int]$Since = 0)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
if ($Wait) { Start-Sleep -Seconds $Wait }
Get-Date -Format HH:mm:ss
$a = (Invoke-RestMethod 'http://127.0.0.1:8805/api/train/state').active
"active: $($a.track)~$($a.kart) $($a.branch) $($a.status) sps $($a.stepsPerSecond) best $($a.best.timeMs) first nitro $($a.best.firstNitroS)"
$d = Get-ChildItem 'D:\side-project\kart-train-baseline\kart-train\webclone-repress\rl\runs' -Directory -Filter "tool-forest_I04-1587-$($a.branch)-*" | Sort-Object LastWriteTime | Select-Object -Last 1
$r = Import-Csv (Join-Path $d.FullName 'train-starts.csv')
$t0 = [double]$r[0].wall_epoch
"$($d.Name): $($r.Count) training starts"
$r | Group-Object { [int][Math]::Floor(([double]$_.wall_epoch - $t0) / 600) } | ForEach-Object {
  $g = $_.Group
  $avg = { param($f) [Math]::Round(($g | ForEach-Object { [double]$_.$f } | Measure-Object -Average).Average, 3) }
  $full = @($g | Where-Object { [double]$_.slots_plus_gauge -ge 2.5 }).Count
  $when = ''
  if ($g[0].PSObject.Properties['first_drift_s']) {  # columns the trainer copy writes since 2026-12-11; -1 = it did not happen in the window
    $dr = @($g | ForEach-Object { [double]$_.first_drift_s } | Where-Object { $_ -ge 0 }); $ni = @($g | ForEach-Object { [double]$_.first_nitro_s } | Where-Object { $_ -ge 0 })
    $when = ", first drift $([Math]::Round(($dr | Measure-Object -Average).Average, 2)) s (before 3 s in $(@($dr | Where-Object { $_ -lt 3 }).Count) starts), first nitro $([Math]::Round(($ni | Measure-Object -Average).Average, 2)) s (min $(($ni | Measure-Object -Minimum).Minimum), before 4.5 s in $(@($ni | Where-Object { $_ -lt 4.5 }).Count) starts)"
  }
  "train part $($_.Name): n=$($g.Count) window $(& $avg 'seconds') s, gauge at its end $(& $avg 'slots_plus_gauge'), nitro fired in it $(& $avg 'nitro_fired'), walls $(& $avg 'walls'), starts with 2.5 or more: $full$when"
}
$l = Select-String -Path 'D:\side-project\kartrider-tas-tool\training\runs\tool\service.log' -Pattern ("forest_I04~1587/$($a.branch) checkpoint last.pt: ([\d.]+) s, (\d+) wall hits.*drift ([\d.]+)%, boost ([\d.]+)%, first nitro ([\d.]+|None) s, gauge ([\d.]+)/s, left ([\d.]+).*after (\d+) s")
$rows = $l | ForEach-Object { $m = $_.Matches[0].Groups; [pscustomobject]@{ s = [double]$m[1].Value; h = [int]$m[2].Value; d = [double]$m[3].Value; b = [double]$m[4].Value; f = [double]$m[5].Value; q = [double]$m[6].Value; left = [double]$m[7].Value; t = [int]$m[8].Value } } | Where-Object { $_.t -ge $Since }
if ($rows) {
  $s0 = ($rows | Select-Object -First 1).t
  $rows | Group-Object { [int][Math]::Floor(($_.t - $s0) / 600) } | ForEach-Object {
    $g = $_.Group
    "test part $($_.Name): n=$($g.Count) mean $([Math]::Round(($g.s | Measure-Object -Average).Average, 2)) s (min $(($g.s | Measure-Object -Minimum).Minimum)), hits $([Math]::Round(($g.h | Measure-Object -Average).Average, 2)), drift $([Math]::Round(($g.d | Measure-Object -Average).Average, 1))%, boost $([Math]::Round(($g.b | Measure-Object -Average).Average, 1))%, first nitro $([Math]::Round(($g.f | Measure-Object -Average).Average, 2)) (min $(($g.f | Measure-Object -Minimum).Minimum)), gauge/s $([Math]::Round(($g.q | Measure-Object -Average).Average, 3)), left $([Math]::Round(($g.left | Measure-Object -Average).Average, 2))"
  }
}
# Per segment of the branch, in parts of 100 training starts in time order: starts whose first drift began before 3 s, walls per start, mean first nitro.
# (2026-12-11: after soften-head.py the share went 26 % -> 5 % -> 1 % -> 0 % in four minutes: training was unlearning the early drift, so it was losing reward.)
foreach ($seg in Get-ChildItem 'D:\side-project\kart-train-baseline\kart-train\webclone-repress\rl\runs' -Directory -Filter "tool-forest_I04-1587-$($a.branch)-*" | Sort-Object LastWriteTime) {
  $file = Join-Path $seg.FullName 'train-starts.csv'; if (-not (Test-Path $file)) { continue }
  $s = @(Import-Csv $file); if (-not $s.Count -or -not $s[0].PSObject.Properties['first_drift_s']) { continue }
  $parts = for ($i = 0; $i -lt $s.Count; $i += 100) {
    $g = $s[$i..([Math]::Min($i + 99, $s.Count - 1))]
    $early = @($g | Where-Object { [double]$_.first_drift_s -ge 0 -and [double]$_.first_drift_s -lt 3 }).Count
    $ni = @($g | ForEach-Object { [double]$_.first_nitro_s } | Where-Object { $_ -ge 0 })
    "$early/$($g.Count) w$([Math]::Round(($g | ForEach-Object { [int]$_.walls } | Measure-Object -Average).Average, 2)) n$([Math]::Round(($ni | Measure-Object -Average).Average, 2))"
  }
  $shown = if ($parts.Count -gt 24) { @($parts[0..5]) + '...' + @($parts[-16..-1]) } else { $parts }
  "$($seg.Name) ($($s.Count) starts) early drifts / starts, walls per start, mean first nitro: " + ($shown -join ' | ')
}
