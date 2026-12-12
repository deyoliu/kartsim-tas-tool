"""Imitation start: replay a key sequence, record what the agent would have seen, clone it.

A demonstration is one held-key action vector per decision (keyboard controls:
[steer 0-3, up, shift, ctrl, charger]). `record` replays it in the real environment and saves
the observation before each decision, so the pairs match what the policy sees in training.
`clone` fits a fresh PPO policy to those pairs (maximum likelihood) and saves a model that
`train.py --init-from` continues with PPO.

  python tools/demo.py record --keys-from runs/x/model.zip --out runs/demo/own.npz
  python tools/demo.py record --actions demo.json --frames 1 --out runs/demo/ref.npz
  python tools/demo.py clone runs/demo/ref.npz --out runs/demo/cloned.zip
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from kart_rl.env import KartEnv  # noqa: E402

B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"


def decode_keys(keys: str, represses: str = "") -> list[list[int]]:
    """keyboard-env's per-decision logs: keys (bits steer(2) up shift ctrl charger, held) and
    represses (bits up shift ctrl charger, re-pressed: action value 2)."""
    out = []
    for i, ch in enumerate(keys):
        c = B64.index(ch)
        r = B64.index(represses[i]) if i < len(represses) else 0
        out.append([c >> 4] + [2 if r >> bit & 1 else c >> bit & 1 for bit in (3, 2, 1, 0)])
    return out


def per_frame(actions, frames: int) -> list[list[int]]:
    """The per-frame key timeline (TAS .frames.json, train.py --demo's practice runs that start on the demo's path).
    A decision presses its keys once and holds them for `frames` frames: a re-press (2) belongs to the first
    frame only; repeating it would release and press again every frame."""
    return [[int(x[0])] + [int(k) if f == 0 else min(int(k), 1) for k in x[1:]] for x in actions for f in range(frames)]


def replay(actions: list[list[int]], frames: int, laps: int, vehicle: int, track: str) -> tuple[np.ndarray, np.ndarray, dict]:
    env = KartEnv(track=track, vehicle=vehicle, laps=laps, controls="keyboard", frames=frames, start_offset=0.0)
    try:
        obs, _ = env.reset(options={"offset": 0.0})
        seen, done_actions, result = [], [], {}
        for a in actions:
            seen.append(obs)
            done_actions.append(a)
            obs, _, term, trunc, info = env.step(np.array(a))
            if term or trunc:
                result = info["result"]
                break
        else:
            result = {"completed": False, "reason": "sequence ended", "progress": None}
    finally:
        env.close()
    return np.array(seen, np.float32), np.array(done_actions, np.int64), result


def record(a) -> None:
    if a.keys_from:
        from stable_baselines3 import PPO
        model = PPO.load(a.keys_from, device="cpu")
        # The race must run under the model's own rules (hold-throttle rewrites keys); the logged keys are the ones pressed.
        run_config = Path(a.keys_from).parent / "config.json"
        hold = run_config.exists() and json.loads(run_config.read_text(encoding="utf-8")).get("holdThrottle", False)
        env = KartEnv(track=a.track, vehicle=a.vehicle, laps=a.laps, controls="keyboard", frames=a.frames, start_offset=0.0,
                      holdThrottle=hold)
        try:
            obs, _ = env.reset(options={"offset": 0.0})
            while True:
                action, _ = model.predict(obs[:model.observation_space.shape[0]], deterministic=True)
                obs, _, term, trunc, info = env.step(action)
                if term or trunc:
                    actions = decode_keys(info["result"]["keys"], info["result"].get("represses", ""))
                    break
        finally:
            env.close()
    else:
        actions = json.loads(Path(a.actions).read_text(encoding="utf-8"))
    obs, acts, result = replay(actions, a.frames, a.laps, a.vehicle, a.track)
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).with_suffix(".frames.json").write_text(json.dumps(per_frame(acts, a.frames)), encoding="utf-8")
    np.savez_compressed(a.out, obs=obs, actions=acts, frames=a.frames,
                        config=json.dumps(dict(track=a.track, vehicle=a.vehicle, laps=a.laps, controls="keyboard", frames=a.frames)))
    print(f"{a.out}: {len(acts)} decisions  {result.get('reason')}  time {result.get('timeMs', 0) / 1000:.3f}s  "
          f"collisions {result.get('collisions')}  nitros {result.get('nitros')}")


def clone(a) -> None:
    import torch
    from stable_baselines3 import PPO
    data = np.load(a.demo)
    config = json.loads(str(data["config"]))
    obs = torch.as_tensor(data["obs"])
    acts = torch.as_tensor(data["actions"])
    env = KartEnv(**config, start_offset=0.0)
    try:
        model = PPO("MlpPolicy", env, device="cpu", policy_kwargs=dict(net_arch=[256, 256]), seed=0)
    finally:
        env.close()
    policy = model.policy
    opt = torch.optim.Adam(policy.parameters(), lr=a.lr)
    n = len(acts)
    for epoch in range(1, a.epochs + 1):
        order = torch.randperm(n)
        total = 0.0
        for i in range(0, n, a.batch):
            idx = order[i:i + a.batch]
            _, log_prob, _ = policy.evaluate_actions(obs[idx], acts[idx])
            loss = -log_prob.mean()
            opt.zero_grad()
            loss.backward()
            opt.step()
            total += loss.item() * len(idx)
        if epoch % max(1, a.epochs // 10) == 0 or epoch == a.epochs:
            with torch.no_grad():
                pred = policy.get_distribution(obs).mode()
                match = (pred == acts).all(dim=1).float().mean().item()
            print(f"epoch {epoch}: nll {total / n:.4f}  argmax matches {match:.1%} of decisions")
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    model.save(a.out)
    (Path(a.out).parent / "config.json").write_text(json.dumps(config), encoding="utf-8")
    print(f"saved {a.out}")


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("record")
    src = r.add_mutually_exclusive_group(required=True)
    src.add_argument("--keys-from", help="model .zip: record its deterministic race")
    src.add_argument("--actions", help="JSON list of action vectors, one per decision")
    r.add_argument("--frames", type=int, default=2)
    r.add_argument("--laps", type=int, default=2)
    r.add_argument("--vehicle", type=int, default=1587)
    r.add_argument("--track", default="village_R01")
    r.add_argument("--out", required=True)
    c = sub.add_parser("clone")
    c.add_argument("demo")
    c.add_argument("--out", required=True)
    c.add_argument("--epochs", type=int, default=200)
    c.add_argument("--batch", type=int, default=512)
    c.add_argument("--lr", type=float, default=1e-3)
    a = p.parse_args()
    record(a) if a.cmd == "record" else clone(a)


if __name__ == "__main__":
    main()
