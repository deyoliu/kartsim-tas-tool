"""The reward table of the tool (kt_service/rewards.py) against what the trainer on this computer accepts. Exit code 1 on any difference.

  python tools/rewards_check.py [--trainer <the trainer copy's rl folder>]      (default: the trainer of training/trainer.json)

Read from the trainer copy (nothing is imported or run from it):
  rl/train.py      every `ap.add_argument("--flag", ...)`: the flags it accepts
  rl/newmap.py     KNOBS and SWITCHES: the trainer's own list of what a run may set, with default, lowest and highest value
  bench/env-server.ts   every `process.env.KT_*` the training workers read; bench/kartrl.ts the fields of `startShape`
Both directions are checked. What the table deliberately does not list is in EXCLUDED_FLAGS / EXCLUDED_ENV below, each with its reason; an entry that the
trainer no longer has fails too, so the lists cannot go stale.
"""
import ast
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

from kt_service import rewards  # noqa: E402
from kt_service.trainer import load_setup  # noqa: E402

SERVICE = "the service sets it itself"
PLUMBING = "run setup, not a reward or a learning knob"
NOT_LISTED = "not in newmap.py's KNOBS/SWITCHES, the trainer's own list of what a run may set; changing it under a model that continues breaks the model"
EXCLUDED_FLAGS = {
    "--map": SERVICE, "--name": SERVICE, "--hours": SERVICE, "--rules": SERVICE, "--workers": SERVICE, "--envs": SERVICE, "--kart": SERVICE,
    "--eval-every": SERVICE, "--init": SERVICE, "--rollback-patience": SERVICE,
    "--laps": PLUMBING, "--auto-load": PLUMBING, "--pipeline": PLUMBING, "--async-update": PLUMBING, "--remote-workers": PLUMBING,
    "--remote-port": PLUMBING, "--remote-wait": PLUMBING, "--sim-for": PLUMBING, "--sim-workers": PLUMBING, "--rollout": PLUMBING,
    "--torch-threads": PLUMBING, "--inference-threads": PLUMBING, "--benchmark-copies": PLUMBING, "--device": PLUMBING, "--race": PLUMBING,
    "--races": PLUMBING, "--resume": PLUMBING, "--resume-last": PLUMBING, "--mode": PLUMBING, "--speed-version": PLUMBING, "--speed-tier": PLUMBING,
    "--kart-build": PLUMBING, "--borrow-kart": PLUMBING, "--ksv": PLUMBING, "--ksv-look": PLUMBING, "--ksv-name": PLUMBING,
    "--ksv-reference": "a file; the two ksv rewards that need it are listed but locked in the table",
    "--repeat": "decisions per second: changes what the model's observations mean, so a model cannot continue under another value; an adopted run's value is kept as stored",
    "--episode-steps": NOT_LISTED, "--finish-aware": NOT_LISTED, "--gamma": NOT_LISTED, "--lam": NOT_LISTED, "--clip": NOT_LISTED, "--epochs": NOT_LISTED,
    "--minibatch": NOT_LISTED, "--max-kl": NOT_LISTED, "--rollback-regression": NOT_LISTED,
    "--steer-choices": NOT_LISTED, "--evolution": NOT_LISTED,
    "--shortcut-penalty": NOT_LISTED, "--shortcut-practice": NOT_LISTED, "--shortcut-walls": NOT_LISTED,
    "--equal-branch-progress": "on by itself wherever a route forks (kt-repress-setup.py patch_forks, TAS repo #35), so it is not a setting; the flag is still accepted and gives the same result",
    **{flag: "upstream takes one stretch as three flags; the tool keeps the stretches of a branch as KT_WALL_STRETCHES (a branch that stored the flags is migrated, rewards.migrated)" for flag in rewards.LEGACY_LOCAL},
}
# Flags the patched train.py adds itself (tools/kt-repress-setup.py): upstream's newmap.py does not know them, so only train.py is checked, flag and default.
OWN_FLAGS = {"--noise-hold"}
EXCLUDED_ENV = {
    "KT_FINISH_LOG": SERVICE,
    "KT_CORNER": "per-track section ranges of the owner's stage chain (docs/kt-repress.md), not numbers a person picks",
    "KT_WALL_END": "per-track section ranges of the owner's stage chain, not numbers a person picks",
    "KT_START_KEYS": "a file of start keys, not a number",
    "KT_DEMO": "a key file and ranges, not a number",
}


def flags_of_train_py(path: Path) -> set[str]:
    found = set()
    for node in ast.walk(ast.parse(path.read_text("utf-8"))):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "add_argument":
            found |= {a.value for a in node.args if isinstance(a, ast.Constant) and isinstance(a.value, str) and a.value.startswith("--")}
    return found


def default_of_train_py(path: Path, flag: str):
    for node in ast.walk(ast.parse(path.read_text("utf-8"))):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "add_argument":
            if any(isinstance(a, ast.Constant) and a.value == flag for a in node.args):
                return next((ast.literal_eval(k.value) for k in node.keywords if k.arg == "default"), None)
    return None


def lists_of_newmap(path: Path) -> tuple[dict, dict]:
    """KNOBS as {flag: (default, low, high)} and SWITCHES as {flag: None}."""
    knobs, switches = {}, {}
    for node in ast.parse(path.read_text("utf-8")).body:
        if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and node.targets[0].id in ("KNOBS", "SWITCHES"):
            for row in node.value.elts:
                if node.targets[0].id == "KNOBS":
                    knobs[ast.literal_eval(row.elts[0])] = tuple(ast.literal_eval(row.elts[i]) for i in (3, 4, 5))
                else:
                    switches[ast.literal_eval(row.elts[0])] = None
    return knobs, switches


def main() -> int:
    args = sys.argv[1:]
    rl = Path(args[args.index("--trainer") + 1]) if "--trainer" in args else load_setup().rl
    train_py, newmap_py = rl / "train.py", rl / "newmap.py"
    server_ts, kartrl_ts = rl.parent / "bench" / "env-server.ts", rl.parent / "bench" / "kartrl.ts"
    for needed in (train_py, newmap_py, server_ts, kartrl_ts):
        if not needed.is_file():
            print(f"FAIL cannot read {needed}")
            return 1
    problems: list[str] = []
    accepted = flags_of_train_py(train_py)
    knobs, switches = lists_of_newmap(newmap_py)
    table_flags = {i.key: i for i in rewards.ITEMS if i.is_flag}
    table_env = {i.key.split(".")[0] for i in rewards.ITEMS if i.is_env}
    own = [i for i in rewards.ITEMS if not i.is_flag and not i.is_env]

    for key, item in table_flags.items():
        if key not in accepted:
            problems.append(f"the table lists {key} but train.py does not accept it")
        if key in OWN_FLAGS:
            if key in accepted and default_of_train_py(train_py, key) != item.default:
                problems.append(f"{key}: the table says default {item.default}; train.py says {default_of_train_py(train_py, key)}")
            continue
        if key not in knobs and key not in switches:
            problems.append(f"the table lists {key} but newmap.py's KNOBS/SWITCHES do not")
        if key in knobs:
            default, low, high = knobs[key]
            if (item.default, item.low, item.high) != (default, low, high):
                problems.append(f"{key}: the table says default {item.default}, {item.low}..{item.high}; newmap.py says default {default}, {low}..{high}")
            if item.kind == rewards.SWITCH:
                problems.append(f"{key}: a number in newmap.py but a switch in the table")
        elif key in switches and item.kind != rewards.SWITCH:
            problems.append(f"{key}: a switch in newmap.py but a number in the table")
    for key in (*knobs, *switches):
        if key not in table_flags and key not in EXCLUDED_FLAGS:
            problems.append(f"newmap.py lists {key} but the table does not")
    for flag in sorted(accepted - set(table_flags) - set(EXCLUDED_FLAGS)):
        problems.append(f"train.py accepts {flag}: neither in the table nor in EXCLUDED_FLAGS")
    for flag in sorted(set(EXCLUDED_FLAGS) - accepted):
        problems.append(f"EXCLUDED_FLAGS names {flag} but train.py does not accept it any more")
    for flag in sorted(OWN_FLAGS - set(table_flags)):
        problems.append(f"OWN_FLAGS names {flag} but the table does not list it")
    for flag in sorted(set(EXCLUDED_FLAGS) & set(table_flags)):
        problems.append(f"{flag} is both in the table and in EXCLUDED_FLAGS")

    read = set(re.findall(r"process\.env\.(KT_[A-Z_]+)", server_ts.read_text("utf-8")))
    for name in sorted(table_env - read):
        problems.append(f"the table uses {name} but the trainer's env-server.ts does not read it")
    for name in sorted(read - table_env - set(EXCLUDED_ENV)):
        problems.append(f"the trainer reads {name}: neither in the table nor in EXCLUDED_ENV")
    for name in sorted(set(EXCLUDED_ENV) - read):
        problems.append(f"EXCLUDED_ENV names {name} but the trainer does not read it any more")
    shape = re.search(r"startShape\?:\s*\{([^}]*)\}", kartrl_ts.read_text("utf-8"))
    fields = set(re.findall(r"(\w+)\??\s*:", shape.group(1))) if shape else set()  # `endSection?: number` is optional: the worker works it out when absent
    if fields != set(rewards.START_SHAPE_FIELDS):
        problems.append(f"startShape has the fields {sorted(fields)}; the table has {sorted(rewards.START_SHAPE_FIELDS)}")

    print(f"trainer {rl}: train.py accepts {len(accepted)} flags, newmap.py lists {len(knobs)} numbers + {len(switches)} switches, "
          f"the workers read {len(read)} KT_ variables; the table has {len(rewards.ITEMS)} items "
          f"({len(table_flags)} flags, {len(rewards.ITEMS) - len(table_flags) - len(own)} environment fields, {len(own)} of the service's own); "
          f"{len(EXCLUDED_FLAGS)} flags and {len(EXCLUDED_ENV)} variables excluded on purpose")
    for problem in problems:
        print("FAIL", problem)
    print("OK the table and the trainer agree" if not problems else f"{len(problems)} difference(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
