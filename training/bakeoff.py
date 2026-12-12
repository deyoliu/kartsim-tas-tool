"""Pick the best kart by actually training PPO on each candidate and racing the results.

  .venv/Scripts/python bakeoff.py --karts 1587 1564 1634 1621 --tracks village_R01 --laps 2 --steps 12000000 --controls keyboard

For every (track, kart) it runs train.py into runs/bakeoff-<track>-<kart>-<controls>/ (skipped when
that run already finished, so an interrupted bake-off resumes), then races the best
model from three start offsets. Results go to docs/kart-bakeoff-<controls>.csv and are printed.
"""
from __future__ import annotations

import argparse
import csv
import json
import subprocess
import sys
from pathlib import Path
from statistics import median

from stable_baselines3 import PPO

from evaluate import run_episode
from kart_rl import KartEnv
from kart_rl.names import kart_names

ROOT = Path(__file__).resolve().parent
OFFSETS = (-0.4, 0.0, 0.4)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--karts", type=int, nargs="+", default=[1587, 1564, 1634, 1621])
    p.add_argument("--tracks", nargs="+", default=["village_R01", "forest_R02"])
    p.add_argument("--steps", type=int, default=3_000_000)
    p.add_argument("--laps", type=int, default=1)
    p.add_argument("--procs", type=int, default=8)
    p.add_argument("--envs-per-proc", type=int, default=8)
    p.add_argument("--controls", default="keyboard", choices=["legacy", "keyboard"])
    p.add_argument("--frames", type=int, default=2)
    p.add_argument("--gamma", type=float, default=0.997)
    a = p.parse_args()
    title = kart_names()

    rows = []
    for track in a.tracks:
        for kart in a.karts:
            name = f"bakeoff-{track}-{kart}-{a.controls}"
            run = ROOT / "runs" / name
            if not (run / "done").exists():
                print(f"== training {name} ({title.get(kart, kart)})", flush=True)
                subprocess.run([sys.executable, "train.py", "--track", track, "--vehicle", str(kart),
                                "--laps", str(a.laps), "--steps", str(a.steps), "--procs", str(a.procs), "--envs-per-proc", str(a.envs_per_proc),
                                "--controls", a.controls, "--frames", str(a.frames), "--gamma", str(a.gamma),
                                "--name", name], cwd=ROOT, check=True)
                (run / "done").write_text("ok", encoding="utf-8")
            best = run / "best_model.zip"
            model = PPO.load(best if best.exists() else run / "latest.zip", device="cpu")
            env = KartEnv(**json.loads((run / "config.json").read_text(encoding="utf-8")))
            try:
                results = [run_episode(model, env, off) for off in OFFSETS]
            finally:
                env.close()
            times = [r["timeMs"] / 1000 for r in results if r["completed"]]
            rows.append({"track": track, "kart": kart, "name": title.get(kart, ""), "controls": a.controls,
                         "finished": f"{len(times)}/{len(OFFSETS)}",
                         "median_s": round(median(times), 3) if times else "",
                         "best_s": round(min(times), 3) if times else "",
                         "collisions": "/".join(str(r["collisions"]) for r in results)})
            print(rows[-1], flush=True)

    out = ROOT / "docs" / f"kart-bakeoff-{a.controls}.csv"
    with open(out, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    print(f"\nwritten {out}")
    for track in a.tracks:
        ranked = sorted((r for r in rows if r["track"] == track and r["median_s"] != ""), key=lambda r: r["median_s"])
        print(f"\n{track}:")
        for r in ranked:
            print(f"  {r['median_s']:>8}s  {r['kart']} {r['name']}  finished {r['finished']}  collisions {r['collisions']}")


if __name__ == "__main__":
    main()
