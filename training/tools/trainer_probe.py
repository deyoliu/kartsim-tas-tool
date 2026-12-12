"""Does the official trainer accept this track and kart, and start training on them? (issue #24, the `trainer` check of a track.)
  pass          progress.csv got its first row: the trainer loaded the track, ran rounds and trained on it
  fail          the trainer ended before that: its last lines say why ("cannot be trained on as it is" is the upstream refusal, "equal progress is not possible" the fork rule of the patched copy)
  inconclusive  nothing within --timeout seconds: not a verdict, the row stays unverified with a note
  python tools/trainer_probe.py --track forest_R02 --kart 1587 [--timeout 300] [--min-free-mb 3500]
Prints one JSON line: { "result": pass|fail|inconclusive|skipped, "seconds", "rows", "decisions", "reason" }. Exit code 0 for pass.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kt_service import winproc  # noqa: E402
from kt_service.core import START_RECIPE  # noqa: E402
from kt_service.model import Branch, Selection, Settings  # noqa: E402
from kt_service.trainer import TrainerProc, load_setup, read_progress, segment_command, segment_env  # noqa: E402

# What the trainer prints when it refuses a track outright: upstream's own check, and the patched copy's fork rule (a fork whose main way
# has no length of its own, xyy_R02; kt-repress-setup.py patch_forks).
REFUSALS = ("cannot be trained on as it is", "equal progress is not possible")
PROBE_RECIPE = {"--gauge-reward": START_RECIPE["--gauge-reward"]}  # only the gauge reward of the service's start recipe, as before the wall costs joined it


def probe(track: str, kart: int, timeout: float, min_free_mb: int) -> dict:
    setup = load_setup()
    missing = setup.missing()
    if missing:
        return {"result": "skipped", "reason": f"no trainer on this computer ({', '.join(missing)})"}
    used, total = winproc.memory_mb()
    if total and total - used < min_free_mb:
        return {"result": "skipped", "reason": f"only {total - used} MB of memory free, {min_free_mb} MB needed"}
    name = f"probe-{track}-{kart}"
    segdir = setup.runs / name
    shutil.rmtree(segdir, ignore_errors=True)
    branch = Branch(id="b1", name="probe", track=track, kart=kart, parent=None, forkedAtSeconds=0, createdAt=time.time(), rewards=dict(PROBE_RECIPE), recipe="fixed")
    sel = Selection(track, kart, "b1")
    settings = Settings(cpu="half")
    with mock.patch.dict(os.environ, {"KT_TOOL_WORKERS": "1", "KT_TOOL_ENVS": "2"}):  # worker_count reads these while the command is built
        cmd = segment_command(setup, sel, branch, name, settings, None)
    env = segment_env(setup, segdir, branch)
    lines: list[str] = []
    proc = TrainerProc.spawn(cmd, setup.rl, env, lines.append)
    began = time.time()
    try:
        while time.time() - began < timeout:
            time.sleep(2)
            progress = read_progress(segdir)
            if progress.rows:
                return {"result": "pass", "seconds": round(time.time() - began), "rows": progress.rows, "decisions": progress.decisions}
            if not proc.alive():
                text = " | ".join(list(proc.tail)[-6:])
                refused = any(text in line for line in proc.tail for text in REFUSALS)
                return {"result": "fail", "seconds": round(time.time() - began), "refused": refused, "reason": text[-400:]}
        return {"result": "inconclusive", "seconds": round(time.time() - began), "reason": f"no training round within {int(timeout)} s: " + " | ".join(list(proc.tail)[-3:])[-300:]}
    finally:
        proc.kill()
        time.sleep(1)
        shutil.rmtree(segdir, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--track", required=True)
    parser.add_argument("--kart", type=int, required=True)
    parser.add_argument("--timeout", type=float, default=300)
    parser.add_argument("--min-free-mb", type=int, default=3500)
    args = parser.parse_args()
    out = probe(args.track, args.kart, args.timeout, args.min_free_mb)
    print(json.dumps(out, ensure_ascii=False), flush=True)
    return 0 if out["result"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
