"""The practice-episode count of a branch (the training page's 「已練場數」): the trainer's `episodes` column summed across segments, inherited at a fork like
the trained seconds, and the one-time estimate for branches that trained before the column existed."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kt_service import core  # noqa: E402
from kt_service.model import Catalog, Segment, Selection  # noqa: E402
from kt_service.store import Store  # noqa: E402
from kt_service.trainer import TrainerSetup, read_progress  # noqa: E402

NEW_HEAD = "round,decisions,hours,fps,episode_m_per_s,episode_m,fell,stalled,entropy,kl,value_loss,race_outcome,race_s,race_m,best_s,episodes"
OLD_HEAD = NEW_HEAD.rsplit(",", 1)[0]


def write_progress(folder: Path, head: str, rows: list[str]) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "progress.csv").write_text("\n".join([head, *rows]) + "\n", encoding="utf-8")


def setup_of(tmp_path) -> TrainerSetup:
    return TrainerSetup(tmp_path / "trainer", "copy")


def make_core(tmp_path) -> core.Core:
    return core.Core(tmp_path / "root", setup_of(tmp_path), Catalog([], []), 0)


def test_the_episodes_column_is_summed_over_the_rounds(tmp_path):
    write_progress(tmp_path, NEW_HEAD, ["1,1000,0.1,6000,50.0,2000,0,0,2.7,0,0,,,,,12", "2,2000,0.2,6000,50.0,2000,0,0,2.7,0,0,,,,,0", "3,3000,0.3,6000,50.0,2000,0,0,2.7,0,0,,,,,31"])
    progress = read_progress(tmp_path)
    assert progress.episodes == 43 and progress.counted


def test_rows_without_the_column_are_estimated_from_the_rounds_game_time(tmp_path):
    # 100000 decisions x 2 ticks x 0.016 s = 3200 s at 50 m/s = 160000 m, an episode is 2000 m: 80 episodes a round
    write_progress(tmp_path, OLD_HEAD, ["1,100000,0.5,6000,50.0,2000,0,0,2.7,0,0,,,,", "2,200000,1.0,6000,50.0,2000,0,0,2.7,0,0,,,,"])
    progress = read_progress(tmp_path)
    assert progress.episodes == 160 and not progress.counted and progress.hours == 1.0
    assert read_progress(tmp_path, repeat=1).episodes == 80  # the branch's --repeat is part of the estimate


def test_the_count_adds_up_across_segments_and_a_fork_starts_from_its_parents(tmp_path):
    service = make_core(tmp_path)
    store = service.store
    parent = store.create_branch("desert_R01", 1587, "main", {}, "fixed")
    assert parent.lineage_episodes() == 0  # a new branch has run nothing
    parent.segments += [Segment("a", 0, 100, episodes=40), Segment("b", 100, 250, episodes=60)]
    store.save_branch(parent)
    assert store.load_branch("desert_R01", 1587, parent.id).lineage_episodes() == 100

    child = store.create_branch("desert_R01", 1587, "fork", {}, "fixed", parent.id, parent.lineage_seconds(), parent.lineage_episodes())
    assert child.lineage_episodes() == 100  # as the seconds: what the parent had at the fork
    (store.branch_dir("desert_R01", 1587, parent.id) / "last.pt").write_bytes(b"x")
    parent.segments.append(Segment("c", 250, 300, episodes=5))  # the parent ran on after the child was made, before the child first launched
    store.save_branch(parent)
    service._inherit_model(child, store.branch_dir("desert_R01", 1587, child.id))
    assert child.forkedAtSeconds == 300 and child.lineage_episodes() == 105  # settled at the launch, like forkedAtSeconds
    child.segments.append(Segment("d", 300, 360, episodes=7))
    assert child.lineage_episodes() == 112 and parent.lineage_episodes() == 105  # the parent is not changed by the child


def test_a_segment_of_an_old_trainer_adds_nothing_and_none_is_not_zero(tmp_path):
    service = make_core(tmp_path)
    branch = service.store.create_branch("desert_R01", 1587, "main", {}, "fixed", forked_episodes=None)
    assert branch.lineage_episodes() is None  # nothing says yet: the page shows 「—」
    branch.segments.append(Segment("old", 0, 100))
    assert branch.lineage_episodes() is None
    branch.segments.append(Segment("new", 100, 200, episodes=9))
    assert branch.lineage_episodes() == 9  # trained again: counted from the new segment


def test_the_state_carries_the_count(tmp_path):
    service = make_core(tmp_path)
    branch = service.store.create_branch("desert_R01", 1587, "main", {}, "fixed")
    branch.segments.append(Segment("a", 0, 100, episodes=1234))
    service.store.save_branch(branch)
    service.selection = Selection("desert_R01", 1587, branch.id)
    assert service.state()["active"]["episodes"] == 1234
    assert service.branches("desert_R01", 1587)[0]["episodes"] == 1234


def legacy_branch(tmp_path, segment_name: str, seconds: int) -> None:
    """A branch as the service stored it before the count existed: no episodesBefore, no episodes in its segment."""
    store = Store(tmp_path / "root")
    branch = store.create_branch("desert_R01", 1587, "main", {}, "fixed", forked_episodes=None)
    branch.segments.append(Segment(segment_name, 1000.0, 1000.0 + seconds))
    store.save_branch(branch)


def test_an_old_branch_gets_its_seconds_times_the_rate_of_its_newest_progress_csv_once(tmp_path):
    # the old csv: 160 estimated episodes in 0.5 h (rate 160 / 1800 s); the branch trained 7200 s in all
    write_progress(setup_of(tmp_path).runs / "seg-1", OLD_HEAD, ["1,100000,0.25,6000,50.0,2000,0,0,2.7,0,0,,,,", "2,200000,0.5,6000,50.0,2000,0,0,2.7,0,0,,,,"])
    legacy_branch(tmp_path, "seg-1", 7200)
    service = make_core(tmp_path)
    branch = service.store.load_branch("desert_R01", 1587, "b1")
    assert branch.episodesBefore == 640 and branch.lineage_episodes() == 640
    branch.episodesBefore = 5  # whatever is stored is kept: a second start does not estimate again
    service.store.save_branch(branch)
    assert make_core(tmp_path).store.load_branch("desert_R01", 1587, "b1").episodesBefore == 5


def test_an_old_branch_without_a_progress_csv_stays_unset(tmp_path):
    legacy_branch(tmp_path, "seg-gone", 7200)
    branch = make_core(tmp_path).store.load_branch("desert_R01", 1587, "b1")
    assert branch.episodesBefore is None and branch.lineage_episodes() is None
    assert json.loads((tmp_path / "root" / "desert_R01~1587" / "b1" / "branch.json").read_text("utf-8"))["episodesBefore"] is None


def test_the_steps_of_a_lineage_and_the_backfill_of_a_fork_stored_before_the_count(tmp_path):
    service = make_core(tmp_path)
    store = service.store
    parent = store.create_branch("desert_R01", 1587, "main", {}, "fixed")
    parent.segments += [Segment("a", 0, 100, decisions=1000), Segment("b", 100, 250, decisions=2000)]
    store.save_branch(parent)
    assert parent.lineage_steps() == 3000  # a root branch: its own segments

    child = store.create_branch("desert_R01", 1587, "fork", {}, "fixed", parent.id, 250, forked_steps=parent.lineage_steps())
    child.segments.append(Segment("c", 250, 300, decisions=500))
    assert child.lineage_steps() == 3500  # what the parent had at the fork plus its own

    old = store.create_branch("desert_R01", 1587, "old fork", {}, "fixed", parent.id, 100, forked_steps=None)
    old.createdAt = 100  # forked after the parent's first segment, stored before the count existed
    store.save_branch(old)
    grandchild = store.create_branch("desert_R01", 1587, "old fork 2", {}, "fixed", old.id, 160, forked_steps=None)
    old.segments.append(Segment("d", 100, 160, decisions=700))
    store.save_branch(old)
    grandchild.createdAt = 160
    store.save_branch(grandchild)
    assert store.load_branch("desert_R01", 1587, old.id).lineage_steps() is None  # nothing says yet
    service._backfill_steps()
    assert store.load_branch("desert_R01", 1587, old.id).lineage_steps() == 1700  # the parent's first segment only, plus its own
    assert store.load_branch("desert_R01", 1587, grandchild.id).lineage_steps() == 1700  # through the chain
    assert store.load_branch("desert_R01", 1587, child.id).stepsBefore == 3000  # a known count is left alone
