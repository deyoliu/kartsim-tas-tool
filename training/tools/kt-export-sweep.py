"""Watch the official trainer's kt-s3 run (and later steps) and keep the fastest TAS-exact export of its checkpoints.

Every INTERVAL seconds it snapshots best.pt, last.pt, eval.pt and farthest.pt (training overwrites them), exports each new
one with tools/kt-export-keys.py --tas-exact and appends the result to runs/kt-export/sweep/sweep.csv. The fastest
finished race so far is kept as runs/kt-export/sweep/best.keys.json (+ best.pt). Stops after the run has been quiet for
QUIET seconds (its last export included). One export is one light node process (~10 s), safe beside the training.

  python -u tools/kt-export-sweep.py [--run kt-s3 kt-s4] [--interval 600]

--repress: the runs of webclone-repress (tools/kt-repress-setup.py; --run kt-l1 kt-l2 kt-l3). Checkpoints are exported with
`kt-export-keys.py --repress` into their own sweep (runs/kt-repress/sweep), and every finished export is also scanned for links
(tools/link-scan.mjs: throttle re-presses, drift-exit windows opened / used, links = mini-boost restarted while the previous one still
runs [link_end: with at most 0.08 s left, the paid kind], mini-boosts over a running nitro, isolated boosts) into extra columns of its sweep.csv. The panel's best is only replaced by a race faster than the one it shows.
"""
import argparse
import csv
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

BASELINE = Path(os.environ.get("KT_BASELINE", r"D:\side-project\kart-train-baseline"))
PPO = Path(__file__).resolve().parent.parent
TAS = Path(os.environ.get("TAS_REPO", r"D:\side-project\kartrider-tas-tool"))  # the TAS repo: node, tas-verify, runs/demo
QUIET = 900
LINK_COLUMNS = ["run", "represses", "windows", "used", "boosts", "links", "link_end", "over_nitro", "isolated", "replay_ok", "collisions"]


def run_hidden(cmd, **kwargs):
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=0x08000000, **kwargs)


def export(pt, out, repress):
    done = run_hidden([sys.executable, "-X", "utf8", str(PPO / "tools" / "kt-export-keys.py"), str(pt), str(out),
                       "--repress" if repress else "--tas-exact"])
    if done.returncode != 0 or not out.is_file():
        print((done.stdout + done.stderr)[-400:], flush=True)
        return None
    race = json.loads(out.read_text("utf-8"))["race"]
    return race["ticks"] if race["state"] == "finished" else None


NODE = BASELINE / ".tools" / "node" / "node.exe"


def to_frames(keys):
    frames = keys.with_suffix("").with_suffix(".frames.json")
    done = run_hidden([str(NODE), str(PPO / "tools" / "kt-keys-to-frames.mjs"), str(keys), str(frames)])
    return frames if done.returncode == 0 and frames.is_file() else None


def link_metrics(frames):
    """Link scan of a verified export: re-presses, windows (opened / used), boosts, links (restart of a running boost, and those with <= 0.08 s left), boosts over a running nitro, isolated boosts."""
    out = frames.with_suffix(".link.json")
    lab = TAS / "external" / "KartSim" / "kart-ai-lab"
    done = run_hidden([str(NODE), "--import", "./src/bootstrap.mjs", str(PPO / "tools" / "link-scan.mjs"), str(frames), "--gap", "0.4",
                       "--json", str(out)], cwd=lab)
    if done.returncode != 0 or not out.is_file():
        print("  link-scan failed:", (done.stdout + done.stderr)[-300:], flush=True)
        return [""] * (len(LINK_COLUMNS) - 1)
    scan = json.loads(out.read_text("utf-8"))
    out.unlink()
    return [scan["keyStats"]["repressUp"], scan["windows"], scan["used"], len(scan["boosts"]),
            sum(b["kind"] == "link" for b in scan["boosts"]), sum(b["kind"] == "link" and b["left44"] <= 0.0801 for b in scan["boosts"]),
            sum(b["kind"] == "over-nitro" for b in scan["boosts"]), sum(b["kind"] == "isolated" for b in scan["boosts"]), int(bool(scan["finished"])), scan["collisions"]]


def shown_ms():
    shown = PPO / "runs" / "kt-desert" / "best.json"
    return json.loads(shown.read_text("utf-8")).get("timeMs") if shown.is_file() else None


def game_verify(frames, ticks):
    """A newly published best, rerun in the game's own code from the countdown (TAS repo tools/tas-verify.mjs on the panel server's game page,
    headless, below normal priority like this process). When the game finishes on the same frame with every position within 1e-4 m, the keys are
    saved as <TAS repo>/runs/demo/kt-desert-<ms>.frames.json: kt-feed.py lists that folder as game-verified."""
    node = TAS / "bin" / "node.exe"
    if not node.is_file() or (TAS / "runs" / "demo" / f"kt-desert-{ticks * 16}.frames.json").is_file():
        return
    try:
        done = run_hidden([str(node), "--import", "./src/bootstrap.mjs", "../../../tools/tas-verify.mjs", str(frames), "--track", "desert_R01",
                           "--vehicle", "1587", "--web", "http://127.0.0.1:8801"], cwd=TAS / "external" / "KartSim" / "kart-ai-lab",
                          env=dict(os.environ, PLAYWRIGHT_CORE=str(TAS / "bin" / "playwright-core")), timeout=1500)
    except subprocess.TimeoutExpired:
        print("  game verify: timed out", flush=True)
        return
    print("  game verify:", "same finish frame and positions" if done.returncode == 0 else "FAILED", (done.stdout + done.stderr).strip()[-200:], flush=True)
    if done.returncode == 0:
        shutil.copyfile(frames, TAS / "runs" / "demo" / f"kt-desert-{ticks * 16}.frames.json")


def publish(frames, ticks, note):
    """Make a fastest export the panel's best (headline and game replay), unless the panel already shows a faster race."""
    now = shown_ms()
    if now is not None and ticks * 16 >= now:
        return
    done = run_hidden([sys.executable, "-X", "utf8", str(PPO / "tools" / "kt-publish-best.py"), str(frames), "--time-ms", str(ticks * 16),
                       "--note", note])
    print("  publish:", (done.stdout + done.stderr).strip()[-200:], flush=True)
    if done.returncode == 0:
        game_verify(frames, ticks)


def train_records(run, run_name, sweep, log, seen):
    """Record training races (runs/<step>/train-records/<ms>.frames.json, written by the patched env: the keys of a sampled race no checkpoint
    drives again). The fastest unseen one that would beat the shown best is replayed in the TAS physics (link scan); it is published only
    when it finishes on its last frame, in the time of its name."""
    shown = shown_ms()
    fresh = sorted((int(p.name.split(".")[0]), p) for p in (run / "train-records").glob("*.frames.json") if f"train-{run_name}-{p.name}" not in seen)
    for ms, source in fresh:
        seen.add(f"train-{run_name}-{source.name}")
    for ms, source in fresh[:3]:  # fastest first; a pass tries at most three
        if shown is not None and ms >= shown:
            return
        stamp = time.strftime("%m%d-%H%M")
        frames = sweep / f"{stamp}-train-{ms}.frames.json"
        shutil.copyfile(source, frames)
        ticks = len(json.loads(frames.read_text("utf-8")))
        extra = [run_name, *link_metrics(frames)]
        good = ticks * 16 == ms and extra[LINK_COLUMNS.index("replay_ok")] == 1
        with log.open("a", encoding="utf-8", newline="") as stream:
            csv.writer(stream).writerow([stamp, "train", str(ms), ticks if good else "", f"{ms / 1000:.3f}" if good else "", *extra])
        print(f"{stamp} train {ms / 1000:.3f} s: {'replayed by the TAS physics' if good else 'NOT REPLAYED BY THE TAS PHYSICS, not published'} {extra[1:]}", flush=True)
        if good:
            publish(frames, ticks, f"kt-{run_name}-train-{stamp}")
            return


def main():
    import ctypes  # below normal priority, children inherit it: the training keeps the cores
    ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x4000)
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", nargs="+", default=["kt-s3"], help="runs in order: each is swept until quiet, then the next one is awaited")
    ap.add_argument("--interval", type=int, default=600)
    ap.add_argument("--repress", action="store_true", help="webclone-repress runs (see above)")
    ap.add_argument("--sweep-dir", help="keep the sweep (csv, checkpoints, exports) here instead of runs/kt-repress|kt-export/sweep (tests)")
    ap.add_argument("--quiet", type=int, default=QUIET, help="seconds without a progress.csv write that end a run's sweep")
    args = ap.parse_args()
    runs = BASELINE / "kart-train" / ("webclone-repress" if args.repress else "webclone") / "rl" / "runs"
    sweep = Path(args.sweep_dir) if args.sweep_dir else PPO / "runs" / ("kt-repress" if args.repress else "kt-export") / "sweep"
    (sweep / "pt").mkdir(parents=True, exist_ok=True)
    log = sweep / "sweep.csv"
    seen, best = set(), None
    if log.is_file():
        for row in csv.DictReader(log.open(encoding="utf-8")):
            seen.add(row["sha"])
            if row["name"] == "train":  # a record training race: published, but best.keys.json / best.pt stay the fastest checkpoint export
                continue
            if row["ticks"] and row.get("replay_ok", "1") != "0" and (best is None or int(row["ticks"]) < best):
                best = int(row["ticks"])
    if best and (sweep / "best.keys.json").is_file():  # a restart makes the panel catch up with the kept fastest
        frames = to_frames(sweep / "best.keys.json")
        if frames:
            publish(frames, best, "kt-sweep-restart")
    for run_name in args.run:
        run = runs / run_name
        while not (run / "progress.csv").is_file():  # a later step of the chain has not started yet
            time.sleep(60)
        while True:
            quiet = time.time() - (run / "progress.csv").stat().st_mtime > args.quiet
            for name in ("best", "last", "eval", "farthest"):
                source = run / f"{name}.pt"
                if not source.is_file():
                    continue
                data = source.read_bytes()
                sha = hashlib.sha256(data).hexdigest()[:12]
                if sha in seen:
                    continue
                seen.add(sha)
                stamp = time.strftime("%m%d-%H%M")
                pt = sweep / "pt" / f"{stamp}-{name}-{sha}.pt"
                pt.write_bytes(data)
                keys = sweep / f"{stamp}-{name}-{sha}.keys.json"
                ticks = export(pt, keys, args.repress)
                frames = to_frames(keys) if ticks else None
                extra = [run_name, *(link_metrics(frames) if args.repress and frames else [""] * (len(LINK_COLUMNS) - 1))] if args.repress else []
                # the export is the race the trainer drove; it only counts when the TAS physics replays it to the same last frame (link-scan "finished").
                # A tick that mixes a dual-booster tap with other key changes can break that, and a published best must replay.
                good = ticks if not args.repress or not frames or extra[LINK_COLUMNS.index("replay_ok")] == 1 else None
                with log.open("a", encoding="utf-8", newline="") as stream:
                    writer = csv.writer(stream)
                    if log.stat().st_size == 0:
                        writer.writerow(["time", "name", "sha", "ticks", "seconds", *(LINK_COLUMNS if args.repress else [])])
                    writer.writerow([stamp, name, sha, ticks or "", f"{ticks * 0.016:.3f}" if ticks else "", *extra])
                print(f"{stamp} {name} {sha}: {ticks and f'{ticks * 0.016:.3f} s'} {extra[1:] if extra else ''}{'' if good == ticks else '  NOT REPLAYED BY THE TAS PHYSICS, not published'}", flush=True)
                if good and (best is None or good < best):
                    best = good
                    shutil.copyfile(keys, sweep / "best.keys.json")
                    shutil.copyfile(pt, sweep / "best.pt")
                    print(f"  new best {ticks * 0.016:.3f} s", flush=True)
                if good and frames:
                    publish(frames, good, f"kt-{run_name}-sweep-{stamp}")
                    if best == good:
                        shutil.copyfile(frames, sweep / "best.frames.json")
                if not ticks:
                    keys.unlink(missing_ok=True)
            if args.repress:
                train_records(run, run_name, sweep, log, seen)
            if quiet:
                break
            time.sleep(args.interval)

        print(f"{run_name} is quiet", flush=True)
    print("run is quiet: done", flush=True)

if __name__ == "__main__":
    main()
