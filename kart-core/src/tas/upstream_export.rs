//! tools/tas-export-upstream.mjs on the Rust core (issue #11): one TAS run as the file upstream KartSim's AI board takes,
//! format "kart-ai-live-trajectory-v1". The decisions are the Node exporter's, bit for bit; the JS stays the reference.
//!
//! Per 16 ms tick the file holds the ordered key edges `{ action, down }` the game's input accumulator takes before that tick's physics step
//! (releases first, then presses, each in slot order left, right, up, drift, boost, exceed, down; a re-press is a release and a press in one
//! tick). Action ids: 0 left, 1 right, 2 up, 3 down, 4 drift, 5 boost, 8 exceed.
//!
//! The tool and the board share one start (the board's countdown); one rule differs: the tool races with the automatic dual booster on, the
//! board with it off. So before anything is written the run is raced under both:
//! 1. The tool's (automatic dual booster on): its finish frame is the time the file claims, and a booster tap goes into the frame after each
//!    frame where the auto-armed ready state (dual_booster_state 6) appeared while boosting, unless that frame presses the booster key for itself.
//! 2. The tapped frames under the board's rules (automatic dual booster off): the file is made only when that race finishes at
//!    the same frame, otherwise `UpstreamError::BoardDiffers` says what the board would do (the Node exporter exits 3 there).
//! The file's information fields not read by the client (`exportedAt` aside) are the Node file's too, so the two files are byte for byte alike
//! when `exported_at` is. Left out: the Node exporter's `--no-taps`, `--no-physics` and `--force` (the exe has no use for a file the board cannot rank).
use super::session::Frame;
use crate::math::{hypot3, max};
use crate::physics::race::{Course, Race};
use crate::physics::state::Vehicle;
use crate::physics::track::Track;
use crate::physics::tuning::VehicleConstants;
use crate::physics::Sim;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fmt;

pub const TICK_MS: usize = 16;
/// Slot order (left right up shift ctrl charger down) -> [name in the file's `keys`, upstream action id].
const ACTIONS: [u8; 7] = [0, 1, 2, 4, 5, 8, 3];
/// Index of the booster key (ctrl) in a TAS frame.
const BOOST: usize = 3;

// ---------------------------------------------------------------- the file, in the Node file's key order

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Edge { pub action: u8, pub down: bool }

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Keys { pub left: bool, pub right: bool, pub up: bool, pub drift: bool, pub boost: bool, pub exceed: bool, pub down: bool }

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tick { pub tick: usize, pub time_ms: usize, pub edges: Vec<Edge>, pub keys: Keys }

/// The keys a TAS frame [steer, up, shift, ctrl, charger, down] holds, in slot order.
fn wanted(a: &Frame) -> [bool; 7] { [a[0] == 1 || a[0] == 3, a[0] == 2 || a[0] == 3, a[1] >= 1, a[2] >= 1, a[3] >= 1, a[4] >= 1, a[5] >= 1] }

/// One tick: the edges (releases first, then presses, a re-press is both) and the keys held after it. `held` is updated.
fn tick_edges(held: &mut [bool; 7], frame: &Frame) -> (Vec<Edge>, Keys) {
    let want = wanted(frame);
    let repress: [bool; 7] = std::array::from_fn(|i| i >= 2 && frame[i - 1] == 2 && held[i]);
    let mut edges = Vec::new();
    for i in 0..7 { if (held[i] && !want[i]) || repress[i] { edges.push(Edge { action: ACTIONS[i], down: false }); } }
    for i in 0..7 { if (!held[i] && want[i]) || repress[i] { edges.push(Edge { action: ACTIONS[i], down: true }); } }
    *held = want;
    (edges, Keys { left: want[0], right: want[1], up: want[2], drift: want[3], boost: want[4], exceed: want[5], down: want[6] })
}

/// TAS frames -> upstream ticks (tick 0 is TAS frame 0).
pub fn frames_to_ticks(frames: &[Frame]) -> Vec<Tick> {
    let mut held = [false; 7];
    frames.iter().enumerate().map(|(tick, frame)| {
        let (edges, keys) = tick_edges(&mut held, frame);
        Tick { tick, time_ms: tick * TICK_MS, edges, keys }
    }).collect()
}

/// The frames with a booster tap at each of `taps` (frame numbers): a tap is the booster key pressed at that frame. Not held before: value 1,
/// and if the next frame presses it for its own sake that one becomes a re-press, so its own press edge survives. Held: a re-press.
pub fn with_taps(frames: &[Frame], taps: &[usize]) -> Vec<Frame> {
    let mut out = frames.to_vec();
    for &t in taps {
        match out[t][BOOST] {
            0 => {
                out[t][BOOST] = 1;
                if out.get(t + 1).is_some_and(|next| next[BOOST] == 1) { out[t + 1][BOOST] = 2; }
            }
            1 => out[t][BOOST] = 2,
            _ => {}
        }
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceConfiguration<'a> { track: &'a str, kart: u32, region: &'static str, speed: u32, resource_version: &'static str, personal_nitro: bool, start_slot: u32 }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversion<'a> { source_configuration: SourceConfiguration<'a> }
#[derive(Serialize)]
struct BoardPrediction { #[serde(rename = "finishFrame")] finish_frame: Option<usize>, reason: &'static str }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Tas<'a> { source: &'a str, frame_sha256: &'a str, finish_frame: usize, booster_taps: &'a [usize], board_prediction: BoardPrediction, frames: &'a [Frame] }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KartInfo { item_id: u32, name: String }
#[derive(Serialize)]
struct FlyingPet { equipped: bool, #[serde(rename = "itemId")] item_id: Option<u32> }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RaceInfo<'a> {
    track_id: &'a str, track_name: &'a str, kart: KartInfo, flying_pet: FlyingPet, laps: u32, tick_ms: usize, mode: &'static str,
    speed_version: &'static str, speed_tier: &'static str, speed: u32, booster: u32, dual_boost_auto: bool, dual_boost_taps: usize,
    race_ms: usize, ticks: usize, state: &'static str, notes: [&'static str; 2],
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Timing { tick_ms: usize, tick_hz: f64, action_granularity: &'static str }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamFile<'a> {
    format: &'static str, source: &'static str, exported_at: &'a str, conversion: Conversion<'a>, tas: Tas<'a>, race: RaceInfo<'a>, timing: Timing, ticks: &'a [Tick],
}

// ---------------------------------------------------------------- the races

/// What `race_frames` saw.
struct Raced {
    finish_frame: Option<usize>,
    reason: &'static str,
    /// The kart's position after the grid (index 0 = GO) and after every frame.
    positions: Vec<[f64; 3]>,
    /// The frames after which the auto-armed ready state appeared while boosting.
    armed: Vec<usize>,
}

/// tas-export-upstream.mjs raceFrames: `frames` raced from GO in a fresh race with the automatic dual booster `dual_auto`.
/// The race is the pure physics (race-core's step: keys, then one frame), so only the finish ends it.
fn race_frames(track: &Track, course: &Course, kart: &VehicleConstants, kart_id: u32, laps: f64, frames: &[Frame], dual_auto: bool) -> Raced {
    let sim = Sim::new(Vehicle::new(&kart.tuning, &kart.collision_shape), &kart.tuning, &kart.collision_shape, track);
    let mut race = Race::start(sim, course, &kart.visual, laps);
    if !dual_auto { race.sim.set_vehicle_dual_boost_auto(false, kart_id); }
    let note = |race: &Race, positions: &mut Vec<[f64; 3]>| { let p = race.sim.v.body.position; positions.push([p.x, p.y, p.z]); };
    let mut positions = Vec::with_capacity(frames.len() + 1);
    note(&race, &mut positions);
    let (mut armed, mut finish_frame) = (Vec::new(), None);
    let mut prev = race.sim.v.runtime.dual_booster_state;
    for (f, keys) in frames.iter().enumerate() {
        if race.s.done { break; }
        race.press_keys(keys);
        race.frame();
        note(&race, &mut positions);
        let rt = &race.sim.v.runtime;
        let burning = rt.physics_state == 3.0 || rt.physics_state == 4.0;
        if burning && rt.dual_booster_state == 6.0 && prev != 6.0 { armed.push(f + 1); }
        prev = rt.dual_booster_state;
        if race.s.done { finish_frame = Some(f + 1); }
    }
    let reason = if race.s.done { "finished" } else { "frames" };
    Raced { finish_frame, reason, positions, armed }
}

/// firstDifference: the first frame where the two races' positions differ (or the shorter length when one is a prefix), None when alike.
fn first_difference(a: &[[f64; 3]], b: &[[f64; 3]]) -> Option<usize> {
    let n = a.len().min(b.len());
    (0..n).find(|&k| a[k] != b[k]).or(if a.len() == b.len() { None } else { Some(n) })
}

// ---------------------------------------------------------------- the export

pub struct UpstreamRequest<'a> {
    pub track: &'a str,
    pub kart: u32,
    /// 1 to 9.
    pub laps: u32,
    pub frames: &'a [Frame],
    /// The file's `tas.source`: the key file's name.
    pub source: &'a str,
    /// The file's `exportedAt`, an ISO 8601 UTC time (`iso_now()`).
    pub exported_at: &'a str,
}

/// What the two races found, whether or not the file was made (the Node exporter prints these two lines).
#[derive(Clone, Debug, PartialEq)]
pub struct Comparison {
    /// The tool rules' finish frame: the time the file claims.
    pub finish_frame: usize,
    /// Frames after which the ready state was armed with the automatic dual booster on (the tool's race).
    pub ready_state_starts: usize,
    /// The booster taps added (frame numbers).
    pub taps: Vec<usize>,
    /// The tapped frames raced under the board's rules: its finish frame (None: not finished) and why a race ended (`finished`, `frames`).
    pub board_finish_frame: Option<usize>,
    pub board_reason: &'static str,
    /// Tool race against board race: the first frame whose positions differ and the largest distance, in metres.
    pub first_position_difference: Option<usize>,
    pub largest_difference_m: f64,
}

/// `Number.prototype.toExponential(2)`.
fn js_exponential2(x: f64) -> String {
    let text = format!("{x:.2e}");
    match text.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => format!("{mantissa}e+{exponent}"),
        _ => text,
    }
}

impl Comparison {
    /// The two lines the Node exporter prints about the races.
    pub fn lines(&self) -> [String; 2] {
        let board = match self.board_finish_frame {
            None => format!("does not finish ({})", self.board_reason),
            Some(f) => format!("finish frame {f}"),
        };
        [
            format!("tool rules (automatic dual booster on): finish frame {} = {:.3} s; ready-state starts {}, taps added {}",
                self.finish_frame, self.finish_frame as f64 * TICK_MS as f64 / 1000.0, self.ready_state_starts, self.taps.len()),
            format!("board rules (automatic dual booster off, tapped frames): {board}; first position difference: {}, largest {} m",
                self.first_position_difference.map_or("none".to_owned(), |f| format!("frame {f}")), js_exponential2(self.largest_difference_m)),
        ]
    }
}

#[derive(Debug)]
pub struct UpstreamExport {
    /// The file, as `JSON.stringify` writes it.
    pub json: String,
    pub ticks: usize,
    pub edges: usize,
    pub comparison: Comparison,
}

#[derive(Debug)]
pub enum UpstreamError {
    /// The request is not one the exporter takes (the laps).
    Invalid(String),
    /// The run does not finish in the tool's own physics: the board only ranks finished runs.
    ToolUnfinished { reason: &'static str },
    /// The run finishes in the tool but not at the same frame on the board: what the board would do is in the comparison.
    BoardDiffers(Comparison),
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            UpstreamError::Invalid(why) => write!(f, "{why}"),
            UpstreamError::ToolUnfinished { reason } => write!(f, "the run does not finish in the tool's physics ({reason}); the board only ranks finished runs"),
            UpstreamError::BoardDiffers(c) => {
                let [tool, board] = c.lines();
                write!(f, "{tool}\n{board}\nOn the board this run would not finish at this time. Its keys must be found under the board rules (the AI countdown) to be ranked.")
            }
        }
    }
}

impl std::error::Error for UpstreamError {}

/// tas-export-upstream.mjs main (physics on, taps on): the AI board's file for `req.frames`, or why the board would not rank the run.
pub fn export_upstream(track: &Track, course: &Course, kart: &VehicleConstants, req: &UpstreamRequest) -> Result<UpstreamExport, UpstreamError> {
    if req.laps < 1 || req.laps > 9 { return Err(UpstreamError::Invalid(format!("the lap count comes from the caller and is 1 to 9: {}", req.laps))); }
    let (laps, frames) = (req.laps as f64, req.frames);
    // 1. our run: the tool's own rules (automatic dual booster on). Its finish frame is the time the file claims; the frames after which the
    //    ready state was armed are where the board needs a tap.
    let ours = race_frames(track, course, kart, req.kart, laps, frames, true);
    let Some(finish_frame) = ours.finish_frame else { return Err(UpstreamError::ToolUnfinished { reason: ours.reason }) };
    let presses = |t: usize| frames[t][BOOST] == 2 || (frames[t][BOOST] == 1 && (t == 0 || frames[t - 1][BOOST] == 0));
    let taps: Vec<usize> = ours.armed.iter().copied().filter(|&t| t < finish_frame && !presses(t)).collect();
    let tapped = with_taps(frames, &taps);
    let keep = tapped.len().min(finish_frame + 1); // one tick past the finish, as the official trainer's export has
    // 2. the board's race of the tapped frames (automatic dual booster off): what upstream's code will do with the file.
    let board = race_frames(track, course, kart, req.kart, laps, &tapped[..keep], false);
    let largest = (0..ours.positions.len().min(board.positions.len())).fold(0.0, |m, k| {
        let (a, b) = (ours.positions[k], board.positions[k]);
        max(m, hypot3(a[0] - b[0], a[1] - b[1], a[2] - b[2]))
    });
    let comparison = Comparison {
        finish_frame, ready_state_starts: ours.armed.len(), taps, board_finish_frame: board.finish_frame, board_reason: board.reason,
        first_position_difference: first_difference(&ours.positions, &board.positions), largest_difference_m: largest,
    };
    if board.finish_frame != Some(finish_frame) { return Err(UpstreamError::BoardDiffers(comparison)); }

    let frames_out = &tapped[..keep];
    let mut ticks = frames_to_ticks(frames_out);
    // Upstream's lifecycle sees the finish at the top of the update after the finishing step, so the input must outlast it by one tick.
    while ticks.len() < finish_frame + 1 {
        let n = ticks.len();
        let keys = ticks[n - 1].keys;
        ticks.push(Tick { tick: n, time_ms: n * TICK_MS, edges: Vec::new(), keys });
    }
    let sha = format!("{:x}", Sha256::digest(serde_json::to_string(frames).expect("frames are numbers").as_bytes()));
    let file = UpstreamFile {
        format: "kart-ai-live-trajectory-v1", source: "tas-tool", exported_at: req.exported_at,
        conversion: Conversion { source_configuration: SourceConfiguration { track: req.track, kart: req.kart, region: "国服", speed: 7, resource_version: "p3553", personal_nitro: true, start_slot: 0 } },
        tas: Tas { source: req.source, frame_sha256: &sha, finish_frame, booster_taps: &comparison.taps,
            board_prediction: BoardPrediction { finish_frame: board.finish_frame, reason: board.reason }, frames: frames_out },
        race: RaceInfo {
            track_id: req.track, track_name: req.track, kart: KartInfo { item_id: req.kart, name: format!("车型 {}", req.kart) },
            flying_pet: FlyingPet { equipped: false, item_id: None }, laps: req.laps, tick_ms: TICK_MS, mode: "个人", speed_version: "国服", speed_tier: "标准",
            speed: 7, booster: 0, dual_boost_auto: false, dual_boost_taps: comparison.taps.len(), race_ms: finish_frame * TICK_MS, ticks: ticks.len(), state: "finished",
            notes: ["由 TAS 工具的按键逐格导出", "按游戏 AI 榜的规则（关闭自动双喷）核对：双喷由氮气键点按触发"],
        },
        timing: Timing { tick_ms: TICK_MS, tick_hz: 62.5, action_granularity: "per-physics-tick" },
        ticks: &ticks,
    };
    let json = serde_json::to_string(&file).expect("the file is plain data");
    let edges = ticks.iter().map(|t| t.edges.len()).sum();
    Ok(UpstreamExport { json, ticks: ticks.len(), edges, comparison })
}

/// `new Date().toISOString()` for a Unix time in milliseconds.
pub fn iso_from_unix_ms(ms: i64) -> String {
    let (secs, millis) = (ms.div_euclid(1000), ms.rem_euclid(1000));
    let (days, day_secs) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // days since 1970-01-01 -> civil date (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", day_secs / 3600, day_secs % 3600 / 60, day_secs % 60)
}

/// `exportedAt` for a file made now.
pub fn iso_now() -> String {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    iso_from_unix_ms(since.as_millis() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repress_is_a_release_and_a_press_and_releases_come_first() {
        // frame 0: left + up + drift held; frame 1: left released, up re-pressed, drift still held; frame 2: right pressed, up released.
        let ticks = frames_to_ticks(&[[1, 1, 1, 0, 0, 0], [0, 2, 1, 0, 0, 0], [2, 0, 1, 0, 0, 0]]);
        let edges = |t: usize| ticks[t].edges.iter().map(|e| (e.action, e.down)).collect::<Vec<_>>();
        assert_eq!(edges(0), [(0, true), (2, true), (4, true)]);
        assert_eq!(edges(1), [(0, false), (2, false), (2, true)]);
        assert_eq!(edges(2), [(2, false), (1, true)]);
        assert!(ticks[2].keys.right && ticks[2].keys.drift && !ticks[2].keys.up);
        assert_eq!(ticks[2].time_ms, 32);
    }

    #[test]
    fn a_tap_is_a_press_a_pressed_next_frame_becomes_a_repress_and_a_held_key_a_repress() {
        let frames = [[0, 1, 0, 0, 0, 0], [0, 1, 0, 1, 0, 0], [0, 1, 0, 0, 0, 0], [0, 1, 0, 1, 0, 0]];
        let out = with_taps(&frames, &[0, 3]);
        assert_eq!(out.iter().map(|f| f[BOOST]).collect::<Vec<_>>(), [1, 2, 0, 2]);
    }

    #[test]
    fn iso_time_is_toisostring() {
        assert_eq!(iso_from_unix_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_unix_ms(1_797_033_600_000 + 3_723_004), "2026-12-12T01:02:03.004Z");
        assert_eq!(iso_from_unix_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn exponential_notation_is_javascripts() {
        assert_eq!(js_exponential2(0.0), "0.00e+0");
        assert_eq!(js_exponential2(558.4), "5.58e+2");
        assert_eq!(js_exponential2(0.0000123), "1.23e-5");
    }
}
