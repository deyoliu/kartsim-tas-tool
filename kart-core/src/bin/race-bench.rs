//! Frames per second of the Rust physics on the TAS path (issue #8 P2c), to compare with tools/race-bench.mjs on KartSim.
//! Usage: race-bench <KartSim dir> <race dump.jsonl> [reps]
//! Run from kart-core/. Takes the kart from data/vehicles.json and the keys from a race-dump.mjs file, builds the GO state itself, and replays the keys
//! (press_keys + frame, nothing else) `reps` times. Prints load time, each rep's frames/s, and the peak memory.
use kart_core::physics::{race::{Course, Race}, state::Vehicle, track::Track, tuning::VehicleConstants, Sim};
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::time::Instant;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let (kartsim, file) = (Path::new(&args[1]), &args[2]);
    let reps: usize = args.get(3).map_or(Ok(5), |r| r.parse())?;
    let id = Path::new(file).file_name().and_then(|n| n.to_str()).and_then(|n| n.split('-').next()).ok_or("dump name")?;
    let mut lines = BufReader::new(std::fs::File::open(file)?).lines();
    let head: Value = serde_json::from_str(&lines.next().ok_or("empty dump")??)?;
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), head["vehicle"].as_u64().unwrap_or(1587) as u32)?;
    let (tuning, shape, visual) = (kart.tuning, kart.collision_shape, kart.visual);
    let laps = head["laps"].as_f64().ok_or("laps")?;
    let mut keys: Vec<[u8; 6]> = Vec::new();
    for line in lines {
        let record: Value = serde_json::from_str(&line?)?;
        if record.get("keys").is_some() { keys.push(serde_json::from_value(record["keys"].clone())?); }
    }

    let clock = Instant::now();
    let track = Track::load(kartsim, id)?;
    let course = Course::new(&track.route);
    println!("load {:.0} ms", clock.elapsed().as_secs_f64() * 1000.0);

    for rep in 0..reps {
        let clock = Instant::now();
        let sim = Sim::new(Vehicle::new(&tuning, &shape), &tuning, &shape, &track);
        let mut race = Race::start(sim, &course, &visual, laps);
        let mut frames = 0;
        for k in &keys {
            if race.s.done { break; }
            race.press_keys(k);
            race.frame();
            frames += 1;
        }
        let s = clock.elapsed().as_secs_f64();
        println!("rep {rep}: {frames} frames (done {}), {:.3} s, {:.0} frames/s", race.s.done, s, frames as f64 / s);
    }
    println!("peak memory {:.1} MB", kart_core::peak_memory_bytes() as f64 / 1048576.0);
    Ok(())
}

