"""--noise-hold of the patched trainer copy (TAS repo #33): the check, with the real env workers and a fixed model.

  python tools/kt-noise-hold-check.py --rl <the trainer copy's rl folder> --init <a COPY of a checkpoint> --node <folder of node.exe>
         [--map forest_I04] [--kart 1587] [--hold 0.3] [--workers 2] [--envs 8] [--rounds 3] [--rollout 256]

Runs the trainer's own `main()` twice in child processes, same seed and same model (`--lr 0`, so no update moves it; `--init` only runs the trainer's normaliser
warm-up, the same in both): once without the flag, once with `--noise-hold <hold>`. The children watch the rollouts' `Policy.act` calls (only the rollouts, not
the timed races) and write what they saw. This process then prints:
  1. hold 0: every sampled action, its log-probability and the value equal what upstream's sampler (copied into this file) gives from the same random state,
     and the random state afterwards is the same (the stream is not shifted);
  2. the share of decisions with the drift key down in both runs, and the model's own mean drift probability at those states (what the share should follow);
  3. where the model's own drift probability is below 0.2: the share of decisions that sit in a run of at least 7 drift-down decisions (one episode, in a row);
  4. the stored log-probability of every row against `evaluate(obs, action)` called straight after sampling (largest difference);
  5. the first PPO minibatch of each round: its rows' `exp(evaluate - stored)` (the ratio the update starts from), smallest and largest;
  and, for the hold run, how often an env redrew its noise (it should be near decision seconds / hold, and always at an episode's first decision).
The children kill their env processes before they end. Needs the machine's free memory for workers + 1 env servers (about 0.5 GB each).
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.stdout.reconfigure(encoding="utf-8")
LOW_P, LONG_RUN = 0.2, 7


# ---------------------------------------------------------------- the child: the trainer's main() with its sampler watched
def child(args):
    import torch
    sys.path.insert(0, str(Path(args.rl)))
    os.chdir(args.rl)
    os.environ["PATH"] = str(args.node) + os.pathsep + os.environ.get("PATH", "")
    import train as T

    procs = []
    popen = subprocess.Popen

    def tracked(*a, **k):
        proc = popen(*a, **k)
        procs.append(proc)
        return proc
    subprocess.Popen = tracked

    @torch.no_grad()
    def upstream_act(self, obs, deterministic=False):  # upstream's Policy.act, as it was before --noise-hold
        x = self.norm(obs)
        actions, logp = [], 0
        for part in self.actor(x).split(self.heads, dim=-1):
            log_probs = part.log_softmax(-1)
            if deterministic:
                choice = part.argmax(-1)
            else:
                choice = (log_probs - torch.empty_like(log_probs).exponential_().log()).argmax(-1)
            actions.append(choice)
            logp = logp + log_probs.gather(-1, choice.unsqueeze(-1)).squeeze(-1)
        return torch.stack(actions, -1), logp, self.critic(x).squeeze(-1)

    patched_act, patched_evaluate = T.Policy.act, T.Policy.evaluate
    B, per_round = args.workers * args.envs, args.workers * args.envs * args.rollout
    seen = {"calls": 0, "decisions": 0, "same": 0, "same_stream": 0, "compared": 0, "dev": 0.0, "pending": False}
    first = np.ones(B, bool)
    done_rows = np.zeros(B, bool)
    log = {k: [] for k in ("env", "drift", "p_drift", "start", "changed")}
    round_rows: dict[bytes, list[float]] = {}
    ratios = []

    class Stop(Exception):
        pass

    receive = T.VecEnv.receive

    def watched_receive(self, start=0, stop=None):
        result = receive(self, start, stop)
        lo = start * self.n
        done_rows[lo:lo + len(result[2])] = result[2][:, 1] != 0
        return result
    T.VecEnv.receive = watched_receive

    def act(self, obs, deterministic=False, hold=None, rows=None):
        if deterministic or rows is None:
            return patched_act(self, obs, deterministic, hold, rows)
        if seen["decisions"] >= args.rounds * per_round:
            raise Stop
        lo, hi = rows.start, rows.stop
        start = first[lo:hi] | done_rows[lo:hi]
        first[lo:hi], done_rows[lo:hi] = False, False
        before = None if hold is None else [hold.noise[i][rows].clone() for i in hold.HELD]
        state0 = torch.get_rng_state()
        action, logp, value = patched_act(self, obs, False, hold, rows)
        state1 = torch.get_rng_state()
        if hold is None:  # 1: upstream's sampler from the same random state
            torch.set_rng_state(state0)
            ref = upstream_act(self, obs)
            seen["compared"] += action.shape[0]
            seen["same"] += int(torch.equal(action, ref[0]) and torch.equal(logp, ref[1]) and torch.equal(value, ref[2])) * action.shape[0]
            seen["same_stream"] += int(torch.equal(torch.get_rng_state(), state1)) * action.shape[0]
            torch.set_rng_state(state1)
        with torch.no_grad():  # 4: the stored log-probability against evaluate straight away
            seen["dev"] = max(seen["dev"], float((patched_evaluate(self, obs, action)[0] - logp).abs().max()))
            p_drift = self.dists(self.norm(obs))[2].probs[:, 1]
        log["env"] += list(range(lo, hi))
        log["drift"] += (action[:, 2] == 1).int().tolist()
        log["p_drift"] += p_drift.tolist()
        log["start"] += start.tolist()
        if hold is not None:
            log["changed"] += [bool(any((hold.noise[hold.HELD[k]][rows][j] != before[k][j]).any() for k in range(len(hold.HELD)))) for j in range(hi - lo)]
        else:
            log["changed"] += [True] * (hi - lo)
        for j in range(hi - lo):  # 5: what the update will look for
            round_rows.setdefault(obs[j].numpy().tobytes() + action[j].numpy().tobytes(), []).append(float(logp[j]))
        seen["calls"] += 1
        seen["decisions"] += hi - lo
        seen["pending"] = True
        return action, logp, value

    def evaluate(self, obs, action):
        result = patched_evaluate(self, obs, action)
        if seen["pending"]:  # the first minibatch of the first epoch of this round's update: nothing has moved yet
            seen["pending"] = False
            ratio = []
            for j in range(obs.shape[0]):
                stored = round_rows.get(obs[j].cpu().numpy().tobytes() + action[j].cpu().numpy().tobytes())
                if stored:
                    ratio.append(min(float((result[0][j] - s).exp()) for s in stored))
            ratios.append((min(ratio), max(ratio), sum(1 for r in ratio if r == 1.0), len(ratio)))
            round_rows.clear()
        return result
    T.Policy.act, T.Policy.evaluate = act, evaluate

    cmd = ["train.py", "--map", args.map, "--name", args.name, "--hours", "1", "--rules", "5", "--workers", str(args.workers), "--envs", str(args.envs),
           "--kart", str(args.kart), "--eval-every", "100000", "--rollout", str(args.rollout), "--episode-steps", "300", "--lr", "0",
           "--device", "cpu", "--init", args.init, "--seed", "1"]
    if args.hold > 0:
        cmd += ["--noise-hold", str(args.hold)]
    sys.argv = cmd
    try:
        T.main()
    except Stop:
        pass
    finally:
        for proc in procs:
            proc.kill()
    np.savez(args.dump, **{k: np.array(v) for k, v in log.items()}, ratios=np.array(ratios), rows=np.array([B]),
             seen=np.array([seen["compared"], seen["same"], seen["same_stream"], seen["dev"]]))
    sys.stdout.flush()
    os._exit(0)


# ---------------------------------------------------------------- this process: run both, then the numbers
def runs_of(drift, start):
    """For one env's decisions in order: True for every decision inside a run of at least LONG_RUN drift-down decisions of one episode."""
    inside = np.zeros(len(drift), bool)
    i = 0
    while i < len(drift):
        if drift[i]:
            j = i + 1
            while j < len(drift) and drift[j] and not start[j]:
                j += 1
            if j - i >= LONG_RUN:
                inside[i:j] = True
            i = j
        else:
            i += 1
    return inside


def numbers(path):
    d = np.load(path)
    env = d["env"]
    drift, p, start, changed = d["drift"].astype(bool), d["p_drift"], d["start"], d["changed"]
    inside = np.zeros(len(drift), bool)
    for e in np.unique(env):
        at = np.nonzero(env == e)[0]
        inside[at] = runs_of(drift[at], start[at])
    low = p < LOW_P
    per_env = [drift[env == e].mean() for e in np.unique(env)]
    return {"n": len(drift), "drift_share": drift.mean(), "drift_se": np.std(per_env) / np.sqrt(len(per_env)), "mean_p": p.mean(),
            "low_share": low.mean(), "low_in_run": inside[low].mean() if low.any() else float("nan"),
            "redraw_after_start": changed[start].mean() if start.any() else float("nan"), "starts": int(start.sum()),
            "redraw_other": changed[~start].mean(), "ratios": d["ratios"], "seen": d["seen"]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rl", required=True)
    ap.add_argument("--init", required=True)
    ap.add_argument("--node", required=True)
    ap.add_argument("--map", default="forest_I04")
    ap.add_argument("--kart", type=int, default=1587)
    ap.add_argument("--hold", type=float, default=0.3)
    ap.add_argument("--workers", type=int, default=2)
    ap.add_argument("--envs", type=int, default=8)
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--rollout", type=int, default=256)
    ap.add_argument("--child", action="store_true")
    ap.add_argument("--name", default="")
    ap.add_argument("--dump", default="")
    args = ap.parse_args()
    if args.child:
        child(args)
        return 0
    results = {}
    with tempfile.TemporaryDirectory() as tmp:
        for hold in (0.0, args.hold):
            name = f"kt33-noise-hold-{hold:g}"
            dump = str(Path(tmp) / f"{name}.npz")
            cmd = [sys.executable, "-I", __file__, "--child", "--rl", args.rl, "--init", args.init, "--node", args.node, "--map", args.map, "--kart", str(args.kart),
                   "--hold", str(hold), "--workers", str(args.workers), "--envs", str(args.envs), "--rounds", str(args.rounds), "--rollout", str(args.rollout),
                   "--name", name, "--dump", dump]
            print(f"running hold {hold:g} ...", flush=True)
            done = subprocess.run(cmd, creationflags=0x08000000, capture_output=True, text=True, encoding="utf-8", errors="replace")
            code = done.returncode
            if code:
                print("\n".join((done.stdout + done.stderr).splitlines()[-30:]))
            out = Path(args.rl) / "runs" / name
            if out.is_dir() and not out.is_junction():
                import shutil
                shutil.rmtree(out)
            if code or not Path(dump).exists():
                print(f"FAIL the child for hold {hold:g} ended with code {code}")
                return 1
            results[hold] = numbers(dump)
    a, b = results[0.0], results[args.hold]
    compared, same, same_stream, dev0 = a["seen"]
    print(f"1. hold 0 against upstream's sampler: {int(same)}/{int(compared)} decisions equal (action, log-probability, value), random stream "
          f"{int(same_stream)}/{int(compared)} unshifted")
    print(f"2. drift key down: hold 0 {a['drift_share']:.3f} (+-{a['drift_se']:.3f}, model's own mean probability {a['mean_p']:.3f}); "
          f"hold {args.hold:g} {b['drift_share']:.3f} (+-{b['drift_se']:.3f}, model's own mean probability {b['mean_p']:.3f}); "
          f"{a['n']} and {b['n']} decisions")
    print(f"3. decisions where the model's drift probability < {LOW_P}: share inside a run of >= {LONG_RUN} drift-down decisions: "
          f"{a['low_in_run']:.4f} -> {b['low_in_run']:.4f} (those states are {a['low_share']:.1%} and {b['low_share']:.1%} of the decisions)")
    print(f"4. largest |stored log-probability - evaluate(obs, action)|: hold 0 {dev0:.3g}, hold {args.hold:g} {b['seen'][3]:.3g}")
    for hold in (0.0, args.hold):
        r = results[hold]["ratios"]
        print(f"5. hold {hold:g}: first minibatch ratio per round (smallest, largest, rows exactly 1 / rows): "
              + "; ".join(f"{lo:.9f}, {hi:.9f}, {int(n1)}/{int(n)}" for lo, hi, n1, n in r))
    print(f"   hold {args.hold:g}: noise redrawn at {b['redraw_after_start']:.1%} of the {b['starts']} episode-first decisions, and at "
          f"{b['redraw_other']:.1%} of the others (expected near {min(1.0, 0.032 / args.hold):.1%})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
