"""Closed-loop robustness: race a model deterministically from the exact start and from starts nudged by
--nudge metres (random direction), the size of the real game's countdown settle (tools/tas-robustness.mjs).

  .venv/Scripts/python tools/robustness.py runs/<name>/fastest_model.zip [--nudge 1e-4] [--trials 6]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from kart_rl import KartEnv  # noqa: E402
from stable_baselines3 import PPO  # noqa: E402


def race(model, config: dict) -> dict:
    env = KartEnv(**config)
    try:
        obs, _ = env.reset(options={"offset": 0.0})
        while True:
            action, _ = model.predict(obs[:model.observation_space.shape[0]], deterministic=True)
            obs, _, term, trunc, info = env.step(action)
            if term or trunc:
                return info["result"]
    finally:
        env.close()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("model", type=Path)
    p.add_argument("--nudge", type=float, default=1e-4)
    p.add_argument("--trials", type=int, default=6)
    a = p.parse_args()
    config = json.loads((a.model.parent / "config.json").read_text(encoding="utf-8"))
    for key in ("midStart", "demoStart", "demoFile"):
        config.pop(key, None)
    model = PPO.load(a.model, device="cpu")
    for i in range(a.trials + 1):
        r = race(model, {**config, "startNudge": a.nudge if i else 0})
        print(f"{'exact' if not i else f'nudge {a.nudge} m':<16} {r['reason']} {r['timeMs'] / 1000:.3f} s, collisions {r['collisions']}", flush=True)


if __name__ == "__main__":
    main()
