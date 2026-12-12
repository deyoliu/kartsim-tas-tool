"""Record training-style races (random start slot, stochastic policy) the way train.py does and write each finished
full race as best.frames.json + best.json (kart_rl/best_record.py), to replay them in other physics.

  .venv/Scripts/python tools/best_exact_check.py --run runs/desert-r24b --out runs/best-exact --races 3

Then, from the TAS repo's kart-core/, each folder must replay to the same finish time and collisions:
  race-run <KartSim dir> <out>/<k>/best.frames.json <track> <vehicle> <laps> <offset from best.json>
and the game page (TAS repo tools/tas-replay-check.mjs) must finish on the same frame.
"""
import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from kart_rl import KartVecEnv  # noqa: E402
from kart_rl.best_record import write_best  # noqa: E402

PRACTICE = ("midStart", "midSeconds", "demoFile", "demoStart", "segmentFile", "segmentFrom", "segmentTo", "segmentSeconds",
            "segmentPerturb", "segmentStarts")

p = argparse.ArgumentParser()
p.add_argument("--run", type=Path, required=True)
p.add_argument("--out", type=Path, required=True)
p.add_argument("--races", type=int, default=3)
p.add_argument("--max-episodes", type=int, default=400)
a = p.parse_args()

from stable_baselines3 import PPO  # noqa: E402
config = {k: v for k, v in json.loads((a.run / "config.json").read_text(encoding="utf-8")).items() if k not in PRACTICE}
model = PPO.load(a.run / "latest.zip", device="cpu")
env = KartVecEnv(**config, processes=1, envs_per_process=4, seed=7, start_offset=0.4)
obs, found, episodes = env.reset(), 0, 0
try:
    while found < a.races and episodes < a.max_episodes:
        action, _ = model.predict(obs[:, :model.observation_space.shape[0]], deterministic=False)
        env.step_async(action)
        obs, _, dones, infos = env.step_wait()
        for done, info in zip(dones, infos):
            if not done:
                continue
            episodes += 1
            r = info["result"]
            if r["completed"] and not r["midStart"]:
                out = a.out / str(found)
                out.mkdir(parents=True, exist_ok=True)
                n = write_best(out, r, 0, config)
                found += 1
                print(f"race {found}: {r['timeMs']} ms, offset {r['startOffset']:+.6f}, collisions {r['collisions']}, {n} frames -> {out}", flush=True)
                if found == a.races:
                    break
    print(f"{found} full races in {episodes} episodes")
finally:
    env.close()
