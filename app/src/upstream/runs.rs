//! The runs of the upload: one run is one race of an AI input file on its way to the site's AI board (issue #11).
//!
//! A run is a folder `<store>/upstream-runs/<requestId>/` (the requestId is a UUID this exe makes and also sends to the site, so the
//! site answers a retry with the first row). Every file is written temp-then-rename, so a crash leaves whole files only:
//!   input.json    the AI input file, byte for byte what the page sent
//!   meta.json     { filename, selection: { trackId, kartId, laps, speed, booster } }
//!   result.json   { status, elapsedMs, runMs, runtimeVersion }, from the page after it raced the input
//!   replay.ksv    the replay of that race
//!   created.json  the site's row once POST /api/ai-runs answered (status `pending`)
//!   row.json      the site's row once the result is posted (status `finished`): the upload is done
//! `upload` looks at which files exist and does only what is missing (`plan`), so it can be called again after a crash or an error.
//! A folder is removed once row.json is written and the answer reached the page; only the newest 20 folders are kept.
//!
//!   POST /api/upstream/runs                { filename, selection, input }  -> { id }     (input: the file as a JSON string or value)
//!   GET  /api/upstream/runs                -> { runs: [{ id, filename, status, files: { input, result, replay, created, row } }] }
//!   GET  /api/upstream/runs/<id>/input     -> the input bytes
//!   POST /api/upstream/runs/<id>/result    { result: { status, elapsedMs, runMs, runtimeVersion }, replay: <base64 or ""> } -> { ok: true }
//!   POST /api/upstream/runs/<id>/upload    -> { ok: true, row: { id, status, elapsedMs, rank, trackName, kartName } } or { ok: false, error }
//! The page's sentences are in `errors.rs`; a failed request is HTTP 400 { error } except `upload`, which answers 200 with ok false.
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use windows_sys::Win32::Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom};

use super::errors::UpErr;
use super::http::{self, Body, Call, Field};
use super::seal::{store_dir, write_atomic};
use super::session::Auth;

const DIR: &str = "upstream-runs";
const KEEP: usize = 20;
/// The site refuses a bigger input file (airuns.MaxFileBytes).
const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_REPLAY: usize = 8 * 1024 * 1024;
/// What a request body may hold: the input or the replay, base64 or escaped, with its small fields.
const MAX_BODY: u64 = 24 * 1024 * 1024;
const FILES: [&str; 6] = ["input", "meta", "result", "replay", "created", "row"];

static BUSY: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Marks a run as being uploaded; a second upload of it meanwhile is refused instead of logging in or posting twice.
struct Uploading(String);

impl Uploading {
    fn start(id: &str) -> Result<Uploading, UpErr> {
        let mut busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        if busy.iter().any(|b| b == id) { return Err(UpErr::Busy); }
        busy.push(id.to_owned());
        Ok(Uploading(id.to_owned()))
    }
}

impl Drop for Uploading {
    fn drop(&mut self) {
        BUSY.lock().unwrap_or_else(|e| e.into_inner()).retain(|b| *b != self.0);
    }
}

// ---- ids and files

/// A fresh random UUID (version 4) from the system's generator.
fn new_id() -> Option<String> {
    let mut b = [0u8; 16];
    let status = unsafe { BCryptGenRandom(std::ptr::null_mut(), b.as_mut_ptr(), 16, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    if status < 0 { return None; }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    Some(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

/// A run id is a lowercase UUID; nothing else may name a folder.
fn is_run_id(s: &str) -> bool {
    s.len() == 36 && s.bytes().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == b'-' } else { c.is_ascii_digit() || (b'a'..=b'f').contains(&c) })
}

fn runs_dir(store: &Path) -> PathBuf { store.join(DIR) }

fn run_dir(store: &Path, id: &str) -> Result<PathBuf, UpErr> {
    if !is_run_id(id) { return Err(UpErr::NoRun); }
    let dir = runs_dir(store).join(id);
    dir.join("meta.json").is_file().then_some(dir).ok_or(UpErr::NoRun)
}

fn file_name(part: &str) -> &'static str {
    match part { "input" => "input.json", "meta" => "meta.json", "result" => "result.json", "replay" => "replay.ksv", "created" => "created.json", _ => "row.json" }
}

fn put(dir: &Path, part: &str, bytes: &[u8]) -> Result<(), UpErr> {
    write_atomic(&dir.join(file_name(part)), bytes).map_err(|_| UpErr::Local)
}

fn read_json(dir: &Path, part: &str) -> Option<Value> {
    serde_json::from_slice(&fs::read(dir.join(file_name(part))).ok()?).ok()
}

// ---- what to do with a run

/// The result the page posted, as far as the decision needs it.
#[derive(Debug, Clone, PartialEq)]
struct Outcome {
    status: String,
    elapsed_ms: i64,
    run_ms: i64,
}

/// What the files of a run say.
#[derive(Debug, Clone, Default)]
struct Seen {
    row: bool,
    /// The `status` of created.json, when it exists.
    created: Option<String>,
    result: Option<Outcome>,
    replay_bytes: u64,
}

#[derive(Debug, PartialEq)]
enum Plan {
    /// row.json exists: the answer is that row.
    Done,
    /// The site already finished this run (created.json says so): row.json is made from it.
    AlreadyFinished,
    /// Nothing reached the site yet: send the input, then the result.
    SendInput,
    /// The site has the input: send the result.
    SendResult,
    /// Nothing may be sent.
    Refuse(UpErr),
}

/// The next step of a run from what exists. Only a finished result with its replay is ever sent, and what the site checks about the
/// numbers (a whole number of 8 ms ticks, elapsed equal to the run's length) is checked here too, so a refused result never leaves a
/// pending row on the public board.
fn plan(seen: &Seen) -> Plan {
    if seen.row { return Plan::Done; }
    let Some(result) = &seen.result else { return Plan::Refuse(UpErr::NotFinished) };
    if result.status != "finished" { return Plan::Refuse(UpErr::NotFinished); }
    if result.elapsed_ms != result.run_ms || result.run_ms <= 0 || result.run_ms % 8 != 0 || seen.replay_bytes == 0 { return Plan::Refuse(UpErr::Incomplete); }
    match seen.created.as_deref() {
        None => Plan::SendInput,
        Some("pending") => Plan::SendResult,
        Some("finished") => Plan::AlreadyFinished,
        Some(_) => Plan::Refuse(UpErr::Conflict),
    }
}

fn read_seen(run: &Path) -> Seen {
    Seen {
        row: run.join("row.json").is_file(),
        created: read_json(run, "created").and_then(|v| v["status"].as_str().map(str::to_owned)),
        result: read_json(run, "result").and_then(|v| Some(Outcome { status: v["status"].as_str()?.to_owned(), elapsed_ms: v["elapsedMs"].as_i64()?, run_ms: v["runMs"].as_i64()? })),
        replay_bytes: fs::metadata(run.join("replay.ksv")).map(|m| m.len()).unwrap_or(0),
    }
}

// ---- making a run

#[derive(Deserialize)]
struct NewRun {
    filename: String,
    selection: Value,
    input: Box<RawValue>,
}

/// The input file's bytes: a JSON string is the file's own text, anything else is the file as a JSON value, kept as it was written.
fn input_bytes(raw: &RawValue) -> Result<Vec<u8>, UpErr> {
    let text = raw.get();
    let bytes = if text.trim_start().starts_with('"') { serde_json::from_str::<String>(text).map_err(|_| UpErr::BadInput)?.into_bytes() } else { text.as_bytes().to_vec() };
    check_size(&bytes).map(|()| bytes)
}

fn check_size(bytes: &[u8]) -> Result<(), UpErr> {
    match bytes.len() { 0 => Err(UpErr::BadInput), n if n > MAX_INPUT => Err(UpErr::InputRefused), _ => Ok(()) }
}

fn check_filename(name: &str) -> Result<(), UpErr> {
    let ok = !name.is_empty() && name.chars().count() <= 255 && !name.chars().any(char::is_control) && name.to_ascii_lowercase().ends_with(".json");
    ok.then_some(()).ok_or(UpErr::BadInput)
}

/// The selection the site takes, exactly its five fields (an unknown field is refused over there), in the site's ranges.
fn check_selection(v: &Value) -> Result<String, UpErr> {
    let int = |key: &str, lo: i64, hi: i64| v[key].as_i64().filter(|n| (lo..=hi).contains(n)).ok_or(UpErr::BadInput);
    let track = v["trackId"].as_str().filter(|t| !t.is_empty() && t.len() <= 128 && !t.chars().any(char::is_control)).ok_or(UpErr::BadInput)?;
    Ok(json!({ "trackId": track, "kartId": int("kartId", 1, 65535)?, "laps": int("laps", 1, 9)?, "speed": int("speed", 0, 9)?, "booster": int("booster", 0, 1)? }).to_string())
}

/// Keeps the newest `keep` run folders (by when their meta.json was written) and removes the rest, except `spare`.
fn prune(store: &Path, keep: usize, spare: &str) {
    let Ok(entries) = fs::read_dir(runs_dir(store)) else { return };
    let mut runs: Vec<(SystemTime, PathBuf, String)> = entries.flatten().filter_map(|e| {
        let id = e.file_name().to_string_lossy().into_owned();
        let at = fs::metadata(e.path().join("meta.json")).or_else(|_| e.metadata()).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
        (is_run_id(&id) && e.path().is_dir()).then(|| (at, e.path(), id))
    }).collect();
    runs.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path, _) in runs.into_iter().skip(keep).filter(|(_, _, id)| id != spare) {
        let _ = fs::remove_dir_all(path);
    }
}

fn create_run(store: &Path, body: &[u8]) -> Result<String, UpErr> {
    let new: NewRun = serde_json::from_slice(body).map_err(|_| UpErr::BadInput)?;
    make_run(store, &new.filename, &new.selection, &input_bytes(&new.input)?)
}

/// The run folder for a file the exe made itself (prepare.rs): `made` is `{ filename, selection, input }` with the input as the file's text.
pub(super) fn create_made(store: &Path, made: &Value) -> Result<String, UpErr> {
    make_run(store, made["filename"].as_str().unwrap_or(""), &made["selection"], made["input"].as_str().unwrap_or("").as_bytes())
}

fn make_run(store: &Path, filename: &str, selection: &Value, input: &[u8]) -> Result<String, UpErr> {
    check_filename(filename)?;
    let selection = check_selection(selection)?;
    check_size(input)?;
    let id = new_id().ok_or(UpErr::Local)?;
    let run = runs_dir(store).join(&id);
    put(&run, "input", input)?;
    // meta.json last: a folder without it is not a run yet, and `prune` and `list` skip it
    put(&run, "meta", json!({ "filename": filename, "selection": serde_json::from_str::<Value>(&selection).unwrap_or(Value::Null) }).to_string().as_bytes())?;
    prune(store, KEEP, &id);
    Ok(id)
}

// ---- the result the page raced

#[derive(Deserialize)]
struct NewResult {
    result: ResultIn,
    #[serde(default)]
    replay: String,
}

#[derive(Deserialize)]
struct ResultIn {
    status: String,
    #[serde(rename = "elapsedMs")]
    elapsed_ms: i64,
    #[serde(rename = "runMs")]
    run_ms: i64,
    #[serde(rename = "runtimeVersion")]
    runtime_version: String,
}

/// Standard or URL-safe base64, with or without padding and line breaks; None when it is not base64.
fn b64_decode(text: &str) -> Option<Vec<u8>> {
    let (mut out, mut acc, mut bits, mut padded) = (Vec::with_capacity(text.len() / 4 * 3), 0u32, 0u32, false);
    for b in text.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => { padded = true; continue; }
            b'\r' | b'\n' | b' ' => continue,
            _ => return None,
        };
        if padded { return None; }
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    (bits < 6).then_some(out)
}

fn store_result(store: &Path, id: &str, body: &[u8]) -> Result<(), UpErr> {
    let run = run_dir(store, id)?;
    if run.join("row.json").is_file() { return Err(UpErr::Conflict); }
    let new: NewResult = serde_json::from_slice(body).map_err(|_| UpErr::BadInput)?;
    let r = new.result;
    let known = matches!(r.status.as_str(), "finished" | "unfinished" | "cancelled");
    if !known || r.elapsed_ms < 0 || r.run_ms < 0 || r.runtime_version.is_empty() || r.runtime_version.chars().count() > 128 { return Err(UpErr::BadInput); }
    let replay = b64_decode(&new.replay).filter(|b| b.len() <= MAX_REPLAY).ok_or(UpErr::BadInput)?;
    // the replay first: a result.json that exists always has its replay beside it
    if replay.is_empty() { let _ = fs::remove_file(run.join("replay.ksv")); } else { put(&run, "replay", &replay)?; }
    put(&run, "result", json!({ "status": r.status, "elapsedMs": r.elapsed_ms, "runMs": r.run_ms, "runtimeVersion": r.runtime_version }).to_string().as_bytes())
}

// ---- the upload

/// The answer's row when it is one: an object with the site's id.
fn site_row(reply: super::http::Reply) -> Result<Value, UpErr> {
    if reply.status == 200 && reply.body["id"].as_i64().is_some() { return Ok(reply.body); }
    Err(if reply.status == 200 { UpErr::Other } else { super::errors::from_reply(reply.status, &reply.body) })
}

fn post_input(auth: &mut Auth, run: &Path, id: &str) -> Result<Value, UpErr> {
    let meta = read_json(run, "meta").ok_or(UpErr::Local)?;
    let call = Call {
        url: format!("{}/api/ai-runs", http::base_url()),
        bearer: None,
        body: Body::Form(vec![
            Field::Text { name: "requestId", value: id.to_owned() },
            Field::Text { name: "selection", value: meta["selection"].to_string() },
            Field::File { name: "file", path: run.join("input.json"), filename: meta["filename"].as_str().unwrap_or("input.json").to_owned(), mime: "application/json" },
        ]),
        max_secs: 180,
    };
    site_row(auth.send(call)?)
}

fn post_result(auth: &mut Auth, run: &Path, site_id: i64) -> Result<Value, UpErr> {
    let result = read_json(run, "result").ok_or(UpErr::Local)?;
    let call = Call {
        url: format!("{}/api/ai-runs/{site_id}/result", http::base_url()),
        bearer: None,
        body: Body::Form(vec![
            Field::Text { name: "result", value: result.to_string() },
            Field::File { name: "replay", path: run.join("replay.ksv"), filename: format!("ai-{site_id}.ksv"), mime: "application/octet-stream" },
        ]),
        max_secs: 180,
    };
    site_row(auth.send(call)?)
}

/// The answer the page shows: the row's own fields, not the account fields the site also sends.
fn summary(row: &Value) -> Value {
    json!({ "id": row["id"], "status": row["status"], "elapsedMs": row["elapsedMs"], "rank": row["rank"], "trackName": row["trackName"], "kartName": row["kartName"] })
}

fn finish(run: &Path, row: Value) -> Result<Value, UpErr> {
    put(run, "row", row.to_string().as_bytes())?;
    Ok(summary(&row))
}

/// Does what is missing for this run, in order: the login (when there is no usable token), the input, the result and replay.
/// The row of an upload that is already done comes back unchanged.
fn upload_run(store: &Path, id: &str) -> Result<Value, UpErr> {
    let run = run_dir(store, id)?;
    let _one_upload = Uploading::start(id)?;
    let seen = read_seen(&run);
    let step = plan(&seen);
    match &step {
        Plan::Refuse(why) => return Err(why.clone()),
        Plan::Done => return read_json(&run, "row").map(|r| summary(&r)).ok_or(UpErr::Local),
        Plan::AlreadyFinished => return finish(&run, read_json(&run, "created").ok_or(UpErr::Local)?),
        Plan::SendInput | Plan::SendResult => {}
    }
    let mut auth = Auth::new(store)?;
    let created = if step == Plan::SendInput {
        let row = post_input(&mut auth, &run, id)?;
        put(&run, "created", row.to_string().as_bytes())?;
        row
    } else {
        read_json(&run, "created").ok_or(UpErr::Local)?
    };
    match created["status"].as_str() {
        // a retry of a request the site had already finished (the answer to the result was lost)
        Some("finished") => return finish(&run, created),
        Some("pending") => {}
        _ => return Err(UpErr::Conflict),
    }
    match post_result(&mut auth, &run, created["id"].as_i64().ok_or(UpErr::Local)?) {
        Ok(row) if row["status"] == "finished" => finish(&run, row),
        Ok(_) => Err(UpErr::Other),
        Err(UpErr::SiteRunMissing) => {
            // the run was deleted over there: the next upload makes it again
            let _ = fs::remove_file(run.join("created.json"));
            Err(UpErr::SiteRunMissing)
        }
        Err(e) => Err(e),
    }
}

// ---- the list

fn list_runs(store: &Path) -> Value {
    let Ok(entries) = fs::read_dir(runs_dir(store)) else { return json!({ "runs": [] }) };
    let mut runs: Vec<(SystemTime, Value)> = entries.flatten().filter_map(|e| {
        let id = e.file_name().to_string_lossy().into_owned();
        let dir = run_dir(store, &id).ok()?;
        let at = fs::metadata(dir.join("meta.json")).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
        let files: serde_json::Map<String, Value> = FILES.iter().map(|p| ((*p).to_owned(), json!(dir.join(file_name(p)).is_file()))).collect();
        let filename = read_json(&dir, "meta").and_then(|m| m["filename"].as_str().map(str::to_owned)).unwrap_or_default();
        let status = read_json(&dir, "result").and_then(|r| r["status"].as_str().map(str::to_owned));
        Some((at, json!({ "id": id, "filename": filename, "status": status, "files": files })))
    }).collect();
    runs.sort_by(|a, b| b.0.cmp(&a.0));
    json!({ "runs": runs.into_iter().map(|(_, v)| v).collect::<Vec<_>>() })
}

// ---- the routes

fn respond(req: tiny_http::Request, status: u16, body: Value) -> std::io::Result<()> {
    req.respond(crate::json_response(status, &body))
}

fn read_body(req: &mut tiny_http::Request) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    req.as_reader().take(MAX_BODY + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_BODY).then_some(bytes)
}

/// A POST of the page itself only: another site's form would send its own Origin.
fn page_post(req: &tiny_http::Request, page_port: u16) -> bool {
    crate::same_origin(req, page_port)
}

pub(super) fn create(mut req: tiny_http::Request, page_port: u16) {
    if !page_post(&req, page_port) { return drop(req.respond(crate::text(403, "same origin only"))); }
    let made = read_body(&mut req).ok_or(UpErr::BadInput).and_then(|body| create_run(&store_dir(), &body));
    let _ = match made {
        Ok(id) => respond(req, 200, json!({ "id": id })),
        Err(e) => respond(req, 400, json!({ "error": e.sentence() })),
    };
}

pub(super) fn list(req: tiny_http::Request) {
    let _ = respond(req, 200, list_runs(&store_dir()));
}

pub(super) fn input(req: tiny_http::Request, id: &str) {
    let bytes = run_dir(&store_dir(), id).ok().and_then(|run| fs::read(run.join("input.json")).ok());
    let _ = match bytes {
        Some(b) => req.respond(tiny_http::Response::from_data(b).with_header(crate::header("Content-Type", "application/json")).with_header(crate::header("Cache-Control", "no-store"))),
        None => respond(req, 404, json!({ "error": UpErr::NoRun.sentence() })),
    };
}

pub(super) fn result(mut req: tiny_http::Request, page_port: u16, id: &str) {
    if !page_post(&req, page_port) { return drop(req.respond(crate::text(403, "same origin only"))); }
    let stored = read_body(&mut req).ok_or(UpErr::BadInput).and_then(|body| store_result(&store_dir(), id, &body));
    let _ = match stored {
        Ok(()) => respond(req, 200, json!({ "ok": true })),
        Err(e) => respond(req, 400, json!({ "error": e.sentence() })),
    };
}

pub(super) fn upload(req: tiny_http::Request, page_port: u16, id: &str) {
    if !page_post(&req, page_port) { return drop(req.respond(crate::text(403, "same origin only"))); }
    let store = store_dir();
    match upload_run(&store, id) {
        Ok(row) => {
            // the folder goes once the page has the row; a lost answer keeps it, and the next upload answers from row.json
            if respond(req, 200, json!({ "ok": true, "row": row })).is_ok() {
                if let Ok(run) = run_dir(&store, id) { let _ = fs::remove_dir_all(run); }
            }
        }
        Err(e) => { let _ = respond(req, 200, json!({ "ok": false, "error": e.sentence() })); }
    }
}

#[cfg(test)]
mod tests {
    use super::super::seal::scratch;
    use super::*;

    fn seen(row: bool, created: Option<&str>, result: Option<(&str, i64, i64)>, replay: u64) -> Seen {
        Seen { row, created: created.map(str::to_owned), result: result.map(|(s, e, r)| Outcome { status: s.into(), elapsed_ms: e, run_ms: r }), replay_bytes: replay }
    }

    const NEW_RUN: &str = r#"{"filename":"forest_I04-b20.ai.json","selection":{"trackId":"forest_I04","kartId":1587,"laps":3,"speed":7,"booster":0,"extra":1},"input":"{\"version\":1}"}"#;
    const FINISHED: &str = r#"{"result":{"status":"finished","elapsedMs":69040,"runMs":69040,"runtimeVersion":"p3553-ai1-tas-0123456789abcdef"},"replay":"AQIDBA=="}"#;

    #[test]
    fn what_to_do_follows_from_which_files_exist() {
        let good = Some(("finished", 69040, 69040));
        assert_eq!(plan(&seen(false, None, good, 4)), Plan::SendInput);
        assert_eq!(plan(&seen(false, Some("pending"), good, 4)), Plan::SendResult, "the input is on the site: only the result is missing");
        assert_eq!(plan(&seen(false, Some("finished"), good, 4)), Plan::AlreadyFinished, "the site finished it, the answer was lost");
        assert_eq!(plan(&seen(true, Some("finished"), good, 4)), Plan::Done);
        assert_eq!(plan(&seen(true, None, None, 0)), Plan::Done, "a row is the answer whatever else is gone");
        assert_eq!(plan(&seen(false, Some("cancelled"), good, 4)), Plan::Refuse(UpErr::Conflict));
    }

    #[test]
    fn nothing_is_sent_for_a_run_that_did_not_finish_or_has_numbers_the_site_refuses() {
        let nothing = |s: Seen| plan(&s);
        assert_eq!(nothing(seen(false, None, None, 4)), Plan::Refuse(UpErr::NotFinished));
        assert_eq!(nothing(seen(false, None, Some(("unfinished", 0, 69056)), 4)), Plan::Refuse(UpErr::NotFinished));
        assert_eq!(nothing(seen(false, Some("pending"), Some(("cancelled", 0, 16)), 0)), Plan::Refuse(UpErr::NotFinished));
        assert_eq!(nothing(seen(false, None, Some(("finished", 69040, 69040)), 0)), Plan::Refuse(UpErr::Incomplete), "no replay");
        assert_eq!(nothing(seen(false, None, Some(("finished", 69040, 69056)), 4)), Plan::Refuse(UpErr::Incomplete), "elapsed differs from the run");
        assert_eq!(nothing(seen(false, None, Some(("finished", 69041, 69041)), 4)), Plan::Refuse(UpErr::Incomplete), "not a whole number of ticks");
        assert_eq!(nothing(seen(false, None, Some(("finished", 0, 0)), 4)), Plan::Refuse(UpErr::Incomplete));
    }

    #[test]
    fn a_selection_has_the_sites_five_fields_in_the_sites_ranges() {
        let ok = check_selection(&json!({ "trackId": "forest_I04", "kartId": 1587, "laps": 3, "speed": 7, "booster": 0, "other": true })).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&ok).unwrap(), json!({ "trackId": "forest_I04", "kartId": 1587, "laps": 3, "speed": 7, "booster": 0 }));
        for bad in [json!({ "kartId": 1, "laps": 3, "speed": 7, "booster": 0 }), json!({ "trackId": "", "kartId": 1, "laps": 3, "speed": 7, "booster": 0 }),
            json!({ "trackId": "a", "kartId": 0, "laps": 3, "speed": 7, "booster": 0 }), json!({ "trackId": "a", "kartId": 1, "laps": 10, "speed": 7, "booster": 0 }),
            json!({ "trackId": "a", "kartId": 1, "laps": 3, "speed": 10, "booster": 0 }), json!({ "trackId": "a", "kartId": 1, "laps": 3, "speed": 7, "booster": 2 }),
            json!({ "trackId": "a", "kartId": "1", "laps": 3, "speed": 7, "booster": 0 })] {
            assert_eq!(check_selection(&bad), Err(UpErr::BadInput), "{bad}");
        }
        assert!(check_filename("a.JSON").is_ok() && check_filename("a.ksv").is_err() && check_filename("").is_err() && check_filename(&format!("{}.json", "a".repeat(255))).is_err());
    }

    #[test]
    fn ids_are_uuids_and_only_uuids_name_a_folder() {
        let (a, b) = (new_id().unwrap(), new_id().unwrap());
        assert!(is_run_id(&a) && is_run_id(&b) && a != b, "{a} {b}");
        assert_eq!(a.as_bytes()[14], b'4');
        assert!(matches!(a.as_bytes()[19], b'8' | b'9' | b'a' | b'b'));
        for bad in ["", "..", "../x", "11111111-2222-3333-4444-55555555555", "11111111-2222-3333-4444-5555555555555", "1111111A-2222-3333-4444-555555555555", "11111111_2222_3333_4444_555555555555"] {
            assert!(!is_run_id(bad), "{bad}");
        }
        assert!(is_run_id("11111111-2222-3333-4444-555555555555"));
    }

    #[test]
    fn base64_reads_the_standard_vectors_and_refuses_the_rest() {
        for (text, bytes) in [("", &b""[..]), ("Zg==", b"f"), ("Zm8=", b"fo"), ("Zm9v", b"foo"), ("Zm9vYg==", b"foob"), ("Zm9vYmE=", b"fooba"), ("Zm9vYmFy", b"foobar"), ("Zm9vYg", b"foob"), ("Zm9v\r\nYmFy", b"foobar"), ("-_8=", &[0xfb, 0xff])] {
            assert_eq!(b64_decode(text).as_deref(), Some(bytes), "{text}");
        }
        for bad in ["Z", "Zm9vY", "Zm9v!", "Zg==Zg", "é"] { assert_eq!(b64_decode(bad), None, "{bad}"); }
        assert_eq!(b64_decode("AQIDBA=="), Some(vec![1, 2, 3, 4]));
    }

    #[test]
    fn a_run_is_made_listed_and_given_its_result_in_files() {
        let store = scratch("runs-make");
        let id = create_run(&store, NEW_RUN.as_bytes()).unwrap();
        let run = run_dir(&store, &id).unwrap();
        assert_eq!(fs::read(run.join("input.json")).unwrap(), br#"{"version":1}"#, "a JSON string is the file's own text");
        let meta: Value = serde_json::from_slice(&fs::read(run.join("meta.json")).unwrap()).unwrap();
        assert_eq!(meta["selection"], json!({ "trackId": "forest_I04", "kartId": 1587, "laps": 3, "speed": 7, "booster": 0 }), "the site's five fields only");
        // the file as a JSON value is kept as written
        let value_form = NEW_RUN.replace(r#""{\"version\":1}""#, r#"{"b":1, "a":[2]}"#);
        let id2 = create_run(&store, value_form.as_bytes()).unwrap();
        assert_eq!(fs::read(run_dir(&store, &id2).unwrap().join("input.json")).unwrap(), br#"{"b":1, "a":[2]}"#);
        // nothing posted yet: the list says so and an upload has nothing to send
        let listed = list_runs(&store);
        assert_eq!(listed["runs"].as_array().unwrap().len(), 2);
        let mine = listed["runs"].as_array().unwrap().iter().find(|r| r["id"] == json!(id)).unwrap();
        assert_eq!((mine["filename"].as_str(), mine["status"].is_null(), mine["files"]["input"].as_bool(), mine["files"]["result"].as_bool()), (Some("forest_I04-b20.ai.json"), true, Some(true), Some(false)));
        assert_eq!(upload_run(&store, &id), Err(UpErr::NotFinished));
        // the result and replay arrive
        store_result(&store, &id, FINISHED.as_bytes()).unwrap();
        assert_eq!(fs::read(run.join("replay.ksv")).unwrap(), vec![1, 2, 3, 4]);
        let seen = read_seen(&run);
        assert_eq!(plan(&seen), Plan::SendInput);
        // finished with all it needs but no account saved: the answer is the account sentence, before anything is sent
        assert_eq!(upload_run(&store, &id), Err(UpErr::NoAccount));
        // an unfinished result is refused even with an account
        let unfinished = r#"{"result":{"status":"unfinished","elapsedMs":0,"runMs":69056,"runtimeVersion":"v"},"replay":""}"#;
        store_result(&store, &id, unfinished.as_bytes()).unwrap();
        assert!(!run.join("replay.ksv").exists());
        assert_eq!(upload_run(&store, &id), Err(UpErr::NotFinished));
        // bad requests change nothing
        assert_eq!(store_result(&store, &id, br#"{"result":{"status":"won","elapsedMs":1,"runMs":1,"runtimeVersion":"v"}}"#), Err(UpErr::BadInput));
        assert_eq!(store_result(&store, &id, br#"{"result":{"status":"finished","elapsedMs":8,"runMs":8,"runtimeVersion":"v"},"replay":"!!"}"#), Err(UpErr::BadInput));
        assert_eq!(store_result(&store, "11111111-2222-3333-4444-555555555555", FINISHED.as_bytes()), Err(UpErr::NoRun));
        assert_eq!(create_run(&store, br#"{"filename":"a.json","selection":{},"input":"x"}"#), Err(UpErr::BadInput));
        assert_eq!(create_run(&store, br#"{"filename":"a.json","selection":{"trackId":"t","kartId":1,"laps":1,"speed":7,"booster":0},"input":""}"#), Err(UpErr::BadInput));
        // a row means the upload is done: the page cannot post another result
        put(&run, "row", br#"{"id":9}"#).unwrap();
        assert_eq!(store_result(&store, &id, FINISHED.as_bytes()), Err(UpErr::Conflict));
        let _ = fs::remove_dir_all(&store);
    }

    #[test]
    fn a_file_the_exe_made_becomes_a_run_like_one_the_page_sent() {
        let store = scratch("runs-made");
        let made = json!({ "filename": "forest_I04-1587-69040.ai.json", "input": "{\"version\":1}",
            "selection": { "trackId": "forest_I04", "kartId": 1587, "laps": 3, "speed": 7, "booster": 0 } });
        let id = create_made(&store, &made).unwrap();
        let run = run_dir(&store, &id).unwrap();
        assert_eq!(fs::read(run.join("input.json")).unwrap(), br#"{"version":1}"#);
        assert_eq!(read_json(&run, "meta").unwrap()["filename"], "forest_I04-1587-69040.ai.json");
        assert_eq!(create_made(&store, &json!({ "filename": "a.json", "input": "", "selection": made["selection"] })), Err(UpErr::BadInput), "no file, no run");
        assert_eq!(create_made(&store, &json!({ "filename": "a.txt", "input": "x", "selection": made["selection"] })), Err(UpErr::BadInput));
        let _ = fs::remove_dir_all(&store);
    }

    #[test]
    fn a_run_that_is_uploading_cannot_be_started_again() {
        let id = "11111111-2222-3333-4444-555555555555";
        let first = Uploading::start(id).unwrap();
        assert_eq!(Uploading::start(id).err(), Some(UpErr::Busy));
        drop(first);
        assert!(Uploading::start(id).is_ok());
    }

    #[test]
    fn only_the_newest_twenty_runs_are_kept_and_a_folder_without_meta_is_not_a_run() {
        let store = scratch("runs-prune");
        let base = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let mut ids = Vec::new();
        for i in 0..25u64 {
            let id = format!("00000000-0000-4000-8000-{i:012x}");
            let run = runs_dir(&store).join(&id);
            fs::create_dir_all(&run).unwrap();
            let meta = run.join("meta.json");
            fs::write(&meta, b"{}").unwrap();
            fs::File::options().write(true).open(&meta).unwrap().set_modified(base + std::time::Duration::from_secs(i * 60)).unwrap();
            ids.push(id);
        }
        fs::create_dir_all(runs_dir(&store).join("not-a-run")).unwrap();
        prune(&store, KEEP, &ids[0]);
        let left: Vec<bool> = ids.iter().map(|id| runs_dir(&store).join(id).exists()).collect();
        assert_eq!(left.iter().filter(|x| **x).count(), KEEP + 1, "the newest 20 and the spared oldest");
        assert!(left[0] && !left[1] && !left[4] && left[5] && left[24]);
        assert!(runs_dir(&store).join("not-a-run").exists());
        assert_eq!(list_runs(&store)["runs"].as_array().unwrap().len(), KEEP + 1);
        let _ = fs::remove_dir_all(&store);
    }
}
