"""
  <runtime>/python/python.exe training/install/install.py run  [--runtime DIR]   do every step that is not done, then write complete.json
  python training/install/install.py plan [--runtime DIR]                         print the step table with done flags and the bytes still to fetch
"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import importlib
import io
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

HERE = Path(__file__).resolve().parent
TRAINING = HERE.parent
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


class StepError(Exception):
    """The message is the one sentence the owner reads."""


class HashMismatch(Exception):
    pass


def gb(n: float) -> str:
    return f"{n / 1e9:.1f} GB"


def lp(path) -> str:
    """Long-path form of a path (a deep project folder plus node_modules passes 260 characters)."""
    p = os.path.abspath(str(path))
    return p if p.startswith("\\\\?\\") or os.name != "nt" else "\\\\?\\" + p


class Layout:
    def __init__(self, runtime: Path, project: Path = TRAINING.parent):
        self.runtime = runtime
        self.mirror = project / "external" / "KartSim" / "mirror"  # where the tool's Node physics (kart-ai-lab's loader) reads the game's resources
        self.state = runtime / "install"
        self.downloads = runtime / "downloads"
        self.python = runtime / "python"
        self.py = self.python / "python.exe"
        self.node = runtime / ".tools" / "node"
        self.kart = runtime / "kart-train"
        self.webclone = self.kart / "webclone"
        self.repress = self.kart / "webclone-repress"
        self.site = self.webclone / "site"
        self.packs = self.site / "p3553"
        self.manifest = self.webclone / "probe2" / "___p3553_resources.json"
        self.client_src = self.webclone / "KartSim-src" / "client"
        self.previews = runtime / "server-go" / "admin-ui" / "src" / "assets"  # the game's track cards and kart cards (from the "source" archive), read by app/src/cards.rs and tools/tas-cards.mjs
        self.log_path = self.state / "install.log"
        self.progress_path = self.state / "progress.json"
        self.complete_path = self.state / "complete.json"


def load_pins() -> dict:
    return json.loads((HERE / "pins.json").read_text("utf-8"))


class Log(io.TextIOBase):
    """Stands in for sys.stdout and sys.stderr while the install runs: whatever a step prints lands in the log file."""

    CAP = 12 * 1024 * 1024

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size > 4 * 1024 * 1024:
            os.replace(path, path.with_name(path.name + ".1"))
        self.path, self.lock, self.buf, self.capped = path, threading.Lock(), "", False
        self.size = path.stat().st_size if path.exists() else 0

    def line(self, text: str) -> None:
        with self.lock:
            if self.size > self.CAP:
                if not self.capped:
                    self.capped = True
                    with open(self.path, "ab") as f:
                        f.write("（記錄太長，之後的內容省略）\n".encode("utf-8"))
                return
            data = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {text}\n".encode("utf-8", "replace")
            with open(self.path, "ab") as f:
                f.write(data)
            self.size += len(data)

    def write(self, text: str) -> int:
        self.buf += text
        while "\n" in self.buf:
            one, self.buf = self.buf.split("\n", 1)
            if one.strip():
                self.line(one.rstrip())
        return len(text)

    def flush(self) -> None:
        pass

    def reconfigure(self, **_kw) -> None:
        pass

    def writable(self) -> bool:
        return True


class Progress:

    def __init__(self, path: Path, revision: str, log_path: Path):
        self.path, self.lock, self.last = path, threading.Lock(), 0.0
        self.data = {"revision": revision, "pid": os.getpid(), "phase": "running", "step": None, "note": "", "stepDone": 0,
                     "stepTotal": 0, "error": None, "startedAt": time.time(), "log": str(log_path)}
        self.stop = threading.Event()
        self.write()
        threading.Thread(target=self._beat, daemon=True).start()

    def write(self) -> None:
        with self.lock:
            self.data["updated"] = time.time()
            tmp = self.path.with_name(self.path.name + ".tmp")
            tmp.write_text(json.dumps(self.data, ensure_ascii=False), "utf-8")
            for _ in range(5):
                try:
                    os.replace(tmp, self.path)
                    break
                except PermissionError:  # the tool is reading it right now
                    time.sleep(0.05)
            self.last = time.monotonic()

    def set(self, **kw) -> None:
        self.data.update(kw)
        self.write()

    def bytes(self, done: int, total: int | None = None) -> None:
        self.data["stepDone"] = int(done)
        if total is not None:
            self.data["stepTotal"] = int(total)
        if time.monotonic() - self.last >= 0.5:
            self.write()

    def _beat(self) -> None:
        while not self.stop.wait(2):
            try:
                self.write()
            except OSError:
                pass


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(4 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _get(url: str, part: Path, size: int, cb) -> None:
    have = part.stat().st_size if part.exists() else 0
    if have > size:
        part.unlink()
        have = 0
    if have == size:
        return
    headers = {"User-Agent": UA}
    if have:
        headers["Range"] = f"bytes={have}-"
    try:
        resp = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30)
    except urllib.error.HTTPError as error:
        if error.code == 416 and have:
            part.unlink()
            return _get(url, part, size, cb)
        raise
    with resp:
        if have and resp.status != 206:
            have = 0  # the server ignored Range: start over
        done = have
        with open(part, "ab" if have else "wb") as out:
            while chunk := resp.read(1 << 20):
                out.write(chunk)
                done += len(chunk)
                cb(done)
    if done != size:
        raise OSError(f"只下載到 {done}/{size} 位元組")


def fetch(urls: list[str], dest: Path, size: int, sha256: str, cb, log: Log) -> None:
    if dest.is_file() and dest.stat().st_size == size:
        cb(size)
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    errors = []
    for url in urls:
        host = urllib.parse.urlsplit(url).hostname or url
        for attempt in range(4):
            try:
                log.line(f"下載 {dest.name} 從 {host}（第 {attempt + 1} 次，已有 {part.stat().st_size if part.exists() else 0} 位元組）")
                _get(url, part, size, cb)
                if sha256_file(part) != sha256.lower():
                    part.unlink()
                    raise HashMismatch(host)
                os.replace(part, dest)
                return
            except HashMismatch:
                errors.append(f"{host} 給的內容和預期的不一樣")
                break
            except (OSError, http.client.HTTPException, urllib.error.URLError) as error:
                if isinstance(error, OSError) and error.errno == 28:
                    raise
                log.line(f"  失敗：{type(error).__name__}: {error}")
                errors.append(f"{host}：{error}")
                if isinstance(error, urllib.error.HTTPError) and error.code in (403, 404):
                    break
                time.sleep(2 * (attempt + 1))
    raise StepError(f"連不上下載來源，或下載到一半一直斷線（{dest.name}）。確認網路後再開一次工具，已經下載好的部分不會重來。")


def extract_zip(zpath: Path, dest: Path, pick: Callable[[str], str | None], cb) -> None:
    root = os.path.abspath(str(dest))
    with zipfile.ZipFile(zpath) as z:
        infos = [i for i in z.infolist() if not i.is_dir() and pick(i.filename)]
        total, done = sum(i.file_size for i in infos), 0
        for info in infos:
            rel = pick(info.filename)
            target = os.path.abspath(os.path.join(root, rel))
            if not target.startswith(root + os.sep):
                raise StepError("壓縮檔裡有不安全的路徑，已停止。")
            os.makedirs(lp(os.path.dirname(target)), exist_ok=True)
            with z.open(info) as src, open(lp(target), "wb") as out:
                shutil.copyfileobj(src, out, 1 << 20)
            done += info.file_size
            cb(done, total)


def rmtree(path: Path) -> None:
    if path.exists():
        shutil.rmtree(lp(path), ignore_errors=True)


def run_cmd(cmd, log: Log, cwd=None, env=None, shell=False) -> int:
    log.line("$ " + (cmd if isinstance(cmd, str) else " ".join(str(c) for c in cmd)))
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, shell=shell, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, creationflags=NO_WINDOW)
    for raw in proc.stdout:
        for piece in raw.decode("utf-8", "replace").replace("\r", "\n").split("\n"):
            if piece.strip():
                log.line("  " + piece.rstrip())
    return proc.wait()


@dataclass
class Ctx:
    """What a step's check reads. make_plan checks without running anything, so it has no Progress to report to."""
    L: Layout
    pins: dict
    log: Log

    def env(self) -> dict:
        env = dict(os.environ)
        env["PATH"] = os.pathsep.join([str(self.L.node), str(self.L.python), str(self.L.python / "Scripts"), env.get("PATH", "")])
        for key in ("PYTHONHOME", "PYTHONPATH"):
            env.pop(key, None)
        env.update(PYTHONUTF8="1", PYTHONIOENCODING="utf-8", PIP_DISABLE_PIP_VERSION_CHECK="1", PIP_NO_INPUT="1")
        return env


@dataclass
class RunCtx(Ctx):
    """What a step's run reads: the check's Ctx plus where to report progress."""
    progress: Progress

    def note(self, text: str) -> None:
        self.progress.set(note=text)


def marker_is(path: Path, want: str) -> bool:
    try:
        return path.read_text("utf-8").strip() == want
    except OSError:
        return False


def webclone_module(L: Layout, name: str):
    """An upstream module of kart-train/webclone (they are plain scripts that import each other from their own folder)."""
    for folder in (L.webclone, L.webclone / "farm"):
        if str(folder) not in sys.path:
            sys.path.insert(0, str(folder))
    importlib.invalidate_caches()
    return __import__(name)


def check_python(c: Ctx) -> bool:
    return c.L.py.is_file() and marker_is(c.L.python / ".pin", c.pins["python"]["version"])


def run_python(c: RunCtx) -> None:
    pin, L = c.pins["python"], c.L
    nupkg = L.downloads / pin["file"]
    c.note("下載中")
    fetch(pin["urls"], nupkg, pin["size"], pin["sha256"], lambda d: c.progress.bytes(d, pin["size"]), c.log)
    c.note("解壓縮中")
    staging = L.runtime / ".python.unpacking"
    rmtree(staging)
    extract_zip(nupkg, staging, lambda n: n[len("tools/"):] if n.startswith("tools/") else None, lambda d, t: c.progress.bytes(d, t))
    (staging / ".pin").write_text(pin["version"], "utf-8")
    rmtree(L.python)
    os.replace(lp(staging), lp(L.python))
    nupkg.unlink(missing_ok=True)


def check_node(c: Ctx) -> bool:
    return (c.L.node / "node.exe").is_file() and (c.L.node / "npm.cmd").is_file() and marker_is(c.L.node / ".pin", c.pins["node"]["version"])


def run_node(c: RunCtx) -> None:
    pin, L = c.pins["node"], c.L
    archive = L.downloads / pin["file"]
    c.note("下載中")
    fetch(pin["urls"], archive, pin["size"], pin["sha256"], lambda d: c.progress.bytes(d, pin["size"]), c.log)
    c.note("解壓縮中")
    staging = L.node.with_name("node.unpacking")
    rmtree(staging)
    top = f"node-{pin['version']}-win-x64/"
    extract_zip(archive, staging, lambda n: n[len(top):] if n.startswith(top) else None, lambda d, t: c.progress.bytes(d, t))
    (staging / ".pin").write_text(pin["version"], "utf-8")
    rmtree(L.node)
    L.node.parent.mkdir(parents=True, exist_ok=True)
    os.replace(lp(staging), lp(L.node))
    archive.unlink(missing_ok=True)


def _dist_info(c: Ctx, name: str, version: str) -> bool:
    return (c.L.python / "Lib" / "site-packages" / f"{name}-{version}.dist-info").is_dir()


def check_packages(c: Ctx) -> bool:
    torch = c.pins["packages"]["torch"]["version"]
    numpy = c.pins["packages"]["numpy"].split("==")[1]
    return _dist_info(c, "torch", torch) and _dist_info(c, "numpy", numpy)


def _import_torch(c: Ctx) -> bool:
    code = run_cmd([str(c.L.py), "-I", "-c", "import torch, numpy; print('TORCH', torch.__version__, numpy.__version__)"], c.log, env=c.env())
    return code == 0


def run_packages(c: RunCtx) -> None:
    pin = c.pins["packages"]
    torch = pin["torch"]
    wheel = c.L.downloads / torch["file"]
    c.note("下載中")
    fetch(torch["urls"], wheel, torch["size"], torch["sha256"], lambda d: c.progress.bytes(d, torch["size"]), c.log)
    c.note("安裝中")
    c.progress.bytes(torch["size"], torch["size"])
    pip = [str(c.L.py), "-m", "pip", "install", "--no-input", "--disable-pip-version-check", "--no-warn-script-location", "--progress-bar", "off"]
    for index in pin["indexes"]:
        if run_cmd(pip + [str(wheel), pin["numpy"], "--index-url", index], c.log, env=c.env()) == 0:
            break
    else:
        raise StepError("運算套件沒有裝成功：多半是連不上 Python 套件網站。確認網路後再開一次工具。")
    c.note("檢查中")
    if not _import_torch(c):
        # a PC without the Visual C++ runtime cannot load torch; the runtime DLLs also come as a pip package (no installer, no admin)
        c.log.line("torch 載不進來，補裝 Visual C++ 執行庫的套件再試一次")
        for index in pin["indexes"]:
            if run_cmd(pip + [pin["msvcRuntime"], "--index-url", index], c.log, env=c.env()) == 0:
                break
        if not _import_torch(c):
            raise StepError("運算套件裝好了，但這台電腦載不起來（詳細在記錄檔）。")
    run_cmd([str(c.L.py), "-m", "pip", "freeze"], c.log, env=c.env())
    wheel.unlink(missing_ok=True)


def check_source(c: Ctx) -> bool:
    previews = all((c.L.previews / d / "index.json").is_file() for d in ("track-previews", "vehicle-previews"))
    return marker_is(c.L.kart / ".source-commit", c.pins["trainer"]["commit"]) and (c.L.webclone / "setup_env.py").is_file() and previews


def run_source(c: RunCtx) -> None:
    pin, L = c.pins["trainer"], c.L
    archive = L.downloads / pin["file"]
    c.note("下載中")
    fetch(pin["urls"], archive, pin["size"], pin["sha256"], lambda d: c.progress.bytes(d, pin["size"]), c.log)
    c.note("解壓縮中")
    keep = tuple(pin["keep"])

    def pick(name: str) -> str | None:
        rel = name.split("/", 1)[1] if "/" in name else ""
        return rel if rel.startswith(keep) else None

    extract_zip(archive, L.runtime, pick, lambda d, t: c.progress.bytes(d, t))
    (L.kart / ".source-commit").write_text(pin["commit"], "utf-8")
    archive.unlink(missing_ok=True)


def check_client_deps(c: Ctx) -> bool:
    src = c.L.client_src
    return all((src / p).is_file() for p in ("node_modules/esbuild/package.json", "node_modules/vite/package.json", "esbuild-bench.mjs")) \
        and (c.L.webclone / "KartSim-src" / ".kartshare-upstream").is_file()


def run_client_deps(c: RunCtx) -> None:
    setup_env = webclone_module(c.L, "setup_env")
    setup_env.PROBLEMS.clear()
    c.note("安裝中")
    for name in ("upstream", "npm_packages", "placed"):
        getattr(setup_env, name)()
        if setup_env.PROBLEMS:
            raise StepError("遊戲物理程式的套件沒有裝成功：多半是連不上 npm 網站。確認網路後再開一次工具。")


def check_site(c: Ctx) -> bool:
    try:
        mirror = webclone_module(c.L, "mirror")
        state = mirror.load_state()
        refs = set(state.get("refs", [])) | set(mirror.REQUIRED_INDEXES) | {"/"}
        return bool(state.get("refs")) and all(mirror.ok(r) for r in refs)
    except Exception:
        return False


def run_site(c: RunCtx) -> None:
    c.note("下載中")
    for stage in ("sync", "binaries"):
        run_cmd([str(c.L.py), "-X", "utf8", "mirror.py", stage], c.log, cwd=c.L.webclone, env=c.env())
    if not check_site(c):
        raise StepError("遊戲網頁檔案沒有下載完：多半是連不上 kartweb.app。確認網路後再開一次工具，已經下載好的部分不會重來。")


def _manifest(c: Ctx) -> list[dict]:
    return json.loads(c.L.manifest.read_text("utf-8"))["files"]


def _on_disk(c: Ctx, files: list[dict]) -> int:
    got = 0
    for f in files:
        try:
            got += min((c.L.packs / f["name"]).stat().st_size, f["size"])
        except OSError:
            pass
    return got


def packs_on_disk(c: Ctx) -> bool:
    try:
        return all((c.L.packs / f["name"]).is_file() and (c.L.packs / f["name"]).stat().st_size == f["size"] for f in _manifest(c))
    except (OSError, ValueError, KeyError):
        return False


def mirror_ready(L: Layout) -> bool:
    """The tool's own physics finds the game's resources: the project's mirror folder has the resource list."""
    return (L.mirror / "__p3553" / "resources").is_file()


def link_mirror(L: Layout) -> bool:
    """Make the project's mirror folder a junction to the installed site (no copy, no admin rights). True when it made one.

    A release ships external/KartSim/mirror with one note in it, because the game's resources are never published, and
    kart-ai-lab's loader reads the resource list and the first track from that folder only. A mirror that already has the
    resource list (a developer's own download) is left as it is."""
    if mirror_ready(L):
        return False
    try:
        if os.path.isjunction(L.mirror):  # points at a site that is gone or was never finished
            os.rmdir(L.mirror)
        elif L.mirror.is_dir():
            others = [p.name for p in L.mirror.iterdir() if p.name != "README.txt"]
            if others:
                raise StepError("external\\KartSim\\mirror 裡有別的檔案，卻沒有遊戲的資源清單。把那個資料夾清空後再開一次工具。")
            (L.mirror / "README.txt").unlink(missing_ok=True)
            L.mirror.rmdir()
        L.mirror.parent.mkdir(parents=True, exist_ok=True)
        import _winapi
        _winapi.CreateJunction(str(L.site), str(L.mirror))
    except OSError as error:
        raise StepError("沒辦法把遊戲資源接到工具的資料夾（external\\KartSim\\mirror）。工具的資料夾要放在 NTFS 格式的硬碟上。") from error
    if not mirror_ready(L):
        raise StepError("遊戲資源接上了，但裡面沒有資源清單（詳細在記錄檔）。")
    return True


def check_packs(c: Ctx) -> bool:
    return packs_on_disk(c) and mirror_ready(c.L)


def _seed(c: Ctx, files: list[dict]) -> None:
    seed = os.environ.get("KARTSIM_INSTALL_SEED")
    if not seed:
        return
    big = sorted((f for f in files if f["size"] >= 100 << 20), key=lambda f: f["size"])
    real = {min(files, key=lambda f: f["size"])["name"], (big[0] if big else max(files, key=lambda f: f["size"]))["name"]}
    c.log.line(f"（檢查用）從 {seed} 複製資源包，這幾個一定從上游下載：{sorted(real)}")
    c.L.packs.mkdir(parents=True, exist_ok=True)
    for f in files:
        src, dst = Path(seed) / f["name"], c.L.packs / f["name"]
        if f["name"] in real or not src.is_file() or src.stat().st_size != f["size"]:
            continue
        if dst.is_file() and dst.stat().st_size == f["size"]:
            continue
        shutil.copyfile(src, dst)


def run_packs(c: RunCtx) -> None:
    files = _manifest(c)
    total = sum(f["size"] for f in files)
    fetch_py = c.L.webclone / "fetch_packs.py"
    text = fetch_py.read_text("utf-8")
    old = 'SOURCES = {"kartweb.app": SRC_KARTWEB, "GitHub LFS": SRC_LFS, "gh-proxy.com": "https://gh-proxy.com/" + SRC_LFS}'
    if old in text:  # the GitHub LFS source is billed to the KartSim author
        fetch_py.write_text(text.replace(old, 'SOURCES = {"kartweb.app": SRC_KARTWEB}  # installer: no GitHub LFS'), "utf-8")
    elif 'SOURCES = {"kartweb.app": SRC_KARTWEB}' not in text:
        raise StepError("上游的下載程式改了，安裝程式還要跟著改（fetch_packs.py 的來源那一行）。")
    c.note("下載中")
    _seed(c, files)
    stop = threading.Event()

    def watch() -> None:
        while not stop.wait(1):
            c.progress.bytes(_on_disk(c, files), total)

    threading.Thread(target=watch, daemon=True).start()
    try:
        code = run_cmd([str(c.L.py), "-X", "utf8", "fetch_packs.py"], c.log, cwd=c.L.webclone, env=c.env())
    finally:
        stop.set()
    c.progress.bytes(_on_disk(c, files), total)
    if not packs_on_disk(c):
        raise StepError("遊戲資源包還沒有下載完，多半是網路斷了。再開一次工具會接著下載，已經下載好的部分不會重來。" if code else "遊戲資源包有幾個大小不對，再開一次工具會重新下載那幾個。")
    if link_mirror(c.L):
        c.log.line(f"遊戲資源接到 {c.L.mirror}")


def _patch_key(c: Ctx) -> str:
    return c.pins["trainer"]["commit"][:12] + "-" + sha256_file(TRAINING / "tools" / "kt-repress-setup.py")[:16]


def check_patches(c: Ctx) -> bool:
    return marker_is(c.L.state / "patches.ok", _patch_key(c)) and (c.L.repress / "rl" / "train.py").is_file()


def run_patches(c: RunCtx) -> None:
    c.note("處理中")
    env = c.env()
    env["KT_BASELINE"] = str(c.L.runtime)
    cmd = [str(c.L.py), "-X", "utf8", str(TRAINING / "tools" / "kt-repress-setup.py")]
    if c.L.repress.exists():
        cmd.append("--refresh")
    if run_cmd(cmd, c.log, cwd=TRAINING, env=env) != 0:
        raise StepError("訓練器的補丁套不上去：上游的程式和補丁寫的版本不一樣（詳細在記錄檔）。")
    (c.L.state / "patches.ok").write_text(_patch_key(c), "utf-8")


def check_trial(c: Ctx) -> bool:
    return marker_is(c.L.state / "trial.ok", _patch_key(c))


def run_trial(c: RunCtx) -> None:
    c.note("檢查中")
    rl = c.L.repress / "rl"
    code = run_cmd([str(c.L.py), "-X", "utf8", "-c",
                    "import sys; sys.path.insert(0, sys.argv[1]); import train; print('TRACK', train.prepare('village_R01')[0])", str(rl)],
                   c.log, cwd=rl, env=c.env())
    if code != 0:
        raise StepError("全部裝好了，但試跑一次沒有通過（詳細在記錄檔）。")
    (c.L.state / "trial.ok").write_text(_patch_key(c), "utf-8")


ACTIONS: dict[str, tuple[Callable[[Ctx], bool], Callable[[RunCtx], None]]] = {
    "python": (check_python, run_python), "node": (check_node, run_node), "packages": (check_packages, run_packages),
    "source": (check_source, run_source), "client-deps": (check_client_deps, run_client_deps), "site": (check_site, run_site),
    "packs": (check_packs, run_packs), "patches": (check_patches, run_patches), "trial": (check_trial, run_trial),
}


def safe_check(step_id: str, c: Ctx) -> bool:
    try:
        return bool(ACTIONS[step_id][0](c))
    except Exception:
        return False


def make_plan(L: Layout, pins: dict) -> dict:
    c = Ctx(L, pins, Log(L.log_path))
    steps, download, disk = [], 0, 0
    for s in pins["steps"]:
        done = safe_check(s["id"], c)
        dl = s["download"]
        if s["id"] == "packs" and not done:
            try:
                files = _manifest(c)
                dl = sum(f["size"] for f in files) - _on_disk(c, files)
                disk_need = dl
            except (OSError, ValueError, KeyError):
                disk_need = s["disk"]
        else:
            disk_need = s["disk"]
        if not done:
            download += dl
            disk += disk_need
        steps.append({"id": s["id"], "label": s["label"], "download": s["download"], "disk": s["disk"], "done": done, "remaining": 0 if done else dl})
    anchor = L.runtime
    while not anchor.exists() and anchor != anchor.parent:
        anchor = anchor.parent
    free = shutil.disk_usage(anchor).free
    need = disk + (pins["marginBytes"] if disk else 0)
    return {"revision": pins["revision"], "steps": steps, "downloadBytes": download, "diskBytes": need, "diskFree": free,
            "enough": free >= need, "missingBytes": max(0, need - free), "complete": L.complete_path.is_file() and marker_is_rev(L, pins)}


def marker_is_rev(L: Layout, pins: dict) -> bool:
    try:
        return json.loads(L.complete_path.read_text("utf-8")).get("revision") == pins["revision"]
    except (OSError, ValueError):
        return False


def sentence_for(error: BaseException, label: str) -> str:
    if isinstance(error, StepError):
        return str(error)
    if isinstance(error, OSError) and error.errno == 28:
        return "硬碟空間不夠了。清出空間後再開一次工具，已經做好的部分不會重來。"
    if isinstance(error, (urllib.error.URLError, http.client.HTTPException, TimeoutError, ConnectionError)):
        return "網路連不上或中途斷了。確認網路後再開一次工具，已經下載好的部分不會重來。"
    if isinstance(error, zipfile.BadZipFile):
        return f"「{label}」下載到的檔案壞了，已經刪掉。再開一次工具會重新下載。"
    return f"「{label}」沒有成功（{type(error).__name__}）。詳細在記錄檔。"


def run_all(L: Layout, pins: dict, log: Log, progress: Progress) -> None:
    c = RunCtx(L, pins, log, progress)
    os.environ.update(c.env())
    plan = make_plan(L, pins)
    log.line(f"安裝開始：版本 {pins['revision']}，還要下載 {gb(plan['downloadBytes'])}，需要磁碟 {gb(plan['diskBytes'])}，剩 {gb(plan['diskFree'])}")
    log.line(f"Windows {sys.getwindowsversion() if os.name == 'nt' else ''}；Python {sys.version.split()[0]}；{L.runtime}")
    if not plan["enough"]:
        raise StepError(f"硬碟空間不夠：還需要約 {gb(plan['diskBytes'])}，現在剩 {gb(plan['diskFree'])}，還差約 {gb(plan['missingBytes'])}。")
    labels = {s["id"]: s["label"] for s in pins["steps"]}
    for s in pins["steps"]:
        if safe_check(s["id"], c):
            log.line(f"== {s['id']}：已完成，略過")
            continue
        progress.set(step=s["id"], note="", stepDone=0, stepTotal=s["download"])
        log.line(f"== {s['id']}：開始（{labels[s['id']]}）")
        began = time.time()
        ACTIONS[s["id"]][1](c)
        if not safe_check(s["id"], c):
            raise StepError(f"「{labels[s['id']]}」做完了，但檢查沒有通過（詳細在記錄檔）。")
        log.line(f"== {s['id']}：完成，用了 {time.time() - began:.0f} 秒")
    L.complete_path.write_text(json.dumps({"revision": pins["revision"], "finishedAt": time.time()}), "utf-8")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=("run", "plan"))
    ap.add_argument("--runtime", default=str(TRAINING / "runtime"))
    args = ap.parse_args()
    L, pins = Layout(Path(args.runtime).resolve()), load_pins()
    if args.command == "plan":
        L.state.mkdir(parents=True, exist_ok=True)
        print(json.dumps(make_plan(L, pins), ensure_ascii=False))
        return 0
    L.state.mkdir(parents=True, exist_ok=True)
    lock = open(L.state / "install.lock", "a+b")
    if os.name == "nt":
        import msvcrt
        try:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)  # released by the OS when this process ends, however it ends
        except OSError:
            print("another install is running")
            return 3
    log = Log(L.log_path)
    progress = Progress(L.progress_path, pins["revision"], L.log_path)
    real_out, real_err = sys.stdout, sys.stderr
    sys.stdout = sys.stderr = log
    current = {"label": "安裝"}
    try:
        try:
            run_all(L, pins, log, progress)
        except BaseException as error:
            step = progress.data.get("step")
            label = next((s["label"] for s in pins["steps"] if s["id"] == step), current["label"])
            log.line("!! 失敗：\n" + traceback.format_exc())
            progress.set(phase="failed", error=sentence_for(error, label))
            return 1
        progress.set(phase="done", step=None, note="", error=None)
        return 0
    finally:
        sys.stdout, sys.stderr = real_out, real_err
        progress.stop.set()


if __name__ == "__main__":
    sys.exit(main())
