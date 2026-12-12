"""The official trainer (the patched copy webclone-repress): where it lives, how a segment is started, how its progress is read."""
from __future__ import annotations

import csv
import json
import os
import shutil
import subprocess
import threading
from collections import deque
from dataclasses import dataclass
from pathlib import Path

from . import rewards, winproc
from .model import Branch, Progress, Selection, Settings

TRAINING_DIR = Path(__file__).resolve().parent.parent
REPO_DIR = TRAINING_DIR.parent
TRAIN_HOURS = "100000"  # "very large": the service stops a segment itself (STOP file)
ENVS_PER_WORKER = 16
EVAL_EVERY = "10"  # rounds between timed races; the trainer saves last.pt at each of them, so a crash loses minutes, not hours
# The trainer's rollback is off. Its rule: three timed races in a row slower than the best (by 3 %, at least 2 s) or unfinished -> load best.pt
# and halve the learning rate, which never comes back within the run. One unchanged model's timed races differ by far more than that
# (gold_R01, learning rate 1e-9, so the same weights: 131.5 to 149.6 s, 0 to 70 wall hits, sometimes stuck at 9 s), so the best is the
# luckiest race and the rule fires on noise: gold_R01 21 times in an hour (3e-4 -> 1e-9), ice_R01 11, village_I02 9 in 35 minutes, and
# those runs stopped learning. Every forest_I04 branch that trained well fired it 0 or 1 times. village_I02 from the stalled model with
# rollback off: 142 s -> 122 s test races in 15 minutes (2026-12-12, TAS repo #28/#35). The service keeps its own best race regardless.
ROLLBACK_PATIENCE = "0"


@dataclass(frozen=True)
class TrainerSetup:
    root: Path  # holds kart-train/<copy>/rl and .tools/node
    copy: str

    @property
    def rl(self) -> Path:
        return self.root / "kart-train" / self.copy / "rl"

    @property
    def runs(self) -> Path:
        return self.rl / "runs"

    @property
    def python(self) -> Path:
        venv = TRAINING_DIR / ".venv" / "Scripts" / "python.exe"
        return venv if venv.is_file() else self.root / "python" / "python.exe"

    @property
    def node_dir(self) -> Path | None:
        for candidate in (self.root / ".tools" / "node", REPO_DIR / "bin"):
            if (candidate / "node.exe").is_file():
                return candidate
        found = shutil.which("node")
        return Path(found).parent if found else None

    def missing(self) -> list[str]:
        gaps = []
        if not self.python.is_file():
            gaps.append("python")
        if not (self.rl / "train.py").is_file():
            gaps.append("trainer")
        if self.node_dir is None:
            gaps.append("node")
        return gaps


def load_setup() -> TrainerSetup:
    """training/trainer.json (untracked, one machine's choice) or, absent, what the install issue (#23) fills: training/runtime."""
    try:
        data = json.loads((TRAINING_DIR / "trainer.json").read_text("utf-8"))
        return TrainerSetup(Path(data["root"]), data.get("copy", "webclone-repress"))
    except (OSError, ValueError, KeyError):
        return TrainerSetup(TRAINING_DIR / "runtime", "webclone-repress")


def worker_count(settings: Settings) -> tuple[int, int]:
    """(workers, envs per worker): half of the logical processors or all of them; KT_TOOL_WORKERS / KT_TOOL_ENVS override (smoke tests)."""
    cores = winproc.logical_cores()
    workers = int(os.environ.get("KT_TOOL_WORKERS") or (cores if settings.cpu == "full" else max(1, cores // 2)))
    envs = int(os.environ.get("KT_TOOL_ENVS") or ENVS_PER_WORKER)
    return workers, envs


def segment_command(setup: TrainerSetup, sel: Selection, branch: Branch, name: str, settings: Settings, init: Path | None) -> list[str]:
    workers, envs = worker_count(settings)
    cmd = [str(setup.python), "-u", "train.py", "--map", sel.track, "--name", name, "--hours", TRAIN_HOURS, "--rules", "5",
           "--workers", str(workers), "--envs", str(envs), "--kart", str(sel.kart), "--eval-every", EVAL_EVERY,
           "--rollback-patience", ROLLBACK_PATIENCE]
    cmd += rewards.trainer_args(branch.rewards)
    if init is not None:
        cmd += ["--init", str(init)]
    return cmd


def segment_env(setup: TrainerSetup, segdir: Path, branch: Branch) -> dict[str, str]:
    env = dict(os.environ)
    node = setup.node_dir
    if node:
        env["PATH"] = str(node) + os.pathsep + env.get("PATH", "")
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    for key in [k for k in env if k.startswith("KT_") and k not in ("KT_BASELINE",)]:
        del env[key]  # the stage switches of the owner's chain must not leak into a tool run
    env.update(rewards.trainer_env(branch.rewards))  # the branch's own environment settings (rewards.py): the only KT_ variables besides the finish log
    env["KT_FINISH_LOG"] = str(segdir / "train-finishes.csv")  # the patched env also writes train-records/ beside it
    return env


class TrainerProc:
    """A running trainer: started by this service (popen) or found again after a restart (pid + creation time only)."""

    def __init__(self, pid: int, created: int | None, popen: subprocess.Popen | None = None):
        self.pid, self.created, self.popen = pid, created, popen
        self.tail: deque[str] = deque(maxlen=30)  # the last lines it printed, to say why it ended

    @staticmethod
    def spawn(cmd: list[str], cwd: Path, env: dict[str, str], log_line) -> "TrainerProc":
        popen = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                 creationflags=winproc.CREATE_NO_WINDOW | winproc.BELOW_NORMAL_PRIORITY | winproc.CREATE_NEW_PROCESS_GROUP)
        proc = TrainerProc(popen.pid, winproc.created_at(popen.pid), popen)

        def pump():
            for raw in popen.stdout:  # the pipe is drained for as long as the trainer lives; the log is rotated by log_line
                line = raw.decode("utf-8", errors="replace").rstrip()
                proc.tail.append(line)
                log_line(line)
        threading.Thread(target=pump, daemon=True, name=f"trainer-log-{popen.pid}").start()
        return proc

    def alive(self) -> bool:
        if self.popen is not None:
            return self.popen.poll() is None
        return winproc.is_same_process(self.pid, self.created)

    def exit_code(self) -> int | None:
        return self.popen.poll() if self.popen is not None else None

    def kill(self) -> None:
        winproc.kill_tree(self.pid)


RECENT_ROUNDS = 200  # about 15 minutes of training: some 20 test races (one every --eval-every 10 rounds)


def estimated_episodes(row: dict, round_decisions: float, repeat: int) -> float:
    """An ESTIMATE, for history only: the episodes a round of an old progress.csv (no `episodes` column) ended. The round simulated decisions x repeat x 0.016
    game seconds; at the round's mean speed that is as many metres, and an episode was episode_m metres long on average."""
    metres = float(row.get("episode_m") or 0)
    return round_decisions * repeat * 0.016 * float(row.get("episode_m_per_s") or 0) / metres if metres > 0 else 0.0


def finished_races(segdir: Path) -> tuple[int | None, list[tuple[int, float, float]]]:
    """(the round of the last complete row, [(round, hours, seconds)] of the complete rows whose timed test race finished) of progress.csv (#40).
    The trainer appends while this reads: a row cut off by the read has too few fields and is left for the next read, so its race is not lost."""
    try:
        with (segdir / "progress.csv").open(encoding="utf-8", newline="") as f:
            rows = [r for r in csv.DictReader(f) if r.get("round", "").isdigit() and None not in r.values() and None not in r]
    except OSError:
        return None, []
    races = [(int(r["round"]), float(r["hours"]), float(r["race_s"])) for r in rows if r.get("race_outcome") == "finished" and r.get("race_s") and r.get("hours")]
    return (int(rows[-1]["round"]) if rows else None), races


def read_progress(segdir: Path, repeat: int = 2) -> Progress:
    """Rows, decisions, mean fps of the last 5 rounds, best race seconds and the episodes ended from progress.csv (the trainer appends to it while this reads).
    Episodes are the trainer's own `episodes` column summed; a row without it counts as estimated_episodes (`repeat`: the branch's --repeat)."""
    path = segdir / "progress.csv"
    try:
        with path.open(encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f)
            rows = [r for r in reader if r.get("round", "").isdigit() and r.get("fps")]
            counted = "episodes" in (reader.fieldnames or ())
    except OSError:
        return Progress()
    if not rows:
        return Progress()
    episodes, before = 0.0, 0.0
    for r in rows:
        now = float(r["decisions"])
        episodes += float(r["episodes"]) if r.get("episodes") else estimated_episodes(r, now - before, repeat)
        before = now
    tail = rows[-RECENT_ROUNDS:]
    finishes = [float(r["race_s"]) for r in tail if r.get("race_outcome") == "finished" and r.get("race_s")]
    speeds = [float(r["episode_m_per_s"]) for r in tail if r.get("episode_m_per_s")]
    lost = [float(r.get("fell") or 0) + float(r.get("stalled") or 0) for r in tail if r.get("fell") or r.get("stalled")]
    about = {"finishMs": round(sum(finishes) / len(finishes) * 1000) if finishes else None,
             "speedKmh": round(sum(speeds) / len(speeds) * 3.6, 1) if speeds else None,
             "lostShare": round(sum(lost) / len(lost), 4) if lost else None}
    recent = [float(r["fps"]) for r in rows[-5:]]
    best = [float(r["best_s"]) for r in rows if r.get("best_s")]
    return Progress(rows=len(rows), decisions=int(float(rows[-1]["decisions"])), fps=round(sum(recent) / len(recent)), bestSeconds=min(best) if best else None, recent=about,
                    episodes=round(episodes), counted=counted, hours=float(rows[-1].get("hours") or 0))
