"""Export an official-trainer (KartSim kart-train) checkpoint as one deterministic race, written as keys.

Runs on the secondary, beside kart-train-baseline (not part of any repo of upstream). It does what the upstream panel's
keys_export does (panel.py): export the actor as a driver JSON, then drive it once with webclone/bench/race_probe.py
--faithful --trajectory (official start, slot 0, no collisions or slipstream, the booster-key taps that arm the dual
booster written in as key events). The output is the upstream "指法" file (kart-ai-live-trajectory-v1).

  python tools/kt-export-keys.py <best.pt> <out.json> [--track desert_R01] [--kart 1587] [--laps 2] [--seconds 118.064]
                                 [--tas-exact | --repress]

--repress: the checkpoint is one of webclone-repress (84 inputs, a re-press-up choice). That copy's bench already starts from the
AI board's countdown and uses the TAS key order, so it is raced as it is; a re-press is a release and a press of the throttle in one
tick's events.

A light single-environment run (about 10 s of CPU), safe beside a running training.

Upstream's reset settles the locked kart for 30 ticks (the 464 ms obstacle phase); the AI board and the tool run a 7 s countdown, and
the kart's residual velocity after it differs by ~1e-4 m/s. A closed-loop AI does not care, but the exported keys then
replay open loop on the board (and in the TAS physics, which has the same start) a few metres off after
a few seconds on desert. --tas-exact therefore races a copy of webclone/bench (bench-tasexact, next to the original,
which stays untouched) whose KartEnv matches the TAS tool in the two places that make an open-loop key file diverge:
  1. reset runs the AI board's countdown (same sequence as TAS repo tools/keyboard-env.mjs countdown(), issue #11);
  2. one tick's key events go releases first, then presses, each in slot order left right up drift boost exceed down
     (keyboard-env.mjs pressKeys). Upstream dispatches each key's change in key order, so "right down, drift up" in
     one tick reaches the kart in the opposite order; a TAS frame cannot say that.
Then the exported keys replay bit-exactly in the TAS physics (tools/kt-keys-compare.mjs).
"""
import argparse
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

BASELINE = Path(os.environ.get("KT_BASELINE", r"D:\side-project\kart-train-baseline"))
WEBCLONE = BASELINE / "kart-train" / "webclone"
REPRESS = BASELINE / "kart-train" / "webclone-repress"  # tools/kt-repress-setup.py: the TAS-exact bench is already in it

COUNTDOWN_LOOP = re.compile(r"    for \(let i = 0; i < this\.preStartTicks; i\+\+\) \{.*?    v\.synchronizeClock\(this\.now\);\n", re.S)
GAME_COUNTDOWN = """    // The AI board's countdown, the tool's only start (issue #11; tools/keyboard-env.mjs countdown()): the first step at GO - 7000 only sets the
    // race clock, then 437 steps of 16 ms, GO - 6984 ... GO - 8. GO only releases the lock and synchronizes the vehicle clock (no physics step).
    this.startAt = this.now;
    const go = this.startAt;
    v.clock.lastMs = 0;
    this.now = go - 7000; this.runCoordinator();
    for (let t = go - 7000 + this.tickMs; t < go; t += this.tickMs) { this.now = t; this.runCoordinator(); }
    v.setRaceMotionLocked(false);
    this.now = go;
    const synchronize = () => v.synchronizeClock(go);
    if (this.obstacles) this.obstacles.run(this.world, go, synchronize); else synchronize();
"""


APPLY_KEYS = re.compile(r"  private applyKeys\(keys: Keys\): void \{.*?\n  \}\n", re.S)
TAS_APPLY_KEYS = """  private applyKeys(keys: Keys): void {
    const events: { action: number; down: boolean }[] = [];
    const slots = ["left", "right", "up", "drift", "boost", "exceed", "down"] as const;
    const action = Object.fromEntries(KEY_ORDER) as Record<keyof Keys, number>;
    for (const down of [false, true]) {
      for (const name of slots) {
        if (!!keys[name] === down && down !== !!this.held[name]) events.push({ action: action[name], down });
      }
    }
    for (const name of slots) this.held[name] = !!keys[name];
    if (events.length) this.acc.dispatch(events, effect => this.route(effect));
  }
"""


def tas_exact_bench():
    """webclone/bench-tasexact: bench with the TAS tool's countdown and key order in KartEnv (the original stays as it is)."""
    bench, copy = WEBCLONE / "bench", WEBCLONE / "bench-tasexact"
    shutil.rmtree(copy, ignore_errors=True)
    shutil.copytree(bench, copy)
    kartenv = (copy / "kartenv.ts").read_text("utf-8")
    kartenv, count = COUNTDOWN_LOOP.subn(lambda _: GAME_COUNTDOWN, kartenv, count=1)
    if count != 1:
        raise SystemExit("kartenv.ts has no preStartTicks loop to replace: upstream changed, re-derive the patch")
    kartenv = kartenv.replace("this.startAt = this.now + this.preStartTicks * this.tickMs;", "this.startAt = this.now;", 1)
    kartenv, count = APPLY_KEYS.subn(lambda _: TAS_APPLY_KEYS, kartenv, count=1)
    if count != 1:
        raise SystemExit("kartenv.ts has no applyKeys to replace: upstream changed, re-derive the patch")
    (copy / "kartenv.ts").write_text(kartenv, "utf-8")
    probe = (copy / "race_probe.py").read_text("utf-8")
    probe = probe.replace('"local" / "race-probe"', '"local" / "race-probe-tasexact"')
    (copy / "race_probe.py").write_text(probe, "utf-8")
    return copy


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--track", default="desert_R01")
    ap.add_argument("--kart", type=int, default=1587)
    ap.add_argument("--laps", type=int, default=2)
    ap.add_argument("--seconds", type=float, default=0.0, help="the time the trainer reported (label only)")
    ap.add_argument("--source", default="kt-s3")
    ap.add_argument("--tas-exact", action="store_true", help="start from the game's 7 s countdown, not upstream's 30-tick settle")
    ap.add_argument("--repress", action="store_true", help="a webclone-repress checkpoint (see above)")
    args = ap.parse_args()
    args.model, args.out = args.model.resolve(), args.out.resolve()  # race_probe runs from webclone/bench

    webclone = REPRESS if args.repress else WEBCLONE
    spec = importlib.util.spec_from_file_location("_kt_export_policy", webclone / "live" / "export_policy.py")
    export_policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(export_policy)
    # The same extras panel.export_task_driver passes for the default race (个人, 国服, 标准 = speed 7) of kt-s3's config.
    extra = {"kart": args.kart, "kartName": f"车型 {args.kart}", "finishDriftGuard": False, "finishAware": True,
             "equalBranches": False, "mode": "个人", "speedVersion": "国服", "speedTier": "标准", "speed": 7, "booster": 0}
    bench = webclone / "bench" if args.repress else tas_exact_bench() if args.tas_exact else WEBCLONE / "bench"
    env = dict(os.environ)
    env["PATH"] = str(BASELINE / ".tools" / "node") + os.pathsep + env["PATH"]
    env["PYTHONUTF8"] = "1"
    with tempfile.TemporaryDirectory(prefix="kt-export-") as scratch:
        scratch = Path(scratch)
        driver = scratch / "driver.json"
        export_policy.export(args.model, driver, args.track, args.track, args.laps, args.seconds, args.source, extra)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        done = subprocess.run([
            sys.executable, "-X", "utf8", "-u", str(bench / "race_probe.py"),
            "--driver", str(driver), "--out", str(scratch / "race.json"), "--seconds", "300",
            "--racers", "1", "--no-collisions", "--no-slipstream", "--no-catchup", "--faithful",
            "--trajectory", str(args.out),
        ], cwd=bench, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
            creationflags=0x08000000)
    sys.stdout.write((done.stdout + done.stderr)[-600:] + "\n")
    if done.returncode != 0 or not args.out.is_file():
        raise SystemExit("export failed")
    data = json.loads(args.out.read_text("utf-8"))
    race = data["race"]
    sys.stdout.write(f"wrote {args.out}: state={race['state']} raceMs={race['raceMs']} ticks={race['ticks']} "
                     f"dualBoostTaps={race.get('dualBoostTaps')} dualBoostAuto={race.get('dualBoostAuto')}\n")


if __name__ == "__main__":
    main()
