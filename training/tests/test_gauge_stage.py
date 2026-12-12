"""What the service does with a branch's gauge reward once the branch has trained its first hour and has a legal finish (Core._end_gauge_stage)."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kt_service import core  # noqa: E402
from kt_service.model import Catalog  # noqa: E402
from kt_service.trainer import TrainerSetup  # noqa: E402


def make_core(tmp_path) -> core.Core:
    return core.Core(tmp_path / "root", TrainerSetup(tmp_path / "no-trainer", "copy"), Catalog([], []), 0)


def branch_with_finish(service: core.Core, recipe: str, rewards: dict, trained: int = core.GAUGE_STAGE_SECONDS + 10):
    branch = service.store.create_branch("desert_R01", 1587, "main", rewards, recipe, None, trained)
    folder = service.store.branch_dir(branch.track, branch.kart, branch.id)
    (folder / "best.json").write_text(json.dumps({"timeMs": 120000, "collisions": 0}), "utf-8")
    return branch


def stored(service: core.Core, branch) -> object:
    return service.store.load_branch(branch.track, branch.kart, branch.id)


def test_after_the_first_hour_and_a_finish_the_gauge_reward_continues_at_the_set_value(tmp_path):
    service = make_core(tmp_path)
    branch = branch_with_finish(service, "start", dict(core.START_RECIPE))
    service._end_gauge_stage(branch)
    after = stored(service, branch)
    assert after.rewards["--gauge-reward"] == core.GAUGE_REWARD_AFTER_STAGE == 50 and after.recipe == "next"
    assert after.rewards["--wall-penalty"] == core.START_RECIPE["--wall-penalty"]  # nothing else is touched


def test_a_branch_whose_gauge_reward_a_person_set_is_never_touched(tmp_path):
    service = make_core(tmp_path)
    branch = branch_with_finish(service, "fixed", {"--gauge-reward": 100})
    service._end_gauge_stage(branch)
    assert stored(service, branch).rewards == {"--gauge-reward": 100} and stored(service, branch).recipe == "fixed"


def test_before_the_first_hour_or_without_a_finish_it_stays(tmp_path):
    service = make_core(tmp_path)
    young = branch_with_finish(service, "start", {"--gauge-reward": 100}, trained=60)
    service._end_gauge_stage(young)
    assert stored(service, young).rewards["--gauge-reward"] == 100
    unfinished = service.store.create_branch("desert_R01", 1587, "second", {"--gauge-reward": 100}, "start", None, core.GAUGE_STAGE_SECONDS + 10)
    service._end_gauge_stage(unfinished)
    assert stored(service, unfinished).rewards["--gauge-reward"] == 100


def test_the_gauge_numbers_of_a_best_race_reach_best_json_and_the_state(tmp_path):
    from kt_service.model import Stats
    service = make_core(tmp_path)
    branch = service.store.create_branch("desert_R01", 1587, "main", {}, "fixed", None, 0)
    frames = tmp_path / "race.frames.json"
    frames.write_text("[[0,1,0,0,0,0]]", "utf-8")
    stats = Stats(True, 100, 1600, 0, 0.5, 1, 2, boostShare=0.9, firstNitroS=3.008, gaugePerS=0.3236, leftAtFinish=0.102)
    service.exporter.publish(branch, frames, stats, "test", 10, first=False)
    best = service._best(branch)
    assert (best["firstNitroS"], best["gaugePerS"], best["leftAtFinish"]) == (3.008, 0.3236, 0.102)


def test_a_best_race_from_before_the_gauge_numbers_has_none_of_them(tmp_path):
    service = make_core(tmp_path)
    branch = service.store.create_branch("desert_R01", 1587, "main", {}, "fixed", None, 0)
    (service.store.branch_dir(branch.track, branch.kart, branch.id) / "best.json").write_text(json.dumps({"timeMs": 1600, "collisions": 0, "nitroShare": 0.5}), "utf-8")
    best = service._best(branch)
    assert best["timeMs"] == 1600 and best["firstNitroS"] is None and best["gaugePerS"] is None and best["leftAtFinish"] is None
