//! tools/tas-advance.mjs on the Rust core: walk the race corner by corner and bruteforce each one, fixing the best
//! result before moving on. planWindow reads the telemetry (a drift is `slide` > 0) and returns the next window after
//! a cursor; every window runs one bruteforce per worker (same inputs, different seeds), keeps the best and re-plans.
//! The search's tail veto keeps every kept result finishing legally no later than its window's starting keys, so the
//! stitched race finishes and is never slower than the input. See the JS file's header for the parameters.
//! plan 'checkpoints' (#9, the owner's TrackMania way): one window per checkpoint segment from GO, no tail veto, the
//! AI (ai.rs) or the old keys moved in time driving on after each kept segment, back to the starting keys when behind
//! at a segment's end gate, and the fastest whole race seen at the end; see the JS header.
//! With `maxEvals` (an evaluation budget per search instead of `seconds`) it gives the same windows as the JS.
use super::ai::{drive, Policy};
use super::bruteforce::{Bruteforce, Params};
use super::gates::{gate_crossings, gates_crossed};
use super::session::{Frame, Row, TasSession};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Instant;

const FRAME_S: f64 = 0.016;
const NITRO: [u8; 3] = [3, 4, 10];

/// ADVANCE_DEFAULTS overlaid with the request's params, checked as advanceOptions checks them.
#[derive(Clone, Debug)]
pub struct Options {
    pub seconds: f64, pub workers: usize, pub gate_scoring: bool,
    pub lead: i64, pub overlap: i64, pub merge_gap: i64, pub finish_near: i64, pub max_span: i64, pub min_drift: i64, pub flicker: i64,
    pub link_ms: f64, pub stable_frames: i64, pub modify_count: u64, pub max_shift: u64, pub seed: u64, pub max_windows: Option<u64>,
    pub from: Option<i64>, pub to: Option<i64>, pub total_seconds: Option<f64>, pub speed_tolerance: Option<f64>, pub keys: Value, pub max_evals: Option<u64>,
    pub checkpoints: Option<Vec<usize>>, pub nitro_value: f64, pub lookahead: usize, pub swing: bool, pub corner: bool, pub link: bool, pub segment_seconds: Option<Vec<f64>>, pub policy: Option<String>, pub ai_samples: u64, pub wall_free: Vec<(u16, u16)>,
}

impl Options {
    pub fn parse(params: &Value) -> Result<Options, String> {
        let get = |k: &str| params.get(k).filter(|v| !v.is_null());
        let int = |k: &str, min: i64, default: i64| -> Result<i64, String> {
            // Number.isInteger: 2.0 is an integer
            match get(k) { None => Ok(default), Some(v) => v.as_f64().filter(|n| n.fract() == 0.0 && *n >= min as f64).map(|n| n as i64)
                .ok_or_else(|| format!("自動推進參數 {k} 要是{}：{v}", if min == 0 { ">= 0 的整數" } else { ">= 1 的整數" })) }
        };
        let opt_int = |k: &str, min: i64| -> Result<Option<i64>, String> { if get(k).is_none() { Ok(None) } else { int(k, min, 0).map(Some) } };
        let opt_num = |k: &str| -> Result<Option<f64>, String> {
            match get(k) { None => Ok(None), Some(v) => v.as_f64().filter(|n| n.is_finite() && *n >= 0.0).map(Some).ok_or_else(|| format!("自動推進參數 {k} 要是>= 0 的數：{v}")) }
        };
        let workers = int("workers", 1, 2)?;
        if workers > 16 { return Err(format!("自動推進參數 workers 要是1 到 16 的整數：{workers}")); }
        let seconds = match get("seconds") { None => 60.0, Some(v) => v.as_f64().filter(|n| n.is_finite() && *n > 0.0).ok_or_else(|| format!("自動推進參數 seconds 要是正數：{v}"))? };
        let scoring = match get("scoring") { None => "exit", Some(v) => v.as_str().filter(|s| *s == "exit" || *s == "gate").ok_or_else(|| format!("自動推進參數 scoring 要是'exit' 或 'gate'：{v}"))? };
        let keys = match get("keys") {
            None => Value::Null,
            Some(v) if v.as_array().is_some_and(|a| a.iter().all(Value::is_string)) => v.clone(),
            Some(v) => return Err(format!("自動推進參數 keys 要是鍵名的陣列：{v}")),
        };
        let plan = match get("plan") { None => "corners", Some(v) => v.as_str().filter(|s| *s == "corners" || *s == "checkpoints").ok_or_else(|| format!("自動推進參數 plan 要是'corners' 或 'checkpoints'：{v}"))? };
        let checkpoints = match get("checkpoints") {
            None => None,
            Some(v) => Some(v.as_array().filter(|a| !a.is_empty()).and_then(|a| a.iter().map(|g| g.as_f64().filter(|n| n.fract() == 0.0 && *n >= 0.0).map(|n| n as usize)).collect::<Option<Vec<_>>>())
                .ok_or_else(|| format!("自動推進參數 checkpoints 要是路段門編號的陣列：{v}"))?),
        };
        if plan == "checkpoints" && checkpoints.is_none() { return Err("自動推進 plan checkpoints 要給 checkpoints".into()); }
        let swing = match get("swing") { None => true, Some(v) => v.as_bool().ok_or_else(|| format!("自動推進參數 swing 要是true 或 false：{v}"))? };
        let corner = match get("corner") { None => true, Some(v) => v.as_bool().ok_or_else(|| format!("自動推進參數 corner 要是true 或 false：{v}"))? };
        let link = match get("link") { None => true, Some(v) => v.as_bool().ok_or_else(|| format!("自動推進參數 link 要是true 或 false：{v}"))? };
        let wall_free = match get("wallFree") {
            None => Vec::new(),
            Some(v) => v.as_array().and_then(|a| a.iter().map(|r| { let r = r.as_array()?; let (x, y) = (r.first()?.as_u64()?, r.get(1)?.as_u64()?); (x <= y && y <= u16::MAX as u64).then_some((x as u16, y as u16)) }).collect::<Option<Vec<_>>>())
                .ok_or_else(|| format!("自動推進參數 wallFree 要是 [[第一個路段, 最後一個路段], ...]：{v}"))?,
        };
        let segment_seconds = match get("segmentSeconds") {
            None => None,
            Some(v) => Some(v.as_array().and_then(|a| a.iter().map(|x| x.as_f64().filter(|n| *n > 0.0)).collect::<Option<Vec<_>>>())
                .ok_or_else(|| format!("自動推進參數 segmentSeconds 要是正數陣列（每個檢查點段的秒數）：{v}"))?),
        };
        let policy = match get("policy") { None => None, Some(v) => Some(v.as_str().ok_or_else(|| format!("自動推進參數 policy 要是AI 策略檔的路徑：{v}"))?.to_owned()) };
        let infinite_or = |k: &str| -> Result<Option<i64>, String> { if get(k).and_then(Value::as_str) == Some("Infinity") { Ok(None) } else { opt_int(k, 1) } };
        Ok(Options {
            seconds, workers: workers as usize, gate_scoring: scoring == "gate",
            lead: int("lead", 0, 75)?, overlap: int("overlap", 0, 45)?, merge_gap: int("mergeGap", 0, 90)?, finish_near: int("finishNear", 0, 240)?,
            max_span: int("maxSpan", 0, 360)?, min_drift: int("minDrift", 0, 25)?, flicker: int("flicker", 0, 3)?, link_ms: int("linkMs", 0, 1500)? as f64,
            stable_frames: int("stableFrames", 1, 3)?, modify_count: int("modifyCount", 1, 2)? as u64, max_shift: int("maxShift", 1, 6)? as u64,
            seed: int("seed", 0, 1)? as u64, max_windows: infinite_or("maxWindows")?.map(|n| n as u64), from: opt_int("from", 0)?, to: infinite_or("to")?,
            total_seconds: opt_num("totalSeconds")?, speed_tolerance: opt_num("speedTolerance")?, keys, max_evals: get("maxEvals").and_then(Value::as_u64),
            checkpoints: if plan == "checkpoints" { checkpoints } else { None }, nitro_value: opt_num("nitroValue")?.unwrap_or(0.0),
            lookahead: int("lookahead", 0, 0)? as usize, swing, corner, link, segment_seconds, policy, ai_samples: int("aiSamples", 0, 6)? as u64, wall_free,
        })
    }
}

/// The columns a plan reads: the session's telemetry rows up to `simulated`, the route graph and the race's totals.
pub struct Analysis { pub rows: Vec<Row>, pub next: Vec<Vec<usize>>, pub simulated: usize, pub finish_frame: Option<usize>, pub collisions: f64, pub illegal: Option<(usize, u8)> }

fn analyze(session: &mut TasSession, inputs: &[Frame]) -> Analysis {
    session.set_inputs(inputs.to_vec());
    Analysis { rows: session.rows[..=session.simulated].to_vec(), next: session.route_next(), simulated: session.simulated,
        finish_frame: session.finish_frame, collisions: session.rows[session.simulated].collisions as f64, illegal: session.first_illegal }
}

#[derive(Clone, Copy, Debug)]
struct Corner { entry: i64, exit: i64, runs: i64 }

/// driftRuns: drift runs [entry, exit] of at least minDrift frames; flicker of up to `flicker` frames is bridged.
fn drift_runs(rows: &[Row], last: i64, o: &Options) -> Vec<Corner> {
    let (mut runs, mut start, mut gap) = (Vec::new(), -1i64, 0i64);
    for f in 0..=last + 1 {
        let on = f <= last && rows[f as usize].slide > 0;
        if on { if start < 0 { start = f; } gap = 0; continue; }
        if start < 0 { continue; }
        if f <= last { gap += 1; if gap <= o.flicker { continue; } }
        let exit = f - gap;
        if exit - start + 1 >= o.min_drift { runs.push(Corner { entry: start, exit, runs: 1 }); }
        start = -1;
        gap = 0;
    }
    runs
}

/// corners: drift runs closer than mergeGap frames are one corner, as long as it spans at most maxSpan frames.
fn corners(rows: &[Row], last: i64, o: &Options) -> Vec<Corner> {
    let mut out: Vec<Corner> = Vec::new();
    for run in drift_runs(rows, last, o) {
        match out.last_mut() {
            Some(prev) if run.entry - prev.exit < o.merge_gap && run.exit - prev.entry < o.max_span => { prev.exit = run.exit; prev.runs += 1; }
            _ => out.push(run),
        }
    }
    out
}

fn stable(r: &Row, o: &Options) -> bool { r.slide == 0 && r.exit_win == 0 && NITRO.contains(&r.state) && r.boost_ms as f64 > o.link_ms }

/// stableFrame: the first frame in [from, limit) stable for stableFrames frames in a row, or -1.
fn stable_frame(rows: &[Row], from: i64, limit: i64, o: &Options) -> i64 {
    let mut run = 0;
    let mut f = from;
    while f < limit {
        run = if stable(&rows[f as usize], o) { run + 1 } else { 0 };
        if run >= o.stable_frames { return f - o.stable_frames + 1; }
        f += 1;
    }
    -1
}

#[derive(Clone, Copy, Debug)]
pub struct Cursor { pub progress: f64, pub exit: f64 }

/// planWindow: the next window whose corner enters after `cursor` (and inside [range.0, range.1)), or None.
fn plan_window(an: &Analysis, o: &Options, cursor: Cursor, range: (i64, i64)) -> Option<Value> {
    let c = &an.rows;
    let last = an.simulated as i64;
    let all = corners(c, last, o);
    let mut i = all.iter().position(|k| k.entry >= range.0 && k.entry < range.1 && (c[k.entry as usize].progress as f64) > cursor.progress)?;
    let (entry, mut exit, mut runs) = (all[i].entry, all[i].exit, all[i].runs);
    let cursor_after = |exit: i64| json!({ "progress": c[exit as usize].progress as f64, "exit": exit });
    let mut score_frame;
    let mut relaxed = false;
    loop {
        let limit = all.get(i + 1).map_or(last + 1, |k| k.entry);
        score_frame = stable_frame(c, exit + 1, limit, o);
        if score_frame >= 0 || all.get(i + 1).is_none() || all[i + 1].exit - entry > 2 * o.max_span { break; }
        i += 1;
        exit = all[i].exit;
        runs += all[i].runs;
    }
    if score_frame < 0 && (all.get(i + 1).is_some() || an.finish_frame.is_none()) {
        let limit = all.get(i + 1).map_or(last + 1, |k| k.entry);
        let mut n = 0;
        let mut f = exit + 1;
        while f < limit {
            n = if c[f as usize].slide == 0 && c[f as usize].exit_win == 0 { n + 1 } else { 0 };
            if n >= o.stable_frames { score_frame = f - o.stable_frames + 1; relaxed = true; break; }
            f += 1;
        }
    }
    let mut score;
    if score_frame >= 0 { score = json!({ "at": "frame", "frame": score_frame }); }
    else if let Some(finish) = an.finish_frame { score_frame = finish as i64; score = json!({ "at": "finish" }); }
    else { return Some(json!({ "skipped": "no stable score point", "entry": entry, "exit": exit, "cursor": cursor_after(exit) })); }
    let mut nitro_start = exit;
    while nitro_start < score_frame && !NITRO.contains(&c[nitro_start as usize].state) { nitro_start += 1; }
    let to = (exit + 1).max(score_frame.min(nitro_start + 10));
    let from = 0.max(if cursor.exit.is_finite() { (entry - o.lead).min(cursor.exit as i64 - o.overlap) } else { entry - o.lead });
    if o.gate_scoring {
        let mut f = to + 1;
        while f <= last && c[f as usize].section == c[f as usize - 1].section { f += 1; }
        if f > last { return Some(json!({ "skipped": "no gate after the window", "entry": entry, "exit": exit, "cursor": cursor_after(exit) })); }
        let gate = c[f as usize - 1].section as usize;
        let sections: Vec<u16> = c.iter().map(|r| r.section).collect();
        score = json!({ "at": "gate", "gate": gate, "occurrence": gate_crossings(&sections, gate, &an.next, f as usize).len() as i64 - 1 });
        score_frame = f;
    }
    if score["at"] != "finish" { if let Some(finish) = an.finish_frame { if finish as i64 - score_frame < o.finish_near { score = json!({ "at": "finish" }); score_frame = finish as i64; } } }
    Some(json!({ "entry": entry, "exit": exit, "corners": runs, "from": from, "to": to, "score": score, "scoreFrame": score_frame, "relaxed": relaxed, "cursor": cursor_after(exit) }))
}

/// checkpointCuts: the checkpoint crossings of a run, in order: (frame, gate) (a one-gate skip counts).
fn checkpoint_cuts(an: &Analysis, gates: &[usize]) -> Vec<(usize, usize)> {
    let last = an.finish_frame.unwrap_or(an.simulated);
    let mut cuts = Vec::new();
    for f in 1..=last {
        let (a, b) = (an.rows[f - 1].section as usize, an.rows[f].section as usize);
        if a != b { for g in gates_crossed(&an.next, a, b) { if gates.contains(&g) { cuts.push((f, g)); } } }
    }
    cuts
}

/// planCheckpoint: the window of checkpoint segment `cursor` (or the first one after it inside `range`), or None.
fn plan_checkpoint(an: &Analysis, o: &Options, gates: &[usize], cursor: usize, range: (i64, i64)) -> Option<Value> {
    let cuts = checkpoint_cuts(an, gates);
    let finish = an.finish_frame.unwrap_or(an.simulated) as i64;
    let mut bounds = vec![0i64];
    bounds.extend(cuts.iter().map(|c| c.0 as i64));
    bounds.push(finish);
    for k in cursor..bounds.len() - 1 {
        if bounds[k + 1] <= range.0 { continue; }
        if bounds[k] >= range.1 { return None; }
        let end = k + o.lookahead;
        let (score, score_frame) = match cuts.get(end) { Some(&(f, g)) => (json!({ "at": "gate", "gate": g }), f as i64), None => (json!({ "at": "finish" }), finish) };
        return Some(json!({ "segment": k, "from": 0.max(bounds[k] - o.overlap), "to": bounds[k + 1], "score": score, "scoreFrame": score_frame, "cursor": k + 1 }));
    }
    None
}

/// retime: keys moved `shift` frames earlier (later when negative) from frame `at` on.
fn retime(keys: &[Frame], at: usize, shift: i64) -> Vec<Frame> {
    if shift == 0 || at >= keys.len() { return keys.to_vec(); }
    let mut out = keys[..at].to_vec();
    if shift > 0 { out.extend_from_slice(&keys[(at + shift as usize).min(keys.len())..]); }
    else { out.extend(std::iter::repeat_n(keys[at], (-shift) as usize)); out.extend_from_slice(&keys[at..]); }
    out
}

/// The worker's drive: `keys` up to frame `from`, then the policy drives on (with `sample`, drawing its actions).
fn drive_on(session: &mut TasSession, keys: &[Frame], from: usize, policy: &Policy, sample: Option<u32>) -> Vec<Frame> {
    session.set_inputs(keys.to_vec());
    let snap = session.restore(from);
    let race = session.race();
    for f in snap..from { race.press_keys(&keys[f]); race.frame(); }
    let mut out = keys[..from.min(keys.len())].to_vec();
    out.extend(drive(race, policy, 20_000, sample).keys);
    out
}

/// secondsEarlier: how much earlier the new run reaches the progress the old run had at `frame`; None when it never does.
fn seconds_earlier(before: &Analysis, after: &Analysis, frame: usize) -> Option<f64> {
    let target = before.rows[frame].progress as f64;
    let p = |f: usize| after.rows[f].progress as f64;
    let mut f = 1.max(frame as i64 - 600) as usize;
    while f <= after.simulated && p(f) < target { f += 1; }
    if f > after.simulated { return None; }
    let t = if p(f) == p(f - 1) { f as f64 } else { (f - 1) as f64 + (target - p(f - 1)) / (p(f) - p(f - 1)) };
    Some((frame as f64 - t) * FRAME_S)
}

fn sum_into(into: &mut Map<String, Value>, from: &Value) {
    if let Some(o) = from.as_object() { for (k, v) in o { let n = into.get(k).and_then(Value::as_f64).unwrap_or(0.0) + v.as_f64().unwrap_or(0.0); into.insert(k.clone(), json!(n)); } }
}

fn merge(mut a: Value, b: &Value) -> Value { for (k, v) in b.as_object().unwrap() { a[k] = v.clone(); } a }

/// One search per worker session on `inputs`, in parallel; each result is the search's 'done' message or an error.
/// Progress messages arrive on `progress` as (worker, message) while they run.
fn search_all(sessions: &mut [TasSession], inputs: &[Frame], params: &[Value], stop: &AtomicBool, progress: &mut dyn FnMut(usize, Value)) -> Vec<Result<Value, String>> {
    let (tx, rx) = mpsc::channel::<(usize, Value)>();
    std::thread::scope(|scope| {
        let handles: Vec<_> = sessions.iter_mut().zip(params).enumerate().map(|(k, (session, p))| {
            let tx = tx.clone();
            scope.spawn(move || -> Result<Value, String> {
                session.set_inputs(inputs.to_vec());
                let mut search = Bruteforce::new(session, Params::parse(p)?)?;
                let mut done = None;
                search.run(&mut |m| { if m["type"] == "done" { done = Some(m); } else if m["type"] == "progress" { let _ = tx.send((k, m)); } }, &|| stop.load(Ordering::Relaxed));
                done.ok_or_else(|| "the search ended without a result".to_string())
            })
        }).collect();
        drop(tx);
        for (k, m) in rx { progress(k, m); }
        handles.into_iter().map(|h| h.join().unwrap_or_else(|_| Err("the search crashed".into()))).collect()
    })
}

/// startAdvance's run: `sessions` are the worker sessions (one per worker, opened on the inputs); `emit` gets opened,
/// plan, progress, window and done (with the report), or error. Returns the report.
pub fn run(sessions: &mut [TasSession], start: Vec<Frame>, o: &Options, stop: &AtomicBool, emit: &mut dyn FnMut(Value)) -> Value {
    match advance(sessions, start, o, stop, emit) {
        Ok(report) => report,
        Err(e) => { emit(json!({ "type": "error", "message": e })); json!({ "error": e, "stopped": stop.load(Ordering::Relaxed) }) }
    }
}

fn advance(sessions: &mut [TasSession], start: Vec<Frame>, o: &Options, stop: &AtomicBool, emit: &mut dyn FnMut(Value)) -> Result<Value, String> {
    let started = Instant::now();
    let elapsed = || started.elapsed().as_secs_f64();
    let mut inputs = start.clone();
    let mut an = analyze(&mut sessions[0], &inputs);
    if an.finish_frame.is_none() || an.illegal.is_some() {
        let why = match an.illegal { Some((f, r)) => format!("第 {f} 格 {}", super::session::ILLEGAL[r as usize]), None => "沒有完賽".into() };
        return Err(format!("自動推進要從一份合法完賽的按鍵開始（{why}）"));
    }
    let policy = match &o.policy { Some(path) => Some(Policy::load(std::path::Path::new(path)).map_err(|e| format!("AI 接手失敗：{e}"))?), None => None };
    let initial = json!({ "finishFrame": an.finish_frame, "collisions": an.collisions });
    emit(json!({ "type": "opened", "workers": o.workers, "initial": initial }));
    let mut windows: Vec<Value> = Vec::new();
    let mut cursor = Cursor { progress: f64::NEG_INFINITY, exit: f64::NEG_INFINITY };
    let mut segment_cursor = 0usize;
    let mut index: u64 = 0;
    let range = (o.from.unwrap_or(0), o.to.unwrap_or(i64::MAX));
    let gates = o.checkpoints.clone();
    let segments = gates.is_some();
    let gates = gates.unwrap_or_default();
    let start_cuts = if segments { checkpoint_cuts(&an, &gates) } else { Vec::new() };
    let mut at_start = true; // `inputs` are the starting keys
    let mut fastest: (Vec<Frame>, usize) = (start.clone(), an.finish_frame.unwrap()); // segments: the fastest legal finish seen
    let mut undo: Option<(Vec<Frame>, Analysis, bool, usize)> = None; // segments: before the last kept window (its index in `windows`)
    while !stop.load(Ordering::Relaxed) && o.max_windows.is_none_or(|m| (windows.len() as u64) < m) && !o.total_seconds.is_some_and(|t| t > 0.0 && elapsed() > t) {
        let plan = if segments { plan_checkpoint(&an, o, &gates, segment_cursor, range) } else { plan_window(&an, o, cursor, range) };
        let Some(plan) = plan else { break };
        if segments { segment_cursor = plan["cursor"].as_u64().unwrap() as usize; }
        else { cursor = Cursor { progress: plan["cursor"]["progress"].as_f64().unwrap(), exit: plan["cursor"]["exit"].as_f64().unwrap() }; }
        if plan.get("skipped").is_some() {
            let record = merge(json!({ "index": index }), &merge(plan, &json!({ "evals": 0, "accepted": 0, "rejects": {} })));
            index += 1;
            emit(merge(json!({ "type": "window" }), &record));
            windows.push(record);
            continue;
        }
        let score_frame = plan["scoreFrame"].as_u64().unwrap() as usize;
        let mut conditions = json!({ "keepNitro": true });
        if let Some(tol) = o.speed_tolerance { if plan["score"]["at"] != "finish" { conditions["minKmh"] = json!(an.rows[score_frame].kmh as f64 - tol); } }
        emit(merge(json!({ "type": "plan", "index": index }), &plan));
        let seconds = segments.then(|| plan["segment"].as_u64().and_then(|k| o.segment_seconds.as_ref()?.get(k as usize).copied())).flatten().unwrap_or(o.seconds);
        let params: Vec<Value> = (0..sessions.len()).map(|k| {
            let seed = (o.seed + k as u64 * 7919 + index * 104729) as u32;
            let mut p = json!({ "from": plan["from"], "to": plan["to"], "score": plan["score"], "conditions": conditions, "seconds": seconds, "modifyCount": o.modify_count,
                "maxShift": o.max_shift, "keys": o.keys, "seed": seed, "maxEvals": o.max_evals });
            if segments { p["tailVeto"] = json!(false); p["nitroValue"] = json!(o.nitro_value); p["swing"] = json!(o.swing); p["corner"] = json!(o.corner); p["link"] = json!(o.link); p["wallFree"] = json!(o.wall_free); }
            p
        }).collect();
        let mut latest: Vec<Option<Value>> = vec![None; sessions.len()];
        let window_index = index;
        let results = search_all(sessions, &inputs, &params, stop, &mut |k, m| {
            latest[k] = Some(m.clone());
            let sum = |key: &str| latest.iter().map(|p| p.as_ref().and_then(|p| p[key].as_f64()).unwrap_or(0.0)).sum::<f64>();
            emit(json!({ "type": "progress", "window": window_index, "evals": sum("evals"), "accepted": sum("accepted"), "elapsed": m["elapsed"], "best": m["best"] }));
        });
        let failed = results.iter().find_map(|r| r.as_ref().err().cloned());
        let good: Vec<&Value> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
        let mut rejects = Map::new();
        for r in &good { sum_into(&mut rejects, &r["rejects"]); }
        let mut record = json!({ "index": index, "from": plan["from"], "to": plan["to"], "score": plan["score"], "scoreFrame": plan["scoreFrame"],
            "evals": good.iter().map(|r| r["evals"].as_f64().unwrap_or(0.0)).sum::<f64>(),
            "accepted": good.iter().map(|r| r["accepted"].as_f64().unwrap_or(0.0)).sum::<f64>(), "rejects": rejects });
        for k in ["segment", "entry", "exit", "corners"] { if let Some(v) = plan.get(k) { record[k] = v.clone(); } }
        index += 1;
        if good.is_empty() && segments && undo.is_some() { // the kept window before left keys that cannot reach this score point
            let (keys, before, was_start, at) = undo.take().unwrap();
            windows[at]["undone"] = failed.map_or(json!(true), |m| json!(m));
            inputs = keys; an = before; at_start = was_start; segment_cursor = plan["segment"].as_u64().unwrap() as usize;
            continue;
        }
        if good.is_empty() {
            record["error"] = json!(failed);
            emit(merge(json!({ "type": "window" }), &record));
            windows.push(record);
            continue;
        }
        let win = good.iter().copied().reduce(|a, b| if b["gain"].as_f64() > a["gain"].as_f64() { b } else { a }).unwrap();
        record["collisionsBefore"] = win["collisionsBefore"].clone();
        record["collisionsAt"] = win["collisions"].clone();
        undo = None;
        let gain = win["gain"].as_f64().unwrap_or(0.0);
        let win_inputs = || -> Result<Vec<Frame>, String> { serde_json::from_value(win["inputs"].clone()).map_err(|e| e.to_string()) };
        if gain > 0.0 && segments { // no veto: the next window starts on whichever reaches the next checkpoint first
            let segment = plan["segment"].as_u64().unwrap() as usize;
            let to = plan["to"].as_u64().unwrap() as usize;
            let gate = plan["score"]["at"] == "gate";
            let (before_crossing, crossing) = (win["crossingBefore"].as_f64().unwrap_or(0.0), win["crossing"].as_f64().unwrap_or(0.0));
            let shift = if gate { crate::math::round(before_crossing - crossing) as i64 } else { 0 };
            let keys = win_inputs()?;
            // the old keys moved in time, then the AI's argmax and aiSamples draws (as tas-advance.mjs), on the sessions in turn
            let mut seeds: Vec<(Vec<Frame>, String, Option<u32>)> = Vec::new();
            if !gate { seeds.push((keys.clone(), "AI".into(), None)); } else {
                seeds.push((retime(&keys, crossing.ceil() as usize + 1, shift), "old keys".into(), None));
                if policy.is_some() {
                    let window = record["index"].as_u64().unwrap();
                    seeds.push((Vec::new(), "AI".into(), None));
                    for i in 0..o.ai_samples { let s = (o.seed * 7919 + window * 101 + i + 1) as u32; seeds.push((Vec::new(), format!("AI {s}"), Some(s))); }
                }
            }
            let n = sessions.len();
            let mut analyzed: Vec<(usize, Vec<Frame>, Analysis, usize)> = std::thread::scope(|scope| {
                let handles: Vec<_> = sessions.iter_mut().enumerate().map(|(w, session)| {
                    let (seeds, keys, policy, gates) = (&seeds, &keys, &policy, &gates);
                    scope.spawn(move || {
                        let mut out = Vec::new();
                        for (i, (k, label, sample)) in seeds.iter().enumerate().filter(|(i, _)| i % n == w) {
                            let k = if label.starts_with("AI") && gate { drive_on(session, keys, to, policy.as_ref().unwrap(), *sample) } else { k.clone() };
                            let a = analyze(session, &k);
                            let next = checkpoint_cuts(&a, gates).get(segment + 1).map(|c| c.0).or(a.finish_frame).unwrap_or(usize::MAX);
                            out.push((i, k, a, next));
                        }
                        out
                    })
                }).collect();
                handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
            });
            analyzed.sort_by_key(|x| x.0);
            for (_, k, a, _) in &analyzed {
                if let (Some(f), None) = (a.finish_frame, a.illegal) { if f < fastest.1 { fastest = (k.clone(), f); } }
            }
            let mut pick: Option<(Vec<Frame>, Analysis, usize, String)> = None;
            for (i, k, a, next) in analyzed {
                if pick.as_ref().is_none_or(|p| next < p.2) { pick = Some((k, a, next, seeds[i].1.clone())); }
            }
            let (keys, a, _, seed) = pick.unwrap();
            undo = Some((std::mem::replace(&mut inputs, keys), std::mem::replace(&mut an, a), at_start, windows.len()));
            at_start = false;
            record["seed"] = json!(seed);
            record["gainSeconds"] = if gate { json!((before_crossing - crossing) * FRAME_S) } else { win["gain"].clone() };
            record["scoreGain"] = win["gain"].clone();
            record["shift"] = json!(shift);
        } else if gain > 0.0 {
            let next_inputs = win_inputs()?;
            let after = analyze(&mut sessions[0], &next_inputs);
            record["gainSeconds"] = if plan["score"]["at"] == "frame" { json!(seconds_earlier(&an, &after, score_frame)) } else { win["gain"].clone() };
            inputs = next_inputs;
            an = after;
            at_start = false;
        } else { record["gainSeconds"] = json!(0); }
        if segments { // TrackMania's rule: behind the starting race at this segment's end gate -> back to the starting race
            let segment = plan["segment"].as_u64().unwrap() as usize;
            let now = checkpoint_cuts(&an, &gates).get(segment).map(|c| c.0);
            let then = start_cuts.get(segment).map(|c| c.0);
            record["lead"] = match (now, then) { (Some(n), Some(t)) => json!((t as f64 - n as f64) * FRAME_S), _ => Value::Null };
            let later = match (now, then) { (Some(n), Some(t)) => n > t, (None, Some(_)) => true, _ => false };
            if later && !at_start { inputs = start.clone(); an = analyze(&mut sessions[0], &inputs); at_start = true; undo = None; record["back"] = json!(true); }
        }
        record["finishFrame"] = json!(an.finish_frame);
        record["collisionsTotal"] = json!(an.collisions);
        emit(merge(json!({ "type": "window", "inputs": inputs }), &record));
        windows.push(record);
    }
    if segments && (an.illegal.is_some() || an.finish_frame.is_none_or(|g| fastest.1 < g)) { an = analyze(&mut sessions[0], &fastest.0); inputs = fastest.0; }
    let verify = sessions[0].race_from_go_inputs(&inputs);
    let finished = an.finish_frame.is_some();
    let matched = verify.finished && finished && Some(verify.frames) == an.finish_frame && verify.collisions == an.collisions;
    let report = json!({
        "initial": initial, "final": { "finishFrame": an.finish_frame, "collisions": an.collisions,
            "illegal": an.illegal.map(|(f, r)| json!({ "frame": f, "reason": super::session::ILLEGAL[r as usize] })) },
        "secondsSaved": an.finish_frame.map(|f| (initial["finishFrame"].as_f64().unwrap() - f as f64) * FRAME_S),
        "windows": windows, "verify": { "finished": verify.finished, "frames": verify.frames, "collisions": verify.collisions, "match": matched },
        "stopped": stop.load(Ordering::Relaxed), "elapsed": elapsed(),
        "inputs": match an.finish_frame { Some(f) => inputs[..f.min(inputs.len())].to_vec(), None => inputs },
    });
    emit(json!({ "type": "done", "report": report }));
    Ok(report)
}
