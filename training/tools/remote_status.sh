#!/usr/bin/env bash
# Show what the secondary machine is doing: training processes, CPU/RAM, and for each
# run under runs/ the latest race stats (from episodes.csv) plus the bake-off log tail.
#   bash tools/remote_status.sh
set -euo pipefail
HOST="${HOST:-kart-secondary}"
PS=$(cat <<'EOF'
$ProgressPreference = 'SilentlyContinue'
$root = 'D:\side-project\kartrider-tas-tool\training\runs'
$os = Get-CimInstance Win32_OperatingSystem
$cpu = (Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average
"CPU $cpu%  free RAM {0:N1} GB  node x{1}  python x{2}" -f ($os.FreePhysicalMemory/1MB), @(Get-Process node -EA 0).Count, @(Get-Process python -EA 0).Count
Get-ChildItem $root -Directory | Sort-Object LastWriteTime | ForEach-Object {
  $csv = Join-Path $_.FullName 'episodes.csv'
  if (-not (Test-Path $csv)) { return }
  $rows = @(Import-Csv $csv | Select-Object -Last 300)
  if (-not $rows.Count) { "{0}: no episodes yet" -f $_.Name; return }
  $fin = @($rows | Where-Object completed -eq 1)
  $times = @($fin | ForEach-Object { [double]$_.time_s })
  $best = if ($times.Count) { '{0:N2}' -f ($times | Measure-Object -Minimum).Minimum } else { '-' }
  $avg = if ($times.Count) { '{0:N2}' -f ($times | Measure-Object -Average).Average } else { '-' }
  "{0}: steps {1:N0}  last-300 finish {2}/{3}  avg {4}s  best {5}s  done={6}" -f $_.Name, [int64]$rows[-1].timesteps, $fin.Count, $rows.Count, $avg, $best, (Test-Path (Join-Path $_.FullName 'done'))
}
Get-ChildItem $root -Filter *.log | ForEach-Object { "--- $($_.Name)"; Get-Content $_.FullName -Tail 3 -Encoding UTF8 }
EOF
)
ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -EncodedCommand $(printf '%s' "$PS" | iconv -f utf-8 -t utf-16le | base64 -w0)" | grep -v '^#< CLIXML\|^<Objs'
