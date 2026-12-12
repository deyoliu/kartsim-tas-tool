import hashlib
import http.server
import json
import os
import sys
import threading
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "install"))
import install  # noqa: E402

PAYLOAD = bytes(range(256)) * 4096
SHA = hashlib.sha256(PAYLOAD).hexdigest()


class Server:

    def __init__(self, cut_first=False, ranges=True, body=PAYLOAD):
        self.requests, outer = [], self
        self.cut_first, self.ranges, self.body = cut_first, ranges, body

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                start = 0
                header = self.headers.get("Range")
                outer.requests.append(header)
                if header and outer.ranges:
                    start = int(header.split("=")[1].rstrip("-"))
                data = outer.body[start:]
                self.send_response(206 if start else 200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if outer.cut_first and len(outer.requests) == 1:
                    self.wfile.write(data[: len(data) // 2])
                    self.wfile.flush()
                    self.connection.close()
                    return
                self.wfile.write(data)

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.httpd.server_address[1]}/file"

    def close(self):
        self.httpd.shutdown()


@pytest.fixture
def log(tmp_path):
    return install.Log(tmp_path / "install.log")


def test_a_dropped_connection_resumes_from_the_part_file(tmp_path, log):
    server = Server(cut_first=True)
    try:
        seen = []
        install.fetch([server.url], tmp_path / "f.bin", len(PAYLOAD), SHA, seen.append, log)
    finally:
        server.close()
    assert (tmp_path / "f.bin").read_bytes() == PAYLOAD
    assert not (tmp_path / "f.bin.part").exists()
    assert server.requests[0] is None and server.requests[1] == f"bytes={len(PAYLOAD) // 2}-"


def test_a_server_without_range_starts_again(tmp_path, log):
    server = Server(cut_first=True, ranges=False)
    try:
        install.fetch([server.url], tmp_path / "f.bin", len(PAYLOAD), SHA, lambda d: None, log)
    finally:
        server.close()
    assert (tmp_path / "f.bin").read_bytes() == PAYLOAD


def test_a_finished_download_is_not_fetched_again(tmp_path, log):
    (tmp_path / "f.bin").write_bytes(PAYLOAD)
    install.fetch(["http://127.0.0.1:1/never"], tmp_path / "f.bin", len(PAYLOAD), SHA, lambda d: None, log)


def test_wrong_content_tries_the_next_source_and_never_keeps_the_file(tmp_path, log):
    bad, good = Server(body=PAYLOAD[::-1]), Server()
    try:
        install.fetch([bad.url, good.url], tmp_path / "f.bin", len(PAYLOAD), SHA, lambda d: None, log)
        assert (tmp_path / "f.bin").read_bytes() == PAYLOAD
        with pytest.raises(install.StepError):
            install.fetch([bad.url], tmp_path / "g.bin", len(PAYLOAD), SHA, lambda d: None, log)
        assert not (tmp_path / "g.bin").exists() and not (tmp_path / "g.bin.part").exists()
    finally:
        bad.close()
        good.close()


def test_unpacking_refuses_a_path_that_leaves_the_folder(tmp_path):
    archive = tmp_path / "evil.zip"
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("top/../../escape.txt", "x")
    with pytest.raises(install.StepError):
        install.extract_zip(archive, tmp_path / "out", lambda n: n, lambda d, t: None)
    assert not (tmp_path / "escape.txt").exists()


def test_unpacking_strips_the_top_folder_and_skips_the_rest(tmp_path):
    archive = tmp_path / "a.zip"
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("top/client/a.txt", "a")
        z.writestr("top/server-go/big.bin", "b")
    install.extract_zip(archive, tmp_path / "out", lambda n: n.split("/", 1)[1] if n.split("/", 1)[1].startswith("client/") else None, lambda d, t: None)
    assert (tmp_path / "out/client/a.txt").read_text() == "a" and not (tmp_path / "out/server-go").exists()


def test_the_plan_of_an_empty_folder_lists_every_step_and_adds_the_margin(tmp_path):
    pins = install.load_pins()
    plan = install.make_plan(install.Layout(tmp_path / "runtime"), pins)
    assert [s["id"] for s in plan["steps"]] == [s["id"] for s in pins["steps"]] == list(install.ACTIONS)
    assert not any(s["done"] for s in plan["steps"]) and not plan["complete"]
    assert plan["downloadBytes"] == sum(s["download"] for s in pins["steps"])
    assert plan["diskBytes"] == sum(s["disk"] for s in pins["steps"]) + pins["marginBytes"]
    assert plan["enough"] == (plan["diskFree"] >= plan["diskBytes"])


def test_python_is_done_only_with_the_pinned_version_marker(tmp_path):
    pins = install.load_pins()
    layout = install.Layout(tmp_path)
    ctx = install.Ctx(layout, pins, install.Log(layout.log_path))
    layout.py.parent.mkdir(parents=True)
    layout.py.write_bytes(b"")
    assert not install.check_python(ctx)
    (layout.python / ".pin").write_text("0.0.0")
    assert not install.check_python(ctx)
    (layout.python / ".pin").write_text(pins["python"]["version"])
    assert install.check_python(ctx)


def test_the_pack_step_counts_what_is_already_on_disk(tmp_path):
    pins = install.load_pins()
    layout = install.Layout(tmp_path)
    layout.manifest.parent.mkdir(parents=True)
    layout.manifest.write_text(json.dumps({"files": [{"name": "a.rho", "size": 100, "sha256": "x"}, {"name": "b.rho", "size": 300, "sha256": "y"}]}))
    layout.packs.mkdir(parents=True)
    (layout.packs / "a.rho").write_bytes(b"x" * 100)
    (layout.packs / "b.rho").write_bytes(b"x" * 50)
    plan = install.make_plan(layout, pins)
    packs = next(s for s in plan["steps"] if s["id"] == "packs")
    assert not packs["done"] and packs["remaining"] == 250


def test_an_upstream_module_unpacked_after_a_failed_look_is_found(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "path", list(sys.path))
    layout = install.Layout(tmp_path)
    with pytest.raises(ModuleNotFoundError):
        install.webclone_module(layout, "unpacked_later")
    layout.webclone.mkdir(parents=True)
    (layout.webclone / "unpacked_later.py").write_text("VALUE = 7\n")
    monkeypatch.delitem(sys.modules, "unpacked_later", raising=False)
    assert install.webclone_module(layout, "unpacked_later").VALUE == 7


def test_the_source_step_is_done_only_with_the_marker_and_the_picture_folders(tmp_path):
    pins = install.load_pins()
    layout = install.Layout(tmp_path)
    ctx = install.Ctx(layout, pins, install.Log(layout.log_path))
    layout.webclone.mkdir(parents=True)
    (layout.webclone / "setup_env.py").write_text("")
    (layout.kart / ".source-commit").write_text(pins["trainer"]["commit"])
    assert not install.check_source(ctx)  # the tool's track cards and kart cards come out of the same archive
    for folder in ("track-previews", "vehicle-previews"):
        (layout.previews / folder).mkdir(parents=True)
        (layout.previews / folder / "index.json").write_text("{}")
    assert install.check_source(ctx)
    keep = tuple(pins["trainer"]["keep"])
    assert "server-go/admin-ui/src/assets/vehicle-previews/0004.webp".startswith(keep)
    assert not "server-go/main.go".startswith(keep)


def release_layout(tmp_path):
    """A project as a release unpacks it (a mirror folder with one note) next to a site the install has filled."""
    layout = install.Layout(tmp_path / "runtime", project=tmp_path / "project")
    (layout.site / "__p3553").mkdir(parents=True)
    (layout.site / "__p3553" / "resources").write_text("{}")
    layout.mirror.mkdir(parents=True)
    (layout.mirror / "README.txt").write_text("note")
    return layout


def test_the_mirror_of_a_release_becomes_a_link_to_the_installed_site(tmp_path):
    layout = release_layout(tmp_path)
    assert not install.mirror_ready(layout)
    assert install.link_mirror(layout)
    assert install.mirror_ready(layout) and os.path.isjunction(layout.mirror)
    assert (layout.site / "__p3553" / "resources").is_file()  # the site itself is untouched
    assert not install.link_mirror(layout)  # a second run finds it done


def test_a_mirror_with_its_own_resources_is_left_alone(tmp_path):
    layout = release_layout(tmp_path)
    (layout.mirror / "__p3553").mkdir()
    (layout.mirror / "__p3553" / "resources").write_text("own")
    assert not install.link_mirror(layout)
    assert not os.path.isjunction(layout.mirror) and (layout.mirror / "README.txt").is_file()


def test_a_link_to_a_site_without_the_resource_list_is_reported(tmp_path):
    layout = release_layout(tmp_path)
    install.link_mirror(layout)
    (layout.site / "__p3553" / "resources").unlink()
    with pytest.raises(install.StepError):
        install.link_mirror(layout)
    assert os.path.isjunction(layout.mirror)  # made again, so it works as soon as the site is whole
    (layout.site / "__p3553" / "resources").write_text("{}")
    assert install.mirror_ready(layout)


def test_a_mirror_with_other_files_and_no_resource_list_is_refused(tmp_path):
    layout = release_layout(tmp_path)
    (layout.mirror / "something.rho").write_bytes(b"x")
    with pytest.raises(install.StepError):
        install.link_mirror(layout)
    assert (layout.mirror / "something.rho").is_file()
