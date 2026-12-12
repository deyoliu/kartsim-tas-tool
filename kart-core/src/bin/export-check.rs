//! The Rust export (kart_core::tas::export, text, ksv) against tools/tas-export.mjs exportRace, on the files of
//! kart-core/tools/export-dump.mjs (issue #8 P3a).
//! Usage (from kart-core/): export-check <KartSim dir> <export dir, default data/export>
//! Per case it compares: the env poses (every number), the corridor probes, the .txt and .frames.json bytes, the .ksv's
//! uncompressed body bytes, the verify object (all but ksv.bytes), and the decoded recording of both the JS and the Rust
//! .ksv file (the Rust decoder against the JS one, then the Rust file against the JS recording). Then the text module's
//! format and parse cases. The Rust files are written to <export dir>/rust/ for tools/export-verify-js.mjs, which reads
//! them back with KartSim's own decoder.
use kart_core::physics::{diff::differences, race::Course, state::V3, track::Track, tuning::VehicleConstants};
use kart_core::tas::export::{corridor, export_race, fresh_race_observed, ExportRequest};
use kart_core::tas::ksv;
use kart_core::tas::session::Frame;
use kart_core::tas::text::{format_inputs, parse_inputs, Meta};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Tally { checks: usize, failures: usize }

impl Tally {
    fn ok(&mut self, label: &str, good: bool, detail: impl FnOnce() -> String) {
        self.checks += 1;
        if !good { self.failures += 1; eprintln!("FAIL {label}: {}", detail()); }
    }
    fn same(&mut self, label: &str, expected: &Value, got: &Value) {
        let diffs = differences(expected, got, 6);
        self.ok(label, diffs.is_empty(), || diffs.join("\n    "));
    }
}

fn frames_of(value: &Value) -> Res<Vec<Frame>> { Ok(serde_json::from_value(value.clone())?) }

/// -0 and 0 print alike in JSON, so poses are compared as numbers, not as bits.
fn poses_equal(expected: &Value, got: &[[f64; 9]]) -> Option<String> {
    let rows = expected.as_array()?;
    if rows.len() != got.len() { return Some(format!("{} poses vs {}", rows.len(), got.len())); }
    for (i, (row, pose)) in rows.iter().zip(got).enumerate() {
        for (j, v) in row.as_array()?.iter().enumerate() {
            let e = v.as_f64()?;
            if e != pose[j] { return Some(format!("pose {i}[{j}]: {e:e} vs {:e}", pose[j])); }
        }
    }
    None
}

fn main() -> Res<()> {
    let args: Vec<String> = std::env::args().collect();
    let kartsim = Path::new(args.get(1).ok_or("usage: export-check <KartSim dir> [export dir]")?);
    let export = Path::new(args.get(2).map_or("data/export", |s| s.as_str()));
    let (golden, js, rust) = (export.join("golden"), export.join("js"), export.join("rust"));
    let _ = std::fs::remove_dir_all(&rust);
    let mut tally = Tally::default();
    let mut tracks: HashMap<String, (Track, Course)> = HashMap::new();

    let mut files: Vec<_> = std::fs::read_dir(&golden)?.filter_map(|e| e.ok()).map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json") && p.file_stem().is_some_and(|s| s != "text-cases")).collect();
    files.sort();
    for file in &files {
        let case: Value = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(file)?))?;
        let label = case["name"].as_str().ok_or("name")?.to_owned();
        let track_id = case["track"].as_str().ok_or("track")?;
        let vehicle = case["vehicle"].as_u64().ok_or("vehicle")? as u32;
        let laps = case["laps"].as_f64().ok_or("laps")?;
        let inputs = frames_of(&case["inputs"])?;
        if !tracks.contains_key(track_id) {
            let track = Track::load(kartsim, track_id)?;
            let course = Course::new(&track.route);
            tracks.insert(track_id.to_owned(), (track, course));
        }
        let (track, course) = &tracks[track_id];
        let kart = VehicleConstants::load(Path::new("data/vehicles.json"), vehicle)?;

        // The race: poses and corridor probes, frame by frame.
        let offsets = case["offsets"].as_array().ok_or("offsets")?;
        let probes: HashMap<u64, &Value> = case["probes"].as_array().ok_or("probes")?.iter().filter_map(|r| Some((r["frame"].as_u64()?, &r["probe"]))).collect();
        let (mut lateral_bad, mut off_bad, mut probed, mut offs) = (0, 0, 0, 0);
        let clock = Instant::now();
        let (result, poses) = fresh_race_observed(track, course, &kart, laps, &inputs, |n, race| {
            let Some(expected) = probes.get(&(n as u64)) else { return };
            let home = race.sim.v.body.position;
            for (k, o) in offsets.iter().enumerate() {
                let o: Vec<f64> = o.as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
                let p = V3::new(home.x + o[0], home.y + o[1], home.z + o[2]);
                let (lateral, off) = corridor(&race.sim.track.route, race.s.route.section, p);
                probed += 1;
                offs += off as usize;
                if lateral.to_bits() != expected[k][0].as_f64().unwrap().to_bits() { lateral_bad += 1; }
                if Some(off) != expected[k][1].as_bool() { off_bad += 1; }
            }
        })?;
        let race_ms = clock.elapsed().as_secs_f64() * 1000.0;
        tally.ok(&format!("{label} poses"), poses_equal(&case["poses"], &poses).is_none(), || poses_equal(&case["poses"], &poses).unwrap_or_default());
        tally.ok(&format!("{label} corridor probes"), lateral_bad == 0 && off_bad == 0 && probed > 0,
            || format!("{lateral_bad} lateral values and {off_bad} off-track flags differ of {probed}"));

        // The export itself.
        let name = case["name"].as_str();
        let clock = Instant::now();
        let exported = export_race(track, course, &kart, &ExportRequest { track: track_id, vehicle, laps, inputs: &inputs, name, player: "TAS", dir: &rust })?;
        let export_ms = clock.elapsed().as_secs_f64() * 1000.0;
        let basename = |p: &Path| p.file_name().unwrap().to_string_lossy().into_owned();
        let got_files = json!({ "text": basename(&exported.files.text), "frames": basename(&exported.files.frames), "ksv": basename(&exported.files.ksv) });
        tally.same(&format!("{label} file names"), &case["files"], &got_files);
        let (js_text, js_frames, js_ksv) = (js.join(case["files"]["text"].as_str().unwrap()), js.join(case["files"]["frames"].as_str().unwrap()), js.join(case["files"]["ksv"].as_str().unwrap()));
        tally.ok(&format!("{label} .txt bytes"), std::fs::read(&js_text)? == std::fs::read(&exported.files.text)?, || "the text files differ".into());
        tally.ok(&format!("{label} .frames.json bytes"), std::fs::read(&js_frames)? == std::fs::read(&exported.files.frames)?, || "the frames.json files differ".into());
        let want_body = std::fs::read(golden.join(format!("{}.body.bin", file.file_stem().unwrap().to_string_lossy())))?;
        let rust_ksv = std::fs::read(&exported.files.ksv)?;
        let got_body = ksv::body_of_file(&rust_ksv)?;
        tally.ok(&format!("{label} .ksv body bytes"), got_body == want_body, || {
            let at = got_body.iter().zip(&want_body).position(|(a, b)| a != b);
            format!("{} bytes vs {}, first difference at {at:?}", got_body.len(), want_body.len())
        });
        tally.ok(&format!("{label} JS .ksv body is the golden body"), ksv::body_of_file(&std::fs::read(&js_ksv)?)? == want_body, || "golden body differs from the JS file".into());
        let mut want = case["verify"].clone();
        let mut got = serde_json::to_value(&exported.verify)?;
        want["ksv"].as_object_mut().unwrap().remove("bytes");
        got["ksv"].as_object_mut().unwrap().remove("bytes");
        tally.same(&format!("{label} verify"), &want, &got);
        // The decoders: Rust on the JS file, Rust on its own file, both against the JS decoder's recording.
        let js_bytes = std::fs::read(&js_ksv)?;
        tally.same(&format!("{label} Rust decode of the JS .ksv"), &case["recording"], &serde_json::to_value(ksv::decode_file(&js_bytes, 1500.0)?)?);
        tally.same(&format!("{label} Rust decode of the Rust .ksv"), &case["recording"], &serde_json::to_value(ksv::decode_file(&rust_ksv, 1500.0)?)?);
        println!("{label}: {} in {} frames, ksv {} bytes (JS {}), Rust race {race_ms:.0} ms, export {export_ms:.0} ms, {probed} probes of which {offs} off track",
            result.reason, result.frames, rust_ksv.len(), js_bytes.len());
    }

    // tas-text.
    let text: Value = serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(golden.join("text-cases.json"))?))?;
    let meta_value = |m: &std::collections::BTreeMap<String, Meta>| Value::Object(m.iter().map(|(k, v)| (k.clone(), match v { Meta::Number(n) => json!(n), Meta::Text(t) => json!(t) })).collect());
    for (i, c) in text["formatCases"].as_array().ok_or("formatCases")?.iter().enumerate() {
        let inputs = frames_of(&c["inputs"])?;
        let meta: Vec<(&str, String)> = c["meta"].as_array().unwrap().iter().map(|p| (p[0].as_str().unwrap(), match &p[1] { Value::String(s) => s.clone(), v => v.to_string() })).collect();
        let formatted = format_inputs(&inputs, &meta);
        tally.ok(&format!("format case {i}"), Some(formatted.as_str()) == c["text"].as_str(), || format!("{formatted:?}"));
        match parse_inputs(&formatted) {
            Ok((back, meta)) => {
                tally.same(&format!("parse of format case {i}: inputs"), &c["parsed"]["inputs"], &json!(back));
                tally.same(&format!("parse of format case {i}: meta"), &c["parsed"]["meta"], &meta_value(&meta));
            }
            Err(e) => tally.ok(&format!("parse of format case {i}"), false, || e),
        }
    }
    for (i, c) in text["parseCases"].as_array().ok_or("parseCases")?.iter().enumerate() {
        let got = parse_inputs(c["text"].as_str().unwrap());
        match (c.get("error"), got) {
            (Some(e), Err(g)) => tally.ok(&format!("parse case {i} error"), e.as_str() == Some(g.as_str()), || format!("{e} vs {g}")),
            (Some(e), Ok(_)) => tally.ok(&format!("parse case {i}"), false, || format!("expected error {e}, got inputs")),
            (None, Err(g)) => tally.ok(&format!("parse case {i}"), false, || format!("expected inputs, got error {g}")),
            (None, Ok((inputs, meta))) => {
                tally.same(&format!("parse case {i} inputs"), &c["inputs"], &json!(inputs));
                tally.same(&format!("parse case {i} meta"), &c["meta"], &meta_value(&meta));
            }
        }
    }
    println!("{} checks, {} failed", tally.checks, tally.failures);
    if tally.failures > 0 { return Err(format!("{} checks failed", tally.failures).into()); }
    Ok(())
}
