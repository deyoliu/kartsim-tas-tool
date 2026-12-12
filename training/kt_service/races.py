"""The finished timed test races of every branch (#40): the dots behind the progress curve, so the typical level of the training can be seen next to the best line.

One file per branch, `races.json`: {"marks": {segment name: last round taken}, "pairs": [[trained seconds, race seconds], ...], "logFilled": bool}.
A pair is one timed test race of the trainer that finished (progress.csv: `race_outcome` finished, `race_s`). Its time axis is the one of the best line
(`Branch.lineage_seconds`): what came before the fork, plus the segments before it, plus the race's own `hours` in its segment.
A segment folder is deleted when the next segment runs, so rows are taken while it exists (the supervisor, and once more when its trainer ends); the mark
per segment makes a restart of the service, or taking the same rows twice, harmless. At most KEEP pairs are kept: over it, every second one of the OLDER half goes.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

from .exporter import thin_curve
from .model import Branch
from .store import Store, atomic_write, read_json
from .trainer import finished_races

RACES_FILE = "races.json"
KEEP = 3000  # about 40 KB a branch
WIRE = 1000  # per branch in /api/train/state, thinned like the curve
LOG_SLACK = 600.0  # seconds a log line's hours may exceed its segment's wall time (the clocks are two: the trainer's and the service's)
LOG_TAIL = 1800.0  # seconds a segment may have run on after its last logged race and still be the same segment
START_DECISIONS_DIFF = 0.03  # a launch starts from the checkpoint the segment before it ended with: the steps agree within this share or ...
START_DECISIONS_SLACK = 150_000  # ... within this many steps (the service saw the segment a round or two before the trainer saved its last checkpoint)

LOG_START = re.compile(r"^started from .*?\.pt: (\d+) decisions")
LOG_RACE = re.compile(r"^RACE round=(\d+) hours=([\d.]+) (\S+) ([\d.]+) s")


def thin_older_half(pairs: list[list[float]], keep: int = KEEP) -> list[list[float]]:
    """Over `keep` pairs: every second pair of the older half, until it fits. The recent part stays dense."""
    while len(pairs) > keep:
        half = len(pairs) // 2
        pairs = pairs[:half:2] + pairs[half:]
    return pairs


def segment_offsets(branch: Branch) -> list[float]:
    """Where each segment starts on the branch's time axis (the seconds `lineage_seconds` adds up)."""
    offsets, at = [], float(branch.forkedAtSeconds)
    for seg in branch.segments:
        offsets.append(at)
        at += max(0.0, seg.endedAt - seg.startedAt)
    return offsets


def log_launches(bdir: Path) -> list[dict]:
    """The trainer launches the branch's train.log (and its rotated files) still holds, oldest first: {"start": steps the launch started from or None,
    "races": [(round, hours, outcome, seconds)]}. A launch starts at its `map=` line; what comes before the first one is the tail of a launch whose
    start was rotated away and is dropped."""
    launches: list[dict] = []
    pending = None
    for name in ("train.log.2", "train.log.1", "train.log"):
        try:
            lines = (bdir / name).read_text("utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for line in lines:
            if (m := LOG_START.match(line)):
                pending = int(m.group(1))
            elif line.startswith("map="):
                launches.append({"start": pending, "races": []})
                pending = None
            elif launches and (m := LOG_RACE.match(line)):
                launches[-1]["races"].append((int(m.group(1)), float(m.group(2)), m.group(3), float(m.group(4))))
    return launches


def log_matches(launch: dict, branch: Branch, index: int) -> bool:
    """Whether a launch of the log really is segment `index` of the branch: the log's hours fit the segment's wall time, and the steps the launch started
    from are the steps the segment before it ended with."""
    seg = branch.segments[index]
    wall = max(0.0, seg.endedAt - seg.startedAt)
    if launch["races"]:
        last = launch["races"][-1][1] * 3600
        gap = last / len(launch["races"])
        if last > wall + LOG_SLACK or wall - last > LOG_TAIL + 3 * gap:
            return False
    if launch["start"] is not None and index > 0:
        before = branch.segments[index - 1].decisions
        if before <= 0 or abs(launch["start"] - before) > max(START_DECISIONS_SLACK, START_DECISIONS_DIFF * max(before, launch["start"])):
            return False
    return True


class RaceLog:
    def __init__(self, store: Store, runs: Path):
        self.store, self.runs = store, runs
        self._wire: dict[Path, tuple[tuple[int, int], list]] = {}

    def _path(self, branch: Branch) -> Path:
        return self.store.branch_dir(branch.track, branch.kart, branch.id) / RACES_FILE

    def _save(self, path: Path, data: dict) -> None:
        data["pairs"] = thin_older_half(sorted(data["pairs"], key=lambda p: p[0]))
        atomic_write(path, json.dumps(data, separators=(",", ":")))

    def collect(self, branch: Branch) -> int:
        """Takes the finished races of the branch's segment folders that are not in races.json yet. Returns how many were new."""
        path = self._path(branch)
        data = read_json(path, {}) or {}
        marks, pairs = data.setdefault("marks", {}), data.setdefault("pairs", [])
        taken, moved = 0, False
        for seg, offset in zip(branch.segments, segment_offsets(branch)):
            last, races = finished_races(self.runs / seg.name)
            seen = marks.get(seg.name, -1)
            if last is None or last <= seen:
                continue
            fresh = [[round(offset + hours * 3600), round(seconds, 3)] for number, hours, seconds in races if number > seen]
            pairs += fresh
            marks[seg.name] = last
            taken, moved = taken + len(fresh), True
        if moved:
            self._save(path, data)
        return taken

    def backfill(self, branch: Branch) -> str:
        """ONCE per branch, for what collect() can no longer reach: the segments whose folder is gone, from the `RACE round=… hours=… finished …` lines of the branch's
        train.log. The log's launches are matched to the branch's segments from the newest backwards, and only when every launch checks out (log_matches);
        one that does not and nothing is filled (no guessing). Hours in the log have two decimals, so a time is good to about 36 s. Returns what it did, for the log."""
        path = self._path(branch)
        data = read_json(path, {}) or {}
        if data.get("logFilled"):
            return ""
        data.setdefault("marks", {})
        data.setdefault("pairs", [])
        launches = log_launches(self.store.branch_dir(branch.track, branch.kart, branch.id))
        count = min(len(launches), len(branch.segments))
        mapped = list(zip(launches[len(launches) - count:], range(len(branch.segments) - count, len(branch.segments))))
        if all(log_matches(launch, branch, i) for launch, i in mapped):
            offsets, taken = segment_offsets(branch), 0
            for launch, i in mapped:
                name = branch.segments[i].name
                if name in data["marks"] or (self.runs / name / "progress.csv").is_file():
                    continue  # taken while its folder existed, or collect() takes it
                rows = [r for r in launch["races"] if r[2] == "finished"]
                data["pairs"] += [[round(offsets[i] + hours * 3600), seconds] for _, hours, _, seconds in rows]
                data["marks"][name] = max((r[0] for r in launch["races"]), default=0)
                taken += len(rows)
            note = f"{taken} finished races from {count} launches of train.log"
        else:
            note = f"train.log does not match the segments of the branch ({count} launches), nothing filled"
        data["logFilled"] = True
        self._save(path, data)
        return note

    def wire(self, branch: Branch) -> list[list[float]]:
        """The pairs for /api/train/state, WIRE at most, read again only when the file changed."""
        path = self._path(branch)
        try:
            stat = path.stat()
        except OSError:
            return []
        stamp = (stat.st_mtime_ns, stat.st_size)
        cached = self._wire.get(path)
        if cached is None or cached[0] != stamp:
            cached = (stamp, thin_curve((read_json(path, {}) or {}).get("pairs", []), WIRE))
            self._wire[path] = cached
        return cached[1]
