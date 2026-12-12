#!/usr/bin/env bash
# Start the upstream-trainer baseline chain on the secondary, detached (survives the SSH session): WMI Win32_Process.Create,
# no window. Also starts the watchdog that resumes the frozen PPO run if the chain dies or its deadline passes.
#   bash tools/kt-start.sh [kt-chain.ps1 args...]      e.g. -Smoke -Out kt-smoke   |   (none) = the full 1+2 h chain
#   SCRIPT=kt-repress-chain.ps1 bash tools/kt-start.sh [args...]   the re-press trainer's chain (tools/kt-repress-chain.ps1)
set -euo pipefail
HOST="${HOST:-kart-secondary}"
SCRIPT="${SCRIPT:-kt-chain.ps1}"
PPO='D:\side-project\kartrider-tas-tool\training'
ARGS=""
for a in "$@"; do case "$a" in *' '*) ARGS+="\"$a\" " ;; *) ARGS+="$a " ;; esac; done
PS="\$ProgressPreference='SilentlyContinue'
\$base = 'powershell -NoProfile -ExecutionPolicy Bypass -File $PPO\tools\\$SCRIPT'
\$c = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=(\$base + ' $ARGS'); CurrentDirectory='$PPO'}
'chain pid=' + \$c.ProcessId + ' rc=' + \$c.ReturnValue
\$w = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=(\$base + ' -Watch -ChainPid ' + \$c.ProcessId + ' $ARGS'); CurrentDirectory='$PPO'}
'watchdog pid=' + \$w.ProcessId + ' rc=' + \$w.ReturnValue"
ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -EncodedCommand $(printf '%s' "$PS" | iconv -f utf-8 -t utf-16le | base64 -w0)" 2>&1 | grep -v '^#< CLIXML\|^<Objs'
