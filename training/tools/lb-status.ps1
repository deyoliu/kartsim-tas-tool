# Secondary only. What stage LB is learning, per time bucket from the step's start: how often the kart gets through corner B's zone without a wall contact
# (train-zone.csv of the patched trainer: one row per hit and per time the kart leaves the zone), by kind of episode, the demo replays (train-demo.csv) and the
# official-start races that finish (train-finishes.csv). Never touches the training. kt-watch.ps1 appends it to runs\kt-desert\watch.txt.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\lb-status.ps1 [-Run kt-lb] [-BucketMinutes 15]
param([string]$Run = 'kt-lb', [int]$BucketMinutes = 15, [string]$Rl = 'D:\side-project\kart-train-baseline\kart-train\webclone-repress\rl\runs')
$dir = Join-Path $Rl $Run
function Table($file, $title, $columns, $row) {
  $path = Join-Path $dir $file
  if (-not (Test-Path $path)) { "$title : no $file yet"; return }
  $rows = @(Import-Csv $path)
  if (-not $rows.Count) { "$title : empty"; return }
  $t0 = [double]$rows[0].wall_epoch
  "$title ($($rows.Count) rows)"
  $columns
  $rows | Group-Object { [int][Math]::Floor(([double]$_.wall_epoch - $t0) / (60 * $BucketMinutes)) } | Sort-Object { [int]$_.Name } | ForEach-Object { & $row $_.Group ([int]$_.Name * $BucketMinutes) }
}
$avg = { param($g, $f) ($g | ForEach-Object { [double]$_.$f } | Measure-Object -Average).Average }
$min = { param($g, $f) ($g | ForEach-Object { [double]$_.$f } | Measure-Object -Minimum).Minimum }
$cleanShare = { param($g, $k)
  $p = @($g | ? { $_.kind -eq $k -and $_.entered -eq '1' -and $_.result -ne 'back' }); $c = @($p | ? { $_.result -eq 'clean' })
  if (-not $p.Count) { return '     -        ' }
  '{0,5:N1}% n={1,-5}' -f (100 * $c.Count / $p.Count), $p.Count
}
Table 'train-zone.csv' "corner B zone, ${Run}: clean passes of those that drove in" 'min   official        demo            start-demo      corner          practice        official gate_kmh  clean: mean_s  entry_kmh  exit_kmh' {
  param($g, $m)
  $c = @($g | ? { $_.result -eq 'clean' -and $_.entered -eq '1' })
  $tail = if ($c.Count) { '{0,6:N2} {1,9:N0} {2,9:N0}' -f (& $avg $c 'zone_s'), (& $avg $c 'entry_kmh'), (& $avg $c 'kmh') } else { '     -' }
  $gated = @($g | ? { $_.kind -eq 'official' -and $_.gate_kmh })
  $gate = if ($gated.Count) { '{0,17:N0}' -f (& $avg $gated 'gate_kmh') } else { '                -' }
  '{0,3}   {1}  {2}  {3}  {4}  {5}  {6}  {7}' -f $m, (& $cleanShare $g 'official'), (& $cleanShare $g 'demo'), (& $cleanShare $g 'start'), (& $cleanShare $g 'corner'), (& $cleanShare $g 'practice'), $gate, $tail
}
Table 'train-demo.csv' "demo replays, $Run" 'min    n  mean_frames  mean_replay_ms' {
  param($g, $m)
  '{0,3} {1,5} {2,12:N0} {3,15:N0}' -f $m, $g.Count, (& $avg $g 'frames'), (& $avg $g 'replay_ms')
}
Table 'train-starts.csv' "start (GO to section 12), ${Run}: the policy's own starts | starts handed over inside the swing" 'min   own: n  mean_s  nitro%  slots+gauge | handed: n  mean_s  nitro%  slots+gauge' {
  param($g, $m)
  $own = @($g | ? { -not $_.replayed -or $_.replayed -eq '0' }); $handed = @($g | ? { $_.replayed -and $_.replayed -ne '0' })
  $part = { param($p) if ($p.Count) { '{0,5} {1,7:N2} {2,7:N1} {3,12:N2}' -f $p.Count, (& $avg $p 'seconds'), (100 * @($p | ? { $_.nitro_fired -eq '1' }).Count / $p.Count), (& $avg $p 'slots_plus_gauge') } else { '    0       -       -            -' } }
  '{0,3}      {1} |      {2}' -f $m, (& $part $own), (& $part $handed)
}
Table 'train-finishes.csv' "official-start races that finish, $Run" 'min    n  race_s mean  min     collisions mean  min' {
  param($g, $m)
  '{0,3} {1,5} {2,13:N2} {3,6:N2} {4,15:N1} {5,4:N0}' -f $m, $g.Count, (& $avg $g 'race_s'), (& $min $g 'race_s'), (& $avg $g 'collisions'), (& $min $g 'collisions')
}
