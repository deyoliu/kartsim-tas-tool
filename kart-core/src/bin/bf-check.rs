//! The Rust bruteforce and auto-advance against tools/tas-bruteforce.mjs and tools/tas-advance.mjs, on
//! kart-core/data/bf/cases.json from kart-core/tools/bf-dump.mjs (issue #8 P3a).
//! Usage (from kart-core/): bf-check <KartSim dir> [cases.json]
//! Every case has an evaluation budget, so a search is a function of its seed: each message of every search
//! (ready, improvements with their inputs, done) and each auto-advance report must be the same, numbers by their bits.
//! Timing fields and the ready message's echo of the parameters are left out.
use kart_core::physics::{diff::differences, race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::advance::{self, Options};
use kart_core::tas::bruteforce::{Bruteforce, Params};
use kart_core::tas::session::{parse_frames, TasSession};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

/// The message without what may differ between runs: timing, and the ready message's echo of the parameters.
fn comparable(mut m: Value) -> Value {
    if let Some(o) = m.as_object_mut() { o.remove("elapsed"); if o.get("type").and_then(Value::as_str) == Some("ready") { o.remove("params"); } }
    if let Some(r) = m.get_mut("report").and_then(Value::as_object_mut) { r.remove("elapsed"); }
    m
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let kartsim = Path::new(&args[1]);
    let file = args.get(2).map_or("data/bf/cases.json", String::as_str);
    let cases: Value = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(file)?))?;
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), 1587)?;
    let mut tracks: HashMap<String, (Track, Course)> = HashMap::new();
    for c in cases["searches"].as_array().unwrap().iter().chain(cases["advances"].as_array().unwrap()) {
        let id = c["track"].as_str().ok_or("track")?.to_owned();
        if !tracks.contains_key(&id) { let track = Track::load(kartsim, &id)?; let course = Course::new(&track.route); tracks.insert(id, (track, course)); }
    }
    let mut failures = 0;
    let mut report = |name: &str, diffs: Vec<String>, what: String| {
        if diffs.is_empty() { println!("{name}: same ({what})"); } else { failures += 1; println!("{name}: DIFFERENT ({what})\n  {}", diffs.join("\n  ")); }
    };

    for c in cases["searches"].as_array().unwrap() {
        let (track, course) = &tracks[c["track"].as_str().unwrap()];
        let name = c["name"].as_str().unwrap();
        let inputs = parse_frames(&c["inputs"])?;
        let mut session = TasSession::new(track, course, &kart, 1587, 2.0, inputs, 16);
        let mut params = c["params"].clone();
        if let Some(g) = params["score"]["gate"].as_str() { // 'at <frame>': the section at that frame, as the dump resolved it
            let frame: usize = g.trim_start_matches("at ").parse()?;
            params["score"]["gate"] = session.rows[frame].section.into();
        }
        let clock = Instant::now();
        let mut got = Vec::new();
        match Bruteforce::new(&mut session, Params::parse(&params)?) {
            Ok(mut search) => search.run(&mut |m| if m["type"] != "progress" { got.push(comparable(m)) }, &|| false),
            Err(e) => { report(name, vec![format!("the search did not start: {e}")], String::new()); continue; }
        }
        let expected: Vec<Value> = c["messages"].as_array().unwrap().iter().cloned().map(comparable).collect();
        let mut diffs = Vec::new();
        if expected.len() != got.len() { diffs.push(format!("{} messages vs {}", expected.len(), got.len())); }
        for (i, (e, g)) in expected.iter().zip(&got).enumerate() { diffs.extend(differences(e, g, 8).into_iter().map(|d| format!("message {i} ({}){d}", e["type"]))); }
        let done = got.last().cloned().unwrap_or_default();
        report(name, diffs, format!("{} evals, {} improvements, rejects {}, Rust {} ms", done["evals"], done["accepted"], done["rejects"], clock.elapsed().as_millis()));
    }

    for c in cases["advances"].as_array().unwrap() {
        let (track, course) = &tracks[c["track"].as_str().unwrap()];
        let name = c["name"].as_str().unwrap();
        let inputs = parse_frames(&c["inputs"])?;
        let options = Options::parse(&c["params"])?;
        let mut sessions: Vec<TasSession> = (0..options.workers).map(|_| TasSession::new(track, course, &kart, 1587, 2.0, inputs.clone(), 16)).collect();
        let clock = Instant::now();
        let got = comparable(serde_json::json!({ "report": advance::run(&mut sessions, inputs, &options, &AtomicBool::new(false), &mut |_| {}) }));
        let expected = comparable(serde_json::json!({ "report": c["report"] }));
        let r = &got["report"];
        report(name, differences(&expected, &got, 12), format!("{} windows, {} -> {} frames, verify {}, Rust {} ms",
            r["windows"].as_array().map_or(0, Vec::len), r["initial"]["finishFrame"], r["final"]["finishFrame"], r["verify"]["match"], clock.elapsed().as_millis()));
    }
    println!("peak memory {} MB", kart_core::peak_memory_bytes() / (1 << 20));
    if failures > 0 { return Err(format!("{failures} cases differ").into()); }
    Ok(())
}
