"""Drive full races with a trained model (deterministic) and print the results.

Usage:
  .venv/Scripts/python evaluate.py                       # newest run under runs/
  .venv/Scripts/python evaluate.py runs/<name>           # best_model.zip, else latest.zip
  .venv/Scripts/python evaluate.py path/to/model.zip --track village_R01 --vehicle 1634 --laps 1
Track, vehicle and laps default to the run's config.json.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from stable_baselines3 import PPO

from kart_rl import TRACKS, KartEnv

RUNS = Path(__file__).resolve().parent / "runs"
STATES = ("drive", "drift", "small", "nitro")


def resolve(target: Path | None) -> tuple[Path, dict]:
    if target is None:
        runs = sorted((d for d in RUNS.iterdir() if (d / "config.json").exists()), key=lambda d: d.stat().st_mtime)
        if not runs:
            raise SystemExit("runs/ 裡沒有訓練紀錄")
        target = runs[-1]
    run_dir = target if target.is_dir() else target.parent
    config_file = run_dir / "config.json"
    config = json.loads(config_file.read_text(encoding="utf-8")) if config_file.exists() else {}
    if target.is_dir():
        target = next((p for p in (target / "best_model.zip", target / "latest.zip") if p.exists()), None)
        if target is None:
            raise SystemExit(f"{run_dir} 裡沒有模型檔")
    return target, config


def run_episode(model: PPO, env: KartEnv, offset: float) -> dict:
    obs, _ = env.reset(options={"offset": offset})
    while True:
        action, _ = model.predict(obs[:model.observation_space.shape[0]], deterministic=True)  # older layouts are a prefix
        obs, _, terminated, truncated, info = env.step(action)
        if terminated or truncated:
            return info["result"]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("target", type=Path, nargs="?", help="run directory or model .zip")
    p.add_argument("--track", choices=TRACKS)
    p.add_argument("--vehicle", type=int)
    p.add_argument("--laps", type=int)
    p.add_argument("--max-seconds", type=float, help="stop each race after this many seconds")
    p.add_argument("--offsets", type=float, nargs="+", default=[-0.4, 0.0, 0.4])
    a = p.parse_args()

    model_path, config = resolve(a.target)
    for key in ("midStart", "demoStart", "demoFile"):  # races always start at the official start
        config.pop(key, None)
    for key in ("track", "vehicle", "laps"):
        if getattr(a, key) is not None:
            config[key] = getattr(a, key)
    if a.max_seconds is not None:
        config["maxEpisodeSeconds"] = a.max_seconds
    model = PPO.load(model_path, device="cpu")
    env = KartEnv(**config)
    try:
        print(f"{model_path} · {config} · track {env.track_length:.0f} m")
        for off in a.offsets:
            r = run_episode(model, env, off)
            print(f"offset {off:+.1f}: {r['reason']:<10} time {r['timeMs'] / 1000:7.2f}s  "
                  f"progress {r['progress']:6.1%} ({r['progress'] * env.track_length * config.get('laps', 1):.0f} m)  "
                  f"collisions {r['collisions']}  small {r.get('smallBoosts', '-')}")
            if r.get("states"):  # keyboard controls: one state code per decision (keyboard-env stateCode)
                n = len(r["states"])
                share = {name: sum(int(c) % 4 == k for c in r["states"]) / n for k, name in enumerate(STATES)}
                instant = sum(int(c) >= 4 for c in r["states"]) / n
                print("    " + "  ".join(f"{k} {v:.0%}" for k, v in share.items()) + f"  (instant {instant:.0%})  "
                      f"nitros {r.get('nitros')}  instants {r.get('instants')}")
                # keys: one base64 char per decision, steer in the top two bits (3 = both keys held)
                both = sum(c in "wxyz0123456789+/" for c in r.get("keys", "")) / n
                print(f"    both steer keys held {both:.1%} of decisions")
    finally:
        env.close()


if __name__ == "__main__":
    main()
