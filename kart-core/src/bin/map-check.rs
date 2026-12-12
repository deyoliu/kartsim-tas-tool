//! The Rust map (kart_core::tas::map, GET /api/map) against tools/tas-session.mjs trackMap, on files from
//! kart-core/tools/map-dump.mjs (issue #8 P3a). Usage (from kart-core/): map-check <KartSim dir> [--more <dir>]... <map.json>...
//! (a file's track is its name). Every number is compared by its bits. `--more <dir>`: as in race-check (the trainer's own copy of the game's files).
use kart_core::physics::{diff::differences, track::Track};
use kart_core::tas::map::track_map;
use serde_json::Value;
use std::path::Path;
use std::time::Instant;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<String> = std::env::args().collect();
    let mut more: Vec<std::path::PathBuf> = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(args.remove(i + 1).into()); args.remove(i); }
    let kartsim = Path::new(&args[1]);
    let mut failures = 0;
    for file in &args[2..] {
        let id = Path::new(file).file_stem().and_then(|n| n.to_str()).ok_or("file name")?;
        let expected: Value = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(file)?))?;
        let track = Track::load_from(kartsim, id, &more)?;
        let clock = Instant::now();
        let map = track_map(&track.route)?;
        let ms = clock.elapsed().as_secs_f64() * 1000.0;
        let diffs = differences(&expected, &map, 12);
        if diffs.is_empty() { println!("{file}: identical ({} checkpoints, {ms:.0} ms in Rust)", map["checkpoints"]["count"]); }
        else { failures += 1; eprintln!("{file}:\n  {}", diffs.join("\n  ")); }
    }
    if failures > 0 { return Err(format!("{failures} maps differ").into()); }
    Ok(())
}
