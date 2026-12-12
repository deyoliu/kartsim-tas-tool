# The acceptance runs of TAS repo #28, one track after another on this machine's training service: each track from scratch with the
# service's start settings, -Hours of training each, then one row of what its best race is (time, wall hits, throttle released, drift).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File training\tools\wall-acceptance.ps1 -Tracks village_I04,desert_I01 [-Kart 1587] [-Hours 2]
#       [-Then forest_I04:1634]     what to train once the list is done (track:kart, resumed), so the machine is not left idle
#
# Output in training\runs\wall-acceptance\: results.csv (one row per track, appended) and log.txt (one line a minute at most 2 MB, then it starts over).
# It never stops a training it did not start: if the service shows another combination than the one it started (someone picked a track
# in the tool), it writes that and ends. A file named STOP in the output folder ends it after the current poll; the training it started is stopped.
# A track that already has a training branch for the kart is skipped (it would not be from scratch), unless it is named in -Resume: a run
# of this script that something interrupted is then continued to -Hours (the row's first_clean_best_s then counts from the resume).
# A training that fails by itself is started again, at most 3 times a track; the log says each time.
param([Parameter(Mandatory)][string[]]$Tracks, [int]$Kart = 1587, [double]$Hours = 2, [string]$Then = '', [string[]]$Resume = @(), [int]$Port = 8805)
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$Tracks = @($Tracks | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$Resume = @($Resume | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$out = Join-Path (Split-Path $PSScriptRoot) 'runs\wall-acceptance'
New-Item -ItemType Directory -Force $out | Out-Null
$log = Join-Path $out 'log.txt'; $csv = Join-Path $out 'results.csv'; $stopFile = Join-Path $out 'STOP'
$api = "http://127.0.0.1:$Port/api/train"; $origin = @{ Origin = "http://127.0.0.1:$Port" }

function Say([string]$text) {
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 2MB) { Remove-Item $log }
  Add-Content $log "$(Get-Date -Format 'MM-dd HH:mm:ss') $text" -Encoding UTF8
}
function State { Invoke-RestMethod "$api/state" -TimeoutSec 20 }
function Post([string]$path, $body) {
  Invoke-RestMethod "$api/$path" -Method Post -Body ([Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress))) -ContentType 'application/json' -Headers $origin -TimeoutSec 30 | Out-Null
}
function Stop-Mine([string]$track) {
  $a = (State).active
  if ($a -and $a.track -eq $track -and $a.kart -eq $Kart -and $a.status -in 'running', 'starting') {
    Post 'stop' @{}
    for ($i = 0; $i -lt 60; $i++) { Start-Sleep 3; if ((State).active.status -notin 'running', 'starting', 'stopping') { break } }
  }
}
if (-not (Test-Path $csv)) { Set-Content $csv 'finished_at,track,kart,trained_s,best_ms,wall_hits,throttle_off_share,drift_share,down_frames,first_clean_best_s,note' -Encoding UTF8 }
Remove-Item $stopFile -ErrorAction SilentlyContinue
Say "start: $($Tracks -join ', ') with kart $Kart, $Hours h each"

$ended = ''
foreach ($track in $Tracks) {
  $s = State
  $had = $s.combos | Where-Object { $_.track -eq $track -and $_.kart -eq $Kart }
  if ($had -and -not ($Resume -contains $track -and $had.branches -eq 1)) {
    Say "$track~$Kart already has a training branch: skipped"
    Add-Content $csv "$(Get-Date -Format s),$track,$Kart,,,,,,,,skipped: already trained" -Encoding UTF8
    continue
  }
  try { Post 'start' @{ track = $track; kart = $Kart } }
  catch {
    Say "$track~$Kart could not start: $($_.ErrorDetails.Message)"
    Add-Content $csv "$(Get-Date -Format s),$track,$Kart,,,,,,,,could not start" -Encoding UTF8
    continue
  }
  $resumed = if ($had) { "resumed at $($had.trainedSeconds) s" } else { '' }; $note = $resumed
  Say "$track~$Kart $(if ($had) { $note } else { 'started' })"
  $firstClean = ''; $a = $null; $restarts = 0
  while ($true) {
    Start-Sleep 60
    if (Test-Path $stopFile) { $ended = 'STOP file'; break }
    try { $a = (State).active } catch { Say "the service did not answer: $($_.Exception.Message)"; continue }
    if (-not $a -or $a.track -ne $track -or $a.kart -ne $Kart) { $ended = "the service shows $($a.track)~$($a.kart), not $track~$Kart"; break }
    if ($a.status -notin 'running', 'starting') {
      $why = "$track~$Kart is $($a.status) ($($a.error))"
      if ($a.status -ne 'failed' -or $restarts -ge 3) { $ended = $why; break }  # stopped: someone stopped it in the tool
      $restarts++
      try { Post 'start' @{ track = $track; kart = $Kart }; Say "${why}: started again, $restarts of 3"; $note = "$resumed restarted $restarts".Trim() } catch { $ended = "$why and could not start again"; break }
      continue
    }
    if (-not $firstClean -and $a.best -and $a.best.collisions -eq 0) { $firstClean = $a.trainedSeconds }
    Say "$track~$Kart trained $($a.trainedSeconds) s, $($a.stepsPerSecond) steps/s, best $($a.best.timeMs) ms, $($a.best.collisions) wall hits, throttle off $($a.best.throttleOffShare), drift $($a.best.driftShare)"
    if ($a.trainedSeconds -ge $Hours * 3600) { break }
  }
  if ($a -and $a.track -eq $track -and $a.kart -eq $Kart) {
    $b = $a.best
    Add-Content $csv "$(Get-Date -Format s),$track,$Kart,$($a.trainedSeconds),$($b.timeMs),$($b.collisions),$($b.throttleOffShare),$($b.driftShare),$($b.downFrames),$firstClean,$("$note $ended".Trim())" -Encoding UTF8
  }
  if ($ended -and $ended -notlike 'STOP*') { Say "ended: $ended"; exit 1 }
  Stop-Mine $track
  if ($ended) { Say 'ended: STOP file'; exit 0 }
}
if ($Then) {
  $t, $k = $Then -split ':'
  try { Post 'start' @{ track = $t; kart = [int]$k }; Say "list done; training $Then again" } catch { Say "list done; $Then could not start: $($_.ErrorDetails.Message)" }
} else { Say 'list done' }
