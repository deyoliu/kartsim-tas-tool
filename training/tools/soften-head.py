"""Make one action head of a trainer checkpoint less sure of itself, so that training samples its rarer choice again (TAS repo #33).

Why: on forest_I04 the policy never pressed the drift key on the start straight, not even while sampling: in 341 training starts the first drift began
between 3.65 and 4.00 s after GO (train-starts.csv, first_drift_s). An action whose probability has gone to zero is never sampled, and the policy
gradient of a choice is proportional to p(1-p), so no reward can bring it back: every start reward we added paid for something the policy never tried.
This scales the gap between the head's logits by --factor (the mean logit stays), in the last actor layer: p = 0.00001 becomes about 0.03 at 0.3,
p = 0.99 becomes about 0.80. The most likely choice is the same everywhere, so a test race (which takes the most likely keys) drives exactly as before;
only what training samples changes. No keys are given to the policy: it still has to find by reward what the drift is good for.

  <venv python> -I tools/soften-head.py <checkpoint.pt> [--head drift] [--factor 0.3] [--toward 1 --by 3] [--out <file>]     (in place without --out; keep a copy first)

--toward <choice> --by <logit>: after the scaling, adds <logit> to that choice of the head (for a two-way head, choice 1 is the key pressed), so it becomes the likelier one
wherever the head is unsure: sampled one decision at a time, a key at p = 0.5 is held for the 0.2 s a drift needs (6 decisions) in 1.6 % of the tries, at p = 0.95 in 74 %.
Unlike the scaling alone this changes the most likely keys, so test races change too and the trainer's rollback would undo it: train with --explore (rollback off).

The trainer's heads, in output order (rl/action_space.py): steer 4, accel 3 (4 with the re-press action), drift 2, booster 2, exceed 2.
"""
import argparse
from pathlib import Path

import torch


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("checkpoint", type=Path)
    ap.add_argument("--head", default="drift", choices=["steer", "accel", "drift", "booster", "exceed"])
    ap.add_argument("--factor", type=float, default=0.3)
    ap.add_argument("--toward", type=int, default=-1)
    ap.add_argument("--by", type=float, default=0.0)
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    if not 0 < args.factor <= 1:
        raise SystemExit("--factor is above 0 and at most 1")
    ck = torch.load(args.checkpoint, map_location="cpu", weights_only=False)
    policy = ck["policy"]
    last = max(int(k.split(".")[1]) for k in policy if k.startswith("actor.") and k.endswith(".weight"))
    weight, bias = policy[f"actor.{last}.weight"], policy[f"actor.{last}.bias"]
    outputs = weight.shape[0]
    if outputs not in (13, 14):
        raise SystemExit(f"{outputs} policy outputs: not the heads this tool knows (13 or 14)")
    sizes = {"steer": 4, "accel": outputs - 10, "drift": 2, "booster": 2, "exceed": 2}
    start = 0
    for name, size in sizes.items():
        if name == args.head:
            break
        start += size
    rows = slice(start, start + sizes[args.head])
    before = bias[rows].clone()
    for tensor in (weight, bias):
        mean = tensor[rows].mean(dim=0, keepdim=True)
        tensor[rows] = mean + args.factor * (tensor[rows] - mean)
    if args.toward >= 0:
        if args.toward >= sizes[args.head]:
            raise SystemExit(f"--toward: the {args.head} head has choices 0 to {sizes[args.head] - 1}")
        bias[start + args.toward] += args.by
    out = args.out or args.checkpoint
    torch.save(ck, out)
    print(f"{args.head} head (outputs {rows.start} to {rows.stop - 1}) of {args.checkpoint.name}: logit gaps x {args.factor}{f', choice {args.toward} + {args.by}' if args.toward >= 0 else ''}; "
          f"bias {[round(float(v), 3) for v in before]} -> {[round(float(v), 3) for v in bias[rows]]}; written to {out}")


if __name__ == "__main__":
    main()
