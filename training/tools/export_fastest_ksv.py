"""Export every run's fastest_model.zip as a web ghost: runs/ksv/<run>-<seconds>.ksv, newest 20 kept.

  .venv/Scripts/python tools/export_fastest_ksv.py [--keep 20] [--force]

A run is skipped while its ksv is newer than its fastest_model.zip, so the script is cheap to run after each
new record. A model that cannot race (for example an older observation layout) is reported and skipped.
"""
from __future__ import annotations

import argparse
import time
import sys
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))
from export_ksv import export_model  # noqa: E402

RUNS = ROOT / "runs"
OUT = RUNS / "ksv"


def up_to_date(run: str, model: Path) -> bool:
    return any(f.stat().st_mtime >= model.stat().st_mtime for f in OUT.glob(f"{run}-*.ksv"))


def prune(keep: int) -> None:
    files = sorted(OUT.glob("*.ksv"), key=lambda f: f.stat().st_mtime, reverse=True)
    for old in files[keep:]:
        old.unlink()


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--keep", type=int, default=20)
    p.add_argument("--force", action="store_true", help="re-export runs whose ksv is already current")
    p.add_argument("--every", type=float, default=0, help="minutes between passes; 0 = one pass")
    a = p.parse_args()
    while True:
        export_all(a.force, a.keep)
        if not a.every:
            return
        time.sleep(a.every * 60)


def export_all(force: bool, keep: int) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for model in sorted(RUNS.glob("*/fastest_model.zip"), key=lambda m: m.stat().st_mtime):
        run = model.parent.name
        if not force and up_to_date(run, model):
            print(f"{run}: ksv is current")
            continue
        tmp = OUT / f"{run}-tmp.ksv"
        try:
            info = export_model(model.parent, tmp)
        except Exception:  # one broken run must not stop the others
            print(f"{run}: skipped\n{traceback.format_exc(limit=1)}")
            tmp.unlink(missing_ok=True)
            continue
        r = info["result"]
        if not r.get("completed"):
            print(f"{run}: did not finish ({r['reason']}, {r['progress']:.0%}); no ghost written")
            tmp.unlink(missing_ok=True)
            continue
        for old in OUT.glob(f"{run}-*.ksv"):
            if old != tmp:
                old.unlink()
        final = OUT / f"{run}-{r['timeMs'] / 1000:.3f}s.ksv"
        tmp.replace(final)
        print(f"{run}: {final.name} ({r['collisions']} collisions)")
    prune(keep)


if __name__ == "__main__":
    main()
