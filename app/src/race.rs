//! The race the TAS page edits, on the Rust core (issue #8 P2d): one thread owns the track, the kart and the
//! session (kart_core::tas::session, which mirrors tools/tas-session.mjs) and answers the page's race routes in the
//! JSON tools/tas-server.mjs sends. Requests reach it through a channel, one at a time, in order.
use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::{export::{export_race, ExportRequest}, map::track_map, session::{parse_frames, Frame, TasSession}};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use crate::jobs::{self, Jobs};

/// What a race request asks for: tools/tas-server.mjs's route, and its query or body.
pub struct Request { pub route: String, pub body: Value }
type Reply = Result<Value, String>;
pub type Races = Sender<(Request, Sender<Reply>)>;

/// The start of the error for a route no one answers (the server sends 404 for it).
pub const NO_ROUTE: &str = "no route";

/// Where exports go (tools/tas-export.mjs EXPORT_DIR); GET /api/download serves its files.
pub fn export_dir(project: &Path) -> PathBuf { project.join("runs").join("tas") }

#[derive(Clone)]
struct Setup { track: String, vehicle: u32, laps: f64, inputs: Vec<Frame> }

/// The race's track and kart, read-only: shared with the job threads (jobs.rs).
pub struct Loaded { pub track: Track, pub course: Course, pub kart: VehicleConstants }

fn load(project: &Path, setup: &Setup, site: Option<&Path>) -> Result<Arc<Loaded>, String> {
    // The track's container comes from the mirror, or else from the trainer's own copy of the game's files.
    let extra: Vec<PathBuf> = site.map(|s| s.join("p3553")).filter(|p| p.is_dir()).into_iter().collect();
    let track = Track::load_from(&project.join("external/KartSim"), &setup.track, &extra)
        .map_err(|e| format!("這台電腦打不開賽道 {}：{e}", setup.track))?;
    // The moving obstacles run in kart-core as in the game (tools/moving-obstacles.mjs). A few animation features no readable track uses are not ported:
    // a track that has one is refused here, in the one sentence, instead of panicking inside the race thread.
    if track.obstacles.as_ref().is_some_and(|obstacles| obstacles.unported().is_some()) { return Err("這張賽道有會動的機關，編輯器還開不了".into()); }
    let kart = VehicleConstants::load(&project.join("kart-core/data/vehicles.json"), setup.vehicle)
        .map_err(|e| format!("這台電腦沒有車 {} 的資料：{e}", setup.vehicle))?;
    Ok(Arc::new(Loaded { course: Course::new(&track.route), track, kart }))
}

/// The demo race the Node server also starts with (tas-server.mjs defaults).
fn default_setup(project: &Path) -> Setup {
    let seed = std::fs::read_to_string(project.join("runs/demo/desert-117344.frames.json")).ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok()).and_then(|v| parse_frames(&v).ok())
        .unwrap_or_else(|| vec![[0, 1, 0, 0, 0, 0]]);
    Setup { track: "desert_R01".into(), vehicle: 1587, laps: 2.0, inputs: seed }
}

pub fn start(project: PathBuf, site: Option<PathBuf>) -> Races {
    let (send, receive) = channel();
    std::thread::spawn(move || run(project, site, receive));
    send
}

/// Ask the race thread; Err when it has ended.
pub fn ask(races: &Races, route: &str, body: Value) -> Reply {
    let (reply, answer) = channel();
    races.send((Request { route: route.into(), body }, reply)).map_err(|_| "比賽執行緒已經結束".to_string())?;
    answer.recv().map_err(|_| "比賽執行緒已經結束".to_string())?
}

fn run(project: PathBuf, site: Option<PathBuf>, requests: Receiver<(Request, Sender<Reply>)>) {
    let mut setup = default_setup(&project);
    let mut loaded = load(&project, &setup, site.as_deref());
    let mut opened: Option<Sender<Reply>> = None; // the /api/open request waiting for the new race
    let mut jobs = Jobs::default();
    loop {
        let data = match &loaded {
            Ok(data) => data,
            Err(why) => {
                // Without a race every request fails with why; /api/open can still try another one.
                let why = why.clone();
                if let Some(reply) = opened.take() { let _ = reply.send(Err(why.clone())); }
                let Ok((request, reply)) = requests.recv() else { return };
                if request.route == "POST /api/open" {
                    match open_setup(&setup, &request.body) { Ok(next) => { setup = next; loaded = load(&project, &setup, site.as_deref()); opened = Some(reply); } Err(e) => { let _ = reply.send(Err(e)); } }
                } else { let _ = reply.send(Err(why)); }
                continue;
            }
        };
        let mut session = TasSession::new(&data.track, &data.course, &data.kart, setup.vehicle, setup.laps, setup.inputs.clone(), 60);
        let changed = |session: &TasSession, from: usize, track: &str| json!({ "summary": session.summary(track), "from": from, "telemetry": session.telemetry(from, usize::MAX) });
        if let Some(reply) = opened.take() { let _ = reply.send(Ok(changed(&session, 0, &setup.track))); }
        let mut map: Option<Value> = None; // computed on the first request (the desert's checkpoints take ~170 ms)
        let next = loop {
            let Ok((request, reply)) = requests.recv() else { return };
            let body = &request.body;
            if request.route == "POST /api/open" {
                if jobs.running() { let _ = reply.send(Err("先停止暴力搜尋".into())); continue; }
                match open_setup(&Setup { inputs: session.inputs.clone(), ..setup.clone() }, body) {
                    Ok(next) => { opened = Some(reply); break next; }
                    Err(e) => { let _ = reply.send(Err(e)); continue; }
                }
            }
            // A panic (a kart-core path the four tracks never reached, or a bug) answers this request with an error and
            // rebuilds the race from the inputs it had before, instead of ending the thread every route needs.
            let before = session.inputs.clone();
            let answered = catch_unwind(AssertUnwindSafe(|| -> Reply { match request.route.as_str() {
                "GET /api/boot" => Ok(json!({ "track": setup.track, "vehicle": setup.vehicle, "laps": setup.laps, "ready": true })),
                "GET /api/info" => {
                    let mut info = session.summary(&setup.track);
                    info["exportDir"] = json!(export_dir(&project));
                    info["frameMs"] = json!(16);
                    Ok(info)
                }
                "GET /api/inputs" => Ok(json!({ "inputs": session.inputs })),
                "GET /api/map" => match &map {
                    Some(m) => Ok(m.clone()),
                    None => track_map(&data.track.route).inspect(|m| map = Some(m.clone())),
                },
                "GET /api/telemetry" => {
                    let number = |k: &str, default: usize| body[k].as_str().and_then(|s| s.parse::<f64>().ok()).map_or(default, |n| n.max(0.0) as usize);
                    Ok(session.telemetry(number("from", 0), number("to", session.simulated)))
                }
                "POST /api/inputs" => parse_frames(&body["inputs"]).map(|inputs| { let from = session.set_inputs(inputs); changed(&session, from, &setup.track) }),
                "POST /api/edit" => (|| {
                    let from = body["from"].as_u64().ok_or("from must be a frame number")? as usize;
                    if from > session.inputs.len() { return Err(format!("from {from} is past the last frame ({})", session.inputs.len())); }
                    let frames = parse_frames(body.get("frames").unwrap_or(&json!([])))?;
                    let removed = match &body["removed"] { Value::Null => frames.len(), v => v.as_u64().ok_or("removed must be a frame count")? as usize };
                    let from = session.edit(from, &frames, removed);
                    Ok(changed(&session, from, &setup.track))
                })(),
                "POST /api/export" => (|| {
                    // tas-server.mjs POST /api/export: the body's inputs or the race's, verified in a fresh race.
                    let inputs = match body.get("inputs") { Some(v) if !v.is_null() => parse_frames(v)?, _ => session.inputs.clone() };
                    let dir = export_dir(&project);
                    let out = export_race(&data.track, &data.course, &data.kart, &ExportRequest { track: &setup.track, vehicle: setup.vehicle, laps: setup.laps,
                        inputs: &inputs, name: body["name"].as_str(), player: "TAS", dir: &dir })?;
                    let base = |f: &Path| json!(f.file_name().map(|n| n.to_string_lossy().into_owned()));
                    Ok(json!({ "files": { "text": base(&out.files.text), "frames": base(&out.files.frames), "ksv": base(&out.files.ksv) }, "dir": dir, "verify": out.verify }))
                })(),
                // The upload's first step (upstream/prepare.rs): the editor's keys as the board's file, or the one sentence why not.
                "POST /api/upstream/prepare" => crate::upstream::export_for_board(&data.track, &data.course, &data.kart, &setup.track, setup.vehicle, setup.laps, &session.inputs)
                    .map_err(|why| why.sentence().to_string()),
                route => {
                    let policy =project.join("runs").join("ai").join(format!("{}.policy.json", setup.track));
                    let policy = policy.is_file().then(|| policy.to_string_lossy().into_owned());
                    jobs.answer(route, body, &jobs::Race { loaded: data.clone(), vehicle: setup.vehicle, laps: setup.laps, policy }, &session.inputs)
                        .unwrap_or_else(|| Err(format!("{NO_ROUTE} {route}")))
                }
            } }));
            let answer = answered.unwrap_or_else(|panic| {
                let what = panic.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| panic.downcast_ref::<String>().cloned()).unwrap_or_default();
                session = TasSession::new(&data.track, &data.course, &data.kart, setup.vehicle, setup.laps, before, 60);
                Err(format!("Rust 核心當掉了（{what}），比賽已還原成這次請求之前的按鍵"))
            });
            let _ = reply.send(answer);
        };
        let kept = session.inputs.clone();
        drop(session);
        let previous = std::mem::replace(&mut setup, next);
        loaded = load(&project, &setup, site.as_deref());
        if let Err(why) = &loaded {
            // The new race cannot be shown on this computer: the one that was open stays, with its keys, and the page is told why.
            if let Some(reply) = opened.take() { let _ = reply.send(Err(why.clone())); }
            setup = Setup { inputs: kept, ..previous };
            loaded = load(&project, &setup, site.as_deref());
        }
    }
}

/// tas-server.mjs POST /api/open: the body's track, kart, laps and inputs over the current ones (no inputs: the default seed).
fn open_setup(current: &Setup, body: &Value) -> Result<Setup, String> {
    let inputs = match body.get("inputs") { Some(v) if !v.is_null() => parse_frames(v)?, _ => vec![[0, 1, 0, 0, 0, 0]] };
    Ok(Setup {
        track: body["track"].as_str().map_or(current.track.clone(), str::to_owned),
        vehicle: body["vehicle"].as_u64().map_or(current.vehicle, |v| v as u32),
        laps: body["laps"].as_f64().unwrap_or(current.laps),
        inputs,
    })
}
