//! tools/tas-bruteforce.mjs on the Rust core: random small edits to the keys inside a frame window, kept when the
//! score gets better. The modify range and the score point are separate; the keys after the range only run to
//! produce the score. See the JS file's header for the parameters and the rules (legality, exit conditions, the
//! tail veto, the env.step check of every finish improvement); this is the same search, step for step: with the same
//! seed and an evaluation budget (`maxEvals`) it makes the same candidates, verdicts and improvements as the JS.
use super::gates::{gate_crossings, gates_crossed};
use super::keys::{to_seq, to_tracks, KEYS};
use super::session::{Frame, Legality, TasSession};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Instant;

const LAG: usize = 30;
const EPS: f64 = 1e-6;
const FRAME_S: f64 = 0.016;
const MAX_SLOTS: f64 = 3.0; // more nitro slots than any kart has
const SWING_RATE: f64 = 0.1;
const SWING_MIN: i64 = 6;
const SWING_MAX: i64 = 36;
const CORNER_RATE: f64 = 0.2;
const SHIFT_SPAN: (i64, i64) = (8, 48);
const SHIFT_MAX: i64 = 12;
const GRIP_SPAN: (i64, i64) = (6, 40);
// link: the templates (training/tools/link-templates-build.mjs, from the AI-made village record) and the shape of a link candidate
const LINK_RATE: f64 = 0.2;
const LINK_SINGLE: f64 = 0.3;
const LINK_MORE: f64 = 0.3;
const LINK_MAX: usize = 4;
const LINK_TAIL: i64 = 2; // frames after the anchor that may tell the drift side (the builder's TAIL)

struct LinkTemplate { steer: Vec<u8>, shift: Vec<u8>, rep: Vec<i64>, dir: u8 }
struct Links { anchor: i64, templates: Vec<LinkTemplate> }

fn links() -> &'static Links {
    static LINKS: OnceLock<Links> = OnceLock::new();
    LINKS.get_or_init(|| {
        let v: Value = serde_json::from_str(include_str!("../../../tools/link-templates.json")).expect("tools/link-templates.json");
        let digits = |x: &Value| x.as_str().unwrap().bytes().map(|b| b - b'0').collect::<Vec<u8>>();
        Links { anchor: v["anchor"].as_i64().unwrap(), templates: v["templates"].as_array().unwrap().iter().map(|t| LinkTemplate {
            steer: digits(&t["steer"]), shift: digits(&t["shift"]), rep: t["rep"].as_array().unwrap().iter().map(|r| r.as_i64().unwrap()).collect(),
            dir: t["dir"].as_u64().unwrap() as u8 }).collect() }
    })
}

/// The side a drift goes: nearest single-key steer value (1 left, 2 right) looking back from the anchor, else forward; 0 if none.
fn drift_side(steer_at: impl Fn(i64) -> u8, anchor: i64) -> u8 {
    for k in (0..anchor).rev() { let s = steer_at(k); if s == 1 || s == 2 { return s; } }
    for k in anchor..anchor + LINK_TAIL { let s = steer_at(k); if s == 1 || s == 2 { return s; } }
    0
}

#[derive(Clone, Debug, PartialEq)]
pub enum Score { Finish, Frame(usize), Gate { gate: usize, occurrence: Option<usize> } }

impl Score {
    /// normalizeScore: the parameter `score` checked.
    pub fn parse(v: &Value) -> Result<Score, String> {
        if v.is_null() { return Ok(Score::Finish); }
        let int = |name: &str, min: u64| v[name].as_f64().filter(|n| n.fract() == 0.0 && *n >= min as f64)
            .map(|n| n as usize).ok_or_else(|| format!("score.{name} must be an integer >= {min}"));
        match v["at"].as_str() {
            Some("finish") => Ok(Score::Finish),
            Some("frame") => Ok(Score::Frame(int("frame", 1)?)),
            Some("gate") => Ok(Score::Gate { gate: int("gate", 0)?, occurrence: if v["occurrence"].is_null() { None } else { Some(int("occurrence", 0)?) } }),
            _ => Err(format!("不認識的評分點 {}（finish、frame 或 gate）", v["at"])),
        }
    }
    fn json(&self) -> Value {
        match self {
            Score::Finish => json!({ "at": "finish" }),
            Score::Frame(f) => json!({ "at": "frame", "frame": f }),
            Score::Gate { gate, occurrence } => json!({ "at": "gate", "gate": gate, "occurrence": occurrence }),
        }
    }
}

/// DEFAULTS overlaid with the request's params (an absent or null value keeps the default).
#[derive(Clone, Debug)]
pub struct Params {
    pub from: Option<f64>, pub to: Option<f64>, pub score: Score, pub keep_nitro: bool, pub min_kmh: Option<f64>,
    pub modify_count: usize, pub max_shift: usize, pub keys: Vec<String>, pub seconds: f64, pub max_evals: Option<u64>, pub seed: f64,
    pub nitro_value: f64, pub tail_veto: bool, pub swing: bool, pub corner: bool, pub link: bool, pub link_rate: f64, pub wall_free: Vec<(u16, u16)>,
}

impl Params {
    pub fn parse(p: &Value) -> Result<Params, String> {
        let num = |k: &str| p.get(k).and_then(Value::as_f64);
        let count = |k: &str, default: usize| -> Result<usize, String> {
            match p.get(k) { None | Some(Value::Null) => Ok(default), Some(v) => v.as_f64().filter(|n| n.fract() == 0.0 && *n >= 0.0).map(|n| n as usize).ok_or_else(|| format!("{k} must be an integer")) }
        };
        let keys = match p.get("keys") {
            None | Some(Value::Null) => KEYS.iter().filter(|k| **k != "down").map(|k| k.to_string()).collect(),
            Some(v) => v.as_array().ok_or("keys must be an array of key names")?.iter().map(|k| k.as_str().unwrap_or("").to_owned()).collect(),
        };
        let conditions = p.get("conditions").cloned().unwrap_or(Value::Null);
        let min_kmh = match conditions.get("minKmh") { None | Some(Value::Null) => None, Some(v) => Some(v.as_f64().ok_or("conditions.minKmh must be a number")?) };
        Ok(Params {
            from: num("from"), to: num("to"), score: Score::parse(p.get("score").unwrap_or(&Value::Null))?,
            keep_nitro: conditions.get("keepNitro") != Some(&Value::Bool(false)), min_kmh,
            modify_count: count("modifyCount", 2)?, max_shift: count("maxShift", 6)?, keys, seconds: num("seconds").unwrap_or(60.0),
            max_evals: p.get("maxEvals").and_then(Value::as_u64).filter(|&n| n > 0), seed: num("seed").unwrap_or(1.0),
            nitro_value: match num("nitroValue") { None => 0.0, Some(n) if n >= 0.0 => n, Some(_) => return Err("nitroValue must be >= 0".into()) },
            tail_veto: p.get("tailVeto") != Some(&Value::Bool(false)), swing: p.get("swing") == Some(&Value::Bool(true)),
            corner: p.get("corner") == Some(&Value::Bool(true)), link: p.get("link") == Some(&Value::Bool(true)),
            link_rate: num("linkRate").unwrap_or(LINK_RATE),
            wall_free: match p.get("wallFree") {
                None | Some(Value::Null) => Vec::new(),
                Some(v) => v.as_array().and_then(|a| a.iter().map(|r| { let r = r.as_array()?; let (x, y) = (r.first()?.as_u64()?, r.get(1)?.as_u64()?); (x <= y && y <= u16::MAX as u64).then_some((x as u16, y as u16)) }).collect::<Option<Vec<_>>>())
                    .ok_or("wallFree must be [[first section, last section], ...]")?,
            },
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct State { pub slots: f64, pub gauge: f64, pub kmh: f64 }

/// An evaluation: the cost at the score point (lower is better), or why the candidate is out.
#[derive(Clone, Debug)]
pub struct Eval { pub cost: Vec<f64>, pub frames: usize, pub collisions: f64, pub state: Option<State>, pub finish_frame: Option<usize>, pub crossing: Option<f64> }

enum Verdict { Reject(&'static str), Pass(Eval, Legality) }

fn better(a: &[f64], b: &[f64]) -> bool {
    for i in 0..a.len() { if (a[i] - b[i]).abs() > EPS { return a[i] < b[i]; } }
    false
}

pub struct Bruteforce<'s, 'a> {
    session: &'s mut TasSession<'a>,
    p: Params,
    from: usize,
    to: usize,
    score: Score,
    allowed: Vec<usize>,
    seed: u32,
    next: Vec<Vec<usize>>,
    pub score_frame: usize,
    tail: Option<(usize, Vec<f32>)>,
    nitro_frames: f64, // gate score: cost frames per nitro slot
    best: Eval,
    start: Eval,
}

impl<'s, 'a> Bruteforce<'s, 'a> {
    /// The search on `session`'s inputs (the session keeps following the best).
    pub fn new(session: &'s mut TasSession<'a>, p: Params) -> Result<Self, String> {
        let len = session.inputs.len() as f64;
        let from = p.from.unwrap_or(0.0).min(len - 1.0).max(0.0);
        let to = p.to.unwrap_or(len).min(len).max(from + 1.0);
        let mut allowed = Vec::new();
        for k in &p.keys { if let Some(i) = KEYS.iter().position(|n| n == k) { if !allowed.contains(&i) { allowed.push(i); } } }
        if allowed.is_empty() { return Err("沒有可以改的鍵".into()); }
        let seed = match crate::math::to_uint32(p.seed) { 0 => 1, s => s };
        let next = session.route_next();
        let empty = Eval { cost: vec![], frames: 0, collisions: 0.0, state: None, finish_frame: None, crossing: None };
        let nitro_frames = if matches!(p.score, Score::Gate { .. }) { p.nitro_value / FRAME_S } else { 0.0 };
        let mut b = Bruteforce { score: p.score.clone(), p, session, from: from as usize, to: to as usize, allowed, seed, next, score_frame: 0, tail: None,
            nitro_frames, best: empty.clone(), start: empty };
        b.score_frame = b.locate()?;
        if let Some((frame, reason)) = b.session.first_illegal {
            if frame <= b.score_frame { return Err(format!("目前的按鍵在第 {frame} 格不合法（{}）", super::session::ILLEGAL[reason as usize])); }
        }
        b.to = b.to.min(b.score_frame).max(b.from + 1);
        b.tail = match (&b.score, b.session.finish_frame) {
            _ if !b.p.tail_veto => None,
            (Score::Finish, _) | (_, None) => None,
            (_, Some(finish)) if b.session.first_illegal.is_none() => Some((finish, (0..=finish).map(|f| b.session.rows[f].progress).collect())),
            _ => None,
        };
        let inputs = b.session.inputs.clone();
        match b.evaluate(&inputs, 0, false) {
            Verdict::Pass(e, _) => { b.best = e.clone(); b.start = e; }
            Verdict::Reject(_) => return Err("目前的按鍵算不出評分點".into()),
        }
        Ok(b)
    }

    fn rand(&mut self) -> f64 {
        self.seed = (self.seed ^ self.seed >> 15).wrapping_mul(0x2c1b3c6d).wrapping_add(0x6d2b79f5);
        self.seed as f64 / 4294967296.0
    }

    /// locate: the frame at which the current inputs reach the score point; fixes a default gate occurrence.
    fn locate(&mut self) -> Result<usize, String> {
        let s = &*self.session;
        match &mut self.score {
            Score::Finish => s.finish_frame.ok_or_else(|| "目前的按鍵沒有跑完全程，無法用完賽時間當評分點".to_string()),
            Score::Frame(frame) => {
                if *frame <= self.from || *frame > s.simulated { return Err(format!("評分點的格要在 {}..{}", self.from + 1, s.simulated)); }
                Ok(*frame)
            }
            Score::Gate { gate, occurrence } => {
                let sections: Vec<u16> = s.rows[..=s.simulated].iter().map(|r| r.section).collect();
                let crossings = gate_crossings(&sections, *gate, &self.next, s.simulated);
                let occ = *occurrence.get_or_insert_with(|| crossings.iter().position(|&f| f > self.from).map_or(usize::MAX, |i| i));
                let f = crossings.get(occ).copied().ok_or_else(|| format!("目前的按鍵在第 {} 格之後沒有通過門 {gate}", self.from))?;
                if f <= self.from { return Err(format!("評分點（門 {gate} 第 {} 次，第 {f} 格）要在修改範圍的起點之後", occ + 1)); }
                Ok(f)
            }
        }
    }

    fn describe(&self, best: &Eval) -> String {
        match &self.score {
            Score::Finish => format!("{:.3} s", best.frames as f64 * FRAME_S),
            Score::Frame(frame) => format!("{:.2} m @ {frame} 格", -best.cost[0]),
            Score::Gate { gate, .. } => format!("{:.3} s 過門 {gate}", best.cost[0] * FRAME_S),
        }
    }

    fn gain(&self, previous: &Eval, now: &Eval) -> f64 {
        if matches!(self.score, Score::Frame(_)) { previous.cost[0] - now.cost[0] } else { (previous.cost[0] - now.cost[0]) * FRAME_S }
    }

    fn condition_reject(&self, state: State, reference: State) -> Option<&'static str> {
        if self.score == Score::Finish { return None; }
        if self.p.keep_nitro && (state.slots < reference.slots || (state.slots == reference.slots && state.gauge < reference.gauge - 1e-9)) { return Some("nitro"); }
        if self.p.min_kmh.is_some_and(|m| state.kmh < m) { return Some("speed"); }
        None
    }

    /// candidate: `modifyCount` edits inside the window: move an edge, or (rarely) add or remove a short tap.
    fn candidate(&mut self) -> (Vec<Frame>, Vec<String>) {
        let len = self.session.inputs.len();
        let (from, to) = (self.from as i64, self.to as i64);
        let mut tracks = to_tracks(&self.session.inputs);
        let mut notes = Vec::new();
        if self.p.swing && self.rand() < SWING_RATE { // a swing: steer one way, then the other, drift and throttle held
            let (d1, d2) = (self.int(SWING_MIN, SWING_MAX), self.int(SWING_MIN, SWING_MAX));
            let side = if self.rand() < 0.5 { 0 } else { 1 };
            if to - from > d1 + d2 {
                let s = self.int(from, to - d1 - d2 - 1);
                let e = s + d1 + d2;
                for k in [0, 1, 3] {
                    tracks[k] = tracks[k].iter().flat_map(|&(a, b)| {
                        if b <= s || a >= e { vec![(a, b)] } else { [(a < s).then_some((a, s)), (b > e).then_some((e, b))].into_iter().flatten().collect() }
                    }).collect();
                }
                tracks[side].push((s, s + d1));
                tracks[1 - side].push((s + d1, e));
                tracks[3].push((s, e));
                let (touching, mut rest): (Vec<(i64, i64)>, Vec<(i64, i64)>) = tracks[2].iter().copied().partition(|&(a, b)| a <= e && b >= s); // throttle: one hold over [s, e)
                rest.push((touching.iter().map(|iv| iv.0).fold(s, i64::min), touching.iter().map(|iv| iv.1).fold(e, i64::max)));
                tracks[2] = rest;
                for list in tracks.iter_mut().take(4) { list.sort_by_key(|iv| iv.0); }
                notes.push(format!("甩 {}{d1}+{d2} @{s}", if side == 1 { "右" } else { "左" }));
            }
        }
        if self.p.corner && notes.is_empty() && self.rand() < CORNER_RATE { // rework a corner as a block
            let mut frames = self.session.inputs.clone();
            if self.rand() < 0.5 { // turn in earlier / later: steer and drift on [s, e) move by d
                let span = self.int(SHIFT_SPAN.0, SHIFT_SPAN.1);
                let sign = if self.rand() < 0.5 { -1 } else { 1 };
                let d = sign * self.int(1, SHIFT_MAX);
                let (lo, hi) = (from + 0.max(-d), to - span - 0.max(d) - 1);
                if hi >= lo {
                    let s = self.int(lo, hi);
                    let e = s + span;
                    for f in s.min(s + d)..e.max(e + d) {
                        let src = self.session.inputs[(f - d).clamp(s, e - 1) as usize];
                        frames[f as usize][0] = src[0];
                        frames[f as usize][2] = src[2];
                    }
                    notes.push(format!("彎 {}{} @{s}+{span}", if d > 0 { "延後" } else { "提早" }, d.abs()));
                }
            } else { // grip instead of drift on [s, e)
                let span = self.int(GRIP_SPAN.0, GRIP_SPAN.1);
                if to - from > span {
                    let s = self.int(from, to - span - 1);
                    for f in s..s + span { frames[f as usize][2] = 0; }
                    notes.push(format!("不漂 @{s}+{span}"));
                }
            }
            if !notes.is_empty() { tracks = to_tracks(&frames); }
        }
        if self.p.link && notes.is_empty() && self.rand() < self.p.link_rate { // a link boost: re-press up in an exit window, or replay templates at a drift exit
            let mut frames = self.session.inputs.clone();
            if let Some(note) = self.link_edit(&mut frames) { notes.push(note); tracks = to_tracks(&frames); }
        }
        for _ in 0..if notes.is_empty() { self.p.modify_count } else { 0 } {
            for _ in 0..30 {
                let pick = (self.rand() * self.allowed.len() as f64).floor() as usize;
                let k = self.allowed[pick];
                let roll = self.rand();
                if roll < 0.12 { // add a short tap
                    let s = self.int(from, to - 2);
                    let e = (len as i64).min(s + self.int(1, 4));
                    let list = &mut tracks[k];
                    if list.iter().any(|&(a, b)| a < e + 1 && b > s - 1) { continue; }
                    list.push((s, e));
                    list.sort_by_key(|iv| iv.0);
                    notes.push(format!("{} +tap {s}", KEYS[k]));
                    break;
                }
                if roll < 0.2 { // remove a short tap
                    let taps: Vec<usize> = (0..tracks[k].len()).filter(|&i| { let (a, b) = tracks[k][i]; b - a <= 6 && a >= from && a < to }).collect();
                    if taps.is_empty() { continue; }
                    let i = taps[(self.rand() * taps.len() as f64).floor() as usize];
                    notes.push(format!("{} -tap {}", KEYS[k], tracks[k][i].0));
                    tracks[k].remove(i);
                    break;
                }
                let mut edges = Vec::new(); // every press / release edge inside the window
                for (i, &(a, b)) in tracks[k].iter().enumerate() {
                    for (end, at) in [(0, a), (1, b)] { if at >= from && at < to { edges.push((i, end)); } }
                }
                if edges.is_empty() { continue; }
                let (i, end) = edges[(self.rand() * edges.len() as f64).floor() as usize];
                let d = self.shift();
                let list = &mut tracks[k];
                let iv = list[i];
                let at = if end == 0 { iv.0 } else { iv.1 };
                let target = at + d;
                let (lo, hi) = if end == 0 { (if i > 0 { list[i - 1].1 } else { 0 }, iv.1 - 1) } else { (iv.0 + 1, list.get(i + 1).map_or(len as i64, |n| n.0)) };
                if target < lo || target > hi || target < 0 || target > len as i64 { continue; }
                if end == 0 { list[i].0 = target; } else { list[i].1 = target; }
                notes.push(format!("{} {} {}{d} @{at}", KEYS[k], if end == 1 { "放開" } else { "按下" }, if d > 0 { "+" } else { "" }));
                break;
            }
        }
        for list in tracks.iter_mut().take(2) { // steer: touching intervals are one hold
            let mut i = list.len();
            while i > 1 { i -= 1; if list[i - 1].1 == list[i].0 { list[i - 1].1 = list[i].1; list.remove(i); } }
        }
        (to_seq(&tracks, len), notes)
    }

    /// linkEdit: a link candidate written into `frames` (a copy of the inputs), or None when nothing fits.
    fn link_edit(&mut self, frames: &mut [Frame]) -> Option<String> {
        let (from, to) = (self.from as i64, self.to as i64);
        let (links, a) = (links(), links().anchor);
        let src = self.session.inputs.clone();
        let win: Vec<u8> = self.session.rows.iter().map(|r| r.exit_win).collect();
        let up_held = |f: i64| f >= 1 && src[f as usize - 1][1] >= 1 && src[f as usize][1] >= 1; // a re-press keeps the throttle: held before and at f
        let last = to.min(self.session.simulated as i64);
        let wins: Vec<i64> = (from..last).filter(|&f| win[f as usize] == 1 && up_held(f)).collect();
        let ends: Vec<i64> = ((from + a).max(1)..to - LINK_TAIL).filter(|&f| src[f as usize - 1][2] >= 1 && src[f as usize][2] < 1).collect();
        let single = self.rand() < LINK_SINGLE;
        if single && !wins.is_empty() { // one re-press inside a window; half of them at its first frame
            let mut f = wins[self.int(0, wins.len() as i64 - 1) as usize];
            if self.rand() < 0.5 {
                let mut g = f;
                while g > from && win[g as usize - 1] == 1 { g -= 1; }
                if up_held(g) { f = g; }
            }
            frames[f as usize][1] = 2;
            return Some(format!("link 重按 @{f}"));
        }
        if ends.is_empty() { return None; }
        let e = ends[self.int(0, ends.len() as i64 - 1) as usize];
        let side = drift_side(|k| src[(e - a + k) as usize][0] & 3, a);
        let (mut base, mut count, mut presses) = (e - a, 0, 0);
        let mut log: Vec<String> = Vec::new();
        loop {
            let t = &links.templates[self.int(0, links.templates.len() as i64 - 1) as usize];
            let jitter = self.int(-1, 1);
            let len = t.steer.len() as i64;
            if base + len > to { break; }
            let mirror = t.dir != 0 && side != 0 && t.dir != side;
            for i in 0..len as usize {
                let s = t.steer[i];
                frames[base as usize + i][0] = if mirror && s != 3 && s != 0 { 3 - s } else { s };
                frames[base as usize + i][2] = t.shift[i];
            }
            let mut n = 0;
            for &r in &t.rep { let f = base + r + jitter; if f >= from && f < to && up_held(f) { frames[f as usize][1] = 2; n += 1; } }
            presses += n;
            log.push(format!("{len}f/{}↑{}", t.rep.len(), if jitter != 0 { format!("{}{jitter}", if jitter > 0 { "+" } else { "" }) } else { String::new() }));
            base += len;
            count += 1;
            if !(count < LINK_MAX && self.rand() < LINK_MORE) { break; }
        }
        (presses > 0).then(|| format!("link {}{} @{e}", log.join(" "), match side { 1 => " 左", 2 => " 右", _ => "" }))
    }

    fn int(&mut self, lo: i64, hi: i64) -> i64 { lo + (self.rand() * (hi - lo + 1) as f64).floor() as i64 }

    /// P(d) ~ 1/d, with a random sign.
    fn shift(&mut self) -> i64 {
        let m = self.p.max_shift;
        let mut total = 0.0;
        for d in 1..=m { total += 1.0 / d as f64; }
        let mut r = self.rand() * total;
        let mut d = 1;
        loop { r -= 1.0 / d as f64; if !(r > 0.0 && d < m) { break; } d += 1; }
        (if self.rand() < 0.5 { -1 } else { 1 }) * d as i64
    }

    fn state_now(&self) -> State {
        let sim = &self.session.race_ref().sim;
        let rt = &sim.v.runtime.v;
        State { slots: sim.v.runtime.speed_slots.iter().filter(|&&s| s >= 0.0).count() as f64,
            gauge: rt.committed_gauge / sim.tuning.drift_max_gauge, kmh: rt.cached_display_speed_kmh }
    }

    /// evaluate: race `cand` from the newest snapshot at or before `t0` to the score point; `bounded` compares with
    /// the best (false: the baseline). The race stays at the score point; the legality check comes back for the tail.
    fn evaluate(&mut self, cand: &[Frame], t0: usize, bounded: bool) -> Verdict {
        let snap_frame = self.session.restore(t0);
        let mut check = Legality::new(self.session.race_ref().sim.v.body.position);
        let gate = match self.score { Score::Gate { gate, occurrence } => Some((gate, occurrence.unwrap_or(usize::MAX))), _ => None };
        let end = if !bounded { cand.len() } else {
            match self.score {
                Score::Finish => cand.len().min(self.best.frames),
                Score::Frame(f) => f,
                Score::Gate { .. } => cand.len().min((self.best.cost[0] + self.nitro_frames * MAX_SLOTS).ceil() as usize + 2), // a later crossing cannot beat the bound
            }
        };
        let lag = (self.nitro_frames * MAX_SLOTS).ceil() as usize; // a line that trades time for nitro may fall this much further behind
        let mut crossed = match gate {
            Some((g, _)) => {
                let sections: Vec<u16> = self.session.rows[..=snap_frame].iter().map(|r| r.section).collect();
                gate_crossings(&sections, g, &self.next, snap_frame).len()
            }
            None => 0,
        };
        let mut section = self.session.race_ref().s.route.section;
        let mut crashes = self.session.race_ref().sim.v.runtime.v.result_crash_count; // wall contacts so far: a new one inside a wallFree section rejects the candidate (not the baseline)
        for f in snap_frame..end {
            let before = self.session.race_ref().sim.v.body.position;
            let race = self.session.race();
            race.press_keys(&cand[f]);
            race.frame();
            let frame = f + 1;
            let progress = race.course_progress();
            let collisions = race.sim.v.runtime.v.result_crash_count;
            if check.check(&mut race.sim, race.s.warp.teleported) != 0 { return Verdict::Reject("illegal"); }
            if bounded && collisions > crashes {
                crashes = collisions;
                let at = self.session.race_ref().s.route.section;
                if self.p.wall_free.iter().any(|&(a, b)| at >= a as _ && at <= b as _) { return Verdict::Reject("wall"); }
            }
            if let Score::Frame(at) = self.score {
                if frame == at { return Verdict::Pass(Eval { cost: vec![-progress], frames: frame, collisions, state: Some(self.state_now()), finish_frame: None, crossing: None }, check); }
                continue;
            }
            if bounded && frame > LAG + lag && progress < self.session.rows[frame - LAG - lag].progress as f64 { return Verdict::Reject("behind"); }
            if let Some((g, occurrence)) = gate {
                let now = self.session.race_ref().s.route.section;
                if now != section {
                    if gates_crossed(&self.next, section, now).contains(&g) {
                        let hit = crossed == occurrence;
                        crossed += 1;
                        if hit {
                            let t = f as f64 + self.gate_plane(g, before, self.session.race_ref().sim.v.body.position);
                            let state = self.state_now();
                            return Verdict::Pass(Eval { cost: vec![t - self.nitro_frames * (state.slots + state.gauge)], frames: frame, collisions, state: Some(state), finish_frame: None, crossing: Some(t) }, check);
                        }
                    }
                    section = now;
                }
            } else if self.session.race_ref().s.done {
                let past = self.session.past_line();
                return Verdict::Pass(Eval { cost: vec![frame as f64, -past], frames: frame, collisions, state: None, finish_frame: None, crossing: None }, check);
            }
        }
        Verdict::Reject("slower")
    }

    /// gatePlane: the crossing fraction of a gate's plane between two positions.
    fn gate_plane(&self, g: usize, a: crate::physics::state::V3, b: crate::physics::state::V3) -> f64 {
        let gate = &self.session.track().route.sections[g].outgoing[0].gate;
        let (o, n) = (gate.triangles[0][0], gate.normal);
        let (ox, oy, oz, nx, ny, nz) = (o.x as f64, o.y as f64, o.z as f64, n.x as f64, n.y as f64, n.z as f64);
        let d0 = (a.x - ox) * nx + (a.y - oy) * ny + (a.z - oz) * nz;
        let d1 = (b.x - ox) * nx + (b.y - oy) * ny + (b.z - oz) * nz;
        if d0 == d1 { 1.0 } else { crate::math::max(0.0, crate::math::min(1.0, d0 / (d0 - d1))) }
    }

    /// raceTail: from evaluate()'s score point to the finish: the finish frame, or None when the race does not finish
    /// legally by the starting keys' finish frame (or falls LAG frames behind their progress first).
    fn race_tail(&mut self, cand: &[Frame], frames: usize, check: &mut Legality) -> Option<usize> {
        let (finish, reference) = self.tail.as_ref().expect("a tail veto");
        let (finish, reference) = (*finish, reference.clone());
        for f in frames..cand.len().min(finish) {
            let race = self.session.race();
            race.press_keys(&cand[f]);
            race.frame();
            let frame = f + 1;
            if check.check(&mut race.sim, race.s.warp.teleported) != 0 { return None; }
            if race.s.done { return Some(frame); }
            if frame > LAG && race.course_progress() < reference[frame - LAG] as f64 { return None; }
        }
        None
    }

    /// judge: the verdict on a candidate whose first changed frame is `t0`.
    fn judge(&mut self, cand: &[Frame], t0: usize) -> Result<Eval, &'static str> {
        let (r, mut check) = match self.evaluate(cand, t0, true) { Verdict::Reject(why) => return Err(why), Verdict::Pass(r, c) => (r, c) };
        if !better(&r.cost, &self.best.cost) { return Err("slower"); }
        if let (Some(state), Some(reference)) = (r.state, self.start.state) {
            if let Some(why) = self.condition_reject(state, reference) { return Err(why); }
        }
        if self.tail.is_none() { return Ok(r); }
        match self.race_tail(cand, r.frames, &mut check) { None => Err("tail"), Some(finish) => Ok(Eval { finish_frame: Some(finish), ..r }) }
    }

    fn eval_json(&self, e: &Eval) -> Value {
        json!({ "text": self.describe(e), "cost": e.cost, "frames": e.frames, "collisions": e.collisions,
            "state": e.state.map(|s| json!({ "slots": s.slots, "gauge": s.gauge, "kmh": s.kmh })) })
    }

    /// run: search until the budget ends or `stop()`; `emit` gets ready, improvement (with the full inputs), progress
    /// (every ~2 s) and done, shaped as the JS messages.
    pub fn run(&mut self, emit: &mut dyn FnMut(Value), stop: &dyn Fn() -> bool) {
        let started = Instant::now();
        let baseline = self.best.clone();
        let mut ready = json!({ "type": "ready", "baseline": self.eval_json(&baseline), "scoreFrame": self.score_frame, "score": self.score.json() });
        ready["params"] = json!({ "from": self.from, "to": self.to, "modifyCount": self.p.modify_count, "maxShift": self.p.max_shift, "keys": self.p.keys, "seconds": self.p.seconds, "seed": self.p.seed });
        emit(ready);
        let mut rejects: BTreeMap<&'static str, u64> = BTreeMap::new();
        let (mut evals, mut accepted, mut id) = (0u64, 0u64, 0u64);
        let mut last_progress = Instant::now();
        let elapsed = |started: Instant| started.elapsed().as_secs_f64();
        loop {
            let in_budget = match self.p.max_evals { Some(m) => evals < m, None => elapsed(started) < self.p.seconds };
            if !in_budget || stop() { break; }
            let (seq, notes) = self.candidate();
            let old = self.session.inputs.clone();
            let t0 = (0..old.len()).find(|&f| old[f] != seq[f]).unwrap_or(old.len());
            if t0 >= old.len() { continue; }
            evals += 1;
            match self.judge(&seq, t0) {
                Err(why) => *rejects.entry(why).or_default() += 1,
                Ok(r) => {
                    let previous = self.best.clone();
                    let from = self.session.set_inputs(seq);
                    let gained = self.score != Score::Finish || r.cost[0] != previous.cost[0];
                    if self.score == Score::Finish && gained {
                        let check = self.session.race_from_go();
                        if !check.finished || check.frames != r.frames || check.collisions != r.collisions {
                            self.session.set_inputs(old);
                            *rejects.entry("unverified").or_default() += 1;
                            continue;
                        }
                    }
                    self.best = r.clone();
                    if self.score != Score::Finish { self.score_frame = r.frames; }
                    if !gained { continue; }
                    accepted += 1;
                    id += 1;
                    emit(json!({ "type": "improvement", "id": id, "text": self.describe(&r), "previous": self.describe(&previous), "cost": r.cost,
                        "gain": self.gain(&previous, &r), "frames": r.frames, "collisions": r.collisions, "finishFrame": self.session.finish_frame,
                        "changedFrom": from, "notes": notes, "inputs": self.session.inputs, "evals": evals, "elapsed": elapsed(started) }));
                }
            }
            if last_progress.elapsed().as_secs_f64() > 2.0 {
                last_progress = Instant::now();
                emit(json!({ "type": "progress", "evals": evals, "accepted": accepted, "rejects": rejects, "elapsed": elapsed(started), "best": self.describe(&self.best) }));
            }
        }
        let summary = json!({ "evals": evals, "accepted": accepted, "rejects": rejects, "elapsed": elapsed(started), "best": self.describe(&self.best) });
        let mut progress = summary.clone();
        progress["type"] = json!("progress");
        emit(progress);
        let mut done = summary;
        let extra = json!({ "type": "done", "reason": if stop() { "stopped" } else { "budget" }, "baselineCost": baseline.cost, "cost": self.best.cost,
            "gain": self.gain(&baseline, &self.best), "crossingBefore": baseline.crossing, "crossing": self.best.crossing, "collisionsBefore": baseline.collisions, "collisions": self.best.collisions,
            "finishBefore": self.tail.as_ref().map(|t| t.0), "finishFrame": self.session.finish_frame, "inputs": self.session.inputs });
        for (k, v) in extra.as_object().unwrap() { done[k] = v.clone(); }
        emit(done);
    }
}
