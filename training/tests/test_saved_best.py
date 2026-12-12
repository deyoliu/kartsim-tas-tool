"""The saved best after the tool's start changed (#11, kt_service/exporter.py START_REV): once per branch the best is replayed; one that still finishes on its
last frame is kept, one that does not is set aside (renamed, not deleted), the page is told there is no best, and the branch's checkpoints go through the exporter again.
A restart in the middle resumes with the branches not done."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kt_service import core, exporter  # noqa: E402
from kt_service.exporter import START_CHECK, START_REV, ExportError  # noqa: E402
from kt_service.model import Catalog, Selection, Stats  # noqa: E402
from kt_service.trainer import TrainerSetup  # noqa: E402

TRACK, KART = "desert_R01", 1587


class Ready(TrainerSetup):
    def missing(self):
        return []


def stats(time_ms: int, finished: bool = True, collisions: int = 0) -> Stats:
    return Stats(finished, time_ms // 16, time_ms, collisions, 0.5, 1, 0)


def make_core(tmp_path, replays: dict, exports: dict | None = None) -> tuple[core.Core, list]:
    """A service whose replay answers from `replays` (best.frames.json's first value -> Stats, a missing key raises ExportError)
    and whose checkpoint export answers from `exports` (checkpoint name -> frames file content, or None for a race that does not finish)."""
    service = core.Core(tmp_path / "root", Ready(tmp_path / "trainer", "copy"), Catalog([], []), 0)
    calls: list = []

    def replay(frames: Path, track: str, kart: int) -> Stats:
        tag = json.loads(frames.read_text("utf-8"))[0][0]
        calls.append(("replay", tag))
        if tag not in replays:
            raise ExportError("no replay", "no data")
        return replays[tag]

    def checkpoint_frames(branch, pt: Path, work: Path):
        calls.append(("export", pt.name))
        outcome = (exports or {}).get(pt.name)
        if isinstance(outcome, Exception):
            raise outcome
        if outcome is None:
            return None
        frames = work / "race.frames.json"
        frames.write_text(json.dumps([[outcome, 0, 0, 0, 0]]), "utf-8")
        return frames

    service.exporter.replay = replay
    service.exporter._checkpoint_frames = checkpoint_frames
    return service, calls


def branch_with_best(service, tag: int, time_ms: int, collisions: int = 0, name: str = "main", checkpoints: bool = True):
    store = service.store
    branch = store.create_branch(TRACK, KART, name, {}, "fixed")
    bdir = store.branch_dir(TRACK, KART, branch.id)
    (bdir / "best.frames.json").write_text(json.dumps([[tag, 0, 0, 0, 0]]), "utf-8")
    (bdir / "best.json").write_text(json.dumps({"timeMs": time_ms, "collisions": collisions, "id": f"1-{time_ms}", "frames": 1}), "utf-8")
    (bdir / "history.json").write_text(json.dumps([[100, 130.0], [200, time_ms / 1000]]), "utf-8")
    if checkpoints:
        (bdir / "last.pt").write_bytes(b"last")
        (bdir / "best.pt").write_bytes(b"best")
    return branch, bdir


def mark_of(bdir: Path) -> dict:
    return json.loads((bdir / START_CHECK).read_text("utf-8"))


def test_a_best_that_still_finishes_is_kept_and_its_numbers_refreshed(tmp_path):
    service, calls = make_core(tmp_path, {1: stats(120000, collisions=3)})
    branch, bdir = branch_with_best(service, 1, 120000, collisions=0)
    assert service.exporter.check_saved_best(branch, 200)
    info = json.loads((bdir / "best.json").read_text("utf-8"))
    assert info["timeMs"] == 120000 and info["collisions"] == 3 and info["id"] == "1-120000"  # the wall hits changed; the race and its id did not
    assert mark_of(bdir)["result"] == "kept" and mark_of(bdir)["rev"] == START_REV
    assert not any(c[0] == "export" for c in calls)
    assert not service.exporter.start_check_pending(branch)
    assert service.exporter.check_saved_best(branch, 200)
    assert calls == [("replay", 1)]  # the second look replays nothing


def test_a_best_that_no_longer_finishes_is_set_aside_not_deleted_and_the_page_sees_none(tmp_path):
    service, calls = make_core(tmp_path, {1: stats(120000, finished=False)}, exports={"last.pt": None, "best.pt": None})
    branch, bdir = branch_with_best(service, 1, 120000)
    assert service.exporter.check_saved_best(branch, 200)
    assert not (bdir / "best.json").exists() and not (bdir / "best.frames.json").exists()
    assert json.loads((bdir / f"best.old-r{START_REV}.json").read_text("utf-8"))["timeMs"] == 120000  # kept under another name
    assert (bdir / f"best.old-r{START_REV}.frames.json").is_file()
    assert (bdir / "last.pt").is_file() and (bdir / "best.pt").is_file()
    assert json.loads((bdir / "history.json").read_text("utf-8")) == [[100, 130.0], [200, 120.0]]  # the curve keeps its history
    service.selection = Selection(TRACK, KART, branch.id)
    assert service.state()["active"]["best"] is None
    assert service.branches(TRACK, KART)[0]["bestMs"] is None
    assert service.best_race(TRACK, KART, branch.id) is None
    assert service.state()["combos"][0]["bestMs"] is None
    assert service.state()["active"]["curves"][0]["stale"] is True  # the page must not read the old time as the best
    assert [c for c in calls if c[0] == "export"] == [("export", "last.pt"), ("export", "best.pt")]  # both checkpoints went through the exporter again
    assert mark_of(bdir)["result"] == "dropped" and mark_of(bdir)["exported"] is True


def test_a_checkpoint_that_finishes_legally_gives_the_branch_a_new_best(tmp_path):
    service, calls = make_core(tmp_path, {1: stats(120000, finished=False), 2: stats(122000)}, exports={"last.pt": 2, "best.pt": None})
    branch, bdir = branch_with_best(service, 1, 120000)
    assert service.exporter.check_saved_best(branch, 300)
    assert json.loads((bdir / "best.json").read_text("utf-8"))["timeMs"] == 122000  # slower than the old time, and the one that is real
    assert json.loads((bdir / "best.frames.json").read_text("utf-8"))[0][0] == 2
    assert json.loads((bdir / "history.json").read_text("utf-8"))[-1] == [300, 122.0]
    assert mark_of(bdir)["now"] == 122000 and mark_of(bdir)["was"] == 120000
    service.selection = Selection(TRACK, KART, branch.id)
    curve = service.state()["active"]["curves"][0]
    assert service.state()["active"]["best"]["timeMs"] == 122000 and curve["stale"] is False


def test_an_export_that_fails_is_tried_again_and_the_best_stays_set_aside(tmp_path):
    outcomes = {"last.pt": ExportError("not ready", "download missing"), "best.pt": None}
    service, calls = make_core(tmp_path, {1: stats(120000, finished=False), 2: stats(125000)}, exports=outcomes)
    branch, bdir = branch_with_best(service, 1, 120000)
    assert not service.exporter.check_saved_best(branch, 200)  # not through the exporter: not done
    assert mark_of(bdir)["result"] == "dropped" and mark_of(bdir)["exported"] is False
    assert not (bdir / "best.json").exists()
    assert service.exporter.start_check_pending(branch)
    outcomes["last.pt"] = 2  # the download came
    assert service.exporter.check_saved_best(branch, 200)
    assert json.loads((bdir / "best.json").read_text("utf-8"))["timeMs"] == 125000
    assert [c for c in calls if c[0] == "replay"].count(("replay", 1)) == 1  # the old best was judged once, not again on the retry


def test_a_replay_that_cannot_run_decides_nothing(tmp_path):
    service, calls = make_core(tmp_path, {})
    branch, bdir = branch_with_best(service, 1, 120000)
    assert not service.exporter.check_saved_best(branch, 200)
    assert (bdir / "best.json").is_file() and not (bdir / START_CHECK).exists()  # nothing kept, nothing dropped: the next look decides


def test_a_branch_without_a_best_is_marked_without_a_replay(tmp_path):
    service, calls = make_core(tmp_path, {})
    branch = service.store.create_branch(TRACK, KART, "main", {}, "fixed")
    assert service.exporter.check_saved_best(branch, 0)
    assert mark_of(service.store.branch_dir(TRACK, KART, branch.id))["result"] == "none" and calls == []


def test_the_watcher_checks_one_branch_a_call_the_shown_one_first_and_a_restart_resumes(tmp_path):
    replays = {1: stats(100000), 2: stats(110000, finished=False), 3: stats(120000)}
    service, calls = make_core(tmp_path, replays, exports={"last.pt": None, "best.pt": None})
    a, adir = branch_with_best(service, 1, 100000, name="a")
    b, bdir = branch_with_best(service, 2, 110000, name="b")
    c, cdir = branch_with_best(service, 3, 120000, name="c")
    service.selection = Selection(TRACK, KART, c.id)
    service._check_saved_bests()
    assert [x for x in calls if x[0] == "replay"] == [("replay", 3)] and (cdir / START_CHECK).is_file() and not (adir / START_CHECK).exists()  # one branch, the shown one
    service._check_saved_bests()  # "the service is interrupted" here: the others are not done yet
    assert (adir / START_CHECK).is_file() and not (bdir / START_CHECK).exists()
    again, calls2 = make_core(tmp_path, replays, exports={"last.pt": None, "best.pt": None})  # a new service on the same data
    again._check_saved_bests()
    assert [x for x in calls2 if x[0] == "replay"] == [("replay", 2)]  # exactly the branch not done
    again._check_saved_bests()
    again._check_saved_bests()
    assert [x for x in calls2 if x[0] == "replay"] == [("replay", 2)]  # and a third start has nothing to do
    assert not (bdir / "best.json").exists() and (adir / "best.json").is_file() and (cdir / "best.json").is_file()


def test_a_resume_after_the_marker_but_before_the_rename_finishes_the_job(tmp_path):
    service, calls = make_core(tmp_path, {1: stats(120000, finished=False)}, exports={"last.pt": None, "best.pt": None})
    branch, bdir = branch_with_best(service, 1, 120000)
    (bdir / START_CHECK).write_text(json.dumps({"rev": START_REV, "result": "dropped", "was": 120000, "exported": False}), "utf-8")  # the service died right after this
    assert service.exporter.start_check_pending(branch)
    assert service.exporter.check_saved_best(branch, 200)
    assert not (bdir / "best.json").exists() and (bdir / f"best.old-r{START_REV}.json").is_file()
    assert not any(c[0] == "replay" for c in calls)  # the verdict was already made


def test_the_export_pass_waits_for_the_check_of_its_branch(tmp_path):
    service, calls = make_core(tmp_path, {1: stats(120000, finished=False), 2: stats(125000)}, exports={"last.pt": 2, "best.pt": None})
    branch, bdir = branch_with_best(service, 1, 120000)
    service.selection = Selection(TRACK, KART, branch.id)
    service._export_pass()
    assert calls == []  # nothing is exported against a best that may be a race of the older start
    service._check_saved_bests()
    assert json.loads((bdir / "best.json").read_text("utf-8"))["timeMs"] == 125000
