"""runs/<name>/best.frames.json + best.json: the fastest completed training race, for the panel's game view.

The panel's big "目前最佳" number is the fastest completed full race from GO among the training episodes
(PanelFeed.best). Each such episode's result carries its effective keys per decision (`keys`, `represses`: after the
holdThrottle / guardRepress rewrites) and `startOffset`, the grid slot it started in, so the race is exactly
reproducible: the game page (TAS repo tas/src/game/replay.ts) starts the kart at `offset` and plays the frames.

  best.frames.json   one [steer, up, shift, ctrl, charger] per 16 ms frame (a re-press is 2, on its first frame only)
  best.json          {timeMs, offset, frames, timesteps, source: "training", ...}; written last: it means "frames ready"

Verify against the TAS tool's physics (kart-core, from kart-core/):
  race-run <KartSim dir> <runs/name/best.frames.json> <track> <vehicle> <laps> <offset>   (finish frame * 16 ms == timeMs)
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

from tools.demo import decode_keys, per_frame


def _write_atomic(path: Path, text: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def frames_of(result: dict, frames_per_decision: int) -> list[list[int]]:
    return per_frame(decode_keys(result["keys"], result.get("represses", "")), frames_per_decision)


def write_best(run_dir: Path, result: dict, timesteps: int, config: dict) -> int:
    """Publish a finished full race as the run's best. Returns the number of 16 ms frames."""
    frames = frames_of(result, config["frames"])
    _write_atomic(run_dir / "best.frames.json", json.dumps(frames, separators=(",", ":")))
    info = {"timeMs": result["timeMs"], "offset": result["startOffset"], "timesteps": timesteps, "frames": len(frames),
            "frameMs": 16, "track": config["track"], "vehicle": config["vehicle"], "laps": config["laps"],
            "collisions": result.get("collisions"), "nitros": result.get("nitros"), "source": "training",
            "updated": int(time.time() * 1000)}
    _write_atomic(run_dir / "best.json", json.dumps(info))
    return len(frames)
