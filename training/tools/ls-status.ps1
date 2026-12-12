# Secondary only. What the LS stage is learning, per time bucket from the step's start: the corner practice (share of clean passes, head-on hits, by corner), the start-only reward
# (share of starts that fire a nitro before section 12, slots held there) and the official-start races (time, wall contacts). Reads runs/<step>/train-corners.csv, train-starts.csv,
# train-finishes.csv of the patched trainer; never touches the training. kt-watch.ps1 appends it to runs\kt-desert\watch.txt.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\ls-status.ps1 [-Run kt-ls] [-BucketMinutes 15]
param([string]$Run = 'kt-ls', [int]$BucketMinutes = 15, [string]$Rl = 'D:\side-project\kart-train-baseline\kart-train\webclone-repress\rl\runs')
$dir = Join-Path $Rl $Run
function Table($file, $title, $columns, $row) {
  $path = Join-Path $dir $file
  if (-not (Test-Path $path)) { "$title : no $file yet"; return }
  $rows = @(Import-Csv $path)
  if (-not $rows.Count) { "$title : empty"; return }
  $t0 = [double]$rows[0].wall_epoch
  "$title ($($rows.Count) rows)"
  $columns
  $rows | Group-Object { [int](([double]$_.wall_epoch - $t0) / (60 * $BucketMinutes)) } | Sort-Object { [int]$_.Name } | ForEach-Object { & $row $_.Group ([int]$_.Name * $BucketMinutes) }
}
$avg = { param($g, $f) ($g | ForEach-Object { [double]$_.$f } | Measure-Object -Average).Average }
$min = { param($g, $f) ($g | ForEach-Object { [double]$_.$f } | Measure-Object -Minimum).Minimum }
Table 'train-corners.csv' "corner practice, $Run" 'min    n  clean%  hit%  other%   A(86-94) clean%  B(116-117) clean%  mean_s' {
  param($g, $m)
  $n = $g.Count; $c = @($g | ? { $_.result -eq 'clean' }).Count; $h = @($g | ? { $_.result -eq 'hit' }).Count
  $a = @($g | ? { [int]$_.start_section -lt 100 }); $b = @($g | ? { [int]$_.start_section -ge 100 })
  $ac = if ($a.Count) { '{0,5:N0}' -f (100 * @($a | ? { $_.result -eq 'clean' }).Count / $a.Count) } else { '    -' }
  $bc = if ($b.Count) { '{0,5:N0}' -f (100 * @($b | ? { $_.result -eq 'clean' }).Count / $b.Count) } else { '    -' }
  '{0,3} {1,5} {2,6:N1} {3,5:N1} {4,6:N1}   {5} (n={6,4})   {7} (n={8,4})   {9,5:N2}' -f $m, $n, (100 * $c / $n), (100 * $h / $n), (100 * ($n - $c - $h) / $n), $ac, $a.Count, $bc, $b.Count, (& $avg $g 'seconds')
}
Table 'train-starts.csv' "start-only reward (route section 12), $Run" 'min    n  nitro_fired%  mean_s_at_12  slots+gauge  walls' {
  param($g, $m)
  '{0,3} {1,5} {2,12:N1} {3,13:N2} {4,12:N2} {5,6:N2}' -f $m, $g.Count, (100 * @($g | ? { $_.nitro_fired -eq '1' }).Count / $g.Count), (& $avg $g 'seconds'), (& $avg $g 'slots_plus_gauge'), (& $avg $g 'walls')
}
Table 'train-finishes.csv' "official-start races that finish, $Run" 'min    n  race_s mean  min     collisions mean  min  links mean' {
  param($g, $m)
  '{0,3} {1,5} {2,13:N2} {3,6:N2} {4,15:N1} {5,4:N0} {6,11:N1}' -f $m, $g.Count, (& $avg $g 'race_s'), (& $min $g 'race_s'), (& $avg $g 'collisions'), (& $min $g 'collisions'), (& $avg $g 'links')
}
