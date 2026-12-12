//! One track of the ok sweep (kart-core/tools/ok-sweep.mjs): replays keys on the TAS session (what the exe opens) and prints one JSON line.
//! Usage (from kart-core/): ok-sweep-run <KartSim dir> [--more <dir>]... --track <id> [--vehicle 1587] [--laps 2] (--keys <file> | --random <seed>)
//! A panic from `unported()` (or any other) is caught; the line then says `status: "unported"` with the message and the first frame that reaches it
//! (found by bisecting the length of the key prefix). A track that does not load says `status: "load-error"`.
use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::session::{parse_frames, Frame, TasSession};
use serde_json::{json, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static LAST_PANIC: Mutex<String> = Mutex::new(String::new());

/// The same generator as race-dump.mjs randomKeys.
fn random_keys(seed: u32, frames: usize) -> Vec<Value> {
    let mut s = seed;
    let mut rnd = |n: u32| { s = s.wrapping_mul(1664525).wrapping_add(1013904223); s % n };
    let mut out: Vec<Value> = Vec::new();
    while out.len() < frames {
        let a0 = rnd(4);
        let a1 = if rnd(5) != 0 { 1 } else { rnd(3) };
        let a2 = rnd(3);
        let a3 = rnd(3);
        let a4 = rnd(3);
        let a5 = if rnd(6) != 0 { 0 } else { 1 };
        let a = json!([a0, a1, a2, a3, a4, a5]);
        for _ in 0..(2 + rnd(16)) { out.push(a.clone()); }
    }
    out.truncate(frames);
    out
}

fn arg(args: &[String], name: &str) -> Option<String> { args.iter().position(|a| a == name).map(|i| args[i + 1].clone()) }

fn run(args: &[String]) -> Value {
    let mut args: Vec<String> = args.to_vec();
    let mut more: Vec<PathBuf> = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(PathBuf::from(args.remove(i + 1))); args.remove(i); }
    let kartsim = PathBuf::from(&args[1]);
    let track_id = arg(&args, "--track").expect("--track");
    let vehicle: u32 = arg(&args, "--vehicle").map_or(1587, |v| v.parse().unwrap());
    let laps: f64 = arg(&args, "--laps").map_or(2.0, |v| v.parse().unwrap());
    let raw: Value = if let Some(seed) = arg(&args, "--random") { Value::Array(random_keys(seed.parse().unwrap(), 3000)) } else {
        let text = std::fs::read_to_string(arg(&args, "--keys").expect("--keys or --random")).expect("read keys");
        let j: Value = serde_json::from_str(&text).expect("keys json");
        if j.is_array() { j } else { j.get("frames").or_else(|| j.get("inputs")).cloned().expect("frames or inputs") }
    };
    let inputs: Vec<Frame> = match parse_frames(&raw) { Ok(i) => i, Err(e) => return json!({ "status": "bad-keys", "msg": e }) };

    let loaded = catch_unwind(AssertUnwindSafe(|| -> Result<_, String> {
        let track = Track::load_from(&kartsim, &track_id, &more).map_err(|e| e.to_string())?;
        let kart = VehicleConstants::load(Path::new("data/vehicles.json"), vehicle).map_err(|e| e.to_string())?;
        Ok((track, kart))
    }));
    let (track, kart) = match loaded {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return json!({ "status": "load-error", "msg": e }),
        Err(_) => return json!({ "status": "load-error", "msg": format!("panic: {}", LAST_PANIC.lock().unwrap()) }),
    };
    let course = Course::new(&track.route);
    let replay = |n: usize| catch_unwind(AssertUnwindSafe(|| TasSession::with_offset(&track, &course, &kart, vehicle, laps, inputs[..n].to_vec(), 60, 0.0).summary(&track_id)));
    match replay(inputs.len()) {
        Ok(summary) => json!({ "status": "ran", "summary": summary }),
        Err(_) => {
            let msg = LAST_PANIC.lock().unwrap().clone();
            // Smallest prefix that panics: the frame whose step reaches the unported path is that length minus one.
            let (mut lo, mut hi) = (1usize, inputs.len());
            while lo < hi { let mid = (lo + hi) / 2; if replay(mid).is_err() { hi = mid } else { lo = mid + 1 } }
            json!({ "status": "unported", "msg": msg, "frame": lo - 1 })
        }
    }
}

fn main() {
    std::panic::set_hook(Box::new(|info| {
        let loc = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
        *LAST_PANIC.lock().unwrap() = format!("{}{}", info.payload().downcast_ref::<String>().cloned().or_else(|| info.payload().downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default(), loc);
    }));
    let args: Vec<String> = std::env::args().collect();
    println!("{}", run(&args));
}
