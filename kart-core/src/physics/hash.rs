//! The race state hash of kart-core/tools/race-state.mjs stateHash: SHA-256 of a canonical encoding of the state's
//! JSON (object keys sorted, null entries left out, numbers as their f64 bits), so equal hashes mean every value is
//! bit-identical.
use serde_json::Value;
use sha2::{Digest, Sha256};

fn str(out: &mut Vec<u8>, s: &str) {
    out.push(b's');
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

fn encode(out: &mut Vec<u8>, x: &Value) {
    match x {
        Value::Null => out.push(b'z'),
        Value::Bool(b) => out.push(if *b { b't' } else { b'f' }),
        Value::Number(n) => {
            out.push(b'n');
            out.extend_from_slice(&n.as_f64().expect("a JSON number").to_le_bytes());
        }
        Value::String(s) => str(out, s),
        Value::Array(a) => {
            out.push(b'a');
            out.extend_from_slice(&(a.len() as u32).to_le_bytes());
            for y in a { encode(out, y); }
        }
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.iter().filter(|(_, v)| !v.is_null()).map(|(k, _)| k).collect();
            keys.sort();
            out.push(b'o');
            out.extend_from_slice(&(keys.len() as u32).to_le_bytes());
            for k in keys { str(out, k); encode(out, &o[k]); }
        }
    }
}

pub fn state_hash(x: &Value) -> String {
    let mut out = Vec::with_capacity(1 << 16);
    encode(&mut out, x);
    format!("{:x}", Sha256::digest(&out))
}
