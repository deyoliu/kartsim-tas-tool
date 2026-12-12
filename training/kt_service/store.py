"""Everything the service keeps on disk, under one root (training/runs/tool/). Every JSON file is written to a temp name and renamed into place."""
from __future__ import annotations

import json
import logging
import logging.handlers
import os
import shutil
import threading
import time
from dataclasses import asdict
from pathlib import Path

from .model import ActiveRun, Branch, Catalog, CatalogKart, CatalogTrack, RowStatus, Selection, Settings

LOG_BYTES, LOG_FILES = 2_000_000, 2  # the live file plus two rotated ones: 2 MB x 3


def atomic_write(path: Path, data: str | bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    if isinstance(data, str):
        tmp.write_text(data, encoding="utf-8")
    else:
        tmp.write_bytes(data)
    replace_retry(tmp, path)


def replace_retry(src: Path, dst: Path, tries: int = 20) -> None:
    """os.replace that waits out a reader holding the target open (Windows)."""
    for attempt in range(tries):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == tries - 1:
                raise
            time.sleep(0.1)


def atomic_copy(src: Path, dst: Path) -> None:
    tmp = dst.with_name(dst.name + ".tmp")
    shutil.copyfile(src, tmp)
    replace_retry(tmp, dst)


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return default


def rotating_logger(name: str, path: Path, fmt: str = "%(message)s") -> logging.Logger:
    path.parent.mkdir(parents=True, exist_ok=True)
    logger = logging.Logger(name)  # not registered with the logging module: one per file
    handler = logging.handlers.RotatingFileHandler(path, maxBytes=LOG_BYTES, backupCount=LOG_FILES, encoding="utf-8", delay=True)
    handler.setFormatter(logging.Formatter(fmt))
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    return logger


def folder_mb(path: Path) -> float:
    total = 0
    for p in path.rglob("*"):
        try:
            if p.is_file():
                total += p.stat().st_size
        except OSError:
            pass
    return round(total / 2**20, 1)


DEFAULT_REQUIRED = {"tracks": ["load", "parity", "finish", "trainer"], "karts": ["data", "parity"]}


def _status(row: dict, required: list[str], laps: bool) -> tuple[RowStatus, str | None, str | None]:
    """(status, why it is excluded, why it is not ok yet). The rule of tools/tas-catalog.mjs statusOf without the stamps; training/tests/catalog-status-cases.json holds the cases both must agree on."""
    status = row.get("status")
    if status == "excluded":
        reason = (row.get("exclude") or {}).get("reason")
        return ("excluded", reason, None) if reason else ("unverified", None, None)
    if status == "ok":
        checks = row.get("checks") or {}
        good = all((checks.get(name) or {}).get("pass") is True for name in required)
        if good and (not laps or (isinstance(row.get("laps"), int) and 1 <= row["laps"] <= 5)):
            return "ok", None, None
    return "unverified", None, (row.get("pending") or {}).get("text")


def load_catalog(path: Path) -> Catalog:
    data = json.loads(path.read_text("utf-8"))
    required = {**DEFAULT_REQUIRED, **(data.get("required") or {})}
    tracks, karts = [], []
    for t in data["tracks"]:
        status, excluded, pending = _status(t, required["tracks"], True)
        tracks.append(CatalogTrack(t["id"], t["name"], int(t.get("laps") or 2), t.get("theme", ""), t.get("themeTitle", ""), t.get("type", "speed"), status, pending, excluded))
    for k in data["karts"]:
        status, excluded, pending = _status(k, required["karts"], False)
        karts.append(CatalogKart(int(k["id"]), k["name"], status, pending, excluded))
    return Catalog(tracks, karts)


class LiveCatalog:

    def __init__(self, path: Path, finder: bool = False):
        self.path, self.finder, self._stamp, self._catalog, self._lock = path, finder, None, None, threading.Lock()
        self.current()

    def current(self) -> Catalog:
        with self._lock:
            try:
                stat = self.path.stat()
                stamp = (stat.st_mtime_ns, stat.st_size)
                if stamp != self._stamp:
                    self._catalog, self._stamp = load_catalog(self.path), stamp
            except (OSError, ValueError, KeyError):
                if self._catalog is None:
                    raise
            return self._catalog

    def track(self, track_id: str):
        return self.current().track(track_id)

    def kart(self, kart_id: int):
        return self.current().kart(kart_id)

    def refusal(self, track_id: str, kart_id):
        return self.current().refusal(track_id, kart_id, self.finder)

    def to_json(self) -> dict:
        return self.current().to_json()


class Store:
    def __init__(self, root: Path):
        self.root = root
        root.mkdir(parents=True, exist_ok=True)

    # ---- service.json: settings, the last selection, the run in flight
    @property
    def service_file(self) -> Path:
        return self.root / "service.json"

    def load_service(self) -> tuple[Settings, Selection | None, ActiveRun | None]:
        data = read_json(self.service_file, {}) or {}
        try:
            settings = Settings().updated(data.get("settings") or {})
        except ValueError:
            settings = Settings()
        sel = Selection(**data["selection"]) if data.get("selection") else None
        run = ActiveRun(**data["run"]) if data.get("run") else None
        return settings, sel, run

    def save_service(self, settings: Settings, sel: Selection | None, run: ActiveRun | None) -> None:
        atomic_write(self.service_file, json.dumps({"settings": asdict(settings), "selection": asdict(sel) if sel else None,
                                                    "run": asdict(run) if run else None}, ensure_ascii=False, indent=1))

    # ---- branches
    def combo_dir(self, track: str, kart: int) -> Path:
        return self.root / f"{track}~{kart}"

    def branch_dir(self, track: str, kart: int, branch_id: str) -> Path:
        return self.combo_dir(track, kart) / branch_id

    def load_branch(self, track: str, kart: int, branch_id: str) -> Branch | None:
        data = read_json(self.branch_dir(track, kart, branch_id) / "branch.json")
        return Branch.from_dict(data) if data else None

    def save_branch(self, branch: Branch) -> None:
        branch.trainedSeconds = branch.lineage_seconds()
        atomic_write(self.branch_dir(branch.track, branch.kart, branch.id) / "branch.json",
                     json.dumps(asdict(branch), ensure_ascii=False, indent=1))

    def branches(self, track: str, kart: int) -> list[Branch]:
        found = []
        folder = self.combo_dir(track, kart)
        if folder.is_dir():
            for sub in sorted(folder.iterdir()):
                branch = self.load_branch(track, kart, sub.name) if sub.is_dir() else None
                if branch:
                    found.append(branch)
        return found

    def combos(self) -> list[tuple[str, int]]:
        found = []
        for folder in sorted(self.root.iterdir()):
            if folder.is_dir() and "~" in folder.name:
                track, _, kart = folder.name.partition("~")
                if kart.isdigit():
                    found.append((track, int(kart)))
        return found

    def create_branch(self, track: str, kart: int, name: str, rewards: dict, recipe: str, parent: str | None = None,
                      forked_at: int = 0, forked_episodes: int | None = 0, forked_steps: int | None = 0) -> Branch:
        existing = [int(b.id[1:]) for b in self.branches(track, kart)]
        counter = self.combo_dir(track, kart) / "last-id.txt"  # an id is never given twice: a child's `parent` must not point at a later, unrelated branch
        try:
            existing.append(int(counter.read_text("utf-8").strip()))
        except (OSError, ValueError):
            pass
        number = max(existing, default=0) + 1
        atomic_write(counter, str(number))
        branch = Branch(id=f"b{number}", name=name, track=track, kart=kart, parent=parent, forkedAtSeconds=forked_at,
                        createdAt=time.time(), rewards=dict(rewards), recipe=recipe, episodesBefore=forked_episodes, stepsBefore=forked_steps)
        self.save_branch(branch)
        return branch

    def delete_branch(self, track: str, kart: int, branch_id: str) -> None:
        shutil.rmtree(self.branch_dir(track, kart, branch_id), ignore_errors=True)

    def default_branch(self, track: str, kart: int) -> Branch | None:
        """The branch a start without a branch id continues: the most recently active one."""
        return max(self.branches(track, kart), key=Branch.last_activity, default=None)

    # ---- best race of a branch
    def best_info(self, branch: Branch) -> dict | None:
        return read_json(self.branch_dir(branch.track, branch.kart, branch.id) / "best.json")

    def curve(self, branch: Branch) -> list[list[float]]:
        return read_json(self.branch_dir(branch.track, branch.kart, branch.id) / "history.json", []) or []
