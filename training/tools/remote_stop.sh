#!/usr/bin/env bash
# Stop a training job on the secondary machine by a word in its command line (e.g. its --name),
# then kill orphaned node.exe simulators whose parent process is gone (killing the python tree
# can leave them behind, each holding ~1 GB).
#   bash tools/remote_stop.sh <word>
set -euo pipefail
HOST="${HOST:-kart-secondary}"
PS=$(cat <<EOF2
\$ProgressPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process -Filter "name='python.exe'" | Where-Object { \$_.CommandLine -like '*$1*' } |
  ForEach-Object { "stop python \$(\$_.ProcessId)"; taskkill /PID \$_.ProcessId /T /F | Out-Null }
Start-Sleep 3
\$alive = @(Get-Process | ForEach-Object Id)
Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { \$alive -notcontains \$_.ParentProcessId } |
  ForEach-Object { "kill orphan node \$(\$_.ProcessId)"; Stop-Process -Id \$_.ProcessId -Force }
EOF2
)
ssh -o BatchMode=yes "$HOST" "powershell -NoProfile -EncodedCommand $(printf '%s' "$PS" | iconv -f utf-8 -t utf-16le | base64 -w0)" | grep -v '^#< CLIXML\|^<Objs'
