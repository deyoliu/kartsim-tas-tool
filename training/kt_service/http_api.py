"""The service's HTTP face: 127.0.0.1 only, JSON in and out. Anything that is not the loopback host or a loopback page's POST is refused."""
from __future__ import annotations

import json
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .core import Core, ServiceError

LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "[::1]")
MAX_BODY = 64 * 1024


class ExclusiveServer(ThreadingHTTPServer):
    """On Windows a plain listening socket may share a port with another one; this one may not (a second service must fail to bind)."""
    allow_reuse_address = False

    def server_bind(self):
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def make_server(core: Core, port: int) -> ThreadingHTTPServer:
    allowed_hosts = {f"{h}:{port}" for h in LOOPBACK_HOSTS}

    def loopback_origin(origin: str) -> bool:
        parsed = urlparse(origin)
        return parsed.scheme in ("http", "https") and parsed.hostname in ("127.0.0.1", "localhost", "::1")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):  # no per-request console output
            pass

        def _reply(self, status: int, body) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")  # a refused request leaves its body unread: no keep-alive
            self.end_headers()
            self.close_connection = True
            self.wfile.write(data)

        def _guard(self, post: bool) -> bool:
            if self.headers.get("Host") not in allowed_hosts:
                self._reply(403, {"error": "不接受這個來源"})
                return False
            origin = self.headers.get("Origin")
            if post and origin is not None and not loopback_origin(origin):
                self._reply(403, {"error": "不接受這個來源"})
                return False
            return True

        def _body(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                raise ServiceError(400, "內容太大")
            if length == 0:
                return {}
            try:
                data = json.loads(self.rfile.read(length).decode("utf-8"))
            except ValueError:
                raise ServiceError(400, "內容不是 JSON")
            if not isinstance(data, dict):
                raise ServiceError(400, "內容要是 JSON 物件")
            return data

        def _handle(self, post: bool) -> None:
            if not self._guard(post):
                return
            url = urlparse(self.path)
            query = {k: v[0] for k, v in parse_qs(url.query).items()}
            try:
                self._reply(200, route(core, post, url.path, query, self._body() if post else {}))
            except ServiceError as error:
                self._reply(error.status, {"error": error.message})
            except Exception:
                core.log(f"request {url.path} failed")
                self._reply(500, {"error": "服務出了問題"})

        def do_GET(self):
            self._handle(False)

        def do_POST(self):
            self._handle(True)

    return ExclusiveServer(("127.0.0.1", port), Handler)


def _combo(query: dict) -> tuple[str, int]:
    kart = query.get("kart", "")
    if "track" not in query or not kart.lstrip("-").isdigit():
        raise ServiceError(400, "要給 track 和 kart")
    return query["track"], int(kart)


def route(core: Core, post: bool, path: str, query: dict, body: dict):
    if not post and path == "/api/train/state":
        return core.state()
    if not post and path == "/api/train/branches":
        track, kart = _combo(query)
        return core.branches(track, kart)
    if not post and path == "/api/train/best":
        track, kart = _combo(query)
        branch = query.get("branch")
        if branch is None:
            found = core.store.default_branch(track, kart)
            branch = found.id if found else ""
        result = core.best_race(track, kart, branch) if branch else None
        if result is None:
            raise ServiceError(404, "這個分支還沒有最佳成績")
        return result
    if not post and path == "/api/train/rewards":
        track, kart = _combo(query)
        return core.reward_items(track, kart, query.get("branch"))
    if post and path == "/api/train/rewards/apply":
        core.apply_rewards(body.get("track", ""), body.get("kart"), body.get("branch"), body.get("name"), body.get("values"))
        return core.state()
    if post and path == "/api/train/branches/delete":
        core.delete_branches(body.get("track", ""), body.get("kart"), body.get("branches"))
        return core.state()
    if post and path == "/api/train/start":
        core.start(body.get("track", ""), body.get("kart"), body.get("branch"))
        return core.state()
    if post and path == "/api/train/stop":
        core.stop()
        return core.state()
    if post and path == "/api/train/settings":
        core.set_settings(body)
        return core.state()
    if post and path == "/api/train/quit":
        core.quit()
        return {"ok": True}
    raise ServiceError(404, "沒有這個網址")
