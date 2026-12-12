"""Segment practice result as a whole race (TAS repo #12).

The race starts on a key file's real state at frame --from (the keys drive it there), a segment model drives until the
kart passes where those keys are at frame --to, and a tail model (the model whose race the key file is, or any closed-loop
model) drives on to the finish. The old keys after the segment cannot follow a changed kart: desert keys go off the road
when the start moves 0.0001 m (TAS repo tools/tas-robustness.mjs), so the rest of the race needs a driver that reacts.

Writes the whole race as a TAS .frames.json (the key file's first --from frames, then the models' keys per frame) and
prints its finish. With the tail model as the segment model too, the keys of a race that model drove come back unchanged
(the check that the segment start is the real state).

  python tools/segment_eval.py --keys runs/demo/desert-117344.frames.json --from 1500 --to 1950 \
      --segment-model runs/seg-a/fastest_model.zip --tail-model runs/desert-v10c/latest.zip --out runs/seg-a/race.frames.json
"""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from kart_rl.env import KartEnv  # noqa: E402
from tools.demo import decode_keys  # noqa: E402


def race(keys: Path, start: int, end: int, segment_model: Path, tail_model: Path, track: str, vehicle: int, laps: int) -> tuple[list, dict]:
    from stable_baselines3 import PPO
    seg, tail = PPO.load(segment_model, device="cpu"), PPO.load(tail_model, device="cpu")
    run_config = tail_model.parent / "config.json"
    config = json.loads(run_config.read_text(encoding="utf-8")) if run_config.exists() else {}
    frames = int(config.get("frames", 2))
    env = KartEnv(track=track, vehicle=vehicle, laps=laps, controls="keyboard", frames=frames, start_offset=0.0,
                  holdThrottle=config.get("holdThrottle", False), guardRepress=config.get("guardRepress", False),
                  segmentFile=str(keys.resolve()), segmentFrom=start, segmentTo=end, segmentSeconds=600, segmentTail=True)
    try:
        obs, _ = env.reset(options={"offset": 0.0})
        reached, handover = False, None
        for decision in range(100_000):
            model = tail if reached else seg
            action, _ = model.predict(obs[:model.observation_space.shape[0]], deterministic=True)
            obs, _, term, trunc, info = env.step(action)
            if info.get("reached") and not reached:
                reached, handover = True, decision + 1
            if term or trunc:
                result = info["result"]
                break
    finally:
        env.close()
    decisions = decode_keys(result["keys"], result.get("represses", ""))
    # a decision presses its keys once and holds them for `frames` frames: a re-press belongs to its first frame only
    per_frame = [[d[0]] + [k if f == 0 else min(k, 1) for k in d[1:]] + [0] for d in decisions for f in range(frames)]
    prefix = json.loads(keys.read_text(encoding="utf-8"))[:start]
    result["handoverFrame"] = start + handover * frames if handover else None
    return [list(k) + [0] * (6 - len(k)) for k in prefix] + per_frame, result


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--keys", type=Path, required=True, help="TAS .frames.json the segment starts on")
    p.add_argument("--from", dest="start", type=int, required=True, help="segment start frame (from GO)")
    p.add_argument("--to", dest="end", type=int, required=True, help="segment end: where --keys are at this frame")
    p.add_argument("--segment-model", type=Path, required=True)
    p.add_argument("--tail-model", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--track", default="desert_R01")
    p.add_argument("--vehicle", type=int, default=1587)
    p.add_argument("--laps", type=int, default=2)
    a = p.parse_args()
    keys, result = race(a.keys, a.start, a.end, a.segment_model, a.tail_model, a.track, a.vehicle, a.laps)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(keys), encoding="utf-8")
    print(json.dumps({"out": str(a.out), "completed": result["completed"], "reason": result["reason"], "timeMs": result["timeMs"],
                      "frames": round(result["timeMs"] / 16), "collisions": result["collisions"], "handoverFrame": result["handoverFrame"]}))


if __name__ == "__main__":
    main()
