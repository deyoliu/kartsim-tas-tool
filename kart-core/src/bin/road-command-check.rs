//! The road surface commands (BH, MZ, BS, JM, DJ; issue #37) of the Rust physics against KartSim's own, on cases from kart-core/tools/gen-road-command-cases.mjs.
//! Usage: road-command-check <cases.jsonl>...   (run from kart-core/: the kart is 1587 from data/vehicles.json)
//! For every case: put the made-up kart state in a new vehicle, run `apply_road_commands` with the case's road tag, and compare the velocity, the force,
//! the scratch vectors and the road cooldown, physics state, state timer, motion mode, rail return timer and boost time with KartSim's, every number by its f64 bits (NaN equals NaN).
use kart_core::physics::{state::{Vehicle, V3}, tuning::VehicleConstants};
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::Path;

fn number(hex: &Value) -> Result<f64, Box<dyn std::error::Error>> {
    Ok(f64::from_bits(u64::from_str_radix(hex.as_str().ok_or("a hex string")?, 16)?))
}

fn same(a: f64, b: f64) -> bool { a.to_bits() == b.to_bits() || (a.is_nan() && b.is_nan()) }

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let constants = VehicleConstants::load(Path::new("data/vehicles.json"), 1587)?;
    let mut failures = 0;
    for file in std::env::args().skip(1) {
        let (mut cases, mut bad, mut changed, mut actions) = (0usize, 0usize, 0usize, 0usize);
        let mut by_family = std::collections::BTreeMap::<String, usize>::new();
        for line in BufReader::new(std::fs::File::open(&file)?).lines() {
            let case: Value = serde_json::from_str(&line?)?;
            let tag = case["tag"].as_str().ok_or("tag")?;
            let input = case["in"].as_array().ok_or("in")?.iter().map(number).collect::<Result<Vec<f64>, _>>()?;
            let expected = case["out"].as_array().ok_or("out")?.iter().map(number).collect::<Result<Vec<f64>, _>>()?;
            let v3 = |i: usize| V3::new(input[i], input[i + 1], input[i + 2]);
            let mut v = Vehicle::new(&constants.tuning, &constants.collision_shape);
            v.body.position = v3(1);
            v.body.linear_velocity = v3(4);
            v.wheels.auxiliary_direction = v3(7);
            v.scratch.force = v3(10);
            (v.scratch.v0, v.scratch.v1, v.scratch.v2, v.scratch.v3, v.scratch.v4) = (v3(13), v3(16), v3(19), v3(22), v3(25));
            let r = &mut v.runtime;
            (r.road_cooldown, r.physics_state, r.state_remaining_ms, r.motion_mode, r.rail_return_timer) = (input[28], input[29], input[30], input[31], input[32]);
            v.state.boost_time = input[33];
            v.apply_road_commands(tag, input[0]);
            let s = &v.scratch;
            let flat = |p: V3| [p.x, p.y, p.z];
            let actual: Vec<f64> = [flat(v.body.linear_velocity), flat(s.force), flat(s.v0), flat(s.v1), flat(s.v2), flat(s.v3), flat(s.v4)].concat().into_iter()
                .chain([v.runtime.road_cooldown, v.runtime.physics_state, v.runtime.state_remaining_ms, v.runtime.motion_mode, v.runtime.rail_return_timer, v.state.boost_time]).collect();
            cases += 1;
            // Coverage: a command that did something changed the velocity, or moved the physics state into a road action.
            let velocity_changed = (0..3).any(|i| !same(actual[i], input[4 + i]));
            let action_started = (13.0..=16.0).contains(&v.runtime.physics_state) && !(13.0..=16.0).contains(&input[29]);
            changed += velocity_changed as usize;
            actions += action_started as usize;
            *by_family.entry(tag.chars().take(2).collect()).or_default() += 1;
            if actual.len() != expected.len() || actual.iter().zip(&expected).any(|(a, b)| !same(*a, *b)) {
                bad += 1;
                if bad <= 5 {
                    let at = actual.iter().zip(&expected).position(|(a, b)| !same(*a, *b));
                    eprintln!("{file}: tag {tag:?} differs at output {at:?}: Rust {:?}, KartSim {:?}", at.map(|i| actual[i]), at.map(|i| expected[i]));
                }
            }
        }
        let families: Vec<String> = ["BH", "MZ", "BS", "JM", "DJ"].iter().map(|f| format!("{f} {}", by_family.get(*f).copied().unwrap_or(0))).collect();
        println!("{file}: {cases} cases, {bad} differ ({}; the rest are other tags); {changed} changed the velocity, {actions} started a road action", families.join(", "));
        if bad > 0 { failures += 1; }
    }
    if failures > 0 { return Err(format!("{failures} case files differ").into()); }
    Ok(())
}
