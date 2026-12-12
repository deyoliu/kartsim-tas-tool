//! world/obstacle-surface.ts: the collision surface the moving obstacles give the kart (issue #34). The game builds one `ObstacleSurface`
//! per step from the triangles of the animators `registerWorldObstaclePair` picked; here the surface is the list of those animators
//! (`ObstacleWorld.surface`) and its triangles are the animators' current ones, which nothing changes between the commit and the next
//! kart update (the animators update after it). Arithmetic is the original's token by token (`fr` is `Math.fround`).
//! Unlike the static surface, the FIRST of equal fractions wins here (`fraction >= bestFraction` continues).
use super::moving_obstacle::{ObstacleTriangle, Press};
use super::moving_obstacles::{ObstacleSet, ObstacleWorld};
use super::num::fr;
use super::state::{Obb, V3};
use super::track::{triangle_centroid, triangle_intersects_oriented_box, RayHit};

/// `ObstacleOverlap`: one triangle the kart's box overlaps, as `resolveVehicleObstacleCollisions` reads it (`velFactor` and `pressMode` are the animator's).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ObstacleOverlap { pub point: V3, pub normal: V3, pub motion: V3, pub vel_factor: f64, pub press: Option<Press> }

/// `queryBest`'s answer: the animator and its triangle that gave the fraction.
pub type BestTriangle = (usize, usize);

const PARALLEL_EPSILON: f64 = 0.0001_f32 as f64;

/// `rayTriangleFraction`: the released triangle ray test, with the float32 rounding at each stage.
pub fn ray_triangle_fraction(a: V3, b: V3, c: V3, origin: V3, movement: V3) -> Option<f64> {
    let (abx, aby, abz) = (fr(b.x - a.x), fr(b.y - a.y), fr(b.z - a.z));
    let (acx, acy, acz) = (fr(c.x - a.x), fr(c.y - a.y), fr(c.z - a.z));
    let px = fr(fr(movement.y * acz) - fr(movement.z * acy));
    let py = fr(fr(movement.z * acx) - fr(movement.x * acz));
    let pz = fr(fr(movement.x * acy) - fr(movement.y * acx));
    let determinant = fr(fr(fr(abx * px) + fr(aby * py)) + fr(abz * pz));
    if determinant > -PARALLEL_EPSILON && determinant < PARALLEL_EPSILON { return None; }
    let inverse = fr(1.0 / determinant);
    let (ox, oy, oz) = (fr(origin.x - a.x), fr(origin.y - a.y), fr(origin.z - a.z));
    let u = fr(fr(fr(fr(ox * px) + fr(oy * py)) + fr(oz * pz)) * inverse);
    if u < 0.0 || u > 1.0 { return None; }
    let cx = fr(fr(oy * abz) - fr(oz * aby));
    let cy = fr(fr(oz * abx) - fr(ox * abz));
    let cz = fr(fr(ox * aby) - fr(oy * abx));
    let v = fr(fr(fr(fr(movement.x * cx) + fr(movement.y * cy)) + fr(movement.z * cz)) * inverse);
    if v < 0.0 || fr(u + v) > 1.0 { return None; }
    let fraction = fr(fr(fr(fr(acx * cx) + fr(acy * cy)) + fr(acz * cz)) * inverse);
    if fraction >= 0.0 && fraction <= 1.0 { Some(fraction) } else { None }
}

impl ObstacleWorld {
    /// The surface's triangles in order: the registered animators' current triangles, each with its animator index.
    fn surface_triangles(&self) -> impl Iterator<Item = (usize, usize, &ObstacleTriangle)> {
        let list: &[u32] = self.surface.as_deref().unwrap_or(&[]);
        list.iter().flat_map(move |&a| self.animators[a as usize].triangles.iter().enumerate().map(move |(i, t)| (a as usize, i, t)))
    }

    /// `ObstacleSurface.queryBest`: the nearest fraction along the movement (Infinity: none) and its triangle.
    pub fn query_best(&self, origin: V3, movement: V3, include_walls: bool) -> (f64, Option<BestTriangle>) {
        let (mut best, mut at) = (f64::INFINITY, None);
        for (a, i, t) in self.surface_triangles() {
            if !include_walls && t.normal.y.abs() < 0.6499999761581421 { continue; }
            let Some(fraction) = ray_triangle_fraction(t.a, t.b, t.c, origin, movement) else { continue };
            if fraction >= best { continue; }
            best = fraction;
            at = Some((a, i));
        }
        (best, at)
    }

    /// `ObstacleSurface.buildHit`: the hit on the triangle `queryBest` found; the surface velocity is the triangle's motion.
    pub fn build_hit(&self, origin: V3, movement: V3, fraction: f64, at: Option<BestTriangle>) -> RayHit {
        let (a, i) = at.expect("ObstacleSurface.buildHit needs a best triangle");
        let t = &self.animators[a].triangles[i];
        RayHit {
            point: V3::new(fr(origin.x + fr(movement.x * fraction)), fr(origin.y + fr(movement.y * fraction)), fr(origin.z + fr(movement.z * fraction))),
            normal: t.normal,
            fraction,
            descriptor: None,
            auxiliary_direction: V3::new(0.0, 1.0, 0.0),
            surface_velocity: t.motion,
            obstacle: true,
        }
    }

    /// `ObstacleSurface.queryObb` with the world's p3553 box test: the triangles the box overlaps, in surface order.
    pub fn query_obb(&self, set: &ObstacleSet, obb: &Obb) -> Vec<ObstacleOverlap> {
        let mut matches = Vec::new();
        for (a, _, t) in self.surface_triangles() {
            if !triangle_intersects_oriented_box([t.a, t.b, t.c], obb) { continue; }
            let def = &set.animators[a];
            matches.push(ObstacleOverlap { point: triangle_centroid([t.a, t.b, t.c]), normal: t.normal, motion: t.motion, vel_factor: def.vel_factor, press: def.press });
        }
        matches
    }
}
