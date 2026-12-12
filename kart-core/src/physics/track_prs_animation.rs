//! resources/track-prs-animation.ts: the position, rotation and scale animation a track node carries (issue #34).
//! Only the path tools/moving-obstacles.mjs runs is ported: `sampleTrackPrs` over a runtime that `createPrsRuntime`
//! made. `playPrs`, `stopPrs` and `setPrsCycleMode` are never called there, so the runtime has no frequency or cycle
//! override, no frozen time, and no `rangeStart`/`rangeStop` (the original only writes those two on this path).
//! Arithmetic is the original's token by token: JS numbers are f64, every `f32(...)` is `fr`, and a product that the
//! original does not round before adding stays an f64 here too (`approximateQuaternion` mixes both).
use super::num::fr;
use super::unported;
use crate::math::{cos, max, min, sin, to_int32, to_uint32};
use crate::resources::track_file::{KeyTrack, PrsController, RotKeys, VecKeys};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// A scene node's local transform as the JS keeps it: plain numbers, each the value of a float32 or a float64 product of them.
#[derive(Clone, Debug, PartialEq)]
pub struct Transform { pub position: [f64; 3], pub basis: [[f64; 3]; 3], pub scale: [f64; 3] }

/// The controller base words the sampler reads (formats.js L4): cycle mode, frequency (a float32's value) and phase.
#[derive(Clone, Debug, PartialEq)]
pub struct PrsBase { pub cycle_mode: u32, pub frequency: f64, pub phase_word: u32 }

/// A Vec3 key track (position or scale): key type 0 (40 B records), 1 or 3 (16 B). Type 3 holds the first key's value until the next.
#[derive(Clone, Debug, PartialEq)]
pub struct Vec3Channel { pub kind: u32, pub times: Vec<f64>, pub values: Vec<f32> }

/// A float key track of a composite rotation: key type 0 has Hermite tangents, type 3 holds steps.
#[derive(Clone, Debug, PartialEq)]
pub struct ScalarChannel { pub kind: u32, pub times: Vec<f64>, pub values: Vec<f32>, pub incoming: Vec<f32>, pub outgoing: Vec<f32> }

#[derive(Clone, Debug, PartialEq)]
pub enum Rotation {
    /// Key type 1: quaternion keys (w, x, y, z as the original indexes them), interpolated by `approximateQuaternion`.
    Quaternion { times: Vec<f64>, values: Vec<f32> },
    /// Key type 4: three scalar axes (x, y, z), composed Z then Y then X.
    Composite([ScalarChannel; 3]),
}

/// One node's compiled PRS controller (the original's `CompiledPrs` with its base). `ranges` are the keys' first and last time
/// for position, rotation and scale; a missing channel has (0, 0).
#[derive(Clone, Debug, PartialEq)]
pub struct Prs { pub base: PrsBase, pub position: Option<Vec3Channel>, pub rotation: Option<Rotation>, pub scale: Option<Vec3Channel>, pub ranges: [(i32, i32); 3] }

/// `PrsRuntime`: what a node's animation remembers between frames (the cycle mode 1 direction follows the history).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrsRuntime { pub anchor: u32, pub previous_cycle: u32, pub reverse_half: bool }

fn le_i32(record: &[u8], at: usize) -> i32 { i32::from_le_bytes(record[at..at + 4].try_into().unwrap()) }
fn le_f32(record: &[u8], at: usize) -> f32 { f32::from_le_bytes(record[at..at + 4].try_into().unwrap()) }

/// `keyTime`: a key's time is a signed millisecond count.
fn key_times(track: &KeyTrack) -> Vec<f64> { (0..track.len()).map(|i| le_i32(track.record(i), 0) as f64).collect() }

fn range_of(times: &[f64]) -> (i32, i32) {
    let (mut start, mut stop) = (times[0], times[0]);
    for &t in times { start = min(start, t); stop = max(stop, t); }
    (start as i32, stop as i32)
}

fn vec3_channel(keys: &Option<Arc<VecKeys>>, label: &str) -> Result<Option<Vec3Channel>, String> {
    let Some(keys) = keys else { return Ok(None) };
    let track = match &**keys {
        VecKeys::Records(t) if matches!(t.kind, 0 | 1 | 3) => t,
        VecKeys::Records(t) => return Err(format!("{label} Vec3 keyType {}", t.kind)),
        VecKeys::Components => return Err(format!("{label} Vec3 keyType 5")),
    };
    if track.is_empty() { return Err(format!("{label} has no keys")); }
    let mut values = Vec::with_capacity(track.len() * 3);
    for i in 0..track.len() { let r = track.record(i); values.extend([le_f32(r, 4), le_f32(r, 8), le_f32(r, 12)]); }
    Ok(Some(Vec3Channel { kind: track.kind, times: key_times(track), values }))
}

fn scalar_channel(track: &KeyTrack) -> Result<ScalarChannel, String> {
    if track.kind != 0 && track.kind != 3 { return Err(format!("rotation scalar keyType {}", track.kind)); }
    if track.is_empty() { return Err("rotation scalar has no keys".into()); }
    let n = track.len();
    let (mut values, mut incoming, mut outgoing) = (Vec::with_capacity(n), vec![0.0f32; n], vec![0.0f32; n]);
    for i in 0..n {
        let r = track.record(i);
        values.push(le_f32(r, 4));
        if track.kind == 0 { incoming[i] = le_f32(r, 8); outgoing[i] = le_f32(r, 12); }
    }
    Ok(ScalarChannel { kind: track.kind, times: key_times(track), values, incoming, outgoing })
}

/// `validatePrs` and `compileTrack` in one: the channels the sampler reads, or the reason the game refuses this controller.
pub fn compile(c: &PrsController) -> Result<Prs, String> {
    let position = vec3_channel(&c.position, "position")?;
    let scale = vec3_channel(&c.scale, "scale")?;
    let rotation = match c.rotation.as_deref() {
        None => None,
        Some(RotKeys::Records(t)) => {
            if t.kind != 1 { return Err(format!("rotation keyType {}", t.kind)); }
            if t.is_empty() { return Err("rotation has no keys".into()); }
            let mut values = Vec::with_capacity(t.len() * 4);
            for i in 0..t.len() { let r = t.record(i); values.extend([le_f32(r, 4), le_f32(r, 8), le_f32(r, 12), le_f32(r, 16)]); }
            Some(Rotation::Quaternion { times: key_times(t), values })
        }
        Some(RotKeys::Composite { axes }) => Some(Rotation::Composite([scalar_channel(&axes[0])?, scalar_channel(&axes[1])?, scalar_channel(&axes[2])?])),
    };
    // trackRange: the first and last key time of the track; a composite rotation spans all three axes.
    let rotation_range = match &rotation {
        None => (0, 0),
        Some(Rotation::Quaternion { times, .. }) => range_of(times),
        Some(Rotation::Composite(axes)) => range_of(&axes.iter().flat_map(|a| a.times.iter().copied()).collect::<Vec<_>>()),
    };
    let ranges = [position.as_ref().map_or((0, 0), |p| range_of(&p.times)), rotation_range, scale.as_ref().map_or((0, 0), |s| range_of(&s.times))];
    let base = PrsBase { cycle_mode: c.base.cycle_mode, frequency: c.base.frequency as f64, phase_word: c.base.phase_word };
    Ok(Prs { base, position, rotation, scale, ranges })
}

/// `unsignedFloat`: a float32-rounded, truncated u32. The original throws outside 0..2^32.
fn unsigned_float(value: f64) -> u32 {
    if !value.is_finite() || value < 0.0 || value > 4294967296.0 { panic!("Track PRS u32 conversion out of range: {value}"); }
    to_uint32(fr(value).trunc())
}

/// `mapPrsTime` on a runtime without overrides: the key time that tick `time` (a u32) maps to for a track spanning `start`..`stop`.
fn map_prs_time(base: &PrsBase, runtime: &mut PrsRuntime, time: u32, start: i32, stop: i32) -> f64 {
    // Not ported: no track of the trainer's 517 readable ones (146 with obstacles) has a phase word, a frequency other than 1 or
    // cycle mode 1, so none of their arithmetic is checked against Node (kart-core/src/bin/obstacle-check.rs).
    if base.phase_word != 0 { unported("PRS phase word other than 0"); }
    if (base.frequency as f32).to_bits() != 1065353216 { unported("PRS frequency other than 1"); }
    if runtime.anchor == 0 && time != 0 { runtime.anchor = time; }
    // Before the anchor (the scene starts at GO - 464 ms, the countdown's first ticks come earlier) the animation holds its first frame.
    let elapsed = if time < runtime.anchor { 0 } else { time.wrapping_sub(runtime.anchor) };
    let span = unsigned_float(fr(fr(((stop as i64 - start as i64) as u32) as f64) * base.frequency));
    if span == 0 { return elapsed as f64; }
    match base.cycle_mode {
        0 => to_int32((elapsed % span) as f64 + start as f64) as f64, // signed: a loop that starts before 0 maps its first frames below 0
        2 => {
            let (e, s, t) = (elapsed as f64, start as f64, stop as f64);
            if e < s { s } else if e > t { t } else { e }
        }
        1 => unported("PRS cycle mode 1 (ping-pong)"),
        _ => unported("PRS cycle mode above 2"),
    }
}

fn key_index(times: &[f64], time: f64) -> usize {
    let count = times.len();
    let mut index = 0;
    while index + 1 < count && time > times[index + 1] { index += 1; }
    index
}

fn key_ratio(start: f64, stop: f64, time: f64) -> f64 {
    let span = to_uint32(stop - start);
    if span == 0 { 0.0 } else { fr(fr(to_uint32(time - start) as f64) / fr(span as f64)) }
}

fn sample_vec3(channel: &Vec3Channel, time: f64) -> [f64; 3] {
    let count = channel.times.len();
    let first = key_index(&channel.times, time);
    let second = (first + 1).min(count - 1);
    let v = |i: usize, axis: usize| channel.values[i * 3 + axis] as f64;
    if first == second { return [v(first, 0), v(first, 1), v(first, 2)]; }
    if channel.kind == 3 { unported("PRS Vec3 step keys (key type 3)"); } // no obstacle track has one
    let ratio = key_ratio(channel.times[first], channel.times[second], time);
    let complement = fr(1.0 - ratio);
    let lerp = |axis: usize| fr(fr(v(first, axis) * complement) + fr(v(second, axis) * ratio));
    [lerp(0), lerp(1), lerp(2)]
}

fn sample_scalar(channel: &ScalarChannel, time: f64) -> f64 {
    let count = channel.times.len();
    let first = key_index(&channel.times, time);
    let second = (first + 1).min(count - 1);
    let value = |i: usize| channel.values[i] as f64;
    if first == second { return value(first); }
    if channel.kind == 3 { unported("PRS scalar step keys (key type 3)"); } // no obstacle track has one
    let ratio = key_ratio(channel.times[first], channel.times[second], time);
    let (outgoing, incoming) = (channel.outgoing[first] as f64, channel.incoming[second] as f64);
    let delta = fr(value(second) - value(first));
    let mut cubic = fr(fr(fr(outgoing + incoming) - fr(2.0 * delta)));
    cubic = fr(fr(cubic * ratio) + fr(fr(3.0 * delta) - fr(fr(2.0 * outgoing) + incoming)));
    cubic = fr(fr(cubic * ratio) + outgoing);
    fr(fr(cubic * ratio) + value(first))
}

fn scale_quaternion_norm(norm: f64, estimate: f64) -> f64 {
    fr(estimate * fr(fr(fr(fr(estimate * estimate) * norm) - fr(0.95906597)) * fr(-0.53251559) + fr(1.0214351)))
}

/// `approximateQuaternion`: the release's interpolate-and-normalize approximation of a slerp.
fn approximate_quaternion(first: [f64; 4], second: [f64; 4], ratio: f64) -> [f64; 4] {
    let [a0, a1, a2, a3] = first;
    let [b0, b1, b2, b3] = second;
    let dot = fr(fr(fr(fr(b1 * a1) + fr(b0 * a0)) + fr(a2 * b2)) + fr(a3 * b3));
    let mut adjustment = fr(1.0 - fr(dot * fr(0.82279688)));
    adjustment = fr(fr(adjustment * adjustment) * fr(0.58549219));
    let weight = if ratio > 0.5 {
        let reverse = fr(1.0 - ratio);
        fr(1.0 - fr(fr(fr(fr(fr(fr(reverse + reverse) - 3.0) * fr(adjustment * reverse)) + 1.0 + adjustment) * reverse)))
    } else {
        fr(fr(fr(fr(fr(ratio + ratio) - 3.0) * fr(adjustment * ratio)) + 1.0 + adjustment) * ratio)
    };
    let mut out = [
        fr(fr(b0 - a0) * weight + a0),
        fr(fr(b1 - a1) * weight + a1),
        fr(fr(b2 - a2) * weight + a2),
        fr(fr(b3 - a3) * weight + a3),
    ];
    let norm = fr(fr(fr(out[0] * out[0] + out[1] * out[1]) + out[2] * out[2]) + out[3] * out[3]);
    let mut inverse = fr(fr(norm - fr(0.95906597)) * fr(-0.53251559) + fr(1.0214351));
    if norm <= fr(0.91521198) {
        inverse = scale_quaternion_norm(norm, inverse);
        if norm <= fr(0.6521197) { inverse = scale_quaternion_norm(norm, inverse); }
    }
    for value in &mut out { *value = fr(*value * inverse); }
    out
}

fn axis_quaternion(angle: f64, axis: usize) -> [f64; 4] {
    let half = fr(angle * 0.5);
    let mut q = [fr(cos(half)), 0.0, 0.0, 0.0];
    q[axis + 1] = fr(sin(half));
    q
}

fn multiply_quaternions(left: [f64; 4], right: [f64; 4]) -> [f64; 4] {
    let [a, b, c, d] = left;
    let [e, f, g, h] = right;
    [
        fr(fr(fr(fr(a * e) - fr(b * f)) - fr(c * g)) - fr(d * h)),
        fr(fr(fr(fr(a * f) + fr(b * e)) + fr(c * h)) - fr(d * g)),
        fr(fr(fr(fr(a * g) - fr(b * h)) + fr(c * e)) + fr(d * f)),
        fr(fr(fr(fr(a * h) + fr(b * g)) - fr(c * f)) + fr(d * e)),
    ]
}

fn quaternion_basis(q: [f64; 4]) -> [[f64; 3]; 3] {
    let [a, b, c, d] = q;
    [
        [fr(1.0 - fr(2.0 * fr(fr(c * c) + fr(d * d)))), fr(2.0 * fr(fr(b * c) - fr(a * d))), fr(2.0 * fr(fr(b * d) + fr(a * c)))],
        [fr(2.0 * fr(fr(b * c) + fr(a * d))), fr(1.0 - fr(2.0 * fr(fr(b * b) + fr(d * d)))), fr(2.0 * fr(fr(c * d) - fr(a * b)))],
        [fr(2.0 * fr(fr(b * d) - fr(a * c))), fr(2.0 * fr(fr(c * d) + fr(a * b))), fr(1.0 - fr(2.0 * fr(fr(b * b) + fr(c * c))))],
    ]
}

fn sample_rotation(rotation: &Rotation, time: f64) -> [[f64; 3]; 3] {
    match rotation {
        Rotation::Quaternion { times, values } => {
            let count = times.len();
            let first = key_index(times, time);
            let second = (first + 1).min(count - 1);
            let at = |i: usize| [values[i * 4] as f64, values[i * 4 + 1] as f64, values[i * 4 + 2] as f64, values[i * 4 + 3] as f64];
            let quaternion = if first == second { at(first) } else { approximate_quaternion(at(first), at(second), key_ratio(times[first], times[second], time)) };
            quaternion_basis(quaternion)
        }
        Rotation::Composite(axes) => {
            let (x, y, z) = (sample_scalar(&axes[0], time), sample_scalar(&axes[1], time), sample_scalar(&axes[2], time));
            let zy = multiply_quaternions(axis_quaternion(z, 2), axis_quaternion(y, 1));
            quaternion_basis(multiply_quaternions(zy, axis_quaternion(x, 0)))
        }
    }
}

impl Prs {
    /// `sampleTrackPrs` (`applyTrackPrs` into a default transform): the transform at `time` ms, each channel the node lacks from `fallback`.
    /// The three channels map the time through the same runtime in this order, as the original does.
    pub fn sample(&self, runtime: &mut PrsRuntime, time: f64, fallback: &Transform) -> Transform {
        let tick = to_uint32(time.trunc());
        let position = match &self.position {
            Some(channel) => sample_vec3(channel, map_prs_time(&self.base, runtime, tick, self.ranges[0].0, self.ranges[0].1)),
            None => fallback.position,
        };
        let basis = match &self.rotation {
            Some(rotation) => sample_rotation(rotation, map_prs_time(&self.base, runtime, tick, self.ranges[1].0, self.ranges[1].1)),
            None => fallback.basis,
        };
        let scale = match &self.scale {
            Some(channel) => sample_vec3(channel, map_prs_time(&self.base, runtime, tick, self.ranges[2].0, self.ranges[2].1)),
            None => fallback.scale,
        };
        Transform { position, basis, scale }
    }
}

impl Prs {
    /// Why sampling this animation would reach an `unported` call (a phase word or a frequency other than 1, a cycle mode that is not 0 or 2 on a
    /// channel with a span, step keys), or None. Static, so the exe can refuse such a track when it opens, before a race panics inside it.
    pub fn unported(&self) -> Option<&'static str> {
        let present = [self.position.is_some(), self.rotation.is_some(), self.scale.is_some()];
        if !present.contains(&true) { return None; }
        if self.base.phase_word != 0 { return Some("PRS phase word other than 0"); }
        if (self.base.frequency as f32).to_bits() != 1065353216 { return Some("PRS frequency other than 1"); }
        if !matches!(self.base.cycle_mode, 0 | 2) && (0..3).any(|i| present[i] && self.ranges[i].0 != self.ranges[i].1) { return Some("PRS cycle mode other than 0 and 2"); }
        let steps = |c: &Option<Vec3Channel>| c.as_ref().is_some_and(|c| c.kind == 3 && c.times.len() > 1);
        if steps(&self.position) || steps(&self.scale) { return Some("PRS Vec3 step keys (key type 3)"); }
        if let Some(Rotation::Composite(axes)) = &self.rotation {
            if axes.iter().any(|a| a.kind == 3 && a.times.len() > 1) { return Some("PRS scalar step keys (key type 3)"); }
        }
        None
    }
}
