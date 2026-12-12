//! world/moving-track-surface.ts for the roads that never move (issue #36). The game runs every road tagged `movable=true` as a
//! MovingTrackSurface over its node's scene matrix; the tool's physics admits the ones that provably never move (resources/route.rs
//! `still_road`, tools/kart-tracks.mjs `settleStillRoads`) and runs them the same way: vertices from the node's scene matrix in f64 and then
//! float32 as the surface does, normals recomputed, zero surface velocity, rebased once. The matrices never change, so the game's per-frame
//! `update` would publish the same values again and is not ported (tools/kart-tracks.mjs `trackWorld` does not run it either).
//! The surface answers after the static one in `collision_routing.rs`: a nearer or equal fraction wins over the static road, and a tie
//! inside the surface goes to the LATER triangle (`fraction > bestFraction` continues), as in the static surface and unlike the obstacles'.
use super::moving_obstacles::{base_transform, compose_matrix, multiply};
use super::num::fr;
use super::obstacle_surface::ray_triangle_fraction;
use super::state::{Obb, V3};
use super::track::{triangle_centroid, triangle_intersects_oriented_box, Overlap, RayHit};
use crate::math::hypot3;
use crate::resources::route::{StillRoadTriangle, P};
use crate::resources::track_file::Node;
use std::collections::HashMap;
use std::sync::Arc;

/// One triangle as the rebased surface holds it. Its surface velocity is zero and its vertices are never updated.
pub struct MovingTriangle { pub a: V3, pub b: V3, pub c: V3, pub normal: V3, pub auxiliary_direction: V3, pub descriptor: usize }

pub struct MovingTrackSurface { pub triangles: Vec<MovingTriangle> }

const IDENTITY: [f64; 16] = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0];

/// kart-tracks.mjs `sceneWorldMatrix`: the world matrix the game's scene gives a model node (track-scene-assembly.js buildNode),
/// the identity times each local matrix down the lineage, in f64.
fn scene_world_matrix(lineage: &[Arc<Node>]) -> [f64; 16] {
    lineage.iter().fold(IDENTITY, |world, node| multiply(&world, &compose_matrix(&base_transform(node))))
}

fn v(p: P) -> V3 { V3::new(p.x as f64, p.y as f64, p.z as f64) }

/// moving-track-surface.ts `transformClientVertex`: a local vertex through the matrix with the float32 rounding of each product and sum,
/// from the model's axes to the world's (x, z, -y).
fn transform_client_vertex(point: [f32; 3], m: &[f64; 16]) -> V3 {
    let p = point.map(f64::from);
    let coordinate = |a: f64, x: f64, b: f64, y: f64, c: f64, z: f64| fr(fr(fr(a * x) + fr(b * y)) + fr(c * z));
    let x = fr(coordinate(m[0], p[0], m[4], p[1], m[8], p[2]) + m[12]);
    let y = fr(coordinate(m[1], p[0], m[5], p[1], m[9], p[2]) + m[13]);
    let z = fr(coordinate(m[2], p[0], m[6], p[1], m[10], p[2]) + m[14]);
    V3::new(x, z, fr(-y))
}

fn subtract(a: V3, b: V3) -> V3 { V3::new(fr(a.x - b.x), fr(a.y - b.y), fr(a.z - b.z)) }

/// `crossInClientCoordinates`.
fn cross_in_client_coordinates(a: V3, b: V3) -> V3 {
    let (ax, ay, az) = (a.x, fr(-a.z), a.y);
    let (bx, by, bz) = (b.x, fr(-b.z), b.y);
    let x = fr(fr(ay * bz) - fr(az * by));
    let y = fr(fr(az * bx) - fr(ax * bz));
    let z = fr(fr(ax * by) - fr(ay * bx));
    V3::new(x, z, fr(-y))
}

impl MovingTrackSurface {
    /// The constructor and `rebase()` of a surface over `still`'s triangles (`descriptors[i]` is triangle i's index in the track's descriptor
    /// table). A node reached by two meshes gets the later triangle's scene matrix for all its triangles, as the JS `Map` of node to matrix.
    pub fn rebased(still: &[StillRoadTriangle], descriptors: &[usize]) -> MovingTrackSurface {
        let mut matrices: HashMap<*const Node, [f64; 16]> = HashMap::new();
        for t in still {
            let mesh = t.lineage.last().expect("a mesh");
            matrices.insert(Arc::as_ptr(mesh), scene_world_matrix(&t.lineage));
        }
        let triangles = still.iter().zip(descriptors).map(|(t, &descriptor)| {
            let mesh = t.lineage.last().expect("a mesh");
            let matrix = &matrices[&Arc::as_ptr(mesh)];
            let positions = mesh.vertex_data.as_ref().and_then(|d| d.positions.as_ref()).expect("a road mesh has vertices");
            let [a, b, c] = t.local_indices.map(|i| transform_client_vertex(positions[i], matrix));
            // publishVertices: the normal from the new vertices, kept from the extraction when they are degenerate.
            let cross = cross_in_client_coordinates(subtract(b, a), subtract(c, a));
            let length = fr(hypot3(cross.x, cross.y, cross.z));
            let normal = if length > 0.0 {
                let inverse = fr(1.0 / length);
                V3::new(fr(cross.x * inverse), fr(cross.y * inverse), fr(cross.z * inverse))
            } else { v(t.triangle.normal) };
            MovingTriangle { a, b, c, normal, auxiliary_direction: v(t.triangle.auxiliary_direction), descriptor }
        }).collect();
        MovingTrackSurface { triangles }
    }

    /// `queryBest`: the nearest fraction along the movement (Infinity: none) and its triangle; the later of equal fractions wins.
    pub fn query_best(&self, origin: V3, movement: V3, include_walls: bool) -> (f64, Option<usize>) {
        let (mut best, mut at) = (f64::INFINITY, None);
        for (i, t) in self.triangles.iter().enumerate() {
            if !include_walls && t.normal.y.abs() < 0.6499999761581421 { continue; }
            let Some(fraction) = ray_triangle_fraction(t.a, t.b, t.c, origin, movement) else { continue };
            if fraction > best { continue; }
            best = fraction;
            at = Some(i);
        }
        (best, at)
    }

    /// `buildHit` of `query_best`'s answer.
    pub fn build_hit(&self, origin: V3, movement: V3, fraction: f64, at: Option<usize>) -> RayHit {
        let t = &self.triangles[at.expect("MovingTrackSurface.buildHit needs a best triangle")];
        RayHit {
            point: V3::new(fr(origin.x + fr(movement.x * fraction)), fr(origin.y + fr(movement.y * fraction)), fr(origin.z + fr(movement.z * fraction))),
            normal: t.normal,
            fraction,
            descriptor: Some(t.descriptor),
            auxiliary_direction: t.auxiliary_direction,
            surface_velocity: V3::ZERO,
            obstacle: false,
        }
    }

    /// `queryObb` with the world's p3553 box test, which the surface asks of every triangle (no grid): the overlaps in triangle order, appended to `out`.
    pub fn query_obb(&self, obb: &Obb, out: &mut Vec<Overlap>) {
        for t in &self.triangles {
            if !triangle_intersects_oriented_box([t.a, t.b, t.c], obb) { continue; }
            out.push(Overlap { point: triangle_centroid([t.a, t.b, t.c]), normal: t.normal, descriptor: t.descriptor });
        }
    }
}
