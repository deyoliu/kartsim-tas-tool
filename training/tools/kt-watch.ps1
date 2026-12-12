# Secondary only. Writes runs\kt-desert\watch.txt every 2 minutes: time, the last timed races of the running stage (links, link_end, drag share),
# the latest re-press shares and the last sweep rows. Ends when runs\kt-desert\STOP-WATCH exists or after 8 hours. Never touches the training.
param([string]$Stage = '')  # '' = the stage whose log was written last (kt-l1, kt-ls, kt-l2, kt-l3)
$ppo = 'D:\side-project\kartrider-tas-tool\training'
$out = Join-Path $ppo 'runs\kt-desert'
$end = (Get-Date).AddHours(8)
while ((Get-Date) -lt $end -and -not (Test-Path (Join-Path $out 'STOP-WATCH'))) {
  try {
    $stageNow = if ($Stage) { $Stage } else { (Get-ChildItem $out -Filter "kt-l?.log" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).BaseName }
    $log = Join-Path $out "$stageNow.log"
    $lines = @("time " + (Get-Date -Format 'HH:mm:ss') + "  stage $stageNow")
    if (Test-Path $log) {
      $races = Select-String -Path $log -Pattern '^RACE' | Select-Object -Last 8
      $lines += 'round hours race_s | drag link_end links collisions | windows represses boost_starts'
      foreach ($r in $races) {
        $m = [regex]::Match($r.Line, 'round=(\d+) hours=([\d.]+) finished ([\d.]+) s.*collisions=(\d+) represses=(\d+/\d+) windows=(\d+) boost_starts=(\d+) links=(\d+) link_end=(\d+).*drag=([\d.]+%)')
        if ($m.Success) { $g = $m.Groups; $lines += ("{0} {1} {2} | {3} {4} {5} {6} | {7} {8} {9}" -f $g[1].Value, $g[2].Value, $g[3].Value, $g[10].Value, $g[9].Value, $g[8].Value, $g[4].Value, $g[6].Value, $g[5].Value, $g[7].Value) }
      }
      $rs = Select-String -Path $log -Pattern 'repress_in_window' | Select-Object -Last 1
      if ($rs) { $lines += $rs.Line.Substring(0, [Math]::Min(260, $rs.Line.Length)) }
    }
    $csv = Join-Path $ppo 'runs\kt-repress\sweep\sweep.csv'
    if (Test-Path $csv) { $lines += 'sweep.csv (last 5):'; $lines += (Get-Content $csv | Select-Object -Last 5) }
    if ($stageNow -eq 'kt-ls') { $lines += (& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ppo 'tools\ls-status.ps1') 2>&1 | ForEach-Object { "$_" }) }  # the corner practice, the start-only reward and the finishing races, per 15 minutes
    if ($stageNow -in 'kt-lb', 'kt-lt', 'kt-l4') { $lines += (& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ppo 'tools\lb-status.ps1') -Run $stageNow 2>&1 | ForEach-Object { "$_" }) }
    Set-Content -Path (Join-Path $out 'watch.txt') -Value $lines -Encoding UTF8
  } catch { Set-Content -Path (Join-Path $out 'watch.err') -Value "$_" }
  Start-Sleep 120
}
