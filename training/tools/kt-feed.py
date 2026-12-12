"""Turn the upstream trainer's eval history into a panel feed (runs/<out>/panel.json) and a small status file.

Reads <baseline>/kart-train/webclone/rl/runs/<prefix>-s1/progress.csv (and -s2, -s3, -s4 when they exist), then the steps of
webclone-repress (tools/kt-repress-setup.py: -l1, -l2, -l3). One history point per timed race: [decisions, finish seconds or None,
wall-clock epoch, kind (0 timed eval race, 1 training finish)]. Training finishes come from runs/<step>/train-finishes.csv next to each
step's progress.csv (KT_FINISH_LOG of tools/kt-repress-chain.ps1; columns found by name: wall-clock epoch, decisions, race_s, collisions, drag, links);
more than TRAIN_CAP of them are thinned (all new bests and the newest TRAIN_RECENT stay). Step 2's decisions continue after step 1's. A repress step's timed races also carry what the driver did with
its throttle (re-presses asked / fired, drift-exit windows, boost starts, links = restarts of a running mini-boost [link_end: with <= 0.08 s left], slide share), read from the step's log in runs/<out>/, and
status.json lists the last and the fastest TAS-exact export of runs/kt-repress/sweep/sweep.csv with their link scan.
The header and map route are copied from another run of the same track (the r24c feed) once and cached.
No traces or key frames exist for these races, so `best` carries an empty trace and the panel shows only the curve.

  <ppo venv python> tools/kt-feed.py [--out kt-desert] [--loop 30] [--ref desert-r24c]
"""
import argparse
import csv
import json
import re
import time
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--baseline", default=r"D:\side-project\kart-train-baseline")
ap.add_argument("--runs", default=r"D:\side-project\kartrider-tas-tool\training\runs")
ap.add_argument("--out", default="kt-desert")
ap.add_argument("--prefix", default="kt")
ap.add_argument("--verified", default=r"D:\side-project\kartrider-tas-tool\runs\demo", help="folder of game-verified <out>-<ms>.frames.json keys (TAS repo runs/demo)")
ap.add_argument("--ref", default="desert-r24c", help="run whose panel.json supplies the header and route")
ap.add_argument("--loop", type=float, default=0, help="rewrite every N seconds until STOP-FEED exists (0: once)")
args = ap.parse_args()

runs = Path(args.runs)
out = out_dir = runs / args.out
out.mkdir(parents=True, exist_ok=True)
kart_train = Path(args.baseline) / "kart-train"
STEPS = [("s1", "webclone"), ("s2", "webclone"), ("s3", "webclone"), ("s4", "webclone"),
         ("l1", "webclone-repress"), ("ls", "webclone-repress"), ("l2", "webclone-repress"), ("l3", "webclone-repress"), ("lb", "webclone-repress"), ("lt", "webclone-repress"), ("l4", "webclone-repress")]
TRAIN_CAP, TRAIN_RECENT = 15000, 5000
COLUMN_NAMES = {"wall": ("wall", "epoch", "time", "ts", "timestamp", "wall_epoch", "wall_clock"), "decisions": ("decisions", "steps", "timesteps"),
                "race_s": ("race_s", "seconds", "time_s", "finish_s"), "collisions": ("collisions", "walls")}
HEADER_KEYS = ("updated", "timesteps", "episodes", "route", "best", "history", "recent")


def header():
    cache = out / "header.json"
    if cache.is_file():
        return json.loads(cache.read_text("utf-8"))
    ref = json.loads((runs / args.ref / "panel.json").read_text("utf-8"))
    data = {"head": {k: v for k, v in ref.items() if k not in HEADER_KEYS}, "route": ref["route"]}
    data["head"]["source"] = "kart-train baseline"
    data["head"]["name"] = args.out
    cache.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
    return data


def link_by_round(step):
    """What the driver did in each timed race of a repress step (the 'RACE round=N ...' lines of its log), by round."""
    log = out / f"{args.prefix}-{step}.log"
    found = {}
    if log.is_file():
        for line in log.read_text("utf-8", errors="replace").splitlines():
            if line.startswith("RACE round=") and "represses=" in line:
                fields = dict(re.findall(r"(\w+)=(\S+)", line.split(" | ")[0]))
                asked, fired = fields["represses"].split("/")
                found[int(fields["round"])] = {"represses_asked": int(asked), "represses_fired": int(fired), "windows": int(fields["windows"]),
                                               "boost_starts": int(fields["boost_starts"]), "links": int(fields["links"]), "link_end": int(fields["link_end"]),
                                               "mini_boosts": int(fields["mini_boosts"]),
                                               "slip45_60": fields["slip45_60"], "drag": fields["drag"], "collisions": int(fields["collisions"])}
    return found


def sweep_rows():
    path = runs / "kt-repress" / "sweep" / "sweep.csv"
    if not path.is_file():
        return {}
    table = [r for r in csv.DictReader(path.open(encoding="utf-8", newline="")) if r.get("ticks")]
    if not table:
        return {}
    return {"last": table[-1], "fastest": min(table, key=lambda r: int(r["ticks"])), "exports": len(table)}


def train_finishes(step, root):
    """[(decisions in the step, seconds, wall epoch)] from the step's train-finishes.csv; a missing or half-written file gives []."""
    path = kart_train / root / "rl" / "runs" / f"{args.prefix}-{step}" / "train-finishes.csv"
    if not path.is_file():
        return []
    out = []
    with path.open(encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        lower = {(n or "").strip().lower(): n for n in reader.fieldnames or []}
        col = {key: next((lower[n] for n in names if n in lower), None) for key, names in COLUMN_NAMES.items()}
        if not all(col[k] for k in ("wall", "decisions", "race_s")):
            print(f"feed: {path.name} columns {list(lower)} not understood", flush=True)
            return []
        for r in reader:
            try:
                out.append((int(float(r[col["decisions"]])), float(r[col["race_s"]]), int(float(r[col["wall"]]))))
            except (TypeError, ValueError):  # a row cut mid-write
                continue
    return out


def thin(points):
    """Keep every new best and the newest TRAIN_RECENT points; stride-sample the rest down to TRAIN_CAP."""
    if len(points) <= TRAIN_CAP:
        return points
    keep, low = set(range(len(points) - TRAIN_RECENT, len(points))), float("inf")
    for i, p in enumerate(points):
        if p[1] < low:
            low = p[1]
            keep.add(i)
    old = [i for i in range(len(points) - TRAIN_RECENT) if i not in keep]
    room = max(1, TRAIN_CAP - len(keep))
    stride = -(-len(old) // room)
    keep.update(old[::stride])
    return [points[i] for i in sorted(keep)]


def zone_focus():
    """The corner the running stage practises (KT_WALL_END of tools/kt-repress-chain.ps1): from the train-zone.csv written last, the share of the
    official-start passes that drove into the zone and left it without a wall hit, over the last 10 minutes and per 5 minutes, with the speed at the gate.
    None when no stage has written one in the last 15 minutes."""
    files = [p for step, root in STEPS if (p := kart_train / root / "rl" / "runs" / f"{args.prefix}-{step}" / "train-zone.csv").is_file()]
    path = max(files, key=lambda p: p.stat().st_mtime, default=None)
    if not path or time.time() - path.stat().st_mtime > 900:
        return None
    passes = []  # (wall epoch, clean, km/h at the gate or None, seconds in the zone or None)
    with path.open(encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            if r.get("kind") != "official" or r.get("entered") != "1" or r.get("result") not in ("clean", "hit"):
                continue
            try:
                passes.append((float(r["wall_epoch"]), r["result"] == "clean", float(r["gate_kmh"]) if r.get("gate_kmh") else None, float(r["zone_s"]) if r.get("zone_s") else None))
            except (TypeError, ValueError):  # a row cut mid-write
                continue

    def summary(group):
        gates = [g for _, _, g, _ in group if g is not None]
        clean_s = [s for _, c, _, s in group if c and s is not None]
        return [round(100 * sum(c for _, c, _, _ in group) / len(group), 1), round(sum(gates) / len(gates)) if gates else None, len(group),
                round(sum(clean_s) / len(clean_s), 2) if clean_s else None]

    focus = {"run": path.parent.name, "pct": None, "gateKmh": None, "passes": 0, "cleanS": None, "series": []}
    if passes:
        recent = [p for p in passes if p[0] >= passes[-1][0] - 600]
        focus["pct"], focus["gateKmh"], focus["passes"], focus["cleanS"] = summary(recent)
        buckets = {}
        for p in passes:
            buckets.setdefault(int((p[0] - passes[0][0]) // 300), []).append(p)
        focus["series"] = [[5 * (b + 1)] + summary(group) for b, group in sorted(buckets.items())]  # [minutes since the stage began, clean %, gate km/h, passes, seconds of a clean pass]
    return focus


def published():
    """[[wall epoch, seconds]] of every TAS-verified export that beat the ones before it (sweep.csv rows whose replay_ok is not 0),
    plus the race best.json holds. The panel's gold best line is drawn from these only."""
    out, low = [], float("inf")
    path = runs / "kt-repress" / "sweep" / "sweep.csv"
    items = []
    if path.is_file():
        for r in csv.DictReader(path.open(encoding="utf-8", newline="")):
            if not r.get("ticks") or r.get("replay_ok", "1") == "0":
                continue
            try:
                items.append((int(time.mktime(time.strptime(f"{time.localtime().tm_year}{r['time']}", "%Y%m%d-%H%M"))), int(r["ticks"]) * 0.016))
            except (ValueError, KeyError):
                continue
    for f in Path(args.verified).glob(f"{args.out}-*.frames.json"):  # game-verified keys saved by hand: <track run>-<ms>.frames.json, wall time = file mtime
        m = re.fullmatch(rf"{re.escape(args.out)}-(\d+)\.frames\.json", f.name)
        if m:
            items.append((int(f.stat().st_mtime), int(m.group(1)) / 1000))
    exported = out_dir / "best.json"
    if exported.is_file():
        info = json.loads(exported.read_text("utf-8"))
        items.append((int(info["updated"] / 1000), info["timeMs"] / 1000))
    for wall, sec in sorted(items):
        if sec < low - 1e-9:
            low = sec
            out.append([wall, round(sec, 3)])
    return out


def rows(step, root):
    path = kart_train / root / "rl" / "runs" / f"{args.prefix}-{step}" / "progress.csv"
    meta = out / f"{step}.start"
    if not path.is_file() or not meta.is_file():
        return [], 0.0, 0.0
    start = float(meta.read_text().strip())
    table = list(csv.DictReader(path.open(encoding="utf-8", newline="")))
    fps = [float(r["fps"]) for r in table if r["fps"]]
    return [(start, r) for r in table], (sorted(fps)[len(fps) // 2] if fps else 0.0), float(table[-1]["hours"]) if table else 0.0


def build():
    head = header()
    history, best, evals, steps = [], None, [], 0
    summary = {}
    for step, root in STEPS:
        table, median_fps, hours = rows(step, root)
        links = link_by_round(step) if root == "webclone-repress" else {}
        offset = steps
        trains = thin(train_finishes(step, root))
        merged = []  # (wall, decisions in the step, seconds, kind), oldest first
        for start, r in table:
            if r["race_outcome"]:
                merged.append((int(start + float(r["hours"]) * 3600), int(r["decisions"]), r, 0))
        merged += [(w, d, sec, 1) for d, sec, w in trains]
        merged.sort(key=lambda m: (m[0], m[3]))
        for wall, dec, r, kind in merged:  # r: the progress.csv row of an eval, or seconds of a training finish
            steps_now = offset + dec
            if kind == 1:
                history.append([steps_now, r, wall, 1])
                if best is None or r < best["time_s"]:
                    best = {"seq": wall, "completed": True, "time_s": r, "progress": 1.0, "reason": "finish",
                            "timesteps": steps_now, "trace": [], "inherited": f"kart-train {step}"}
                continue
            done = r["race_outcome"] == "finished"
            seconds = float(r["race_s"]) if done else None
            history.append([steps_now, seconds, wall, 0])
            evals.append({"step": step, "round": int(r["round"]), "hours": float(r["hours"]), "race_s": seconds,
                          "outcome": r["race_outcome"], "best_s": float(r["best_s"]) if r["best_s"] else None,
                          **({"link": links[int(r["round"])]} if int(r["round"]) in links else {})})
            if done and (best is None or seconds < best["time_s"]):
                best = {"seq": wall, "completed": True, "time_s": seconds, "progress": 1.0, "reason": "finish",
                        "timesteps": steps_now, "trace": [], "inherited": f"kart-train {step}"}
        if table or trains:
            steps = offset + max(int(table[-1][1]["decisions"]) if table else 0, max((t[0] for t in trains), default=0))
        summary[step] = {"rounds": int(table[-1][1]["round"]) if table else 0, "hours": hours, "median_fps": median_fps,
                         "best_s": min((e["race_s"] for e in evals if e["step"] == step and e["race_s"]), default=None),
                         "last_eval": next((e for e in reversed(evals) if e["step"] == step), None)}
    exported = out / "best.json"  # a verified key file (tools/kt-publish-best.py): the race the panel replays is the best
    if exported.is_file():
        info = json.loads(exported.read_text("utf-8"))
        best = {"seq": int(info["updated"] / 1000), "completed": True, "time_s": info["timeMs"] / 1000, "progress": 1.0, "reason": "finish",
                "timesteps": info.get("timesteps") or steps, "trace": [], "exported": True}
    feed = {**head["head"], "updated": int(time.time() * 1000), "timesteps": steps, "episodes": len(history),
            "route": head["route"], "best": best, "historyN": len(history), "published": published(), "focus": zone_focus(), "historyFile": "history.json", "recent": []}
    # the long history changes slowly and is 400 KB+: its own file, which the panel fetches every ~30 s; panel.json stays small
    hist = out / "history.tmp"
    hist.write_text(json.dumps(history, separators=(",", ":")), "utf-8")
    hist.replace(out / "history.json")
    tmp = out / "panel.tmp"
    tmp.write_text(json.dumps(feed, ensure_ascii=False, separators=(",", ":")), "utf-8")
    tmp.replace(out / "panel.json")
    summary["best_s"] = best["time_s"] if best else None
    summary["sweep"] = sweep_rows()
    summary["decisions"] = steps
    summary["updated"] = time.strftime("%Y-%m-%d %H:%M:%S")
    (out / "status.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), "utf-8")


while True:
    try:
        build()
    except (OSError, ValueError, KeyError) as error:  # a file mid-write; the next pass wins
        print("feed:", error, flush=True)
    if not args.loop or (out / "STOP-FEED").exists():
        break
    time.sleep(args.loop)
