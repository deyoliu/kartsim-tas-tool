"""Export an official-trainer (KartSim kart-train) checkpoint as a driver policy for the TAS tool's AI hand-off.

The TAS tool (kartrider-tas-tool: tools/tas-kt-driver.mjs, kart-core/src/tas/kt.rs) lets a policy drive on after each
edited segment of the brute force. This file is that policy in plain JSON, picked by its "format" ("kart-train-v1").

  python tools/kt-export-policy.py <best.pt> <out.policy.json> [--track desert_R01] [--kart 1587] [--laps 2]

What is in it (webclone/rl/train.py Policy, deterministic act):
  mean, scale   obs_mean and obs_var.sqrt() + 1e-6 evaluated in 32-bit like the trainer (live/export_policy.py does the same);
                the driver computes clamp(fround(fround(obs - mean) / scale), -8, 8)
  layers        actor.0, actor.2, actor.4 (Linear 82-256, Tanh, Linear 256-256, Tanh, Linear 256-sum(heads)), weights as the
                exact 32-bit values (Python floats of float32 numbers; json round-trips them). 84 inputs for a
                webclone-repress (kt-link) model: the 82 plus the drift-exit window and running mini-boost timers.
  heads         [4, 3, 2, 2, 2]: steer (none, left, right, both), accel (none, up, down), drift, booster, exceed;
                the decision is the argmax of each head's logits (softmax does not change it). A kt-link model has
                accel 4 (+ re-press up): the TAS driver reads the sizes from the file; a re-press is the throttle
                released and pressed again in the decision's first tick, which only acts in an open drift-exit window.
  repeat        physics ticks per decision (2: 32 ms; 1 for 16 ms decisions)
The arithmetic of the driver is webclone/live/live-policy.ts (what the --tas-exact key export of tools/kt-export-keys.py
ran): double accumulation over 32-bit weights and activations, each layer's output rounded to 32 bits.
"""
import argparse
import json
from pathlib import Path

import torch

HEADS = [4, 3, 2, 2, 2]  # the first model's heads, used when a checkpoint does not say
HEAD_SIZES = [(4,), (3, 4), (2,), (2,), (2,)]  # what tools/tas-kt-driver.mjs and kt.rs accept
OBS_SIZES = (82, 84)


def export(model, out, track, kart, laps, source):
    ckpt = torch.load(model, map_location="cpu", weights_only=False)
    state = ckpt["policy"]
    rows = state["actor.4.bias"].shape[0]
    heads = list(ckpt.get("heads") or HEADS)
    if len(heads) != 5 or any(n not in ok for n, ok in zip(heads, HEAD_SIZES)) or rows != sum(heads):
        raise SystemExit(f"{model}: action heads {heads} ({rows} outputs), expected sizes {HEAD_SIZES}")
    layers = []
    for index in (0, 2, 4):  # Linear, Tanh, Linear, Tanh, Linear
        weight, bias = state[f"actor.{index}.weight"], state[f"actor.{index}.bias"]
        layers.append({"w": weight.float().tolist(), "b": bias.float().tolist()})
    obs_size = len(layers[0]["w"][0])
    if state["obs_mean"].shape[0] != obs_size or obs_size not in OBS_SIZES:
        raise SystemExit(f"{model}: {obs_size} inputs, expected the 82- or 84-value observation")
    scale = state["obs_var"].sqrt() + 1e-6  # float32, like Policy.norm()
    file = {"format": "kart-train-v1", "source": source, "track": track, "kart": kart, "laps": laps,
            "repeat": int(ckpt.get("args", {}).get("repeat", 2)), "obsSize": obs_size, "heads": heads,
            "mean": state["obs_mean"].float().tolist(), "scale": scale.float().tolist(), "layers": layers}
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(file), "utf-8")
    return file


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--track", default="desert_R01")
    ap.add_argument("--kart", type=int, default=1587)
    ap.add_argument("--laps", type=int, default=2)
    args = ap.parse_args()
    file = export(args.model, args.out, args.track, args.kart, args.laps, args.model.name)
    print(f"wrote {args.out}: {file['track']} kart {file['kart']}, {file['obsSize']} inputs, "
          f"{'-'.join(str(len(layer['b'])) for layer in file['layers'])}, decides every {file['repeat']} ticks")


if __name__ == "__main__":
    main()
