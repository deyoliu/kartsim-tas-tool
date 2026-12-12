"""Run tools/race-opt.mjs workers in parallel (no windows) and merge their results.

  python tools/run_race_opt.py --name r1 --workers 6 --minutes 1440
  python tools/run_race_opt.py --name local --workers 4 --minutes 10 --seed runs/demo/ref.frames.json

Output in runs/race-opt/<name>/:
  best.frames.json   per-frame actions of the best verified race (tools/demo.py record --actions ... --frames 1)
  best.json          its score (frames, collisions, metres past the line) and which worker found it
  improvements.tsv   every verified improvement from every worker, by time
  w<N>.json/.tsv/.log/.err   per worker: its best, its improvements, status log (rotated at 2 MB), crash output

Rerunning with the same name resumes from best.frames.json. Workers exchange bests through the
w<N>.json files (each worker writes only its own); this script is the only writer of the merged files.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LAB = ROOT.parent / "external" / "KartSim" / "kart-ai-lab"
NODE = str(ROOT.parent / "bin" / "node.exe") if (ROOT.parent / "bin" / "node.exe").exists() else "node"
NO_WINDOW = 0x08000000 if os.name == "nt" else 0


def score_key(s: dict) -> tuple:
    return (s["frames"], s["collisions"], -s["tie"])


def write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def read_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None  # missing, or caught between a worker's write and rename


def merge(out: Path, current: dict | None) -> dict | None:
    """Pick the best worker result; rewrite best.* and improvements.tsv when they change."""
    best = current
    for f in sorted(out.glob("w*.json")):
        w = read_json(f)
        if w and w.get("score") and (best is None or score_key(w["score"]) < score_key(best["score"])):
            best = w
    if best is not None and best is not current:
        write_atomic(out / "best.frames.json", json.dumps(best["frames"]))
        meta = {k: v for k, v in best.items() if k not in ("frames", "summary")}
        meta["race_seconds"] = round(best["score"]["frames"] * 0.016, 3)
        write_atomic(out / "best.json", json.dumps(meta, indent=1))
    rows, header = [], None
    for f in sorted(out.glob("w*.tsv")):
        lines = f.read_text(encoding="utf-8").splitlines()
        if lines:
            header = lines[0]
            rows += [line for line in lines[1:] if line.count("\t") == header.count("\t")]
    if header:
        text = "\n".join([header, *sorted(rows)]) + "\n"
        old = out / "improvements.tsv"
        if not old.exists() or old.read_text(encoding="utf-8") != text:
            write_atomic(old, text)
    return best


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--name", required=True)
    p.add_argument("--workers", type=int, default=max(1, (os.cpu_count() or 2) // 2), help="default: physical cores")
    p.add_argument("--minutes", type=float, default=10)
    p.add_argument("--seed", default="runs/demo/ref.frames.json", help="start sequence when the run has no best yet")
    p.add_argument("--snap-every", type=int, default=16, help="0 = no snapshots (every candidate races from GO)")
    p.add_argument("--lag-frames", type=int, default=30)
    a = p.parse_args()

    out = ROOT / "runs" / "race-opt" / a.name
    out.mkdir(parents=True, exist_ok=True)
    seed = out / "best.frames.json" if (out / "best.frames.json").exists() else (ROOT / a.seed).resolve()
    print(f"{out}: {a.workers} workers, {a.minutes} min, seed {seed}", flush=True)

    jobs = []
    for i in range(a.workers):
        err = open(out / f"w{i}.err", "w", encoding="utf-8")
        jobs.append(subprocess.Popen(
            [NODE, "--import", "./src/bootstrap.mjs", str(ROOT / "tools" / "race-opt.mjs"),
             "--seed", str(seed), "--out", str(out), "--worker", str(i), "--minutes", str(a.minutes),
             "--rng", str(int.from_bytes(os.urandom(4), "little") or 1),
             "--snap-every", str(a.snap_every), "--lag-frames", str(a.lag_frames)],
            cwd=LAB, stdout=subprocess.DEVNULL, stderr=err, creationflags=NO_WINDOW))
    best = None
    try:
        while any(j.poll() is None for j in jobs):
            time.sleep(15)
            before = best
            best = merge(out, best)
            if best is not None and best is not before:
                s = best["score"]
                print(f"{time.strftime('%H:%M:%S')} best {s['frames'] * 0.016:.3f} s ({s['frames']} f) "
                      f"collisions {s['collisions']} past line {s['tie']:.3f} m  worker {best['worker']}", flush=True)
    except KeyboardInterrupt:
        for j in jobs:
            j.terminate()
    best = merge(out, best)
    failed = [i for i, j in enumerate(jobs) if j.wait() != 0]
    for i in range(a.workers):
        w = read_json(out / f"w{i}.json") or {}
        if w.get("summary"):
            s = w["summary"]
            print(f"worker {i}: {s['evals']} evals, {s['evalsPerHour']}/h, {s['framesPerEval']} frames/eval, "
                  f"ties {s['ties']} (converged {s['converged']}), rejects {s['rejects']}")
    for i in failed:
        print(f"worker {i} failed:\n" + (out / f"w{i}.err").read_text(encoding="utf-8")[-2000:], file=sys.stderr)
    if best:
        print(f"best {best['score']['frames'] * 0.016:.3f} s -> {out / 'best.frames.json'}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
