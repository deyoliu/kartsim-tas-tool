//! The Rust exporter for upstream's AI board (kart_core::tas::upstream_export) against tools/tas-export-upstream.mjs (issue #11).
//! Usage (from kart-core/):
//!   upstream-export-check <KartSim dir> [--more <dir>]... --frames <keys.frames.json> [--track t] [--kart id] [--laps n]
//!                         [--node-file <the Node exporter's .ai.json>] [--node-log <its printed output>] [--refuse]
//! The key file is an array of 5 or 6 value frames or { frames|inputs, track, vehicle|kart, laps }; flags override the file.
//! `--node-file`: the Rust file is made with the Node file's `exportedAt`, then compared: the booster taps, the tool-rules finish frame, the
//!   board prediction, `frameSha256`, the tick count, every tick's edges in order (the first tick that differs is named), the edge count, and the whole
//!   file byte for byte.
//! `--node-log`: the two lines the Node exporter printed about the races (tool rules, board rules) must be among the log's lines, character for character.
//! `--refuse`: the run is one the Node exporter refuses (exit 3): the Rust exporter must refuse it too, and with `--node-log` print the same lines.
//! Exit status 0: every check passed.
use kart_core::physics::{race::Course, track::Track, tuning::VehicleConstants};
use kart_core::tas::session::{parse_frames, Frame};
use kart_core::tas::upstream_export::{export_upstream, iso_now, UpstreamError, UpstreamRequest};
use serde_json::Value;
use std::path::{Path, PathBuf};

type Res<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Tally { checks: usize, failures: usize }

impl Tally {
    fn ok(&mut self, label: &str, good: bool, detail: impl FnOnce() -> String) {
        self.checks += 1;
        if good { println!("ok   {label}"); } else { self.failures += 1; println!("FAIL {label}: {}", detail()); }
    }
}

/// A text file's lines; UTF-8, or UTF-16 with a byte order mark (what a Windows shell redirect can write).
fn read_text(path: &Path) -> Res<String> {
    let bytes = std::fs::read(path)?;
    if bytes.starts_with(&[0xff, 0xfe]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        return Ok(String::from_utf16(&units)?);
    }
    Ok(String::from_utf8(bytes)?.trim_start_matches('\u{feff}').to_owned())
}

/// The first place two JSON values differ, as a path and the two values (objects by key, arrays by index).
fn first_json_difference(a: &Value, b: &Value, path: &str) -> Option<String> {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for (k, v) in x { match y.get(k) { None => return Some(format!("{path}.{k}: only in the Node file")), Some(w) => if let Some(d) = first_json_difference(v, w, &format!("{path}.{k}")) { return Some(d); } } }
            y.keys().find(|k| !x.contains_key(*k)).map(|k| format!("{path}.{k}: only in the Rust file"))
        }
        (Value::Array(x), Value::Array(y)) => {
            for (i, (v, w)) in x.iter().zip(y).enumerate() { if let Some(d) = first_json_difference(v, w, &format!("{path}[{i}]")) { return Some(d); } }
            (x.len() != y.len()).then(|| format!("{path}: {} entries in the Node file, {} in the Rust file", x.len(), y.len()))
        }
        _ => (a != b).then(|| format!("{path}: Node {a}, Rust {b}")),
    }
}

fn main() -> Res<()> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut more: Vec<PathBuf> = Vec::new();
    while let Some(i) = args.iter().position(|a| a == "--more") { more.push(PathBuf::from(args.remove(i + 1))); args.remove(i); }
    let mut opt = |name: &str| -> Option<String> { let i = args.iter().position(|a| a == name)?; let v = args.remove(i + 1); args.remove(i); Some(v) };
    let (frames_arg, track_arg, kart_arg, laps_arg, node_file, node_log) = (opt("--frames"), opt("--track"), opt("--kart"), opt("--laps"), opt("--node-file"), opt("--node-log"));
    let refuse = match args.iter().position(|a| a == "--refuse") { Some(i) => { args.remove(i); true } None => false };
    let usage = "usage: upstream-export-check <KartSim dir> [--more <dir>]... --frames <keys.frames.json> [--track t] [--kart id] [--laps n] [--node-file f] [--node-log f] [--refuse]";
    let kartsim = PathBuf::from(args.first().ok_or(usage)?);
    let frames_path = PathBuf::from(frames_arg.ok_or(usage)?);

    let json: Value = serde_json::from_str(&read_text(&frames_path)?)?;
    let list = if json.is_array() { &json } else if json["frames"].is_array() { &json["frames"] } else { &json["inputs"] };
    let frames: Vec<Frame> = parse_frames(list)?;
    let track_id = track_arg.or_else(|| json["track"].as_str().map(str::to_owned)).ok_or("the track comes from --track or the file")?;
    let kart_id: u32 = match kart_arg { Some(k) => k.parse()?, None => json["vehicle"].as_u64().or(json["kart"].as_u64()).ok_or("the kart comes from --kart or the file")? as u32 };
    let laps: u32 = match laps_arg { Some(n) => n.parse()?, None => json["laps"].as_u64().ok_or("the lap count comes from --laps or the file")? as u32 };

    let node: Option<(String, Value)> = match &node_file { Some(f) => { let text = read_text(Path::new(f))?; let value = serde_json::from_str(&text)?; Some((text, value)) } None => None };
    let exported_at = node.as_ref().and_then(|(_, v)| v["exportedAt"].as_str().map(str::to_owned)).unwrap_or_else(iso_now);
    let source = frames_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();

    let track = Track::load_from(&kartsim, &track_id, &more)?;
    let course = Course::new(&track.route);
    let kart = VehicleConstants::load(Path::new("data/vehicles.json"), kart_id)?;
    println!("{track_id} kart {kart_id} laps {laps}: {} frames from {source}", frames.len());
    let clock = std::time::Instant::now();
    let result = export_upstream(&track, &course, &kart, &UpstreamRequest { track: &track_id, kart: kart_id, laps, frames: &frames, source: &source, exported_at: &exported_at });
    println!("exporter ran in {:.1} s", clock.elapsed().as_secs_f64());

    let mut tally = Tally::default();
    let log: Option<Vec<String>> = match &node_log { Some(f) => Some(read_text(Path::new(f))?.lines().map(|l| l.trim_end().to_owned()).collect()), None => None };
    let check_lines = |tally: &mut Tally, lines: &[String; 2]| {
        println!("{}\n{}", lines[0], lines[1]);
        if let Some(log) = &log { for (i, line) in lines.iter().enumerate() { tally.ok(&format!("Node's printed line {} is the Rust line", i + 1), log.contains(line), || format!("not in {}: {line}", node_log.as_deref().unwrap_or(""))); } }
    };

    match result {
        Err(UpstreamError::BoardDiffers(c)) => {
            check_lines(&mut tally, &c.lines());
            println!("refused: the board would {}", match c.board_finish_frame { None => format!("not finish ({})", c.board_reason), Some(f) => format!("finish at frame {f}, not {}", c.finish_frame) });
            tally.ok("the run is one the Node exporter refuses", refuse, || "the Rust exporter refused a run that was not expected to be refused".into());
            tally.ok("the board race did not finish at the tool's frame", c.board_finish_frame != Some(c.finish_frame), String::new);
        }
        Err(other) => { println!("error: {other}"); tally.ok("the exporter made a file or refused on the board's rules", false, || other.to_string()); }
        Ok(made) => {
            check_lines(&mut tally, &made.comparison.lines());
            println!("made {} ticks, {} edges, {:.0} KiB; taps {:?}", made.ticks, made.edges, made.json.len() as f64 / 1024.0, made.comparison.taps);
            tally.ok("the run is one the Node exporter writes", !refuse, || "the Rust exporter wrote a file for a run that was expected to be refused".into());
            if let Some((node_text, node_value)) = &node {
                let rust: Value = serde_json::from_str(&made.json)?;
                let pick = |v: &Value, path: &[&str]| path.iter().fold(v.clone(), |a, k| a[*k].clone());
                for (label, path) in [("booster taps", vec!["tas", "boosterTaps"]), ("tool-rules finish frame", vec!["tas", "finishFrame"]), ("board prediction (finish frame, reason)", vec!["tas", "boardPrediction"]),
                    ("frameSha256", vec!["tas", "frameSha256"]), ("the tapped frames", vec!["tas", "frames"]), ("race section", vec!["race"]), ("timing", vec!["timing"]), ("conversion", vec!["conversion"])] {
                    let (n, r) = (pick(node_value, &path), pick(&rust, &path));
                    tally.ok(label, n == r, || first_json_difference(&n, &r, &path.join(".")).unwrap_or_default());
                }
                let (nt, rt) = (node_value["ticks"].as_array().ok_or("ticks")?, rust["ticks"].as_array().ok_or("ticks")?);
                tally.ok(&format!("tick count ({})", nt.len()), nt.len() == rt.len(), || format!("{} in the Node file, {} in the Rust file", nt.len(), rt.len()));
                let count = |ticks: &[Value]| ticks.iter().map(|t| t["edges"].as_array().map_or(0, Vec::len)).sum::<usize>();
                tally.ok(&format!("edge count ({})", count(nt)), count(nt) == count(rt), || format!("{} in the Node file, {} in the Rust file", count(nt), count(rt)));
                let first = nt.iter().zip(rt).position(|(a, b)| a["edges"] != b["edges"]);
                tally.ok("every tick's edges, in order", first.is_none() && nt.len() == rt.len(), || match first {
                    Some(i) => format!("first difference at tick {i}: Node {}, Rust {}", nt[i]["edges"], rt[i]["edges"]),
                    None => "the tick lists differ in length".into(),
                });
                let first_tick = nt.iter().zip(rt).position(|(a, b)| a != b);
                tally.ok("every tick (edges, keys, time)", first_tick.is_none(), || format!("first difference at tick {first_tick:?}"));
                tally.ok("the whole file byte for byte (exportedAt taken from the Node file)", *node_text == made.json, || {
                    first_json_difference(node_value, &rust, "").unwrap_or_else(|| "the same values in another order or spelling".into())
                });
            } else if !refuse { println!("(no --node-file: the file was not compared)"); }
        }
    }
    println!("{} checks, {} failures", tally.checks, tally.failures);
    if tally.failures > 0 { std::process::exit(1); }
    Ok(())
}
