"""Where a model loses speed: race it once (deterministic) and break the race down per state and per stretch.

  .venv/Scripts/python tools/speed_profile.py runs/<name>/fastest_model.zip [--png out.png]
  .venv/Scripts/python tools/speed_profile.py --actions runs/demo/ref.frames.json   # the 1:32 reference keys

Reads the keyboard observation directly (keyboard-v9 layout, see tools/keyboard-env.mjs observe()):
speed obs[0] (x150 m/s), boost time obs[30] (x3 s), drift key obs[34], drag-slide obs[44], slip obs[43],
nitro running obs[-2] (0.5, dual 1), small-boost time left obs[-1] (keyboard-v10).
Prints the time share and mean speed of each state, the nitro gaps, and the slowest stretches of
the course (by 2.5% of the distance), and optionally draws speed against distance.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from stable_baselines3 import PPO

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from kart_rl import KartEnv  # noqa: E402

SPEED, BOOST, DRIFT_KEY, SLIP, DRAG = 0, 30, 34, 43, 44


def race(model_path: Path | None, actions: list | None) -> tuple[dict, np.ndarray, float]:
    if actions is not None:  # per-16 ms key frames from GO, village_R01 (tools/ref_keys.py)
        config = dict(track="village_R01", vehicle=1587, laps=2, controls="keyboard", frames=1)
        model = None
    else:
        config = json.loads((model_path.parent / "config.json").read_text(encoding="utf-8"))
        for key in ("midStart", "demoStart", "demoFile"):
            config.pop(key, None)
        model = PPO.load(model_path, device="cpu")
    env = KartEnv(**config)
    dt = 0.016 * config.get("frames", 2)
    try:
        obs, _ = env.reset(options={"offset": 0.0})
        rows = []
        while True:
            if model is None:
                action = np.array(actions[len(rows)])
            else:
                action, _ = model.predict(obs[:model.observation_space.shape[0]], deterministic=True)
            obs, _, term, trunc, info = env.step(action)
            rows.append([obs[SPEED] * 150 * 3.6, obs[BOOST] > 0, obs[DRIFT_KEY] > 0, obs[DRAG] > 0, abs(obs[SLIP]) * 90,
                         obs[-2], obs[-1] > 0, obs[BOOST] * 3])
            if term or trunc:
                return info["result"], np.array(rows, dtype=float), dt
    finally:
        env.close()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("model", type=Path, nargs="?")
    p.add_argument("--actions", type=Path, help="race these per-frame keys instead of a model")
    p.add_argument("--png", type=Path)
    a = p.parse_args()
    result, r, dt = race(a.model, json.loads(a.actions.read_text()) if a.actions else None)
    kmh, boost, drift, drag, slip, nitro, small, left = r.T
    dual = nitro == 1
    boost, drift, drag, nitro, small = boost > 0, drift > 0, drag > 0, nitro > 0, small > 0
    dist = np.cumsum(kmh / 3.6 * dt)
    print(f"{result['reason']} {result['timeMs'] / 1000:.3f} s, collisions {result['collisions']}, "
          f"mean {kmh.mean():.0f} km/h, max {kmh.max():.0f}")
    plain = ~boost & ~drift & ~drag
    for name, m in (("boost active", boost), ("drift key held", drift), ("drag-slide", drag), ("no boost, no drift", plain)):
        print(f"  {name:<20} {m.mean():5.1%} of time, mean {kmh[m].mean() if m.any() else 0:5.0f} km/h")
    starts = np.flatnonzero(small[1:] & ~small[:-1]) + 1
    cut = [i for i in starts if nitro[i - 1]]
    after_small = [i for i in starts if i >= 2 and small[max(0, i - 3):i - 1].any()]  # within ~2 steps of the last one
    print(f"  nitro running {nitro.mean():.1%} (dual {dual.mean():.1%}), small boost {small.mean():.1%}; {len(starts)} small boosts: "
          f"{len(cut)} fired during a nitro (threw away {sum(left[i - 1] for i in cut):.1f} s of nitro), "
          f"{len(after_small)} chained straight after another small boost")
    print(f"  drag-slide slip: mean {slip[drag].mean() if drag.any() else 0:.1f} deg, "
          f"in 52-58 deg {np.mean((slip[drag] >= 52) & (slip[drag] <= 58)) if drag.any() else 0:.0%}")
    gaps, run = [], 0
    for b in boost:
        if not b:
            run += 1
        elif run:
            gaps.append(run * dt); run = 0
    gaps = np.array(gaps + ([run * dt] if run else []))
    print(f"  nitro gaps: {len(gaps)}, total {gaps.sum():.1f} s, longer than 1 s: {(gaps > 1).sum()} ({gaps[gaps > 1].sum():.1f} s)")
    for lo, hi in ((0, 150), (150, 200), (200, 250), (250, 280), (280, 400)):
        m = (kmh >= lo) & (kmh < hi)
        print(f"  {lo:3d}-{hi:3d} km/h: {m.mean():5.1%} of time")
    edges = np.linspace(0, dist[-1], 41)
    stretch = [(i, kmh[(dist >= edges[i]) & (dist < edges[i + 1])]) for i in range(40)]
    slowest = sorted((s.mean(), i) for i, s in stretch if len(s))[:8]
    print("  slowest stretches (start m, mean km/h, min, boost share):")
    for mean, i in slowest:
        m = (dist >= edges[i]) & (dist < edges[i + 1])
        print(f"    {edges[i]:6.0f} m  {mean:4.0f}  min {kmh[m].min():4.0f}  boost {boost[m].mean():.0%}")
    if a.png:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        fig, ax = plt.subplots(figsize=(14, 4), dpi=110)
        ax.plot(dist, kmh, lw=0.8, color="#333")
        ax.fill_between(dist, 0, kmh.max() * 1.05, where=boost, color="#f5a623", alpha=0.18, lw=0, label="boost")
        ax.fill_between(dist, 0, 30, where=drag, color="#7b4dff", alpha=0.6, lw=0, label="drag-slide")
        ax.set(xlabel="distance (m)", ylabel="km/h", xlim=(0, dist[-1]), ylim=(0, kmh.max() * 1.05))
        ax.legend(loc="lower right"); fig.tight_layout(); fig.savefig(a.png)
        print(f"  chart: {a.png}")


if __name__ == "__main__":
    main()
