//! tools/tas-text.mjs: the TMInterface-style key text, lossless against `.frames.json`.
//!
//!   # tas track=desert_R01 vehicle=1587 laps=2 frames=8466
//!   0.000-2.400 up          key held from 0.000 s up to (not including) 2.400 s
//!   1.232 repress up        that frame is a re-press
//!
//! A frame is [steer 0-3, up, shift, ctrl, charger, down]. Frame f is f * 16 ms after GO. Keys: left right up shift
//! ctrl charger down. Error messages keep the JS module's text, because the page shows them.
use super::session::Frame;
use crate::math::round;
use std::collections::BTreeMap;

pub const FRAME_MS: f64 = 16.0;
pub const KEY_NAMES: [&str; 7] = ["left", "right", "up", "shift", "ctrl", "charger", "down"];

/// `(f * 16 / 1000).toFixed(3)`.
fn seconds(f: usize) -> String { format!("{:.3}", f as f64 * FRAME_MS / 1000.0) }

fn value(frame: &Frame, k: usize) -> u8 { if k < 2 { (frame[0] >> k) & 1 } else { frame[k - 1] } }

/// A JS number as a template literal prints it, for the header's `key=value` pairs.
pub fn js_number(x: f64) -> String {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 1e21 { format!("{}", x as i64) } else { format!("{x}") }
}

/// Frame[] -> text. `meta` entries (track, vehicle, laps) go in the first line, then the frame count.
pub fn format_inputs(inputs: &[Frame], meta: &[(&str, String)]) -> String {
    let mut header = String::from("# tas");
    for (k, v) in meta { header.push_str(&format!(" {k}={v}")); }
    header.push_str(&format!(" frames={}", inputs.len()));
    let mut lines = vec![header];
    // (frame, key, kind, text); the JS sorts them by the first three, stably.
    let mut events: Vec<(usize, usize, u8, String)> = Vec::new();
    for k in 0..KEY_NAMES.len() {
        let mut start: Option<usize> = None;
        for f in 0..=inputs.len() {
            let v = if f < inputs.len() { value(&inputs[f], k) } else { 0 };
            if v >= 1 && start.is_none() { start = Some(f); }
            if v < 1 { if let Some(s) = start.take() { events.push((s, k, 0, format!("{}-{} {}", seconds(s), seconds(f), KEY_NAMES[k]))); } }
            if v == 2 { events.push((f, k, 1, format!("{} repress {}", seconds(f), KEY_NAMES[k]))); }
        }
    }
    events.sort_by(|a, b| (a.0, a.1, a.2).cmp(&(b.0, b.1, b.2)));
    lines.extend(events.into_iter().map(|e| e.3));
    lines.join("\n") + "\n"
}

fn is_space(c: char) -> bool { c.is_whitespace() || c == '\u{feff}' }

/// A scanner over one trimmed line, for the line grammar the JS writes with regular expressions.
struct Scan<'a> { rest: &'a str }

impl<'a> Scan<'a> {
    fn spaces(&mut self) -> usize {
        let n = self.rest.len() - self.rest.trim_start_matches(is_space).len();
        self.rest = &self.rest[n..];
        n
    }
    fn take_while(&mut self, f: impl Fn(char) -> bool) -> &'a str {
        let n = self.rest.len() - self.rest.trim_start_matches(&f).len();
        let (head, tail) = self.rest.split_at(n);
        self.rest = tail;
        head
    }
    /// `\d+(?:\.\d+)?`
    fn number(&mut self) -> Option<&'a str> {
        let whole = self.rest;
        let digits = self.take_while(|c| c.is_ascii_digit());
        if digits.is_empty() { self.rest = whole; return None; }
        let mut len = digits.len();
        if let Some(after) = self.rest.strip_prefix('.') {
            let frac = after.len() - after.trim_start_matches(|c: char| c.is_ascii_digit()).len();
            if frac > 0 { len += 1 + frac; self.rest = &self.rest[1 + frac..]; }
        }
        Some(&whole[..len])
    }
    fn word(&mut self) -> &'a str { self.take_while(|c| c.is_ascii_alphanumeric() || c == '_') }
}

fn to_frame(text: &str, line: usize) -> Result<usize, String> {
    let ms = round(text.parse::<f64>().map_err(|e| e.to_string())? * 1000.0);
    if !ms.is_finite() || ms < 0.0 { return Err(format!("第 {line} 行：時間 {text} 不是正數")); }
    if ms % FRAME_MS != 0.0 { return Err(format!("第 {line} 行：時間 {text} 不是 16 ms 的倍數")); }
    Ok((ms / FRAME_MS) as usize)
}

/// `^(\d+(?:\.\d+)?)\s+repress\s+(\w+)$` (case-insensitive): (time, key name).
fn repress_line(s: &str) -> Option<(&str, &str)> {
    let mut sc = Scan { rest: s };
    let time = sc.number()?;
    if sc.spaces() == 0 { return None; }
    let word = sc.word();
    if !word.eq_ignore_ascii_case("repress") || sc.spaces() == 0 { return None; }
    let name = sc.word();
    (!name.is_empty() && sc.rest.is_empty()).then_some((time, name))
}

/// `^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s+(\w+)$`: (start, end, key name).
fn range_line(s: &str) -> Option<(&str, &str, &str)> {
    let mut sc = Scan { rest: s };
    let a = sc.number()?;
    sc.spaces();
    sc.rest = sc.rest.strip_prefix('-')?;
    sc.spaces();
    let b = sc.number()?;
    if sc.spaces() == 0 { return None; }
    let name = sc.word();
    (!name.is_empty() && sc.rest.is_empty()).then_some((a, b, name))
}

/// `^#\s*tas\s+(.*)$`: what follows "tas".
fn header_line(s: &str) -> Option<&str> {
    let mut sc = Scan { rest: s.strip_prefix('#')? };
    sc.spaces();
    sc.rest = sc.rest.strip_prefix("tas")?;
    (sc.spaces() > 0).then_some(sc.rest)
}

/// What the header's `key=value` pairs hold: a number when it looks like one, else the text.
#[derive(Clone, Debug, PartialEq)]
pub enum Meta { Number(f64), Text(String) }

fn looks_numeric(v: &str) -> bool {
    let v = v.strip_prefix('-').unwrap_or(v);
    let (whole, frac) = v.split_once('.').map_or((v, None), |(a, b)| (a, Some(b)));
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    digits(whole) && frac.is_none_or(digits)
}

/// Text -> (inputs, meta). Errors name the line on bad input.
pub fn parse_inputs(text: &str) -> Result<(Vec<Frame>, BTreeMap<String, Meta>), String> {
    let mut meta = BTreeMap::new();
    let (mut ranges, mut repress) = (Vec::new(), Vec::new());
    let mut length = 0usize;
    for (i, raw) in text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).enumerate() {
        let line = i + 1;
        let s = raw.trim_matches(is_space);
        if s.is_empty() { continue; }
        if s.starts_with('#') {
            if let Some(pairs) = header_line(s) {
                for pair in pairs.split(is_space) {
                    let k = pair.split('=').next().unwrap_or("");
                    let v = pair.split('=').nth(1);
                    if k.is_empty() { continue; }
                    match v {
                        Some(v) if looks_numeric(v) => { meta.insert(k.to_owned(), Meta::Number(v.parse().map_err(|_| format!("number {v}"))?)); }
                        Some(v) => { meta.insert(k.to_owned(), Meta::Text(v.to_owned())); }
                        None => { meta.remove(k); }
                    }
                }
            }
            continue;
        }
        let press = repress_line(s);
        let range = if press.is_none() { range_line(s) } else { None };
        let name = press.map(|p| p.1).or(range.map(|r| r.2)).ok_or_else(|| format!("第 {line} 行：看不懂「{s}」"))?.to_ascii_lowercase();
        let k = KEY_NAMES.iter().position(|n| *n == name)
            .ok_or_else(|| format!("第 {line} 行：沒有「{name}」這個鍵（{}）", KEY_NAMES.join(" ")))?;
        if let Some((time, _)) = press {
            if k < 2 { return Err(format!("第 {line} 行：方向鍵不能重按")); }
            let f = to_frame(time, line)?;
            repress.push((f, k));
            length = length.max(f + 1);
        } else if let Some((a, b, _)) = range {
            let (a, b) = (to_frame(a, line)?, to_frame(b, line)?);
            if b <= a { return Err(format!("第 {line} 行：結束時間要大於開始時間")); }
            ranges.push((a, b, k));
            length = length.max(b);
        }
    }
    let frames = match meta.get("frames") { Some(Meta::Number(n)) if n.fract() == 0.0 => *n, _ => length as f64 };
    if frames < length as f64 { return Err(format!("按鍵超出總格數 {}", js_number(frames))); }
    let mut inputs = vec![[0u8; 6]; frames as usize];
    for (a, b, k) in ranges { for f in a..b { if k < 2 { inputs[f][0] |= 1 << k } else { inputs[f][k - 1] = 1 } } }
    for (f, k) in repress { inputs[f][k - 1] = 2; }
    Ok((inputs, meta))
}
