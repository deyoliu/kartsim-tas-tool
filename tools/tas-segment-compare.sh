#!/usr/bin/env bash
# Issue #12 comparison on the secondary: for each segment, the bruteforce (tools/tas-segment-bf.mjs, this repo) and then
# the AI segment practice (tools/segment_race.py in training/) get the same wall-clock budget on the whole
# machine, one after the other, both starting from the same keys. The job is started through WMI, detached and without
# a window, so it survives the SSH session; it appends to runs/seg-compare/log.txt there and writes runs/seg-compare/done
# at the end. Results: runs/seg-compare/bf-<n>.json here, runs/seg-<n>/segment-race.json in training/.
#   bash tools/tas-segment-compare.sh <minutes> <n:from:to>...     (segments: tools/tas-segment-bf.mjs --list)
#   bash tools/tas-segment-compare.sh 60 5:1574:1784 9:2480:3063 21:6197:6769
set -euo pipefail
HOST="${HOST:-kart-secondary}"
TAS='D:\side-project\kartrider-tas-tool'
PPO='D:\side-project\kartrider-tas-tool\training'
KEYS='runs/demo/desert-117344.frames.json'
BASE='runs/desert-v10c/latest.zip' # the model whose deterministic race those keys are (AGENTS.md)
MINUTES="$1"; shift
cd "$(dirname "$0")/.."
tar -cf - tools/tas-segment-bf.mjs | ssh -o BatchMode=yes "$HOST" "tar -xf - -C D:/side-project/kartrider-tas-tool"
LOG="$TAS\\runs\\seg-compare\\log.txt"
{
  printf 'cd /d %s\r\nset PYTHONIOENCODING=utf-8\r\n' "$TAS"
  for seg in "$@"; do
    IFS=: read -r n from to <<< "$seg"
    printf 'echo [%%date%% %%time%%] bruteforce segment %s >> %s\r\n' "$n" "$LOG"
    printf 'cd /d %s && bin\\node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-segment-bf.mjs --inputs %s --segment %s --seconds %s --workers 11 --out runs/seg-compare/bf-%s.json >> %s 2>&1\r\n' \
      "$TAS" "$KEYS" "$n" "$((MINUTES * 60))" "$n" "$LOG"
    printf 'echo [%%date%% %%time%%] AI segment %s >> %s\r\n' "$n" "$LOG"
    printf 'cd /d %s && .venv\\Scripts\\python.exe -u tools\\segment_race.py --keys %s --from %s --to %s --base-model %s --minutes %s --name seg-%s >> %s 2>&1\r\n' \
      "$PPO" "$KEYS" "$from" "$to" "$BASE" "$MINUTES" "$n" "$LOG"
  done
  printf 'echo [%%date%% %%time%%] all done >> %s\r\necho done > %s\\runs\\seg-compare\\done\r\n' "$LOG" "$TAS"
} > "${TMPDIR:-/tmp}/seg-compare.cmd"
ssh -o BatchMode=yes "$HOST" "if not exist $TAS\\runs\\seg-compare mkdir $TAS\\runs\\seg-compare"
ssh -o BatchMode=yes "$HOST" "del /q $TAS\\runs\\seg-compare\\done 2>nul & exit 0"
scp -q "${TMPDIR:-/tmp}/seg-compare.cmd" "$HOST:D:/side-project/kartrider-tas-tool/runs/seg-compare/run.cmd"
CMD="cmd /c \"$TAS\\runs\\seg-compare\\run.cmd\""
PS="\$ProgressPreference='SilentlyContinue'; \$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${CMD//\'/\'\'}'; CurrentDirectory='$TAS'}; 'pid=' + \$r.ProcessId + ' rc=' + \$r.ReturnValue"
ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -EncodedCommand $(printf '%s' "$PS" | iconv -f utf-8 -t utf-16le | base64 -w0)"
