//! The collision triangles and the race route of a track, from its parsed track.1s: KartSim's extractTrackRoute
//! (resources/track-model-admission.ts) with the options kart-ai-lab uses (strict, not reversed, road extent 2000,
//! consistentUvTangents off). Ports track-road-extraction.ts, track-road-descriptor.ts and track-course-graph.ts.
//! Every float step rounds to f32 where the original calls Math.fround; f32 arithmetic in Rust rounds the same way.
use super::rho::Error;
use super::track_file::{Movable, Node, Obj, Road, RoadFrame, RoadRecord, TrackContainer, Xml, V3};
use std::sync::Arc;

/// A world-space point (x, y up, z), as the physics uses it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct P { pub x: f32, pub y: f32, pub z: f32 }

/// Client (model) space to world space.
fn world(v: V3) -> P { P { x: v[0], y: v[2], z: -v[1] } }

/// The road declaration a triangle inherits: the texture's <property><road/> and the node that declared it.
pub struct RoadDescriptor { pub texture_name: Option<Arc<String>>, pub road: Xml, pub declared_at: Arc<Node> }

pub struct CollisionTriangle { pub a: P, pub b: P, pub c: P, pub normal: P, pub auxiliary_direction: P, pub descriptor: Arc<RoadDescriptor> }

/// A triangle of a road tagged `movable=true` that never moves (the JS `data.stillRoadTriangles`): the game runs it as a MovingTrackSurface
/// over its node's scene matrix, so it keeps what that surface rebuilds the vertices from: the mesh and its indices into the node's own
/// vertices (`origin.localIndices`, after the cull swap). `triangle` holds the extraction's float32 values, which only a degenerate
/// triangle's normal ever shows (physics/moving_track_surface.rs).
pub struct StillRoadTriangle {
    pub triangle: CollisionTriangle,
    pub local_indices: [usize; 3],
    /// The mesh's node and its ancestors, the scene root first and the mesh last (`origin.mesh` and its `parent` chain).
    pub lineage: Arc<[Arc<Node>]>,
}

pub struct Gate { pub triangles: Vec<[P; 3]>, pub normal: P, pub final_gate: bool, pub name: String }
#[derive(Clone)]
pub struct RouteFrame { pub position: P, pub forward: P, pub up: P }
pub struct Edge { pub gate: Arc<Gate>, pub section: usize }
pub struct Section { pub sequence_index: i64, pub frames: Vec<RouteFrame>, pub length: f32, pub surface: String, pub outgoing: Vec<Edge>, pub incoming: Vec<Edge> }

pub struct TrackRoute {
    pub container_name: String,
    pub collision_triangles: Vec<CollisionTriangle>,
    pub sections: Vec<Section>,
    pub first_section: usize,
    pub last_section: usize,
    pub start: RouteFrame,
    /// Every ToMovableObject of the track, in file order: the JS `track.movables`, what tools/moving-obstacles.mjs admits obstacles from.
    pub movables: Vec<Movable>,
    /// The roads tagged movable that provably never move (`settleStillRoads`), in extraction order; empty on most tracks.
    pub still_roads: Vec<StillRoadTriangle>,
}

fn sub(a: V3, b: V3) -> V3 { [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
fn add(a: V3, b: V3) -> V3 { [a[0] + b[0], a[1] + b[1], a[2] + b[2]] }
fn scale(a: V3, k: f32) -> V3 { [a[0] * k, a[1] * k, a[2] * k] }
fn cross(a: V3, b: V3) -> V3 { [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]] }
fn normalize(a: V3) -> V3 {
    let length = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
    if length != 0.0 { [a[0] / length, a[1] / length, a[2] / length] } else { [1.0, 1.0, 1.0] }
}
fn dot3(a: f32, x: f32, b: f32, y: f32, c: f32, z: f32) -> f32 { a * x + b * y + c * z }

/// Row-major 3x4 affine matrix.
type Matrix = [f32; 12];
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];

fn local_matrix(node: &Node) -> Matrix {
    let [r, u, f] = node.transform;
    let [sx, sy, sz] = node.scale;
    let p = node.position;
    [r[0] * sx, r[1] * sy, r[2] * sz, p[0], u[0] * sx, u[1] * sy, u[2] * sz, p[1], f[0] * sx, f[1] * sy, f[2] * sz, p[2]]
}

fn multiply(parent: &Matrix, local: &Matrix) -> Matrix {
    let mut m = [0.0; 12];
    for row in 0..3 {
        let o = row * 4;
        for col in 0..3 {
            m[o + col] = dot3(parent[o], local[col], parent[o + 1], local[4 + col], parent[o + 2], local[8 + col]);
        }
        m[o + 3] = dot3(parent[o], local[3], parent[o + 1], local[7], parent[o + 2], local[11]) + parent[o + 3];
    }
    m
}

fn transform(v: V3, m: &Matrix) -> V3 {
    [dot3(m[0], v[0], m[1], v[1], m[2], v[2]) + m[3], dot3(m[4], v[0], m[5], v[1], m[6], v[2]) + m[7], dot3(m[8], v[0], m[9], v[1], m[10], v[2]) + m[11]]
}

/// JS `text === "" || Number.isFinite(Number.parseFloat(text))`: parseFloat reads the longest numeric prefix.
fn valid_number_token(text: &str) -> bool {
    if text.is_empty() { return true; }
    let s = text.trim_start().as_bytes();
    let digits = |i: &mut usize| { let start = *i; while *i < s.len() && s[*i].is_ascii_digit() { *i += 1; } *i > start };
    let mut i = 0;
    if i < s.len() && (s[i] == b'+' || s[i] == b'-') { i += 1; }
    let mut mantissa = digits(&mut i);
    if i < s.len() && s[i] == b'.' { i += 1; mantissa |= digits(&mut i); }
    if !mantissa { return false; }
    if i < s.len() && (s[i] == b'e' || s[i] == b'E') {
        let mut j = i + 1;
        if j < s.len() && (s[j] == b'+' || s[j] == b'-') { j += 1; }
        if digits(&mut j) { i = j; }
    }
    std::str::from_utf8(&s[..i]).ok().and_then(|t| t.parse::<f64>().ok()).is_some_and(f64::is_finite)
}

/// UTF-16 code units, since the original slices and indexes JS strings.
fn units(s: &str) -> Vec<u16> { s.encode_utf16().collect() }
fn unit_slice(u: &[u16], from: usize, to: usize) -> String {
    String::from_utf16_lossy(&u[from.min(u.len())..to.min(u.len())])
}

/// track-road-descriptor.ts roadSurfaceIssue.
fn surface_issue(surface: &str) -> bool {
    const STANDALONE: [&str; 9] = ["bcharge", "bcharget", "dirt", "pit", "retire", "slip", "리셋", "점프", "촋"];
    const FAMILIES: [&str; 8] = ["BH", "MZ", "BS", "JM", "DJ", "DF", "MR", "HW"];
    if STANDALONE.contains(&surface) { return false; }
    let u = units(surface);
    let family = unit_slice(&u, 0, 2);
    if !FAMILIES.contains(&family.as_str()) { return true; }
    if family == "DJ" {
        let rest = unit_slice(&u, 2, u.len());
        let tokens: Vec<&str> = rest.split('/').collect();
        if tokens.len() < 3 || tokens[..3].iter().any(|t| !valid_number_token(t)) { return true; }
    }
    if (family == "BH" || family == "MZ") && u.get(4) == Some(&(b'.' as u16)) {
        let at: &[usize] = if family == "BH" { &[3, 7, 11, 15] } else { &[3, 7, 11] };
        if at.iter().any(|&i| !valid_number_token(&unit_slice(&u, i, i + 3))) { return true; }
    }
    false
}

/// track-road-descriptor.ts roadDescriptorIssue: descriptors with unproven fields cannot drive collision. `permit_movable` lets `movable=true` pass.
fn road_issue(road: &Xml, permit_movable: bool) -> bool {
    const SUPPORTED: [&str; 6] = ["alphaBias", "dust", "dustVel", "sound", "soung", "rail"];
    if !road.text.is_empty() || !road.children.is_empty() { return true; }
    let mut seen = std::collections::HashSet::new();
    for (name, value) in &road.attributes {
        if !seen.insert(name.as_str()) { return true; }
        if name == "surface" { if surface_issue(value) { return true; } }
        else if permit_movable && name == "movable" && value == "true" { continue; }
        else if !SUPPORTED.contains(&name.as_str()) { return true; }
    }
    false
}

/// track-road-descriptor.ts staticRoadIssue.
fn static_road_issue(road: &Xml) -> bool { road_issue(road, false) }

/// kart-tracks.mjs settleStillRoads' `still`: a road tagged movable whose descriptor is otherwise supported and whose nodes, up the whole
/// lineage, are plain geometry with no Vis, PRS or Path controller (slots 0 to 2), never moves: the official trainer's rule (bench/stationary-roads.ts).
fn still_road(road: &Xml, lineage: &[Arc<Node>]) -> bool {
    const STILL_NODES: [&str; 3] = ["Relement", "ReTriList", "ReTriStrip"];
    road.attributes.iter().any(|(name, value)| name == "movable" && value == "true") && !road_issue(road, true)
        && lineage.iter().all(|node| STILL_NODES.contains(&node.class) && node.slots[..3].iter().all(Option::is_none))
}

/// track-road-extraction.ts auxiliaryDirection (consistentUvTangents off).
fn auxiliary_direction(road: &Xml, uvs: &[[f32; 2]], a: V3, b: V3, c: V3, ai: usize, bi: usize, ci: usize) -> P {
    let fallback = world([0.0, 0.0, 1.0]);
    let Some(surface) = road.attribute("surface") else { return fallback };
    let u = units(surface);
    let family = unit_slice(&u, 0, 2);
    if u.len() <= 3 || (family != "BS" && family != "JM") { return fallback; }
    let (Some(auv), Some(buv), Some(cuv)) = (uvs.get(ai), uvs.get(bi), uvs.get(ci)) else { return fallback };
    let uv_sub = |l: &[f32; 2], r: &[f32; 2]| [l[0] - r[0], l[1] - r[1]];
    let (ab_uv, ac_uv, bc_uv) = (uv_sub(buv, auv), uv_sub(cuv, auv), uv_sub(cuv, buv));
    let (ab, ac, bc) = (sub(b, a), sub(c, a), sub(c, b));
    let denominator = ac_uv[0] - ab_uv[0];
    let epsilon = 9999999747378752e-21_f64 as f32;
    let tangent = if denominator <= epsilon && denominator >= -epsilon {
        if bc_uv[0] < 0.0 { scale(bc, -1.0) } else { bc }
    } else {
        let ratio = ac_uv[0] / denominator;
        let t = add(scale(ab, ratio), scale(ac, 1.0 - ratio));
        if ac_uv[1] + ratio * (ab_uv[1] - ac_uv[1]) < 0.0 { scale(t, -1.0) } else { t }
    };
    world(scale(normalize(tangent), -1.0))
}

/// track-road-extraction.ts extractTrackRoads: the admitted triangles, walking the scene depth first.
/// The second list is the triangles whose descriptor the static surface cannot use (the JS `deferredTriangles`), with the lineage that
/// tells a still road from one that moves.
fn collision_triangles(root: &Arc<Node>) -> Result<(Vec<CollisionTriangle>, Vec<StillRoadTriangle>), Error> {
    const ROAD_EXTENT: f32 = 2e3;
    #[allow(clippy::too_many_arguments)]
    fn walk(node: &Arc<Node>, parent: &Matrix, inherited: Option<&(Arc<RoadDescriptor>, bool)>, inherited_cull: u32, path: &mut Vec<Arc<Node>>,
            out: &mut Vec<CollisionTriangle>, deferred: &mut Vec<StillRoadTriangle>) -> Result<(), Error> {
        let label = || if node.name.is_empty() { node.class.to_string() } else { node.name.clone() };
        let matrix = multiply(parent, &local_matrix(node));
        path.push(node.clone());
        // The descriptor and whether static collision may use it.
        let mut descriptor = inherited.cloned();
        if let Some(texture) = &node.slots[7] {
            let Obj::Texture(t) = &**texture else { return Err(Error(format!("{}: slot 8 is not a TexProperty", label()))) };
            let road = t.property.as_ref().filter(|p| p.name == "property").and_then(|p| p.child("road"));
            descriptor = road.map(|road| {
                let issue = static_road_issue(road);
                (Arc::new(RoadDescriptor { texture_name: t.name.clone(), road: clone_xml(road), declared_at: node.clone() }), issue)
            });
        }
        let cull = match &node.slots[4] {
            None => inherited_cull,
            Some(o) => match &**o { Obj::Backface { cull } => *cull, _ => return Err(Error(format!("{}: slot 5 is not a BackFaceProperty", label()))) },
        };
        let geometry = match (node.class, &node.vertex_data) {
            ("ReTriList" | "ReTriStrip", Some(v)) => v.positions.as_ref().map(|p| (node.class == "ReTriStrip", p, v)),
            _ => None,
        };
        if let (Some((descriptor, issue)), Some((strip, positions, data))) = (&descriptor, geometry) {
            let positions: Vec<V3> = positions.iter().map(|&p| transform(p, &matrix)).collect();
            let uvs: Vec<[f32; 2]> = data.uvs.iter().flatten().copied().collect();
            let mut lineage: Option<Arc<[Arc<Node>]>> = None; // shared by this mesh's deferred triangles
            let mut add_triangle = |first: usize, second: usize, third: usize| -> Result<(), Error> {
                if strip && (first == second || second == third || first == third) { return Ok(()); }
                let (b_index, c_index) = if cull == 3 { (third, second) } else { (second, third) };
                let (Some(&a), Some(&b), Some(&c)) = (positions.get(first), positions.get(b_index), positions.get(c_index)) else {
                    return Err(Error(format!("{}: road index out of range", node.name)));
                };
                if ![a, b, c].iter().all(|v| v[0] >= 0.0 && v[0] < ROAD_EXTENT && v[1] >= 0.0 && v[1] < ROAD_EXTENT) { return Ok(()); }
                let normal = normalize(cross(sub(b, a), sub(c, a)));
                let triangle = CollisionTriangle {
                    a: world(a), b: world(b), c: world(c), normal: world(normal),
                    auxiliary_direction: auxiliary_direction(&descriptor.road, &uvs, a, b, c, first, b_index, c_index),
                    descriptor: descriptor.clone(),
                };
                if *issue { // deferred: kept out of static collision
                    let lineage = lineage.get_or_insert_with(|| path.as_slice().into()).clone();
                    deferred.push(StillRoadTriangle { triangle, local_indices: [first, b_index, c_index], lineage });
                } else {
                    out.push(triangle);
                }
                Ok(())
            };
            let idx: Vec<usize> = data.indices.iter().map(|&i| i as usize).collect();
            if !strip {
                let mut i = 0;
                while i + 2 < idx.len() { add_triangle(idx[i], idx[i + 1], idx[i + 2])?; i += 3; }
            } else {
                for i in 0..idx.len().saturating_sub(2) {
                    if i % 2 == 0 { add_triangle(idx[i], idx[i + 1], idx[i + 2])?; } else { add_triangle(idx[i + 1], idx[i], idx[i + 2])?; }
                }
            }
        }
        for child in &node.children { walk(child, &matrix, descriptor.as_ref(), cull, path, out, deferred)?; }
        path.pop();
        Ok(())
    }
    let (mut out, mut deferred) = (Vec::new(), Vec::new());
    walk(root, &IDENTITY, None, 2, &mut Vec::new(), &mut out, &mut deferred)?;
    Ok((out, deferred))
}

/// settleStillRoads: every deferred triangle must be of a road that never moves. The tool's physics refuses a track with any other (the game's
/// world constructor throws on a deferred road that is left): a road that moves, or one whose descriptor is unsupported.
fn settle_still_roads(deferred: Vec<StillRoadTriangle>) -> Result<Vec<StillRoadTriangle>, Error> {
    if let Some(t) = deferred.iter().find(|t| !still_road(&t.triangle.descriptor.road, &t.lineage)) {
        let mesh = t.lineage.last().expect("a mesh");
        return Err(Error(format!("{}: a road the tool's physics does not run (it moves, or its descriptor is unsupported)",
            if mesh.name.is_empty() { mesh.class } else { mesh.name.as_str() })));
    }
    Ok(deferred)
}

fn clone_xml(x: &Xml) -> Xml {
    Xml { name: x.name.clone(), text: x.text.clone(), attributes: x.attributes.clone(), children: x.children.iter().map(clone_xml).collect() }
}

fn frame_distance(a: P, b: P) -> f32 {
    let (x, y, z) = (b.x - a.x, b.y - a.y, b.z - a.z);
    (x * x + z * z + y * y).sqrt()
}
fn section_length(frames: &[RouteFrame]) -> f32 {
    frames.windows(2).fold(0.0, |length, w| length + frame_distance(w[0].position, w[1].position))
}
fn route_frame(f: &RoadFrame) -> RouteFrame { RouteFrame { position: world(f.position), forward: world(f.stored_forward), up: world(f.up) } }

/// track-course-graph.ts roadGate.
fn road_gate(record: &RoadRecord, reverse: bool, final_gate: bool) -> Result<Gate, Error> {
    if record.gate_indices.len() < 2 || record.frames.is_empty() {
        return Err(Error(format!("ToRoad record {} has no gate or frames", record.name)));
    }
    let point = |i: u16| record.positions.get(i as usize).copied().ok_or_else(|| Error(format!("ToRoad record {}: gate index out of range", record.name)));
    let ([a, b, c], [d, e, f]) = (record.gate_indices[0], record.gate_indices[1]);
    let first_offset = scale(normalize(sub(point(a)?, point(b)?)), 0.5);
    let second_offset = scale(normalize(sub(point(e)?, point(f)?)), 0.5);
    let first = if reverse { [point(b)?, point(a)?, add(point(c)?, first_offset)] } else { [point(a)?, point(b)?, add(point(c)?, first_offset)] };
    let second = if reverse { [add(point(d)?, second_offset), point(f)?, point(e)?] } else { [add(point(d)?, second_offset), point(e)?, point(f)?] };
    let forward = record.frames[0].stored_forward;
    let normal = if reverse { scale(forward, -1.0) } else { forward };
    Ok(Gate { triangles: vec![first.map(world), second.map(world)], normal: world(normal), final_gate, name: record.name.clone() })
}

/// track-course-graph.ts matchingRoad: among same-named ToRoads, the one holding the named gates.
fn matching_road<'a>(candidates: &[&'a Road], start: Option<&str>, end: Option<&str>) -> Option<&'a Road> {
    let mut selected = *candidates.first()?;
    let mut best = -1;
    for &candidate in candidates {
        let has = |name: Option<&str>| name.is_some_and(|n| candidate.records.iter().any(|r| r.name == n)) as i32;
        let score = has(start) * 2 + has(end) * 2 + (!candidate.records.is_empty()) as i32;
        if score > best { selected = candidate; best = score; }
    }
    Some(selected)
}

struct PendingEdge { gate: Arc<Gate>, section: Option<usize> }
#[derive(Default)]
struct Pending { sequence_index: i64, frames: Vec<RouteFrame>, length: f32, surface: String, outgoing: Vec<PendingEdge>, incoming: Vec<PendingEdge> }

struct CourseBuilder<'a> { roads: Vec<(&'a str, Vec<&'a Road>)>, arena: Vec<Pending> }

impl<'a> CourseBuilder<'a> {
    fn empty(&mut self, index: i64) -> usize {
        self.arena.push(Pending { sequence_index: index, ..Default::default() });
        self.arena.len() - 1
    }
    fn link(&mut self, sources: &[usize], target: usize, gate: &Arc<Gate>) {
        if sources.is_empty() { self.arena[target].incoming.push(PendingEdge { gate: gate.clone(), section: None }); return; }
        for &s in sources {
            self.arena[s].outgoing.push(PendingEdge { gate: gate.clone(), section: Some(target) });
            self.arena[target].incoming.push(PendingEdge { gate: gate.clone(), section: Some(s) });
        }
    }

    /// track-course-graph.ts reverseGraph: a reverse track (`X_rvs`) is raced against its model's course.
    fn reverse(&mut self, order: &mut [usize]) {
        let (first, last) = (order[0], order[order.len() - 1]);
        let last_index = self.arena[last].sequence_index;
        let exit = self.arena[last].outgoing.first().map(|e| e.gate.clone());
        let entry = self.arena[first].incoming.first().map(|e| e.gate.clone());
        let mut flipped: Vec<(Arc<Gate>, Arc<Gate>)> = Vec::new();
        let mut flip = |gate: &Arc<Gate>| -> Arc<Gate> {
            if let Some((_, replacement)) = flipped.iter().find(|(original, _)| Arc::ptr_eq(original, gate)) { return replacement.clone(); }
            let is = |other: &Option<Arc<Gate>>| other.as_ref().is_some_and(|o| Arc::ptr_eq(o, gate));
            let final_gate = if exit.as_ref().is_some_and(|e| e.final_gate) && (is(&exit) || is(&entry)) { is(&entry) } else { gate.final_gate };
            let replacement = Arc::new(Gate {
                triangles: gate.triangles.iter().map(|[a, b, c]| [*a, *c, *b]).collect(),
                normal: P { x: -gate.normal.x, y: -gate.normal.y, z: -gate.normal.z },
                final_gate,
                name: gate.name.clone(),
            });
            flipped.push((gate.clone(), replacement.clone()));
            replacement
        };
        for &section in order.iter() {
            let pending = &mut self.arena[section];
            if pending.sequence_index != 0 { pending.sequence_index = last_index - pending.sequence_index + 1; }
            std::mem::swap(&mut pending.incoming, &mut pending.outgoing);
            for edge in pending.incoming.iter_mut().chain(pending.outgoing.iter_mut()) {
                let replacement = flip(&edge.gate);
                edge.gate = replacement;
            }
            pending.frames.reverse();
            for frame in &mut pending.frames { frame.forward = P { x: -frame.forward.x, y: -frame.forward.y, z: -frame.forward.z }; }
            pending.length = section_length(&pending.frames);
        }
        order[1..].reverse();
    }

    fn walk(&mut self, course: &Xml, output: &mut Vec<usize>, initial: i64, index: &mut i64, close_loop: bool) -> Result<Vec<usize>, Error> {
        let mut predecessors: Vec<usize> = Vec::new();
        let mut current = self.empty(initial);
        *index = initial;
        for node in &course.children {
            match node.name.as_str() {
                "road" => {
                    let road_name = node.attribute("name");
                    let (start_name, end_name) = (node.attribute("start"), node.attribute("end"));
                    let road = road_name
                        .and_then(|n| self.roads.iter().find(|(k, _)| *k == n))
                        .and_then(|(_, c)| matching_road(c, start_name, end_name))
                        .ok_or_else(|| Error(format!("<course> names a missing ToRoad: {}", road_name.unwrap_or("<missing name>"))))?;
                    let count = road.records.len() as i64;
                    if count == 0 { return Err(Error(format!("ToRoad {} has no records", road.name))); }
                    let record_index = |name: Option<&str>, fallback: i64| match name {
                        None => fallback,
                        Some(n) => road.records.iter().position(|r| r.name == n).map_or(fallback, |i| i as i64),
                    };
                    let first = record_index(start_name, 0);
                    let specified_last = record_index(end_name, -1);
                    let last = if specified_last != -1 { specified_last } else if road.cyclic && first != 0 { first - 1 } else { count - 1 };
                    let final_index = record_index(node.attribute("final"), -1);
                    let reverse = node.attribute("reverse").is_some_and(|r| ["1", "true", "yes"].iter().any(|t| r.eq_ignore_ascii_case(t)));
                    let increment = if reverse { -1 } else { 1 };
                    let mut cursor = first;
                    let mut visited = 0;
                    loop {
                        let next = (cursor + increment + count) % count;
                        let record = &road.records[cursor as usize];
                        let gate = Arc::new(road_gate(record, reverse, cursor == final_index)?);
                        self.link(&predecessors, current, &gate);
                        let section = &mut self.arena[current];
                        if !reverse {
                            section.frames = record.frames.iter().map(route_frame).collect();
                        } else {
                            if record.frames.is_empty() { return Err(Error(format!("ToRoad {}/{} has no frames to reverse", road.name, record.name))); }
                            for f in record.frames.iter().rev() {
                                section.frames.push(route_frame(&RoadFrame { position: f.position, stored_forward: scale(f.stored_forward, -1.0), up: f.up }));
                            }
                        }
                        section.surface = record.surface.clone();
                        section.length = section_length(&section.frames);
                        output.push(current);
                        predecessors = vec![current];
                        *index += 1;
                        current = self.empty(*index);
                        visited += 1;
                        if cursor == last { break; }
                        if visited > count { return Err(Error(format!("ToRoad {}: invalid loop range", road.name))); }
                        cursor = next;
                    }
                }
                "branch" => {
                    if node.children.is_empty() { return Err(Error("<course><branch> has no alternative".into())); }
                    let mut highest = initial;
                    let branch_start = *index;
                    // Walk every alternative first (each with its own index copy), then order them shortest-first: the
                    // first one becomes the main-loop path (the trainer's KartSim, track-course-graph.ts).
                    let mut alternatives: Vec<(Vec<usize>, f64)> = Vec::new();
                    for alternative in node.children.iter() {
                        let mut branch = Vec::new();
                        let mut branch_index = branch_start;
                        self.walk(alternative, &mut branch, branch_start, &mut branch_index, false)?;
                        if branch.is_empty() { return Err(Error("<course><branch> alternative has no sections".into())); }
                        highest = highest.max(branch_index);
                        let length = branch.iter().fold(0.0f64, |total, &s| total + f64::from(self.arena[s].length)); // JS adds the f32-valued lengths as doubles
                        alternatives.push((branch, length));
                    }
                    alternatives.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
                    for (alternative_index, (branch, _)) in alternatives.into_iter().enumerate() {
                        let (Some(&first), Some(&terminal)) = (branch.first(), branch.last()) else { unreachable!("checked when walked") };
                        let entry = self.arena[first].incoming.first().map(|e| e.gate.clone()).ok_or_else(|| Error("branch alternative has no entry gate".into()))?;
                        self.arena[first].incoming.clear();
                        self.link(&predecessors, first, &entry);
                        let sources: Vec<Option<usize>> = self.arena[terminal].incoming.iter().map(|e| e.section).collect();
                        for source in sources {
                            let edge = source.and_then(|s| self.arena[s].outgoing.first_mut()).ok_or_else(|| Error("branch terminal's source has no outgoing[0]".into()))?;
                            edge.section = Some(current);
                        }
                        let terminal_edge = self.arena[terminal].incoming.first().filter(|e| e.section.is_some())
                            .map(|e| PendingEdge { gate: e.gate.clone(), section: e.section }).ok_or_else(|| Error("branch terminal has no incoming edge".into()))?;
                        self.arena[current].incoming.push(terminal_edge);
                        output.extend(branch);
                        if alternative_index == 0 {
                            let frames = self.arena[terminal].frames.clone();
                            self.arena[current].length = section_length(&frames);
                            self.arena[current].frames = frames;
                        }
                    }
                    self.arena[current].sequence_index = highest - 1;
                    output.push(current);
                    predecessors = vec![current];
                    *index = highest;
                    current = self.empty(highest);
                }
                _ => {} // <plane> and anything else
            }
        }
        if close_loop {
            let (Some(&first), Some(&last)) = (output.first(), predecessors.first()) else { return Err(Error("the route cannot close its loop".into())) };
            let edge = self.arena[first].incoming.first_mut().ok_or_else(|| Error("the route cannot close its loop".into()))?;
            edge.section = Some(last);
            let gate = edge.gate.clone();
            self.arena[last].outgoing.push(PendingEdge { gate, section: Some(first) });
        }
        Ok(predecessors)
    }
}

/// track-course-graph.ts buildTrackCourseGraph (not reversed).
fn course_graph(objects: &[Arc<Obj>], reverse: bool) -> Result<(Vec<Section>, usize, usize, RouteFrame), Error> {
    let course = objects.iter().find_map(|o| match &**o {
        Obj::TrackObject { kind: "TrackObject", name, property } if name == "track" => property.as_ref().and_then(|p| p.child("course")),
        _ => None,
    }).ok_or_else(|| Error("TrackObject \"track\" has no <course>".into()))?;
    let mut roads: Vec<(&str, Vec<&Road>)> = Vec::new();
    for o in objects {
        if let Obj::Road(road) = &**o {
            match roads.iter_mut().find(|(k, _)| *k == road.name) {
                Some((_, list)) => list.push(road),
                None => roads.push((&road.name, vec![road])),
            }
        }
    }
    let mut builder = CourseBuilder { roads, arena: Vec::new() };
    let mut order = Vec::new();
    builder.walk(course, &mut order, 0, &mut 0, true)?;
    if reverse && !order.is_empty() { builder.reverse(&mut order); }
    let (Some(&first), Some(&last)) = (order.first(), order.last()) else { return Err(Error("the route is empty".into())) };
    if builder.arena[first].frames.is_empty() { return Err(Error("the route is empty".into())); }
    let position_of = |pending: usize| order.iter().position(|&s| s == pending);
    let edges = |list: &[PendingEdge]| -> Result<Vec<Edge>, Error> {
        list.iter().map(|e| {
            let target = e.section.ok_or_else(|| Error("the route still has an edge to nowhere".into()))?;
            let section = position_of(target).ok_or_else(|| Error("a route edge names a section that was not kept".into()))?;
            Ok(Edge { gate: e.gate.clone(), section })
        }).collect()
    };
    let sections = order.iter().map(|&s| {
        let p = &builder.arena[s];
        Ok(Section { sequence_index: p.sequence_index, frames: p.frames.clone(), length: p.length, surface: p.surface.clone(), outgoing: edges(&p.outgoing)?, incoming: edges(&p.incoming)? })
    }).collect::<Result<Vec<_>, Error>>()?;
    let start_frame = &builder.arena[first].frames[0];
    let (sp, sf) = (start_frame.position, start_frame.forward);
    let client_position = [sp.x, -sp.z, sp.y];
    let client_forward = [sf.x, -sf.z, sf.y];
    let right = normalize(cross(client_forward, [0.0, 0.0, 1.0]));
    let up = normalize(cross(right, client_forward));
    let start_position = add(client_position, scale(client_forward, -0.05));
    let first_section = position_of(first).unwrap();
    let last_section = position_of(last).unwrap();
    Ok((sections, first_section, last_section, RouteFrame { position: world(start_position), forward: world(client_forward), up: world(up) }))
}

/// track-model-admission.ts extractTrackRoute(parsed, "strict").
pub fn extract(track: &TrackContainer, reverse: bool) -> Result<TrackRoute, Error> {
    let (collision_triangles, deferred) = collision_triangles(&track.scene)?;
    let still_roads = settle_still_roads(deferred)?;
    // The original also counts deferred triangles here; a track with only still roads has no static surface for the grid, so it is refused here.
    if collision_triangles.is_empty() { return Err(Error("track.1s has no admitted <property><road/> collision".into())); }
    let (sections, first_section, last_section, start) = course_graph(&track.objects, reverse)?;
    let movables: Vec<Movable> = track.objects.iter().filter_map(|o| match &**o { Obj::Movable(m) => Some(m.clone()), _ => None }).collect();
    Ok(TrackRoute { container_name: track.name.clone(), collision_triangles, sections, first_section, last_section, start, movables, still_roads })
}
