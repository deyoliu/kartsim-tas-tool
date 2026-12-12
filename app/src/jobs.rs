//! Bruteforce and auto-advance jobs on the Rust core (issue #8 P3a): tools/tas-server.mjs's job routes, answered
//! in the shapes it sends. A job runs on its own threads (one TasSession per search worker, on the race's shared
//! read-only track and kart) and keeps what the page polls in one Mutex; the race thread only reads it.
use crate::race::Loaded;
use kart_core::tas::advance::{self, Options};
use kart_core::tas::bruteforce::{Bruteforce, Params};
use kart_core::tas::session::{parse_frames, Frame, TasSession};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

/// What a race the job searches: the loaded track and kart, and the race's setup.
/// `policy`: the track's exported AI (<project>/runs/ai/<track>.policy.json, training/tools/export_policy.py), when there is one.
pub struct Race { pub loaded: Arc<Loaded>, pub vehicle: u32, pub laps: f64, pub policy: Option<String> }

#[derive(Default)]
struct Search { baseline: Value, results: Vec<(Value, Vec<Frame>)>, progress: Vec<Value>, open: usize }

#[derive(Default)]
struct Advance { initial: Value, plan: Value, progress: Value, windows: Vec<Value>, report: Value, inputs: Vec<Frame> }

enum Work { Search(Search), Advance(Advance) }

struct State { status: &'static str, error: Option<String>, work: Work }

struct Job { id: String, params: Value, workers: usize, started: Instant, stop: AtomicBool, state: Mutex<State> }

impl Job {
    fn new(id: String, params: Value, workers: usize, work: Work) -> Arc<Job> {
        Arc::new(Job { id, params, workers, started: Instant::now(), stop: AtomicBool::new(false), state: Mutex::new(State { status: "running", error: None, work }) })
    }
    fn elapsed(&self) -> f64 { self.started.elapsed().as_secs_f64() }
    /// The job's state; a job thread that panicked while holding it leaves it as it was (the race thread must not panic).
    fn state(&self) -> MutexGuard<'_, State> { self.state.lock().unwrap_or_else(PoisonError::into_inner) }
}

/// What a panic carried, for the job's error.
fn panic_text(payload: Box<dyn std::any::Any + Send>) -> String {
    let what = payload.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_default();
    format!("搜尋程式當掉了：{what}")
}

/// Jobs kept for the page to poll; older finished ones are dropped (each improvement holds a whole race's keys).
const KEEP_JOBS: usize = 10;

#[derive(Default)]
pub struct Jobs { jobs: Vec<Arc<Job>>, count: u64 }

impl Jobs {
    pub fn running(&self) -> bool { self.jobs.iter().any(|j| j.state().status == "running") }

    fn add(&mut self, job: Arc<Job>) {
        self.jobs.push(job);
        while self.jobs.len() > KEEP_JOBS { self.jobs.remove(0); } // the oldest; a new job only starts when none runs
    }

    fn get(&self, id: &Value, advance: bool) -> Result<&Arc<Job>, String> {
        let job = id.as_str().and_then(|id| self.jobs.iter().find(|j| j.id == id));
        match job.map(|j| matches!(j.state().work, Work::Advance(_))) {
            Some(a) if a == advance => Ok(job.unwrap()),
            _ if advance => Err("no such auto-advance job".into()),
            _ => Err("no such bruteforce job (auto-advance jobs are under /api/advance)".into()),
        }
    }

    /// The job routes; None for any other route.
    pub fn answer(&mut self, route: &str, body: &Value, race: &Race, inputs: &[Frame]) -> Option<Result<Value, String>> {
        let since = |q: &Value| q["since"].as_str().and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
        Some(match route {
            "POST /api/bf/start" => self.start_search(body, race, inputs),
            "GET /api/bf" => self.get(&body["job"], false).map(|j| search_view(j, since(body))),
            "GET /api/bf/result" => self.get(&body["job"], false).and_then(|j| {
                let id = body["id"].as_str().and_then(|s| s.parse::<usize>().ok());
                let state = j.state();
                let Work::Search(s) = &state.work else { unreachable!() };
                let (r, found) = id.and_then(|i| s.results.get(i)).ok_or("no such result")?;
                Ok(json!({ "inputs": found, "text": r["text"], "notes": r["notes"] }))
            }),
            "POST /api/bf/stop" | "POST /api/advance/stop" => self.get(&body["job"], route == "POST /api/advance/stop").map(|j| {
                j.stop.store(true, Ordering::Relaxed);
                json!({ "job": j.id, "status": j.state().status })
            }),
            "POST /api/advance/start" => self.start_advance(body, race, inputs),
            "GET /api/advance" => self.get(&body["job"], true).map(|j| advance_view(j, since(body))),
            "GET /api/advance/result" => self.get(&body["job"], true).map(|j| {
                let state = j.state();
                let Work::Advance(a) = &state.work else { unreachable!() };
                json!({ "inputs": a.inputs })
            }),
            _ => return None,
        })
    }

    fn body_inputs(body: &Value, inputs: &[Frame]) -> Result<Vec<Frame>, String> {
        match body.get("inputs") { Some(v) if !v.is_null() => parse_frames(v), _ => Ok(inputs.to_vec()) }
    }

    /// tas-server.mjs startJob: `workers` searches on the same inputs, seeds params.seed + w * 7919.
    fn start_search(&mut self, body: &Value, race: &Race, inputs: &[Frame]) -> Result<Value, String> {
        if self.running() { return Err("已經有一個暴力搜尋在跑，先停止它".into()); }
        let inputs = Self::body_inputs(body, inputs)?;
        let params = if body["params"].is_object() { body["params"].clone() } else { json!({}) };
        let workers = body["workers"].as_f64().unwrap_or(2.0).clamp(1.0, 4.0) as usize;
        self.count += 1;
        let job = Job::new(format!("bf{}", self.count), params.clone(), workers, Work::Search(Search { progress: vec![Value::Null; workers], open: workers, ..Default::default() }));
        self.add(job.clone());
        for w in 0..workers {
            let (job, loaded, inputs, (vehicle, laps)) = (job.clone(), race.loaded.clone(), inputs.clone(), (race.vehicle, race.laps));
            let mut p = params.clone();
            p["seed"] = json!(params["seed"].as_f64().unwrap_or(1.0) + (w * 7919) as f64);
            std::thread::spawn(move || {
                // A panic still counts the worker as finished, or the job would stay 'running' and block every later one.
                let error = catch_unwind(AssertUnwindSafe(|| {
                    let mut session = TasSession::new(&loaded.track, &loaded.course, &loaded.kart, vehicle, laps, inputs, 16);
                    let mut search = Bruteforce::new(&mut session, Params::parse(&p)?)?;
                    search.run(&mut |m| on_search_message(&job, w, m), &|| job.stop.load(Ordering::Relaxed));
                    Ok::<(), String>(())
                })).unwrap_or_else(|panic| Err(panic_text(panic))).err();
                let mut guard = job.state();
                let State { status, error: job_error, work } = &mut *guard;
                if error.is_some() { *job_error = error; }
                let Work::Search(s) = work else { unreachable!() };
                s.open -= 1;
                if s.open == 0 { *status = if job_error.is_some() && s.results.is_empty() { "error" } else { "done" }; }
            });
        }
        Ok(json!({ "job": job.id }))
    }

    /// tas-server.mjs startAdvanceJob: the windows one after the other; `inputs` always holds the stitched best so far.
    fn start_advance(&mut self, body: &Value, race: &Race, inputs: &[Frame]) -> Result<Value, String> {
        if self.running() { return Err("已經有一個暴力搜尋在跑，先停止它".into()); }
        let inputs = Self::body_inputs(body, inputs)?;
        let mut params = if body["params"].is_object() { body["params"].clone() } else { json!({}) };
        params["workers"] = json!(body["workers"].as_f64().or(params["workers"].as_f64()).unwrap_or(2.0));
        if params["plan"] == "checkpoints" { // the page sends its edited checkpoints; the AI drives on after each kept segment
            if params["checkpoints"].is_null() { params["checkpoints"] = kart_core::tas::map::checkpoints(&race.loaded.track.route)?["gates"].clone(); }
            if params["policy"].is_null() { if let Some(p) = &race.policy { params["policy"] = json!(p); } }
        }
        let options = Options::parse(&params)?; // bad params fail here, before the job exists
        self.count += 1;
        let job = Job::new(format!("adv{}", self.count), params, options.workers, Work::Advance(Advance { inputs: inputs.clone(), ..Default::default() }));
        self.add(job.clone());
        let (job_ref, loaded, (vehicle, laps)) = (job.clone(), race.loaded.clone(), (race.vehicle, race.laps));
        std::thread::spawn(move || {
            let job = job_ref;
            let report = catch_unwind(AssertUnwindSafe(|| {
                let mut sessions: Vec<TasSession> = (0..options.workers).map(|_| TasSession::new(&loaded.track, &loaded.course, &loaded.kart, vehicle, laps, inputs.clone(), 16)).collect();
                advance::run(&mut sessions, inputs, &options, &job.stop, &mut |m| on_advance_message(&job, m))
            })).unwrap_or_else(|panic| json!({ "error": panic_text(panic) }));
            let mut state = job.state();
            state.error = report["error"].as_str().map(str::to_owned);
            state.status = if state.error.is_some() { "error" } else { "done" };
        });
        Ok(json!({ "job": job.id }))
    }
}

fn on_search_message(job: &Job, worker: usize, mut m: Value) {
    let mut state = job.state();
    let Work::Search(s) = &mut state.work else { unreachable!() };
    match m["type"].as_str() {
        Some("ready") => s.baseline = m["baseline"].take(),
        Some("improvement") => {
            let found = parse_frames(&m["inputs"].take()).unwrap_or_default();
            let o = m.as_object_mut().unwrap();
            o.remove("inputs");
            o.insert("index".into(), json!(s.results.len()));
            o.insert("worker".into(), json!(worker));
            s.results.push((m, found));
        }
        Some("progress") => s.progress[worker] = m,
        _ => {}
    }
}

fn on_advance_message(job: &Job, mut m: Value) {
    let mut state = job.state();
    let Work::Advance(a) = &mut state.work else { unreachable!() };
    match m["type"].as_str() {
        Some("opened") => a.initial = m["initial"].take(),
        Some("plan") => a.plan = m,
        Some("progress") => a.progress = m,
        Some("window") => {
            if let Some(stitched) = m.as_object_mut().unwrap().remove("inputs") { a.inputs = parse_frames(&stitched).unwrap_or_default(); }
            a.windows.push(m);
            a.plan = Value::Null;
            a.progress = Value::Null;
        }
        Some("done") => {
            let mut report = m["report"].take();
            a.inputs = parse_frames(&report["inputs"]).unwrap_or_default();
            report.as_object_mut().unwrap().remove("inputs");
            a.report = report;
        }
        _ => {}
    }
}

/// tas-server.mjs jobView.
fn search_view(job: &Job, since: usize) -> Value {
    let state = job.state();
    let Work::Search(s) = &state.work else { unreachable!() };
    let evals: f64 = s.progress.iter().map(|p| p["evals"].as_f64().unwrap_or(0.0)).sum();
    let mut rejects = Map::new();
    for p in &s.progress {
        for (k, v) in p["rejects"].as_object().into_iter().flatten() {
            let n = rejects.get(k).and_then(Value::as_f64).unwrap_or(0.0) + v.as_f64().unwrap_or(0.0);
            rejects.insert(k.clone(), json!(n));
        }
    }
    json!({ "job": job.id, "status": state.status, "params": job.params, "workers": job.workers, "baseline": s.baseline, "error": state.error,
        "elapsed": job.elapsed(), "evals": evals, "accepted": s.results.len(), "rejects": rejects,
        "results": s.results.iter().skip(since).map(|(r, _)| r).collect::<Vec<_>>() })
}

/// tas-server.mjs advanceView.
fn advance_view(job: &Job, since: usize) -> Value {
    let state = job.state();
    let Work::Advance(a) = &state.work else { unreachable!() };
    json!({ "job": job.id, "status": state.status, "params": job.params, "error": state.error, "elapsed": job.elapsed(), "initial": a.initial,
        "plan": a.plan, "progress": a.progress, "windows": a.windows.iter().skip(since).collect::<Vec<_>>(), "report": a.report })
}
