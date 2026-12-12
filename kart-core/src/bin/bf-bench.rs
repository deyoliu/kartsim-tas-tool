//! Bruteforce throughput and memory per search thread (issue #8 P3b): `threads` searches on one shared track, each
//! with its own session (16-frame snapshots, as the exe's jobs), for `seconds`, on the desert demo keys.
//! Usage (from kart-core/): bf-bench <KartSim dir> <threads> [seconds] [frame|finish]
//! Prints evaluations per second and the private bytes the searches add (measured while every session is alive).
use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::bruteforce::{Bruteforce, Params};
use kart_core::tas::session::{parse_frames, TasSession};
use serde_json::json;
use std::path::Path;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let threads: usize = args[2].parse()?;
    let seconds: f64 = args.get(3).map_or(Ok(10.0), |s| s.parse())?;
    let finish = args.get(4).map(String::as_str) == Some("finish");
    let track = Track::load(Path::new(&args[1]), "desert_R01")?;
    let course = Course::new(&track.route);
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), 1587)?;
    let keys: serde_json::Value = serde_json::from_str(&std::fs::read_to_string("../runs/demo/desert-117344.frames.json")?)?;
    let inputs = parse_frames(&keys)?;
    let loaded = kart_core::private_bytes();
    let (searched, released) = (std::sync::Barrier::new(threads + 1), std::sync::Barrier::new(threads + 1));
    let params = if finish { json!({ "from": 8000, "to": 8400, "seconds": seconds }) }
        else { json!({ "from": 1900, "to": 2050, "score": { "at": "frame", "frame": 2150 }, "seconds": seconds }) };
    let mut with_sessions = 0;
    let evals: Vec<u64> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..threads).map(|w| {
            let (inputs, mut p) = (inputs.clone(), params.clone());
            p["seed"] = json!(1 + w * 7919);
            let (track, course, kart, searched, released) = (&track, &course, &kart, &searched, &released);
            scope.spawn(move || {
                let mut session = TasSession::new(track, course, kart, 1587, 2.0, inputs, 16);
                let mut search = Bruteforce::new(&mut session, Params::parse(&p).unwrap()).unwrap();
                let mut evals = 0;
                search.run(&mut |m| if m["type"] == "done" { evals = m["evals"].as_u64().unwrap() }, &|| false);
                searched.wait(); // the main thread measures while every session is alive
                released.wait();
                evals
            })
        }).collect();
        searched.wait();
        with_sessions = kart_core::private_bytes();
        released.wait();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let total: u64 = evals.iter().sum();
    let mb = |b: usize| b as f64 / (1 << 20) as f64;
    println!("{threads} threads, {} score: {:.0} evals/s ({:?} per thread); private {:.0} MB after loading, {:.0} MB with the searches, {:.1} MB per thread",
        if finish { "finish" } else { "frame" }, total as f64 / seconds, evals, mb(loaded), mb(with_sessions), mb(with_sessions.saturating_sub(loaded)) / threads as f64);
    Ok(())
}
