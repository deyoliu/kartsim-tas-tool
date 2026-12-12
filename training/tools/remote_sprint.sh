#!/usr/bin/env bash
# Sprint progress on the secondary: for each run, steps and last-300 episodes' mean/best
# distance (progress x 2-lap course length) and mean 小噴 count. Copies episodes.csv to runs/<run>/.
#   bash tools/remote_sprint.sh sprint-fresh sprint-init
set -euo pipefail
HOST="${HOST:-kart-secondary}"
cd "$(dirname "$0")/.."
for run in "$@"; do
  mkdir -p "runs/$run"
  scp -q "$HOST:D:/side-project/kartrider-tas-tool/training/runs/$run/episodes.csv" "runs/$run/episodes.csv"
  .venv/Scripts/python -c "
import csv, sys
rows = list(csv.DictReader(open('runs/$run/episodes.csv', encoding='utf-8')))[-300:]
if not rows: sys.exit(print('$run: no episodes yet'))
m = [float(r['progress']) * 7543 for r in rows]; s = [int(r['small_boosts']) for r in rows]
print(f'$run steps {int(rows[-1][\"timesteps\"]):,} mean {sum(m)/len(m):.0f} m best {max(m):.0f} m small {sum(s)/len(s):.1f}')"
done
