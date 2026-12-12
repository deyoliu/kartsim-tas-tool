"""Behavior of the KartSim gymnasium bridge, run against the real Node physics."""
import json
from pathlib import Path

import numpy as np
import pytest
from gymnasium.utils.env_checker import check_env

from kart_rl import KartEnv, KartVecEnv


@pytest.fixture
def make():
    envs = []

    def factory(**kw):
        env = KartEnv(**kw)
        envs.append(env)
        return env

    yield factory
    for env in envs:
        env.close()


def test_passes_gymnasium_checker(make):
    check_env(make(), skip_render_check=True)


def test_same_actions_give_identical_trajectories(make):
    a, b = make(), make()
    actions = np.random.default_rng(0).integers(0, 12, 300)
    oa, _ = a.reset(options={"offset": 0.2})
    ob, _ = b.reset(options={"offset": 0.2})
    assert np.array_equal(oa, ob)
    for act in actions:
        ra, rb = a.step(act), b.step(act)
        assert np.array_equal(ra[0], rb[0]) and ra[1:4] == rb[1:4]
        if ra[2] or ra[3]:
            break


def test_episode_ends_with_race_result(make):
    env = make(maxEpisodeSeconds=10)
    env.reset(seed=1)
    for _ in range(1000):
        _, _, terminated, truncated, info = env.step(0)  # throttle only
        if terminated or truncated:
            break
    assert terminated != truncated
    assert info["result"]["reason"] in {"finished", "off-track", "stuck", "timeout", "invalid-state"}
    assert truncated == (info["result"]["reason"] == "timeout")


def test_invalid_config_raises_node_error():
    with pytest.raises(RuntimeError, match="KartSim"):
        KartEnv(track="no_such_track")
    with pytest.raises(RuntimeError, match="KartSim"):
        KartVecEnv(track="no_such_track", processes=2, envs_per_process=2)


KB = 28  # keyboard extras: [charger gauge, charger active, boost time, drift-exit window, keys...]


def drive_keyboard(make, policy, steps):
    env = make(controls="keyboard", frames=2, start_offset=0.0)
    obs, _ = env.reset()
    seen = []
    for t in range(steps):
        obs, _, term, trunc, _ = env.step(policy(t, obs))
        seen.append(obs)
        if term or trunc:
            break
    return np.array(seen)


def test_keyboard_env_passes_gymnasium_checker(make):
    check_env(make(controls="keyboard"), skip_render_check=True)


def test_keyboard_start_booster_only_when_up_pressed_at_go(make):
    at_go = drive_keyboard(make, lambda t, o: [0, 1, 0, 0, 0], 3)
    late = drive_keyboard(make, lambda t, o: [0, 1 if t >= 10 else 0, 0, 0, 0], 12)
    assert at_go[0, KB + 2] > 0          # start booster running after the first 32 ms
    assert (late[:, KB + 2] == 0).all()  # pressed 320 ms after GO: outside the ±100 ms window


def test_keyboard_drift_opens_exit_boost_window_and_charger_fires(make):
    def drift_cycles(t, o):
        c = t % 60
        if c < 30:
            return [0, 1, 0, 0, 0]                    # accelerate
        if c < 45:
            return [1, 1, 1, 0, 0]                    # left + shift: drift
        if c < 46:
            return [0, 0, 0, 0, 0]                    # release everything
        return [0, 1, 0, 0, 1 if o[KB] > 0.3 else 0]  # re-press up; charger once gauge is up
    seen = drive_keyboard(make, drift_cycles, 600)
    assert seen[:, KB + 3].max() > 0  # drift-exit boost window opened
    assert seen[:, KB].max() > 0.3    # 迅 charger gauge filled
    assert seen[:, KB + 1].max() == 1  # and the charger key activated it


def test_vec_env_matches_single_env_and_auto_resets():
    single = KartEnv(start_offset=0.0, maxEpisodeSeconds=10)
    venv = KartVecEnv(processes=2, envs_per_process=2, start_offset=0.0, maxEpisodeSeconds=10)
    try:
        obs_single, _ = single.reset()
        obs_vec = venv.reset()
        assert all(np.array_equal(obs_single, o) for o in obs_vec)
        actions = np.random.default_rng(1).integers(0, 12, 400)
        ended = False
        for act in actions:
            o1, r1, term, trunc, info1 = single.step(act)
            ov, rv, dones, infos = venv.step(np.full(4, act))
            if term or trunc:
                # Same physics in every env: all end together with the same result.
                assert dones.all()
                assert all(i["result"] == {**info1["result"], "startOffset": 0.0} for i in infos)
                assert all(i["TimeLimit.truncated"] == trunc for i in infos)
                assert all(np.array_equal(i["terminal_observation"], o1) for i in infos)
                # Auto-reset: the returned obs is the next episode's first one.
                assert all(np.array_equal(o, single.reset()[0]) for o in ov)
                ended = True
                break
            assert not dones.any()
            assert all(np.array_equal(o1, o) for o in ov) and np.allclose(rv, r1)
        assert ended
    finally:
        single.close()
        venv.close()




def test_keyboard_counter_steer_keeps_the_drift(make):
    # Drift right at speed, then counter-steer left. Holding both steer keys (3) keeps the drift,
    # whose full steer angle stops the slide; switching keys (1) releases right, which ends the
    # drift and leaves the kart sliding sideways.
    def run(counter):
        def keys(t, o):
            if t < 110: return [0, 1, 0, 1 if t > 20 else 0, 0]
            if t < 120: return [2, 1, 1, 0, 0]
            return [counter, 1, 1, 0, 0]
        return drive_keyboard(make, keys, 137)
    steer, both, slip = 32, 47, 43
    held, switched = run(3), run(1)
    assert held[-1, both] == 1 and switched[-1, both] == 0
    assert held[-1, steer] == switched[-1, steer] == 1  # left, the key pressed last
    assert held[-1, slip] < 0.3 < 0.5 < switched[-1, slip]


def test_keyboard_kart_transforms_above_auto_charge_speed(make):
    # 迅 karts transform above autoChargeLowSpeed (120 km/h) and then boost with transAccelFactor.
    seen = drive_keyboard(make, lambda t, o: [0, 1, 0, 0, 0], 200)
    transformed = 46  # keyboard-v5: index of the "transformed" observation
    assert seen[0, transformed] == 0
    assert seen[:, transformed].max() == 1  # transformed once past 120 km/h (the kart later hits a wall)


REFERENCE_KEYS = Path(__file__).resolve().parents[2] / "参考资料" / "城镇高速-疾影迅-双圈-1分32秒320-按键.json"


@pytest.mark.skipif(not REFERENCE_KEYS.exists(), reason="reference keys are not distributed (参考资料/ is gitignored)")
def test_keyboard_replays_the_reference_keys_to_their_time(make):
    # The shared 1:32.320 keys finish in the game in 92.320 s with no wall hit; replayed frame by
    # frame they must do the same here (start pose, re-pressed up and charger taps included).
    from tools.ref_keys import convert
    actions, issues, _ = convert(json.loads(REFERENCE_KEYS.read_text(encoding="utf-8"))["edges"])
    assert not issues
    env = make(controls="keyboard", frames=1, track="village_R01", vehicle=1587, laps=2, start_offset=0.0,
               maxEpisodeSeconds=120)
    env.reset(options={"offset": 0.0})
    for action in actions:
        _, _, term, trunc, info = env.step(np.array(action))
        if term or trunc:
            break
    result = info["result"]
    assert (result["reason"], result["timeMs"], result["collisions"]) == ("finished", 92320, 0)


def test_segment_practice_starts_on_the_keys_state_and_ends_where_they_were(make, tmp_path):
    # TAS repo #12: every episode starts where the key file has driven the kart at segmentFrom, and ends (reason
    # 'segment') where those keys are at segmentTo. Driving the file's own keys from there reaches the end on time.
    keys = [[0, 1, 0, 0, 0, 0]] * 400  # full throttle, straight on
    path = tmp_path / "keys.frames.json"
    path.write_text(json.dumps(keys), encoding="utf-8")
    env = make(controls="keyboard", frames=1, track="village_R01", vehicle=1587, laps=2, start_offset=0.0,
               segmentFile=str(path), segmentFrom=100, segmentTo=200)
    first, _ = env.reset(options={"offset": 0.0})
    for _ in range(30):
        env.step(np.array([1, 1, 0, 0, 0]))  # leave the keys' path
    again, _ = env.reset(options={"offset": 0.0})
    np.testing.assert_array_equal(first, again)
    for frame in range(100, 400):
        _, _, term, trunc, info = env.step(np.array(keys[frame][:5]))
        if term or trunc:
            break
    assert info["result"]["reason"] == "segment" and info["result"]["completed"]
    assert info["result"]["timeMs"] == 200 * 16
