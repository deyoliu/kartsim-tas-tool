//! tools/tas-session.mjs TasSession: one race whose inputs are the single source of truth; per-frame telemetry,
//! snapshots and the finish frame are derived from them.
//!
//! Row f of the telemetry is the state after f 16 ms frames from GO (row 0 = the grid). An edit at frame k restores
//! the newest snapshot at or before k, re-simulates from there and drops the snapshots after it. A snapshot is a
//! copy of the whole race state, taken every `snap_every` frames.
use crate::math::{atan2, hypot3};
use crate::physics::num::{fr, round};
use crate::physics::moving_obstacles::ObstacleWorld;
use crate::physics::race::{Course, Race, RaceState};
use crate::physics::state::{Vehicle, V3};
use crate::physics::track::Track;
use crate::physics::tuning::VehicleConstants;
use crate::physics::Sim;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::time::Instant;

/// One frame of keys: [steer 0-3, up, drift, nitro, charger, down], the last five 0 released, 1 held, 2 re-pressed.
pub type Frame = [u8; 6];

/// tas-session.mjs ILLEGAL: index 0 is legal.
pub const ILLEGAL: [&str; 4] = ["", "teleport", "wall-cross", "invalid-state"];

/// One telemetry row, typed as tas-session.mjs COLUMNS stores it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Row {
    pub x: f32, pub y: f32, pub z: f32,
    pub qw: f32, pub qx: f32, pub qy: f32, pub qz: f32,
    pub kmh: f32, pub state: u8, pub boost_ms: i32, pub slip: f32, pub gauge: f32, pub slots: u8,
    pub progress: f32, pub lap: u8, pub collisions: u16, pub section: u16, pub slide: u8, pub instant: u8,
    pub exit_win: u8, pub status: u16, pub illegal: u8,
}

/// The column names in tas-session.mjs COLUMNS order, and whether each is a Float32Array (rounded for the wire).
const COLUMNS: [(&str, bool); 22] = [
    ("x", true), ("y", true), ("z", true), ("qw", true), ("qx", true), ("qy", true), ("qz", true), ("kmh", true),
    ("state", false), ("boostMs", false), ("slip", true), ("gauge", true), ("slots", false), ("progress", true),
    ("lap", false), ("collisions", false), ("section", false), ("slide", false), ("instant", false), ("exitWin", false),
    ("status", false), ("illegal", false),
];

impl Row {
    fn column(&self, i: usize) -> f64 {
        match i {
            0 => self.x as f64, 1 => self.y as f64, 2 => self.z as f64, 3 => self.qw as f64, 4 => self.qx as f64,
            5 => self.qy as f64, 6 => self.qz as f64, 7 => self.kmh as f64, 8 => self.state as f64, 9 => self.boost_ms as f64,
            10 => self.slip as f64, 11 => self.gauge as f64, 12 => self.slots as f64, 13 => self.progress as f64,
            14 => self.lap as f64, 15 => self.collisions as f64, 16 => self.section as f64, 17 => self.slide as f64,
            18 => self.instant as f64, 19 => self.exit_win as f64, 20 => self.status as f64, _ => self.illegal as f64,
        }
    }
}

/// JS ToInt32 / ToUint16 / ToUint8: what a typed array stores for a number.
fn to_int(x: f64, bits: u32) -> i64 {
    if !x.is_finite() { return 0; }
    let m = 2f64.powi(bits as i32);
    let r = x.trunc().rem_euclid(m);
    r as i64
}
fn int32(x: f64) -> i32 { to_int(x, 32) as u32 as i32 }
fn uint16(x: f64) -> u16 { to_int(x, 16) as u16 }
fn uint8(x: f64) -> u8 { to_int(x, 8) as u8 }

/// world.js PL: the body basis as a quaternion (RL, then IL).
pub(crate) fn body_quaternion(right: V3, forward: V3, up: V3) -> [f64; 4] {
    let m = [[right.x, fr(-forward.x), up.x], [fr(-right.z), forward.z, fr(-up.z)], [right.y, fr(-forward.y), up.y]];
    let (e, t, i, r, s, o, a, c, l) = (m[0][0], m[0][1], m[0][2], m[1][0], m[1][1], m[1][2], m[2][0], m[2][1], m[2][2]);
    let u = fr(fr(e + s) + l);
    if u > 0.0 {
        let b = fr(fr(u + 1.0).sqrt());
        let a2 = fr(0.5 / b);
        return [fr(b * 0.5), fr(fr(c - o) * a2), fr(fr(i - a) * a2), fr(fr(r - t) * a2)];
    }
    let h = [e, s, l];
    let mut d = 0;
    if h[1] > h[d] { d = 1; }
    if h[2] > h[d] { d = 2; }
    let (f, p) = ((d + 1) % 3, (d + 2) % 3);
    let w = fr(fr(fr(fr(h[d] - h[f]) - h[p]) + 1.0).sqrt());
    let g = fr(0.5 / w);
    let mut y = [0.0; 3];
    y[d] = fr(w * 0.5);
    y[f] = fr(fr(m[f][d] + m[d][f]) * g);
    y[p] = fr(fr(m[p][d] + m[d][p]) * g);
    [fr(fr(m[p][f] - m[f][p]) * g), y[0], y[1], y[2]]
}

/// simulator.mjs recordPose's status word: the camera state code, the drift and instant-acceleration flags.
pub(crate) fn status_word(sim: &Sim) -> u16 {
    let (v, rt) = (&sim.v, &sim.v.runtime.v);
    let code = rt.physics_state;
    let codes = |c: f64| -> u16 { match c as i64 { 1 => 7, 2 => 3, 3 => 1, 4 => 2, 5..=8 => 1, 13 => 5, 14 => 6, 18 => 4, _ => 0 } };
    codes(code) | if v.state.drifting { 128 } else { 0 } | if code == 10.0 { 8192 } else { 0 }
        | if rt.instant_acceleration_active { 32768 } else { 0 }
}

/// race-core.mjs legality(): moved further than the speed allows, crossed a wall, or a non-finite position.
/// A static wall crossed in a frame where a moving obstacle touched the kart is the game's physics (it resolves the wall and then the obstacle's
/// recoil in one substep), not a tunnelling exploit: the frame is counted in `waived` and judged as any other.
pub struct Legality { p: V3, pub waived: u32 }

impl Legality {
    /// A check that starts at position `p` (the kart's position now).
    pub fn new(p: V3) -> Legality { Legality { p, waived: 0 } }

    /// The index into ILLEGAL of what the last frame did (0: legal).
    pub fn check(&mut self, sim: &mut Sim, teleported: bool) -> u8 {
        let p = sim.v.body.position;
        if teleported {
            self.p = p;
            return if [p.x, p.y, p.z].iter().all(|x| x.is_finite()) { 0 } else { 3 };
        }
        let vel = sim.v.body.linear_velocity;
        let step = hypot3(vel.x, vel.y, vel.z) * 0.016;
        let (dx, dy, dz) = (p.x - self.p.x, p.y - self.p.y, p.z - self.p.z);
        let moved = hypot3(dx, dy, dz);
        if moved > step * 1.5 + 0.5 { return 1; }
        if moved > 1e-3 && sim.track.ray(&mut sim.q, V3::new(self.p.x, self.p.y + 0.5, self.p.z), V3::new(dx, dy, dz), true).is_some() {
            if !sim.obstacles.touched { return 2; }
            self.waived += 1;
        }
        self.p = p;
        if ![p.x, p.y, p.z].iter().all(|x| x.is_finite()) { return 3; }
        0
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LastSim { pub from: usize, pub frames: usize, pub ms: f64 }

/// race-core.mjs raceStep's answer: the inputs raced from GO through env.step.
#[derive(Clone, Debug, PartialEq)]
pub struct GoRace { pub finished: bool, pub frames: usize, pub collisions: f64 }

pub struct TasSession<'a> {
    race: Race<'a>,
    kart: &'a VehicleConstants,
    pub inputs: Vec<Frame>,
    pub rows: Vec<Row>,
    snaps: BTreeMap<usize, (Vehicle, RaceState, ObstacleWorld)>,
    pub snap_every: usize,
    /// Rows 0..=simulated are valid telemetry.
    pub simulated: usize,
    pub finish_frame: Option<usize>,
    /// (frame, index into ILLEGAL)
    pub first_illegal: Option<(usize, u8)>,
    pub last_sim: LastSim,
    pub vehicle: u32,
    /// the grid slot offset (m along body.right) the race starts at; 0 is the official start, training starts vary it
    start_offset: f64,
}

impl<'a> TasSession<'a> {
    pub fn new(track: &'a Track, course: &'a Course, kart: &'a VehicleConstants, vehicle: u32, laps: f64, inputs: Vec<Frame>, snap_every: usize) -> TasSession<'a> {
        TasSession::with_offset(track, course, kart, vehicle, laps, inputs, snap_every, 0.0)
    }

    /// `new` for a race that starts `offset` m along body.right (a training episode's start slot).
    #[allow(clippy::too_many_arguments)]
    pub fn with_offset(track: &'a Track, course: &'a Course, kart: &'a VehicleConstants, vehicle: u32, laps: f64, inputs: Vec<Frame>, snap_every: usize, offset: f64) -> TasSession<'a> {
        let sim = Sim::new(Vehicle::new(&kart.tuning, &kart.collision_shape), &kart.tuning, &kart.collision_shape, track);
        let race = Race::start(sim, course, &kart.visual, laps);
        let mut session = TasSession {
            race, kart, inputs: Vec::new(), rows: Vec::new(), snaps: BTreeMap::new(), snap_every, simulated: 0, finish_frame: None,
            first_illegal: None, last_sim: LastSim { from: 0, frames: 0, ms: 0.0 }, vehicle, start_offset: offset,
        };
        session.set_inputs(inputs);
        session
    }

    pub fn laps(&self) -> f64 { self.race.laps }

    pub fn track(&self) -> &'a Track { self.race.sim.track }
    pub fn race(&mut self) -> &mut Race<'a> { &mut self.race }
    pub fn race_ref(&self) -> &Race<'a> { &self.race }

    /// Put the race at the newest snapshot at or before frame `t0` (the snapshots stay); returns its frame.
    pub fn restore(&mut self, t0: usize) -> usize {
        let (&f, (v, s, o)) = self.snaps.range(..=t0).next_back().expect("the session keeps a snapshot of frame 0");
        self.race.sim.v = v.clone();
        self.race.s = s.clone();
        self.race.sim.obstacles = o.clone();
        f
    }

    /// tas-gates.mjs routeNext: each route section's outgoing sections.
    pub fn route_next(&self) -> Vec<Vec<usize>> {
        self.track().route.sections.iter().map(|s| s.outgoing.iter().map(|o| o.section).collect()).collect()
    }

    /// race-core.mjs pastLine: metres the kart is past the start line, along the start frame's forward.
    pub fn past_line(&self) -> f64 {
        let (start, p) = (&self.track().route.start, self.race.sim.v.body.position);
        let (o, d) = (start.position, start.forward);
        (p.x - o.x as f64) * d.x as f64 + (p.y - o.y as f64) * d.y as f64 + (p.z - o.z as f64) * d.z as f64
    }

    /// tas-session.mjs raceFromGo: `inputs` raced from GO in a fresh race through env.step (the path the export uses).
    pub fn race_from_go_inputs(&self, inputs: &[Frame]) -> GoRace {
        match super::export::fresh_race(self.track(), self.race.course, self.kart, self.race.laps, inputs) {
            Ok((r, _)) => GoRace { finished: r.finished, frames: r.frames as usize, collisions: r.collisions as f64 },
            Err(_) => GoRace { finished: false, frames: 0, collisions: 0.0 },
        }
    }
    pub fn race_from_go(&self) -> GoRace { self.race_from_go_inputs(&self.inputs) }

    /// Replace all inputs and re-simulate from the first changed frame. Returns the first changed frame.
    pub fn set_inputs(&mut self, next: Vec<Frame>) -> usize {
        let n = self.inputs.len().min(next.len());
        let from = (0..n).find(|&f| self.inputs[f] != next[f]).unwrap_or(n);
        let unchanged = from == self.inputs.len() && self.inputs.len() == next.len() && self.simulated > 0;
        self.inputs = next;
        if !unchanged { self.resimulate(from, self.inputs.len()); }
        from
    }

    /// Replace frames [from, from + removed) by `frames` (inserting, shortening or extending the race).
    pub fn edit(&mut self, from: usize, frames: &[Frame], removed: usize) -> usize {
        let mut next: Vec<Frame> = self.inputs[..from.min(self.inputs.len())].to_vec();
        next.resize(from, [0; 6]);
        next.extend_from_slice(frames);
        if from + removed < self.inputs.len() { next.extend_from_slice(&self.inputs[from + removed..]); }
        self.set_inputs(next)
    }

    /// Telemetry row from the race as it is now.
    fn record(&mut self, f: usize, illegal: u8) {
        let sim = &self.race.sim;
        let (v, rt) = (&sim.v, &sim.v.runtime.v);
        let p = v.body.position;
        let q = body_quaternion(v.body.right, v.body.forward, v.body.up);
        let code = rt.physics_state;
        let status = status_word(sim);
        let route = &self.race.s.route;
        let row = Row {
            x: p.x as f32, y: p.y as f32, z: p.z as f32,
            qw: q[0] as f32, qx: q[1] as f32, qy: q[2] as f32, qz: q[3] as f32,
            kmh: rt.cached_display_speed_kmh as f32,
            state: uint8(code),
            boost_ms: int32(rt.state_remaining_ms),
            slip: (atan2(rt.local_right_speed.abs(), rt.local_forward_speed.abs()) * 180.0 / std::f64::consts::PI) as f32,
            gauge: (rt.committed_gauge / sim.tuning.drift_max_gauge) as f32,
            slots: uint8(v.runtime.speed_slots.iter().filter(|&&s| s >= 0.0).count() as f64),
            progress: self.race.course_progress() as f32,
            lap: uint8(route.lap),
            collisions: uint16(rt.result_crash_count),
            section: uint16(route.section as f64),
            slide: if rt.one_substep_drift { 1 } else if rt.active_drift { 2 } else { 0 },
            instant: rt.instant_acceleration_active as u8,
            exit_win: (rt.drift_lifecycle_b50 > 0.0) as u8,
            status,
            illegal,
        };
        if self.rows.len() <= f { self.rows.resize(f + 1, Row::default()); }
        self.rows[f] = row;
    }

    /// Rebuild telemetry from frame `from` on: restore the newest snapshot <= from and run to `until` or the finish.
    pub fn resimulate(&mut self, from: usize, until: usize) -> LastSim {
        let clock = Instant::now();
        let start = from.min(self.simulated);
        let snap_frame = match self.snaps.range(..=start).next_back() {
            Some((&f, (v, s, o))) => { self.race.sim.v = v.clone(); self.race.s = s.clone(); self.race.sim.obstacles = o.clone(); f }
            None => { self.race.reset_at(self.start_offset); 0 }
        };
        self.snaps.retain(|&f, _| f <= snap_frame);
        if snap_frame == 0 && !self.snaps.contains_key(&0) { self.snaps.insert(0, (self.race.sim.v.clone(), self.race.s.clone(), self.race.sim.obstacles.clone())); }
        if self.rows.len() < until + 1 { self.rows.resize(until + 1, Row::default()); }
        if self.first_illegal.is_some_and(|(f, _)| f > snap_frame) { self.first_illegal = None; }
        self.finish_frame = None;
        // Only the first illegal frame is marked: the check is stateful, so after it the rows mean nothing.
        let mut check = if self.first_illegal.is_some() { None } else { Some(Legality::new(self.race.sim.v.body.position)) };
        if snap_frame == 0 { self.record(0, 0); }
        let mut f = snap_frame;
        while f < until {
            if f > snap_frame && f % self.snap_every == 0 { self.snaps.insert(f, (self.race.sim.v.clone(), self.race.s.clone(), self.race.sim.obstacles.clone())); }
            self.race.press_keys(&self.inputs[f]);
            self.race.frame();
            let reason = match (&mut check, self.first_illegal) { (Some(c), None) => c.check(&mut self.race.sim, self.race.s.warp.teleported), _ => 0 };
            if reason != 0 { self.first_illegal = Some((f + 1, reason)); }
            self.record(f + 1, reason);
            if self.race.s.done { self.finish_frame = Some(f + 1); f += 1; break; }
            f += 1;
        }
        self.simulated = f;
        self.last_sim = LastSim { from: snap_frame, frames: f - snap_frame, ms: clock.elapsed().as_secs_f64() * 1000.0 };
        self.last_sim
    }

    pub fn seconds(&self) -> Option<f64> { self.finish_frame.map(|f| f as f64 * 0.016) }

    /// tas-session.mjs telemetry(from, to): columns for rows [from, to] inclusive, floats rounded to 1e-4 for the wire.
    pub fn telemetry(&self, from: usize, to: usize) -> Value {
        let to = to.min(self.simulated);
        let mut out = Map::new();
        out.insert("from".into(), json!(from));
        out.insert("to".into(), json!(to));
        let rows = if from <= to { &self.rows[from..=to] } else { &self.rows[0..0] };
        for (i, (name, float)) in COLUMNS.iter().enumerate() {
            let values: Vec<Value> = rows.iter().map(|r| {
                let v = r.column(i);
                if *float { json!(round(v * 1e4) / 1e4 + 0.0) } else { json!(v as i64) }
            }).collect();
            out.insert((*name).into(), Value::Array(values));
        }
        Value::Object(out)
    }

    pub fn summary(&self, track: &str) -> Value {
        json!({
            "track": track, "vehicle": self.vehicle, "laps": self.race.laps, "frames": self.inputs.len(), "simulated": self.simulated,
            "finishFrame": self.finish_frame, "finishSeconds": self.seconds(), "snapEvery": self.snap_every, "snapshots": self.snaps.len(),
            "illegal": self.first_illegal.map(|(frame, i)| json!({ "frame": frame, "reason": ILLEGAL[i as usize] })),
            "lastSim": { "from": self.last_sim.from, "frames": self.last_sim.frames, "ms": self.last_sim.ms },
            "collisions": if self.simulated > 0 { self.rows[self.simulated].collisions } else { 0 },
        })
    }
}

/// tas-session.mjs validateInputs: a JSON Frame[] from a request; a 5-value frame (files from before the down key) gets down = 0.
pub fn parse_frames(value: &Value) -> Result<Vec<Frame>, String> {
    let frames = value.as_array().ok_or("inputs must be an array")?;
    const MAX: [u64; 6] = [3, 2, 2, 2, 2, 2];
    frames.iter().enumerate().map(|(i, f)| {
        let bad = || format!("frame {i} is not [steer 0-3, up, shift, ctrl, charger, down 0-2]: {f}");
        let values = f.as_array().filter(|a| a.len() == 5 || a.len() == 6).ok_or_else(bad)?;
        let mut frame = [0u8; 6];
        for (j, v) in values.iter().enumerate() {
            let n = v.as_u64().filter(|&n| n <= MAX[j]).ok_or_else(bad)?;
            frame[j] = n as u8;
        }
        Ok(frame)
    }).collect()
}
