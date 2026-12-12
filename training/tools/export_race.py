"""Drive one checkpoint of the re-press trainer through one deterministic race and write the keys (kart-ai-live-trajectory-v1).

The same thing `kt-export-keys.py --repress` does, for any track, kart and lap count, and for a trainer copy anywhere (the training service
runs it as a child so that it never imports torch). The copy's bench already starts from the AI board's countdown and uses the TAS key order.

  python tools/export_race.py <checkpoint.pt> <out.keys.json> --copy-dir <trainer root>/kart-train/webclone-repress --node-dir <dir with node.exe>
                              --track forest_R02 --kart 1587 --laps 2
"""
import argparse
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--copy-dir", type=Path, required=True)
    ap.add_argument("--node-dir", type=Path, required=True)
    ap.add_argument("--track", required=True)
    ap.add_argument("--kart", type=int, required=True)
    ap.add_argument("--laps", type=int, default=2)
    args = ap.parse_args()
    args.model, args.out = args.model.resolve(), args.out.resolve()  # race_probe runs from the bench folder

    spec = importlib.util.spec_from_file_location("_kt_export_policy", args.copy_dir / "live" / "export_policy.py")
    export_policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(export_policy)
    extra = {"kart": args.kart, "kartName": f"车型 {args.kart}", "finishDriftGuard": False, "finishAware": True,
             "equalBranches": False, "mode": "个人", "speedVersion": "国服", "speedTier": "标准", "speed": 7, "booster": 0}
    bench = args.copy_dir / "bench"
    env = dict(os.environ, PATH=str(args.node_dir) + os.pathsep + os.environ["PATH"], PYTHONUTF8="1")
    with tempfile.TemporaryDirectory(prefix="kt-export-") as scratch:
        driver = Path(scratch) / "driver.json"
        export_policy.export(args.model, driver, args.track, args.track, args.laps, 0.0, "tool", extra)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        done = subprocess.run([sys.executable, "-X", "utf8", "-u", str(bench / "race_probe.py"), "--driver", str(driver),
                               "--out", str(Path(scratch) / "race.json"), "--seconds", "300", "--racers", "1", "--no-collisions",
                               "--no-slipstream", "--no-catchup", "--faithful", "--trajectory", str(args.out)],
                              cwd=bench, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
                              creationflags=0x08000000)
    if done.returncode != 0 or not args.out.is_file():
        sys.stdout.write((done.stdout + done.stderr)[-600:] + "\n")
        raise SystemExit("export failed")
    race = json.loads(args.out.read_text("utf-8"))["race"]
    sys.stdout.write(json.dumps({"state": race["state"], "ticks": race["ticks"]}) + "\n")


if __name__ == "__main__":
    main()
