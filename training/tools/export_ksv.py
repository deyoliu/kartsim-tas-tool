"""Race a model deterministically and write the race as a KartSim web ghost (.ksv).

Load the file in kartweb.app: SIM menu > 影子记录 > 导入影子(.ksv). It plays as a ghost in time attack.

  python tools/export_ksv.py runs/<name>                    # fastest_model.zip, else best_model.zip, else latest.zip
  python tools/export_ksv.py path/model.zip --out x.ksv --laps 2 --track village_R01 --vehicle 1587
  python tools/export_ksv.py --actions runs/demo/ref.frames.json --track village_R01 --vehicle 1587 --laps 2 --out ref.ksv

Controls and frames per decision come from the run's config.json (as evaluate.py does); --actions replays a
per-frame action list (tools/ref_keys.py output) with 1 frame per decision. Poses come from the env itself
(server `poses` command, one per 16 ms frame); tools/ksv-export.mjs encodes them with KartSim's own codec.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from kart_rl import TRACKS, KartEnv  # noqa: E402
from kart_rl.env import CREATE_NO_WINDOW, NODE  # noqa: E402

# The game's displayed time is one frame (16 ms) more than the ghost's bestTimeMs: the same keys give
# 92320 ms here and bestTimeMs 92304 in the web file village_R01_AI-k1587_92304_web.ksv.
FRAME_MS = 16
MODELS = ("fastest_model.zip", "best_model.zip", "latest.zip")


def pick_model(target: Path) -> tuple[Path, dict]:
    run_dir = target if target.is_dir() else target.parent
    cfg = run_dir / "config.json"
    config = json.loads(cfg.read_text(encoding="utf-8")) if cfg.exists() else {}
    if target.is_dir():
        found = next((target / m for m in MODELS if (target / m).exists()), None)
        if found is None:
            raise SystemExit(f"{target} 裡沒有模型檔")
        target = found
    return target, config


def race(env: KartEnv, decide, offset: float) -> dict:
    obs, _ = env.reset(options={"offset": offset})
    i = 0
    while True:
        action = decide(obs, i)
        i += 1
        obs, _, terminated, truncated, info = env.step(action)
        if terminated or truncated:
            return info["result"]


def export(poses: list, result: dict, track: str, vehicle: int, out: Path, player: str) -> dict:
    payload = {"poses": poses, "track": track, "kart": vehicle, "playerName": player,
               "bestTimeMs": int(result["timeMs"]) - FRAME_MS}
    with tempfile.TemporaryDirectory() as tmp:
        data = Path(tmp) / "poses.json"
        data.write_text(json.dumps(payload), encoding="utf-8")
        out.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([NODE, "--experimental-transform-types", "--no-warnings", str(ROOT.parent / "tools" / "ksv-export.mjs"),
                        str(data), str(out)], check=True, cwd=ROOT,
                       creationflags=CREATE_NO_WINDOW if sys.platform == "win32" else 0)
    return payload


def export_model(target: Path, out: Path, track=None, vehicle=None, laps=None, offset=0.0, player="AI") -> dict:
    """Race `target` (run dir or model zip) and write `out`. Returns {result, model, bestTimeMs}."""
    from stable_baselines3 import PPO
    model_path, config = pick_model(target)
    for key in ("midStart", "demoStart", "demoFile"):  # official start only
        config.pop(key, None)
    for key, value in (("track", track), ("vehicle", vehicle), ("laps", laps)):
        if value is not None:
            config[key] = value
    model = PPO.load(model_path, device="cpu")
    env = KartEnv(**config)
    try:
        result = race(env, lambda obs, i: model.predict(obs[:model.observation_space.shape[0]], deterministic=True)[0], offset)
        poses = env.poses()
    finally:
        env.close()
    payload = export(poses, result, config.get("track", "village_R01"), config["vehicle"], out, player)
    return {"result": result, "model": model_path, "bestTimeMs": payload["bestTimeMs"]}


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("target", type=Path, nargs="?", help="run directory or model .zip")
    p.add_argument("--actions", type=Path, help="per-frame action list (JSON) instead of a model")
    p.add_argument("--track", choices=TRACKS)
    p.add_argument("--vehicle", type=int)
    p.add_argument("--laps", type=int)
    p.add_argument("--offset", type=float, default=0.0, help="start slot offset in m (default 0)")
    p.add_argument("--player", default="AI")
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()

    if a.actions:
        actions = json.loads(a.actions.read_text(encoding="utf-8"))
        track, vehicle = a.track or "village_R01", a.vehicle or 1587
        env = KartEnv(track=track, vehicle=vehicle, laps=a.laps or 1, controls="keyboard", frames=1, start_offset=0.0)
        try:
            result = race(env, lambda obs, i: np.array(actions[min(i, len(actions) - 1)]), a.offset)
            poses = env.poses()
        finally:
            env.close()
        payload = export(poses, result, track, vehicle, a.out, a.player)
        info = {"result": result, "bestTimeMs": payload["bestTimeMs"]}
    elif a.target:
        info = export_model(a.target, a.out, a.track, a.vehicle, a.laps, a.offset, a.player)
    else:
        raise SystemExit("給模型或 --actions")
    r = info["result"]
    print(f"{a.out}: {r['reason']} time {r['timeMs'] / 1000:.3f}s collisions {r['collisions']} "
          f"bestTimeMs {info['bestTimeMs']}")


if __name__ == "__main__":
    main()
