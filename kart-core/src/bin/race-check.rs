//! Whole races of the Rust physics against KartSim's own, on dumps from kart-core/tools/race-dump.mjs (issue #8 P2c).
//! Usage: race-check <KartSim dir> [--more <dir>]... [--control phase] <race.jsonl>...   (a dump's track is its file name up to the first '-')
//! Checks that the dump's kart constants are data/vehicles.json's (run from kart-core/), that Rust builds the same GO state from a new vehicle (Race::start), then starts from KartSim's GO state, presses each frame's keys and runs the frame in Rust, and compares the hash
//! of the whole race state (vehicle, keys, animation, route, clock, and on a track with moving obstacles their state) after every frame. On the first difference it
//! prints the differing fields when the dump has that frame's full state (race-dump --full), and stops that race. With obstacles it also says which of
//! the kart (`kartHash`), the obstacle state and the obstacle triangles (`obstacleHash`) differ.
//! `--until-unported`: a frame that runs into a KartSim path Rust does not port (`unported`, a panic) ends that race without failing it; the frames before it were compared.
//! `--more <dir>`: another folder to look for a track's container in after the mirror (the trainer's own copy: `Track::load_from`).
//! `--control phase` builds Rust's own race with the obstacles anchored 16 ms late (the trainer copy's old mistake) and replays the dump from it: every
//! dump must then differ, and the exit status is 0 only if all do.
use kart_core::physics::{diff::differences, hash::state_hash, moving_obstacles::START_OBSTACLE_PHASE_MS, race::{Course, Race, RaceState}, state::Vehicle,
    track::Track, transform_animation::TransformVisual, tuning::{CollisionShape, Tuning}, Sim};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// The race state without the obstacles' own state: what a dump line's `kartHash` hashes.
fn kart_json(race: &Race) -> Value {
    let mut state = serde_json::to_value(&race.s).expect("race state");
    state["vehicle"] = serde_json::to_value(&race.sim.v).expect("vehicle");
    state
}

/// The whole race state: with the obstacles' state under `obstacles` while they run (not started: left out, as before obstacles existed).
fn full_json(race: &Race, mut state: Value) -> Value {
    if race.sim.obstacles.started { state["obstacles"] = serde_json::to_value(&race.sim.obstacles).expect("obstacles"); }
    state
}

fn state_json(race: &Race) -> Value { full_json(race, kart_json(race)) }

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let control = args.iter().position(|a| a == "--control").map(|i| { args.remove(i); args.remove(i) });
    if control.as_deref().is_some_and(|c| c != "phase") { return Err("--control takes `phase`".into()); }
    let until_unported = args.iter().position(|a| a == "--until-unported").map(|i| args.remove(i)).is_some();
    let mut more: Vec<PathBuf> = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(PathBuf::from(args.remove(i + 1))); args.remove(i); }
    if args.len() < 2 { return Err("usage: race-check <KartSim dir> [--more <dir>]... [--control phase] [--until-unported] <race.jsonl>...".into()); }
    let kartsim = Path::new(&args[0]);
    let phase = if control.is_some() { START_OBSTACLE_PHASE_MS - 16.0 } else { START_OBSTACLE_PHASE_MS };
    let mut failures = 0;
    for file in &args[1..] {
        let id = Path::new(file).file_name().and_then(|n| n.to_str()).and_then(|n| n.split('-').next()).ok_or("dump name")?;
        let track = Track::load_from(kartsim, id, &more)?;
        let course = Course::new(&track.route);
        let mut lines = BufReader::new(std::fs::File::open(file)?).lines();
        let head: Value = serde_json::from_str(&lines.next().ok_or("empty dump")??)?;
        let tuning: Tuning = serde_json::from_value(head["tuning"].clone())?;
        let shape: CollisionShape = serde_json::from_value(head["collisionShape"].clone())?;
        let visual: TransformVisual = serde_json::from_value(head["visual"].clone())?;
        if head["descriptors"].as_u64() != Some(track.descriptors.len() as u64) { return Err(format!("{id}: road descriptor count differs").into()); }
        if head["start"].get("obstacles").is_some() != track.obstacles.is_some() { return Err(format!("{id}: Node {} moving obstacles at GO, Rust's track has {}", if head["start"].get("obstacles").is_some() { "has" } else { "has no" }, if track.obstacles.is_some() { "some" } else { "none" }).into()); }
        let laps = head["laps"].as_f64().ok_or("laps")?;
        // A dump of a practice start (`mid`, race-dump --mid): there is no GO state to read back (the race has no start time), so Rust builds the start itself.
        let mid = head.get("mid").filter(|m| !m.is_null());
        let race = if mid.is_some() { None } else {
            let vehicle: Vehicle = serde_json::from_value(head["start"]["vehicle"].clone())?;
            let state: RaceState = serde_json::from_value(head["start"].clone())?;
            let mut sim = Sim::new(vehicle, &tuning, &shape, &track);
            if head["start"].get("obstacles").is_some() { sim.obstacles = serde_json::from_value(head["start"]["obstacles"].clone())?; }
            Some(Race { sim, s: state, course: &course, visual: &visual, laps, obstacle_phase_ms: START_OBSTACLE_PHASE_MS })
        };
        // The constants KartSim used must be the vehicle table's, bit for bit: the exe builds its karts from the table.
        let kart = head["vehicle"].as_u64().unwrap_or(1587);
        let table: Value = serde_json::from_reader(std::fs::File::open("data/vehicles.json").map_err(|e| format!("data/vehicles.json: {e}"))?)?;
        let row = &table["vehicles"][kart.to_string()];
        let table_diffs: Vec<String> = ["tuning", "collisionShape", "visual"].iter().flat_map(|k| differences(&head[*k], &row[*k], 10)).collect();
        if !table_diffs.is_empty() { return Err(format!("{file}: kart {kart} differs from data/vehicles.json:
  {}", table_diffs.join("
  ")).into()); }
        if let Some(race) = &race {
            let at_go = differences(&head["start"], &state_json(race), 10);
            if !at_go.is_empty() { return Err(format!("{file}: the GO state does not round-trip:\n  {}", at_go.join("\n  ")).into()); }
        }
        // The start Rust builds itself, from a new vehicle (under the control, with the obstacles anchored late).
        let sim = Sim::new(Vehicle::new(&tuning, &shape), &tuning, &shape, &track);
        let mut own = if mid.is_some() { Race::idle(sim, &course, &visual, laps) } else { Race::start_phased(sim, &course, &visual, laps, phase) }; // a practice start follows a new env, not a race
        if let Some(m) = mid {
            own.reset_grid_only(0.0);
            own.place_mid_course(m["section"].as_u64().ok_or("mid.section")? as usize, m["completed"].as_f64().ok_or("mid.completed")?, m["speed"].as_f64().ok_or("mid.speed")?, m["slots"].as_u64().ok_or("mid.slots")? as usize);
        }
        let own_go = differences(&head["start"], &state_json(&own), 30);
        if own_go.is_empty() { println!("{file}: Rust's own {} state is identical", if mid.is_some() { "practice start" } else { "GO" }); }
        else if control.is_some() { println!("{file}: Rust's own GO state differs, as the control must make it:\n  {}", own_go.join("\n  ")); }
        else { eprintln!("{file}: Rust's own GO state differs:\n  {}", own_go.join("\n  ")); failures += 1; }

        let mut race = match race { Some(from_dump) if control.is_none() => from_dump, _ => own };
        let (mut frames, mut first_bad, mut end) = (0, None, json!(null));
        let (mut touched, mut first_touch, mut surfaced, mut pressed, mut first_press) = (0, None, 0, 0, None); // coverage: frames the kart touched an obstacle, frames with a surface
        let mut stopped = false; // a frame hit a path Rust does not port
        // Coverage of the still moving roads (#36): frames with a wheel on one (its descriptor numbers after the static ones), and frames whose last collision box overlapped one.
        let static_descriptors = track.triangles.iter().map(|t| t.descriptor + 1).max().unwrap_or(0);
        let (mut on_still, mut box_still, mut first_still) = (0, 0, None);
        let mut overlaps = Vec::new();
        const COMMANDS: [&str; 5] = ["BH", "MZ", "BS", "JM", "DJ"];
        let (mut on_command, mut first_command, mut in_action) = ([0usize; 5], [None, None, None, None, None], [0usize; 4]);
        // Coverage of the rails (#38): frames in each motion mode (1 waiting to be caught, 2 captured, 3 settled, 4 to 6 on the way back to the road), and the first of each.
        let (mut in_mode, mut first_mode): ([usize; 6], [Option<Value>; 6]) = ([0; 6], std::array::from_fn(|_| None));
        let (mut pending_boost, mut bad_geometry, mut rail_resets) = (0usize, 0usize, 0usize); // frames with a drift boost waiting on a captured rail, a rail frame refused, a rail reset requested
        let clock = Instant::now();
        for line in lines {
            let record: Value = serde_json::from_str(&line?)?;
            if record.get("end").is_some() { end = record["end"].clone(); break; }
            let keys: [u8; 6] = serde_json::from_value(record["keys"].clone())?;
            let stepped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| { race.press_keys(&keys); race.frame(); }));
            if stepped.is_err() {
                // The panic message is already on stderr: a KartSim path that is not ported (issue #8: `unported`).
                println!("{file}: stopped at frame {} by a path Rust does not port; the {frames} frames before it are identical{}", record["frame"], if until_unported { "" } else { " (a failure; --until-unported accepts it)" });
                if !until_unported { failures += 1; }
                stopped = true;
                break;
            }
            if record["touched"].as_bool() == Some(true) { touched += 1; first_touch.get_or_insert(record["frame"].clone()); }
            if record["surface"].as_u64().is_some_and(|n| n > 0) { surfaced += 1; }
            if record["press"].as_f64().is_some_and(|p| p != 0.0) { pressed += 1; first_press.get_or_insert(record["frame"].clone()); }
            frames += 1;
            if let Some(moving) = &track.moving {
                let wheel = race.sim.v.wheels.road_descriptor.is_some_and(|d| d.descriptor >= static_descriptors);
                overlaps.clear();
                moving.query_obb(&race.sim.v.scratch.obb, &mut overlaps);
                on_still += wheel as usize;
                box_still += !overlaps.is_empty() as usize;
                if wheel || !overlaps.is_empty() { first_still.get_or_insert(record["frame"].clone()); }
            }
            // Coverage of the road surface commands (#37): frames with a wheel on each, and frames the kart is in a road action state (13 BS, 14 JM, 15 DJ, 16 MZ).
            if let Some(i) = race.sim.surface().and_then(|s| COMMANDS.iter().position(|c| s.starts_with(c))) {
                on_command[i] += 1;
                first_command[i].get_or_insert(record["frame"].clone());
            }
            let mode = race.sim.v.runtime.motion_mode;
            let rt = &race.sim.v.runtime;
            pending_boost += rt.rail_drift_boost_pending as usize;
            bad_geometry += (rt.rail_bad_geometry_timer > 0.0) as usize;
            rail_resets += rt.rail_reset_request as usize;
            if (1.0..=6.0).contains(&mode) { in_mode[mode as usize - 1] += 1; first_mode[mode as usize - 1].get_or_insert(record["frame"].clone()); }
            let action = race.sim.v.runtime.physics_state;
            if (13.0..=16.0).contains(&action) { in_action[action as usize - 13] += 1; }
            let kart = kart_json(&race);
            let kart_hash = state_hash(&kart);
            let state = full_json(&race, kart);
            if state_hash(&state) != record["hash"].as_str().ok_or("hash")? {
                first_bad = Some(record["frame"].clone());
                eprintln!("{file}: frame {} differs", record["frame"]);
                if let Some(expected) = record.get("kartHash").and_then(|h| h.as_str()) {
                    let triangles = race.sim.obstacles.triangle_hash(track.obstacles.as_ref().expect("a dump with obstacle state is of an obstacle track"));
                    eprintln!("  kart state {}, obstacle state {}, obstacle triangles {}",
                        if expected == kart_hash { "identical" } else { "DIFFERS" },
                        if expected == kart_hash { "DIFFERS" } else { "(not told apart: the kart differs)" },
                        if record["obstacleHash"].as_str() == Some(&triangles) { "identical" } else { "DIFFER" });
                }
                if let Some(expected) = record.get("state") { eprintln!("  {}", differences(expected, &state, 30).join("\n  ")); }
                break;
            }
        }
        if track.moving.is_some() {
            println!("{file}: still moving roads: {} triangles; {on_still} frames with a wheel on one, {box_still} frames with the box on one (first {})",
                track.moving.as_ref().map_or(0, |m| m.triangles.len()), first_still.unwrap_or(json!(null)));
        }
        if on_command.iter().any(|&n| n > 0) {
            let wheels: Vec<String> = COMMANDS.iter().enumerate().filter(|(i, _)| on_command[*i] > 0)
                .map(|(i, c)| format!("{c} {} (first {})", on_command[i], first_command[i].clone().unwrap_or(json!(null)))).collect();
            println!("{file}: road commands, frames with a wheel on one: {}; frames in a road action (BS 13, JM 14, DJ 15, MZ 16): {}/{}/{}/{}",
                wheels.join(", "), in_action[0], in_action[1], in_action[2], in_action[3]);
        }
        if in_mode.iter().any(|&n| n > 0) {
            let modes: Vec<String> = in_mode.iter().enumerate().filter(|&(_, &n)| n > 0).map(|(i, n)| format!("mode {} {n} (first {})", i + 1, first_mode[i].clone().unwrap_or(json!(null)))).collect();
            println!("{file}: rails, frames in a motion mode: {}; {pending_boost} frames with a drift boost pending, {bad_geometry} with a refused rail frame, {rail_resets} with a rail reset requested", modes.join(", "));
        }
        let seconds = clock.elapsed().as_secs_f64();
        match (&first_bad, control.is_some()) {
            (None, false) if stopped => println!("{file}: coverage before the stop{}", if track.obstacles.is_some() { format!(": {touched} frames touching (first {}), {surfaced} frames with a surface, {pressed} frames pressed (first {})", first_touch.unwrap_or(json!(null)), first_press.unwrap_or(json!(null))) } else { String::new() }),
            (None, false) => println!("{file}: {frames} frames identical (KartSim: {end}); Rust done {} at {} ms; {:.0} frames/s with hashing{}",
                race.s.done, race.s.elapsed, frames as f64 / seconds,
                if track.obstacles.is_some() { format!("; obstacles: {touched} frames touching (first {}), {surfaced} frames with a surface, {pressed} frames pressed (first {})", first_touch.unwrap_or(json!(null)), first_press.unwrap_or(json!(null))) } else { String::new() }),
            (Some(_), true) => println!("{file}: control phase +16 ms fails as it must"),
            (None, true) if !own_go.is_empty() => println!("{file}: control phase +16 ms differs at GO only (the frames then match)"),
            (None, true) => { println!("{file}: control phase +16 ms still matches: the check cannot see a clock shift"); failures += 1; }
            (Some(_), false) => failures += 1,
        }
    }
    if failures > 0 { return Err(format!("{failures} races differ").into()); }
    Ok(())
}
