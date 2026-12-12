//! Checks kart_core::math against the JS results written by
//! kart-core/tools/gen-math-cases.mjs. Each <dir>/<name>.bin holds f64
//! records [args..., js_result]; a record fails when the Rust result has
//! different bits (any NaN matches any NaN). Exits 1 on any mismatch.
//!
//! cargo run --release --bin math-check -- [dir]   (default: data/cases)
//! cargo run --release --bin math-check -- [dir] --std
//!   Negative control: checks Rust std (platform libm) versions instead, which
//!   must show mismatches, or the harness is not able to fail.

use kart_core::math;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

type Case = (&'static str, usize, fn(&[f64]) -> f64);

const CASES: &[Case] = &[
    ("sin", 1, |a| math::sin(a[0])),
    ("cos", 1, |a| math::cos(a[0])),
    ("tan", 1, |a| math::tan(a[0])),
    ("exp", 1, |a| math::exp(a[0])),
    ("expm1", 1, |a| math::expm1(a[0])),
    ("tanh", 1, |a| math::tanh(a[0])),
    ("atan", 1, |a| math::atan(a[0])),
    ("acos", 1, |a| math::acos(a[0])),
    ("atan2", 2, |a| math::atan2(a[0], a[1])),
    ("hypot1", 1, |a| math::hypot(a)),
    ("hypot2", 2, |a| math::hypot2(a[0], a[1])),
    ("hypot3", 3, |a| math::hypot3(a[0], a[1], a[2])),
    ("hypot4", 4, |a| math::hypot(a)),
    ("hypot5", 5, |a| math::hypot(a)),
    ("max", 2, |a| math::max(a[0], a[1])),
    ("min", 2, |a| math::min(a[0], a[1])),
    ("round", 1, |a| math::round(a[0])),
    ("floor", 1, |a| a[0].floor()),
    ("ceil", 1, |a| a[0].ceil()),
    ("trunc", 1, |a| a[0].trunc()),
    ("sqrt", 1, |a| a[0].sqrt()),
    ("fround", 1, |a| math::fround(a[0])),
    ("toInt32", 1, |a| math::to_int32(a[0]) as f64),
    ("toUint32", 1, |a| math::to_uint32(a[0]) as f64),
    ("imul", 2, |a| math::imul(a[0], a[1]) as f64),
];

const STD_CASES: &[Case] = &[
    ("sin", 1, |a| a[0].sin()),
    ("cos", 1, |a| a[0].cos()),
    ("tan", 1, |a| a[0].tan()),
    ("exp", 1, |a| a[0].exp()),
    ("atan", 1, |a| a[0].atan()),
    ("acos", 1, |a| a[0].acos()),
    ("atan2", 2, |a| a[0].atan2(a[1])),
    ("hypot2", 2, |a| a[0].hypot(a[1])),
    ("hypot3", 3, |a| a[0].hypot(a[1]).hypot(a[2])),
    ("max", 2, |a| a[0].max(a[1])),
    ("min", 2, |a| a[0].min(a[1])),
    ("round", 1, |a| a[0].round()),
    ("toInt32", 1, |a| (a[0] as i32) as f64),
    ("toUint32", 1, |a| (a[0] as u32) as f64),
];

fn same(a: f64, b: f64) -> bool {
    (a.is_nan() && b.is_nan()) || a.to_bits() == b.to_bits()
}

struct Outcome {
    records: u64,
    mismatches: u64,
    compute: Duration,
    examples: Vec<String>,
}

fn check(path: &Path, arity: usize, f: fn(&[f64]) -> f64) -> std::io::Result<Outcome> {
    let width = arity + 1;
    let mut reader = BufReader::with_capacity(1 << 22, File::open(path)?);
    let mut bytes = vec![0u8; (1 << 16) * width * 8];
    let mut values = vec![0f64; (1 << 16) * width];
    let mut results = vec![0f64; 1 << 16];
    let mut out = Outcome { records: 0, mismatches: 0, compute: Duration::ZERO, examples: vec![] };
    loop {
        let mut filled = 0;
        while filled < bytes.len() {
            let n = reader.read(&mut bytes[filled..])?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            break;
        }
        assert_eq!(filled % (width * 8), 0, "{}: truncated record", path.display());
        let count = filled / (width * 8);
        for (v, chunk) in values.iter_mut().zip(bytes[..filled].chunks_exact(8)) {
            *v = f64::from_le_bytes(chunk.try_into().unwrap());
        }
        let start = Instant::now();
        for i in 0..count {
            results[i] = f(&values[i * width..i * width + arity]);
        }
        out.compute += start.elapsed();
        for i in 0..count {
            let record = &values[i * width..(i + 1) * width];
            let expected = record[arity];
            if !same(results[i], expected) {
                out.mismatches += 1;
                if out.examples.len() < 5 {
                    let args: Vec<String> =
                        record[..arity].iter().map(|x| format!("{:e} ({:#018x})", x, x.to_bits())).collect();
                    out.examples.push(format!(
                        "    args [{}] js {:e} ({:#018x}) rust {:e} ({:#018x})",
                        args.join(", "),
                        expected,
                        expected.to_bits(),
                        results[i],
                        results[i].to_bits()
                    ));
                }
            }
        }
        out.records += count as u64;
    }
    Ok(out)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let control = args.iter().any(|a| a == "--std");
    let dir: PathBuf = args.iter().find(|a| !a.starts_with("--")).map(PathBuf::from).unwrap_or_else(|| "data/cases".into());
    let cases = if control { STD_CASES } else { CASES };
    let mut failed = false;
    let mut checked = 0;
    println!("{:<9} {:>11} {:>10} {:>12}", "function", "inputs", "mismatch", "rust ns/call");
    for &(name, arity, f) in cases {
        let path = dir.join(format!("{name}.bin"));
        if !path.exists() {
            continue;
        }
        let out = check(&path, arity, f).expect("read case file");
        checked += 1;
        failed |= out.mismatches > 0;
        let ns = out.compute.as_nanos() as f64 / out.records.max(1) as f64;
        println!("{:<9} {:>11} {:>10} {:>12.1}", name, out.records, out.mismatches, ns);
        for line in &out.examples {
            println!("{line}");
        }
    }
    if checked == 0 {
        eprintln!("no case files in {}", dir.display());
        std::process::exit(2);
    }
    println!("{}", if failed { "FAIL" } else { "PASS: 0 mismatches" });
    std::process::exit(if failed { 1 } else { 0 });
}
