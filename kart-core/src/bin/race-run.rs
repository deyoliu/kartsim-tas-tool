//! Runs a keys file from GO on the TAS session (what the exe opens) and prints its summary: finish frame, time, collisions.
//! Usage (from kart-core/): race-run <KartSim dir> <keys .frames.json> [track desert_R01] [vehicle 1587] [laps 2] [start offset 0]
use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::session::{parse_frames, TasSession};
use std::path::Path;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let track_id = args.get(3).map_or("desert_R01", String::as_str);
    let vehicle: u32 = args.get(4).map_or(Ok(1587), |v| v.parse())?;
    let laps: f64 = args.get(5).map_or(Ok(2.0), |v| v.parse())?;
    let offset: f64 = args.get(6).map_or(Ok(0.0), |v| v.parse())?;
    let inputs = parse_frames(&serde_json::from_str(&std::fs::read_to_string(&args[2])?)?)?;
    let track = Track::load(Path::new(&args[1]), track_id)?;
    let course = Course::new(&track.route);
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), vehicle)?;
    let session = TasSession::with_offset(&track, &course, &kart, vehicle, laps, inputs, 60, offset);
    println!("{}", session.summary(track_id));
    Ok(())
}
