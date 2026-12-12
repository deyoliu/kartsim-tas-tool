//! The AI driver (tas/ai.rs, and tas/kt.rs for a "kart-train-v1" policy) against tools/tas-ai-driver.mjs: drive from GO with
//! a policy and compare the keys with a key file made from GO: the pinned kart-train policy against the official trainer's --tas-exact export of the same
//! checkpoint under the AI board's start (runs/demo/desert-117344.frames.json, 117.344 s; the old start's v10c race, 120.208 s, and 117.312 s no longer finish). A
//! sampled drive (`sample` = a seed) is compared with the JS one (tools/tas-kt-check.mjs --sample <seed> --out <file>).
//! Exits 1 on the first difference.
//! Usage (from kart-core/): ai-check <KartSim dir> <policy .json> <keys .frames.json> [track desert_R01] [vehicle 1587] [laps 2] [sample seed]
use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::ai::{drive, Policy};
use kart_core::tas::session::{parse_frames, TasSession};
use std::path::Path;
use std::time::Instant;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let track_id = args.get(4).map_or("desert_R01", String::as_str);
    let vehicle: u32 = args.get(5).map_or(Ok(1587), |v| v.parse())?;
    let laps: f64 = args.get(6).map_or(Ok(2.0), |v| v.parse())?;
    let sample: Option<u32> = args.get(7).map(|s| s.parse()).transpose()?;
    let policy = Policy::load(Path::new(&args[2]))?;
    let expected = parse_frames(&serde_json::from_str(&std::fs::read_to_string(&args[3])?)?)?;
    let track = Track::load(Path::new(&args[1]), track_id)?;
    let course = Course::new(&track.route);
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), vehicle)?;
    let mut session = TasSession::new(&track, &course, &kart, vehicle, laps, vec![[0; 6]], 60);
    session.restore(0);
    let clock = Instant::now();
    let d = drive(session.race(), &policy, 20_000, sample);
    let ms = clock.elapsed().as_secs_f64() * 1000.0;
    let first = (0..d.keys.len().min(expected.len())).find(|&f| d.keys[f] != expected[f]);
    println!("{} policy, {} frames ({}), expected {}; first difference {:?}; {ms:.0} ms", if matches!(policy, kart_core::tas::ai::Policy::Kt(_)) { "kart-train" } else { "keyboard-v10" }, d.keys.len(), d.reason, expected.len(), first.map(|f| (f, d.keys[f], expected[f])));
    if first.is_some() || d.keys.len() != expected.len() { std::process::exit(1); }
    Ok(())
}
