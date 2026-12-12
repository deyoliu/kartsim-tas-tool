//! Checks the Rust physics against KartSim's own, on dumps from kart-core/tools/physics-dump.mjs (issue #8 P2c).
//! Usage: physics-check <KartSim dir> <dump.jsonl>...   (a dump's track is its file name up to the first '-')
//! For every dumped substep (or whole frame, from physics-dump --frame): load the "before" state, run the Rust substep
//! (or frame) with the same input, and compare the result with KartSim's "after" state field by field, every number by
//! its f64 bits.
use kart_core::physics::{diff::differences, state::{Input, Vehicle}, track::Track, tuning::{CollisionShape, Tuning}, Sim};
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::Path;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let kartsim = Path::new(&args[1]);
    let mut failures = 0;
    for file in &args[2..] {
        let id = Path::new(file).file_name().and_then(|n| n.to_str()).and_then(|n| n.split('-').next()).ok_or("dump name")?;
        let track = Track::load(kartsim, id)?;
        let mut lines = BufReader::new(std::fs::File::open(file)?).lines();
        let constants: Value = serde_json::from_str(&lines.next().ok_or("empty dump")??)?;
        let tuning: Tuning = serde_json::from_value(constants["tuning"].clone())?;
        let shape: CollisionShape = serde_json::from_value(constants["collisionShape"].clone())?;
        if constants["descriptors"].as_u64() != Some(track.descriptors.len() as u64) {
            return Err(format!("{id}: the dump has {} road descriptors, the track {}", constants["descriptors"], track.descriptors.len()).into());
        }
        let mut sim: Option<Sim> = None;
        let (mut count, mut bad, mut moved) = (0, 0, 0);
        for line in lines {
            let record: Value = serde_json::from_str(&line?)?;
            let before: Vehicle = serde_json::from_value(record["before"].clone())?;
            let sim = match &mut sim {
                Some(sim) => { sim.v = before; sim }
                None => sim.insert(Sim::new(before, &tuning, &shape, &track)),
            };
            if !differences(&record["before"], &record["after"], 1).is_empty() { moved += 1; }
            let input: Input = serde_json::from_value(record["input"].clone())?;
            match record["now"].as_f64() {
                Some(now) => sim.advance_vehicle_frame(now, &input),
                None => sim.advance_physics_substep(record["seconds"].as_f64().ok_or("seconds")?, &input),
            }
            let diffs = differences(&record["after"], &serde_json::to_value(&sim.v)?, 20);
            if !diffs.is_empty() {
                bad += 1;
                if bad <= 2 { eprintln!("{file} frame {} substep {}:\n  {}", record["frame"], record["substep"], diffs.join("\n  ")); }
            }
            count += 1;
        }
        println!("{file}: {count} steps ({moved} change the state in KartSim), {} identical, {bad} differ", count - bad);
        failures += bad;
    }
    if failures > 0 { return Err(format!("{failures} steps differ").into()); }
    Ok(())
}
