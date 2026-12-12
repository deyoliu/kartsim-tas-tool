//! Vector helpers shared by several KartSim files, each with KartSim's own rounding.
use super::num::fr;
use super::state::V3;

/// x*x + z*z + y*y in f32 steps, the order KartSim's road-space dot products use.
pub fn road_dot(a: V3, b: V3) -> f64 { fr(fr(fr(a.x * b.x) + fr(a.z * b.z)) + fr(a.y * b.y)) }
pub fn scaled(a: V3, k: f64) -> V3 { V3::new(fr(a.x * k), fr(a.y * k), fr(a.z * k)) }
pub fn sum(a: V3, b: V3) -> V3 { V3::new(fr(a.x + b.x), fr(a.y + b.y), fr(a.z + b.z)) }
pub fn diff(a: V3, b: V3) -> V3 { V3::new(fr(a.x - b.x), fr(a.y - b.y), fr(a.z - b.z)) }
pub fn cross(l: V3, r: V3) -> V3 {
    V3::new(fr(fr(l.y * r.z) - fr(l.z * r.y)), fr(fr(l.z * r.x) - fr(l.x * r.z)), fr(fr(l.x * r.y) - fr(l.y * r.x)))
}
/// sqrt(x*x + z*z + y*y) in f32 steps.
pub fn road_length(a: V3) -> f64 { fr(road_dot(a, a).sqrt()) }
