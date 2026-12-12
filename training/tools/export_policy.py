"""Export a keyboard model's policy network as JSON, for the TAS tool's AI driver (TAS repo #9/#12: after the bruteforce
changes a segment, the old keys cannot follow, so the AI drives on from the new state). Only the policy is written:
the MLP layers (weights row-major [out][in], biases, tanh between) and the action heads (KEY_NVEC); the deterministic
action is the argmax of each head. Also written: the run's env settings that change what keys are pressed (frames per
decision, holdThrottle, guardRepress).

  python tools/export_policy.py runs/desert-v10c/latest.zip runs/desert-v10c/policy.json
"""
import json
import sys
from pathlib import Path

from stable_baselines3 import PPO


def main() -> None:
    src, dst = Path(sys.argv[1]), Path(sys.argv[2])
    model = PPO.load(src, device="cpu")
    net = model.policy.mlp_extractor.policy_net
    layers = [m for m in net if hasattr(m, "weight")] + [model.policy.action_net]
    config_path = src.parent / "config.json"
    config = json.loads(config_path.read_text(encoding="utf-8")) if config_path.exists() else {}
    out = {
        "source": src.name,
        "obsSize": int(model.observation_space.shape[0]),
        "heads": [int(n) for n in model.action_space.nvec],
        "layers": [{"w": layer.weight.detach().tolist(), "b": layer.bias.detach().tolist()} for layer in layers],
        "frames": int(config.get("frames", 2)),
        "holdThrottle": bool(config.get("holdThrottle", False)),
        "guardRepress": bool(config.get("guardRepress", False)),
    }
    dst.write_text(json.dumps(out), encoding="utf-8")
    print(f"{dst}: {len(layers)} layers, obs {out['obsSize']}, heads {out['heads']}")


if __name__ == "__main__":
    main()
