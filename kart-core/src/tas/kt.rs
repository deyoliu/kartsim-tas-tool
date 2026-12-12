//! tools/tas-kt-driver.mjs on the Rust core: the official trainer's (KartSim kart-train) policy, exported by
//! training/tools/kt-export-policy.py ("format": "kart-train-v1"), drives a race on from its current state.
//! It reproduces what tools/kt-export-keys.py --tas-exact exports: kartrl.ts's 82-value observation (84 with the two
//! drift-exit timers of the kt-link models) every `repeat` (2, or 1) ticks, live/live-policy.ts's arithmetic (obs normalised in 32 bits, double accumulation over 32-bit weights, every
//! layer rounded to 32 bits, the argmax of each head), the keys of a tick applied as keyboard-env pressKeys does, and the
//! dual-booster taps of the export's "assist" rule written as TAS frames the way tools/kt-keys-to-frames.mjs converts them.
//! Every value is computed as the JS computes it, so the same policy drives the same keys.
use super::ai::{check_end, Drive, Mulberry32};
use super::session::Frame;
use crate::math::{cos, exp, fround, hypot2, hypot3, max, min, sin, tanh, to_uint32};
use crate::physics::race::Race;
use crate::physics::state::V3;
use crate::physics::track::{QueryScratch, Track};
use serde::Deserialize;
use std::f64::consts::PI;

pub const FORMAT: &str = "kart-train-v1";
const OBS_SIZE: usize = 82; // the official trainer's
const LINK_OBS_SIZE: usize = 84; // plus the drift-exit window and the running mini-boost timers
const MAX_OBS: usize = LINK_OBS_SIZE;
const N_GATES: usize = 5;
const RAY_DEG: [f64; 11] = [-90.0, -60.0, -40.0, -25.0, -12.0, 0.0, 12.0, 25.0, 40.0, 60.0, 90.0];
const RAY_STEPS: [f64; 15] = [2.0, 2.0, 3.0, 3.0, 4.0, 4.0, 5.0, 5.0, 6.0, 6.0, 8.0, 8.0, 8.0, 8.0, 8.0];
const FALL_PROBE_M: f64 = 30.0;
const START_WINDOW_MS: f64 = 100.0;

#[derive(Deserialize)]
struct FileLayer { w: Vec<Vec<f64>>, b: Vec<f64> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct File { repeat: usize, obs_size: usize, heads: Vec<usize>, mean: Vec<f64>, scale: Vec<f64>, layers: Vec<FileLayer> }

struct Layer { rows: usize, cols: usize, w: Vec<f32>, b: Vec<f32> }

/// The head sizes a file may have, per head [steer, accel, drift, booster, exceed]: accel 3 = none, up, down, 4 adds
/// re-press up (tools/tas-kt-driver.mjs has the same list).
const HEAD_SIZES: [&[usize]; 5] = [&[4], &[3, 4], &[2], &[2], &[2]];

/// The policy: 32-bit weights, as the JS reads them into Float32Arrays.
pub struct KtPolicy { repeat: usize, obs_size: usize, heads: Vec<usize>, mean: Vec<f32>, scale: Vec<f32>, layers: Vec<Layer> }

impl KtPolicy {
    pub fn from_file(f: File) -> Result<KtPolicy, String> {
        let layers: Vec<Layer> = f.layers.iter().map(|l| Layer { rows: l.b.len(), cols: l.w[0].len(), w: l.w.iter().flatten().map(|&x| x as f32).collect(), b: l.b.iter().map(|&x| x as f32).collect() }).collect();
        let heads_ok = f.heads.len() == 5 && f.heads.iter().zip(HEAD_SIZES).all(|(n, ok)| ok.contains(n));
        let n = f.obs_size;
        if !(n == OBS_SIZE || n == LINK_OBS_SIZE) || !heads_ok || f.repeat == 0 || f.mean.len() != n || f.scale.len() != n
            || layers.is_empty() || layers[0].cols != n || layers.last().map_or(0, |l| l.rows) != f.heads.iter().sum::<usize>() || layers.iter().any(|l| l.w.len() != l.rows * l.cols) {
            return Err("不是 82 或 84 個觀測值的 kart-train 策略".into());
        }
        Ok(KtPolicy { repeat: f.repeat, obs_size: n, heads: f.heads, mean: f.mean.iter().map(|&x| x as f32).collect(), scale: f.scale.iter().map(|&x| x as f32).collect(), layers })
    }

    /// live-policy.ts act: [steer, accel, drift, booster, exceed], the argmax of each head, or with `rand` a draw from each head's softmax.
    pub fn act(&self, obs: &[f32; MAX_OBS], mut rand: Option<&mut Mulberry32>) -> [u8; 5] {
        let mut x: Vec<f32> = (0..self.obs_size).map(|i| max(-8.0, min(8.0, fround(fround(obs[i] as f64 - self.mean[i] as f64) / self.scale[i] as f64))) as f32).collect();
        for (index, l) in self.layers.iter().enumerate() {
            let last = index == self.layers.len() - 1;
            let mut out = vec![0f32; l.rows];
            let mut k = 0;
            for r in 0..l.rows {
                let mut sum = l.b[r] as f64;
                for c in 0..l.cols { sum += l.w[k] as f64 * x[c] as f64; k += 1; }
                out[r] = (if last { sum } else { tanh(sum) }) as f32;
            }
            x = out;
        }
        let mut action = [0u8; 5];
        let mut at = 0;
        for (h, &n) in self.heads.iter().enumerate() {
            let mut best = 0;
            for k in 1..n { if x[at + k] > x[at + best] { best = k; } }
            if let Some(r) = rand.as_deref_mut() {
                let p: Vec<f64> = (0..n).map(|k| exp(x[at + k] as f64 - x[at + best] as f64)).collect();
                let mut left = r.next() * p.iter().fold(0.0, |s, v| s + v);
                best = n - 1;
                for (k, v) in p.iter().enumerate() { left -= v; if left < 0.0 { best = k; break; } }
            }
            action[h] = best as u8;
            at += n;
        }
        action
    }
}

/// kartrl.ts buildTrackInfo's gate part and finish-context.ts buildFinishContext.
struct Info { gate_out: Vec<([f64; 3], [f64; 3])>, next: Vec<usize>, regular: Vec<f64>, last_lap: Vec<f64>, first: usize }

fn floor_y(track: &Track, q: &mut QueryScratch, x: f64, y_top: f64, z: f64, depth: f64) -> f64 {
    let f = track.fraction(q, V3::new(x, y_top, z), V3::new(0.0, -depth, 0.0), false);
    if f <= 1.0 { y_top - depth * f } else { f64::NAN }
}

impl Info {
    fn build(track: &Track, q: &mut QueryScratch) -> Info {
        let route = &track.route;
        let sections = &route.sections;
        let gate_out = sections.iter().map(|s| {
            let g = &(s.outgoing.first().or(s.incoming.first()).expect("a section has a gate")).gate;
            let pts: Vec<[f64; 3]> = g.triangles.iter().flatten().map(|p| [p.x as f64, p.y as f64, p.z as f64]).collect();
            let fold = |k: usize, f: fn(f64, f64) -> f64, init: f64| pts.iter().fold(init, |a, p| f(a, p[k]));
            let x = (fold(0, min, f64::INFINITY) + fold(0, max, f64::NEG_INFINITY)) / 2.0;
            let z = (fold(2, min, f64::INFINITY) + fold(2, max, f64::NEG_INFINITY)) / 2.0;
            let low = fold(1, min, f64::INFINITY);
            let road = floor_y(track, q, x, low + 12.0, z, 30.0);
            let (nx, ny, nz) = (g.normal.x as f64, g.normal.y as f64, g.normal.z as f64);
            let len = hypot3(nx, ny, nz);
            let len = if len == 0.0 || len.is_nan() { 1.0 } else { len };
            ([x, if road.is_nan() { low } else { road }, z], [nx / len, ny / len, nz / len])
        }).collect();
        let next = sections.iter().enumerate().map(|(i, s)| s.outgoing.first().map_or(i, |e| e.section)).collect();
        let first = route.first_section;
        let distances = |final_lap: bool| {
            let mut d = vec![f64::INFINITY; sections.len()];
            for _ in 0..sections.len() {
                let mut changed = false;
                for (i, s) in sections.iter().enumerate() {
                    for edge in &s.outgoing {
                        let boundary = edge.section == first || (final_lap && edge.gate.final_gate);
                        let candidate = s.length as f64 + if boundary { 0.0 } else { d[edge.section] };
                        if candidate < d[i] { d[i] = candidate; changed = true; }
                    }
                }
                if !changed { break; }
            }
            d
        };
        Info { gate_out, next, regular: distances(false), last_lap: distances(true), first }
    }

    /// finish-context.ts finishContext: [on the last lap, metres to the finish].
    fn finish(&self, section: usize, lap: f64, local_distance: f64, laps: f64) -> [f64; 2] {
        if lap > laps { return [0.0, 0.0]; }
        let last = lap == laps;
        let current = (if last { &self.last_lap } else { &self.regular })[section] - local_distance;
        let remaining = if last { current } else { current + max(0.0, laps - lap - 1.0) * self.regular[self.first] + self.last_lap[self.first] };
        let fallback = || { let r = self.regular[self.first]; max(0.0, if r == 0.0 || r.is_nan() { 0.0 } else { r }) * max(1.0, laps - lap + 1.0) };
        [if last { 1.0 } else { 0.0 }, if remaining.is_finite() { max(0.0, remaining) } else { fallback() }]
    }
}

/// kartrl.ts steerObservation: -1 left, +1 right, +-2 both held with that side pressed last.
fn steer_observation(steer: u8, previous: f64) -> f64 {
    if steer != 3 { return match steer { 1 => -1.0, 2 => 1.0, _ => 0.0 }; }
    if previous == 1.0 { -2.0 } else if previous.abs() == 2.0 { previous } else { 2.0 }
}

/// kartrl.ts RlEnv.observe(): `wall` = the kart touched a wall during the last decision's ticks, `prev` = the last
/// decision's [steer observation, accel, drift, booster, exceed], `official` = less than 100 ms of race.
fn observe(race: &mut Race, info: &Info, wall: bool, prev: [f64; 5], official: bool, size: usize) -> [f32; MAX_OBS] {
    let laps = race.laps;
    let route = race.s.route.clone();
    let sim = &mut race.sim;
    let track = sim.track;
    let (v, t) = (&sim.v, sim.tuning);
    let (st, rt, b) = (&v.state, &v.runtime.v, &v.body);
    let p = b.position;
    let q = &mut sim.q;
    let mut o = [0f32; MAX_OBS];
    let mut i = 0;
    macro_rules! put { ($e:expr) => {{ o[i] = ($e) as f32; i += 1; }}; }
    let flag = |on: bool| if on { 1.0 } else { 0.0 };
    let (mut fx, mut fz) = (b.forward.x, b.forward.z);
    let mut h = hypot2(fx, fz);
    if h == 0.0 || h.is_nan() { h = 1.0; }
    fx /= h; fz /= h;
    let (mut rx, mut rz) = (b.right.x, b.right.z);
    h = hypot2(rx, rz);
    if h == 0.0 || h.is_nan() { h = 1.0; }
    rx /= h; rz /= h;
    let below = track.fraction(q, V3::new(p.x, p.y + 1.0, p.z), V3::new(0.0, -FALL_PROBE_M, 0.0), false);
    let ground = if below <= 1.0 { p.y + 1.0 - FALL_PROBE_M * below } else { p.y };
    put!(st.forward_speed / 60.0); put!(st.lateral_speed / 20.0); put!(b.linear_velocity.y / 20.0);
    put!(max(-2.0, min(2.0, st.yaw_rate / 3.0))); put!(b.forward.y * 2.0); put!(b.right.y * 2.0);
    put!(st.steering * 5.0); put!(flag(st.drifting)); put!(st.drift_direction);
    put!(min(st.drift_time, 2.0) / 2.0); put!(max(-1.5, min(1.5, st.slip_angle)));
    put!(min(st.boost_gauge, 1.5)); put!(st.nitro / 2.0); put!(min(st.boost_time, 3.0) / 3.0);
    let phase = rt.physics_state;
    let exceed_capacity = t.inst_accel_gauge_length;
    put!(flag(phase == 1.0)); put!(flag(wall));
    put!(flag(phase == 2.0)); put!(flag(phase == 3.0 || phase == 4.0)); put!(flag(phase == 10.0));
    put!(flag(matches!(rt.animation_slot as i64, 2 | 4 | 5 | 6)));
    put!(if exceed_capacity > 0.0 { rt.instant_gauge / exceed_capacity } else { 0.0 });
    put!(flag(rt.instant_acceleration_active));
    let charger_capacity = to_uint32(t.charger_system_booster_use_count) as f64;
    let charger_enabled = rt.charger_enabled && charger_capacity > 0.0;
    put!(flag(charger_enabled));
    put!(if charger_enabled { min(1.0, to_uint32(rt.charger_pending_uses) as f64 / charger_capacity) } else { 0.0 });
    put!(flag(charger_enabled && rt.charger_active));
    let use_time = t.charger_system_use_time;
    let charger_duration = max(1.0, if use_time == 0.0 || use_time.is_nan() { 0.0 } else { use_time });
    put!(if charger_enabled && rt.charger_active { max(0.0, min(1.0, (rt.charger_expiry_ms - rt.current_update_ms) / charger_duration)) } else { 0.0 });
    put!(flag(official));
    for x in prev { put!(x); }
    put!(min(1.0, max(0.0, (p.y - ground) / 5.0))); // airborne (the jump hint is northeu_r02's only)
    let mut s = route.section;
    for _ in 0..N_GATES {
        let (c, n) = &info.gate_out[s];
        let (dx, dz) = (c[0] - p.x, c[2] - p.z);
        put!(max(-4.0, min(4.0, (dx * fx + dz * fz) / 100.0)));
        put!(max(-4.0, min(4.0, (dx * rx + dz * rz) / 100.0)));
        put!(max(-2.0, min(2.0, (c[1] - p.y) / 30.0)));
        put!(n[0] * fx + n[2] * fz); put!(n[0] * rx + n[2] * rz);
        s = info.next[s];
    }
    let rays = RAY_DEG.len();
    for k in 0..rays {
        let (ray_cos, ray_sin) = (cos(RAY_DEG[k] * PI / 180.0), sin(RAY_DEG[k] * PI / 180.0));
        let range = if RAY_DEG[k].abs() >= 60.0 { 30.0 } else { 80.0 };
        let (dx, dz) = (fx * ray_cos + rx * ray_sin, fz * ray_cos + rz * ray_sin);
        let (mut x, mut z, mut y, mut dist, mut hit, mut drop) = (p.x, p.z, ground, 0.0, range, 0.0);
        for step in RAY_STEPS {
            if dist >= range { break; }
            let (nx, nz) = (x + dx * step, z + dz * step);
            let f = track.fraction(q, V3::new(nx, y + 3.0, nz), V3::new(0.0, -7.0, 0.0), false);
            if !(f <= 1.0) {
                // Road ends inside this step: a wall in between counts as a wall, otherwise locate the edge.
                let w = track.fraction(q, V3::new(x, y + 0.6, z), V3::new(nx - x, 0.0, nz - z), true);
                if w <= 1.0 { hit = dist + step * w; break; }
                let (mut lo, mut hi_edge) = (0.0, 1.0);
                for _ in 0..3 {
                    let mid = (lo + hi_edge) / 2.0;
                    if track.fraction(q, V3::new(x + dx * step * mid, y + 3.0, z + dz * step * mid), V3::new(0.0, -7.0, 0.0), false) <= 1.0 { lo = mid; } else { hi_edge = mid; }
                }
                hit = dist + step * lo; drop = 1.0; break;
            }
            let ny = y + 3.0 - 7.0 * f;
            let w = track.fraction(q, V3::new(x, y + 0.6, z), V3::new(nx - x, ny - y, nz - z), true);
            if w <= 1.0 { hit = dist + step * w; break; }
            x = nx; z = nz; y = ny; dist += step;
        }
        o[i + k] = (min(hit, range) / 80.0) as f32;
        o[i + rays + k] = drop as f32;
    }
    let [last, metres] = info.finish(route.section, route.lap, route.local_distance, laps);
    o[80] = last as f32; o[81] = (metres / 1000.0) as f32;
    if size == LINK_OBS_SIZE {
        let (window, boosting) = (rt.drift_lifecycle_b50, rt.drift_lifecycle_b44);
        o[82] = (if window > 0.0 { min(1.0, window / 0.5) } else { 0.0 }) as f32;
        o[83] = (if boosting > 0.0 { min(1.0, boosting / 0.5) } else { 0.0 }) as f32;
    }
    o
}

/// A decision's head values as the keys held (slot order left, right, up, drift, booster, exceed, down); accel 3, re-press
/// up, holds the throttle (tools/tas-kt-driver.mjs decisionKeys).
fn decision_keys([steer, accel, drift, boost, exceed]: [u8; 5]) -> [bool; 7] {
    [steer == 1 || steer == 3, steer == 2 || steer == 3, accel == 1 || accel == 3, drift == 1, boost == 1, exceed == 1, accel == 2]
}

/// One tick's TAS frame (tools/tas-kt-driver.mjs tickFrame): keys in slot order left, right, up, drift, booster, exceed,
/// down; `repress` the keys the decision presses again (its first tick only), `up` the keys the export's kart held after
/// the previous tick, `ours` the keys the TAS frames held (updated).
fn tick_frame(keys: &[bool; 7], repress: &[bool; 7], up: &[bool; 7], ours: &mut [bool; 7], tap: bool) -> Frame {
    let mut frame: Frame = [keys[0] as u8 | (keys[1] as u8) << 1, 0, 0, 0, 0, 0];
    for slot in 1..=5 {
        let k = slot + 1;
        let pressed = (keys[k] && !up[k]) || (tap && k == 4);
        let tap_only = pressed && !keys[k];
        let value = if keys[k] || tap_only { if repress[k] || pressed && ours[k] { 2 } else { 1 } } else { 0 };
        frame[slot] = value;
        ours[k] = value >= 1;
    }
    frame
}

/// drive: `race` (at the state to drive from) driven by the policy until the race ends or `max_frames` frames; with
/// `sample` (a seed) the actions are drawn from the policy's softmax.
pub fn drive(race: &mut Race, policy: &KtPolicy, max_frames: usize, sample: Option<u32>) -> Drive {
    let mut rand = sample.map(Mulberry32::new);
    let info = Info::build(race.sim.track, &mut race.sim.q);
    // what a practice run starting here would have (keyboard-env followDemo)
    let mut farthest = race.course_progress();
    let mut last_progress_at = race.s.elapsed;
    let mut up = race.s.held;
    let mut ours = up;
    let (mut prev, mut wall) = ([0.0; 5], false);
    let mut keys = [false; 7];
    let mut repress;
    let mut dual_start: Option<f64> = None;
    let mut out = Vec::new();
    let mut reason = "frames";
    for t in 0..max_frames {
        if race.s.done { break; }
        if t % policy.repeat == 0 {
            let official = race.s.now - race.s.start_now < START_WINDOW_MS;
            let obs = observe(race, &info, wall, prev, official, policy.obs_size);
            let action = policy.act(&obs, rand.as_mut());
            keys = decision_keys(action);
            let [steer, accel, drift, boost, exceed] = action;
            // kartrl.ts step: a re-press acts only in an open drift-exit window and on a throttle that was held (kartenv.ts
            // applyKeys); its first tick is the TAS value 2. The last action goes into the next observation as held.
            repress = [false; 7];
            repress[2] = accel == 3 && race.sim.v.runtime.v.drift_lifecycle_b50 > 0.0 && up[2];
            prev = [steer_observation(steer, prev[0]), match accel { 1 | 3 => 1.0, 2 => -1.0, _ => 0.0 }, drift as f64, boost as f64, exceed as f64];
            wall = false;
        } else {
            repress = [false; 7];
        }
        // the booster key the environment taps: the dual-booster state turned 6 in the last tick (kartenv.ts tapDualBooster, state 8)
        let rt = &race.sim.v.runtime.v;
        let burning = rt.physics_state == 3.0 || rt.physics_state == 4.0;
        let state = rt.dual_booster_state;
        let tap = dual_start.is_some_and(|before| burning && state == 6.0 && before != 6.0) && !(keys[4] && !up[4]);
        dual_start = Some(state);
        let frame = tick_frame(&keys, &repress, &up, &mut ours, tap);
        out.push(frame);
        race.press_keys(&frame);
        race.frame();
        up = keys;
        wall |= race.sim.v.runtime.v.collision_motion_hit;
        if race.s.done { reason = "finished"; break; }
        if (t + 1) % policy.repeat == 0 {
            reason = check_end(race, &mut farthest, &mut last_progress_at);
            if reason != "frames" { break; }
        }
    }
    Drive { keys: out, reason }
}
