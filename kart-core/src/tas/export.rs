//! tools/tas-export.mjs exportRace on the Rust core: race the inputs from GO in a fresh race (env.step's rules and
//! poses), write `<stem>.txt`, `<stem>.frames.json` and `<stem>.ksv`, read them back, race the re-read text in a second
//! fresh race and compare the decoded .ksv with the race. Returns the same `files` and `verify` as the JS.
//!
//! The race itself is `Race` (keyboard-env pressKeys + frame). What env.step adds is only the termination rules, the pose
//! after every frame and the result: observation and reward are read-only and left out (export-check compares the poses
//! with a real env.step race to show it).
use super::ghost::{build_ksv, KsvInput, Pose};
use super::ksv;
use super::session::{body_quaternion, status_word, Frame};
use super::text::{format_inputs, js_number, parse_inputs};
use crate::math::{hypot2, max, min, round};
use crate::physics::race::{Course, Race};
use crate::physics::state::{Vehicle, V3};
use crate::physics::track::Track;
use crate::resources::route::TrackRoute;
use crate::physics::tuning::VehicleConstants;
use crate::physics::Sim;
use serde::Serialize;
use std::path::{Path, PathBuf};

const FRAME_MS: f64 = 16.0; // the web ghost's bestTimeMs is one frame below the race clock (tools/export_ksv.py)
/// kart-ai-lab config.mjs maxEpisodeSeconds.
const MAX_EPISODE_MS: f64 = 240.0 * 1000.0;

/// The `result` of race-core.mjs raceStep.
#[derive(Clone, Debug, PartialEq)]
pub struct RaceResult { pub finished: bool, pub frames: u64, pub collisions: u64, pub reason: String }

/// The env pose after reset and after every frame (simulator.mjs recordPose).
fn pose(race: &Race) -> Pose {
    let b = &race.sim.v.body;
    let q = body_quaternion(b.right, b.forward, b.up);
    [race.s.elapsed, b.position.x, b.position.z, b.position.y, q[0], q[1], q[2], q[3], status_word(&race.sim) as f64]
}

/// simulator.mjs projectSegment: the clamped fraction along a segment and the horizontal distance to it.
fn lateral_to(p: V3, a: crate::resources::route::P, b: crate::resources::route::P) -> f64 {
    let (ax, ay, az) = (a.x as f64, a.y as f64, a.z as f64);
    let (dx, _dy, dz) = (b.x as f64 - ax, b.y as f64 - ay, b.z as f64 - az);
    let denominator = dx * dx + dz * dz;
    let denominator = if denominator != 0.0 && !denominator.is_nan() { denominator } else { 1.0 };
    let fraction = max(0.0, min(1.0, ((p.x - ax) * dx + (p.z - az) * dz) / denominator));
    hypot2(p.x - ax - dx * fraction, p.z - az - dz * fraction)
}

/// kart-ai-lab corridorDistance's `lateral` (the nearest horizontal distance to the section's route line, from `p`)
/// and keyboard-env offTrack: more than 70 m of that, or 20 m above or below the section's height band.
pub fn corridor(route: &TrackRoute, section: usize, p: V3) -> (f64, bool) {
    let sections = &route.sections;
    let section = &sections[section];
    let next = sections[section.outgoing[0].section].frames[0].position;
    let points: Vec<_> = section.frames.iter().map(|f| f.position).chain(std::iter::once(next)).collect();
    let mut lateral = f64::INFINITY;
    for pair in points.windows(2) {
        let l = lateral_to(p, pair[0], pair[1]);
        if l < lateral { lateral = l; }
    }
    let heights: Vec<f64> = points.iter().map(|q| q.y as f64).collect();
    let high = heights.iter().copied().fold(f64::NEG_INFINITY, max);
    let low = heights.iter().copied().fold(f64::INFINITY, min);
    (lateral, lateral > 70.0 || p.y > high + 20.0 || p.y < low - 20.0)
}

/// keyboard-env step's argument check: steer 0-3, the other five keys 0-2.
fn check_action(frame: &Frame) -> Result<(), String> {
    if frame[0] < 4 && frame[1..].iter().all(|&v| v < 3) { Ok(()) } else { Err(format!("invalid keyboard action {frame:?}")) }
}

/// race-core.mjs raceStep from GO plus the env's poses: { result, poses }.
pub fn fresh_race(track: &Track, course: &Course, kart: &VehicleConstants, laps: f64, inputs: &[Frame]) -> Result<(RaceResult, Vec<Pose>), String> {
    fresh_race_observed(track, course, kart, laps, inputs, |_, _| {})
}

/// fresh_race, calling `each(n, race)` after frame n (1-based) has run: the checks read the race through it.
pub fn fresh_race_observed(track: &Track, course: &Course, kart: &VehicleConstants, laps: f64, inputs: &[Frame], mut each: impl FnMut(usize, &Race)) -> Result<(RaceResult, Vec<Pose>), String> {
    let sim = Sim::new(Vehicle::new(&kart.tuning, &kart.collision_shape), &kart.tuning, &kart.collision_shape, track);
    let mut race = Race::start(sim, course, &kart.visual, laps);
    let mut poses = vec![pose(&race)];
    let (mut farthest, mut last_progress_at) = (race.course_progress(), 0.0);
    let mut ended = "";
    for keys in inputs {
        if race.s.done || !ended.is_empty() { break; }
        check_action(keys)?;
        race.press_keys(keys);
        race.frame();
        poses.push(pose(&race));
        each(poses.len() - 1, &race);
        let distance = race.course_progress();
        if distance > farthest + 1.0 { farthest = distance; last_progress_at = race.s.elapsed; }
        if !race.s.done {
            let p = race.sim.v.body.position;
            let speed = race.sim.v.runtime.v.cached_display_speed_kmh;
            ended = if ![p.x, p.y, p.z, speed].iter().all(|x| x.is_finite()) { "invalid-state" }
                else if corridor(&race.sim.track.route, race.s.route.section, p).1 { "off-track" }
                else if race.s.elapsed - last_progress_at > 8000.0 { "stuck" }
                else if race.s.elapsed >= MAX_EPISODE_MS { "timeout" }
                else { "" };
        }
    }
    let finished = race.s.done;
    let reason = if finished { "finished" } else if ended.is_empty() { "sequence ended" } else { ended };
    let result = RaceResult { finished, frames: (race.s.elapsed / FRAME_MS) as u64, collisions: race.sim.v.runtime.v.result_crash_count as u64, reason: reason.to_owned() };
    Ok((result, poses))
}

/// Safe file stem: letters, digits, dot, dash, underscore and CJK; other runs become one underscore; 60 characters at most.
pub fn safe_name(name: &str) -> String {
    let name = if name.is_empty() { "tas" } else { name };
    let mut out = String::new();
    let mut in_run = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') || ('\u{4e00}'..='\u{9fff}').contains(&c) { out.push(c); in_run = false; }
        else if !in_run { out.push('_'); in_run = true; }
    }
    let out: String = out.chars().take(60).collect();
    if out.is_empty() { "tas".into() } else { out }
}

pub struct ExportRequest<'a> {
    pub track: &'a str, pub vehicle: u32, pub laps: f64, pub inputs: &'a [Frame],
    /// None is the JS default 'tas'.
    pub name: Option<&'a str>,
    pub player: &'a str,
    pub dir: &'a Path,
}

#[derive(Debug, Serialize)]
pub struct Files { pub text: PathBuf, pub frames: PathBuf, pub ksv: PathBuf }

#[derive(Debug, Serialize)]
pub struct RaceSummary { pub reason: String, #[serde(skip_serializing_if = "Option::is_none")] pub finished: Option<bool>, pub frames: u64, pub seconds: f64, pub collisions: u64 }

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KsvSummary { pub bytes: u64, pub stamps: usize, pub last_stamp_seconds: f64, pub best_time_ms: i64, pub worst_position_error_m: f64 }

/// exportRace's `verify`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verify {
    pub text_round_trip: bool, pub json_round_trip: bool, pub race: RaceSummary, pub fresh: RaceSummary, pub ksv: KsvSummary,
    #[serde(rename = "match")] pub matched: bool,
}

#[derive(Debug, Serialize)]
pub struct Exported { pub files: Files, pub verify: Verify }

fn summary(r: &RaceResult, with_finished: bool) -> RaceSummary {
    RaceSummary { reason: r.reason.clone(), finished: with_finished.then_some(r.finished), frames: r.frames, seconds: r.frames as f64 * 0.016, collisions: r.collisions }
}

/// exportRace's `same`: equal length and every value of the first frames equal to the second's (extra values in the second are not looked at).
fn same(a: &[Vec<f64>], b: &[Vec<f64>]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(f, g)| f.iter().enumerate().all(|(j, v)| g.get(j) == Some(v)))
}
fn as_rows(frames: &[Frame]) -> Vec<Vec<f64>> { frames.iter().map(|f| f.iter().map(|&v| v as f64).collect()).collect() }

/// exportRace: write, read back and verify. `track` and `course` are the loaded track and its course lengths.
pub fn export_race(track: &Track, course: &Course, kart: &VehicleConstants, req: &ExportRequest) -> Result<Exported, String> {
    let io = |e: std::io::Error| e.to_string();
    let stem = safe_name(req.name.unwrap_or("tas"));
    let meta = [("track", req.track.to_owned()), ("vehicle", req.vehicle.to_string()), ("laps", js_number(req.laps))];
    std::fs::create_dir_all(req.dir).map_err(io)?;
    let files = Files { text: req.dir.join(format!("{stem}.txt")), frames: req.dir.join(format!("{stem}.frames.json")), ksv: req.dir.join(format!("{stem}.ksv")) };
    let (result, poses) = fresh_race(track, course, kart, req.laps, req.inputs)?;
    let inputs = if result.finished { &req.inputs[..result.frames as usize] } else { req.inputs }; // keys after the finish do nothing
    std::fs::write(&files.text, format_inputs(inputs, &meta)).map_err(io)?;
    std::fs::write(&files.frames, serde_json::to_string(inputs).map_err(|e| e.to_string())?).map_err(io)?;
    let best_time_ms = result.frames as i64 * FRAME_MS as i64 - FRAME_MS as i64;
    let bytes = build_ksv(&KsvInput { poses: &poses, track: req.track, kart: req.vehicle, player_name: req.player, best_time_ms: best_time_ms as f64 })?;
    std::fs::write(&files.ksv, bytes).map_err(io)?;

    // Read everything back.
    let from_text = parse_inputs(&std::fs::read_to_string(&files.text).map_err(io)?)?.0;
    let from_json: Vec<Vec<f64>> = serde_json::from_str(&std::fs::read_to_string(&files.frames).map_err(io)?).map_err(|e| e.to_string())?;
    let rows = as_rows(inputs);
    let again = fresh_race(track, course, kart, req.laps, &from_text)?.0;
    let file = std::fs::read(&files.ksv).map_err(io)?;
    let decoded = ksv::decode_file(&file, 1500.0)?;
    let stamps = &decoded.records[0].stamps;
    let last = stamps.last().ok_or("the .ksv has no stamps")?;
    // Stamps are 100 ms apart and GO is stamp 70; compare the trajectory at every stamp with the race's poses.
    let mut worst = 0.0;
    let end = poses.last().expect("a race has its first pose")[0];
    for s in stamps {
        let ms = s.time as f64 * 100.0 - 7000.0;
        if ms < 0.0 || ms > end { continue; }
        if poses.len() < 2 { return Err("cannot compare the trajectory of a race without a frame".into()); }
        let i = min((poses.len() - 2) as f64, (ms / FRAME_MS).floor()) as usize;
        let (a, b) = (&poses[i], &poses[i + 1]);
        let u = (ms - a[0]) / (b[0] - a[0]);
        worst = max(worst, hypot2(s.x as f64 / 10.0 - (a[1] + (b[1] - a[1]) * u), s.y as f64 / 10.0 + (a[2] + (b[2] - a[2]) * u)));
    }
    let text_round_trip = same(&rows, &as_rows(&from_text));
    let json_round_trip = same(&rows, &from_json);
    let matched = text_round_trip && json_round_trip && result.finished && again.frames == result.frames && again.collisions == result.collisions && worst < 0.5;
    let verify = Verify {
        text_round_trip, json_round_trip, race: summary(&result, true), fresh: summary(&again, false),
        ksv: KsvSummary { bytes: file.len() as u64, stamps: stamps.len(), last_stamp_seconds: (last.time as f64 * 100.0 - 7000.0) / 1000.0, best_time_ms, worst_position_error_m: round(worst * 100.0) / 100.0 },
        matched,
    };
    Ok(Exported { files, verify })
}
