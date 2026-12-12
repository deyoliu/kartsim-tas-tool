//! One overnight pass (plan 'checkpoints', the AI driving on) from the command line, no window: the Rust twin of
//! tools/tas-segment-pass.mjs for long experiments on the secondary machine (about 8x the searches per second).
//! Usage (from kart-core/): segment-pass <KartSim dir> --inputs <keys.frames.json> --out <result.json> [--seconds 60]
//!   [--workers 8] [--nitro 0.5] [--seed 1] [--segment-seconds 30,90,...] [--policy runs/ai/<track>.policy.json]
//!   [--track desert_R01] [--swing true] [--corner true] [--link true] [--speed-tolerance km/h: crossing the gate at most this much slower]
//!   [--from frame --to frame: only the segments inside] [--lookahead n: score the gate n segments on] [--wall-free 90-100,119-126: route sections where a candidate may not touch a wall]
//! Writes { start, results: [{ nitro, finishFrame, secondsSaved, collisions, verify, undone, elapsed, inputs }] }.
use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::advance::{self, Options};
use kart_core::tas::session::{parse_frames, TasSession};
use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let kartsim = Path::new(args.get(1).ok_or("usage: segment-pass <KartSim dir> --inputs <file> --out <file> [...]")?);
    let opt = |name: &str| args.iter().position(|a| a == &format!("--{name}")).and_then(|i| args.get(i + 1)).cloned();
    let track_id = opt("track").unwrap_or_else(|| "desert_R01".into());
    let inputs_path = opt("inputs").ok_or("--inputs")?;
    let out_path = opt("out").ok_or("--out")?;
    let policy = opt("policy").unwrap_or_else(|| format!("../runs/ai/{track_id}.policy.json"));
    let nitro: f64 = opt("nitro").map_or(Ok(0.5), |s| s.parse())?;

    let file: Value = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(&inputs_path)?))?;
    let inputs = parse_frames(if file.is_array() { &file } else { &file["inputs"] })?;
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), 1587)?;
    let track = Track::load(kartsim, &track_id)?;
    let course = Course::new(&track.route);
    let mut params = json!({
        "plan": "checkpoints", "checkpoints": kart_core::tas::map::checkpoints(&track.route)?["gates"].clone(),
        "seconds": opt("seconds").map_or(Ok(60.0), |s| s.parse::<f64>())?, "workers": opt("workers").map_or(Ok(8.0), |s| s.parse::<f64>())?,
        "nitroValue": nitro, "seed": opt("seed").map_or(Ok(1.0), |s| s.parse::<f64>())?,
        "swing": opt("swing").map_or(true, |s| s == "true"), "corner": opt("corner").map_or(true, |s| s == "true"), "link": opt("link").map_or(true, |s| s == "true"),
    });
    if Path::new(&policy).is_file() { params["policy"] = json!(policy); }
    if let Some(t) = opt("speed-tolerance") { params["speedTolerance"] = json!(t.parse::<f64>()?); }
    if let Some(t) = opt("from") { params["from"] = json!(t.parse::<i64>()?); }
    if let Some(t) = opt("to") { params["to"] = json!(t.parse::<i64>()?); }
    if let Some(t) = opt("lookahead") { params["lookahead"] = json!(t.parse::<i64>()?); }
    if let Some(list) = opt("wall-free") {
        let ranges = list.split(',').map(|r| { let (a, b) = r.split_once('-').ok_or("--wall-free wants 90-100,119-126")?; Ok::<_, Box<dyn std::error::Error>>(json!([a.parse::<u64>()?, b.parse::<u64>()?])) }).collect::<Result<Vec<_>, _>>()?;
        params["wallFree"] = json!(ranges);
    }
    if let Some(list) = opt("segment-seconds") { params["segmentSeconds"] = json!(list.split(',').map(str::parse::<f64>).collect::<Result<Vec<_>, _>>()?); }
    let options = Options::parse(&params)?;
    let mut sessions: Vec<TasSession> = (0..options.workers).map(|_| TasSession::new(&track, &course, &kart, 1587, 2.0, inputs.clone(), 60)).collect();
    let start = sessions[0].finish_frame.ok_or("the starting keys do not finish")?;
    println!("{track_id}: start finish {start} ({:.3} s), policy {}", start as f64 * 0.016, params["policy"].as_str().unwrap_or("none"));

    let clock = Instant::now();
    let report = advance::run(&mut sessions, inputs, &options, &AtomicBool::new(false), &mut |m| {
        if m["type"] == "window" {
            let f = |k: &str| m[k].as_f64().map_or("-".into(), |x| format!("{x:.3}"));
            println!("  segment {} {}-{}: gate {} s, score {}, lead {}{}, seed {}, finish {}", m["segment"], m["from"], m["to"], f("gainSeconds"), f("scoreGain"), f("lead"),
                if m["back"] == true { " back" } else { "" }, m["seed"].as_str().unwrap_or("-"), m["finishFrame"]);
            std::io::stdout().flush().ok();
        }
    });
    let row = json!({ "nitro": nitro, "error": report["error"], "finishFrame": report["final"]["finishFrame"], "secondsSaved": report["secondsSaved"],
        "collisions": report["final"]["collisions"], "verify": report["verify"]["match"],
        "undone": report["windows"].as_array().map_or(0, |w| w.iter().filter(|w| !w["undone"].is_null() && w["undone"] != false).count()),
        "elapsed": clock.elapsed().as_millis() as u64 });
    println!("  {row}");
    let mut result = row.clone();
    result["inputs"] = report["inputs"].clone();
    std::fs::write(&out_path, serde_json::to_string(&json!({ "start": start, "results": [result] }))?)?;
    Ok(())
}
