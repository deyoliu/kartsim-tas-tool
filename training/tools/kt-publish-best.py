"""Publish a verified key file as a run's best race for the panel's game view (runs/<run>/best.frames.json + best.json).

The files are what kart_rl/best_record.py writes for a PPO run (frames first, best.json last: it means "frames ready").
kt-feed.py then shows this race as the run's best. Verify the keys first (TAS repo: kart-core race-run, tas-verify).

  python tools/kt-publish-best.py <keys.frames.json> --time-ms 119216 [--run kt-desert] [--timesteps N] [--note TEXT]
"""
import argparse
import json
import os
import time
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("frames", type=Path)
ap.add_argument("--time-ms", type=int, required=True, help="finish frame * 16 ms, as race-run reports it")
ap.add_argument("--run", default="kt-desert")
ap.add_argument("--timesteps", type=int, default=0)
ap.add_argument("--collisions", type=int, default=None)
ap.add_argument("--note", default="")
args = ap.parse_args()

frames = json.loads(args.frames.read_text("utf-8"))
out = Path(__file__).resolve().parent.parent / "runs" / args.run
out.mkdir(parents=True, exist_ok=True)


def atomic(path, text):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


atomic(out / "best.frames.json", json.dumps(frames, separators=(",", ":")))
atomic(out / "best.json", json.dumps({
    "timeMs": args.time_ms, "offset": 0, "timesteps": args.timesteps, "frames": len(frames), "frameMs": 16,
    "track": "desert_R01", "vehicle": 1587, "laps": 2, "collisions": args.collisions,
    "source": "kart-train export (TAS-exact start and key order)", "note": args.note, "updated": int(time.time() * 1000)}))
print(f"published {len(frames)} frames, {args.time_ms / 1000:.3f} s -> {out}")
