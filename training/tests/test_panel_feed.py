import json

from kart_rl.panel_feed import PanelFeed


def result(completed, time_s):
    return {"completed": completed, "timeMs": time_s * 1000, "progress": 1.0 if completed else 0.5, "reason": "x"}


def test_keeps_recent_episodes_bounded_and_the_best_forever(tmp_path):
    feed = PanelFeed(tmp_path / "panel.json", {"name": "t"}, route=[[0, 0], [1, 1]], keep=3)
    feed.add(result(True, 90.0), [[0, 0]], 10)       # best, will fall out of `recent`
    for i in range(5):
        feed.add(result(i % 2 == 0, 100.0 + i), [[i, i]], 20 + i)
    feed.maybe_write(99, force=True)
    data = json.loads((tmp_path / "panel.json").read_text(encoding="utf-8"))
    assert [e["seq"] for e in data["recent"]] == [4, 5, 6]  # oldest first, capped at keep
    assert data["best"]["time_s"] == 90.0 and data["best"]["seq"] == 1
    assert data["episodes"] == 6 and data["timesteps"] == 99 and data["name"] == "t"


def test_writes_at_most_once_per_interval(tmp_path):
    feed = PanelFeed(tmp_path / "panel.json", {}, route=[], interval=60)
    feed.maybe_write(1)
    feed.add(result(True, 95.0), [], 2)
    feed.maybe_write(2)  # within the interval: skipped
    assert json.loads((tmp_path / "panel.json").read_text(encoding="utf-8"))["episodes"] == 0


def test_history_keeps_every_episode_until_the_cap_then_thins_old_keeping_the_faster(tmp_path, monkeypatch):
    import kart_rl.panel_feed as pf
    monkeypatch.setattr(pf, "HISTORY_CAP", 8)
    feed = PanelFeed(tmp_path / "panel.json", {}, route=[])
    feed.add(result(False, 0), [], 1)
    feed.add(result(True, 120.0), [], 2)
    for i in range(7):
        feed.add(result(True, 110.0 - i), [], 3 + i)
    # 9 entries > cap 8: the older 4 became 2, each the faster of its pair
    assert [h[:2] for h in feed.history[:2]] == [[2, 120.0], [4, 109.0]]
    assert len(feed.history) == 7 and feed.history[-1][:2] == [9, 104.0]
    assert all(len(h) == 3 and h[2] > 0 for h in feed.history)


def test_continue_from_earlier_run(tmp_path):
    """A run started from another run's weights continues its curve, best and step count; the inherited best is marked."""
    header = {"track": "t", "vehicle": 1, "laps": 2}
    (tmp_path / "a").mkdir()
    first = PanelFeed(tmp_path / "a" / "panel.json", header, [])
    first.add({"completed": True, "timeMs": 190000, "progress": 1, "reason": "finished"}, [], 2000)
    first.maybe_write(2000, force=True)
    run = PanelFeed(tmp_path / "b.json", header, [], continue_from=tmp_path / "a" / "panel.json")
    assert (run.seq, run.steps_before, run.best["time_s"], run.best["inherited"]) == (1, 2000, 190.0, "a")
    assert not run.add({"completed": True, "timeMs": 195000, "progress": 1, "reason": "finished"}, [], 500)
    assert run.add({"completed": True, "timeMs": 185000, "progress": 1, "reason": "finished"}, [], 900)
    assert "inherited" not in run.best and run.history[-1][0] == 2900
    other = PanelFeed(tmp_path / "c.json", {**header, "track": "x"}, [], continue_from=tmp_path / "a" / "panel.json")
    assert other.best is None and other.seq == 0
