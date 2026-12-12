"""Re-check the repress sweep's exports that the TAS physics did not replay (replay_ok 0) against the TAS physics as it is now.

When the TAS physics was wrong, not the export (2026-12-07: tools/transform-animation.mjs ended 1587's 666 ms animation clips after
a guessed 300 ms, so a nitro right after a dual booster was ~18% weaker than in the game and in the trainer), the sweep has
already marked good races replay_ok 0 and will not look at them again (their checkpoints are in its `seen`). This converts
each such export again, link-scans it with the current tools and appends a corrected row to sweep.csv (same time, name, sha, run).
The panel's feed, the chain's stall rule (Stage-Best) and a restarted sweep read the corrected rows. The fastest replayable
export becomes the sweep's best.* and is published like the sweep does (only if faster than the panel's best).

  python tools/kt-sweep-rescan.py [--since 1207-1400] [--no-publish]

Secondary only; one link scan (one node process at below-normal priority, about 10 s) per row, safe beside a training.
"""
import argparse
import csv
import importlib.util
import shutil
from pathlib import Path

spec = importlib.util.spec_from_file_location("kt_export_sweep", Path(__file__).resolve().parent / "kt-export-sweep.py")
sweep_tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sweep_tool)


def main():
    import ctypes  # below normal priority, children inherit it: the training keeps the cores
    ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x4000)
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", default="", help="only rows from this MMdd-HHmm on")
    ap.add_argument("--no-publish", action="store_true")
    args = ap.parse_args()
    sweep = sweep_tool.PPO / "runs" / "kt-repress" / "sweep"
    log = sweep / "sweep.csv"
    rows = list(csv.DictReader(log.open(encoding="utf-8", newline="")))
    latest = {r["sha"]: r for r in rows}  # a sha's last row is its verdict (an earlier rescan included)
    best = min((int(r["ticks"]) for r in latest.values() if r["ticks"] and r.get("replay_ok", "1") != "0"), default=None)
    fastest = None
    for r in latest.values():
        if not r["ticks"] or r.get("replay_ok") != "0" or r["time"] < args.since:
            continue
        stem = f"{r['time']}-{r['name']}-{r['sha']}"
        keys = sweep / f"{stem}.keys.json"
        frames = sweep_tool.to_frames(keys) if keys.is_file() else None
        if not frames:
            print(f"{stem}: no keys file or conversion failed, skipped", flush=True)
            continue
        metrics = sweep_tool.link_metrics(frames)
        with log.open("a", encoding="utf-8", newline="") as stream:
            csv.writer(stream).writerow([r["time"], r["name"], r["sha"], r["ticks"], r["seconds"], r["run"], *metrics])
        ok = metrics[sweep_tool.LINK_COLUMNS.index("replay_ok") - 1] == 1
        print(f"{stem}: {r['seconds']} s replay_ok {int(ok)} collisions {metrics[-1]}", flush=True)
        if ok and (fastest is None or int(r["ticks"]) < int(fastest[0]["ticks"])):
            fastest = (r, keys, frames)
    if fastest and (best is None or int(fastest[0]["ticks"]) < best):
        r, keys, frames = fastest
        shutil.copyfile(keys, sweep / "best.keys.json")
        shutil.copyfile(sweep / "pt" / f"{r['time']}-{r['name']}-{r['sha']}.pt", sweep / "best.pt")
        shutil.copyfile(frames, sweep / "best.frames.json")
        print(f"new sweep best {r['seconds']} s ({r['time']}-{r['name']}-{r['sha']})", flush=True)
        if not args.no_publish:
            sweep_tool.publish(frames, int(r["ticks"]), f"kt-{r['run']}-sweep-{r['time']}-rescan")


if __name__ == "__main__":
    main()
