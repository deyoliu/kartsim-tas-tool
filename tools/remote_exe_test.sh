#!/usr/bin/env bash
# Run an exe test on the secondary machine, never on this one (the owner works here): copies the exe and the test tools,
# pauses the training there (tools/training-pause.ps1), runs `node <args>` in the logged-on desktop session through the
# scheduled task KartExeTest (tools/register-exe-test-task.ps1: WebView2 needs a desktop; SSH and WMI sessions have none), prints its output and always
# resumes the training. Exit code: the test's.
#   bash tools/remote_exe_test.sh [--mirror] [--fetch <remote dir under the project>] <node args...>
#   bash tools/remote_exe_test.sh tools/tas-exe-smoke.mjs --no-system-node --pages
#   bash tools/remote_exe_test.sh --fetch runs/bench tools/tas-bench.mjs --exe TAS工具.exe --runs 3
# --mirror also copies external/KartSim/mirror (the game's resources, ~740 MB; once, or after new LFS pulls).
set -euo pipefail
HOST="${HOST:-kart-secondary}"
REMOTE='D:/side-project/kartrider-tas-tool'
WIN='D:\side-project\kartrider-tas-tool'
cd "$(dirname "$0")/.."
MIRROR=0; FETCH=()
while [ $# -gt 0 ]; do case "$1" in --mirror) MIRROR=1; shift ;; --fetch) FETCH+=("$2"); shift 2 ;; *) break ;; esac; done
[ $# -gt 0 ] || { echo "usage: $0 [--mirror] [--fetch dir] <node args...>" >&2; exit 2; }

rps() { ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -EncodedCommand $(printf '%s' "\$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $1" | iconv -f utf-8 -t utf-16le | base64 -w0)" 2>&1 | grep -v '^#< CLIXML\|^<Objs' || true; }

# Files the exe and the tests read. runs/demo is not synced by deploy_secondary.sh.
tar -cf - tools kart-core/data/vehicles.json runs/demo/desert-117344.frames.json \
  | ssh "$HOST" "tar -xf - -C $REMOTE"
# The remote tar reads file names as cp950: send the exe under an ASCII name and name it there (工 U+5DE5, 具 U+5177).
scp -q TAS工具.exe "$HOST:$REMOTE/bin/tas-tool.exe.new"
rps "Move-Item -Force '$WIN\\bin\\tas-tool.exe.new' ('$WIN\\TAS' + [char]0x5DE5 + [char]0x5177 + '.exe')" >/dev/null
[ "$MIRROR" = 1 ] && tar -cf - external/KartSim/mirror | ssh "$HOST" "tar -xf - -C $REMOTE"
if [ -z "$(rps "Test-Path '$WIN\\bin\\playwright-core\\package.json'" | grep True)" ]; then
  PW="${PLAYWRIGHT_CORE:-/d/side-project/bnb-web/node_modules/playwright-core}"
  tar -cf - -C "$(dirname "$PW")" "$(basename "$PW")" | ssh "$HOST" "tar -xf - -C $REMOTE/bin"
fi

# The command, hidden (wscript), in the desktop session. The task is registered once.
# Each argument in double quotes: cmd reads | & < > ^ outside quotes (a --skip regex with | became a pipe). " and %
# do not pass through cmd safely, so they are refused.
ARGS=''
for a in "$@"; do case "$a" in *'"'*|*%*) echo "argument with \" or %: $a" >&2; exit 2 ;; esac; ARGS+="\"$a\" "; done
mkdir -p runs/exe-test
{ printf '@echo off\r\nchcp 65001 >nul\r\ncd /d %s\r\nset PLAYWRIGHT_CORE=%s\\bin\\playwright-core\r\n' "$WIN" "$WIN"
  printf 'bin\\node.exe %s > runs\\exe-test\\out.log 2>&1\r\necho %%errorlevel%% > runs\\exe-test\\done\r\n' "$ARGS"; } > runs/exe-test/run.cmd
printf 'CreateObject("WScript.Shell").Run "cmd /c ""%s\\runs\\exe-test\\run.cmd""", 0, False\r\n' "$WIN" > runs/exe-test/run.vbs
rps "New-Item -ItemType Directory -Force '$WIN\\runs\\exe-test' | Out-Null; Remove-Item '$WIN\\runs\\exe-test\\done','$WIN\\runs\\exe-test\\out.log' -ErrorAction SilentlyContinue" >/dev/null
scp -q runs/exe-test/run.cmd runs/exe-test/run.vbs "$HOST:$REMOTE/runs/exe-test/"
rps "powershell -NoProfile -ExecutionPolicy Bypass -File '$WIN\tools\register-exe-test-task.ps1'"

trap 'rps "powershell -NoProfile -ExecutionPolicy Bypass -File \"$WIN\\tools\\training-pause.ps1\" -Resume"' EXIT
rps "powershell -NoProfile -ExecutionPolicy Bypass -File '$WIN\\tools\\training-pause.ps1' -Pause"
rps "schtasks /run /tn KartExeTest" >/dev/null # Start-ScheduledTask over SSH does not start it
echo "running on $HOST: node $*"
until [ -n "$(rps "Test-Path '$WIN\\runs\\exe-test\\done'" | grep True)" ]; do sleep 10; done
scp -q "$HOST:$REMOTE/runs/exe-test/out.log" runs/exe-test/out.log
cat runs/exe-test/out.log
for d in "${FETCH[@]}"; do mkdir -p "$(dirname "$d")"; scp -q -r "$HOST:$REMOTE/$d" "$(dirname "$d")/"; done
code=$(rps "(Get-Content '$WIN\\runs\\exe-test\\done').Trim()" | tr -dc '0-9')
exit "${code:-1}"
