"""The .ksv exporter writes what KartSim's own decoder reads back, with positions at the codec's precision."""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from export_ksv import export, export_model  # noqa: E402
from kart_rl import KartEnv  # noqa: E402
from kart_rl.env import NODE  # noqa: E402

REF = ROOT.parent / "参考资料" / "village_R01_AI-k1587_92304_web.ksv"
REF_FRAMES = ROOT.parent / "runs" / "demo" / "ref.frames.json"
NODE_ARGS = [NODE, "--experimental-transform-types", "--no-warnings"]


def stamps(path: Path) -> list[dict]:
    out = subprocess.run(NODE_ARGS + [str(ROOT / "tools" / "ksv-compare.mjs"), "--dump", str(path)],
                         capture_output=True, text=True, check=True, cwd=ROOT).stdout
    return json.loads(out)


def test_decoded_ghost_follows_the_recorded_trajectory(tmp_path):
    env = KartEnv(track="village_R01", vehicle=1587, laps=1, controls="keyboard", frames=2, start_offset=0.0)
    try:
        env.reset(options={"offset": 0.0})
        for _ in range(400):  # 12.8 s of full throttle
            env.step(np.array([0, 1, 0, 0, 0]))
        poses = np.array(env.poses())
    finally:
        env.close()
    out = tmp_path / "t.ksv"
    export(poses.tolist(), {"timeMs": int(poses[-1, 0])}, "village_R01", 1587, out, "AI")
    s = stamps(out)
    assert [st["time"] for st in s[:3]] == [0, 0, 1]  # begin() and the first update both stamp time 0
    assert s[71]["time"] == 70  # GO: 7 s of countdown at 100 ms
    t = poses[:, 0]
    worst = 0.0
    for st in s[72:]:  # after GO
        ms = st["time"] * 100 - 7000
        if ms > t[-1]:
            break
        x, z = np.interp(ms, t, poses[:, 1]), np.interp(ms, t, poses[:, 2])
        worst = max(worst, np.hypot(st["x"] / 10 - x, st["y"] / 10 + z))
    assert worst < 0.5  # truncation to 0.1 m plus the game's smoothed interpolation between frames


def test_model_run_directory_exports_a_decodable_ghost(tmp_path):
    from stable_baselines3 import PPO
    config = {"track": "village_R01", "vehicle": 1587, "laps": 1, "controls": "keyboard", "frames": 2}
    (tmp_path / "config.json").write_text(json.dumps(config), encoding="utf-8")
    env = KartEnv(**config)
    try:
        PPO("MlpPolicy", env, seed=0, device="cpu").save(tmp_path / "fastest_model.zip")
    finally:
        env.close()
    info = export_model(tmp_path, tmp_path / "m.ksv")
    s = stamps(tmp_path / "m.ksv")
    assert s[-1]["time"] == 70 + info["result"]["timeMs"] // 100  # last stamp at the end of the race
    assert info["bestTimeMs"] == info["result"]["timeMs"] - 16


@pytest.mark.skipif(not (REF.exists() and REF_FRAMES.exists()), reason="needs 参考资料/ and runs/demo/ref.frames.json")
def test_reference_keys_reproduce_the_reference_ghost(tmp_path):
    out = tmp_path / "ref.ksv"
    subprocess.run([sys.executable, str(ROOT / "tools" / "export_ksv.py"), "--actions", str(REF_FRAMES), "--track",
                    "village_R01", "--vehicle", "1587", "--laps", "2", "--out", str(out)], check=True, cwd=ROOT)
    ours, ref = stamps(out), stamps(REF)
    assert len(ours) == len(ref)
    for key in ("time", "x", "y", "z", "w", "qx", "qy", "qz"):
        assert max(abs(a[key] - b[key]) for a, b in zip(ours, ref)) <= 1, key
