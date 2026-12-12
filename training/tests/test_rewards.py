"""The reward table's rules: what a person may apply, and the flags and environment a branch's settings make. Pure functions, no trainer needed."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kt_service import rewards  # noqa: E402
from kt_service.exporter import replaces  # noqa: E402
from kt_service.model import Stats  # noqa: E402


def test_apply_stores_only_what_differs_from_the_default():
    parent = {"--repeat": 1, "--wall-penalty": 2.0}
    out = rewards.merge(parent, {"--wall-penalty": 0.4, "--mini-boost-reward": 5}, "desert_R01")
    assert out == {"--repeat": 1, "--mini-boost-reward": 5}  # back at the default is dropped, a flag the table does not know is kept


@pytest.mark.parametrize("changes, sentence", [
    ({"--wall-penalty": 51}, "「撞牆扣分」要在 0 到 50 之間"),
    ({"--wall-penalty": -1}, "「撞牆扣分」要在 0 到 50 之間"),
    ({"--seed": 1.5}, "「隨機種子」要填整數"),
    ({"--explore": 1}, "「探索模式」只能是開或關"),
    ({"--wall-penalty": "3"}, "「撞牆扣分」要填一個數字"),
    ({"--ksv-time-reward": 1}, "「追上參考紀錄加分」現在不能改：" + rewards.TXT_NEEDS_REFERENCE),
    ({"--wall-penalty": 0.4}, "還沒有改任何一項"),
    ({}, "還沒有改任何一項"),
    ({"--nope": 1}, "有一個不認識的項目"),
])
def test_a_refused_change_says_why_in_one_sentence(changes, sentence):
    with pytest.raises(ValueError) as error:
        rewards.merge({}, changes, "desert_R01")
    assert str(error.value) == sentence


STRETCHES = rewards.ENV_WALL_STRETCHES


def _stretch(start, end, cost):
    return {"from": start, "to": end, "cost": cost}


def test_stretches_are_stored_in_order_and_an_empty_list_is_the_default():
    parent = {"--repeat": 1}
    out = rewards.merge(parent, {STRETCHES: [_stretch(88, 125, 5), _stretch(10, 20, 2.5)]}, "desert_R01")
    assert out[STRETCHES] == [_stretch(10, 20, 2.5), _stretch(88, 125, 5)] and out["--repeat"] == 1
    assert rewards.merge(out, {STRETCHES: []}, "desert_R01") == parent  # none left: the default again, nothing stored


def test_a_stretch_may_run_across_the_start_line_and_a_single_section_is_one():
    out = rewards.merge({}, {STRETCHES: [_stretch(140, 6, 4), _stretch(60, 60, 1)]}, "desert_R01")
    assert [s["from"] for s in out[STRETCHES]] == [60, 140]


@pytest.mark.parametrize("stretches, sentence", [
    ("a", "「圈選路段撞牆加扣」要是一份路段清單"),
    ([_stretch(1, 2, 3)] * 13, "「圈選路段撞牆加扣」最多 12 段"),
    ([{"from": 1, "to": 2}], "「圈選路段撞牆加扣」有一段不完整"),
    ([_stretch(1, "2", 3)], "「圈選路段撞牆加扣」有一段不是數字"),
    ([_stretch(1.5, 2, 3)], "「圈選路段撞牆加扣」有一段的位置不對"),
    ([_stretch(-1, 2, 3)], "「圈選路段撞牆加扣」有一段的位置不對"),
    ([_stretch(1, 2, 0)], "「圈選路段撞牆加扣」每段要大於 0、最多 50"),
    ([_stretch(1, 2, 51)], "「圈選路段撞牆加扣」每段要大於 0、最多 50"),
    ([_stretch(10, 20, 3), _stretch(20, 30, 3)], "「圈選路段撞牆加扣」的路段不能重疊"),
    ([_stretch(10, 20, 3), _stretch(140, 12, 3)], "「圈選路段撞牆加扣」的路段不能重疊"),  # the second runs across the start line into the first
    ([_stretch(10, 20, 3), _stretch(10, 20, 4)], "「圈選路段撞牆加扣」的路段不能重疊"),
])
def test_a_bad_stretch_list_is_refused_in_one_sentence(stretches, sentence):
    with pytest.raises(ValueError) as error:
        rewards.merge({}, {STRETCHES: stretches}, "desert_R01")
    assert str(error.value) == sentence


def test_changing_nothing_in_the_stretches_is_not_a_change():
    parent = {STRETCHES: [_stretch(10, 20, 3)]}
    with pytest.raises(ValueError, match="還沒有改任何一項"):
        rewards.merge(parent, {STRETCHES: [_stretch(10, 20, 3)]}, "desert_R01")
    assert rewards.merge(parent, {STRETCHES: [_stretch(10, 20, 3), _stretch(30, 40, 1)]}, "desert_R01")[STRETCHES][1] == _stretch(30, 40, 1)


def test_the_stretches_reach_the_workers_as_one_json_list_and_never_as_flags():
    stretches = [_stretch(10, 20, 3), _stretch(140, 6, 7.5)]
    assert rewards.trainer_env({}) == {} and rewards.trainer_args({STRETCHES: stretches}) == []
    env = rewards.trainer_env({STRETCHES: stretches, rewards.ENV_LIFT_PENALTY: 1})
    assert json.loads(env["KT_WALL_STRETCHES"]) == stretches and env["KT_LIFT_PENALTY"] == "1"


def test_the_service_hands_a_branch_environment_to_the_trainer_unchanged():
    from kt_service import trainer
    from kt_service.model import Branch
    branch = Branch(id="b2", name="x", track="forest_I04", kart=1587, parent=None, forkedAtSeconds=0, createdAt=0.0, rewards={STRETCHES: [_stretch(4, 9, 6)]})
    setup = trainer.TrainerSetup(Path("nowhere"), "webclone-repress")
    env = trainer.segment_env(setup, Path("segdir"), branch)
    assert json.loads(env["KT_WALL_STRETCHES"]) == [_stretch(4, 9, 6)]


@pytest.mark.parametrize("stored, stretches", [
    ({"--local-wall-penalty": 5.0, "--local-section-start": 88.0, "--local-section-end": 125.0}, [_stretch(88, 125, 5.0)]),
    ({"--local-wall-penalty": 3, "--local-section-start": 140, "--local-section-end": 140, "--seed": 2}, [_stretch(140, 140, 3)]),
    ({"--local-wall-penalty": 0.0, "--local-section-start": 88, "--local-section-end": 125}, []),   # no cost: it never charged anything
    ({"--local-wall-penalty": 5, "--local-section-start": 125, "--local-section-end": 88}, []),     # upstream ignored a range that ends before it starts
    ({"--local-wall-penalty": 5}, []),                                                               # and one that was never given
])
def test_a_branch_that_stored_the_three_old_flags_trains_with_the_same_cost_as_one_stretch(stored, stretches):
    from kt_service.model import Branch
    branch = Branch.from_dict({"id": "b1", "name": "old", "track": "desert_R01", "kart": 1587, "parent": None, "forkedAtSeconds": 0, "createdAt": 0.0, "rewards": stored})
    assert not any(key in branch.rewards for key in rewards.LEGACY_LOCAL)
    assert rewards.value_of(branch.rewards, rewards.BY_KEY[STRETCHES]) == stretches
    assert not any(arg.startswith("--local") for arg in rewards.trainer_args(branch.rewards))
    assert (json.loads(rewards.trainer_env(branch.rewards).get(STRETCHES, "[]"))) == stretches
    assert branch.rewards.get("--seed") == stored.get("--seed")  # the rest is untouched


def test_flags_made_from_a_branch():
    args = rewards.trainer_args({"--repeat": 1, "--wall-speed-penalty": 1.0, "--seed": 3, "--explore": True, "--flying-start": False, "--lr": 0.0001})
    assert args == ["--repeat", "1", "--wall-speed-penalty", "1", "--seed", "3", "--explore", "--lr", "0.0001"]


def test_noise_hold_is_a_trainer_flag_in_the_training_group_and_off_by_default():
    item = rewards.BY_KEY["--noise-hold"]
    assert (item.group, item.default, item.low, item.high, item.label) == ("練法", 0, 0, 1, "連續嘗試")
    assert rewards.trainer_args({}) == [] and rewards.trainer_args(rewards.merge({}, {"--noise-hold": 0.3}, "forest_I04")) == ["--noise-hold", "0.3"]
    with pytest.raises(ValueError):
        rewards.merge({}, {"--noise-hold": 1.5}, "forest_I04")


def test_start_shape_environment_only_when_a_bonus_is_on():
    assert rewards.trainer_env({}) == {}
    env = rewards.trainer_env({"KT_START_SHAPE.gaugeM": 100.0})
    assert json.loads(env["KT_START_SHAPE"]) == {"gaugeM": 100.0, "nitroM": 0.0}  # no endSection: the worker takes the end of the track's first corner


def test_a_start_end_section_the_person_sets_is_passed_on():
    env = rewards.trainer_env({"KT_START_SHAPE.nitroM": 20.0, "KT_START_SHAPE.endSection": 12})
    assert json.loads(env["KT_START_SHAPE"]) == {"endSection": 12, "gaugeM": 0.0, "nitroM": 20.0}
    item = rewards.BY_KEY["KT_START_SHAPE.endSection"]
    assert item.default == 0 and "自動" in item.text   # 0 is the automatic first corner, so a value the person sets is a change from the default
    assert rewards.merge({}, {item.key: 12}, "desert_R01") == {item.key: 12}


def test_the_first_nitro_wait_cost_is_checked_and_opens_the_start_window_alone():
    item = rewards.BY_KEY["KT_START_SHAPE.waitM"]
    assert item.default == 0 and item.group == "起跑" and (item.low, item.high) == (0, 200) and "(" not in item.text and "（" not in item.text
    assert rewards.trainer_env({}) == {}
    env = rewards.trainer_env({item.key: 30.0})  # only the wait cost: the window still opens
    assert json.loads(env["KT_START_SHAPE"]) == {"gaugeM": 0.0, "nitroM": 0.0, "waitM": 30.0}
    both = rewards.trainer_env({item.key: 30.0, "KT_START_SHAPE.gaugeM": 100.0, "KT_START_SHAPE.endSection": 6})
    assert json.loads(both["KT_START_SHAPE"]) == {"endSection": 6, "gaugeM": 100.0, "nitroM": 0.0, "waitM": 30.0}
    assert rewards.merge({}, {item.key: 30.0}, "forest_I04") == {item.key: 30.0}
    for bad in (-1.0, 201.0):
        with pytest.raises(ValueError, match="「首顆氮氣等待扣分」要在 0 到 200 之間"):
            rewards.merge({}, {item.key: bad}, "forest_I04")
    from kt_service import trainer
    from kt_service.model import Branch
    branch = Branch(id="b3", name="x", track="forest_I04", kart=1587, parent=None, forkedAtSeconds=0, createdAt=0.0, rewards={item.key: 30.0})
    setup = trainer.TrainerSetup(Path("nowhere"), "webclone-repress")
    assert json.loads(trainer.segment_env(setup, Path("segdir"), branch)["KT_START_SHAPE"])["waitM"] == 30.0


def test_the_start_wall_scale_is_checked_and_opens_the_start_window_alone():
    item = rewards.BY_KEY["KT_START_SHAPE.wallScale"]
    assert item.default == 1 and item.group == "起跑" and (item.low, item.high) == (0, 1) and "(" not in item.text and "（" not in item.text and "(" not in item.label
    assert rewards.trainer_env({}) == {}
    assert rewards.trainer_env({item.key: 1.0}) == {}  # a value equal to its default is neither stored nor sent
    with pytest.raises(ValueError, match="還沒有改任何一項"):  # 1 is the default: nothing is stored, so nothing changed
        rewards.merge({}, {item.key: 1.0}, "forest_I04")
    env = rewards.trainer_env({item.key: 0.25})  # only the scale: the window still opens, and the field is in the JSON
    assert json.loads(env["KT_START_SHAPE"]) == {"gaugeM": 0.0, "nitroM": 0.0, "wallScale": 0.25}
    zero = rewards.trainer_env({item.key: 0.0, "KT_START_SHAPE.waitM": 30.0})
    assert json.loads(zero["KT_START_SHAPE"]) == {"gaugeM": 0.0, "nitroM": 0.0, "waitM": 30.0, "wallScale": 0.0}
    assert "wallScale" not in json.loads(rewards.trainer_env({"KT_START_SHAPE.gaugeM": 100.0})["KT_START_SHAPE"])  # 1 stays out of the JSON
    assert rewards.merge({}, {item.key: 0.25}, "forest_I04") == {item.key: 0.25}
    for bad in (-0.1, 1.1):
        with pytest.raises(ValueError, match="「起跑段撞牆扣分比例」要在 0 到 1 之間"):
            rewards.merge({}, {item.key: bad}, "forest_I04")


def test_the_start_slide_pay_is_checked_and_opens_the_start_window_alone():
    item = rewards.BY_KEY["KT_START_SHAPE.slide"]
    assert item.default == 0 and item.group == "起跑" and (item.low, item.high) == (0, 30) and "(" not in item.text and "（" not in item.text and "(" not in item.label
    assert rewards.trainer_env({}) == {} and rewards.trainer_env({item.key: 0.0}) == {}  # 0 is neither stored nor sent
    with pytest.raises(ValueError, match="還沒有改任何一項"):  # 0 is the default: nothing is stored, so nothing changed
        rewards.merge({}, {item.key: 0.0}, "forest_I04")
    env = rewards.trainer_env({item.key: 10.0})  # only the slide pay: the window still opens
    assert json.loads(env["KT_START_SHAPE"]) == {"gaugeM": 0.0, "nitroM": 0.0, "slide": 10.0}
    assert "slide" not in json.loads(rewards.trainer_env({"KT_START_SHAPE.gaugeM": 100.0})["KT_START_SHAPE"])
    both = rewards.trainer_env({item.key: 10.0, "KT_START_SHAPE.wallScale": 0.25})
    assert json.loads(both["KT_START_SHAPE"]) == {"gaugeM": 0.0, "nitroM": 0.0, "wallScale": 0.25, "slide": 10.0}
    assert rewards.merge({}, {item.key: 10.0}, "forest_I04") == {item.key: 10.0}
    for bad in (-1.0, 30.5):
        with pytest.raises(ValueError, match="「起跑段側滑加分」要在 0 到 30 之間"):
            rewards.merge({}, {item.key: bad}, "forest_I04")


def test_the_leftover_cost_reaches_the_workers_only_when_on_and_is_checked_by_the_service():
    item = rewards.BY_KEY[rewards.ENV_FINISH_LEFTOVER]
    assert item.default == 0 and item.group == "扣分" and rewards.trainer_env({}) == {}
    assert rewards.trainer_env({rewards.ENV_FINISH_LEFTOVER: 60}) == {"KT_FINISH_LEFTOVER": "60"}
    assert rewards.trainer_args({rewards.ENV_FINISH_LEFTOVER: 60}) == []
    both = rewards.trainer_env({rewards.ENV_FINISH_LEFTOVER: 60, rewards.ENV_LIFT_PENALTY: 1})
    assert both == {"KT_LIFT_PENALTY": "1", "KT_FINISH_LEFTOVER": "60"}
    with pytest.raises(ValueError, match="「過線剩氣扣分」要在 0 到 300 之間"):
        rewards.merge({}, {rewards.ENV_FINISH_LEFTOVER: 301}, "desert_R01")


def test_the_slide_pay_reaches_the_workers_only_when_on_and_is_checked_by_the_service():
    item = rewards.BY_KEY[rewards.ENV_SLIP_REWARD]
    assert item.key == "KT_SLIP_REWARD" and item.default == 0 and item.group == "加分" and item.kind == rewards.NUMBER
    assert len(item.label) <= 7 and "(" not in item.text and "（" not in item.text  # a short plain label, no parenthesis
    assert rewards.trainer_env({}) == {} and rewards.trainer_args({rewards.ENV_SLIP_REWARD: 0.3}) == []
    assert rewards.trainer_env({rewards.ENV_SLIP_REWARD: 0.3}) == {"KT_SLIP_REWARD": "0.3"}
    both = rewards.trainer_env({rewards.ENV_SLIP_REWARD: 0.5, rewards.ENV_FINISH_LEFTOVER: 60})
    assert both == {"KT_FINISH_LEFTOVER": "60", "KT_SLIP_REWARD": "0.5"}
    assert rewards.merge({}, {rewards.ENV_SLIP_REWARD: 0.3}, "desert_R01") == {rewards.ENV_SLIP_REWARD: 0.3}
    assert rewards.merge({rewards.ENV_SLIP_REWARD: 0.3}, {rewards.ENV_SLIP_REWARD: 0}, "desert_R01") == {}  # back at 0 is not stored
    with pytest.raises(ValueError, match="「側滑加分」要在 0 到 1 之間"):
        rewards.merge({}, {rewards.ENV_SLIP_REWARD: 1.5}, "desert_R01")
    shown = {row["key"]: row for row in rewards.describe({rewards.ENV_SLIP_REWARD: 0.3}, "desert_R01")}[rewards.ENV_SLIP_REWARD]
    assert shown["default"] == 0 and shown["value"] == 0.3 and shown["group"] == "加分"


def test_the_gauge_only_when_empty_switch_reaches_the_workers_only_when_on():
    item = rewards.BY_KEY[rewards.ENV_GAUGE_WHEN_EMPTY]
    assert item.key == "KT_GAUGE_WHEN_EMPTY" and item.default is False and item.group == "加分" and item.kind == rewards.SWITCH and item.is_env
    assert "(" not in item.text and "（" not in item.text and "(" not in item.label
    assert rewards.trainer_env({}) == {} and rewards.trainer_env({item.key: False}) == {} and rewards.trainer_args({item.key: True}) == []
    assert rewards.trainer_env({item.key: True}) == {"KT_GAUGE_WHEN_EMPTY": "1"}
    both = rewards.trainer_env({item.key: True, rewards.ENV_NITRO_BREAK: 100, "KT_START_SHAPE.gaugeM": 300.0})
    assert both["KT_GAUGE_WHEN_EMPTY"] == "1" and both["KT_NITRO_BREAK"] == "100" and json.loads(both["KT_START_SHAPE"]) == {"gaugeM": 300.0, "nitroM": 0.0}  # the start window's own gauge pay is its own
    assert rewards.merge({}, {item.key: True}, "forest_I04") == {item.key: True}
    assert rewards.merge({item.key: True}, {item.key: False}, "forest_I04") == {}  # back at off is not stored
    with pytest.raises(ValueError, match="「有氣時集氣不加分」只能是開或關"):
        rewards.merge({}, {item.key: 1}, "forest_I04")
    shown = {row["key"]: row for row in rewards.describe({item.key: True}, "forest_I04")}[item.key]
    assert shown["default"] is False and shown["value"] is True and shown["group"] == "加分" and shown["kind"] == "switch"


def test_the_nitro_break_cost_reaches_the_workers_only_when_on_and_is_checked_by_the_service():
    item = rewards.BY_KEY[rewards.ENV_NITRO_BREAK]
    assert item.key == "KT_NITRO_BREAK" and item.default == 0 and item.group == "扣分" and item.kind == rewards.NUMBER and (item.low, item.high) == (0, 300)
    assert "(" not in item.text and "（" not in item.text and "(" not in item.label
    assert rewards.trainer_env({}) == {} and rewards.trainer_env({item.key: 0}) == {} and rewards.trainer_args({item.key: 100}) == []
    assert rewards.trainer_env({item.key: 100}) == {"KT_NITRO_BREAK": "100"}
    assert rewards.trainer_env({item.key: 0.5, rewards.ENV_FINISH_LEFTOVER: 60}) == {"KT_FINISH_LEFTOVER": "60", "KT_NITRO_BREAK": "0.5"}
    assert rewards.merge({}, {item.key: 100}, "forest_I04") == {item.key: 100}
    assert rewards.merge({item.key: 100}, {item.key: 0}, "forest_I04") == {}
    for bad in (-1, 301):
        with pytest.raises(ValueError, match="「弄斷氮氣扣分」要在 0 到 300 之間"):
            rewards.merge({}, {item.key: bad}, "forest_I04")
    shown = {row["key"]: row for row in rewards.describe({item.key: 100}, "forest_I04")}[item.key]
    assert shown["default"] == 0 and shown["value"] == 100 and shown["group"] == "扣分"


def test_the_gauge_reward_a_branch_continues_with_after_its_first_hour_is_in_the_table_text():
    from kt_service import core
    assert core.GAUGE_REWARD_AFTER_STAGE == 50
    assert f"改成 {core.GAUGE_REWARD_AFTER_STAGE}" in rewards.BY_KEY["--gauge-reward"].text


def test_described_values_are_what_the_branch_trains_with():
    items = {i["key"]: i for i in rewards.describe({"--gauge-reward": 0.0, "--wall-speed-penalty": 1.0}, "desert_R01")}
    assert items["--wall-speed-penalty"]["value"] == 1.0 and items["--wall-speed-penalty"]["default"] == 0  # the default shown: the trainer's own
    assert items["--wall-penalty"]["value"] == 0.4  # not stored: the trainer's default
    assert items["--ksv-time-reward"]["locked"] and not items["--wall-penalty"]["locked"]


def test_the_table_matches_the_trainer_on_this_computer():
    """The same comparison as tools/rewards_check.py, run where a trainer is installed (skipped elsewhere)."""
    from kt_service.trainer import load_setup
    if not (load_setup().rl / "train.py").is_file():
        pytest.skip("no trainer on this computer")
    import subprocess
    done = subprocess.run([sys.executable, str(Path(__file__).resolve().parent.parent / "tools" / "rewards_check.py")], capture_output=True, text=True, encoding="utf-8")
    assert done.returncode == 0, done.stdout


def test_every_label_is_plain_words():
    banned = ("評分點", "路段門", "快照", "outro", "frames.json", "KSV", "checkpoint")
    for item in rewards.ITEMS:
        assert not any(word in item.label + item.text for word in banned), item.key
        assert item.kind in (rewards.SWITCH, rewards.STRETCHES) or item.low <= item.default <= item.high, item.key


def test_the_best_race_rule_is_stored_but_never_reaches_the_trainer():
    out = rewards.merge({}, {rewards.WALL_HITS_ALLOWED: 2}, "desert_R01")
    assert out == {rewards.WALL_HITS_ALLOWED: 2}
    assert rewards.trainer_args(out) == [] and rewards.trainer_env(out) == {}


def _race(ms: int, wall_hits: int) -> Stats:
    return Stats(True, ms // 16, ms, wall_hits, 0.0, 0, 0)


@pytest.mark.parametrize("new, best, allowed, expected", [
    (_race(80000, 0), {"timeMs": 74544, "collisions": 3}, 0, True),    # within the allowed wall hits beats a faster race over them
    (_race(70000, 1), {"timeMs": 80000, "collisions": 0}, 0, False),   # and is never replaced by one over them
    (_race(79984, 0), {"timeMs": 80000, "collisions": 0}, 0, True),    # both within: the faster one
    (_race(80000, 0), {"timeMs": 80000, "collisions": 0}, 0, False),
    (_race(74000, 5), {"timeMs": 74544, "collisions": 3}, 0, True),    # both over (no race within yet): the faster one is shown meanwhile
    (_race(75000, 1), {"timeMs": 74544, "collisions": 3}, 0, False),
    (_race(74000, 3), {"timeMs": 74544, "collisions": 0}, 3, True),    # three allowed: three hits are within
    (_race(74000, 0), {"timeMs": 74544}, 0, True),                     # a best written before wall hits were recorded counts as within
])
def test_which_race_takes_the_place_of_the_best(new, best, allowed, expected):
    assert replaces(new, best, allowed) is expected


def test_the_lift_penalty_reaches_the_workers_only_when_on():
    assert rewards.trainer_env({}) == {}
    assert rewards.trainer_env({rewards.ENV_LIFT_PENALTY: 2}) == {"KT_LIFT_PENALTY": "2"}
    both = rewards.trainer_env({rewards.ENV_LIFT_PENALTY: 0.5, "KT_START_SHAPE.gaugeM": 100.0})
    assert both["KT_LIFT_PENALTY"] == "0.5" and "KT_START_SHAPE" in both
    assert rewards.trainer_args({rewards.ENV_LIFT_PENALTY: 2}) == []


def test_the_page_default_is_the_trainers_own_and_a_new_track_starts_from_the_recipe():
    shown = {i["key"]: i for i in rewards.describe({}, "desert_R01")}
    assert (shown["--wall-penalty"]["default"], shown["--wall-penalty"]["value"]) == (0.4, 0.4)   # a branch from before: the trainer's own
    assert shown[rewards.ENV_LIFT_PENALTY]["default"] == 0 and shown["--mini-boost-reward"]["default"] == 0.0
    fresh = {i["key"]: i for i in rewards.describe(dict(rewards.START), "desert_R01")}  # a new track's branch: the start values differ from 預設
    assert [(fresh[k]["value"], fresh[k]["default"]) for k in rewards.START] == [(10, 0.4), (2, 0), (1, 0)]
    start = rewards.merge({}, dict(rewards.START), "desert_R01")
    assert start == rewards.START                                   # every start value differs from the trainer's, so all are stored
    assert rewards.trainer_args(start) == ["--wall-penalty", "10", "--wall-speed-penalty", "2"]
    assert rewards.trainer_env(start) == {"KT_LIFT_PENALTY": "1"}
