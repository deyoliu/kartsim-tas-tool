"""Show a key-sequence optimisation (tools/run_race_opt.py) on the training panel.

Every minute, if runs/race-opt/<name>/best.frames.json changed, race it once in the real
environment from GO and add the race (time, path, keys) to runs/race-opt-<name>/panel.json,
which panel_server.py serves like a training run. The panel's step axis is the number of
improvements the optimiser has logged.

  python tools/race_opt_panel.py --name r1
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from kart_rl.env import KartVecEnv  # noqa: E402
from kart_rl.panel_feed import PanelFeed  # noqa: E402


def race(env: KartVecEnv, actions: list[list[int]]) -> tuple[dict, list]:
    env.reset()
    for a in actions:
        _, _, done, infos = env.step(np.array([a]))
        if done[0]:
            return infos[0]["result"], infos[0].get("trace") or []
    raise RuntimeError("the sequence ended before the race did")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--name", required=True, help="race-opt run name (runs/race-opt/<name>)")
    p.add_argument("--every", type=float, default=60.0, help="seconds between checks")
    a = p.parse_args()
    src = ROOT / "runs" / "race-opt" / a.name
    best_file, log = src / "best.frames.json", src / "improvements.tsv"
    out = ROOT / "runs" / f"race-opt-{a.name}"
    out.mkdir(parents=True, exist_ok=True)
    env = KartVecEnv(track="village_R01", vehicle=1587, laps=2, controls="keyboard", frames=1,
                     processes=1, envs_per_process=1, start_offset=0.0, trace=True)
    panel = PanelFeed(out / "panel.json", {
        "name": out.name, "track": "village_R01", "track_name": "城鎮 高速公路", "vehicle": 1587,
        "vehicle_name": "疾影迅", "laps": 2, "controls": "keyboard (key-sequence optimisation)"}, env.route)
    seen = None
    try:
        while True:
            if best_file.exists() and best_file.stat().st_mtime != seen:
                seen = best_file.stat().st_mtime
                improvements = sum(1 for _ in log.open(encoding="utf-8")) if log.exists() else 0
                result, trace = race(env, json.loads(best_file.read_text(encoding="utf-8")))
                panel.add(result, trace, improvements)
                panel.maybe_write(improvements, force=True)
                print(f"{time.strftime('%H:%M:%S')} {result['reason']} {result['timeMs'] / 1000:.3f}s "
                      f"collisions {result['collisions']} ({improvements} improvements)", flush=True)
            time.sleep(a.every)
    finally:
        env.close()


if __name__ == "__main__":
    main()
