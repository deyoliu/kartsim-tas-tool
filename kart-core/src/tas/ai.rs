//! tools/tas-ai-driver.mjs on the Rust core: a policy network exported by training/tools/export_policy.py
//! drives a race on from its current state, through keyboard-env's step (the trained run's frames per decision,
//! holdThrottle, guardRepress) and its observation (keyboard-v10, 96 values: kart-ai-lab's 28 and keyboard-env's
//! additions). The overnight optimizer's checkpoint plan lets it drive on after each kept segment (advance.rs).
//! Every value is computed as the JS computes it, so the same policy drives the same keys.
//! A policy file with "format": "kart-train-v1" is the official trainer's (kt.rs); the file's format picks the driver.
use super::export::corridor;
use super::kt::{self, KtPolicy};
use super::session::Frame;
use crate::math::{atan2, cos, hypot2, max, min, sin, tanh};
use crate::physics::race::Race;
use crate::physics::route_state::sample_route;
use crate::physics::state::V3;
use serde::Deserialize;
use std::f64::consts::PI;

#[derive(Deserialize)]
struct Layer { w: Vec<Vec<f64>>, b: Vec<f64> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct V10Policy { obs_size: usize, heads: Vec<usize>, layers: Vec<Layer>, frames: usize, hold_throttle: bool, guard_repress: bool }

/// The AI that drives on: our keyboard-v10 policy (training/tools/export_policy.py) or the official trainer's.
pub enum Policy { V10(V10Policy), Kt(KtPolicy) }

impl Policy {
    /// The file's "format" picks the driver: "kart-train-v1" is the official trainer's, anything else keyboard-v10.
    pub fn load(path: &std::path::Path) -> Result<Policy, String> {
        #[derive(Deserialize)]
        struct Probe { format: Option<String> }
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let at = |e: serde_json::Error| format!("{}: {e}", path.display());
        if serde_json::from_str::<Probe>(&text).map_err(at)?.format.as_deref() == Some(kt::FORMAT) {
            return KtPolicy::from_file(serde_json::from_str(&text).map_err(at)?).map(Policy::Kt).map_err(|e| format!("{}: {e}", path.display()));
        }
        let p: V10Policy = serde_json::from_str(&text).map_err(at)?;
        if p.obs_size != OBS_SIZE || p.heads != [4, 3, 3, 3, 3] || p.frames == 0 { return Err(format!("{}: 不是 keyboard-v10 的策略", path.display())); }
        Ok(Policy::V10(p))
    }
}

impl V10Policy {

    /// act: the argmax of each head (MLP, tanh between layers), or with `rand` a draw from each head's softmax.
    pub fn act(&self, obs: &[f64], mut rand: Option<&mut Mulberry32>) -> [u8; 5] {
        let mut x = obs[..self.obs_size].to_vec();
        for (i, l) in self.layers.iter().enumerate() {
            let last = i == self.layers.len() - 1;
            x = l.w.iter().zip(&l.b).map(|(w, &b)| {
                let mut s = b;
                for (wj, xj) in w.iter().zip(&x) { s += wj * xj; }
                if last { s } else { tanh(s) }
            }).collect();
        }
        let mut action = [0u8; 5];
        let mut at = 0;
        for (h, &n) in self.heads.iter().enumerate() {
            let mut best = 0;
            for k in 1..n { if x[at + k] > x[at + best] { best = k; } }
            if let Some(r) = rand.as_deref_mut() {
                let p: Vec<f64> = (0..n).map(|k| crate::math::exp(x[at + k] - x[at + best])).collect();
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

/// mulberry32, as tas-ai-driver.mjs: the seeded draws of a sampled drive.
pub struct Mulberry32(u32);
impl Mulberry32 {
    pub fn new(seed: u32) -> Self { Mulberry32(seed) }
    pub fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b79f5);
        let a = self.0;
        let mut t = (a ^ (a >> 15)).wrapping_mul(1 | a);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        (t ^ (t >> 14)) as f64 / 4294967296.0
    }
}

const OBS_SIZE: usize = 96;
pub(super) const MAX_EPISODE_MS: f64 = 240_000.0; // kart-ai-lab config maxEpisodeSeconds

fn clamp(v: f64, lo: f64, hi: f64) -> f64 { max(lo, min(hi, v)) }
fn c1(v: f64) -> f64 { clamp(v, -1.0, 1.0) }

/// keyboard-env observe (with kart-ai-lab's observe and farView inside).
pub fn observe(race: &mut Race) -> Vec<f64> {
    let laps = race.laps;
    let route = race.s.route.clone();
    let progress = race.course_progress();
    let sim = &mut race.sim;
    let (gauge_ratio, charger_ms) = (sim.main_vehicle_gauge_ratio(), sim.vehicle_charger_duration_ms());
    let track = sim.track;
    let sections = &track.route.sections;
    let (v, t) = (&sim.v, sim.tuning);
    let rt = &v.runtime.v;
    let b = &v.body;
    let (f, r, p, vel) = (b.forward, b.right, b.position, b.linear_velocity);
    let mut obs = Vec::with_capacity(OBS_SIZE);
    // kart-ai-lab observe (its speed overwritten: kart-ai-lab caps at 100 m/s)
    let speed = hypot2(vel.x, vel.z);
    obs.extend([c1(speed / 150.0), c1((vel.x * r.x + vel.z * r.z) / 30.0), c1(b.angular_velocity.y / 3.0),
        clamp(gauge_ratio, 0.0, 1.0),
        clamp(v.runtime.speed_slots.iter().filter(|&&s| s >= 0.0).count() as f64 / 3.0, 0.0, 1.0), if rt.active_drift { 1.0 } else { 0.0 },
        clamp(route.local_distance / max(sections[route.section].length as f64, 1.0), 0.0, 1.0), clamp(route.lap / laps, 0.0, 1.0)]);
    for ahead in [8.0, 20.0, 40.0, 75.0, 120.0] {
        match sample_route(sections, route.section, route.local_distance, ahead) {
            None => obs.extend([0.0, 0.0]),
            Some(q) => { let (dx, dz) = (q.x - p.x, q.z - p.z); obs.extend([c1((dx * r.x + dz * r.z) / ahead), c1((dx * f.x + dz * f.z) / ahead)]); }
        }
    }
    let q = &mut sim.q;
    for angle in [-1.3, -0.8, -0.4, 0.0, 0.4, 0.8, 1.3] {
        let dx = (f.x * cos(angle) + r.x * sin(angle)) * 45.0;
        let dz = (f.z * cos(angle) + r.z * sin(angle)) * 45.0;
        let hit = track.ray(q, V3::new(p.x, p.y + 0.5, p.z), V3::new(dx, 0.0, dz), true);
        obs.push(hit.map_or(1.0, |h| clamp(hypot2(h.point.x - p.x, h.point.z - p.z) / 45.0, 0.0, 1.0)));
    }
    for side in [-4.0, 0.0, 4.0] {
        let origin = V3::new(p.x + r.x * side + f.x * 8.0, p.y + 4.0, p.z + r.z * side + f.z * 8.0);
        obs.push(if track.ray(q, origin, V3::new(0.0, -12.0, 0.0), false).is_some() { 1.0 } else { 0.0 });
    }
    // keyboard-env's additions
    let held = race.s.held;
    let flag = |on: bool| if on { 1.0 } else { 0.0 };
    let slip = atan2(rt.local_right_speed, max(0.1, rt.local_forward_speed.abs()));
    obs.extend([
        if t.inst_accel_gauge_length > 0.0 { clamp(rt.instant_gauge / t.inst_accel_gauge_length, 0.0, 1.0) } else { 0.0 },
        flag(rt.instant_acceleration_active),
        clamp(v.state.boost_time / 3.0, 0.0, 1.0),
        clamp(rt.drift_lifecycle_b50 / 0.5, 0.0, 1.0),
        race.s.input.raw_steer, flag(held[2]), flag(held[3]), flag(held[4]), flag(held[5]),
        flag(rt.charger_active),
        if t.charger_system_booster_use_count > 0.0 { clamp(rt.charger_pending_uses / t.charger_system_booster_use_count, 0.0, 1.0) } else { 0.0 },
        if rt.charger_active { clamp((rt.charger_expiry_ms - rt.current_update_ms) / max(1.0, charger_ms), 0.0, 1.0) } else { 0.0 },
        clamp(rt.committed_gauge / t.drift_max_gauge, 0.0, 2.0), clamp(rt.pending_gauge / t.drift_max_gauge, 0.0, 2.0),
        clamp(rt.drift_gauge_elapsed / 1.5, 0.0, 1.0),
        c1(slip / (PI / 2.0)),
        flag(rt.one_substep_drift), c1(rt.local_forward_speed / 100.0),
        flag(matches!(race.s.animation.state as i64, 2 | 4 | 5 | 6)),
        flag(held[0] && held[1]),
        clamp(rt.drift_decay / 0.4, 0.0, 1.0),
    ]);
    // farView: the next 5 gates, 11 wall probes, the finish
    let mut k = route.section;
    for _ in 0..5 {
        k = sections[k].outgoing[0].section;
        let frame = &sections[k].frames[0];
        let (gp, gf) = (frame.position, frame.forward);
        let (dx, dz) = (gp.x as f64 - p.x, gp.z as f64 - p.z);
        obs.extend([c1((dx * r.x + dz * r.z) / 200.0), c1((dx * f.x + dz * f.z) / 200.0),
            c1(gf.x as f64 * r.x + gf.z as f64 * r.z), c1(gf.x as f64 * f.x + gf.z as f64 * f.z)]);
    }
    for i in 0..11 {
        let angle = (i as f64 / 10.0 - 0.5) * PI;
        let dx = (f.x * cos(angle) + r.x * sin(angle)) * 120.0;
        let dz = (f.z * cos(angle) + r.z * sin(angle)) * 120.0;
        let hit = track.ray(q, V3::new(p.x, p.y + 0.5, p.z), V3::new(dx, 0.0, dz), true);
        obs.push(hit.map_or(1.0, |h| clamp(hypot2(h.point.x - p.x, h.point.z - p.z) / 120.0, 0.0, 1.0)));
    }
    let total = race.course.length * laps;
    obs.extend([clamp((total - progress) / total, 0.0, 1.0), flag(route.lap >= laps)]);
    for ahead in [20.0, 40.0, 80.0, 120.0, 180.0] {
        obs.push(sample_route(sections, route.section, route.local_distance, ahead).map_or(0.0, |q| c1((q.y - p.y) / 30.0)));
    }
    for ahead in [20.0, 40.0] {
        for side in [-4.0, 0.0, 4.0] {
            let from = V3::new(p.x + f.x * ahead + r.x * side, p.y + 6.0, p.z + f.z * ahead + r.z * side);
            let hit = track.ray(q, from, V3::new(0.0, -36.0, 0.0), false);
            obs.push(hit.map_or(1.0, |h| clamp((from.y - 6.0 - h.point.y) / 30.0, -1.0, 1.0)));
        }
    }
    let ps = rt.physics_state;
    obs.extend([
        c1((slip.abs() * 180.0 / PI - 50.2) / 8.0),
        if ps == 10.0 { 1.0 } else if ps == 3.0 || ps == 4.0 { 0.5 } else { 0.0 },
        if ps == 2.0 { clamp(rt.drift_lifecycle_b44 / 0.5, 0.0, 1.0) } else { 0.0 },
    ]);
    obs
}

/// The keys the policy pressed (6 values per 16 ms frame) and why the drive ended: finished, off-track, stuck,
/// timeout, invalid-state or frames.
pub struct Drive { pub keys: Vec<Frame>, pub reason: &'static str }

/// drive: `race` (at the state to drive from) driven by the policy until the race ends or `max_frames` frames; with
/// `sample` (a seed) the actions are drawn from the policy's softmax.
pub fn drive(race: &mut Race, policy: &Policy, max_frames: usize, sample: Option<u32>) -> Drive {
    match policy {
        Policy::V10(p) => drive_v10(race, p, max_frames, sample),
        Policy::Kt(p) => kt::drive(race, p, max_frames, sample),
    }
}

/// keyboard-env step's end rules after a decision: progress (`farthest`, `last_progress_at` are the caller's running
/// values), then invalid-state, off-track, stuck, timeout, or "frames" when the race goes on.
pub(super) fn check_end(race: &Race, farthest: &mut f64, last_progress_at: &mut f64) -> &'static str {
    let p = race.sim.v.body.position;
    let distance = race.course_progress();
    if distance > *farthest + 1.0 { *farthest = distance; *last_progress_at = race.s.elapsed; }
    let (_, off) = corridor(&race.sim.track.route, race.s.route.section, p);
    let kmh = race.sim.v.runtime.v.cached_display_speed_kmh;
    if ![p.x, p.y, p.z, kmh].iter().all(|x| x.is_finite()) { "invalid-state" }
    else if off { "off-track" }
    else if race.s.elapsed - *last_progress_at > 8000.0 { "stuck" }
    else if race.s.elapsed >= MAX_EPISODE_MS { "timeout" }
    else { "frames" }
}

fn drive_v10(race: &mut Race, policy: &V10Policy, max_frames: usize, sample: Option<u32>) -> Drive {
    let mut rand = sample.map(Mulberry32::new);
    // what a practice run starting here would have (keyboard-env followDemo)
    let mut farthest = race.course_progress();
    let mut last_progress_at = race.s.elapsed;
    let mut keys = Vec::new();
    let mut reason = "frames";
    let mut f = 0;
    while f < max_frames && !race.s.done {
        let mut a = policy.act(&observe(race), rand.as_mut());
        let rt = &race.sim.v.runtime.v;
        let ps = rt.physics_state;
        let nitro = ps == 3.0 || ps == 4.0 || ps == 10.0;
        let wasted = a[1] == 2 && rt.drift_lifecycle_b50 <= 0.0;
        if policy.hold_throttle && nitro && (a[1] == 0 || a[1] == 2 && rt.state_remaining_ms > 1500.0)
            || policy.guard_repress && (nitro || ps == 2.0) && wasted { a[1] = 1; }
        let action: Frame = [a[0], a[1], a[2], a[3], a[4], 0];
        // the keys as the TAS stores them: a re-press only where the key was held, and only on the decision's first frame
        let first: Frame = std::array::from_fn(|i| match i {
            0 => action[0],
            5 => 0,
            _ => if action[i] == 2 && race.s.held[i + 1] { 2 } else { (action[i] >= 1) as u8 },
        });
        let mut rest = first;
        for x in &mut rest[1..] { *x = (*x).min(1); }
        race.press_keys(&action);
        for k in 0..policy.frames {
            keys.push(if k == 0 { first } else { rest });
            if !race.s.done { race.frame(); }
        }
        f += policy.frames;
        if race.s.done { reason = "finished"; break; }
        reason = check_end(race, &mut farthest, &mut last_progress_at);
        if reason != "frames" { break; }
    }
    Drive { keys, reason }
}
