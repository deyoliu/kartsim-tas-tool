"""The training service: starts, stops and resumes the AI training of one machine and keeps its best races. Python stdlib only.

  python service.py start                      start it detached and hidden (what the TAS tool does); prints the port, does nothing when one answers
  python service.py serve [--port 8805] [--root DIR] [--finder]   run in the foreground (the detached copy runs this)
       --finder (also with start): the verifier's own service (tools/tas-verify-all.mjs): it may train a track that is not verified yet,
       to find the first finish the verification needs. The tool's service never runs with it.
  python service.py adopt --run <trainer run folder> [--panel <panel feed folder>] [--track T --kart K] [--name 主線] [--trained-seconds N]
  python service.py export-once --track T --kart K [--branch bN]   one watcher pass over a branch (checkpoints -> best race)
  python service.py quit                       save and stop the training, then end the service

API (127.0.0.1 only, JSON): GET /api/train/state, GET /api/train/branches?track=&kart=, GET /api/train/best?track=&kart=&branch=,
GET /api/train/rewards?track=&kart=&branch? (every reward item with the value the branch trains with; kt_service/rewards.py is the table),
POST /api/train/start {track, kart, branch?}, POST /api/train/stop, POST /api/train/settings {cpu?, onClose?}, POST /api/train/quit,
POST /api/train/rewards/apply {track, kart, branch, name, values: {key: value}} (new branch from `branch` with the changed values, parent saved and stopped),
POST /api/train/branches/delete {track, kart, branches: [id...]} (all or none; a branch that trains is refused).
Data under training/runs/tool/ (see training/AGENTS.md). One service per root: a second one refuses to start.
"""
import argparse
import hashlib
import json
import signal
import subprocess
import sys
import threading
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from kt_service import winproc  # noqa: E402
from kt_service.adopt import adopt  # noqa: E402
from kt_service.core import Core  # noqa: E402
from kt_service.exporter import Exporter  # noqa: E402
from kt_service.http_api import make_server  # noqa: E402
from kt_service.store import LiveCatalog, Store  # noqa: E402
from kt_service.trainer import load_setup  # noqa: E402

DEFAULT_PORT = 8805
DEFAULT_ROOT = HERE / "runs" / "tool"
CATALOG = HERE / "catalog.json"


def api(port: int, path: str, body: dict | None = None):
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"} if body is not None else {})
    with urllib.request.urlopen(request, timeout=10) as reply:
        return json.loads(reply.read())


def serve(args) -> int:
    root = Path(args.root).resolve()
    if not winproc.hold_mutex("Global\\kart-training-service-" + hashlib.sha1(str(root).lower().encode()).hexdigest()[:16]):
        print(f"another training service already runs on {root}", flush=True)
        return 3
    core = Core(root, load_setup(), LiveCatalog(CATALOG, args.finder), args.port)
    try:
        server = make_server(core, args.port)
    except OSError as error:
        print(f"port {args.port} is not free: {error}", flush=True)
        return 3
    for target in (core.supervise, core.watch):
        threading.Thread(target=target, daemon=True).start()
    threading.Thread(target=lambda: (core.stopped.wait(), server.shutdown()), daemon=True).start()
    signal.signal(signal.SIGBREAK, lambda *_: core.quit())
    core.log(f"service up on 127.0.0.1:{args.port}, root {root}, trainer {core.setup.root} ({core.setup.copy}), missing {core.setup.missing()}")
    print(f"serving on 127.0.0.1:{args.port}", flush=True)
    server.serve_forever()
    core.log("service down")
    return 0


def start_detached(args) -> int:
    try:
        api(args.port, "/api/train/state")
        print(f"already running on port {args.port}")
        return 0
    except OSError:
        pass
    python = HERE / ".venv" / "Scripts" / "python.exe"
    cmd = [str(python if python.is_file() else sys.executable), str(HERE / "service.py"), "serve", "--port", str(args.port), "--root", args.root, *(["--finder"] if args.finder else [])]
    flags = winproc.CREATE_NO_WINDOW | winproc.CREATE_NEW_PROCESS_GROUP
    for extra in (winproc.CREATE_BREAKAWAY_FROM_JOB, 0):  # leave a job object of the parent when it allows, so closing the tool does not end the service
        try:
            subprocess.Popen(cmd, cwd=HERE, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=flags | extra)
            break
        except OSError:
            continue
    print(f"started on port {args.port}")
    return 0


def open_parts(args):
    root = Path(args.root).resolve()
    store, setup, catalog = Store(root), load_setup(), LiveCatalog(CATALOG)
    if setup.missing():
        raise SystemExit(f"trainer environment incomplete: {setup.missing()}")
    return store, setup, catalog, Exporter(store, setup, catalog, lambda text: print(text, flush=True))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=("serve", "start", "adopt", "export-once", "quit"))
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--root", default=str(DEFAULT_ROOT))
    ap.add_argument("--finder", action="store_true")
    ap.add_argument("--run", help="adopt: the trainer's run folder (best.pt, last.pt, config.json, progress.csv)")
    ap.add_argument("--panel", help="adopt: the panel feed folder (history.json, panel.json, best.frames.json), e.g. a copy of training/runs/kt-desert")
    ap.add_argument("--track")
    ap.add_argument("--kart", type=int)
    ap.add_argument("--name", default="main")
    ap.add_argument("--trained-seconds", type=int)
    ap.add_argument("--branch")
    args = ap.parse_args()
    if args.command == "serve":
        return serve(args)
    if args.command == "start":
        return start_detached(args)
    if args.command == "quit":
        print(api(args.port, "/api/train/quit", {}))
        return 0
    store, setup, catalog, exporter = open_parts(args)
    if args.command == "adopt":
        if not args.run:
            raise SystemExit("adopt needs --run")
        if not winproc.hold_mutex("Global\\kart-training-service-" + hashlib.sha1(str(Path(args.root).resolve()).lower().encode()).hexdigest()[:16]):
            raise SystemExit("a service runs on this root: end it first (service.py quit)")
        adopt(store, exporter, Path(args.run), args.name, args.track, args.kart, Path(args.panel) if args.panel else None, args.trained_seconds)
        return 0
    if not args.track or not args.kart:
        raise SystemExit("export-once needs --track and --kart")
    branch = store.load_branch(args.track, args.kart, args.branch) if args.branch else store.default_branch(args.track, args.kart)
    if branch is None:
        raise SystemExit("no such branch")
    print("published a new best" if exporter.run_pass(branch, None, branch.lineage_seconds()) else "no new best")
    print(json.dumps(store.best_info(branch)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
