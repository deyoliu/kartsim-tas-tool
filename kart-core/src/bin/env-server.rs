//! The training env server (training/tools/kart_env_server.mjs) on the Rust core: JSON lines on stdin and
//! stdout, one process hosting `count` keyboard-controlled full races from GO. Same requests and replies as the Node
//! server for `controls: "keyboard"` (kart-ai-lab's KartEnvironment.step plus keyboard-env.mjs KeyboardKartEnvironment:
//! rewards, termination, the 96 observations, the result object, the trace), including the practice starts: `midStart`
//! (share of episodes that start on a random route section, `midSeconds` long), `demoFile` + `demoStart` (a key file, one
//! 5- or 6-value vector per 16 ms frame from GO such as a TAS .frames.json: replay a random-length prefix, then practise
//! `midSeconds`). Random draws come from a seeded PRNG (config `seed`, else the clock); config `fixedDraws` (a list of
//! numbers in [0, 1), or one such list per env, consumed in order as keyboard-env's Math.random calls: one roll per reset,
//! then the practice start's)
//! is the parity hook, `fixedDraws` on the Node server does the same. Not supported, replied as {"error"}:
//! legacy controls, segmentFile, startNudge, referenceId, poses.
//! The JS server stays the reference: change a rule there and here together (the parity script is
//! training/tools/env_parity.py).
//! Usage: env-server <KartSim dir> [vehicle table, default data/vehicles.json]
use kart_core::math::{max, min, round};
use kart_core::physics::race::{Course, Race};
use kart_core::physics::state::Vehicle;
use kart_core::physics::track::Track;
use kart_core::physics::tuning::VehicleConstants;
use kart_core::physics::Sim;
use kart_core::tas::ai::observe;
use kart_core::tas::export::corridor;
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::io::{BufRead, Write};
use std::path::Path;

const KEY_NVEC: [u64; 5] = [4, 3, 3, 3, 3];
const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn clamp(v: f64, lo: f64, hi: f64) -> f64 { max(lo, min(hi, v)) }

/// kart-ai-lab's validateConfig (defaults and limits) plus keyboard-env's options.
struct Config {
    track_id: String, vehicle: u32, laps: f64, max_seconds: f64, progress_reward: f64, collision_penalty: f64,
    gauge_bonus: f64, time_cost: f64, hold_throttle: bool, guard_repress: bool,
    /// keyboard-env midStart / midSeconds / demoStart (0 without a demo) and the demonstration's frames
    mid_start: f64, mid_seconds: f64, demo_start: f64, demo: Option<Vec<[u8; 6]>>,
    fixed_draws: Option<Vec<Vec<f64>>>, seed: u64,
}

/// A demonstration file: a JSON list of key vectors, one per 16 ms frame from GO. TAS `.frames.json` files are this
/// (six values: steer 0-3, up, drift, nitro, charger, down 0-2); five values (the training action) also load.
fn load_demo(path: &str) -> Result<Vec<[u8; 6]>, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("demoFile {path}: {e}"))?;
    let rows: Vec<Vec<u64>> = serde_json::from_str(&text).map_err(|e| format!("demoFile {path}: {e}"))?;
    if rows.is_empty() { return Err(format!("demoFile {path} has no frames")); }
    rows.iter().enumerate().map(|(n, row)| {
        if (row.len() != 5 && row.len() != 6) || row.iter().enumerate().any(|(i, &x)| x >= *KEY_NVEC.get(i).unwrap_or(&3)) {
            return Err(format!("demoFile {path}: frame {n} is not a key vector: {row:?}"));
        }
        let mut a = [0u8; 6];
        for (i, &x) in row.iter().enumerate() { a[i] = x as u8; }
        Ok(a)
    }).collect()
}

/// Math.random for the episodes' practice starts: the `fixedDraws` list when given (then running out is an error),
/// else a splitmix64 stream.
struct Draws { fixed: Option<VecDeque<f64>>, state: u64 }

impl Draws {
    fn next(&mut self) -> Result<f64, String> {
        if let Some(fixed) = &mut self.fixed { return fixed.pop_front().ok_or_else(|| "fixedDraws ran out".to_owned()); }
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        Ok(((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64)
    }
}

fn number(c: &Map<String, Value>, key: &str, default: f64, lo: f64, hi: f64, integer: bool) -> Result<f64, String> {
    let Some(v) = c.get(key).filter(|v| !v.is_null()) else { return Ok(default) };
    match v.as_f64() {
        Some(x) if x.is_finite() && x >= lo && x <= hi && (!integer || x.fract() == 0.0) => Ok(x),
        _ => Err(format!("{key} must be a {} between {lo} and {hi}", if integer { "integer" } else { "number" })),
    }
}

impl Config {
    fn parse(c: &Map<String, Value>) -> Result<Config, String> {
        if c.get("segmentFile").is_some_and(|v| !v.is_null()) { return Err("config.segmentFile is not supported by the Rust env server (use --sim node)".into()); }
        if c.get("startNudge").and_then(Value::as_f64).is_some_and(|v| v != 0.0) { return Err("config.startNudge is not supported by the Rust env server (use --sim node)".into()); }
        let demo = match c.get("demoFile").and_then(Value::as_str).filter(|s| !s.is_empty()) { Some(path) => Some(load_demo(path)?), None => None };
        // fixedDraws: one list every env copies, or one list per env (env i takes list i modulo their count)
        let draws = |l: &Value| l.as_array().and_then(|l| l.iter().map(|x| x.as_f64().filter(|x| (0.0..1.0).contains(x))).collect::<Option<Vec<_>>>());
        let fixed_draws = match c.get("fixedDraws").and_then(Value::as_array).filter(|l| !l.is_empty()) {
            Some(l) if l.iter().all(Value::is_array) => Some(l.iter().map(draws).collect::<Option<Vec<_>>>()),
            Some(_) => Some(draws(&c["fixedDraws"]).map(|l| vec![l])),
            None => None,
        }.map(|d| d.ok_or("fixedDraws must be an array of numbers in [0, 1), or an array of such arrays")).transpose()?;
        let seed = c.get("seed").and_then(Value::as_u64).unwrap_or_else(|| {
            let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64);
            t ^ (std::process::id() as u64) << 32
        });
        if c.get("referenceId").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) { return Err("config.referenceId is not supported by the Rust env server".into()); }
        let flag = |k: &str| c.get(k).and_then(Value::as_bool).unwrap_or(false);
        Ok(Config {
            track_id: c.get("trackId").and_then(Value::as_str).unwrap_or("village_R01").to_owned(),
            vehicle: number(c, "vehicleId", 373.0, 0.0, u32::MAX as f64, true)? as u32,
            laps: number(c, "laps", 2.0, 1.0, 5.0, true)?,
            max_seconds: number(c, "maxEpisodeSeconds", 240.0, 10.0, 600.0, false)?,
            progress_reward: number(c, "progressReward", 0.05, 0.001, 1.0, false)?,
            collision_penalty: number(c, "collisionPenalty", 2.0, 0.0, 20.0, false)?,
            gauge_bonus: c.get("gaugeBonus").and_then(Value::as_f64).unwrap_or(0.0),
            time_cost: c.get("timeCost").and_then(Value::as_f64).unwrap_or(0.09375),
            hold_throttle: flag("holdThrottle"), guard_repress: flag("guardRepress"),
            mid_start: c.get("midStart").and_then(Value::as_f64).unwrap_or(0.0), mid_seconds: c.get("midSeconds").and_then(Value::as_f64).unwrap_or(30.0),
            demo_start: if demo.is_some() { c.get("demoStart").and_then(Value::as_f64).unwrap_or(0.0) } else { 0.0 }, demo,
            fixed_draws, seed,
        })
    }
}

#[derive(Default)]
struct Stats { nitros: u32, small_boosts: u32, instants: u32, boost_frames: u32, slide_frames: u32, frames: u32 }

struct Env<'a> {
    race: Race<'a>,
    cfg: &'a Config,
    frames: usize,
    done: bool,
    reason: &'static str,
    previous_distance: f64,
    farthest: f64,
    last_progress_at: f64,
    reward_sum: f64,
    steps: u32,
    stats: Stats,
    bars_spent: f64,
    key_log: String, repress_log: String, state_log: String,
    prev_state: f64,
    prev_instant: bool,
    draws: Draws,
    /// the route sections a mid-course start can pick (lap 1 in route order, not the last section) and the course
    /// distance at each one's start
    lap1: Vec<(usize, f64)>,
    /// this episode is a practice run (placed mid-course or after a demonstration prefix) that ends on its clock
    mid: bool,
    start_distance: f64,
    practice_from: f64,
    /// kart-ai-lab's frames [elapsed, x, z, km/h] when tracing (record() at GO, every 4th step and the last)
    path: Option<Vec<[f64; 4]>>,
}

struct StepOut { obs: Vec<f64>, reward: f64, done: bool, truncated: bool, result: Value }

impl<'a> Env<'a> {
    fn new(sim: Sim<'a>, course: &'a Course, kart: &'a VehicleConstants, cfg: &'a Config, frames: usize, trace: bool, index: u64) -> Env<'a> {
        let race = Race::start(sim, course, &kart.visual, cfg.laps);
        let route = &race.sim.track.route;
        // keyboard-env placeMidCourse's lap1: walk lap 1 from the first section, the start's own (last) section stays official
        let (mut lap1, mut k, mut at) = (Vec::new(), route.first_section, 0.0);
        loop {
            lap1.push((k, at));
            at += route.sections[k].length as f64;
            k = route.sections[k].outgoing[0].section;
            if k == route.first_section { break; }
        }
        lap1.retain(|&(k, _)| k != route.last_section);
        let draws = Draws { fixed: cfg.fixed_draws.as_ref().map(|d| d[index as usize % d.len()].iter().copied().collect()), state: cfg.seed ^ (index + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15) };
        let mut env = Env {
            race, cfg, frames, done: false, reason: "", previous_distance: 0.0, farthest: 0.0, last_progress_at: 0.0, reward_sum: 0.0, steps: 0,
            stats: Stats::default(), bars_spent: 0.0, key_log: String::new(), repress_log: String::new(), state_log: String::new(),
            prev_state: 0.0, prev_instant: false, draws, lap1, mid: false, start_distance: 0.0, practice_from: 0.0, path: trace.then(Vec::new),
        };
        env.begin();
        env
    }

    /// keyboard-env reset(offset): the race at GO (the board's countdown included), or a practice start (a roll below
    /// demoStart: replay a random-length prefix of the demonstration from GO; below demoStart + midStart: placed on a random
    /// route section with no countdown), fresh episode bookkeeping. Draws, in keyboard-env's order: the roll, then the
    /// section, the speed and the slot count, or the prefix length.
    fn reset(&mut self, offset: f64) -> Result<Vec<f64>, String> {
        let roll = self.draws.next()?;
        let from_demo = roll < self.cfg.demo_start;
        self.mid = roll < self.cfg.demo_start + self.cfg.mid_start;
        if self.mid && !from_demo {
            self.race.reset_grid_only(offset);
            self.begin(); // the trace starts at the grid, as keyboard-env's record() does before placeMidCourse
            let pick = self.lap1[(self.draws.next()? * self.lap1.len() as f64).floor() as usize];
            let speed = self.draws.next()? * 250.0 / 3.6;
            let slots = (self.draws.next()? * 3.0).floor() as usize;
            self.race.place_mid_course(pick.0, pick.1, speed, slots);
            self.previous_distance = self.race.course_progress();
            self.farthest = self.previous_distance;
            self.start_distance = self.previous_distance;
            self.practice_from = 0.0;
        } else {
            self.race.reset_at(offset);
            self.begin();
        }
        if from_demo {
            let demo = self.cfg.demo.as_ref().expect("demo_start is 0 without a demo");
            let frames = (self.draws.next()? * demo.len() as f64 * 0.97).floor() as usize;
            self.follow_demo(demo, frames);
        }
        self.observe()
    }

    /// keyboard-env followDemo: drive the demonstration's first `frames` frames (counted in the episode's stats, the
    /// keys not logged), then start the practice run there.
    fn follow_demo(&mut self, demo: &[[u8; 6]], frames: usize) {
        for keys in demo.iter().take(frames) {
            if self.done { break; }
            self.race.press_keys(keys);
            self.race.frame_counting(&mut self.bars_spent);
            self.count();
            if self.race.s.done { self.done = true; self.reason = "finished"; }
        }
        self.previous_distance = self.race.course_progress();
        self.farthest = self.previous_distance;
        self.start_distance = self.previous_distance;
        self.last_progress_at = self.race.s.elapsed;
        self.practice_from = self.race.s.elapsed;
    }

    fn begin(&mut self) {
        self.done = false;
        self.reason = "";
        self.previous_distance = self.race.course_progress();
        self.farthest = self.previous_distance;
        self.last_progress_at = 0.0;
        self.reward_sum = 0.0;
        self.steps = 0;
        self.stats = Stats::default();
        self.bars_spent = 0.0;
        self.key_log.clear(); self.repress_log.clear(); self.state_log.clear();
        self.prev_state = 0.0;
        self.prev_instant = false;
        if self.path.is_some() { self.path = Some(vec![self.point()]); }
    }

    fn point(&self) -> [f64; 4] {
        let (v, p) = (&self.race.sim.v, self.race.sim.v.body.position);
        [self.race.s.elapsed, p.x, p.z, v.runtime.v.cached_display_speed_kmh]
    }

    fn observe(&mut self) -> Result<Vec<f64>, String> {
        let obs = observe(&mut self.race);
        if obs.len() != 96 || obs.iter().any(|x| !x.is_finite()) { return Err("observation holds a non-finite value".into()); }
        Ok(obs)
    }

    /// keyboard-env earnedBars: bars in the slots, the committed gauge and the bars spent on nitro.
    fn earned_bars(&self) -> f64 {
        let committed = self.race.sim.v.runtime.v.committed_gauge;
        self.race.filled_slots() + if committed.is_finite() { committed / self.race.sim.tuning.drift_max_gauge } else { 0.0 } + self.bars_spent
    }

    /// keyboard-env count: technique use this episode.
    fn count(&mut self) {
        let rt = &self.race.sim.v.runtime.v;
        let (s, state) = (&mut self.stats, rt.physics_state);
        if state != self.prev_state {
            if state == 3.0 || state == 4.0 { s.nitros += 1; } else if state == 2.0 { s.small_boosts += 1; }
        }
        if rt.instant_acceleration_active && !self.prev_instant { s.instants += 1; }
        if state == 2.0 || state == 3.0 || state == 4.0 || state == 10.0 || rt.instant_acceleration_active { s.boost_frames += 1; }
        if rt.one_substep_drift { s.slide_frames += 1; }
        s.frames += 1;
        self.prev_state = state;
        self.prev_instant = rt.instant_acceleration_active;
    }

    /// keyboard-env stateCode: 0 driving, 1 drifting, 2 drift-exit boost, 3 nitro; +4 while instant acceleration runs.
    fn state_code(&self) -> u8 {
        let rt = &self.race.sim.v.runtime.v;
        let s = rt.physics_state;
        let kind = if s == 3.0 || s == 4.0 || s == 10.0 { 3 } else if s == 2.0 { 2 } else if rt.active_drift { 1 } else { 0 };
        kind + if rt.instant_acceleration_active { 4 } else { 0 }
    }

    /// keyboard-env step.
    fn step(&mut self, action: &[u64]) -> Result<StepOut, String> {
        if self.done { return Err("an episode that ended must be reset".into()); }
        if (action.len() != 5 && action.len() != 6) || action.iter().enumerate().any(|(i, &x)| x >= *KEY_NVEC.get(i).unwrap_or(&3)) {
            return Err(format!("invalid keyboard action {action:?}"));
        }
        let mut a = [0u8; 6];
        for (i, &x) in action.iter().enumerate() { a[i] = x as u8; }
        let (before_crashes, earned_before) = (self.race.sim.v.runtime.v.result_crash_count, self.earned_bars());
        let slots_before_keys = self.race.filled_slots();
        let rt = &self.race.sim.v.runtime.v;
        let ps = rt.physics_state;
        let nitro = ps == 3.0 || ps == 4.0 || ps == 10.0;
        let wasted = a[1] == 2 && rt.drift_lifecycle_b50 <= 0.0;
        if self.cfg.hold_throttle && nitro && (a[1] == 0 || a[1] == 2 && rt.state_remaining_ms > 1500.0)
            || self.cfg.guard_repress && (nitro || ps == 2.0) && wasted { a[1] = 1; }
        // the keys re-pressed (up..charger as bits 3..0) are what pressKeys will do with the keys held now
        let held = self.race.s.held;
        let represses = (2..=5).fold(0usize, |mask, i| mask | if a[i - 1] == 2 && held[i] { 1 << (5 - i) } else { 0 });
        self.race.press_keys(&a);
        self.bars_spent += max(0.0, slots_before_keys - self.race.filled_slots());
        let held = self.race.s.held;
        let bits = (2..=5).fold(0usize, |bits, i| bits << 1 | held[i] as usize);
        self.key_log.push(B64[(a[0] as usize) << 4 | bits] as char);
        self.repress_log.push(B64[represses] as char);
        for _ in 0..self.frames {
            if self.done { break; }
            self.race.frame_counting(&mut self.bars_spent);
            self.count();
            if self.race.s.done { self.done = true; self.reason = "finished"; }
        }
        self.steps += 1;
        self.state_log.push_str(&self.state_code().to_string());
        // kart-ai-lab's progress, termination and reward rules, the time cost scaled to the frames per decision
        let sim = &self.race.sim;
        let p = sim.v.body.position;
        let distance = self.race.course_progress();
        let delta = clamp(distance - self.previous_distance, -15.0, 15.0);
        self.previous_distance = distance;
        let elapsed = self.race.s.elapsed;
        if distance > self.farthest + 1.0 { self.farthest = distance; self.last_progress_at = elapsed; }
        let limit_ms = if self.mid { self.cfg.mid_seconds * 1000.0 + self.practice_from } else { self.cfg.max_seconds * 1000.0 };
        if !self.done {
            let kmh = sim.v.runtime.v.cached_display_speed_kmh;
            self.reason = if ![p.x, p.y, p.z, kmh].iter().all(|x| x.is_finite()) { "invalid-state" }
                else if corridor(&sim.track.route, self.race.s.route.section, p).1 { "off-track" }
                else if elapsed - self.last_progress_at > 8000.0 { "stuck" }
                else if elapsed >= limit_ms { "timeout" }
                else { "" };
            self.done = !self.reason.is_empty();
        }
        let crashes = self.race.sim.v.runtime.v.result_crash_count - before_crashes;
        let mut reward = delta * self.cfg.progress_reward - self.cfg.time_cost * self.frames as f64 * 0.016 - crashes * self.cfg.collision_penalty
            + self.cfg.gauge_bonus * (self.earned_bars() - earned_before);
        // a mid-course practice run always ends on its clock: that is not a failure
        if self.done { reward += if self.reason == "finished" { 20.0 } else if self.mid && self.reason == "timeout" { 0.0 } else { -5.0 }; }
        // a failed run pays the time cost up to its clock limit, as if it had crawled there
        if self.done && self.reason != "finished" && self.reason != "timeout" { reward -= self.cfg.time_cost * max(0.0, limit_ms - elapsed) / 1000.0; }
        self.reward_sum += reward;
        if self.steps % 4 == 0 || self.done {
            let point = self.point();
            if let Some(path) = &mut self.path { path.push(point); }
        }
        let obs = self.observe()?;
        let result = if self.done { self.result() } else { Value::Null };
        Ok(StepOut { obs, reward, done: self.done, truncated: self.reason == "timeout", result })
    }

    /// keyboard-env result (kart-ai-lab's plus the technique counters and the per-decision logs).
    fn result(&self) -> Value {
        let (s, rt) = (&self.stats, &self.race.sim.v.runtime.v);
        let share = |n: u32| if s.frames > 0 { round(n as f64 / s.frames as f64 * 1000.0) / 1000.0 } else { 0.0 };
        let mut result = json!({
            "completed": self.reason == "finished", "reason": self.reason, "timeMs": self.race.s.elapsed,
            "progress": clamp(self.farthest / (self.race.course.length * self.cfg.laps), 0.0, 1.0),
            "distance": max(0.0, self.farthest), "collisions": rt.result_crash_count as i64, "reward": self.reward_sum, "steps": self.steps,
            "referenceErrorMeters": null, "referenceSamples": 0, "midStart": self.mid,
            "gaugeBars": round(self.earned_bars() * 100.0) / 100.0, "nitros": s.nitros, "smallBoosts": s.small_boosts, "instants": s.instants,
            "boostShare": share(s.boost_frames), "slideShare": share(s.slide_frames),
            "keys": self.key_log, "represses": self.repress_log, "states": self.state_log, "stepMs": self.frames * 16,
        });
        if self.mid { result["practiceMetres"] = json!(round(self.race.course_progress() - self.start_distance)); }
        result
    }

    /// kart_env_server.mjs episodePath: [x, z, seconds, km/h] about every 200 ms.
    fn episode_path(&self) -> Value {
        let round1 = |v: f64| round(v * 10.0) / 10.0;
        let mut last = f64::NEG_INFINITY;
        let mut points = Vec::new();
        for f in self.path.iter().flatten() {
            if f[0] - last < 200.0 { continue; }
            points.push(json!([round1(f[1]), round1(f[2]), round(f[0] / 10.0) / 100.0, round(f[3])]));
            last = f[0];
        }
        Value::Array(points)
    }
}

struct Server<'a> {
    kartsim: &'a Path,
    vehicles: &'a Path,
    envs: Vec<Env<'static>>,
    tracing: bool,
}

/// Every make leaks its track, kart table and config: the process hosts one set of envs for its whole life.
fn leak<T>(x: T) -> &'static T { Box::leak(Box::new(x)) }

impl Server<'_> {
    fn make(&mut self, req: &Value) -> Result<Value, String> {
        let count = req["count"].as_u64().unwrap_or(1);
        if !(1..=64).contains(&count) { return Err("count must be 1-64".into()); }
        if req["controls"].as_str().unwrap_or("legacy") != "keyboard" { return Err("the Rust env server supports controls \"keyboard\" only".into()); }
        let frames = req["frames"].as_u64().unwrap_or(2);
        if !(1..=8).contains(&frames) { return Err("frames must be 1-8".into()); }
        let empty = Map::new();
        let cfg = leak(Config::parse(req["config"].as_object().unwrap_or(&empty))?);
        let track = leak(Track::load(self.kartsim, &cfg.track_id).map_err(|e| format!("track {}: {e}", cfg.track_id))?);
        let course = leak(Course::new(&track.route));
        let kart = leak(VehicleConstants::load(self.vehicles, cfg.vehicle).map_err(|e| e.to_string())?);
        let trace = req["trace"].as_bool() == Some(true);
        self.envs = (0..count).map(|i| {
            let sim = Sim::new(Vehicle::new(&kart.tuning, &kart.collision_shape), &kart.tuning, &kart.collision_shape, track);
            Env::new(sim, course, kart, cfg, frames as usize, trace, i)
        }).collect();
        self.tracing = trace;
        let obs_size = self.envs[0].observe()?.len();
        let signature = json!({ "rules": "kartsim-static-ppo-v1", "observation": "route-rays-28-v1", "action": "kart-12-v1", "trackId": cfg.track_id,
            "vehicleId": cfg.vehicle, "laps": cfg.laps as u32, "trackHash": null, "sourceHash": null, "frameMs": 16, "actionFrames": frames,
            "dimensions": "standard-0.9x1.5x1", "speed": 7, "referenceHash": null, "controls": "keyboard-v10", "core": "rust" });
        let mut reply = json!({ "obs_size": obs_size, "action_space": { "type": "multidiscrete", "nvec": KEY_NVEC },
            "actions": ["steer", "up", "shift", "ctrl", "charger"], "signature": signature, "track_length": course.length });
        if trace {
            // kart-ai-lab loadTrack's route: every section's frames from the first section round the loop
            let sections = &track.route.sections;
            let (mut route, mut k) = (Vec::new(), track.route.first_section);
            loop {
                for f in &sections[k].frames { route.push(json!([round(f.position.x as f64 * 10.0) / 10.0, round(f.position.z as f64 * 10.0) / 10.0])); }
                k = sections[k].outgoing[0].section;
                if k == track.route.first_section { break; }
            }
            reply["route"] = Value::Array(route);
        }
        Ok(reply)
    }

    fn offsets(&self, list: &Value, name: &str) -> Result<Vec<f64>, String> {
        let bad = || format!("{name} must be an array of {} valid values", self.envs.len());
        if self.envs.is_empty() { return Err("make must come first".into()); }
        let list = list.as_array().filter(|l| l.len() == self.envs.len()).ok_or_else(bad)?;
        list.iter().map(|o| o.as_f64().filter(|o| o.abs() <= 2.0).ok_or_else(bad)).collect()
    }

    fn reset(&mut self, req: &Value) -> Result<Value, String> {
        let offsets = self.offsets(&req["offsets"], "offsets")?;
        let obs = self.envs.iter_mut().zip(offsets).map(|(env, o)| env.reset(o)).collect::<Result<Vec<_>, _>>()?;
        Ok(json!({ "obs": obs }))
    }

    fn step(&mut self, req: &Value) -> Result<Value, String> {
        if self.envs.is_empty() { return Err("make must come first".into()); }
        let actions = req["actions"].as_array().filter(|l| l.len() == self.envs.len() && l.iter().all(Value::is_array))
            .ok_or_else(|| format!("actions must be an array of {} valid values", self.envs.len()))?;
        let resets = if req.get("reset_offsets").is_some_and(|v| !v.is_null()) { Some(self.offsets(&req["reset_offsets"], "reset_offsets")?) } else { None };
        let mut out = Map::new();
        let (mut obs, mut reward, mut done, mut truncated, mut result) = (vec![], vec![], vec![], vec![], vec![]);
        let (mut terminal, mut trace) = (vec![], vec![]);
        for (i, env) in self.envs.iter_mut().enumerate() {
            let action: Vec<u64> = actions[i].as_array().unwrap().iter().map(|x| x.as_u64().unwrap_or(u64::MAX)).collect();
            let t = env.step(&action)?;
            reward.push(t.reward); done.push(t.done); truncated.push(t.truncated); result.push(t.result);
            if self.tracing { trace.push(if t.done { env.episode_path() } else { Value::Null }); }
            match &resets {
                None => obs.push(t.obs),
                Some(offsets) => {
                    if t.done {
                        terminal.push(Some(t.obs));
                        obs.push(env.reset(offsets[i])?);
                    } else { terminal.push(None); obs.push(t.obs); }
                }
            }
        }
        out.insert("obs".into(), json!(obs));
        out.insert("reward".into(), json!(reward));
        out.insert("done".into(), json!(done));
        out.insert("truncated".into(), json!(truncated));
        out.insert("result".into(), json!(result));
        if resets.is_some() { out.insert("terminal_obs".into(), json!(terminal)); }
        if self.tracing { out.insert("trace".into(), json!(trace)); }
        Ok(Value::Object(out))
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let kartsim = Path::new(args.get(1).ok_or("usage: env-server <KartSim dir> [vehicle table]")?);
    let vehicles = Path::new(args.get(2).map_or("data/vehicles.json", String::as_str));
    let mut server = Server { kartsim, vehicles, envs: Vec::new(), tracing: false };
    let (stdin, stdout) = (std::io::stdin(), std::io::stdout());
    let mut out = std::io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() { continue; }
        let reply = match serde_json::from_str::<Value>(&line) {
            Err(e) => Err(e.to_string()),
            Ok(req) => match req["cmd"].as_str() {
                Some("make") => server.make(&req),
                Some("reset") => server.reset(&req),
                Some("step") => server.step(&req),
                Some("close") => return Ok(()),
                other => Err(format!("unknown cmd {}", other.unwrap_or("?"))),
            },
        };
        serde_json::to_writer(&mut out, &reply.unwrap_or_else(|e| json!({ "error": e })))?;
        out.write_all(b"\n")?;
        out.flush()?;
    }
    Ok(())
}
