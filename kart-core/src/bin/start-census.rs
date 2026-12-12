//! Census of the LEGACY start against the tool's (issue #11, history): for every `ok` track of the status table, the game's own countdown
//! (the TAS tool's start until 2026-12-12, no longer in `Race`; the census rebuilds it from the public steps) against the AI board's, which is
//! now the tool's only start (`Race::start`), and the two halves of their difference alone. It reproduces the numbers behind that decision
//! (127 of 299 tracks differ within 300 frames; 90 of 200 saved finishing keys do not finish under the board's start).
//!
//! Usage (from kart-core/): start-census <KartSim dir> [--more <dir>]... [--catalog ../training/catalog.json] [--vehicle 1587] [--frames 300]
//!                          [--tracks id,id,...] [--keys-dir <dir>] [--trace <id>]
//!
//! Four starts are built from the same steps as `Race::countdown` (each run checks that its own Board is `Race::start`'s, bit for bit):
//!   game      first step at GO-7000, grid GO-6992 ... GO-16, GO runs a coordinator pass       (the legacy start)
//!   board     first step at GO-7000, grid GO-6984 ... GO-8,  GO only synchronizes the clock   (= Race::start, the tool's start)
//!   phase     the game's grid, GO only synchronizes the clock   (board vs phase = the 8 ms grid phase alone)
//!   gopass    the board's grid, GO runs a coordinator pass       (board vs gopass = GO's coordinator pass alone)
//! Each is compared with `board` (the target): the whole race state at GO (the state race-check hashes: race state, vehicle, obstacles while they run)
//! and its first differing fields, then `--frames` neutral frames and `--frames` frames with the throttle held, each from a fresh start: the first frame
//! whose position differs (0 = GO), the largest position difference, and whether the whole state is identical after the last frame.
//! One JSON line per track, then a summary. A track Rust cannot open (load error, `unported` panic) gets a line with its status, not a crash.
//! Also per track, under the board's grid: whether the kart is still moving in the last countdown ticks (`creep`: the largest step of the last 10
//! ticks, m; `speed`: |v| at the last tick, m/s), whether it is grounded, the ground normal's y, and whether the track has moving obstacles, still
//! moving roads or rails.
//! `--keys-dir <dir>`: also race `<dir>/<id>.frames.json` (a track's saved finishing keys, e.g. runs/verify-all/keys) to its end under the game's and
//! the board's start: both finish frames, the first frame whose position differs, the largest position difference (`keys` in the line).
//! `--trace <id>`: instead, the kart's state on every one of the last 12 countdown steps and the first 5 frames after GO of each start, for one track.
use kart_core::physics::{diff::differences, hash::state_hash, race::{Course, Race}, state::{Input, Vehicle, V3}, track::Track,
    tuning::VehicleConstants, Sim};
use kart_core::tas::session::{parse_frames, Frame};
use serde_json::{json, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static LAST_PANIC: Mutex<String> = Mutex::new(String::new());

#[derive(Clone, Copy, PartialEq)]
enum Grid { Game, Board }

/// A countdown: where the 437 grid steps fall, and whether GO runs a coordinator pass.
#[derive(Clone, Copy)]
struct Start { name: &'static str, grid: Grid, go_pass: bool }

const GAME: Start = Start { name: "game", grid: Grid::Game, go_pass: true };
const BOARD: Start = Start { name: "board", grid: Grid::Board, go_pass: false };
const PHASE: Start = Start { name: "phase", grid: Grid::Game, go_pass: false };
const GOPASS: Start = Start { name: "gopass", grid: Grid::Board, go_pass: true };

/// The kart on one countdown step (or frame): the clock time and its motion.
struct Tick { t: f64, p: V3, v: V3, w: V3, n: V3, grounded: bool }

fn tick(race: &Race, t: f64) -> Tick {
    let v = &race.sim.v;
    Tick { t, p: v.body.position, v: v.body.linear_velocity, w: v.body.angular_velocity, n: v.wheels.average_normal, grounded: v.wheels.grounded }
}

/// `Race::start` with the countdown `start`: Race::idle is place_at_start, then go() and countdown() step by step (race.rs).
fn start<'a>(track: &'a Track, course: &'a Course, kart: &'a VehicleConstants, laps: f64, start: Start, mut trace: Option<&mut Vec<Tick>>) -> Race<'a> {
    let sim = Sim::new(Vehicle::new(&kart.tuning, &kart.collision_shape), &kart.tuning, &kart.collision_shape, track);
    let mut race = Race::idle(sim, course, &kart.visual, laps);
    let neutral = Input::default();
    race.run_coordinator(&neutral);
    race.sim.set_vehicle_animation_slot(0.0);
    let go = race.s.now;
    race.sim.v.runtime.race_motion_locked = true;
    race.sim.v.clock.last_ms = 0.0;
    race.sim.start_obstacles(go - race.obstacle_phase_ms);
    race.s.now = go - 7000.0;
    race.run_coordinator(&neutral);
    race.sim.render_obstacles(race.s.now);
    if let Some(trace) = trace.as_deref_mut() { trace.push(tick(&race, race.s.now)); }
    let mut t = match start.grid { Grid::Game => go - 437.0 * 16.0, Grid::Board => go - 7000.0 + 16.0 };
    while t < go {
        race.s.now = t;
        race.run_coordinator(&neutral);
        race.sim.render_obstacles(t);
        if let Some(trace) = trace.as_deref_mut() { trace.push(tick(&race, t)); }
        t += 16.0;
    }
    race.sim.v.runtime.race_motion_locked = false;
    race.s.now = go;
    if start.go_pass { race.run_coordinator(&neutral) } else { race.sim.synchronize_vehicle_clock(go) }
    race.sim.render_obstacles(go);
    if let Some(trace) = trace { trace.push(tick(&race, go)); }
    race
}

/// The state race-check hashes.
fn state_json(race: &Race) -> Value {
    let mut state = serde_json::to_value(&race.s).expect("race state");
    state["vehicle"] = serde_json::to_value(&race.sim.v).expect("vehicle");
    if race.sim.obstacles.started { state["obstacles"] = serde_json::to_value(&race.sim.obstacles).expect("obstacles"); }
    state
}

const NEUTRAL: [u8; 6] = [0, 0, 0, 0, 0, 0];
const THROTTLE: [u8; 6] = [0, 1, 0, 0, 0, 0];

/// `frames` frames of `keys` from GO: the position at GO and after every frame, and the state after the last.
fn drive(race: &mut Race, keys: [u8; 6], frames: usize) -> (Vec<V3>, Value) {
    let mut positions = vec![race.sim.v.body.position];
    for _ in 0..frames {
        race.press_keys(&keys);
        race.frame();
        positions.push(race.sim.v.body.position);
    }
    (positions, state_json(race))
}

fn dist(a: V3, b: V3) -> f64 { ((a.x - b.x).powi(2) + (a.y - b.y).powi(2) + (a.z - b.z).powi(2)).sqrt() }

/// One drive of `x` against the board's: first differing position frame (0 = GO), largest position difference, whole state identical at the end.
fn compare_drive(board: &(Vec<V3>, Value), x: &(Vec<V3>, Value)) -> Value {
    let first = board.0.iter().zip(&x.0).position(|(a, b)| a != b);
    let max = board.0.iter().zip(&x.0).map(|(a, b)| dist(*a, *b)).fold(0.0, f64::max);
    json!({ "first": first, "max": max, "end": state_hash(&board.1) == state_hash(&x.1) })
}

struct Ctx<'a> { track: &'a Track, course: &'a Course, kart: &'a VehicleConstants, laps: f64, frames: usize, keys: Option<Vec<Frame>> }

/// A key file raced to its end (race-core's step: keys, then one frame; only the finish ends it) under `s`: the finish frame and every position.
fn race_keys(c: &Ctx, s: Start, keys: &[Frame]) -> (Option<usize>, Vec<V3>) {
    let mut race = start(c.track, c.course, c.kart, c.laps, s, None);
    let mut positions = vec![race.sim.v.body.position];
    for (f, k) in keys.iter().enumerate() {
        race.press_keys(k);
        race.frame();
        positions.push(race.sim.v.body.position);
        if race.s.done { return (Some(f + 1), positions); }
    }
    (None, positions)
}

fn census(c: &Ctx) -> Value {
    let build = |s: Start| start(c.track, c.course, c.kart, c.laps, s, None);
    // Guard: the board's replica is Race::start, the tool's one start (the game's is the legacy start and has no twin in Race any more).
    {
        let sim = Sim::new(Vehicle::new(&c.kart.tuning, &c.kart.collision_shape), &c.kart.tuning, &c.kart.collision_shape, c.track);
        let own = Race::start(sim, c.course, &c.kart.visual, c.laps);
        if state_hash(&state_json(&own)) != state_hash(&state_json(&build(BOARD))) { return json!({ "status": "replica-differs", "start": BOARD.name }); }
    }
    let mut trace = Vec::new();
    let board_go = start(c.track, c.course, c.kart, c.laps, BOARD, Some(&mut trace));
    let board_state = state_json(&board_go);
    let last = &trace[trace.len() - 11..trace.len() - 1]; // the last 10 countdown steps (the final entry is GO)
    let creep = last.windows(2).map(|w| dist(w[0].p, w[1].p)).fold(0.0, f64::max);
    let at = &trace[trace.len() - 2];
    let speed = (at.v.x * at.v.x + at.v.y * at.v.y + at.v.z * at.v.z).sqrt();
    let board_neutral = drive(&mut build(BOARD), NEUTRAL, c.frames);
    let board_throttle = drive(&mut build(BOARD), THROTTLE, c.frames);
    let mut out = json!({ "status": "ran", "laps": c.laps,
        "kart": { "creep": creep, "speed": speed, "grounded": at.grounded, "normalY": at.n.y },
        "has": { "obstacles": c.track.obstacles.is_some(), "stillRoads": c.track.moving.is_some(), "rails": c.track.rail.is_some() } });
    for s in [GAME, PHASE, GOPASS] {
        let go = build(s);
        let state = state_json(&go);
        let fields = differences(&board_state, &state, 6);
        out[s.name] = json!({
            "go": { "state": fields.is_empty(), "pos": dist(board_go.sim.v.body.position, go.sim.v.body.position), "fields": fields },
            "neutral": compare_drive(&board_neutral, &drive(&mut build(s), NEUTRAL, c.frames)),
            "throttle": compare_drive(&board_throttle, &drive(&mut build(s), THROTTLE, c.frames)),
        });
    }
    if let Some(keys) = &c.keys {
        let (game_finish, game) = race_keys(c, GAME, keys);
        let (board_finish, board) = race_keys(c, BOARD, keys);
        let first = game.iter().zip(&board).position(|(a, b)| a != b);
        let max = game.iter().zip(&board).map(|(a, b)| dist(*a, *b)).fold(0.0, f64::max);
        out["keys"] = json!({ "frames": keys.len(), "gameFinish": game_finish, "boardFinish": board_finish, "first": first, "max": max });
    }
    out
}

fn trace_track(c: &Ctx) {
    let row = |name: &str, k: &Tick| println!("{name}\t{}\t{:.17e}\t{:.17e}\t{:.17e}\t|v| {:.3e}\t|w| {:.3e}\tn.y {:.9}\tgrounded {}", k.t, k.p.x, k.p.y, k.p.z,
        (k.v.x * k.v.x + k.v.y * k.v.y + k.v.z * k.v.z).sqrt(), (k.w.x * k.w.x + k.w.y * k.w.y + k.w.z * k.w.z).sqrt(), k.n.y, k.grounded);
    for s in [GAME, BOARD, PHASE, GOPASS] {
        let mut trace = Vec::new();
        let mut race = start(c.track, c.course, c.kart, c.laps, s, Some(&mut trace));
        println!("# {} (grid {}, GO pass {})", s.name, if s.grid == Grid::Game { "GO-6992..GO-16" } else { "GO-6984..GO-8" }, s.go_pass);
        for k in &trace[trace.len() - 13..] { row(s.name, k); }
        for f in 1..=5 {
            race.press_keys(&NEUTRAL);
            race.frame();
            row(&format!("{}+f{f}", s.name), &tick(&race, race.s.now));
        }
    }
}

fn arg(args: &[String], name: &str) -> Option<String> { args.iter().position(|a| a == name).map(|i| args[i + 1].clone()) }

fn main() -> Result<(), Box<dyn std::error::Error>> {
    std::panic::set_hook(Box::new(|info| {
        let loc = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
        let msg = info.payload().downcast_ref::<String>().cloned().or_else(|| info.payload().downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
        *LAST_PANIC.lock().unwrap() = format!("{msg}{loc}");
    }));
    let mut args: Vec<String> = std::env::args().collect();
    let mut more: Vec<PathBuf> = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(PathBuf::from(args.remove(i + 1))); args.remove(i); }
    if args.len() < 2 { return Err("usage: start-census <KartSim dir> [--more <dir>]... [--catalog f] [--vehicle id] [--frames n] [--tracks a,b] [--trace id]".into()); }
    let kartsim = PathBuf::from(&args[1]);
    let catalog: Value = serde_json::from_reader(std::fs::File::open(arg(&args, "--catalog").unwrap_or("../training/catalog.json".into()))?)?;
    let vehicle: u32 = arg(&args, "--vehicle").map_or(Ok(1587), |v| v.parse())?;
    let frames: usize = arg(&args, "--frames").map_or(Ok(300), |v| v.parse())?;
    let only: Option<Vec<String>> = arg(&args, "--tracks").map(|s| s.split(',').map(str::to_owned).collect());
    let trace = arg(&args, "--trace");
    let keys_dir = arg(&args, "--keys-dir").map(PathBuf::from);
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), vehicle)?;

    let rows: Vec<(String, f64)> = catalog["tracks"].as_array().ok_or("catalog.tracks")?.iter()
        .filter(|r| r["status"] == "ok")
        .filter_map(|r| Some((r["id"].as_str()?.to_owned(), r["laps"].as_f64().or_else(|| r["checks"]["load"]["laps"].as_f64())?)))
        .filter(|(id, _)| trace.as_ref().map_or_else(|| only.as_ref().map_or(true, |o| o.contains(id)), |t| t == id))
        .collect();
    let mut lines: Vec<(String, Value)> = Vec::new();
    for (id, laps) in &rows {
        let loaded = catch_unwind(AssertUnwindSafe(|| Track::load_from(&kartsim, id, &more).map_err(|e| e.to_string())));
        let track = match loaded {
            Ok(Ok(t)) => t,
            Ok(Err(e)) => { lines.push((id.clone(), json!({ "status": "load-error", "msg": e }))); println!("{}", json!({ "track": id, "status": "load-error", "msg": e })); continue; }
            Err(_) => { let msg = LAST_PANIC.lock().unwrap().clone(); println!("{}", json!({ "track": id, "status": "load-error", "msg": msg })); lines.push((id.clone(), json!({ "status": "load-error" }))); continue; }
        };
        let course = Course::new(&track.route);
        let keys = match keys_dir.as_ref().map(|d| d.join(format!("{id}.frames.json"))).filter(|p| p.exists()) {
            None => None,
            Some(p) => {
                let j: Value = serde_json::from_str(&std::fs::read_to_string(&p)?)?;
                let list = if j.is_array() { j } else { j.get("frames").or_else(|| j.get("inputs")).cloned().ok_or("frames or inputs")? };
                Some(parse_frames(&list)?)
            }
        };
        let c = Ctx { track: &track, course: &course, kart: &kart, laps: *laps, frames, keys };
        if trace.is_some() { trace_track(&c); return Ok(()); }
        let line = match catch_unwind(AssertUnwindSafe(|| census(&c))) {
            Ok(v) => v,
            Err(_) => json!({ "status": "unported", "msg": LAST_PANIC.lock().unwrap().clone() }),
        };
        let mut shown = json!({ "track": id });
        shown.as_object_mut().unwrap().extend(line.as_object().unwrap().clone());
        println!("{shown}");
        lines.push((id.clone(), line));
    }

    // Summary: per comparison with the board's start, the tracks whose GO state, GO position, and positions/state after the drives differ.
    let ran: Vec<&(String, Value)> = lines.iter().filter(|(_, l)| l["status"] == "ran").collect();
    println!("# {} ok tracks: {} ran, {} not ({})", rows.len(), ran.len(), lines.len() - ran.len(),
        lines.iter().filter(|(_, l)| l["status"] != "ran").map(|(id, l)| format!("{id}:{}", l["status"].as_str().unwrap_or("?"))).collect::<Vec<_>>().join(" "));
    for name in ["game", "phase", "gopass"] {
        let pick = |f: &dyn Fn(&Value) -> bool| ran.iter().filter(|(_, l)| f(&l[name])).map(|(id, _)| id.as_str()).collect::<Vec<_>>();
        let state = pick(&|x| x["go"]["state"] == false);
        let pos = pick(&|x| x["go"]["pos"].as_f64() != Some(0.0));
        let neutral = pick(&|x| !x["neutral"]["first"].is_null());
        let neutral_end = pick(&|x| x["neutral"]["end"] == false);
        let throttle = pick(&|x| !x["throttle"]["first"].is_null());
        let throttle_end = pick(&|x| x["throttle"]["end"] == false);
        println!("# board vs {name}: GO state differs {}, GO position differs {}, neutral positions differ {} (state at end {}), throttle positions differ {} (state at end {})",
            state.len(), pos.len(), neutral.len(), neutral_end.len(), throttle.len(), throttle_end.len());
        println!("#   throttle positions differ: {}", throttle.join(" "));
    }
    let keyed: Vec<&(String, Value)> = ran.iter().copied().filter(|(_, l)| l.get("keys").is_some()).collect();
    if !keyed.is_empty() {
        let k = |f: &dyn Fn(&Value) -> bool| keyed.iter().filter(|(_, l)| f(&l["keys"])).map(|(id, _)| id.as_str()).collect::<Vec<_>>();
        let game_done = k(&|x| !x["gameFinish"].is_null());
        let same = k(&|x| x["first"].is_null());
        let same_time = k(&|x| !x["gameFinish"].is_null() && x["gameFinish"] == x["boardFinish"]);
        let lost = k(&|x| !x["gameFinish"].is_null() && x["boardFinish"].is_null());
        let moved = k(&|x| !x["gameFinish"].is_null() && !x["boardFinish"].is_null() && x["gameFinish"] != x["boardFinish"]);
        println!("# saved keys: {} tracks, {} finish under the game's start; positions identical under both starts {}; same finish frame {}, a different finish frame {}, no finish on the board's start {}",
            keyed.len(), game_done.len(), same.len(), same_time.len(), moved.len(), lost.len());
        println!("#   different finish frame: {}", moved.join(" "));
        println!("#   no finish on the board's start: {}", lost.join(" "));
    }
    Ok(())
}
