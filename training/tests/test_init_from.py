import gymnasium as gym
import numpy as np
from stable_baselines3 import PPO

from train import init_from


def model_for(obs_size):
    env = gym.make("CartPole-v1")
    env.observation_space = gym.spaces.Box(-1, 1, (obs_size,), np.float32)
    env.action_space = gym.spaces.MultiDiscrete([3, 2, 2, 2, 2])
    return PPO("MlpPolicy", env, device="cpu", policy_kwargs=dict(net_arch=[32, 32]), seed=0)


def test_grown_observation_keeps_the_old_policy(tmp_path):
    old = model_for(37)
    old.save(tmp_path / "old.zip")
    new = model_for(40)
    init_from(new, tmp_path / "old.zip")
    obs = np.random.default_rng(0).uniform(-1, 1, (64, 37)).astype(np.float32)
    grown = np.concatenate([obs, np.random.default_rng(1).uniform(-1, 1, (64, 3)).astype(np.float32)], axis=1)
    a_old, _ = old.predict(obs, deterministic=True)
    a_new, _ = new.predict(grown, deterministic=True)
    assert (a_old == a_new).all()  # the new inputs start with zero weight, whatever their values
