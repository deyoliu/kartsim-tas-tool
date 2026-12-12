//! JS number semantics the port relies on. Values stay f64 like JS numbers; `fr` is Math.fround.
pub use crate::math::{max, min, round};

/// Math.fround: round to the nearest f32 (ties to even), as f64.
#[inline(always)]
pub fn fr(x: f64) -> f64 { x as f32 as f64 }

/// Math.trunc.
#[inline(always)]
pub fn trunc(x: f64) -> f64 { x.trunc() }

/// Math.min / Math.max over three values, folded left like the JS calls.
pub fn min3(a: f64, b: f64, c: f64) -> f64 { min(min(a, b), c) }
pub fn max3(a: f64, b: f64, c: f64) -> f64 { max(max(a, b), c) }
