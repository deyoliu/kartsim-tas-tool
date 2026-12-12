"""TAS repo #12 comparison, AI arm: practise one segment for a fixed wall-clock budget and keep the fastest whole race.

Round after round, train.py continues the base model on the segment (episodes start on the key file's real state at
--from and end where those keys are at --to), then tools/segment_eval.py races the round's latest and fastest model on
the segment with the base model driving the rest of the race. The fastest finished race is written as a TAS .frames.json.
Evaluation time counts against the budget, as it would in use.

  python tools/segment_race.py --keys runs/demo/desert-117344.frames.json --from 1574 --to 1784 \
      --base-model runs/desert-v10c/latest.zip --minutes 60 --name seg-5
"""
import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NO_WINDOW = 0x08000000  # CREATE_NO_WINDOW


def run(args: list[str]) -> str:
    out = subprocess.run([sys.executable, *args], cwd=ROOT, capture_output=True, text=True, encoding="utf-8",
                         errors="replace", creationflags=NO_WINDOW, env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    if out.returncode:
        raise RuntimeError(f"{args[0]} failed:\n{out.stderr[-3000:]}")
    return out.stdout


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--keys", type=Path, required=True)
    p.add_argument("--from", dest="start", type=int, required=True)
    p.add_argument("--to", dest="end", type=int, required=True)
    p.add_argument("--base-model", type=Path, required=True, help="the model that drives the rest of the race; training starts from it")
    p.add_argument("--minutes", type=float, default=60)
    p.add_argument("--round-minutes", type=float, default=10)
    p.add_argument("--name", required=True)
    p.add_argument("--procs", type=int, default=8)
    p.add_argument("--envs-per-proc", type=int, default=8)
    p.add_argument("--track", default="desert_R01")
    p.add_argument("--vehicle", type=int, default=1587)
    p.add_argument("--laps", type=int, default=2)
    a = p.parse_args()

    base_config = json.loads((a.base_model.parent / "config.json").read_text(encoding="utf-8"))
    run_dir = ROOT / "runs" / a.name
    flags = ["--track", a.track, "--vehicle", str(a.vehicle), "--laps", str(a.laps), "--controls", "keyboard",
             "--frames", str(base_config.get("frames", 2)), "--procs", str(a.procs), "--envs-per-proc", str(a.envs_per_proc),
             "--segment-keys", str(a.keys), "--segment-from", str(a.start), "--segment-to", str(a.end),
             "--eval-every", "100000", "--steps", str(10**10), "--name", a.name]
    for key, flag in (("collisionPenalty", "--collision-penalty"), ("timeCost", "--time-cost")):
        if key in base_config:
            flags += [flag, str(base_config[key])]
    flags += ["--hold-throttle"] if base_config.get("holdThrottle") else []
    flags += ["--guard-repress"] if base_config.get("guardRepress") else []

    started, rounds, best = time.monotonic(), [], None
    left = lambda: a.minutes * 60 - (time.monotonic() - started)  # noqa: E731
    while left() > 60:
        resume = run_dir / "latest.zip" if rounds else a.base_model
        minutes = min(a.round_minutes, (left() - 60) / 60)
        if minutes < 1:
            break
        run(["train.py", *flags, "--resume", str(resume), "--minutes", f"{minutes:.2f}"])
        tried = []
        for model in ("latest.zip", "fastest_model.zip"):
            if not (run_dir / model).exists():
                continue
            out = run_dir / f"race-{len(rounds)}-{model.split('.')[0]}.frames.json"
            r = json.loads(run(["tools/segment_eval.py", "--keys", str(a.keys), "--from", str(a.start), "--to", str(a.end),
                                "--segment-model", str(run_dir / model), "--tail-model", str(a.base_model), "--out", str(out),
                                "--track", a.track, "--vehicle", str(a.vehicle), "--laps", str(a.laps)]).strip().splitlines()[-1])
            tried.append({"model": model, **r})
            if r["completed"] and (best is None or r["frames"] < best["frames"]):
                best = {"model": model, "round": len(rounds), **r}
        rounds.append({"minutes": round(minutes, 2), "elapsed": round(time.monotonic() - started), "races": tried})
        print(json.dumps(rounds[-1]), flush=True)
    summary = {"segment": [a.start, a.end], "minutes": a.minutes, "rounds": rounds, "best": best,
               "elapsed": round(time.monotonic() - started)}
    (run_dir / "segment-race.json").write_text(json.dumps(summary, indent=1), encoding="utf-8")
    print(json.dumps({"best": best, "elapsed": summary["elapsed"]}))


if __name__ == "__main__":
    main()
