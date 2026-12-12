// The TAS tool as one exe (issue #8): a WebView2 window on a server inside this process, with no Node.
//
// The server listens on 127.0.0.1 only and answers these kinds of path:
//   the TAS page itself      tas/dist, embedded at build time (build-exe.ps1 builds it first)
//   /api/...                 the race thread (race.rs: race, edits, telemetry, map, export; jobs.rs: bruteforce and
//                            auto-advance) on the Rust core (kart-core), and /api/download, a file of runs/tas
//   /api/upstream/...        the upstream KartSim account sealed on this computer, and the upload of a run to its AI board (upstream/)
//   /api/cards...            the game's track cards and garage kart cards for the pickers (cards.rs), when KartSim's
//                            captured pictures are in <folder>/external/KartSim/server-go
//   /__p3553/resources, /__p3553/archive-index   the game's manifest and index, cut to the containers on disk (resources.rs)
//   everything else          the game's resources from <folder>/external/KartSim/mirror on disk
//                            (copyrighted: never bundled)
// <folder> is the project folder (external/KartSim and kart-core/data/vehicles.json). The exe looks for it in the folder
// it remembers, then in the folders above itself, and asks with a folder picker when neither has it.
// KARTSIM_TAS_TEST=<dir> is for tools/tas-bench.mjs: the window opens off screen, unfocused and out of the
// taskbar so a measurement never covers the owner's work, and WebView2 keeps its data in <dir>.
// KARTSIM_TAS_PORT=<port> is for a long verification run: it listens there instead of 8792, so the tool the owner opens
// meanwhile keeps its own port and with it what its page stored. KARTSIM_TAS_HIDDEN (with KARTSIM_TAS_TEST) shows no window
// at all, for a run that only needs the server: an off-screen window is still in Alt+Tab, and the owner closes it.
#![windows_subsystem = "windows"]

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::os::windows::process::CommandExt;
use std::sync::Arc;
use std::thread;

mod cards;
mod install;
mod jobs;
mod race;
mod resources;
mod train;
mod upstream;
use serde_json::{json, Value};

use include_dir::{Dir, include_dir};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::WindowBuilder;
use wry::{WebContext, WebViewBuilder};

static PAGE: Dir = include_dir!("$CARGO_MANIFEST_DIR/../tas/dist");

const TITLE: &str = "KartSim TAS 工具";

fn app_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("kartsim-tas")
}

fn is_project(dir: &Path) -> bool {
    dir.join("external/KartSim/mirror").is_dir() && dir.join("kart-core/data/vehicles.json").is_file()
}

fn find_project() -> Option<PathBuf> {
    let remembered = app_dir().join("folder.txt");
    let remember = |dir: &Path| {
        let _ = fs::create_dir_all(app_dir());
        let _ = fs::write(&remembered, dir.to_string_lossy().as_bytes());
    };
    if let Ok(text) = fs::read_to_string(&remembered) {
        let dir = PathBuf::from(text.trim());
        if is_project(&dir) {
            return Some(dir);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.ancestors().skip(1).find(|d| is_project(d)) {
            remember(dir);
            return Some(dir.to_path_buf());
        }
    }
    loop {
        let dir = rfd::FileDialog::new()
            .set_title("選 TAS 工具的資料夾（裡面有 external\\KartSim 和 kart-core）")
            .pick_folder()?;
        if is_project(&dir) {
            remember(&dir);
            return Some(dir);
        }
        rfd::MessageDialog::new()
            .set_title(TITLE)
            .set_level(rfd::MessageLevel::Warning)
            .set_description(format!(
                "{} 裡找不到 external\\KartSim\\mirror 和 kart-core\\data\\vehicles.json。請選專案資料夾。",
                dir.display()
            ))
            .show();
    }
}

fn fail(message: &str) -> ! {
    rfd::MessageDialog::new().set_title(TITLE).set_level(rfd::MessageLevel::Error).set_description(message).show();
    std::process::exit(1);
}

fn header(name: &str, value: &str) -> tiny_http::Header {
    tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("ascii header")
}

fn text(status: u16, body: &str) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    tiny_http::Response::from_string(body).with_status_code(status).with_header(header("Content-Type", "text/plain; charset=utf-8"))
}

fn content_type(path: &str) -> String {
    match path.rsplit('.').next() {
        Some("js" | "mjs") => "text/javascript".into(),
        Some("html") => "text/html; charset=utf-8".into(),
        _ => mime_guess::from_path(path).first_or_octet_stream().to_string(),
    }
}

/// A request that may change something comes from the page itself (a form of another site would send its own Origin).
fn same_origin(req: &tiny_http::Request, page_port: u16) -> bool {
    let origin = req.headers().iter().find(|h| h.field.equiv("Origin")).map(|h| h.value.as_str().to_owned());
    origin.is_none_or(|o| o == format!("http://127.0.0.1:{page_port}") || o == format!("http://localhost:{page_port}"))
}

fn json_response(status: u16, body: &Value) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    tiny_http::Response::from_string(body.to_string()).with_status_code(status)
        .with_header(header("Content-Type", "application/json")).with_header(header("Cache-Control", "no-store"))
}

/// An /api route, answered by the race thread (race.rs) on the Rust core.
fn serve_race(mut req: tiny_http::Request, route: &str, races: &race::Races) {
    let body = if req.method() == &tiny_http::Method::Post {
        let mut bytes = Vec::new();
        if req.as_reader().read_to_end(&mut bytes).is_err() { return drop(req.respond(text(400, "讀不到請求內容"))); }
        if bytes.is_empty() { json!({}) } else {
            match serde_json::from_slice(&bytes) { Ok(v) => v, Err(_) => return drop(req.respond(json_response(400, &json!({ "error": "bad JSON" })))) }
        }
    } else {
        let query = req.url().split_once('?').map_or("", |(_, q)| q);
        Value::Object(query.split('&').filter_map(|kv| kv.split_once('=')).map(|(k, v)| (k.to_owned(), json!(v))).collect())
    };
    let answer = race::ask(races, route, body);
    let response = match answer {
        Ok(v) => json_response(200, &v),
        Err(e) if e.starts_with(race::NO_ROUTE) => json_response(404, &json!({ "error": e })), // e.g. the game's /api/vehicle-settings
        Err(e) => json_response(400, &json!({ "error": e })),
    };
    let _ = req.respond(response.with_header(header("X-Kartsim-Core", "rust")));
}

fn game_roots(project: &Path) -> Vec<PathBuf> {
    let mut roots = vec![project.join("external/KartSim/mirror")];
    let site = train::Train::trainer_site(project);
    if site.is_dir() { roots.push(site); }
    roots
}

fn serve_file(req: tiny_http::Request, roots: &[PathBuf]) {
    let path = req.url().split(['?', '#']).next().unwrap_or("/");
    let path = if path == "/" { "/index.html" } else { path };
    let relative = path.trim_start_matches('/');
    // A drive (`/C:/...`) or a backslash would let the join leave the mirror folder.
    if relative.split('/').any(|part| part == "..") || relative.contains([':', '\\']) {
        return drop(req.respond(text(400, "bad path")));
    }
    if let Some(file) = PAGE.get_file(relative) {
        let response = tiny_http::Response::from_data(file.contents()).with_header(header("Content-Type", &content_type(relative)));
        return drop(req.respond(response));
    }
    // The mirror first, the trainer's site second; a Git LFS pointer is not a file.
    let found = roots.iter().map(|r| r.join(relative)).find(|p| p.is_file() && !resources::is_pointer(p));
    match found.and_then(|p| File::open(p).ok()) {
        Some(f) => {
            let response = tiny_http::Response::from_file(f).with_header(header("Content-Type", &content_type(relative)));
            let _ = req.respond(response);
        }
        None => drop(req.respond(text(404, "not found"))),
    }
}

/// The trimmed manifest and archive index (resources.rs): ready a moment after start, so a request waits for them.
fn serve_resources(req: tiny_http::Request, route: &str, project: &Path, cache: &resources::Cache) {
    let pruned = cache.get(&game_roots(project));
    let response = match &*pruned {
        Ok(p) if route.ends_with("/resources") => tiny_http::Response::from_data(p.manifest.clone()).with_header(header("Content-Type", "application/json")),
        Ok(p) => tiny_http::Response::from_data(p.index.clone()).with_header(header("Content-Type", "application/octet-stream")),
        Err(e) => text(500, e),
    };
    let _ = req.respond(response);
}

/// GET /api/training: { trainers, processes, paused } of an AI training (train.py) on this machine; POST /api/training
/// { action: "pause" | "resume" } suspends or resumes it. Both run <project>/tools/training-pause.ps1, hidden; the
/// overnight optimizer asks the owner what to do when a training runs (#9). tas-server.mjs has the same routes.
fn serve_training(mut req: tiny_http::Request, project: &Path, port: u16) {
    let flag = if req.method() == &tiny_http::Method::Post {
        // a POST may only come from the page itself: another site's form could otherwise suspend processes
        if !same_origin(&req, port) {
            return drop(req.respond(text(403, "same origin only")));
        }
        let mut bytes = Vec::new();
        let _ = req.as_reader().read_to_end(&mut bytes);
        match serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["action"].as_str().map(str::to_owned)).as_deref() {
            Some("pause") => "-Pause",
            Some("resume") => "-Resume",
            _ => return drop(req.respond(json_response(400, &json!({ "error": "action 要是 'pause' 或 'resume'" })))),
        }
    } else { "-Status" };
    let script = project.join("tools").join("training-pause.ps1");
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]).arg(&script).arg(flag)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output();
    let response = match out {
        Ok(o) if o.status.success() => {
            let stdout = String::from_utf8_lossy(&o.stdout).trim().to_owned();
            if flag == "-Status" {
                match stdout.rfind('{').and_then(|i| serde_json::from_str::<Value>(&stdout[i..]).ok()) {
                    Some(v) => json_response(200, &v),
                    None => json_response(500, &json!({ "error": format!("training-pause.ps1：{stdout}") })),
                }
            } else { json_response(200, &json!({ "message": stdout })) }
        }
        Ok(o) => json_response(500, &json!({ "error": format!("training-pause.ps1：{}", String::from_utf8_lossy(&o.stderr).trim()) })),
        Err(e) => json_response(500, &json!({ "error": format!("powershell：{e}") })),
    };
    let _ = req.respond(response);
}

/// GET /api/download?name=<file>: a file of the export folder, as an attachment (tas-server.mjs's route).
fn serve_download(req: tiny_http::Request, dir: &Path) {
    let query = req.url().split_once('?').map_or("", |(_, q)| q);
    let name = query.split('&').filter_map(|kv| kv.split_once('=')).find(|(k, _)| *k == "name")
        .and_then(|(_, v)| percent_decode(v)).unwrap_or_default();
    let base = Path::new(&name).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let file = dir.join(&base);
    match (base.is_empty(), fs::read(&file)) {
        (false, Ok(bytes)) => {
            let encoded: String = base.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
            let response = tiny_http::Response::from_data(bytes).with_header(header("Content-Type", "application/octet-stream"))
                .with_header(header("Content-Disposition", &format!("attachment; filename*=UTF-8''{encoded}")));
            let _ = req.respond(response);
        }
        _ => drop(req.respond(json_response(404, &json!({ "error": "no such file" })))),
    }
}

/// A URL query value decoded (%XX and +); None when it is not UTF-8.
fn percent_decode(v: &str) -> Option<String> {
    let bytes = v.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
                match hex { Some(b) => { out.push(b); i += 3; continue; } None => out.push(b'%') }
            }
            b'+' => out.push(b' '),
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8(out).ok()
}

/// The page's port (tools/tas-server.mjs listens on 8791, the dev page on 8790).
const PORT: u16 = 8792;

fn start_server(races: race::Races, project: PathBuf, train: Arc<train::Train>) -> u16 {
    let exports = race::export_dir(&project);
    let pruned = Arc::new(resources::Cache::new());
    let pictures = Arc::new(cards::Cards::new());
    let (p, project_for_warmup) = (pruned.clone(), project.clone());
    thread::spawn(move || { p.get(&game_roots(&project_for_warmup)); });
    // A fixed port keeps the page's origin, so what the page stores in localStorage (best records, branches, edited
    // checkpoints) is there after a restart; another port only when something else holds it.
    let port = std::env::var("KARTSIM_TAS_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(PORT);
    let server = tiny_http::Server::http(("127.0.0.1", port))
        .or_else(|_| tiny_http::Server::http("127.0.0.1:0"))
        .expect("listen on 127.0.0.1");
    let port = server.server_addr().to_ip().expect("ip address").port();
    thread::spawn(move || {
        for req in server.incoming_requests() {
            let (races, exports, pruned, project, train, pictures) = (races.clone(), exports.clone(), pruned.clone(), project.clone(), train.clone(), pictures.clone());
            thread::spawn(move || {
                // DNS rebinding: a web page whose name resolves to 127.0.0.1 would send its own name as Host.
                let host = req.headers().iter().find(|h| h.field.equiv("Host")).map(|h| h.value.as_str().to_owned()).unwrap_or_default();
                if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
                    return drop(req.respond(text(403, "localhost only")));
                }
                let route = format!("{} {}", req.method(), req.url().split('?').next().unwrap_or(""));
                if route == "GET /api/download" {
                    serve_download(req, &exports)
                } else if route == "GET /api/training" || route == "POST /api/training" {
                    serve_training(req, &project, port)
                } else if route.contains(" /api/upstream/") {
                    upstream::serve(req, port, &races)
                } else if route.contains(" /api/train/") {
                    train.serve(req, port)
                } else if route == "GET /api/cards" || route.starts_with("GET /api/cards/") {
                    cards::serve(req, &project, &pictures)
                } else if route == "GET /__p3553/resources" || route == "GET /__p3553/archive-index" {
                    serve_resources(req, &route, &project, &pruned)
                } else if route.contains(" /api/") {
                    serve_race(req, &route, &races)
                } else {
                    serve_file(req, &game_roots(&project))
                }
            });
        }
    });
    port
}

/// One TAS tool at a time: a second launch brings the first to front.
fn already_running() -> bool {
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, SW_RESTORE, SetForegroundWindow, ShowWindow};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    unsafe {
        let name = wide(r"Local\KartSimTasTool");
        let _mutex = CreateMutexW(std::ptr::null(), 0, name.as_ptr()); // held until the process ends
        if GetLastError() != ERROR_ALREADY_EXISTS {
            return false;
        }
        let window = FindWindowW(std::ptr::null(), wide(TITLE).as_ptr());
        if !window.is_null() {
            ShowWindow(window, SW_RESTORE);
            SetForegroundWindow(window);
        }
        true
    }
}

fn main() {
    if std::env::var_os("KARTSIM_TAS_TEST").is_none() && already_running() {
        return;
    }
    let Some(project) = find_project() else { return };
    let races = race::start(project.clone(), Some(train::Train::trainer_site(&project)));
    let train = Arc::new(train::Train::new(&project));
    let port = start_server(races, project, train.clone());

    let test_dir = std::env::var_os("KARTSIM_TAS_TEST").map(PathBuf::from);
    let test_mode = test_dir.is_some();
    let event_loop = EventLoop::new();
    let window = WindowBuilder::new().with_title(TITLE).with_inner_size(tao::dpi::LogicalSize::new(1600.0, 900.0));
    // The icon resource build.rs embeds when app/icon.ico exists: title bar, taskbar, Alt+Tab.
    let window = {
        use tao::platform::windows::{IconExtWindows, WindowBuilderExtWindows};
        match tao::window::Icon::from_resource(1, None) {
            Ok(icon) => window.with_window_icon(Some(icon.clone())).with_taskbar_icon(Some(icon)),
            Err(_) => window,
        }
    };
    let window = if test_dir.is_some() {
        use tao::platform::windows::WindowBuilderExtWindows;
        window.with_position(tao::dpi::PhysicalPosition::new(-20000, -20000)).with_focused(false).with_skip_taskbar(true)
            .with_visible(std::env::var_os("KARTSIM_TAS_HIDDEN").is_none())
    } else {
        window.with_maximized(true)
    };
    let window = window.build(&event_loop).unwrap_or_else(|e| fail(&format!("無法開視窗：{e}")));
    let mut context = WebContext::new(Some(test_dir.unwrap_or_else(|| app_dir().join("WebView2"))));
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(format!("http://127.0.0.1:{port}/"))
        .with_devtools(true)
        .build(&window)
        .unwrap_or_else(|e| fail(&format!("無法開 WebView2：{e}")));

    let mut minimized = false;
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                train.closing(test_mode); // a training of this computer goes on, stops or is asked about (settings.onClose)
                *control_flow = ControlFlow::Exit;
            }
            // WebView2 keeps a minimized window's page visible and drawing (the replay went on at full cost): tell it, so the
            // page is hidden and its animation frames stop until the window comes back.
            Event::WindowEvent { event: WindowEvent::Resized(_), .. } if window.is_minimized() != minimized => {
                minimized = !minimized;
                let _ = webview.set_visible(!minimized);
            }
            _ => {}
        }
    });
}
