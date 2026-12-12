#!/usr/bin/env bash
# Start a long job on the secondary machine that survives the SSH session ending.
# OpenSSH on Windows kills a session's child processes on disconnect, so the job is
# created through WMI (Win32_Process.Create): detached, no window. Output goes to
# runs/<log-name>.log on the remote.
#   bash tools/remote_start.sh <log-name> <python args...>
#   bash tools/remote_start.sh bakeoff bakeoff.py --tracks village_R01 --laps 2
set -euo pipefail
HOST="${HOST:-kart-secondary}"
REMOTE='D:\side-project\kartrider-tas-tool\training'
LOG="$1"; shift
# PYTHONIOENCODING: the remote console is cp950 and kart names include simplified Chinese (诛仙…).
CMD="cmd /c \"set PYTHONIOENCODING=utf-8&& \"$REMOTE\\.venv\\Scripts\\python.exe\" -u $* > \"$REMOTE\\runs\\$LOG.log\" 2>&1\""
PS="\$ProgressPreference='SilentlyContinue'; New-Item -ItemType Directory -Force '$REMOTE\\runs' | Out-Null; \$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${CMD//\'/\'\'}'; CurrentDirectory='$REMOTE'}; 'pid=' + \$r.ProcessId + ' rc=' + \$r.ReturnValue"
ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -EncodedCommand $(printf '%s' "$PS" | iconv -f utf-8 -t utf-16le | base64 -w0)"
