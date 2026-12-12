"""The service's brain: the selected branch, the run in flight (a state machine, kt_service/model.py), the supervisor and the watcher threads.

All state lives in Core under one lock. A Run is one trainer process of one branch; a start of another branch while one trains makes the new Run
wait (`waiting_for`) until the old one has saved and exited. Everything the supervisor decides is derived from what is on disk and in the process
table, so a restart of the service picks up from there (recover()).
"""
from __future__ import annotations

import os
import shutil
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import rewards, winproc
from .exporter import Exporter, thin_curve
from .model import LIVE, ActiveRun, Branch, Catalog, Progress, Segment, Selection, Settings, Status, advance
from .races import RaceLog
from .store import Store, atomic_copy, folder_mb, read_json, rotating_logger
from .trainer import TrainerProc, TrainerSetup, read_progress, segment_command, segment_env

TICK = 2.0
HEARTBEAT = 30.0
COPY_EVERY = 60.0  # the trainer saves last.pt every few minutes; a changed one is copied to the branch at most this often
PRUNE_EVERY = 60.0
RACES_EVERY = 30.0  # the test race is every 10 rounds, about every few minutes: the dots follow the training at this pace
EXPORT_EVERY = 300.0
START_TIMEOUT = 900.0
STOP_GRACE = 300.0
SEGMENT_MAX_SECONDS = 12 * 3600  # a segment is restarted from its checkpoint now and then so its folder stays bounded
GAUGE_STAGE_SECONDS = int(os.environ.get("KT_TOOL_GAUGE_STAGE_SECONDS", 3600))  # newmap.py HOURS["start"]: its first step pays the gauge reward for an hour
# The gauge reward a branch continues with after its first hour (upstream's newmap.py passes 0 there). Evidence (TAS repo #33, 2026-12-10, forest_I04 with 1587):
# continuing a trained policy with the gauge reward kept at 50 took the best race from 1:14.33 with a boost burning 57 % of the time to 1:11.80 and 77 % in
# 35 minutes, still without a wall hit; with it off the policy had settled into grip and brakes (#28).
GAUGE_REWARD_AFTER_STAGE = 50
FINISH_CSV_LIMIT = 4_000_000
KEEP_KSV = 6
NAME_MAX = 40
# What a new combination starts with: newmap.py's start ("next" continues with the gauge reward at GAUGE_REWARD_AFTER_STAGE, where newmap.py passes none) plus the tool's own start values
# (rewards.START: the wall and lift costs of TAS repo #28).
START_RECIPE = {"--gauge-reward": 100, **rewards.START}

TXT_NOT_INSTALLED = "這台電腦還沒有裝好訓練環境"
TXT_UNKNOWN = "不認識這個賽道或車"
TXT_NO_BRANCH = "找不到這個訓練分支"


class ServiceError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


@dataclass
class Run:
    sel: Selection
    status: Status = Status.STARTING
    error: str | None = None
    branch: Branch | None = None
    segment: Segment | None = None
    segdir: Path | None = None
    proc: TrainerProc | None = None
    waiting_for: "Run | None" = None
    started: float = field(default_factory=time.time)
    stop_asked_at: float | None = None
    restart: bool = False
    progress: Progress = field(default_factory=Progress)
    last_beat: float = 0.0
    last_copy: float = 0.0
    last_prune: float = 0.0
    last_races: float = 0.0
    copied: dict[str, float] = field(default_factory=dict)

    def go(self, new: Status) -> None:
        self.status = advance(self.status, new)


class Core:
    def __init__(self, root: Path, setup: TrainerSetup, catalog: Catalog, port: int):
        self.store, self.setup, self.catalog, self.port = Store(root), setup, catalog, port
        self.lock = threading.RLock()
        self.log_service = rotating_logger("service", root / "service.log", "%(asctime)s %(message)s")
        self.settings, self.selection, orphan = self.store.load_service()
        self.current: Run | None = None
        self.live: list[Run] = []
        self.quit_when_idle = False
        self.stopped = threading.Event()
        self.exporter = Exporter(self.store, setup, catalog, self.log, self._end_gauge_stage)
        self.races = RaceLog(self.store, setup.runs)
        self._check_failed: dict[Selection, float] = {}  # branch -> when its saved best could not be checked (exporter.check_saved_best)
        self._poke = True  # one pass at start: the selected branch may hold checkpoints nobody exported
        self._last_pass = 0.0
        self._cpu_prev = winproc.cpu_times()
        self.cpu_percent = 0
        self._recover(orphan)
        self._backfill_episodes()
        self._backfill_steps()
        self._take_races()

    def log(self, text: str) -> None:
        self.log_service.info(text)

    # ---- recovery after a restart of the service (or of the machine)
    def _recover(self, orphan: ActiveRun | None) -> None:
        """A trainer the previous service left behind has lost its log pipe and dies at its next print; kill it now, keep its last checkpoint,
        and show the branch as stopped. Nothing is restarted by itself."""
        if orphan is not None:
            if winproc.is_same_process(orphan.pid, orphan.pidCreated):
                winproc.kill_tree(orphan.pid)
                self.log(f"killed the trainer {orphan.pid} (segment {orphan.segment}) a previous service left running")
            self.store.save_service(self.settings, self.selection, None)
        if self.selection:
            branch = self.store.load_branch(*self.selection.combo, self.selection.branch)
            if branch:
                self._salvage(branch)

    def _salvage(self, branch: Branch) -> None:
        """Copy a segment folder's checkpoints to the branch when they are newer than the branch's copies (the service or the machine died between copies)."""
        bdir = self.store.branch_dir(branch.track, branch.kart, branch.id)
        for seg in branch.segments:
            for name in ("last.pt", "best.pt"):
                src, dst = self.setup.runs / seg.name / name, bdir / name
                if src.is_file() and (not dst.is_file() or src.stat().st_mtime > dst.stat().st_mtime):
                    atomic_copy(src, dst)
                    self.log(f"salvaged {name} of {seg.name}")

    def _backfill_episodes(self) -> None:
        """ONCE per branch, an ESTIMATE for history only: a branch that trained before progress.csv had the `episodes` column gets
        (its trained seconds) x (episodes per wall second of its newest progress.csv, rows without a count estimated by trainer.estimated_episodes), so the page
        does not show 0 for it. No progress.csv left (its segment folders are deleted when the next segment runs): nothing is set, the page shows 「—」 until it trains again."""
        for track, kart in self.store.combos():
            for branch in self.store.branches(track, kart):
                seconds = branch.lineage_seconds()
                if branch.lineage_episodes() is not None or seconds <= 0:
                    continue
                repeat = int(branch.rewards.get("--repeat", 2))
                for seg in reversed(branch.segments):
                    progress = read_progress(self.setup.runs / seg.name, repeat)
                    if progress.rows and progress.hours > 0:
                        branch.episodesBefore = round(seconds * progress.episodes / (progress.hours * 3600))
                        self.store.save_branch(branch)
                        self.log(f"{branch.selection}: {branch.episodesBefore} episodes (estimated from {seg.name}) for {seconds} s trained before the count existed")
                        break

    def _take_races(self) -> None:
        """At start, for every branch: the finished test races of its segment folders that are still there, and once the ones only train.log still has (races.py)."""
        for track, kart in self.store.combos():
            for branch in self.store.branches(track, kart):
                try:
                    note = self.races.backfill(branch)
                    if note:
                        self.log(f"{branch.selection}: races, {note}")
                except Exception as error:
                    self.log(f"{branch.selection}: races could not be filled from train.log: {error!r}")
                taken = self._collect_races(branch)
                if taken:
                    self.log(f"{branch.selection}: {taken} finished races from the segment folders")

    def _collect_races(self, branch: Branch) -> int:
        """The dots are a nicety: a bad file must neither keep the service from starting nor stop the supervisor."""
        try:
            return self.races.collect(branch)
        except Exception as error:
            self.log(f"{branch.selection}: races could not be taken: {error!r}")
            return 0

    def _backfill_steps(self) -> None:
        """ONCE per branch: a forked branch stored before `stepsBefore` existed gets its parent's steps at the fork, which is what the parent had before its own
        fork plus the parent's segments that started before the child was made (a fork stops the parent; what the parent trained later is not the child's).
        Exact, because every segment kept its `decisions`. The parent was deleted: an ESTIMATE, the seconds before the fork at the branch's own steps per second."""
        for track, kart in self.store.combos():
            by_id = {b.id: b for b in self.store.branches(track, kart)}

            def before(branch: Branch) -> int:
                if branch.stepsBefore is not None or not branch.parent:
                    return branch.stepsBefore or 0
                parent = by_id.get(branch.parent)
                if parent:
                    branch.stepsBefore = before(parent) + sum(s.decisions for s in parent.segments if s.startedAt < branch.createdAt)
                else:
                    seconds = sum(max(0.0, s.endedAt - s.startedAt) for s in branch.segments)
                    branch.stepsBefore = round(branch.forkedAtSeconds * sum(s.decisions for s in branch.segments) / seconds) if seconds > 0 else 0
                self.store.save_branch(branch)
                self.log(f"{branch.selection}: {branch.stepsBefore} steps before its fork ({'from ' + parent.id if parent else 'estimated, its parent is gone'})")
                return branch.stepsBefore

            for branch in by_id.values():
                before(branch)

    # ---- views
    def _branch_of(self, sel: Selection) -> Branch | None:
        for run in self.live + ([self.current] if self.current else []):
            if run.sel == sel and run.branch:
                return run.branch
        return self.store.load_branch(*sel.combo, sel.branch)

    def _trained(self, sel: Selection) -> int:
        branch = self._branch_of(sel)
        return branch.lineage_seconds() if branch else 0

    def _best(self, branch: Branch) -> dict | None:
        info = self.store.best_info(branch)
        if not info:
            return None
        return {k: info.get(k) for k in ("timeMs", "collisions", "nitroShare", "links", "exceeds", "throttleOffShare", "driftShare", "downFrames", "boostShare", "firstNitroS", "gaugePerS", "leftAtFinish", "updated", "id")}

    def _phase(self, run: Run | None, best: dict | None) -> str:
        if run is None:
            return "已停止"
        if run.status == Status.STARTING:
            return "正在存檔上一個訓練" if run.waiting_for else "正在啟動訓練程式"
        if run.status == Status.RUNNING:
            return "訓練中" if best else "訓練中，還沒有跑完全程"
        if run.status == Status.STOPPING:
            return "正在存檔"
        if run.status == Status.FAILED:
            return run.error or "訓練出了問題"
        return "已停止"

    def state(self) -> dict:
        with self.lock:
            missing = self.setup.missing()
            run = self.current
            sel = run.sel if run else self.selection
            active = None
            branch = self._branch_of(sel) if sel else None
            if sel and branch:
                best = self._best(branch)
                live = run is not None and run.status in LIVE
                status = run.status if run else Status.STOPPED
                curves = self._curves(sel.track, sel.kart)
                active = {"track": sel.track, "kart": sel.kart, "branch": sel.branch, "branchName": branch.name,
                          "status": status.value, "phase": self._phase(run, best), "error": run.error if run and run.status == Status.FAILED else None,
                          "trainedSeconds": branch.lineage_seconds(), "episodes": branch.lineage_episodes(), "steps": branch.lineage_steps(),
                          "stepsPerSecond": run.progress.fps if live and run.progress.fps else None,
                          "recent": run.progress.recent if live else None,
                          "best": best, "curves": curves, "exportNote": self.exporter.notes.get((sel.track, sel.kart, sel.branch)),
                          "wallStretches": rewards.value_of(branch.rewards, rewards.BY_KEY[rewards.ENV_WALL_STRETCHES])}
            combos = []
            for track, kart in self.store.combos():
                branches = [self._branch_of(b.selection) or b for b in self.store.branches(track, kart)]
                if not branches:
                    continue
                times = [(self.store.best_info(b) or {}).get("timeMs") for b in branches]
                times = [t for t in times if t]
                combos.append({"track": track, "kart": kart, "bestMs": min(times) if times else None,
                               "trainedSeconds": max(b.lineage_seconds() for b in branches), "branches": len(branches)})
            used, total = winproc.memory_mb()
            return {"installed": not missing, "missing": missing, "settings": {"cpu": self.settings.cpu, "onClose": self.settings.onClose},
                    "catalog": self.catalog.to_json(), "combos": combos, "active": active,
                    "machine": {"cpuPercent": self.cpu_percent, "memoryUsedMb": used, "memoryTotalMb": total, "logicalCores": winproc.logical_cores()}}

    def _curves(self, track: str, kart: int) -> list[dict]:
        """The progress curve of every branch of a combination, on one time axis (a branch's own axis starts at the seconds its parent had when it forked)."""
        curves = []
        for b in (self._branch_of(stored.selection) or stored for stored in self.store.branches(track, kart)):
            points = thin_curve(self.store.curve(b))
            # stale: the history stays, but its last time is a best that no longer replays (exporter.check_saved_best set it aside) and no new one has taken its place
            curves.append({"branch": b.id, "name": b.name, "parent": b.parent, "forkedAtSeconds": b.forkedAtSeconds, "points": points, "races": self.races.wire(b),
                           "stale": bool(points) and self.store.best_info(b) is None})
        return curves

    def branches(self, track: str, kart: int) -> list[dict]:
        with self.lock:
            out = []
            for stored in self.store.branches(track, kart):
                b = self._branch_of(stored.selection) or stored
                live = any(r.sel == b.selection and r.status in LIVE for r in self.live)
                folder = self.store.branch_dir(track, kart, b.id)
                size = folder_mb(folder)
                for run in self.live:
                    if run.sel == b.selection and run.segdir:
                        size += folder_mb(run.segdir)
                info = self.store.best_info(b)
                out.append({"id": b.id, "name": b.name, "parent": b.parent, "forkedAtSeconds": b.forkedAtSeconds, "trainedSeconds": b.lineage_seconds(),
                            "episodes": b.lineage_episodes(), "steps": b.lineage_steps(), "bestMs": info.get("timeMs") if info else None, "createdAt": b.createdAt, "running": live, "sizeMb": round(size, 1)})
            return out

    def best_race(self, track: str, kart: int, branch_id: str) -> dict | None:
        bdir = self.store.branch_dir(track, kart, branch_id)
        info, frames = read_json(bdir / "best.json"), read_json(bdir / "best.frames.json")
        return {"info": info, "frames": frames} if info and frames else None

    # ---- commands
    def _check_combo(self, track: str, kart) -> None:
        if not isinstance(kart, int) or self.catalog.track(track) is None or self.catalog.kart(kart) is None:
            raise ServiceError(400, TXT_UNKNOWN)

    def _check_trainable(self, track: str, kart) -> None:
        self._check_combo(track, kart)
        why = self.catalog.refusal(track, kart)
        if why:
            raise ServiceError(409, why)

    def start(self, track: str, kart, branch_id: str | None = None) -> None:
        with self.lock:
            self._check_trainable(track, kart)
            if self.setup.missing():
                raise ServiceError(409, TXT_NOT_INSTALLED)
            if branch_id is not None:
                branch = self.store.load_branch(track, kart, branch_id) if isinstance(branch_id, str) else None
                if branch is None:
                    raise ServiceError(404, TXT_NO_BRANCH)
            else:
                branch = self.store.default_branch(track, kart) or self.store.create_branch(track, kart, "main", START_RECIPE, "start")
            sel = branch.selection
            cur = self.current
            if cur and cur.sel == sel and cur.status in (Status.STARTING, Status.RUNNING):
                return
            new = Run(sel)
            if cur and cur.status in LIVE:
                if cur.proc is not None:
                    self._request_stop(cur)
                    new.waiting_for = cur
                else:  # cur was itself waiting for an older run: take its place
                    new.waiting_for = cur.waiting_for
                    cur.go(Status.STOPPED)
                    self.live.remove(cur)
            self.current = new
            self.selection = sel
            self.live.append(new)
            self._save_service()
            self.log(f"start {sel}")

    def stop(self) -> None:
        with self.lock:
            cur = self.current
            if cur is None or cur.status not in (Status.STARTING, Status.RUNNING):
                return
            if cur.proc is None:  # still waiting for the previous run: just do not start
                cur.go(Status.STOPPED)
                self.live.remove(cur)
                return
            self._request_stop(cur)

    # ---- rewards and branches
    def _track_name(self, track_id: str) -> str | None:
        track = self.catalog.track(track_id)
        return track.name if track else None

    def reward_items(self, track: str, kart: int, branch_id: str | None) -> dict:
        """Every reward item with the values the branch trains with (its stored settings: what the service itself changed, e.g. the first-finish
        switch of the gauge reward, included). No branch given: the branch the service shows for this combination."""
        with self.lock:
            self._check_combo(track, kart)
            if branch_id is None:
                sel = self.selection
                branch = self._branch_of(sel) if sel and sel.combo == (track, kart) else self.store.default_branch(track, kart)
            else:
                branch = self._branch_of(Selection(track, kart, branch_id)) if isinstance(branch_id, str) else None
            if branch is None:
                raise ServiceError(404, TXT_NO_BRANCH)
            return {"branch": branch.id, "name": branch.name, "items": rewards.describe(branch.rewards, track, self._track_name),
                    "groups": list(rewards.GROUPS)}

    def apply_rewards(self, track: str, kart, parent_id, name, values) -> None:
        """New branch from `parent_id` with the changed reward values: the parent is saved and stopped, the new one continues from its model."""
        with self.lock:
            self._check_trainable(track, kart)
            if self.setup.missing():
                raise ServiceError(409, TXT_NOT_INSTALLED)
            parent =self._branch_of(Selection(track, kart, parent_id)) if isinstance(parent_id, str) else None
            if parent is None:
                raise ServiceError(404, TXT_NO_BRANCH)
            name = name.strip() if isinstance(name, str) else ""
            if not name:
                raise ServiceError(400, "要先幫新分支取個名字")
            if len(name) > NAME_MAX:
                raise ServiceError(400, f"分支名稱最多 {NAME_MAX} 個字")
            if any(b.name == name for b in self.store.branches(track, kart)):
                raise ServiceError(400, f"已經有叫「{name}」的分支，換一個名字")
            try:
                merged = rewards.merge(parent.rewards, values if isinstance(values, dict) else {}, track, self._track_name)
            except ValueError as error:
                raise ServiceError(400, str(error))
            gauge = rewards.BY_KEY["--gauge-reward"]
            # the first-finish switch of the gauge reward goes on in the new branch unless the person set the gauge reward themselves
            recipe = parent.recipe if rewards.value_of(merged, gauge) == rewards.value_of(parent.rewards, gauge) else "fixed"
            child = self.store.create_branch(track, kart, name, merged, recipe, parent.id, parent.lineage_seconds(), parent.lineage_episodes(), parent.lineage_steps())
            self.log(f"fork {child.selection} from {parent.id}: {merged}")
            self.start(track, kart, child.id)

    def delete_branches(self, track: str, kart, ids) -> None:
        """Delete training branches (all or none). A branch that is training, starting or stopping is refused. A deleted branch's children stay: each has its own model."""
        with self.lock:
            self._check_combo(track, kart)
            if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
                raise ServiceError(400, "要先選好要刪的分支")
            found = {}
            for branch_id in dict.fromkeys(ids):
                branch = self.store.load_branch(track, kart, branch_id)
                if branch is None:
                    raise ServiceError(404, TXT_NO_BRANCH)
                found[branch_id] = branch
            busy = [b.name for b in found.values() if any(r.sel == b.selection and r.status in LIVE for r in self.live)]
            if busy:
                raise ServiceError(409, f"「{'、'.join(busy)}」正在練，要先停止才能刪")
            for branch in found.values():
                for seg in branch.segments:
                    shutil.rmtree(self.setup.runs / seg.name, ignore_errors=True)
                self.store.delete_branch(track, kart, branch.id)
                self.exporter.notes.pop((track, kart, branch.id), None)
                self.log(f"deleted {branch.selection} ({branch.name})")
            if self.current and self.current.sel.combo == (track, kart) and self.current.sel.branch in found:
                self.current = None
            if self.selection and self.selection.combo == (track, kart) and self.selection.branch in found:
                left = self.store.default_branch(track, kart)
                self.selection = left.selection if left else None
            self._save_service()

    def set_settings(self, patch: dict) -> None:
        with self.lock:
            try:
                new = self.settings.updated(patch)
            except ValueError as error:
                raise ServiceError(400, str(error))
            cpu_changed = new.cpu != self.settings.cpu
            self.settings = new
            self._save_service()
            cur = self.current
            if cpu_changed and cur and cur.proc is not None and cur.status in (Status.STARTING, Status.RUNNING):
                self._request_stop(cur, restart=True)

    def quit(self) -> None:
        with self.lock:
            self.quit_when_idle = True
            self.stop()

    def _save_service(self) -> None:
        run = None
        cur = next((r for r in self.live if r.proc is not None and r.segment is not None), None)
        if cur:
            run = ActiveRun(cur.segment.name, cur.proc.pid, cur.proc.created)
        self.store.save_service(self.settings, self.selection, run)

    def _request_stop(self, run: Run, restart: bool = False) -> None:
        run.restart = run.restart or restart
        if run.status in (Status.STARTING, Status.RUNNING):
            run.go(Status.STOPPING)
            run.stop_asked_at = time.time()
            if run.segdir is not None:
                run.segdir.mkdir(parents=True, exist_ok=True)
                (run.segdir / "STOP").write_text("x")

    # ---- the supervisor
    def supervise(self) -> None:
        while not self.stopped.is_set():
            try:
                with self.lock:
                    self._sample_machine()
                    for run in list(self.live):
                        self._service_run(run)
                    if self.quit_when_idle and not self.live:
                        self.stopped.set()
            except Exception as error:  # the loop must outlive any one bad tick
                self.log(f"supervisor error: {error!r}")
            self.stopped.wait(TICK)

    def _sample_machine(self) -> None:
        idle, total = winproc.cpu_times()
        d_idle, d_total = idle - self._cpu_prev[0], total - self._cpu_prev[1]
        if d_total > 0:
            self.cpu_percent = round(100 * (1 - d_idle / d_total))
        self._cpu_prev = (idle, total)

    def _service_run(self, run: Run) -> None:
        now = time.time()
        if run.proc is None:
            if run.waiting_for is None or run.waiting_for.status not in LIVE:
                self._launch(run)
            return
        run.progress = read_progress(run.segdir)
        if not run.proc.alive():
            self._finalize(run)
            return
        run.segment.endedAt = now
        run.segment.decisions = run.progress.decisions
        if run.progress.counted:
            run.segment.episodes = run.progress.episodes
        if run.status == Status.STARTING and run.progress.rows > 0:
            run.go(Status.RUNNING)
            self._prune_old_segments(run)
        if run.status == Status.STARTING and now - run.started > START_TIMEOUT:
            run.error = "訓練程式一直沒有開始，已停止"
            run.proc.kill()
        if run.status == Status.STOPPING and run.stop_asked_at and now - run.stop_asked_at > STOP_GRACE:
            self.log(f"{run.segment.name}: no exit {STOP_GRACE:.0f} s after STOP, killing it")
            run.proc.kill()
        if now - run.last_copy >= COPY_EVERY:
            run.last_copy = now
            if self._copy_checkpoints(run):
                self._poke = True
        if now - run.last_beat >= HEARTBEAT:
            run.last_beat = now
            self.store.save_branch(run.branch)
        if now - run.last_races >= RACES_EVERY:
            run.last_races = now
            self._collect_races(run.branch)
        if now - run.last_prune >= PRUNE_EVERY:
            run.last_prune = now
            self._prune_live(run)
        if run.status == Status.RUNNING and now - run.segment.startedAt > SEGMENT_MAX_SECONDS:
            self._request_stop(run, restart=True)

    def _launch(self, run: Run) -> None:
        sel = run.sel
        try:
            branch = self.store.load_branch(*sel.combo, sel.branch)
            self._salvage(branch)
            bdir = self.store.branch_dir(*sel.combo, sel.branch)
            self._inherit_model(branch, bdir)
            n = len(branch.segments) + 1
            while (self.setup.runs / self._segment_name(sel, n)).exists():
                n += 1
            name = self._segment_name(sel, n)
            segdir = self.setup.runs / name
            init = bdir / "last.pt" if (bdir / "last.pt").is_file() else None
            cmd = segment_command(self.setup, sel, branch, name, self.settings, init)
            logger = rotating_logger(f"train-{name}", bdir / "train.log")
            run.proc = TrainerProc.spawn(cmd, self.setup.rl, segment_env(self.setup, segdir, branch), logger.info)
            now = time.time()
            run.branch, run.segdir, run.segment, run.started = branch, segdir, Segment(name, now, now), now
            run.waiting_for = None
            branch.segments.append(run.segment)
            self.store.save_branch(branch)
            self._save_service()
            self.log(f"launched {name} pid {run.proc.pid}: {' '.join(cmd[1:])}")
        except Exception as error:
            self.log(f"launch of {sel} failed: {error!r}")
            run.error = "訓練程式啟動失敗"
            run.go(Status.FAILED)
            self.live.remove(run)

    def _inherit_model(self, branch: Branch, bdir: Path) -> None:
        """A forked branch that has no model yet starts from its parent's: copied when the branch first launches, which is after the parent
        has saved and exited. The fork point is the parent's trained time at that moment."""
        if not branch.parent or (bdir / "last.pt").is_file():
            return
        parent = self._branch_of(Selection(branch.track, branch.kart, branch.parent))
        source = self.store.branch_dir(branch.track, branch.kart, branch.parent) / "last.pt"
        if parent is None or not source.is_file():
            raise FileNotFoundError(f"the parent {branch.parent} of {branch.id} has no model to continue from")
        atomic_copy(source, bdir / "last.pt")
        self._poke = True  # the inherited model is exported at once: it is the first point of the new branch's curve
        if not branch.segments:
            branch.forkedAtSeconds = parent.lineage_seconds()
            branch.episodesBefore = parent.lineage_episodes()
            branch.stepsBefore = parent.lineage_steps()
            self.store.save_branch(branch)
        self.log(f"{branch.selection} continues from the model of {branch.parent} at {branch.forkedAtSeconds} s")

    def _segment_name(self, sel: Selection, n: int) -> str:
        """Segment folders of every service share the trainer's runs/: the name starts with this service's root folder
        name ("tool" for the default root), so a test service on another root never names or deletes a live segment."""
        prefix = "".join(c for c in self.store.root.name if c.isalnum()) or "tool"
        return f"{prefix}-{sel.track}-{sel.kart}-{sel.branch}-{n}"

    def _finalize(self, run: Run) -> None:
        """The trainer process is gone: keep what it saved, close the segment, show stopped (asked for) or failed (not asked for)."""
        run.progress = read_progress(run.segdir)
        self._copy_checkpoints(run)
        run.segment.endedAt = max(run.segment.endedAt, (run.segdir / "progress.csv").stat().st_mtime if (run.segdir / "progress.csv").is_file() else 0)
        run.segment.decisions = run.progress.decisions
        if run.progress.counted:
            run.segment.episodes = run.progress.episodes
        self.store.save_branch(run.branch)
        self._collect_races(run.branch)
        asked = run.status == Status.STOPPING
        if asked:
            run.go(Status.STOPPED)
        else:
            code = run.proc.exit_code()
            run.error = run.error or self._why_failed(run)
            self.log(f"{run.segment.name}: trainer exited by itself (code {code}) in {run.status.value}")
            run.go(Status.FAILED)
        self.live.remove(run)
        self._poke = True
        self._save_service()
        if run.restart and not self.quit_when_idle and self.current is run:
            again = Run(run.sel)
            self.current = again
            self.live.append(again)
            self._save_service()

    @staticmethod
    def _why_failed(run: Run) -> str:
        if any("cannot be trained on as it is" in line for line in run.proc.tail):
            return "訓練器目前還不能練這張賽道（它有特殊路面）"
        if any("equal progress is not possible" in line for line in run.proc.tail):
            return "訓練器目前還不能練這張賽道（它的岔路接法不支援）"
        return "訓練程式啟動失敗，詳細原因在 train.log" if run.status == Status.STARTING else "訓練程式意外結束，已保留最近一次存檔"

    # ---- disk upkeep
    def _copy_checkpoints(self, run: Run) -> bool:
        bdir = self.store.branch_dir(*run.sel.combo, run.sel.branch)
        copied = False
        for name in ("last.pt", "best.pt"):
            src = run.segdir / name
            try:
                mtime = src.stat().st_mtime
                if run.copied.get(name) != mtime:
                    atomic_copy(src, bdir / name)
                    run.copied[name] = mtime
                    copied = True
            except OSError:
                pass  # not written yet, or being replaced: the next tick tries again
        return copied

    def _prune_old_segments(self, run: Run) -> None:
        """The new segment runs: the branch's older segment folders in the trainer's runs/ are not needed any more."""
        for seg in run.branch.segments[:-1]:
            shutil.rmtree(self.setup.runs / seg.name, ignore_errors=True)

    def _prune_live(self, run: Run) -> None:
        """Files of a running segment that grow without a bound of their own: the eval ghost recordings and the finish log."""
        records = run.segdir / "records"
        if records.is_dir():
            files = sorted((p for p in records.iterdir() if p.is_file()), key=lambda p: p.stat().st_mtime, reverse=True)
            for p in files[KEEP_KSV:]:
                p.unlink(missing_ok=True)
        finishes = run.segdir / "train-finishes.csv"
        try:
            if finishes.stat().st_size > FINISH_CSV_LIMIT:
                finishes.unlink()  # the workers append open-write-close and write the header again when the file is gone
        except OSError:
            pass

    # ---- the watcher
    def _end_gauge_stage(self, branch: Branch) -> None:
        """A branch on the start recipe that has a legal finish and has trained newmap.py's first step (GAUGE_STAGE_SECONDS): continue with
        the gauge reward at GAUGE_REWARD_AFTER_STAGE (newmap.py's next step passes none). Called at the first legal finish and on every export pass.
        A branch whose gauge reward a person set (recipe "fixed") is never touched."""
        with self.lock:
            live = self._branch_of(branch.selection)
            if live is None or live.recipe != "start" or live.lineage_seconds() < GAUGE_STAGE_SECONDS or not self.store.best_info(live):
                return
            live.rewards["--gauge-reward"] = GAUGE_REWARD_AFTER_STAGE
            live.recipe = "next"
            self.store.save_branch(live)
            self.log(f"{live.selection}: first step done, gauge reward {GAUGE_REWARD_AFTER_STAGE}")
            run = next((r for r in self.live if r.sel == live.selection and r.status == Status.RUNNING), None)
            if run:
                self._request_stop(run, restart=True)

    def _check_saved_bests(self) -> None:
        """One branch per call (the watcher ticks between them, so exports and the HTTP answers are not held up): the next branch whose best has not been
        checked against exporter.START_REV, the one the service shows first. A branch that could not be checked (no replay data, a failed export) waits EXPORT_EVERY."""
        if self.setup.missing():
            return
        now = time.time()
        sel = self.current.sel if self.current else self.selection
        stored = [b for track, kart in self.store.combos() for b in self.store.branches(track, kart)]
        for b in sorted(stored, key=lambda b: b.selection != sel):
            if self._check_failed.get(b.selection, 0) > now - EXPORT_EVERY or not self.exporter.start_check_pending(b):
                continue
            with self.lock:
                branch = self._branch_of(b.selection) or b
                trained = branch.lineage_seconds()
            if self.exporter.check_saved_best(branch, trained):
                self._check_failed.pop(b.selection, None)
            else:
                self._check_failed[b.selection] = now
            self._poke = True
            return

    def watch(self) -> None:
        while not self.stopped.is_set():
            try:
                self._check_saved_bests()
                now = time.time()
                if self._poke or now - self._last_pass >= EXPORT_EVERY:
                    self._poke = False
                    self._last_pass = now
                    self._export_pass()
            except Exception as error:
                self.log(f"watcher error: {error!r}")
            self.stopped.wait(10)

    def _export_pass(self) -> None:
        with self.lock:
            sel = self.current.sel if self.current else self.selection
            if sel is None or self.setup.missing():
                return
            branch = self.store.load_branch(*sel.combo, sel.branch)
            live = next((r for r in self.live if r.sel == sel and r.segdir), None)
            segdir = live.segdir if live else None
            trained = self._trained(sel)
        if branch is not None and not self.exporter.start_check_pending(branch):  # its saved best is checked first: a race saved under an older start must not stand in the way of a new one
            self.exporter.run_pass(branch, segdir, trained)
            self._end_gauge_stage(branch)
