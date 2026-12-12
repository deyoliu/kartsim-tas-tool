"""read_progress: what the training page's tiles show about the last rounds of the trainer's progress.csv."""
from kt_service.trainer import read_progress

HEAD = "round,decisions,hours,fps,episode_m_per_s,episode_m,fell,stalled,entropy,kl,value_loss,race_outcome,race_s,race_m,best_s"


def write(tmp_path, rows):
    (tmp_path / "progress.csv").write_text("\n".join([HEAD, *rows]) + "\n", encoding="utf-8")
    return read_progress(tmp_path)


def test_recent_is_the_mean_of_the_last_rounds(tmp_path):
    progress = write(tmp_path, [
        "1,1000,0.1,6000,50.0,2000,0.00,0.10,2.7,0,0,,,,",
        "2,2000,0.2,6000,40.0,2000,0.10,0.00,2.7,0,0,finished,92.0,4885,92.0",
        "3,3000,0.3,6000,60.0,2000,0.00,0.10,2.7,0,0,stuck,30.0,900,92.0",
        "4,4000,0.4,6000,50.0,2000,0.00,0.00,2.7,0,0,finished,90.0,4885,90.0",
    ])
    assert progress.recent == {"finishMs": 91000, "speedKmh": 180.0, "lostShare": 0.075}
    assert progress.bestSeconds == 90.0 and progress.decisions == 4000


def test_recent_says_nothing_it_does_not_know(tmp_path):
    progress = write(tmp_path, ["1,1000,0.1,6000,50.0,2000,0.00,0.00,2.7,0,0,,,,"])
    assert progress.recent == {"finishMs": None, "speedKmh": 180.0, "lostShare": 0.0}
    assert read_progress(tmp_path / "missing").recent is None
