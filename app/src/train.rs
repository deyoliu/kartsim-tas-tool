//! The training service as the page sees it (issue #21): /api/train/* is forwarded to training/service.py on 127.0.0.1.
//!
//! The service is this computer's own (training/AGENTS.md「訓練服務」); the tool shows and controls nothing else. When
//! nothing answers and training/.venv has its Python, the tool starts the service once, hidden and detached, and
//! retries for a few seconds. Without a venv (or when the service does not come up) GET /api/train/state is answered
//! here with `installed: false` and the catalog from training/catalog.json, so the page can say this computer cannot
//! train yet. tools/tas-train-proxy.mjs does the same for the dev server.
//!
//! Environment (checks and tests): KARTSIM_TRAIN_PORT (default 8805), KARTSIM_TRAIN_ROOT (the service's --root when the
//! tool starts it), KARTSIM_TRAIN_PYTHON (default training/.venv/Scripts/python.exe).
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::install::Install;

const DEFAULT_PORT: u16 = 8805;
/// How long a request waits for a service the tool has just started.
const STARTUP_WAIT: Duration = Duration::from_secs(12);
/// After a start that did not bring the service up, the tool does not try again for this long.
const RETRY_AFTER: Duration = Duration::from_secs(60);

pub struct Train {
    project: PathBuf,
    port: u16,
    python: Option<PathBuf>,
    install: Option<Arc<Install>>,
    root: Option<String>,
    /// when the tool last gave up on starting the service (so a poll every few seconds does not wait again each time)
    gave_up: Mutex<Option<Instant>>,
    /// one request at a time starts the service
    starting: Mutex<()>,
}

impl Train {
    pub fn new(project: &Path) -> Train {
        let env = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
        Train {
            project: project.to_path_buf(),
            port: env("KARTSIM_TRAIN_PORT").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_PORT),
            python: env("KARTSIM_TRAIN_PYTHON").map(PathBuf::from),
            install: Install::new(project),
            root: env("KARTSIM_TRAIN_ROOT"),
            gave_up: Mutex::new(None),
            starting: Mutex::new(()),
        }
    }

    /// One HTTP/1.0 exchange with the service; it closes the connection after each answer.
    fn raw(&self, method: &str, target: &str, body: &[u8]) -> io::Result<(u16, Vec<u8>)> {
        let address = SocketAddr::from(([127, 0, 0, 1], self.port));
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
        stream.set_read_timeout(Some(Duration::from_secs(30)))?;
        let head = format!("{method} {target} HTTP/1.0\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", self.port, body.len());
        stream.write_all(head.as_bytes())?;
        stream.write_all(body)?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw)?;
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "not an HTTP answer"))?;
        let status = String::from_utf8_lossy(&raw[..split]).split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(502);
        Ok((status, raw.split_off(split + 4)))
    }

    fn python(&self) -> PathBuf {
        let venv = self.project.join("training/.venv/Scripts/python.exe");
        match (&self.python, &self.install) {
            (Some(p), _) => p.clone(),
            (None, Some(install)) if !venv.is_file() => install.python(),
            _ => venv,
        }
    }

    fn can_start(&self) -> bool {
        self.python().is_file() && self.project.join("training/service.py").is_file() && self.install.as_ref().is_none_or(|i| i.complete())
    }

    /// `service.py start`: it starts `serve` hidden and detached and returns.
    fn start_service(&self) {
        let mut command = std::process::Command::new(self.python());
        command.arg(self.project.join("training/service.py")).arg("start").arg("--port").arg(self.port.to_string());
        if let Some(root) = &self.root { command.arg("--root").arg(root); }
        let _ = command.current_dir(self.project.join("training")).creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
    }

    /// The service's answer, starting it first when nothing answers and this computer can. None: it is not there.
    fn call(&self, method: &str, target: &str, body: &[u8]) -> Result<(u16, Vec<u8>), io::Error> {
        let first = self.raw(method, target, body);
        let Err(down) = first else { return first };
        if down.kind() != io::ErrorKind::ConnectionRefused && down.kind() != io::ErrorKind::TimedOut { return Err(down); }
        if !self.can_start() { return Err(down); }
        let _one_at_a_time = self.starting.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(done) = self.raw(method, target, body) { return Ok(done); } // another request brought it up while this one waited
        if self.gave_up.lock().ok().and_then(|g| *g).is_some_and(|at| at.elapsed() < RETRY_AFTER) { return Err(down); }
        self.start_service();
        let until = Instant::now() + STARTUP_WAIT;
        while Instant::now() < until {
            std::thread::sleep(Duration::from_millis(400));
            if let Ok(done) = self.raw(method, target, body) { return Ok(done); }
        }
        if let Ok(mut g) = self.gave_up.lock() { *g = Some(Instant::now()); }
        Err(down)
    }

    /// What GET /api/train/state says when there is no service: this computer cannot train yet.
    fn offline_state(&self) -> Value {
        let catalog = std::fs::read_to_string(self.project.join("training/catalog.json")).ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or_else(|| json!({}));
        let install = self.install.as_ref().filter(|i| !i.complete()).map(|i| i.state());
        json!({
            "installed": false, "missing": ["service"], "offline": true, "install": install,
            "settings": { "cpu": "half", "onClose": "ask" },
            "catalog": offline_catalog(&catalog),
            "combos": [], "active": null,
            "machine": { "cpuPercent": 0, "memoryUsedMb": 0, "memoryTotalMb": 0, "logicalCores": 0 },
        })
    }

    /// Answers one /api/train/* request of the page.
    pub fn serve(&self, mut req: tiny_http::Request, page_port: u16) {
        let post = req.method() == &tiny_http::Method::Post;
        let target = req.url().to_owned();
        let path = target.split('?').next().unwrap_or("");
        if !path.starts_with("/api/train/") || target.bytes().any(|b| b <= b' ' || b == 0x7f) {
            return drop(req.respond(crate::text(404, "not found")));
        }
        let mut body = Vec::new();
        if post {
            // a POST may only come from the page itself: another site's form could otherwise stop or start the training
            if !crate::same_origin(&req, page_port) {
                return drop(req.respond(crate::text(403, "same origin only")));
            }
            if req.as_reader().take(64 * 1024).read_to_end(&mut body).is_err() { return drop(req.respond(crate::text(400, "讀不到請求內容"))); }
        }
        if let Some(install) = &self.install {
            if post && path == "/api/train/install/start" {
                let (status, answer) = match Install::start(install) {
                    Ok(()) => (200, self.offline_state()),
                    Err(sentence) => (409, json!({ "error": sentence })),
                };
                let response = tiny_http::Response::from_data(answer.to_string().into_bytes()).with_status_code(status)
                    .with_header(crate::header("Content-Type", "application/json; charset=utf-8")).with_header(crate::header("Cache-Control", "no-store"));
                return drop(req.respond(response));
            }
            if !post && path == "/api/train/state" { Install::auto_resume(install); }
        }
        let (status, answer) = match self.call(if post { "POST" } else { "GET" }, &target, &body) {
            Ok(done) => done,
            Err(_) if !post && path == "/api/train/state" => (200, self.offline_state().to_string().into_bytes()),
            Err(_) => (503, json!({ "error": "這台電腦的訓練服務沒有開，還不能訓練" }).to_string().into_bytes()),
        };
        let response = tiny_http::Response::from_data(answer).with_status_code(status)
            .with_header(crate::header("Content-Type", "application/json; charset=utf-8")).with_header(crate::header("Cache-Control", "no-store"));
        let _ = req.respond(response);
    }

    /// The window is closing. A training that runs on this computer goes on, stops, or is asked about, by the
    /// service's `onClose` setting. The test mode (KARTSIM_TAS_TEST) never shows the dialog and keeps the training.
    pub fn closing(&self, test: bool) {
        let Ok((200, body)) = self.raw("GET", "/api/train/state", &[]) else { return };
        let Ok(state) = serde_json::from_slice::<Value>(&body) else { return };
        let active = &state["active"];
        if !matches!(active["status"].as_str(), Some("starting" | "running")) { return; }
        let stop = match state["settings"]["onClose"].as_str() {
            Some("stop") => true,
            Some("continue") => false,
            _ if test => false,
            _ => {
                let name = |list: &str, key: &str, id: &Value| state["catalog"][list].as_array().and_then(|l| l.iter().find(|i| &i["id"] == id))
                    .and_then(|i| i[key].as_str().map(str::to_owned)).unwrap_or_else(|| id.to_string());
                let what = format!("{} · {}", name("tracks", "name", &active["track"]), name("karts", "name", &active["kart"]));
                rfd::MessageDialog::new().set_title(crate::TITLE).set_level(rfd::MessageLevel::Info).set_buttons(rfd::MessageButtons::YesNo)
                    .set_description(format!("這台電腦正在練「{what}」。關掉視窗後要在背景繼續練嗎？")).show() != rfd::MessageDialogResult::Yes
            }
        };
        if stop { let _ = self.raw("POST", "/api/train/stop", b"{}"); }
    }

    /// The trainer's folder: training/trainer.json's "root", else training/runtime (where the install of #23 puts everything).
    pub fn trainer_root(project: &Path) -> PathBuf {
        std::fs::read_to_string(project.join("training/trainer.json")).ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v["root"].as_str().map(PathBuf::from))
            .unwrap_or_else(|| project.join("training/runtime"))
    }

    /// The game's containers the trainer has and the tool's mirror may lack: <trainer root>/kart-train/webclone/site (training/trainer.json).
    pub fn trainer_site(project: &Path) -> PathBuf {
        Self::trainer_root(project).join("kart-train/webclone/site")
    }
}

/// The catalog of the page's menu from the rows of training/catalog.json: what Catalog.to_json (training/kt_service/model.py) answers.
/// training/tests/offline-catalog-cases.json keeps the three copies (this, that and tools/tas-train-proxy.mjs offlineCatalog) equal.
fn offline_catalog(catalog: &Value) -> Value {
    let rows = |kind: &str| -> Vec<Value> {
        catalog[kind].as_array().map(|a| a.iter().filter(|r| r["status"] != "excluded").cloned().collect()).unwrap_or_default()
    };
    let (tracks, karts) = (rows("tracks"), rows("karts"));
    let themes: serde_json::Map<String, Value> = tracks.iter().map(|t| (t["theme"].as_str().unwrap_or("").to_owned(), json!(t["themeTitle"].as_str().unwrap_or("")))).collect();
    let track_view: Vec<Value> = tracks.iter().map(|t| json!({
        "id": t["id"], "name": t["name"], "laps": t["laps"].as_i64().unwrap_or(2), "theme": t["theme"].as_str().unwrap_or(""),
        "type": t["type"].as_str().unwrap_or("speed"), "status": t["status"].as_str().unwrap_or("unverified"), "note": t["pending"]["text"] })).collect();
    let kart_view: Vec<Value> = karts.iter().map(|k| json!({ "id": k["id"], "name": k["name"], "status": k["status"].as_str().unwrap_or("unverified"), "note": k["pending"]["text"] })).collect();
    json!({ "themes": themes, "tracks": track_view, "karts": kart_view })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_offline_catalog_is_the_menu_the_training_service_answers() {
        let cases: Value = serde_json::from_str(include_str!("../../training/tests/offline-catalog-cases.json")).unwrap();
        assert_eq!(offline_catalog(&cases["table"]), cases["view"]);
    }
}
