"""The dots behind the progress curve (#40): the finished timed test races of a branch, taken from progress.csv while the segment folder exists, kept in
races.json, filled once from train.log for the segments whose folder is gone, and sent thinned with the curves."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kt_service import races  # noqa: E402
from kt_service.model import Segment  # noqa: E402
from kt_service.store import Store  # noqa: E402

HEAD = "round,decisions,hours,fps,episode_m_per_s,episode_m,fell,stalled,entropy,kl,value_loss,race_outcome,race_s,race_m,best_s,episodes"


def row(number: int, hours: float, outcome: str = "", seconds: str = "") -> str:
    return f"{number},{number * 1000},{hours},6000,50.0,2000,0,0,2.7,0,0,{outcome},{seconds},,,3"


def write_progress(runs: Path, segment: str, rows: list[str], end: str = "\n") -> None:
    (runs / segment).mkdir(parents=True, exist_ok=True)
    (runs / segment / "progress.csv").write_text("\n".join([HEAD, *rows]) + end, encoding="utf-8")


def setup(tmp_path, forked_at: int = 0):
    store = Store(tmp_path / "root")
    branch = store.create_branch("desert_R01", 1587, "main", {}, "fixed", forked_at=forked_at)
    return store, races.RaceLog(store, tmp_path / "runs"), branch, tmp_path / "runs"


def saved(store: Store, branch) -> dict:
    return json.loads((store.branch_dir(branch.track, branch.kart, branch.id) / races.RACES_FILE).read_text("utf-8"))


def test_only_finished_races_are_taken_and_none_twice(tmp_path):
    store, log, branch, runs = setup(tmp_path)
    branch.segments = [Segment("seg-1", 0, 4000)]
    write_progress(runs, "seg-1", [row(1, 0.01), row(10, 0.02, "finished", "120.5"), row(20, 0.04, "stuck", "30.1"), row(30, 0.06, "finished", "118.25")])
    assert log.collect(branch) == 2
    assert saved(store, branch)["pairs"] == [[72, 120.5], [216, 118.25]]
    assert log.collect(branch) == 0  # the same rows again: nothing new
    write_progress(runs, "seg-1", [row(1, 0.01), row(10, 0.02, "finished", "120.5"), row(20, 0.04, "stuck", "30.1"), row(30, 0.06, "finished", "118.25"), row(40, 0.08, "finished", "117")])
    assert log.collect(branch) == 1 and saved(store, branch)["pairs"][-1] == [288, 117.0]


def test_a_row_the_trainer_has_only_half_written_is_left_for_the_next_read(tmp_path):
    store, log, branch, runs = setup(tmp_path)
    branch.segments = [Segment("seg-1", 0, 4000)]
    whole = row(10, 0.02, "finished", "120.5")
    write_progress(runs, "seg-1", [row(1, 0.01), whole[:30]], end="")  # cut in the middle of the line
    assert log.collect(branch) == 0
    write_progress(runs, "seg-1", [row(1, 0.01), whole])
    assert log.collect(branch) == 1 and saved(store, branch)["pairs"] == [[72, 120.5]]


def test_a_new_segment_goes_on_after_the_old_one_and_its_folder_may_be_gone(tmp_path):
    store, log, branch, runs = setup(tmp_path)
    branch.segments = [Segment("seg-1", 1000, 5000)]  # 4000 s
    write_progress(runs, "seg-1", [row(10, 0.5, "finished", "119")])
    log.collect(branch)
    branch.segments.append(Segment("seg-2", 5100, 9100))  # the next segment: its rounds count from 1 again, the old folder is deleted
    (runs / "seg-1" / "progress.csv").unlink()
    write_progress(runs, "seg-2", [row(10, 0.01, "finished", "118"), row(20, 0.02, "unfinished", "5")])
    assert log.collect(branch) == 1
    assert saved(store, branch)["pairs"] == [[1800, 119.0], [4036, 118.0]]
    assert log.collect(branch) == 0


def test_a_forked_branch_counts_from_the_seconds_its_parent_had(tmp_path):
    store, log, branch, runs = setup(tmp_path, forked_at=7200)
    branch.segments = [Segment("seg-1", 0, 3600)]
    write_progress(runs, "seg-1", [row(10, 0.25, "finished", "117")])
    log.collect(branch)
    assert saved(store, branch)["pairs"] == [[7200 + 900, 117.0]]  # the axis of the best line: lineage_seconds
    assert branch.lineage_seconds() == 7200 + 3600


def test_over_the_cap_the_older_half_loses_every_second_pair():
    pairs = [[i, 100.0 + i % 7] for i in range(4000)]
    kept = races.thin_older_half(pairs)
    assert len(kept) <= races.KEEP and kept[0] == pairs[0]
    assert kept[-2000:] == pairs[-2000:]  # the recent part is as it was
    assert [p[0] for p in kept[:1000]] == list(range(0, 2000, 2))
    assert races.thin_older_half(pairs[:3000]) == pairs[:3000]


def test_the_wire_is_thinned_and_keeps_the_ends(tmp_path):
    store, log, branch, runs = setup(tmp_path)
    store_pairs = [[i * 10, 100.0 + i % 5] for i in range(2500)]
    (store.branch_dir(branch.track, branch.kart, branch.id) / races.RACES_FILE).write_text(json.dumps({"marks": {}, "pairs": store_pairs}), encoding="utf-8")
    wire = log.wire(branch)
    assert len(wire) <= races.WIRE + 1 and wire[0] == store_pairs[0] and wire[-1] == store_pairs[-1]
    assert log.wire(branch) is wire  # unchanged file: the cached answer


def log_text(launches: list[tuple[int | None, list[str]]]) -> str:
    out = ["RACE round=99 hours=9.00 finished 300.00 s (1 m) | best=1"]  # the tail of a launch whose start was rotated away
    for start, lines in launches:
        if start is not None:
            out.append(f"started from D:\\x\\last.pt: {start} decisions, best race 120.0 s")
        out.append("map=desert_R01 track=desert_R01-track.1s lapLength=4067 m envs=96")
        out += lines
    return "\n".join(out) + "\n"


def log_branch(tmp_path, before_decisions: int = 10_000_000):
    store, log, branch, runs = setup(tmp_path)
    branch.segments = [Segment("adopted", 0, 10000, decisions=before_decisions), Segment("seg-1", 10000, 10300, decisions=20_000_000), Segment("seg-2", 10300, 10500, decisions=50_000_000)]
    bdir = store.branch_dir(branch.track, branch.kart, branch.id)
    (bdir / "train.log").write_text(log_text([
        (10_024_576, ["RACE round=10 hours=0.02 finished 120.50 s (8134 m) a=1", "RACE round=20 hours=0.04 stuck 30.11 s (671 m) a=1", "RACE round=30 hours=0.06 finished 119.00 s (8134 m) a=1"]),
        (20_000_000, ["RACE round=10 hours=0.02 finished 118.00 s (8134 m) a=1"]),
    ]), encoding="utf-8")
    return store, log, branch, runs


def test_train_log_fills_the_segments_whose_folder_is_gone_once(tmp_path):
    store, log, branch, runs = log_branch(tmp_path)
    assert "3 finished races from 2 launches" in log.backfill(branch)
    data = saved(store, branch)
    assert data["pairs"] == [[10072, 120.5], [10216, 119.0], [10372, 118.0]]  # segment 1 starts at 10000 s of the axis, segment 2 at 10300 s
    assert data["logFilled"] and set(data["marks"]) == {"seg-1", "seg-2"}
    assert log.backfill(branch) == ""  # once
    assert log.collect(branch) == 0  # no folder: nothing to take, nothing twice


def test_train_log_that_does_not_fit_the_segments_fills_nothing(tmp_path):
    store, log, branch, runs = log_branch(tmp_path, before_decisions=17_000_000)  # the first launch did not start from the step count the segment before it ended with
    assert "nothing filled" in log.backfill(branch)
    assert saved(store, branch)["pairs"] == [] and saved(store, branch)["logFilled"]
    store2, log2, branch2, runs2 = log_branch(tmp_path / "again")
    branch2.segments[1].endedAt = 10000 + 20000  # the segment lived 5.5 hours but its launch in the log ends at 0.06 hours
    assert "nothing filled" in log2.backfill(branch2)


def test_a_segment_that_still_has_its_folder_is_left_to_collect(tmp_path):
    store, log, branch, runs = log_branch(tmp_path)
    write_progress(runs, "seg-2", [row(10, 0.02, "finished", "118")])
    log.backfill(branch)
    assert saved(store, branch)["pairs"] == [[10072, 120.5], [10216, 119.0]]
    assert log.collect(branch) == 1 and saved(store, branch)["pairs"][-1] == [10372, 118.0]
