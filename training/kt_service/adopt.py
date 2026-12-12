"""Turn an existing trainer run (and the panel feed of its chain) into a branch of the service. Read-only on the sources: it copies."""
from __future__ import annotations

import json
import time
from pathlib import Path

from .exporter import Exporter, thin_curve
from .model import Branch, Segment
from .store import Store, atomic_copy, atomic_write, read_json
from .trainer import read_progress

# trainer config.json key -> the flag it was started with; these are the reward and recipe settings a continued segment must keep
FLAG_KEYS = ("repeat", "gauge_reward", "mini_boost_reward", "low_speed_exceed_reward", "wall_penalty", "wall_speed_penalty", "local_wall_penalty",
             "local_section_start", "local_section_end", "official", "lr", "entropy")


def rewards_of(config: dict) -> dict[str, float]:
    return {"--" + key.replace("_", "-"): config[key] for key in FLAG_KEYS if isinstance(config.get(key), (int, float)) and not isinstance(config.get(key), bool)}


def adopt(store: Store, exporter: Exporter, run_dir: Path, name: str, track: str | None, kart: int | None, panel_dir: Path | None,
          trained_seconds: int | None, say=print) -> Branch:
    config = read_json(run_dir / "config.json", {}) or {}
    track, kart = track or config.get("map"), kart or config.get("kart")
    if not track or not kart:
        raise SystemExit("give --track and --kart (the run folder has no config.json to read them from)")
    for needed in ("last.pt", "best.pt"):
        if not (run_dir / needed).is_file():
            raise SystemExit(f"{run_dir} has no {needed}")

    history = (read_json(panel_dir / "history.json", []) or []) if panel_dir else []
    panel = (read_json(panel_dir / "panel.json", {}) or {}) if panel_dir else {}
    walls = [p[2] for p in history if len(p) > 2]
    first_wall = min(walls) if walls else None
    if trained_seconds is None:
        trained_seconds = int(max(walls) - min(walls)) if walls else 0
    stats = None
    if panel_dir and (panel_dir / "best.frames.json").is_file():  # checked before anything is written: a failed adopt leaves no half branch
        stats = exporter.replay(panel_dir / "best.frames.json", track, kart)
        if not stats.finished:
            raise SystemExit("best.frames.json does not replay to its last frame in the tool's physics; not adopted")
    now = time.time()
    progress = read_progress(run_dir, int(rewards_of(config).get("--repeat", 2)))
    # the adopted run's episodes: its own count when its progress.csv has the column, else the estimate of trainer.estimated_episodes (None: no rounds to count)
    branch = store.create_branch(track, kart, name, rewards_of(config), "fixed", forked_episodes=progress.episodes if progress.rows else None)
    branch.segments.append(Segment(f"adopted-{run_dir.name}", now - trained_seconds, now, progress.decisions))
    store.save_branch(branch)
    bdir = store.branch_dir(track, kart, branch.id)
    for needed in ("last.pt", "best.pt"):
        atomic_copy(run_dir / needed, bdir / needed)
    say(f"branch {branch.id} ({name}) of {track}~{kart}: checkpoints copied, trained {trained_seconds} s, flags {branch.rewards}")
    settings, selection, orphan = store.load_service()
    if selection is None:  # the service shows the selected branch (stopped) at its start: the tool's training row has something to fill itself from
        store.save_service(settings, branch.selection, orphan)

    published = panel.get("published") or []  # [[wall epoch, seconds]]: every TAS-verified export that beat the ones before it
    curve = [[max(0, min(trained_seconds, int(wall - first_wall))), seconds] for wall, seconds in published if first_wall is not None]
    if stats is not None:
        if curve and abs(curve[-1][1] - stats.timeMs / 1000) < 1e-6:
            curve.pop()  # publish() writes the closing point itself
        atomic_write(bdir / "history.json", json.dumps(thin_curve(curve), separators=(",", ":")))
        exporter.publish(branch, panel_dir / "best.frames.json", stats, f"adopted from {panel_dir.name}", trained_seconds, first=False)
        say(f"best race published: {stats.timeMs / 1000:.3f} s, {stats.collisions} wall hits, nitro {stats.nitroShare:.1%}, links {stats.links}, exceeds {stats.exceeds}")
    elif curve:
        atomic_write(bdir / "history.json", json.dumps(thin_curve(curve), separators=(",", ":")))
    return branch
