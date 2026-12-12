"""Feed for the top-down training panel (panel/index.html): runs/<name>/panel.json.

Keeps the most recent episodes' paths ([x, z, seconds] points) plus the best finished
one, and rewrites the file atomically at most every `interval` seconds, so its size
stays bounded (~200 episodes x ~400 points for two laps of 城鎮 高速公路). The panel
server hands out only episodes newer than the page has (?since=seq).

`history` is every episode's [timesteps, finish seconds or None, wall-clock epoch
seconds] for the progress chart (older feeds have no third value; the page then plots
by steps); past HISTORY_CAP entries the older half is thinned pairwise, keeping the faster
of each pair, so the curve and the record line survive long runs.
"""
from __future__ import annotations

import json
import os
import time
from collections import deque
from pathlib import Path
from typing import Any

HISTORY_CAP = 6000
LIVE_LOGS = 8


class PanelFeed:
    def __init__(self, path: Path, header: dict[str, Any], route: list, keep: int = 200, interval: float = 1.0,
                 continue_from: Path | None = None):
        self.path, self.header, self.route = path, header, route
        self.recent: deque[dict] = deque(maxlen=keep)
        self.best: dict | None = None
        self.history: list[list] = []
        self.seq = 0
        self.steps_before = 0
        self.interval, self.written_at = interval, 0.0
        if continue_from is not None:
            self._continue(continue_from)

    def _continue(self, path: Path) -> None:
        """A run that starts from another run's weights continues its feed: the progress curve, the best (marked
        `inherited`: its race has no exact key frames) and the episode count carry over, and the step counter goes on
        from where the earlier run stopped. The wall-clock of each history entry stays what it was."""
        try:
            prev = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return  # no usable earlier feed: start fresh, as without --init-from
        if any(prev.get(k) != self.header.get(k) for k in ("track", "vehicle", "laps")):
            return  # another track or kart: its times are not this run's progress
        self.history = [list(h) for h in prev.get("history", [])]
        self.seq = int(prev.get("episodes", 0))
        self.steps_before = int(prev.get("timesteps", 0))
        if prev.get("best"):
            self.best = {**prev["best"], "inherited": prev["best"].get("inherited") or path.parent.name}

    def add(self, result: dict, trace: list, timesteps: int) -> bool:
        """Record a finished episode (timesteps: this run's own count). True when it is the new best finish."""
        timesteps += self.steps_before
        self.seq += 1
        ep = {"seq": self.seq, "completed": bool(result["completed"]), "time_s": result["timeMs"] / 1000,
              "progress": round(result["progress"], 4), "reason": result["reason"], "timesteps": timesteps,
              "trace": trace, **{k: result[k] for k in ("nitros", "smallBoosts", "instants", "boostShare", "slideShare",
                                                        "keys", "states", "stepMs") if k in result}}
        self.recent.append(ep)
        if len(self.recent) > LIVE_LOGS and self.recent[-LIVE_LOGS - 1] is not self.best:
            for k in ("keys", "states"):  # per-step logs only for the newest few and the best
                self.recent[-LIVE_LOGS - 1].pop(k, None)
        self.history.append([timesteps, round(ep["time_s"], 3) if ep["completed"] else None, int(time.time())])
        if len(self.history) > HISTORY_CAP:
            half = len(self.history) // 2
            self.history = [_faster(a, b) for a, b in zip(self.history[:half:2], self.history[1:half:2])] + self.history[half:]
        if ep["completed"] and (self.best is None or ep["time_s"] < self.best["time_s"]):
            self.best = ep
            return True
        return False

    def maybe_write(self, timesteps: int, force: bool = False) -> None:
        now = time.time()
        if not force and now - self.written_at < self.interval:
            return
        self.written_at = now
        data = {**self.header, "updated": int(now * 1000), "timesteps": timesteps + self.steps_before, "episodes": self.seq,
                "route": self.route, "best": self.best, "history": self.history, "recent": list(self.recent)}
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        try:
            os.replace(tmp, self.path)
        except PermissionError:
            pass  # the panel server is reading the old file (Windows locks it); next write wins


def _faster(a: list, b: list) -> list:
    """Of two [timesteps, seconds | None, wall] entries, the finished faster one (b's if neither finished)."""
    if a[1] is None:
        return b
    return a if b[1] is None or a[1] <= b[1] else b
