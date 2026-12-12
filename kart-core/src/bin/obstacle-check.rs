//! The Rust obstacle scene against Node's, on dumps from tools/obstacle-dump.mjs (issue #34 phase 2): the moving obstacles of a track posed with no kart,
//! so nothing throttles. Usage: obstacle-check <KartSim dir> [--more <dir>]... [--control phase] <dump.jsonl>...
//! Per dump: loads the track (the first of the mirror and the --more folders that holds its container), builds the ObstacleSet, anchors the scene at GO - 464 ms
//! and replays the dump's times (animators update, then the scene renders), comparing after every time the hash of all node matrices (f64 bits), the hash
//! of the animators' triangles and their count. On the first difference it stops that track; when the dump has that line's full state (--full) it also
//! prints the first differing node matrix or animator value. The dump is made by `node --import ./src/bootstrap.mjs ../../../tools/obstacle-dump.mjs --track <id>`
//! in external/KartSim/kart-ai-lab (writes kart-core/data/obstacles/<id>.jsonl).
//! --control phase anchors Rust's scene 16 ms late, the trainer copy's old mistake: every dump must then differ, and the exit status is 0 only if all do.
use kart_core::physics::{moving_obstacles::{ObstacleSet, ObstacleWorld, START_OBSTACLE_PHASE_MS}, track::Track};
use serde_json::Value;
use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

/// A JSON number or the `null` the dump writes for a non-finite one, as an f64's bits.
fn bits(v: &Value) -> u64 { v.as_f64().map_or(u64::MAX, f64::to_bits) }

/// Equal JSON values, numbers by their f64 bits (the dump writes whole numbers without a fraction, serde_json writes f64s with one).
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(_), Value::Number(_)) => bits(a) == bits(b),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q)),
        _ => a == b,
    }
}

fn explain(set: &ObstacleSet, world: &ObstacleWorld, x: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let root_name = |mut node: usize| { while let Some(p) = set.nodes[node].parent { node = p as usize; } set.animators.iter().find(|a| a.root as usize == node).map_or("?", |a| a.name.as_str()).to_string() };
    for (i, expected) in x["matrices"].as_array().into_iter().flatten().enumerate() {
        let expected: Vec<&Value> = expected.as_array().map(|a| a.iter().collect()).unwrap_or_default();
        if let Some(k) = (0..16).find(|&k| bits(expected[k]) != world.matrices[i][k].to_bits()) {
            out.push(format!("node {i} (obstacle {}, parent {:?}) matrix[{k}]: Node {} Rust {}", root_name(i), set.nodes[i].parent, expected[k], world.matrices[i][k]));
            if out.len() >= 5 { break; }
        }
    }
    for (a, expected) in x["animators"].as_array().into_iter().flatten().enumerate() {
        let state = &world.animators[a];
        let rust = serde_json::json!([state.last_update_ms, state.center, state.radius, state.triangles.len(), state.triangles.first().map(|t| serde_json::json!([t.a, t.b, t.c, t.normal, t.motion]))]);
        if !same(expected, &rust) && out.len() < 8 {
            out.push(format!("animator {a} ({}): Node {expected} Rust {rust}", set.animators[a].name));
        }
    }
    out
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let control = args.iter().position(|a| a == "--control").map(|i| { args.remove(i); args.remove(i) });
    if control.as_deref().is_some_and(|c| c != "phase") { return Err("--control takes `phase`".into()); }
    let mut more: Vec<PathBuf> = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(PathBuf::from(args.remove(i + 1))); args.remove(i); }
    if args.len() < 2 { return Err("usage: obstacle-check <KartSim dir> [--more <dir>]... [--control phase] <dump.jsonl>... (dumps from tools/obstacle-dump.mjs)".into()); }
    let kartsim = Path::new(&args[0]);
    let mut failures = 0;
    for file in &args[1..] {
        let mut lines = BufReader::new(std::fs::File::open(file)?).lines();
        let head: Value = serde_json::from_str(&lines.next().ok_or("empty dump")??)?;
        let id = head["track"].as_str().ok_or("track")?;
        let go = head["go"].as_f64().ok_or("go")?;
        let track = Track::load_from(kartsim, id, &more)?;
        let set = track.obstacles.as_ref().ok_or(format!("{id}: Rust finds no moving obstacles in the track"))?;
        if head["obstacles"].as_u64() != Some(set.animators.len() as u64) || head["nodes"].as_u64() != Some(set.nodes.len() as u64) {
            return Err(format!("{id}: Node has {} obstacles and {} nodes, Rust {} and {}", head["obstacles"], head["nodes"], set.animators.len(), set.nodes.len()).into());
        }
        let mut world = ObstacleWorld::new(set);
        let shift = if control.is_some() { 16.0 } else { 0.0 };
        world.start(set, go - START_OBSTACLE_PHASE_MS + shift);
        let (mut frames, mut first_bad, mut poses, mut shapes) = (0usize, None, HashSet::new(), HashSet::new());
        for line in lines {
            let record: Value = serde_json::from_str(&line?)?;
            let t = record["t"].as_f64().ok_or("t")?;
            world.update_animators(set, t, |_| None);
            world.render(set, t);
            frames += 1;
            let (m, o, n) = (world.matrix_hash(), world.triangle_hash(set), world.triangles().count() as u64);
            poses.insert(m.clone());
            shapes.insert(o.clone());
            if record["m"].as_str() != Some(&m) || record["o"].as_str() != Some(&o) || record["n"].as_u64() != Some(n) {
                let what: Vec<&str> = [("matrices", record["m"].as_str() != Some(&m)), ("triangles", record["o"].as_str() != Some(&o)), ("count", record["n"].as_u64() != Some(n))]
                    .into_iter().filter(|(_, bad)| *bad).map(|(name, _)| name).collect();
                println!("{id}: line {} (t {t}, {} ms from GO) differs in {}", record["i"], t - go, what.join(", "));
                if let Some(x) = record.get("x") { for d in explain(set, &world, x) { println!("  {d}"); } }
                first_bad = Some(record["i"].clone());
                break;
            }
        }
        match (&first_bad, control.is_some()) {
            (None, false) => println!("{id}: {frames} times identical (GO {go}; {} obstacles, {} nodes, {} triangles; {} distinct poses, {} distinct triangle sets)",
                set.animators.len(), set.nodes.len(), set.triangle_count(), poses.len(), shapes.len()),
            (Some(_), true) => println!("{id}: control phase +16 ms fails as it must"),
            (None, true) => { println!("{id}: control phase +16 ms still matches: the check cannot see a clock shift"); failures += 1; }
            (Some(_), false) => failures += 1,
        }
    }
    if failures > 0 { return Err(format!("{failures} dumps failed").into()); }
    Ok(())
}
