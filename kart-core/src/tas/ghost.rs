//! tools/ksv-export.mjs buildKsv: env poses -> KartSim's web ghost recorder (timeattack/ghost-runtime.ts
//! GhostPoseRecorder, 100 ms grid, float32 interpolation) -> stamps (the release's xD) -> the header
//! (timeattack/ghost-ksv-export.ts) -> game/ghost/ksv-codec.ts. Every `fr` is a Math.fround of the JS, in its place.
use super::ksv::{encode_file, Equipment, Player, Record, Recording, Stamp};
use crate::math::{max, to_int32, to_uint32};
use crate::physics::num::fr;

/// An env pose, as simulator.mjs recordPose stores it: [elapsed ms, x, z, y, qw, qx, qy, qz, status].
pub type Pose = [f64; 9];

/// A recorder pose (KsvStamp): z is the height, y is minus the world z.
#[derive(Clone, Copy, Debug)]
struct Runtime { time_ms: f64, x: f64, y: f64, z: f64, w: f64, qx: f64, qy: f64, qz: f64, status: f64 }

#[derive(Clone, Copy)]
struct Quat { w: f64, x: f64, y: f64, z: f64 }

fn f32_bits(bits: u32) -> f64 { f32::from_bits(bits) as f64 }

fn dot(n: Quat, e: Quat) -> f64 { fr(fr(fr(fr(n.x * e.x) + fr(n.w * e.w)) + fr(n.y * e.y)) + fr(n.z * e.z)) }

/// The release's O6: a float32 normalised blend of two quaternions with an eased weight.
fn blend(n: Quat, e: Quat, t: f64) -> Quat {
    let [gj, mj, zb, ub, b_dollar, wj, vj] = [1062380241u32, 1058398929, 1064666457, 3204993777, 1065533027, 1063930709, 1059516753].map(f32_bits);
    let i = dot(e, n);
    let r = fr(fr(1.0) - fr(i * gj));
    let s = fr(fr(r * r) * mj);
    let o = |d: f64| fr(fr(fr(fr(fr(fr(d + d) - fr(3.0)) * fr(s * d)) + fr(1.0)) + s) * d);
    let a = if t > fr(0.5) { fr(fr(1.0) - o(fr(fr(1.0) - t))) } else { o(t) };
    let c = Quat { w: fr(fr(fr(e.w - n.w) * a) + n.w), x: fr(fr(fr(e.x - n.x) * a) + n.x), y: fr(fr(fr(e.y - n.y) * a) + n.y), z: fr(fr(fr(e.z - n.z) * a) + n.z) };
    let l = fr(fr(fr(fr(c.w * c.w) + fr(c.x * c.x)) + fr(c.y * c.y)) + fr(c.z * c.z));
    let u = |d: f64| fr(fr(fr(fr(fr(d * d) * l) - zb) * ub) + b_dollar);
    let mut h = fr(fr(fr(l - zb) * ub) + b_dollar);
    if l <= wj {
        h = fr(h * u(h));
        if l <= vj { h = fr(h * u(h)); }
    }
    Quat { w: fr(c.w * h), x: fr(c.x * h), y: fr(c.y * h), z: fr(c.z * h) }
}

/// The release's Ih0.
fn interpolate(n: &Runtime, e: &Runtime, t: f64) -> Runtime {
    let q = |p: &Runtime| Quat { w: p.w, x: p.qx, y: p.qy, z: p.qz };
    let flip = dot(q(e), q(n)) < 0.0;
    let nq = q(n);
    let nq = if flip { Quat { w: -nq.w, x: -nq.x, y: -nq.y, z: -nq.z } } else { nq };
    let s = blend(nq, q(e), t);
    let o = |a: f64, c: f64| fr(fr(fr(c - a) * t) + a);
    Runtime { time_ms: e.time_ms, x: o(n.x, e.x), y: o(n.y, e.y), z: o(n.z, e.z), w: s.w, qx: s.x, qy: s.y, qz: s.z, status: e.status }
}

/// `clamp` of ksv-export.mjs: float32, then limited.
fn clamp(n: f64, lo: f64, hi: f64) -> f64 {
    let i = fr(n);
    if i > hi { fr(hi) } else if i < lo { fr(lo) } else { i }
}

/// `Math.trunc(f(n))` then `& 65535`, as the stamp writer stores a field.
fn field(n: f64) -> i16 { (to_int32(fr(n).trunc()) & 65535) as u16 as i16 }

/// The release's xD: a recorder pose to a stored stamp.
fn encode_stamp(n: &Runtime, z_ceiling: f64) -> Stamp {
    const Z_OFFSET: f64 = 590.0; const Z_SCALE: f64 = 50.0; const XY_SCALE: f64 = 10.0; const Q_SCALE: f64 = 1e4;
    const XY_LIMIT: f64 = 3000.0; const Z_FLOOR: f64 = -10.0;
    let time = (to_uint32(n.time_ms) as f64 / 100.0).trunc();
    Stamp {
        time: (to_int32(time) & 65535) as u16 as i16,
        x: field(clamp(n.x, -XY_LIMIT, XY_LIMIT) * XY_SCALE), y: field(clamp(n.y, -XY_LIMIT, XY_LIMIT) * XY_SCALE),
        z: field(fr(clamp(n.z, Z_FLOOR, z_ceiling) - Z_OFFSET) * Z_SCALE) as i32,
        w: field(fr(n.w) * Q_SCALE), qx: field(fr(n.qx) * Q_SCALE), qy: field(fr(n.qy) * Q_SCALE), qz: field(fr(n.qz) * Q_SCALE),
        status: (to_int32(n.status) & 65535) as u16,
    }
}

/// GhostPoseRecorder: poses at 100 ms grid points. `begin` pushes the first stamp with status 0, `update` the rest.
struct Recorder { stamps: Vec<Runtime>, started: bool, stopped: bool, base_time: f64, next_grid: f64, previous_time: f64, previous: Option<Runtime> }

impl Recorder {
    fn begin(pose: Runtime) -> Recorder {
        Recorder { stamps: vec![Runtime { time_ms: 0.0, status: 0.0, ..pose }], started: false, stopped: false, base_time: 0.0, next_grid: 0.0, previous_time: 0.0, previous: None }
    }

    fn update(&mut self, pose: Runtime) {
        if self.stopped { return; }
        if !self.started {
            self.started = true;
            self.base_time = pose.time_ms;
            self.next_grid = pose.time_ms;
            self.previous_time = pose.time_ms;
            self.previous = Some(pose);
            self.stamps.push(Runtime { time_ms: 0.0, ..pose });
            return;
        }
        if pose.time_ms - self.base_time >= 600_000.0 { self.stopped = true; return; }
        if pose.time_ms - self.next_grid < 100.0 {
            self.previous_time = pose.time_ms;
            self.previous = Some(pose);
            return;
        }
        let advance = ((pose.time_ms - self.next_grid) / 100.0).floor() * 100.0;
        self.next_grid += advance;
        let previous = self.previous.expect("KSV recorder has a previous pose");
        let interval = pose.time_ms - self.previous_time;
        let fraction = if interval <= 0.0 { 1.0 } else { fr(fr(self.next_grid - self.previous_time) / fr(interval)) };
        let mut interpolated = interpolate(&previous, &pose, fraction);
        interpolated.time_ms = self.next_grid - self.base_time;
        self.stamps.push(interpolated);
        self.previous_time = self.next_grid;
    }
}

/// buildKsv's input: poses, the track and kart ids, the name on the ghost and the race time it claims.
pub struct KsvInput<'a> { pub poses: &'a [Pose], pub track: &'a str, pub kart: u32, pub player_name: &'a str, pub best_time_ms: f64 }

const COUNTDOWN_MS: f64 = 7000.0;
const Z_CEILING: f64 = 1500.0;

/// The recording buildKsv encodes (the header of buildGhostKsvHeader around the recorder's stamps).
pub fn build_recording(input: &KsvInput) -> Result<Recording, String> {
    let first = input.poses.first().ok_or("no poses")?;
    // Env pose [t, x, z, y, ...] to a recorder pose: x = x, y = -z, z = height; frames before 7000 ms stand still.
    let native = |stage_ms: f64, p: &Pose| Runtime { time_ms: max(0.0, stage_ms), x: p[1], y: -p[2], z: p[3], w: p[4], qx: p[5], qy: p[6], qz: p[7], status: p[8] };
    let mut recorder = Recorder::begin(native(0.0, first));
    let mut t = 0.0;
    while t < COUNTDOWN_MS { recorder.update(native(t, first)); t += 16.0; }
    for p in input.poses { recorder.update(native(COUNTDOWN_MS + p[0], p)); }
    let stamps = recorder.stamps.iter().map(|s| encode_stamp(s, Z_CEILING)).collect();
    let name = input.player_name;
    Ok(Recording {
        header_version: 12, record_title: "计时赛 (标准速度 / 个人赛)".into(), region_code: 0, unknown1_1: 255, contest_type: 9, player_name_hash: 0,
        unknown1_2: 0, recorder_account: name.into(), recorder_name: name.into(), recording_date_days: 0, recording_date_time: 0, record_checksum: 0,
        is_official: false, description: String::new(), track_name: input.track.into(), unknown3: 0, best_time_ms: to_int32(input.best_time_ms),
        contest_img: String::new(), opaque_blob: vec![0, 0, 0, 0], unknown6: 0, speed: Some(7), unknown7: 0,
        players: vec![Player { player_name: name.into(), club_name: String::new(), equipment: Equipment {
            character: 1, kart_paint: 1, character_color: 1, kart: (input.kart & 65535) as u16 as i16, plate: 0, goggle: 0, balloon: 0, equ2: 0,
            headband: 0, replay: 0, cane: 0, equ3: 0, apparel: 0, equ4: 0, plate_text: String::new(), start_slot: 0, unknown_player_flag: 0,
            equ5: 0, equ6: 0, equ7: 0, equ8: 0, equ9: 0, equ10: 0, equ11: 0, equ12: 0,
        } }],
        record_version: 12, records: vec![Record { stamps }],
    })
}

/// buildKsv: the .ksv file's bytes.
pub fn build_ksv(input: &KsvInput) -> Result<Vec<u8>, String> { Ok(encode_file(&build_recording(input)?)) }
