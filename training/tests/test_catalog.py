import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kt_service.store import DEFAULT_REQUIRED, LiveCatalog, _status, load_catalog  # noqa: E402

HERE = Path(__file__).resolve().parent.parent


def good():
    return {name: {"pass": True} for name in ("load", "parity", "finish", "trainer")}


def table(tracks, karts):
    return {"format": 2, "required": {"tracks": ["load", "parity", "finish", "trainer"], "karts": ["data", "parity"]}, "tracks": tracks, "karts": karts}


def write(path, data):
    path.write_text(json.dumps(data), "utf-8")


def rows():
    return table(
        [{"id": "a_R01", "name": "甲", "theme": "a", "themeTitle": "A", "type": "speed", "laps": 2, "status": "ok", "checks": good()},
         {"id": "a_R02", "name": "乙", "theme": "a", "themeTitle": "A", "type": "speed", "laps": 2, "status": "unverified", "checks": {"load": {"pass": True}}},
         {"id": "b_I01", "name": "丙", "theme": "b", "themeTitle": "B", "type": "item", "laps": 2, "status": "excluded",
          "exclude": {"code": "no-finish", "reason": "沒有終點"}, "checks": {}}],
        [{"id": 1, "name": "車一", "status": "ok", "checks": {"data": {"pass": True}, "parity": {"pass": True}}},
         {"id": 2, "name": "車二", "status": "unverified", "checks": {}}])


def test_only_ok_rows_may_be_trained_and_the_refusal_is_one_plain_sentence(tmp_path):
    path = tmp_path / "catalog.json"
    write(path, rows())
    catalog = load_catalog(path)
    assert catalog.refusal("a_R01", 1) is None
    assert catalog.refusal("a_R02", 1) == "「乙」還沒有通過驗證，現在還不能練"
    assert catalog.refusal("a_R01", 2) == "「車二」還沒有通過驗證，現在還不能練"
    assert catalog.refusal("b_I01", 1) == "「丙」不能練：沒有終點"
    assert catalog.refusal("nope", 1) == "不認識這個賽道或車"
    assert catalog.refusal("a_R01", "1") == "不認識這個賽道或車"


def test_the_verifier_may_train_an_unverified_track_to_find_its_first_finish(tmp_path):
    path = tmp_path / "catalog.json"
    write(path, rows())
    finder = LiveCatalog(path, finder=True)
    assert finder.refusal("a_R02", 1) is None
    assert finder.refusal("a_R02", 2) == "「車二」還沒有通過驗證，現在還不能練"
    assert finder.refusal("b_I01", 1) == "「丙」不能練：沒有終點"


def test_a_row_that_claims_more_than_its_evidence_is_read_as_unverified(tmp_path):
    data = rows()
    del data["tracks"][0]["checks"]["finish"]
    data["tracks"][2]["exclude"] = None
    data["karts"][0]["checks"]["parity"]["pass"] = False
    path = tmp_path / "catalog.json"
    write(path, data)
    catalog = load_catalog(path)
    assert [t.status for t in catalog.tracks] == ["unverified", "unverified", "unverified"]
    assert catalog.karts[0].status == "unverified"
    data["tracks"][0]["checks"] = good()
    data["tracks"][0]["laps"] = 12
    write(path, data)
    assert load_catalog(path).tracks[0].status == "unverified"


def test_the_page_is_not_offered_excluded_rows(tmp_path):
    path = tmp_path / "catalog.json"
    write(path, rows())
    shown = load_catalog(path).to_json()
    assert [t["id"] for t in shown["tracks"]] == ["a_R01", "a_R02"]
    assert shown["themes"] == {"a": "A"}
    assert [k["status"] for k in shown["karts"]] == ["ok", "unverified"]


def test_the_live_catalog_follows_the_file_and_keeps_the_last_good_copy(tmp_path):
    path = tmp_path / "catalog.json"
    write(path, rows())
    live = LiveCatalog(path)
    assert live.refusal("a_R02", 1) is not None
    data = rows()
    data["tracks"][1].update(status="ok", checks=good())
    write(path, data)
    os.utime(path, (time.time() + 5, time.time() + 5))  # a coarse file clock may give the same time
    assert live.refusal("a_R02", 1) is None
    path.write_text("{ half a file", "utf-8")
    os.utime(path, (time.time() + 10, time.time() + 10))
    assert live.refusal("a_R02", 1) is None


def test_the_checked_in_table_loads_and_keeps_the_hand_verified_rows():
    catalog = load_catalog(HERE / "catalog.json")
    for track in ("village_R01", "desert_R01", "forest_R02"):
        assert catalog.refusal(track, 1587) is None
    assert catalog.refusal("village_R01", 1634)  # #31: the menu keeps ten karts; the others are refused with a reason


def test_the_status_rule_agrees_with_tools_tas_catalog_mjs():
    cases = json.loads((HERE / "tests" / "catalog-status-cases.json").read_text("utf-8"))
    assert DEFAULT_REQUIRED == cases["required"]
    for case in cases["cases"]:
        status, _excluded, _pending = _status(case["row"], DEFAULT_REQUIRED[case["kind"]], case["kind"] == "tracks")
        assert status == case["expect"], case["name"]


def test_the_page_menu_view_agrees_with_the_offline_answers_of_the_dev_server_and_the_exe(tmp_path):
    cases = json.loads((HERE / "tests" / "offline-catalog-cases.json").read_text("utf-8"))
    path = tmp_path / "catalog.json"
    write(path, cases["table"])
    assert load_catalog(path).to_json() == cases["view"]
