//! The Rust TAS session against tools/tas-session.mjs, on files from kart-core/tools/tas-dump.mjs (issue #8 P2d).
//! Usage (from kart-core/): tas-check <KartSim dir> [--more <dir>]... <tas dump.json>...   (--more: another folder to look for a track's container in, as race-check)
//! Opens the race on the same inputs, replays the dump's script of edits, and after every step compares the first
//! changed frame, the summary (but the re-simulation time) and the telemetry from that frame on, every number by its bits.
use kart_core::physics::{diff::differences, race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::session::{Frame, TasSession};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Instant;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<String> = std::env::args().collect();
    let mut more: Vec<std::path::PathBuf> = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(std::path::PathBuf::from(args.remove(i + 1))); args.remove(i); }
    let kartsim = Path::new(&args[1]);
    let mut failures = 0;
    for file in &args[2..] {
        let dump: Value = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(file)?))?;
        let id = dump["track"].as_str().ok_or("track")?;
        let vehicle = dump["vehicle"].as_u64().ok_or("vehicle")? as u32;
        let track = Track::load_from(kartsim, id, &more)?;
        let course = Course::new(&track.route);
        let kart = VehicleConstants::load(Path::new("data/vehicles.json"), vehicle)?;
        let inputs: Vec<Frame> = serde_json::from_value(dump["inputs"].clone())?;
        let clock = Instant::now();
        let mut session = TasSession::new(&track, &course, &kart, vehicle, dump["laps"].as_f64().ok_or("laps")?, inputs, 60);
        let mut times = vec![clock.elapsed().as_secs_f64() * 1000.0];
        let steps = dump["steps"].as_array().ok_or("steps")?;
        let script = dump["script"].as_array().ok_or("script")?;
        let mut bad = 0;
        for (i, expected) in steps.iter().enumerate() {
            let from = if i == 0 { 0 } else {
                let step = &script[i - 1];
                let clock = Instant::now();
                let from = if let Some(next) = step.get("set") { session.set_inputs(serde_json::from_value(next.clone())?) } else {
                    let e = &step["edit"];
                    let frames: Vec<Frame> = serde_json::from_value(e["frames"].clone())?;
                    session.edit(e["from"].as_u64().ok_or("from")? as usize, &frames, e["removed"].as_u64().ok_or("removed")? as usize)
                };
                times.push(clock.elapsed().as_secs_f64() * 1000.0);
                from
            };
            let mut summary = session.summary(id);
            summary.as_object_mut().unwrap().remove("lastSim");
            let got = json!({ "from": from, "summary": summary, "telemetry": session.telemetry(from, usize::MAX) });
            let diffs = differences(expected, &got, 12);
            if !diffs.is_empty() { bad += 1; eprintln!("{file} step {i}:\n  {}", diffs.join("\n  ")); }
        }
        println!("{file}: {} steps, {} identical; finish {:?}; Rust ms per step {:?}", steps.len(), steps.len() - bad,
            session.finish_frame, times.iter().map(|t| t.round()).collect::<Vec<_>>());
        failures += bad;
    }
    if failures > 0 { return Err(format!("{failures} steps differ").into()); }
    Ok(())
}
