"""Turns a branch's new checkpoints (and the trainer's record races) into the branch's best race.

One pass, one export at a time, below normal priority: checkpoint -> keys (tools/export_race.py) -> TAS frames (tools/kt-keys-to-frames.mjs)
-> replay in the tool's physics (tools/race-stats.mjs). A race that replays to its last frame and takes the place of the branch's best (`replaces`:
within the allowed wall hits first, then faster) is published:
best.frames.json first, best.json last (its presence says the frames are ready). Only this module writes best.*, history.json and exported.json.
"""
from __future__ import annotations

import hashlib
import json
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable

from . import rewards, winproc
from .model import Branch, Catalog, Stats
from .store import Store, atomic_write, read_json, replace_retry
from .trainer import REPO_DIR, TRAINING_DIR, TrainerSetup

LAB = REPO_DIR / "external" / "KartSim" / "kart-ai-lab"
FLAGS = winproc.CREATE_NO_WINDOW | winproc.BELOW_NORMAL_PRIORITY
EXPORT_TIMEOUT = 900
MAX_RECORDS_PER_PASS = 3
KEEP_RECORDS = 3
CURVE_LIMIT = 600
SEEN_LIMIT = 300

# The revision of the tool's race start that the saved bests were last checked against (#11, TAS repo). Raise it by one whenever a change makes a race
# that was saved before replay differently (the start, the physics); every branch then replays its best once more and drops it when it no longer finishes.
# It is a constant here and not the tool stamp (tools/tas-catalog.mjs) because the service runs on computers that have no status table to stamp it.
START_REV = 1
START_CHECK = "best-start.json"  # in the branch folder: {"rev", "result": kept | dropped | none, "was": old time, "exported": the dropped best's checkpoints went through the exporter again}
NOTE_NO_REPLAY = "這張賽道的重播資料還沒準備好，暫時無法顯示最佳成績"
NOTE_EXPORT_FAILED = "匯出最佳成績時出錯，下一輪會再試"


class ExportError(Exception):
    def __init__(self, note: str, detail: str):
        super().__init__(detail)
        self.note, self.detail = note, detail


def _run(cmd: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=FLAGS, timeout=EXPORT_TIMEOUT)


def thin_curve(points: list[list[float]], limit: int = CURVE_LIMIT) -> list[list[float]]:
    """At most `limit` points (CURVE_LIMIT), the first and the last always kept."""
    if len(points) <= limit:
        return points
    stride = -(-len(points) // limit)
    return points[::stride] + ([points[-1]] if (len(points) - 1) % stride else [])


def stats_fields(stats: Stats) -> dict:
    """The numbers of a replay that best.json carries."""
    return {"timeMs": stats.timeMs, "collisions": stats.collisions, "nitroShare": stats.nitroShare, "links": stats.links, "exceeds": stats.exceeds,
            "throttleOffShare": stats.throttleOffShare, "driftShare": stats.driftShare, "downFrames": stats.downFrames, "boostShare": stats.boostShare,
            "firstNitroS": stats.firstNitroS, "gaugePerS": stats.gaugePerS, "leftAtFinish": stats.leftAtFinish}


def wall_hits_allowed(branch: Branch) -> int:
    return int(rewards.value_of(branch.rewards, rewards.BY_KEY[rewards.WALL_HITS_ALLOWED]))


def within(wall_hits, allowed: int) -> bool:
    return (wall_hits or 0) <= allowed


def replaces(new: Stats, best: dict, allowed: int) -> bool:
    """Whether a finished race takes the place of the branch's best (#28): a race within the allowed wall hits beats any race over them,
    whatever the times; between two on the same side, the faster one."""
    new_ok, best_ok = within(new.collisions, allowed), within(best.get("collisions"), allowed)
    return new_ok if new_ok != best_ok else new.timeMs < best["timeMs"]


class Exporter:
    def __init__(self, store: Store, setup: TrainerSetup, catalog: Catalog, log: Callable[[str], None],
                 on_first_finish: Callable[[Branch], None] | None = None):
        self.store, self.setup, self.catalog, self.log = store, setup, catalog, log
        self.on_first_finish = on_first_finish
        self.notes: dict[tuple[str, int, str], str | None] = {}  # (track, kart, branch) -> what to tell the user about the last pass
        self._pass = threading.Lock()

    # ---- one pass over a branch
    def run_pass(self, branch: Branch, segdir: Path | None, trained: int) -> bool:
        """Export every unseen candidate of the branch. True when a new best was published."""
        with self._pass:
            return self._run_pass(branch, segdir, trained)

    def _run_pass(self, branch: Branch, segdir: Path | None, trained: int) -> bool:
        bdir = self.store.branch_dir(branch.track, branch.kart, branch.id)
        seen_file = bdir / "exported.json"
        seen: dict[str, float] = (read_json(seen_file, {}) or {}).get("seen", {})
        published = False
        note_key = (branch.track, branch.kart, branch.id)
        for pt in (bdir / "last.pt", bdir / "best.pt"):
            if not pt.is_file():
                continue
            sha = hashlib.sha256(pt.read_bytes()).hexdigest()[:16]
            if sha in seen:
                continue
            seen[sha] = time.time()
            try:
                with tempfile.TemporaryDirectory(prefix="kt-tool-") as work:
                    frames = self._checkpoint_frames(branch, pt, Path(work))
                    if frames is not None:
                        published |= self._offer(branch, frames, f"checkpoint {pt.name}", trained)
                self.notes[note_key] = None
            except ExportError as error:
                self.notes[note_key] = error.note
                seen.pop(sha, None)  # worth another try later (a missing download may have been fixed)
                self.log(f"export of {branch.track}~{branch.kart}/{branch.id} {pt.name} failed: {error.detail}")
                break
        if segdir is not None:
            published |= self._records(branch, segdir, seen, trained, note_key)
        trimmed = dict(sorted(seen.items(), key=lambda kv: kv[1])[-SEEN_LIMIT:])
        atomic_write(seen_file, json.dumps({"seen": trimmed}))
        return published

    # ---- the saved best, once per START_REV (#11): races saved under an older start are replayed, and one that no longer finishes is set aside
    def start_check_pending(self, branch: Branch) -> bool:
        """The branch's best has not been checked against this START_REV, or it was dropped and its checkpoints are not through the exporter yet."""
        mark = read_json(self.store.branch_dir(branch.track, branch.kart, branch.id) / START_CHECK, {}) or {}
        return mark.get("rev") != START_REV or (mark.get("result") == "dropped" and not mark.get("exported"))

    def check_saved_best(self, branch: Branch, trained: int) -> bool:
        """Replays the branch's best in today's physics, once per START_REV. It finishes on its last frame: kept (numbers that changed, such as the wall hits, are
        refreshed). It does not: best.json and best.frames.json are renamed to best.old-r<N>.* (nothing is deleted), the page is told there is no best, and the branch's
        checkpoints go through the exporter again, so a new best appears when one of them finishes legally. Returns False when the check could not finish
        (the replay needs data that is not there, the export failed): the marker is not complete and the next call tries again. A restart in the middle resumes here."""
        with self._pass:
            bdir = self.store.branch_dir(branch.track, branch.kart, branch.id)
            mark = read_json(bdir / START_CHECK, {}) or {}
            where = f"{branch.track}~{branch.kart}/{branch.id}"
            if mark.get("rev") != START_REV:
                mark = self._judge_best(branch, bdir, where)
                if mark is None:
                    return False
                atomic_write(bdir / START_CHECK, json.dumps(mark))
            elif mark.get("result") != "dropped" or mark.get("exported"):
                return True
            if mark["result"] == "dropped":
                self._set_aside(bdir)  # again on a resume: both steps are safe to repeat
                atomic_write(bdir / "exported.json", json.dumps({"seen": {}}))
                self.notes.pop((branch.track, branch.kart, branch.id), None)
                self._run_pass(branch, None, trained)
                mark["exported"] = not self.notes.get((branch.track, branch.kart, branch.id))
                mark["now"] = (self.store.best_info(branch) or {}).get("timeMs")
                atomic_write(bdir / START_CHECK, json.dumps(mark))
                self.log(f"{where}: the checkpoints went through the exporter again " + ("" if mark["exported"] else "(not all of them: tried again later) ")
                         + (f"and the branch has a new best, {mark['now'] / 1000:.3f} s" if mark["now"] else "and none of them finishes yet"))
            return bool(mark.get("exported", True))

    def _judge_best(self, branch: Branch, bdir: Path, where: str) -> dict | None:
        """The marker for a branch whose best is checked now, or None when the replay could not run."""
        info, frames = self.store.best_info(branch), bdir / "best.frames.json"
        if not info or not frames.is_file():
            return {"rev": START_REV, "result": "none", "checkedAt": time.time()}
        try:
            stats = self.replay(frames, branch.track, branch.kart)
        except ExportError as error:
            self.log(f"{where}: the saved best could not be checked yet: {error.detail}")
            return None
        if stats.finished:
            fresh = {**info, **stats_fields(stats)}
            if fresh != info:
                atomic_write(bdir / "best.json", json.dumps(fresh))
            self.log(f"{where}: the saved best {info['timeMs'] / 1000:.3f} s still finishes, {info.get('collisions')} -> {stats.collisions} wall hits")
            return {"rev": START_REV, "result": "kept", "checkedAt": time.time(), "was": info["timeMs"], "now": stats.timeMs}
        self.log(f"{where}: the saved best {info['timeMs'] / 1000:.3f} s does not finish on its last frame any more (the replay ends at frame {stats.finishFrame}); set aside")
        return {"rev": START_REV, "result": "dropped", "checkedAt": time.time(), "was": info["timeMs"], "exported": False}

    @staticmethod
    def _set_aside(bdir: Path) -> None:
        """The dropped best's two files get another name (best.json goes first: its presence says the frames are ready)."""
        for name, new in (("best.json", f"best.old-r{START_REV}.json"), ("best.frames.json", f"best.old-r{START_REV}.frames.json")):
            if (bdir / name).is_file():
                replace_retry(bdir / name, bdir / new)

    def _records(self, branch: Branch, segdir: Path, seen: dict, trained: int, note_key) -> bool:
        """Races the trainer saved during training (train-records/<ms>.frames.json): no checkpoint drives them again, so they replay as keys only."""
        folder = segdir / "train-records"
        if not folder.is_dir():
            return False
        files = sorted((p for p in folder.glob("*.frames.json") if p.name.split(".")[0].isdigit()), key=lambda p: int(p.name.split(".")[0]))
        allowed = wall_hits_allowed(branch)

        def to_beat() -> int | None:
            """The time a record must be under to be worth a replay. None: any record is, while the best has more wall hits than allowed
            (a record's wall hits are only known once it is replayed)."""
            info = self.store.best_info(branch)
            return info["timeMs"] if info and within(info.get("collisions"), allowed) else None

        best = to_beat()
        published = False
        tried = 0
        for p in files:
            key = f"rec:{segdir.name}/{p.name}"
            ms = int(p.name.split(".")[0])
            if key in seen:
                continue
            if best is not None and ms >= best or tried >= MAX_RECORDS_PER_PASS:
                seen[key] = time.time()
                continue
            tried += 1
            seen[key] = time.time()
            try:
                if self._offer(branch, p, "training record", trained):
                    published = True
                    best = to_beat()
                self.notes[note_key] = None
            except ExportError as error:
                self.notes[note_key] = error.note
                seen.pop(key, None)
                self.log(f"record {p.name} of {branch.track}~{branch.kart}/{branch.id} failed: {error.detail}")
                break
        for p in files[KEEP_RECORDS:]:  # the folder is the trainer's own record gate: keep the fastest few, drop the rest
            p.unlink(missing_ok=True)
        return published

    # ---- the pipeline
    def _checkpoint_frames(self, branch: Branch, pt: Path, work: Path) -> Path | None:
        """Frames of the race a checkpoint drives, or None when that race does not finish."""
        track = self.catalog.track(branch.track)
        keys, frames = work / "race.keys.json", work / "race.frames.json"
        done = _run([str(self.setup.python), "-X", "utf8", str(TRAINING_DIR / "tools" / "export_race.py"), str(pt), str(keys),
                     "--copy-dir", str(self.setup.rl.parent), "--node-dir", str(self.setup.node_dir), "--track", branch.track,
                     "--kart", str(branch.kart), "--laps", str(track.laps if track else 2)])
        if done.returncode != 0 or not keys.is_file():
            raise ExportError(NOTE_EXPORT_FAILED, (done.stdout + done.stderr)[-400:])
        if json.loads(keys.read_text("utf-8"))["race"]["state"] != "finished":
            return None
        done = _run([str(self.setup.node_dir / "node.exe"), str(TRAINING_DIR / "tools" / "kt-keys-to-frames.mjs"), str(keys), str(frames)])
        if done.returncode != 0 or not frames.is_file():
            raise ExportError(NOTE_EXPORT_FAILED, (done.stdout + done.stderr)[-400:])
        return frames

    def replay(self, frames: Path, track_id: str, kart: int) -> Stats:
        track = self.catalog.track(track_id)
        with tempfile.TemporaryDirectory(prefix="kt-stats-") as work:
            out = Path(work) / "stats.json"
            done = _run([str(self.setup.node_dir / "node.exe"), "--import", "./src/bootstrap.mjs", "../../../training/tools/race-stats.mjs", str(frames.resolve()),
                         "--track", track_id, "--vehicle", str(kart), "--laps", str(track.laps if track else 2), "--json", str(out)], cwd=LAB)
            if done.returncode != 0 or not out.is_file():
                raise ExportError(NOTE_NO_REPLAY, (done.stdout + done.stderr)[-400:])
            data = json.loads(out.read_text("utf-8"))
        return Stats(data["finished"], data["finishFrame"], data["timeMs"], data["collisions"], data["nitroShare"], data["links"], data["exceeds"],
                     data.get("throttleOffShare", 0.0), data.get("driftShare", 0.0), data.get("downFrames", 0), data.get("boostShare", 0.0),
                     data.get("firstNitroS"), data.get("gaugePerS", 0.0), data.get("leftAtFinish", 0.0))

    def _offer(self, branch: Branch, frames: Path, source: str, trained: int) -> bool:
        stats = self.replay(frames, branch.track, branch.kart)
        where = f"{branch.track}~{branch.kart}/{branch.id} {source}"
        if not stats.finished:
            self.log(f"{where}: does not replay to its last frame, not published")
            return False
        self.log(f"{where}: {stats.timeMs / 1000:.3f} s, {stats.collisions} wall hits, throttle off {stats.throttleOffShare:.1%}, "
                 f"drift {stats.driftShare:.1%}, boost {stats.boostShare:.1%}, first nitro {stats.firstNitroS} s, gauge {stats.gaugePerS:.2f}/s, left {stats.leftAtFinish:.2f}, "
                 f"down {stats.downFrames} frames, after {trained} s")
        best = self.store.best_info(branch)
        if best and not replaces(stats, best, wall_hits_allowed(branch)):
            return False
        self.publish(branch, frames, stats, source, trained, first=not best)
        return True

    def publish(self, branch: Branch, frames: Path, stats: Stats, source: str, trained: int, first: bool) -> None:
        bdir = self.store.branch_dir(branch.track, branch.kart, branch.id)
        track = self.catalog.track(branch.track)
        data = json.loads(frames.read_text("utf-8"))
        data = data if isinstance(data, list) else data["frames"]
        atomic_write(bdir / "best.frames.json", json.dumps(data, separators=(",", ":")))
        now = int(time.time() * 1000)
        atomic_write(bdir / "best.json", json.dumps({
            **stats_fields(stats), "updated": now, "id": f"{now}-{stats.timeMs}", "offset": 0, "frames": len(data), "frameMs": 16, "track": branch.track,
            "vehicle": branch.kart, "laps": track.laps if track else 2, "source": f"training service: {source}"}))
        curve = read_json(bdir / "history.json", []) or []
        curve.append([trained, round(stats.timeMs / 1000, 3)])
        atomic_write(bdir / "history.json", json.dumps(thin_curve(curve), separators=(",", ":")))
        self.log(f"{branch.track}~{branch.kart}/{branch.id}: new best {stats.timeMs / 1000:.3f} s from {source}")
        if first and self.on_first_finish:
            self.on_first_finish(branch)
