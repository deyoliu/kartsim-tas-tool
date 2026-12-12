"""Run the Node and the Rust env server side by side on the same actions and report how far they drift apart.

  .venv/Scripts/python tools/env_parity.py [--steps 1500] [--envs 3] [--track desert_R01] [--vehicle 1587] [--laps 2]

Actions come from a seeded steering bot (it follows the route with a little noise) mixed with seeded random keys,
so episodes last long enough to drift, use nitro and small boosts, hit walls and end. Both servers get the same
actions and the same reset offsets (auto-reset on episode end). Reported per config: the largest |observation
difference| (also terminal observations), the largest reward difference, steps where `done` differs, every episode's
end step on both sides, and result fields that differ. Physics is bit-exact by design, so anything beyond float
noise in rewards is a porting bug. Exit code 1 on any divergence.

The practice-start configs (midStart, demoFile + demoStart) draw random numbers; both servers take the same
`fixedDraws` (one seeded list per env, consumed in order instead of Math.random / the Rust PRNG), so they place the
kart identically and the whole comparison stays bit-exact. `--distribution` instead runs the Rust server with its own
random draws and checks that mid-course starts spread over the course and end on their clock.
"""
import argparse
import os
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from kart_rl.env import NodeSim  # noqa: E402

REWARD_TOLERANCE = 1e-9
# A key file for demoFile: a TAS .frames.json, six values per frame (KART_DEMO, for example runs/demo/desert-117344.frames.json).
DEMO = Path(os.environ.get("KART_DEMO") or Path(__file__).resolve().parent.parent.parent / "runs" / "seg-pass" / "rs-33.frames.json")
# Result fields that must match exactly; reward is compared with REWARD_TOLERANCE.
EXACT = ("completed", "reason", "timeMs", "progress", "distance", "collisions", "steps", "gaugeBars", "nitros", "smallBoosts",
         "instants", "boostShare", "slideShare", "keys", "represses", "states", "stepMs", "midStart", "practiceMetres")

CONFIGS = {
    "default": {},
    "reward-options": dict(gaugeBonus=0.3, timeCost=0.2, holdThrottle=True, guardRepress=True, collisionPenalty=3, maxEpisodeSeconds=60),
    # desert-v10c's training config: every episode placed on a random route section, 30 s long
    "mid-v10c": dict(collisionPenalty=5, timeCost=1.5, holdThrottle=True, midStart=1.0),
    "mid-mix": dict(midStart=0.5, midSeconds=8, collisionPenalty=3, maxEpisodeSeconds=40),
    "demo": dict(midStart=0.3, demoStart=0.5, midSeconds=8, collisionPenalty=3, timeCost=0.5, holdThrottle=True, maxEpisodeSeconds=40),
}
FIXED_DRAWS = ("mid-v10c", "mid-mix", "demo")  # configs that need fixedDraws


NOISE = (0.02, 0.15, 0.5)  # share of random keys per env: env i uses NOISE[i % 3] (clean laps, some walls, many resets)


def bot_action(obs: np.ndarray, rng: np.random.Generator, noise: float) -> list[int]:
    """Steer toward the route 40 m ahead, drift and use nitro now and then; `noise` of the keys are random."""
    if rng.random() < noise:
        return [int(rng.integers(0, n)) for n in (4, 3, 3, 3, 3)]
    lateral = obs[12]
    steer = 0 if abs(lateral) < 0.03 else 1 if lateral > 0 else 2  # body.right points to the kart's left
    return [steer, 2 if rng.random() < 0.05 else 1, int(rng.random() < 0.3), int(rng.random() < 0.12), int(rng.random() < 0.12)]


def prepared(name: str, config: dict, rng: np.random.Generator, envs: int) -> dict:
    """The config as sent: a demo file for `demo`, and one fixedDraws list per env for the practice-start configs."""
    config = dict(config)
    if name == "demo":
        config["demoFile"] = str(DEMO)
    if name in FIXED_DRAWS:
        config["fixedDraws"] = [rng.random(2000).tolist() for _ in range(envs)]
    return config


def run(name: str, config: dict, args) -> bool:
    rng = np.random.default_rng(1)
    base = dict(trace=True, controls="keyboard", frames=args.frames,
                **dict(track=args.track, vehicle=args.vehicle, laps=args.laps), **prepared(name, config, np.random.default_rng(7), args.envs))
    node, rust = (NodeSim(count=args.envs, sim=sim, **base) for sim in ("node", "rust"))
    try:
        a, b = node.recv(), rust.recv()
        ok = a["obs_size"] == b["obs_size"] and a["action_space"] == b["action_space"] and a["track_length"] == b["track_length"] and a["route"] == b["route"]
        print(f"make: obs_size {a['obs_size']}/{b['obs_size']}, track_length {a['track_length']:.4f}/{b['track_length']:.4f}, route equal {a['route'] == b['route']}")
        offsets = rng.uniform(-0.4, 0.4, args.envs).tolist()
        ra, rb = node.call({"cmd": "reset", "offsets": offsets})["obs"], rust.call({"cmd": "reset", "offsets": offsets})["obs"]
        obs_diff = float(np.abs(np.asarray(ra) - np.asarray(rb)).max())
        reward_diff = 0.0
        done_mismatch, field_mismatch, trace_mismatch = [], [], 0
        ends: list[tuple] = []  # (env, loop step, node decisions, rust decisions, reason)
        practice, metres = 0, []
        obs = np.asarray(ra)
        for step in range(args.steps):
            actions = [bot_action(obs[i], rng, min(1.0, NOISE[i % len(NOISE)] * args.noise_scale)) for i in range(args.envs)]
            resets = rng.uniform(-0.4, 0.4, args.envs).tolist()
            request = {"cmd": "step", "actions": actions, "reset_offsets": resets}
            a, b = node.call(request), rust.call(request)
            obs = np.asarray(a["obs"])
            obs_diff = max(obs_diff, float(np.abs(obs - np.asarray(b["obs"])).max()))
            reward_diff = max(reward_diff, float(np.abs(np.asarray(a["reward"]) - np.asarray(b["reward"])).max()))
            for i in range(args.envs):
                if a["done"][i] != b["done"][i] or a["truncated"][i] != b["truncated"][i]:
                    done_mismatch.append((step, i))
                if not a["done"][i]:
                    continue
                ends.append((i, step, a["result"][i]["steps"], b["result"][i]["steps"] if b["done"][i] else -1, a["result"][i]["reason"]))
                obs_diff = max(obs_diff, float(np.abs(np.asarray(a["terminal_obs"][i]) - np.asarray(b["terminal_obs"][i])).max()))
                ra_, rb_ = a["result"][i], b["result"][i] or {}
                practice += bool(ra_.get("midStart"))
                if "practiceMetres" in ra_:
                    metres.append(ra_["practiceMetres"])
                bad = [k for k in EXACT if ra_.get(k) != rb_.get(k)]
                reward_diff = max(reward_diff, abs(ra_["reward"] - rb_.get("reward", np.inf)))
                if bad:
                    field_mismatch.append((step, i, {k: (ra_.get(k), rb_.get(k)) for k in bad if k not in ("keys", "represses", "states")} or bad))
                if a["trace"][i] != b["trace"][i]:
                    trace_mismatch += 1
        print(f"max |obs diff| {obs_diff:.3g}, max |reward diff| {reward_diff:.3g}, done mismatches {len(done_mismatch)}, "
              f"result field mismatches {len(field_mismatch)}, trace mismatches {trace_mismatch}")
        for env, step, n, r, why in ends[:12]:
            print(f"  env {env}: episode ended at loop step {step}: node {n} decisions, rust {r} ({why})")
        print(f"  {len(ends)} episodes ended in {args.steps} steps")
        if name in FIXED_DRAWS:
            print(f"  practice episodes (result midStart): {practice} of {len(ends)}; practice metres {sorted(metres)}")
        for m in (done_mismatch[:5], field_mismatch[:5]):
            if m:
                print("  first mismatches:", m)
        return ok and obs_diff == 0.0 and reward_diff < REWARD_TOLERANCE and not done_mismatch and not field_mismatch and not trace_mismatch
    finally:
        node.close()
        rust.close()


def distribution(args) -> bool:
    """Rust server on its own random draws: mid-course starts spread over the course and end on their clock."""
    seconds, episodes = 5, 40
    sim = NodeSim(args.track, args.vehicle, args.laps, 8, controls="keyboard", frames=args.frames, sim="rust",
                  midStart=1.0, midSeconds=seconds, trace=False)
    rng = np.random.default_rng(3)
    try:
        info = sim.recv()
        length = info["track_length"] * args.laps
        obs = np.asarray(sim.call({"cmd": "reset", "offsets": [0.0] * 8})["obs"])
        results = []
        while len(results) < episodes:
            r = sim.call({"cmd": "step", "actions": [bot_action(obs[i], rng, 0.05) for i in range(8)], "reset_offsets": [0.0] * 8})
            obs = np.asarray(r["obs"])
            results += [x for x in r["result"] if x]
        starts = np.array([x["distance"] - x["practiceMetres"] for x in results]) / (length / args.laps)  # share of one lap
        timeouts = [x for x in results if x["reason"] == "timeout"]
        print(f"  {len(results)} episodes: start share of lap 1 min {starts.min():.2f} median {np.median(starts):.2f} max {starts.max():.2f}, "
              f"in tenths of the lap {np.histogram(starts, bins=10, range=(0, 1))[0].tolist()}")
        print(f"  {len(timeouts)} ended on the clock, all at {sorted({x['timeMs'] for x in timeouts})} ms (limit {seconds * 1000}, a decision is {args.frames * 16}); "
              f"others {sorted({x['reason'] for x in results} - {'timeout'})}; midStart flag all true: {all(x['midStart'] for x in results)}")
        return (starts.max() - starts.min() > 0.7 and all(x["midStart"] for x in results) and
                all(seconds * 1000 <= x["timeMs"] < seconds * 1000 + args.frames * 16 for x in timeouts) and len(timeouts) > 0)
    finally:
        sim.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--steps", type=int, default=1500)
    p.add_argument("--envs", type=int, default=3)
    p.add_argument("--frames", type=int, default=2)
    p.add_argument("--track", default="desert_R01")
    p.add_argument("--vehicle", type=int, default=1587)
    p.add_argument("--laps", type=int, default=2)
    p.add_argument("--noise-scale", type=float, default=1.0, help="multiplies each env's share of random keys (more walls and early ends)")
    p.add_argument("--only", choices=list(CONFIGS), default=None)
    p.add_argument("--distribution", action="store_true", help="only the Rust mid-start distribution check")
    args = p.parse_args()
    if args.distribution:
        ok = distribution(args)
        print("distribution:", "PASS" if ok else "FAIL")
        sys.exit(0 if ok else 1)
    results = {}
    for name, config in CONFIGS.items():
        if args.only and name != args.only:
            continue
        print(f"== {name} {config}")
        results[name] = run(name, config, args)
    print({k: ("PASS" if v else "FAIL") for k, v in results.items()})
    sys.exit(0 if all(results.values()) else 1)
