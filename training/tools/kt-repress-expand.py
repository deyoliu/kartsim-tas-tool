"""Write a kart-train checkpoint (82 inputs, heads 4/3/2/2/2) as a webclone-repress one (84 inputs, heads 4/4/2/2/2).

Same expansion `train.py --init` does in the copy (rl/action_space.py), as a file: the new input columns are zero and the new
"re-press up" logit is the "up" logit minus 3, so the deterministic race is the checkpoint's own. Used to race a checkpoint with
`train.py --race --init` and to export it, before any training.

  python tools/kt-repress-expand.py <in.pt> <out.pt>
"""
import os
import sys
from pathlib import Path

import torch

ROOT = Path(os.environ.get("KT_BASELINE", r"D:\side-project\kart-train-baseline")) / "kart-train" / "webclone-repress"
sys.path.insert(0, str(ROOT / "rl"))
from action_space import HEADS, OBS_DIM, checkpoint_heads, observation_weights, policy_weights  # noqa: E402


def expand(src, dst):
    checkpoint = torch.load(src, map_location="cpu", weights_only=False)
    weights = observation_weights(policy_weights(checkpoint, HEADS, expand=True), OBS_DIM, expand=True)
    torch.save({"policy": weights, "optim": None, "state": checkpoint["state"], "args": checkpoint.get("args", {}), "heads": HEADS}, dst)
    return checkpoint_heads(checkpoint), len(checkpoint["policy"]["obs_mean"])


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    heads, dims = expand(sys.argv[1], sys.argv[2])
    print(f"{sys.argv[1]}: {dims} inputs, heads {heads} -> {sys.argv[2]}: {OBS_DIM} inputs, heads {HEADS}")
