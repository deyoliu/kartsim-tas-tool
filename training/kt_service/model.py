"""The data shapes of the training service, and the one state machine of a run. Nothing here touches the disk or a process."""
from __future__ import annotations

import re
from dataclasses import dataclass, field, fields
from enum import Enum
from typing import Literal

from . import rewards as reward_table


class Status(str, Enum):
    STARTING = "starting"
    RUNNING = "running"
    STOPPING = "stopping"
    STOPPED = "stopped"
    FAILED = "failed"


# status -> the statuses it may move to. A finished run (stopped / failed) is never reused: a start makes a new run.
TRANSITIONS: dict[Status, frozenset[Status]] = {
    Status.STARTING: frozenset({Status.RUNNING, Status.STOPPING, Status.STOPPED, Status.FAILED}),
    Status.RUNNING: frozenset({Status.STOPPING, Status.STOPPED, Status.FAILED}),
    Status.STOPPING: frozenset({Status.STOPPED, Status.FAILED}),
    Status.STOPPED: frozenset(),
    Status.FAILED: frozenset(),
}
LIVE = frozenset({Status.STARTING, Status.RUNNING, Status.STOPPING})

BRANCH_ID = re.compile(r"^b[0-9]{1,4}$")
SEGMENT_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")  # what the trainer accepts for --name
RECIPES = ("start", "next", "fixed")  # start: gauge reward for the first hour (and until a legal finish); next: the gauge reward continues at core.py GAUGE_REWARD_AFTER_STAGE; fixed: the service never changes the flags


@dataclass(frozen=True)
class Selection:
    track: str
    kart: int
    branch: str

    @property
    def combo(self) -> tuple[str, int]:
        return self.track, self.kart


@dataclass
class Segment:
    """One trainer run (one start of the trainer) of a branch. endedAt is the last time the service saw it alive."""
    name: str
    startedAt: float
    endedAt: float
    decisions: int = 0
    episodes: int | None = None  # practice episodes this run ended (progress.csv's `episodes` column); None: the trainer of this run did not write it


@dataclass
class Branch:
    id: str
    name: str
    track: str
    kart: int
    parent: str | None
    forkedAtSeconds: int
    createdAt: float
    rewards: dict = field(default_factory=dict)  # key of the reward table (rewards.py) -> value: a trainer flag, an environment setting, the stretch list
    trainedSeconds: int = 0  # whole lineage: forkedAtSeconds plus every segment
    segments: list[Segment] = field(default_factory=list)
    recipe: str = "fixed"
    episodesBefore: int | None = None  # what `forkedAtSeconds` is for seconds: the parent's count at the fork, and for a branch that trained before the count existed an estimate (core.py backfill_episodes)
    stepsBefore: int | None = None  # training steps (progress.csv `decisions`) of the lineage before this branch: the parent's count at the fork; None on a forked branch stored before the count existed (core.py _backfill_steps)

    def __post_init__(self) -> None:
        self.rewards = reward_table.migrated(self.rewards)  # a branch stored with upstream's three local-wall flags trains with the same cost as one stretch

    @property
    def selection(self) -> Selection:
        return Selection(self.track, self.kart, self.id)

    def lineage_seconds(self) -> int:
        return int(self.forkedAtSeconds + sum(max(0.0, s.endedAt - s.startedAt) for s in self.segments))

    def lineage_episodes(self) -> int | None:
        """Practice episodes of the whole lineage, counted as the seconds are (what came before the fork plus every segment); None while nothing says."""
        counted = [s.episodes for s in self.segments if s.episodes is not None]
        if self.episodesBefore is None and not counted:
            return None
        return (self.episodesBefore or 0) + sum(counted)

    def lineage_steps(self) -> int | None:
        """Training steps of the whole lineage, counted as the seconds are (what came before the fork plus every segment); None while a forked branch does not know its parent's."""
        if self.stepsBefore is None and self.parent:
            return None
        return (self.stepsBefore or 0) + sum(s.decisions for s in self.segments)

    def last_activity(self) -> float:
        return max([self.createdAt] + [s.endedAt for s in self.segments])

    @staticmethod
    def from_dict(data: dict) -> "Branch":
        known = {f.name for f in fields(Branch)}
        data = {k: v for k, v in data.items() if k in known}
        data["segments"] = [Segment(**{k: v for k, v in s.items() if k in {f.name for f in fields(Segment)}}) for s in data.get("segments", [])]
        return Branch(**data)


@dataclass
class Settings:
    cpu: str = "half"  # half | full
    onClose: str = "ask"  # ask | continue | stop

    CPU = ("half", "full")
    ON_CLOSE = ("ask", "continue", "stop")

    def updated(self, patch: dict) -> "Settings":
        """A copy with the valid keys of `patch` applied; raises ValueError naming what is wrong."""
        new = Settings(self.cpu, self.onClose)
        if "cpu" in patch:
            if patch["cpu"] not in Settings.CPU:
                raise ValueError("cpu 只能是 half 或 full")
            new.cpu = patch["cpu"]
        if "onClose" in patch:
            if patch["onClose"] not in Settings.ON_CLOSE:
                raise ValueError("onClose 只能是 ask、continue 或 stop")
            new.onClose = patch["onClose"]
        return new


@dataclass
class ActiveRun:
    """What service.json remembers of the run in flight: enough to find the trainer again after the service restarted."""
    segment: str
    pid: int
    pidCreated: int | None


@dataclass
class Progress:
    """The tail of the trainer's progress.csv."""
    rows: int = 0
    decisions: int = 0
    fps: float | None = None
    recent: dict | None = None  # the last RECENT_ROUNDS rounds: {finishMs, speedKmh, lostShare}, each None when the rounds do not say
    bestSeconds: float | None = None
    episodes: int = 0  # practice episodes that ended in all the rounds (rows the file has no count for are estimated, see read_progress)
    counted: bool = False  # the file has the `episodes` column: its count is the trainer's own, not an estimate
    hours: float = 0.0  # wall hours of the last round since the trainer started


RowStatus = Literal["unverified", "ok", "excluded"]
TrackType = Literal["speed", "item"]
TXT_UNKNOWN = "不認識這個賽道或車"


@dataclass
class CatalogTrack:
    id: str
    name: str
    laps: int = 2
    theme: str = ""
    themeTitle: str = ""
    type: TrackType = "speed"
    status: RowStatus = "unverified"
    pending: str | None = None  # status unverified: why the row is not ok yet (the table's pending text)
    excluded: str | None = None  # status excluded: why the row can never be trained


@dataclass
class CatalogKart:
    id: int
    name: str
    status: RowStatus = "unverified"
    pending: str | None = None  # status unverified: why the row is not ok yet (the table's pending text)
    excluded: str | None = None  # status excluded: why the row can never be trained


@dataclass
class Catalog:
    tracks: list[CatalogTrack]
    karts: list[CatalogKart]

    def track(self, track_id: str) -> CatalogTrack | None:
        return next((t for t in self.tracks if t.id == track_id), None)

    def kart(self, kart_id: int) -> CatalogKart | None:
        return next((k for k in self.karts if k.id == kart_id), None)

    def refusal(self, track_id: str, kart_id, finder: bool = False) -> str | None:
        """Why this combination may not be trained, or None. `finder`: the verifier's own training, which looks for the
        first finish of a track that has none yet (tools/tas-verify-all.mjs), so an unverified track is let through."""
        track, kart = self.track(track_id), self.kart(kart_id) if isinstance(kart_id, int) else None
        if track is None or kart is None:
            return TXT_UNKNOWN
        for row in (track, kart):
            if row.status == "excluded":
                return f"「{row.name}」不能練：{row.excluded or '不能用'}"
            if row.status != "ok" and not (finder and row is track):
                return f"「{row.name}」還沒有通過驗證，現在還不能練"
        return None

    def to_json(self) -> dict:
        shown = [t for t in self.tracks if t.status != "excluded"]
        return {"themes": {t.theme: t.themeTitle for t in shown},
                "tracks": [{"id": t.id, "name": t.name, "laps": t.laps, "theme": t.theme, "type": t.type, "status": t.status, "note": t.pending} for t in shown],
                "karts": [{"id": k.id, "name": k.name, "status": k.status, "note": k.pending} for k in self.karts if k.status != "excluded"]}


@dataclass
class Stats:
    """What replaying a race in the tool's physics says about it."""
    finished: bool
    finishFrame: int
    timeMs: int
    collisions: int
    nitroShare: float
    links: int
    exceeds: int
    throttleOffShare: float = 0.0
    driftShare: float = 0.0
    downFrames: int = 0
    boostShare: float = 0.0  # any boost burning: nitro, dual booster, start boost, mini-boost
    # tools/gauge-stats.mjs: seconds until the first nitro (None: never), gauge gained a second (slots count 1), slots plus gauge unspent at the finish
    firstNitroS: float | None = None
    gaugePerS: float = 0.0
    leftAtFinish: float = 0.0


def advance(current: Status, new: Status) -> Status:
    if new == current:
        return current
    if new not in TRANSITIONS[current]:
        raise ValueError(f"a run cannot go from {current.value} to {new.value}")
    return new
