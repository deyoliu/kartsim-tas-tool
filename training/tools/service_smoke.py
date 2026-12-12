"""Drive a test instance of the training service from the command line (the smoke of issue #21 U1). Runs under the training venv's Python.

  python tools/service_smoke.py up                       start the service detached on port 8815, root runs/tool-smoke, 2 workers x 2 envs, gauge stage 60 s (KT_TOOL_GAUGE_STAGE_SECONDS)
  python tools/service_smoke.py state                    one line of the active run
  python tools/service_smoke.py post start '{"track":"forest_R02","kart":1587}'
  python tools/service_smoke.py post stop
  python tools/service_smoke.py wait running [seconds]   poll until active.status is that (prints a line every 15 s)
  python tools/service_smoke.py get '/api/train/branches?track=forest_R02&kart=1587'
  python tools/service_smoke.py down                     POST quit and wait until the port is closed
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
PORT = 8815
ROOT = HERE / "runs" / "tool-smoke"


def call(path, body=None):
    request = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"} if body is not None else {})
    with urllib.request.urlopen(request, timeout=20) as reply:
        return json.loads(reply.read())


def brief(state):
    a = state["active"]
    if a is None:
        return f"installed={state['installed']} active=None cpu={state['machine']['cpuPercent']}%"
    best = a["best"] and a["best"]["timeMs"]
    return (f"{a['track']}/{a['kart']}/{a['branch']} {a['status']} 「{a['phase']}」 trained={a['trainedSeconds']}s episodes={a.get('episodes')} sps={a['stepsPerSecond']} best={best} "
            f"curves={'/'.join(str(len(c['points'])) for c in a['curves'])} note={a['exportNote']} err={a['error']} cpu={state['machine']['cpuPercent']}%")


def main():
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "up":
        # the gauge reward stays on for the first GAUGE_STAGE_SECONDS (an hour) of a new branch; the smoke service shortens it so a first legal finish lowers it within the test
        env = dict(os.environ, KT_TOOL_WORKERS="2", KT_TOOL_ENVS="2", PYTHONUTF8="1", PYTHONIOENCODING="utf-8",
                   KT_TOOL_GAUGE_STAGE_SECONDS=os.environ.get("KT_TOOL_GAUGE_STAGE_SECONDS", "60"))
        subprocess.run([sys.executable, str(HERE / "service.py"), "start", "--port", str(PORT), "--root", str(ROOT)], env=env, check=True)
        for _ in range(30):
            try:
                print(brief(call("/api/train/state")))
                return
            except OSError:
                time.sleep(1)
        raise SystemExit("service did not answer")
    if cmd == "state":
        print(brief(call("/api/train/state")))
    elif cmd == "sleep":
        time.sleep(float(args[0]))
    elif cmd == "full":
        print(json.dumps(call("/api/train/state"), ensure_ascii=False, indent=1))
    elif cmd == "get":
        print(json.dumps(call(args[0]), ensure_ascii=False)[:3000])
    elif cmd == "post":
        print(brief(call("/api/train/" + args[0], json.loads(args[1]) if len(args) > 1 else {})))
    elif cmd == "wait":
        want, limit, begin, last = args[0], float(args[1]) if len(args) > 1 else 300, time.time(), 0
        while time.time() - begin < limit:
            state = call("/api/train/state")
            a = state["active"]
            if a and a["status"] == want and (want != "running" or a["stepsPerSecond"]):
                print(f"after {time.time() - begin:.0f} s: " + brief(state))
                return
            if time.time() - last >= 15:
                last = time.time()
                print(f"{time.time() - begin:.0f} s: " + brief(state), flush=True)
            time.sleep(3)
        raise SystemExit("timed out: " + brief(call("/api/train/state")))
    elif cmd == "down":
        try:
            call("/api/train/quit", {})
        except OSError:
            pass
        for _ in range(120):
            try:
                call("/api/train/state")
                time.sleep(1)
            except OSError:
                print("service is down")
                return
        raise SystemExit("service still answers")


if __name__ == "__main__":
    main()
