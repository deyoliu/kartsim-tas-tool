"""Gate 1 helper: a checkpoint that re-presses the throttle in every drift-exit window, made from an expanded kart-train one.

The actor of webclone-repress reads the window timer (input 82). Two spare-ish hidden units are rewired into a gate: the first
layer unit with the weakest outgoing weights follows the timer (+1 while a window is open, -1 closed), the second layer unit
with the weakest outgoing weights copies it, and the "re-press up" logit reads that unit (+25 open, -35 closed, above "up"
only inside a window). The driver is otherwise the checkpoint, slightly disturbed. Not a good driver, a way to put real
re-presses into the training env, the export and the TAS replay.

  python tools/kt-repress-gate.py make-policy <expanded.pt> <out.pt>
"""
import os
import sys
from pathlib import Path

import torch

ROOT = Path(os.environ.get("KT_BASELINE", r"D:\side-project\kart-train-baseline")) / "kart-train" / "webclone-repress"
sys.path.insert(0, str(ROOT / "rl"))
from action_space import HEADS  # noqa: E402

WINDOW_INPUT = 82


def make_policy(src, dst):
    checkpoint = torch.load(src, map_location="cpu", weights_only=False)
    state = {k: v.clone() for k, v in checkpoint["policy"].items()}
    w0, b0 = state["actor.0.weight"], state["actor.0.bias"]
    w2, b2 = state["actor.2.weight"], state["actor.2.bias"]
    w4, b4 = state["actor.4.weight"], state["actor.4.bias"]
    repress = HEADS[0] + 3   # logit index of "re-press up" (steer 4, then none/up/down, then re-press)
    k = int(w2.abs().sum(0).argmin())    # first-layer unit the second layer listens to least
    j = int(w4.abs().sum(0).argmin())    # second-layer unit the output listens to least
    w0[k].zero_(); b0[k] = 0.0
    w0[k, WINDOW_INPUT] = 40.0           # (x - 0.05) / 0.2236 * 40: about -9 closed, +160 open
    w2[j].zero_(); b2[j] = 0.0
    w2[j, k] = 5.0
    w4[repress].zero_(); w4[repress, j] = 30.0; b4[repress] = -5.0
    state["actor.0.weight"], state["actor.0.bias"] = w0, b0
    state["actor.2.weight"], state["actor.2.bias"] = w2, b2
    state["actor.4.weight"], state["actor.4.bias"] = w4, b4
    torch.save({**checkpoint, "policy": state}, dst)
    return k, j


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] != "make-policy":
        raise SystemExit(__doc__)
    k, j = make_policy(sys.argv[2], sys.argv[3])
    print(f"gate policy {sys.argv[3]}: first-layer unit {k}, second-layer unit {j}")
