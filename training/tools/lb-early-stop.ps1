# Secondary only. Ends stage LB early (owner 2026-12-08: "above 90% it can stop early"): every 2 minutes, the share of the official-start passes that drove into corner B's
# zone in the last -WindowMinutes and left it without a wall hit (train-zone.csv); at -Share or more over at least -MinPasses passes it writes the step's STOP file, the trainer
# saves and ends, and the chain goes on with the next stage. The clean passes must also be fast (mean seconds in the zone <= -MaxSeconds: slowing to a crawl is not a pass). Ends by itself when the trainer is gone. Log: runs\kt-desert\lb-early-stop.log. Start it detached:
#   Invoke-CimMethod Win32_Process Create with "powershell -NoProfile -ExecutionPolicy Bypass -File tools\lb-early-stop.ps1"
param([string]$Run = 'kt-lb', [double]$Share = 0.9, [double]$MaxSeconds = 9.5, [int]$WindowMinutes = 10, [int]$MinPasses = 300,
      [string]$Rl = 'D:\side-project\kart-train-baseline\kart-train\webclone-repress\rl\runs', [string]$Log = 'D:\side-project\kartrider-tas-tool\training\runs\kt-desert\lb-early-stop.log')
$dir = Join-Path $Rl $Run
function Say($m) { Add-Content -Path $Log -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 }
function Training { @(Get-CimInstance Win32_Process | ? { $_.Name -eq 'python.exe' -and $_.CommandLine -match 'train\.py' -and $_.CommandLine -match ('--name ' + $Run + '(\s|$)') }).Count -gt 0 }
Say "watching ${Run}: STOP at $Share clean and a clean pass in $MaxSeconds s or less, over $WindowMinutes min ($MinPasses passes or more)"
while (Training) {
  $since = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - 60 * $WindowMinutes
  $passes = @(Import-Csv (Join-Path $dir 'train-zone.csv') | ? { $_.kind -eq 'official' -and $_.entered -eq '1' -and $_.result -ne 'back' -and [double]$_.wall_epoch -ge $since })
  $clean = @($passes | ? { $_.result -eq 'clean' }).Count
  $now = if ($passes.Count) { $clean / $passes.Count } else { 0 }
  $seconds = if ($clean) { ($passes | ? { $_.result -eq 'clean' } | % { [double]$_.zone_s } | Measure-Object -Average).Average } else { 99 }
  Say ("{0:N1}% clean of {1} passes, a clean pass takes {2:N2} s" -f (100 * $now), $passes.Count, $seconds)
  if ($passes.Count -ge $MinPasses -and $now -ge $Share -and $seconds -le $MaxSeconds) { Set-Content (Join-Path $dir 'STOP') 'x'; Say 'wrote STOP'; break }
  Start-Sleep 120
}
Say 'done'
