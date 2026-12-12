"""Measure KartVecEnv throughput (random actions) for process x envs-per-process layouts.

  .venv/Scripts/python tools/bench_vec.py 1x1 4x4 8x4 8x8
  .venv/Scripts/python tools/bench_vec.py --sim rust 10x8          # Rust core (keyboard controls)
  .venv/Scripts/python tools/bench_vec.py --sim node --controls keyboard 10x8   # same work on Node
  .venv/Scripts/python tools/bench_vec.py --sim rust --bot 10x8    # a steering bot drives instead of random keys:
                                                                    # the physics of real driving, not a stuck kart
"""
import argparse
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from kart_rl import KartVecEnv  # noqa: E402
from tools.env_parity import bot_action  # noqa: E402

ITERS = 300


def bench(procs: int, per: int, sim: str, controls: str, bot: bool = False, **config) -> float:
    venv = KartVecEnv(processes=procs, envs_per_process=per, seed=0, sim=sim, controls=controls, **config)
    try:
        obs = venv.reset()
        rng = np.random.default_rng(0)
        nvec = getattr(venv.action_space, "nvec", None)

        def act() -> np.ndarray:
            if bot:  # follows the route with 2% random keys
                return np.asarray([bot_action(o, rng, 0.02) for o in obs])
            return rng.integers(0, nvec, (venv.num_envs, len(nvec))) if nvec is not None else rng.integers(0, 12, venv.num_envs)

        for _ in range(50):  # warm up
            obs = venv.step(act())[0]
        t = time.perf_counter()
        for _ in range(ITERS):
            obs = venv.step(act())[0]
        return ITERS * venv.num_envs / (time.perf_counter() - t)
    finally:
        venv.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("layouts", nargs="*", default=["1x1", "8x4"], help="PROCSxENVS_PER_PROC")
    p.add_argument("--sim", choices=["node", "rust"], default="node")
    p.add_argument("--controls", choices=["legacy", "keyboard"], default=None, help="default: legacy for node, keyboard for rust")
    p.add_argument("--bot", action="store_true", help="a steering bot drives (keyboard controls) instead of random keys")
    p.add_argument("--track", default=None)
    p.add_argument("--vehicle", type=int, default=None)
    p.add_argument("--laps", type=int, default=None)
    a = p.parse_args()
    controls = a.controls or ("keyboard" if a.sim == "rust" or a.bot else "legacy")
    extra = {k: v for k, v in dict(track=a.track, vehicle=a.vehicle, laps=a.laps).items() if v is not None}
    for layout in a.layouts:
        procs, per = map(int, layout.split("x"))
        print(f"{a.sim} {controls:>8} {procs:>2} procs x {per:>2} envs  {bench(procs, per, a.sim, controls, a.bot, **extra):7.0f} steps/s", flush=True)
