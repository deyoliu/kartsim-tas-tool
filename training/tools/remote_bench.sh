#!/usr/bin/env bash
# Short timed training runs on the secondary to find the fastest layout / PPO settings.
#   bash tools/remote_bench.sh <label> <extra train.py args...>
# Prints the per-rollout simulation time and the PPO update time from the run's log.
set -euo pipefail
LABEL="$1"; shift
HOST="${HOST:-kart-secondary}"
bash "$(dirname "$0")/remote_start.sh" "bench-$LABEL" train.py --vehicle 1587 --laps 2 --controls keyboard --frames 2 \
  --gamma 0.999 --collision-penalty 5 --steps 300000 --eval-every 1000000000 \
  --init-from runs/long-1587/latest.zip --name "bench-$LABEL" "$@" > /dev/null
sleep 20
while ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -Command \"@(Get-CimInstance Win32_Process | Where-Object { \$_.CommandLine -match 'bench-$LABEL' -and \$_.Name -eq 'python.exe' }).Count\"" | grep -qv '^0'; do sleep 15; done
ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -Command \"Select-String -Path D:\side-project\kartrider-tas-tool\training\runs\bench-$LABEL.log -Pattern 'rollout_s|update_s|  fps' | ForEach-Object { \$_.Line.Trim() }\"" | tr -s ' ' | paste -sd' ' | sed "s/^/$LABEL: /"
