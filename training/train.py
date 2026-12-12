"""Train a PPO driver on KartSim with N parallel Node simulators.

Usage:
  .venv/Scripts/python train.py --track village_R01 --procs 8 --envs-per-proc 8 --steps 2000000
  .venv/Scripts/python train.py --resume runs/<name>/latest.zip --steps 1000000

Outputs go to runs/<name>/: latest.zip (overwritten), best_model.zip (best eval),
episodes.csv (every finished training episode), panel.json (top-down panel feed),
tb/ (TensorBoard).
"""
from __future__ import annotations

import argparse
import csv
import json
import time
from pathlib import Path

from stable_baselines3 import PPO
from stable_baselines3.common.callbacks import BaseCallback, CallbackList, EvalCallback
from stable_baselines3.common.vec_env import VecMonitor

from kart_rl import DEFAULT_VEHICLE, TRACKS, KartVecEnv
from kart_rl.best_record import write_best
from kart_rl.names import TRACK_NAMES, kart_names
from kart_rl.panel_feed import PanelFeed

ROOT = Path(__file__).resolve().parent


TECHNIQUES = ("nitros", "smallBoosts", "instants", "boostShare", "slideShare", "gaugeBars")


def init_from(model: PPO, path: Path) -> None:
    """Copy another model's policy weights. When the new observation appends inputs, the
    first layers keep the old columns and the new columns start at zero, so the new model
    begins by driving exactly like the old one."""
    import torch
    loaded = PPO.load(path, device="cpu")
    old = loaded.policy.state_dict()
    new = model.policy.state_dict()
    old_nvec = getattr(loaded.action_space, "nvec", None)
    new_nvec = getattr(model.action_space, "nvec", None)
    for name, w in new.items():
        src = old.get(name)
        if src is None:
            continue
        if name.startswith("action_net.") and old_nvec is not None and new_nvec is not None                 and len(old_nvec) == len(new_nvec) and src.shape[0] < w.shape[0]:
            # A key head gained values (steer: +"both keys"). Old values keep their logits; a new
            # value starts with zero weights and a bias 3 below the head's lowest, so the model
            # still drives as before and finds the new value by exploration.
            rows, at = [], 0
            for n_old, n_new in zip(old_nvec, new_nvec):
                head = src[at:at + n_old]
                rows.append(head)
                if n_new > n_old:
                    extra = torch.zeros((n_new - n_old,) + tuple(src.shape[1:]))
                    if src.dim() == 1:
                        extra += head.min() - 3
                    rows.append(extra)
                at += n_old
            new[name] = torch.cat(rows)
        elif src.shape == w.shape:
            new[name] = src.clone()
        elif w.dim() == 2 and src.shape[0] == w.shape[0] and src.shape[1] < w.shape[1]:
            grown = torch.zeros_like(w)
            grown[:, :src.shape[1]] = src
            new[name] = grown
        else:
            raise ValueError(f"{path}: {name} {tuple(src.shape)} does not fit {tuple(w.shape)}")
    model.policy.load_state_dict(new)
    print(f"initialised from {path}")

class EpisodeLog(BaseCallback):
    """Write each finished episode's race result to CSV, TensorBoard and the panel feed;
    save latest.zip."""

    def __init__(self, run_dir: Path, save_every: int, panel: PanelFeed, race_config: dict | None):
        super().__init__()
        self.run_dir, self.save_every, self.next_save = run_dir, save_every, save_every
        self.panel = panel
        self.race_config = race_config  # None: episodes are not full races from GO (segment practice), nothing to replay
        self.file = open(run_dir / "episodes.csv", "a", newline="", encoding="utf-8")
        self.csv = csv.writer(self.file)
        if self.file.tell() == 0:
            self.csv.writerow(["timesteps", "completed", "reason", "time_s", "progress", "collisions", "reward",
                               "nitros", "small_boosts", "instants", "boost_share", "slide_share", "gauge_bars"])

    # Where the wall-clock goes: collecting a rollout (simulation) vs the PPO update in between.
    def _on_rollout_start(self) -> None:
        now = time.perf_counter()
        if getattr(self, "_rollout_end", None) is not None:
            self.logger.record("time/update_s", round(now - self._rollout_end, 1))
        self._rollout_start = now

    def _on_rollout_end(self) -> None:
        self._rollout_end = time.perf_counter()
        self.logger.record("time/rollout_s", round(self._rollout_end - self._rollout_start, 1))

    def _on_step(self) -> bool:
        for info in self.locals["infos"]:
            r = info.get("result")
            if not r:
                continue
            if r.get("midStart"):  # practice run from mid-course: not a race
                self.logger.record_mean("practice/metres", r["practiceMetres"])  # covered in its 30 s
                continue
            self.csv.writerow([self.num_timesteps, int(r["completed"]), r["reason"], r["timeMs"] / 1000,
                               round(r["progress"], 4), r["collisions"], round(r["reward"], 3),
                               *(r.get(k, "") for k in TECHNIQUES)])
            for k in TECHNIQUES:  # keyboard controls only: technique use per episode
                if k in r:
                    self.logger.record_mean(f"technique/{k}", r[k])
            self.logger.record_mean("race/completed", float(r["completed"]))
            self.logger.record_mean("race/progress", r["progress"])
            self.logger.record_mean("race/collisions", r["collisions"])
            if r["completed"]:
                self.logger.record_mean("race/finish_time_s", r["timeMs"] / 1000)
            if "trace" in info:
                if self.panel.add(r, info["trace"], self.num_timesteps) and self.race_config and "keys" in r and "startOffset" in r:
                    # the panel's new best is this race: its exact keys and start slot go to the game view
                    frames = write_best(self.run_dir, r, self.num_timesteps + self.panel.steps_before, self.race_config)
                    print(f"new best race: {r['timeMs'] / 1000:.3f} s, offset {r['startOffset']:+.4f}, {frames} frames", flush=True)
        self.panel.maybe_write(self.num_timesteps)
        if self.num_timesteps >= self.next_save:
            self.model.save(self.run_dir / "latest.zip")
            self.file.flush()
            self.next_save += self.save_every
        return True

    def _on_training_end(self) -> None:
        self.panel.maybe_write(self.num_timesteps, force=True)
        self.model.save(self.run_dir / "latest.zip")
        self.file.close()


class CriticWarmup(BaseCallback):
    """Hold the policy fixed while the value network learns. A policy cloned from a demonstration
    comes with an untrained value head; PPO's advantages from it would rewrite the cloned driving
    at random before the critic can judge it."""

    def __init__(self, until_steps: int):
        super().__init__()
        self.until = until_steps

    def _actor(self):
        p = self.model.policy
        return [*p.mlp_extractor.policy_net.parameters(), *p.action_net.parameters()]

    def _on_training_start(self) -> None:
        self.until += self.num_timesteps
        for w in self._actor():
            w.requires_grad_(False)
        print(f"critic warm-up: policy held until step {self.until:,}")

    def _on_rollout_end(self) -> None:
        if self.until and self.num_timesteps >= self.until:
            for w in self._actor():
                w.requires_grad_(True)
            self.until = 0
            print(f"critic warm-up done at step {self.num_timesteps:,}: policy trains")

    def _on_step(self) -> bool:
        return True


class WallClock(BaseCallback):
    """Stop training after `minutes` of wall clock (from the first step)."""

    def __init__(self, minutes: float):
        super().__init__()
        self.seconds, self.start = minutes * 60, None

    def _on_step(self) -> bool:
        self.start = self.start or time.monotonic()
        return time.monotonic() - self.start < self.seconds


class RaceEval(EvalCallback):
    """EvalCallback that also keeps fastest_model.zip, the model whose deterministic race finished in
    the least time. best_model.zip is picked by reward, which also counts wall hits."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.record = Path(self.best_model_save_path) / "fastest.json"
        self.fastest = json.loads(self.record.read_text())["timeMs"] if self.record.exists() else float("inf")

    def _log_success_callback(self, locals_, globals_) -> None:
        super()._log_success_callback(locals_, globals_)
        r = locals_["info"].get("result") if locals_["done"] else None
        if r and r["completed"] and r["timeMs"] < self.fastest:
            self.fastest = r["timeMs"]
            self.model.save(Path(self.best_model_save_path) / "fastest_model.zip")
            self.record.write_text(json.dumps({"timeMs": r["timeMs"], "timesteps": self.num_timesteps}))
            print(f"new fastest race: {r['timeMs'] / 1000:.3f} s at {self.num_timesteps:,} steps")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--track", default="village_R01", choices=TRACKS)
    p.add_argument("--vehicle", type=int, default=DEFAULT_VEHICLE, help="kart item id, see docs/kart-ranking-*.csv")
    p.add_argument("--laps", type=int, default=1)
    p.add_argument("--procs", type=int, default=8, help="Node processes (each ~0.9 GB RAM)")
    p.add_argument("--envs-per-proc", type=int, default=8)
    p.add_argument("--steps", type=int, default=2_000_000)
    p.add_argument("--name", default=None)
    p.add_argument("--resume", type=Path, default=None)
    p.add_argument("--eval-every", type=int, default=100_000, help="timesteps between evaluations")
    p.add_argument("--controls", default="legacy", choices=["legacy", "keyboard"])
    p.add_argument("--sim", default="node", choices=["node", "rust"],
                   help="physics server: node (the reference) or the TAS repo's Rust core (keyboard controls, full races from GO only)")
    p.add_argument("--frames", type=int, default=2, help="keyboard controls: 16 ms frames per decision")
    p.add_argument("--gamma", type=float, default=0.995)
    p.add_argument("--epochs", type=int, default=10, help="PPO passes over each rollout")
    p.add_argument("--lr", type=float, default=3e-4, help="learning rate (also applied on --resume)")
    p.add_argument("--critic-warmup", type=int, default=0,
                   help="steps that train only the value network first (use with a cloned --init-from)")
    p.add_argument("--ent", type=float, default=0.01, help="entropy coefficient (also applied on --resume)")
    p.add_argument("--batch", type=int, default=1024, help="PPO minibatch size")
    p.add_argument("--n-steps", type=int, default=1024, help="steps per env per rollout")
    p.add_argument("--collision-penalty", type=float, default=None, help="reward per wall hit (kart-ai-lab default 2)")
    p.add_argument("--gauge-bonus", type=float, default=None,
                   help="keyboard controls: reward per drift-gauge bar earned (progress pays 0.05 per metre)")
    p.add_argument("--time-cost", type=float, default=None,
                   help="keyboard controls: reward per second of race clock (default 0.09375); a failed run pays it up to the clock limit")
    p.add_argument("--hold-throttle", action="store_true",
                   help="keyboard controls: keep forward held while a nitro runs (releasing it ends the nitro)")
    p.add_argument("--guard-repress", action="store_true",
                   help="keyboard controls: during a boost, a re-press outside the drift-exit window (no small boost) is held instead")
    p.add_argument("--demo", help="keyboard controls: JSON list of action vectors, one per 16 ms frame from GO")
    p.add_argument("--demo-start", type=float, default=0.5,
                   help="share of training episodes that follow --demo to a random point, then practise 30 s")
    p.add_argument("--mid-start", type=float, default=None,
                   help="keyboard controls: share of training episodes started mid-course (30 s practice runs)")
    p.add_argument("--max-seconds", type=float, default=None,
                   help="end each episode after this many race seconds (10-600, default 240)")
    p.add_argument("--segment-keys", type=Path, default=None,
                   help="segment practice (TAS repo #12): every episode starts where this TAS .frames.json is at --segment-from")
    p.add_argument("--segment-from", type=int, default=None, help="segment start frame (from GO)")
    p.add_argument("--segment-to", type=int, default=None,
                   help="the episode ends where --segment-keys are at this frame; evaluation races the segment too")
    p.add_argument("--segment-seconds", type=float, default=30, help="segment practice: episode clock limit after the start")
    p.add_argument("--segment-starts", type=Path, default=None,
                   help="segment practice from many starts: JSON [[from, to], ...] frames of --segment-keys, one picked per episode; "
                        "evaluation races the whole race from the official start")
    p.add_argument("--segment-perturb", type=int, default=0,
                   help="segment practice: 3 episodes in 4 flip one steer or drift frame among the last N frames before the start")
    p.add_argument("--minutes", type=float, default=None, help="stop training after this many minutes of wall clock")
    p.add_argument("--init-from", type=Path, default=None,
                   help="start a new run from another model's weights; observation inputs it lacks start at zero")
    a = p.parse_args()

    name = a.name or f"{a.track}-{a.vehicle}-{a.laps}lap-{time.strftime('%Y%m%d-%H%M%S')}"
    run_dir = ROOT / "runs" / name
    run_dir.mkdir(parents=True, exist_ok=True)
    env_kwargs = dict(track=a.track, vehicle=a.vehicle, laps=a.laps, controls=a.controls, frames=a.frames)
    if a.collision_penalty is not None:
        env_kwargs["collisionPenalty"] = a.collision_penalty
    if a.max_seconds is not None:
        env_kwargs["maxEpisodeSeconds"] = a.max_seconds
    if a.gauge_bonus is not None:
        env_kwargs["gaugeBonus"] = a.gauge_bonus
    if a.time_cost is not None:
        env_kwargs["timeCost"] = a.time_cost
    if a.hold_throttle:
        env_kwargs["holdThrottle"] = True
    if a.guard_repress:
        env_kwargs["guardRepress"] = True
    if a.sim != "node":
        env_kwargs["sim"] = a.sim
    eval_kwargs = dict(env_kwargs)  # evaluation races from the official start, or the one segment start
    if a.segment_keys is not None:  # one segment: evaluation races it as well, fastest_model.zip is the fastest segment
        env_kwargs.update(segmentFile=str(a.segment_keys.resolve()), segmentFrom=a.segment_from, segmentTo=a.segment_to,
                          segmentSeconds=a.segment_seconds, segmentPerturb=a.segment_perturb)
        if a.segment_starts is not None:
            env_kwargs["segmentStarts"] = json.loads(a.segment_starts.read_text(encoding="utf-8"))
        else:
            eval_kwargs = dict(env_kwargs, segmentPerturb=0)
    if a.mid_start is not None:
        env_kwargs["midStart"] = a.mid_start
    if a.demo is not None:
        env_kwargs["demoFile"] = str(Path(a.demo).resolve())
        env_kwargs["demoStart"] = a.demo_start
    (run_dir / "config.json").write_text(json.dumps(env_kwargs), encoding="utf-8")

    raw_venv = KartVecEnv(**env_kwargs, processes=a.procs, envs_per_process=a.envs_per_proc, seed=0, trace=True)
    venv = VecMonitor(raw_venv)
    panel = PanelFeed(run_dir / "panel.json", {
        "name": name, "track": a.track, "track_name": TRACK_NAMES.get(a.track, a.track),
        "vehicle": a.vehicle, "vehicle_name": kart_names().get(a.vehicle, str(a.vehicle)),
        "laps": a.laps, "controls": a.controls}, raw_venv.route,
        continue_from=Path(a.init_from).parent / "panel.json" if a.init_from else None)
    eval_env = VecMonitor(KartVecEnv(**eval_kwargs, processes=1, envs_per_process=1, start_offset=0.0))

    if a.resume:
        model = PPO.load(a.resume, env=venv, device="cpu", tensorboard_log=str(run_dir / "tb"))
        model.n_epochs, model.batch_size = a.epochs, a.batch  # update settings may change between sessions
        model.learning_rate, model.ent_coef = a.lr, a.ent
        model._setup_lr_schedule()
        if model.n_steps != a.n_steps or model.rollout_buffer.n_envs != model.n_envs:
            model.n_steps = a.n_steps  # a new layout or rollout length needs a matching rollout buffer
            model.rollout_buffer = model.rollout_buffer_class(
                a.n_steps, model.observation_space, model.action_space, device=model.device, gamma=model.gamma,
                gae_lambda=model.gae_lambda, n_envs=model.n_envs, **model.rollout_buffer_kwargs)
    else:
        model = PPO("MlpPolicy", venv, device="cpu", n_steps=a.n_steps, batch_size=a.batch, n_epochs=a.epochs,
                    gamma=a.gamma, gae_lambda=0.95, learning_rate=a.lr, ent_coef=a.ent, clip_range=0.2,
                    policy_kwargs=dict(net_arch=[256, 256]), tensorboard_log=str(run_dir / "tb"), verbose=1)
        if a.init_from:
            init_from(model, a.init_from)

    callbacks = CallbackList([
        *([CriticWarmup(a.critic_warmup)] if a.critic_warmup else []),
        *([WallClock(a.minutes)] if a.minutes else []),
        EpisodeLog(run_dir, save_every=50_000, panel=panel, race_config=None if a.segment_keys is not None else env_kwargs),
        RaceEval(eval_env, n_eval_episodes=1, eval_freq=max(a.eval_every // venv.num_envs, 1),
                     best_model_save_path=str(run_dir), log_path=str(run_dir), deterministic=True, verbose=1),
    ])
    print(f"run dir: {run_dir}")
    try:
        model.learn(total_timesteps=a.steps, callback=callbacks, reset_num_timesteps=a.resume is None, tb_log_name="ppo")
    finally:
        venv.close()
        eval_env.close()


if __name__ == "__main__":
    main()
