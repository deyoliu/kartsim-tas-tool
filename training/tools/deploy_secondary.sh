#!/usr/bin/env bash
# Sync the tracked files to the secondary machine, which has no git: a git archive, unpacked over the repo there.
# What git does not track stays as it is there: external/KartSim (tools/remote_exe_test.sh --mirror sends the game's
# resources), training/runs, training/.venv, bin/node.exe, built exes. A file deleted here is not deleted there.
#   bash training/tools/deploy_secondary.sh [tree-ish, default HEAD]
# The status table (training/catalog.json) is written there by the verifier. When the copy there differs from the one being
# deployed it is left alone and the line printed says how to bring it back; FORCE_TABLE=1 sends the repo's copy anyway.
set -euo pipefail
HOST="${HOST:-kart-secondary}"
REMOTE='D:/side-project/kartrider-tas-tool'
REF="${1:-HEAD}"
TABLE='training/catalog.json'
cd "$(dirname "$0")/../.."
keep=''
theirs="$(mktemp)"
if [ -z "${FORCE_TABLE:-}" ] && scp -q -o BatchMode=yes "$HOST:$REMOTE/$TABLE" "$theirs" 2>/dev/null \
  && [ "$(tr -d '\r' < "$theirs" | sha256sum)" != "$(git show "$REF:$TABLE" | tr -d '\r' | sha256sum)" ]; then
  keep="--exclude $TABLE"
  echo "kept $HOST's $TABLE (the verifier's results there are not in $REF); bring it back with: scp $HOST:$REMOTE/$TABLE $TABLE"
fi
rm -f "$theirs"
# The .bat files have Chinese names and the secondary's tar reads names as cp950.
git archive --format=tar "$REF" | ssh -o BatchMode=yes "$HOST" "tar -xf - -C $REMOTE --exclude *.bat $keep"
echo "synced $REF to $HOST:$REMOTE"
