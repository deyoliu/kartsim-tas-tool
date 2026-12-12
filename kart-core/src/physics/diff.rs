//! Field-by-field comparison of two JSON states: numbers by their f64 bits, so -0 and 0 differ as they do in JS.
//! A missing key equals null (KartSim creates some fields on first use; the dump writes undefined as null).
use serde_json::Value;

/// Paths where `a` and `b` differ, with both values; at most `limit` of them.
pub fn differences(a: &Value, b: &Value, limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    walk(a, b, &mut String::new(), &mut out, limit);
    out
}

fn walk(a: &Value, b: &Value, path: &mut String, out: &mut Vec<String>, limit: usize) {
    if out.len() >= limit { return; }
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            let (x, y) = (x.as_f64().unwrap(), y.as_f64().unwrap());
            if x.to_bits() != y.to_bits() { out.push(format!("{path}: {x:e} vs {y:e}")); }
        }
        (Value::Object(x), Value::Object(y)) => {
            for (k, v) in x {
                let len = path.len();
                path.push('.'); path.push_str(k);
                match y.get(k) { Some(w) => walk(v, w, path, out, limit), None if v.is_null() => {}, None => out.push(format!("{path}: only in the first")) }
                path.truncate(len);
            }
            for (k, _) in y.iter().filter(|(k, v)| !x.contains_key(*k) && !v.is_null()) { out.push(format!("{path}.{k}: only in the second")); }
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
            for (i, (v, w)) in x.iter().zip(y).enumerate() {
                let len = path.len();
                path.push_str(&format!("[{i}]"));
                walk(v, w, path, out, limit);
                path.truncate(len);
            }
        }
        _ => if a != b { out.push(format!("{path}: {a} vs {b}")); },
    }
}
