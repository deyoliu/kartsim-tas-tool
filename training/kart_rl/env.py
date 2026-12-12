"""Python side of the KartSim bridge (tools/kart_env_server.mjs, or the Rust twin kart-core/src/bin/env-server.rs
in the TAS repo with sim="rust": keyboard controls only, same protocol).

KartEnv     - a single gymnasium.Env (evaluation, env checking).
KartVecEnv  - an SB3 VecEnv over P Node processes x K envs each, stepped in
              parallel across processes; used for training.
"""
from __future__ import annotations

import json
import os
import sys
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import gymnasium as gym
import numpy as np
from stable_baselines3.common.vec_env.base_vec_env import VecEnv

ROOT = Path(__file__).resolve().parent.parent
LAB = ROOT.parent / "external" / "KartSim" / "kart-ai-lab"
SERVER = ROOT / "tools" / "kart_env_server.mjs"
# Machines without a Node install use a copied bin/node.exe (see docs/secondary-machine.md).
NODE = str(ROOT.parent / "bin" / "node.exe") if (ROOT.parent / "bin" / "node.exe").exists() else "node"
CREATE_NO_WINDOW = 0x08000000
# The Rust env server lives in the TAS repo (kart-core); KART_CORE_DIR overrides where.
KART_CORE = Path(os.environ.get("KART_CORE_DIR") or ROOT.parent / "kart-core")
SIMS = ("node", "rust")


def _rust_server() -> str:
    """The newest env-server.exe: next to the data folder (copied builds) or in target/release (built here)."""
    found = [p for p in (KART_CORE / "env-server.exe", KART_CORE / "target" / "release" / "env-server.exe") if p.exists()]
    if not found:
        raise FileNotFoundError(f"env-server.exe not found under {KART_CORE} (cargo build --release --bin env-server there)")
    return str(max(found, key=lambda p: p.stat().st_mtime))

TRACKS = ("village_R01", "desert_R01", "ice_R01", "forest_R02")
# Any kart id from the game works (tools/kart-vehicles.mjs); 1634 黑狐 迅 tops the 迅 ranking
# in docs/kart-ranking-grade9-speed.csv.
DEFAULT_VEHICLE = 1634


class NodeSim:
    """One server process hosting `count` KartSim envs: Node (sim="node") or the Rust core
    (sim="rust", keyboard controls only). send() and recv() are split so callers can drive
    several processes in parallel."""

    def __init__(self, track: str, vehicle: int, laps: int, count: int = 1,
                 controls: str = "legacy", frames: int = 2, trace: bool = False,
                 sim: str = "node", **config: Any):
        if sim not in SIMS:
            raise ValueError(f"sim must be one of {SIMS}, not {sim!r}")
        if sim == "rust":
            command = [_rust_server(), str(ROOT.parent / "external" / "KartSim"), str(KART_CORE / "data" / "vehicles.json")]
            cwd = KART_CORE
        else:
            command = [NODE, "--import", (LAB / "src" / "bootstrap.mjs").as_uri(), str(SERVER)]
            cwd = LAB
        self._stderr = tempfile.TemporaryFile()
        self._proc = subprocess.Popen(
            command,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._stderr,
            cwd=cwd, text=True, encoding="utf-8", bufsize=1,
            creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0)
        self.count = count
        self.send({"cmd": "make", "count": count, "controls": controls, "frames": frames, "trace": trace,
                   "config": {"trackId": track, "vehicleId": vehicle, "laps": laps, **config}})

    def send(self, request: dict) -> None:
        try:
            self._proc.stdin.write(json.dumps(request) + "\n")
        except OSError:
            pass  # recv() reports the dead process with its log

    def recv(self) -> dict:
        line = self._proc.stdout.readline()
        if not line:
            self._stderr.seek(0)
            log = self._stderr.read().decode("utf-8", "replace")[-4000:]
            raise RuntimeError(f"KartSim server process exited (code {self._proc.poll()}):\n{log}")
        reply = json.loads(line)
        if "error" in reply:
            raise RuntimeError(f"KartSim: {reply['error']}")
        return reply

    def call(self, request: dict) -> dict:
        self.send(request)
        return self.recv()

    def close(self) -> None:
        if self._proc.poll() is None:
            try:
                self._proc.stdin.write('{"cmd":"close"}\n')
                self._proc.stdin.flush()
                self._proc.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                self._proc.kill()
        self._stderr.close()


def _spaces(info: dict) -> tuple[gym.spaces.Box, gym.spaces.Space]:
    spec = info["action_space"]
    action = (gym.spaces.MultiDiscrete(spec["nvec"]) if spec["type"] == "multidiscrete"
              else gym.spaces.Discrete(spec["n"]))
    return gym.spaces.Box(-1.0, 1.0, (info["obs_size"],), np.float32), action


def _to_wire(action) -> int | list[int]:
    a = np.asarray(action)
    return int(a) if a.ndim == 0 else a.astype(int).tolist()


OBS_LIMIT = 50.0  # observations are scaled to about [-2, 2]; rewards stay within about [-30, 30]


def _sane(x: np.ndarray, what: str) -> np.ndarray:
    """Values from Node are float64 and checked finite there, but a physics glitch can still give a
    value that is inf in float32 or huge; one such sample in a PPO minibatch turns the weights to NaN
    (2026-12-03, both v4 split runs). Report it and clip it instead of poisoning training."""
    bad = ~np.isfinite(x) | (np.abs(x) > OBS_LIMIT)
    if bad.any():
        where = np.argwhere(bad)[:5].tolist()
        print(f"[kart_rl] {what}: {int(bad.sum())} bad values at {where}: {x[bad][:5].tolist()}", file=sys.stderr, flush=True)
        x = np.clip(np.nan_to_num(x, nan=0.0, posinf=OBS_LIMIT, neginf=-OBS_LIMIT), -OBS_LIMIT, OBS_LIMIT)
    return x


class KartEnv(gym.Env):
    """controls="legacy": kart-ai-lab's 12 key combos held 64 ms, 28 observations.
    controls="keyboard": held keys [steer, up, shift, ctrl, charger] for `frames` x 16 ms,
    routed through the game's own input accumulator (tools/keyboard-env.mjs).

    Extra keyword arguments go to kart-ai-lab's validateConfig
    (e.g. collisionPenalty, progressReward, maxEpisodeSeconds).
    """

    metadata = {"render_modes": []}

    def __init__(self, track: str = "village_R01", vehicle: int = DEFAULT_VEHICLE, laps: int = 1,
                 start_offset: float = 0.4, **config: Any):
        super().__init__()
        self.start_offset = start_offset
        self._sim = NodeSim(track, vehicle, laps, **config)
        try:
            info = self._sim.recv()
        except Exception:
            self._sim.close()
            raise
        self.action_names: list[str] = info["actions"]
        self.signature: dict = info["signature"]
        self.track_length: float = info["track_length"]
        self.observation_space, self.action_space = _spaces(info)

    def reset(self, *, seed: int | None = None, options: dict | None = None):
        super().reset(seed=seed)
        offset = (options or {}).get("offset")
        if offset is None:
            offset = float(self.np_random.uniform(-self.start_offset, self.start_offset))
        return np.asarray(self._sim.call({"cmd": "reset", "offsets": [offset]})["obs"][0], np.float32), {}

    def step(self, action):
        r = self._sim.call({"cmd": "step", "actions": [_to_wire(action)]})
        info = {"result": r["result"][0]} if r["result"][0] else {}
        if "reached" in r:  # segment practice with segmentTail: the kart has passed the segment's end
            info["reached"] = r["reached"][0]
        truncated = bool(r["truncated"][0])
        return (np.asarray(r["obs"][0], np.float32), float(r["reward"][0]),
                r["done"][0] and not truncated, truncated, info)

    def poses(self) -> list[list[float]]:
        """Pose of every 16 ms frame since reset: [elapsed_ms, x, z, y, qw, qx, qy, qz, status]."""
        return self._sim.call({"cmd": "poses"})["poses"]

    def close(self):
        self._sim.close()


class KartVecEnv(VecEnv):
    """`processes` Node processes x `envs_per_process` envs, auto-reset on episode end.

    infos carry SB3's terminal_observation / TimeLimit.truncated, plus "result"
    (kart-ai-lab's race result) on the step an episode ends. With trace=True they also
    carry "trace" (the episode's [[x, z], ...] path) and self.route holds the track
    centre line.
    """

    def __init__(self, track: str = "village_R01", vehicle: int = DEFAULT_VEHICLE, laps: int = 1,
                 processes: int = 4, envs_per_process: int = 4, start_offset: float = 0.4,
                 seed: int | None = None, **config: Any):
        self.start_offset = start_offset
        self.track_length = 0.0
        self.render_mode = None
        self._rng = np.random.default_rng(seed)
        self._sims: list[NodeSim] = []
        try:
            # Spawn every process before reading any reply so start-up runs in parallel.
            self._sims = [NodeSim(track, vehicle, laps, envs_per_process, **config) for _ in range(processes)]
            info = [s.recv() for s in self._sims][0]
        except Exception:
            self.close()
            raise
        self.track_length = info["track_length"]
        self.action_names: list[str] = info["actions"]
        self.route: list[list[float]] | None = info.get("route")
        super().__init__(processes * envs_per_process, *_spaces(info))
        self._k = envs_per_process
        self._start = [0.0] * self.num_envs     # the start slot offset of each env's running episode
        self._next = list(self._start)          # and of the one that follows when it ends

    def _offsets(self) -> list[list[float]]:
        o = self._rng.uniform(-self.start_offset, self.start_offset, self.num_envs).tolist()
        return [o[i:i + self._k] for i in range(0, self.num_envs, self._k)]

    def reset(self):
        if self._seeds[0] is not None:
            self._rng = np.random.default_rng(self._seeds[0])
        self._reset_seeds()
        offsets = self._offsets()
        self._start = [o for sim_offsets in offsets for o in sim_offsets]
        for sim, sim_offsets in zip(self._sims, offsets):
            sim.send({"cmd": "reset", "offsets": sim_offsets})
        obs = [o for sim in self._sims for o in sim.recv()["obs"]]
        self.reset_infos = [{} for _ in range(self.num_envs)]
        return np.asarray(obs, np.float32)

    def step_async(self, actions: np.ndarray) -> None:
        acts = [_to_wire(a) for a in np.asarray(actions)]
        offsets = self._offsets()
        self._next = [o for sim_offsets in offsets for o in sim_offsets]
        for i, (sim, sim_offsets) in enumerate(zip(self._sims, offsets)):
            sim.send({"cmd": "step", "actions": acts[i * self._k:(i + 1) * self._k], "reset_offsets": sim_offsets})

    def step_wait(self):
        obs, rewards, dones, infos = [], [], [], []
        env = 0
        for sim in self._sims:
            r = sim.recv()
            obs += r["obs"]
            rewards += r["reward"]
            dones += r["done"]
            traces = r.get("trace") or [None] * len(r["done"])
            for done, trunc, result, terminal, path in zip(r["done"], r["truncated"], r["result"], r["terminal_obs"], traces):
                info: dict[str, Any] = {}
                if done:
                    result["startOffset"] = self._start[env]  # the slot this episode started in: its keys replay from there
                    self._start[env] = self._next[env]
                    info = {"result": result, "TimeLimit.truncated": bool(trunc),
                            "terminal_observation": _sane(np.asarray(terminal, np.float32), "terminal obs")}
                    if path is not None:
                        info["trace"] = path
                infos.append(info)
                env += 1
        return (_sane(np.asarray(obs, np.float32), "obs"), _sane(np.asarray(rewards, np.float32), "reward"),
                np.asarray(dones, bool), infos)

    def close(self) -> None:
        for sim in self._sims:
            sim.close()

    def get_attr(self, attr_name: str, indices=None) -> list[Any]:
        return [getattr(self, attr_name)] * len(list(self._get_indices(indices)))

    def set_attr(self, attr_name: str, value: Any, indices=None) -> None:
        raise NotImplementedError("KartVecEnv envs live in Node; attributes are shared")

    def env_method(self, method_name: str, *args, indices=None, **kwargs) -> list[Any]:
        raise NotImplementedError("KartVecEnv envs live in Node")

    def env_is_wrapped(self, wrapper_class, indices=None) -> list[bool]:
        return [False] * len(list(self._get_indices(indices)))
