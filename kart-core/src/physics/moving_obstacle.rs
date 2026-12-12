//! resources/moving-obstacle.ts: a moving obstacle's collision triangles, bound to the scene nodes that move them (issue #34).
//! `MovingObstacleAnimator` is split into what the track fixes (`AnimatorDef`, shared and read-only) and what a race changes
//! (`AnimatorState`, in the ObstacleWorld and snapshotted with the vehicle). Arithmetic is the original's token by token
//! (`fr` is `Math.fround`); `pointDistanceSquared` stays f64 like the original.
use super::num::fr;
use super::state::V3;
use super::track_prs_animation::compile;
use crate::math::{max, to_uint32};
use crate::resources::track_file::{Movable, Node, Obj, Xml};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// `pressMode`: a `press` marker on a node of the obstacle is a directional press, `press100` a hard stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Press { Directional, HardStop }

/// One collision triangle's fixed side: the scene node (index into the ObstacleSet's nodes) whose world matrix moves it
/// and its three vertices in that node's model space (float32 values).
#[derive(Clone, Debug, PartialEq)]
pub struct Binding { pub node: u32, pub local: [[f64; 3]; 3] }

/// What the track fixes about an obstacle: its name (the render root's), the bindings, the root node, `velFactor` (a float32's value).
#[derive(Clone, Debug, PartialEq)]
pub struct AnimatorDef { pub name: String, pub bindings: Vec<Binding>, pub root: u32, pub vel_factor: f64, pub press: Option<Press> }

/// `MovingObstacleTriangle` without `velFactor` and `pressMode`, which are the animator's (AnimatorDef).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ObstacleTriangle { pub a: V3, pub b: V3, pub c: V3, pub normal: V3, pub motion: V3 }

/// The per-triangle state `ObstacleTriangleBinding` keeps between updates.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingState { pub normal: V3, pub motion: V3, pub previous_center: Option<V3> }

/// What `MovingObstacleAnimator` changes: `lastUpdateMs` (0 = not updated yet), the registration centre and radius, the last triangles.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimatorState { pub last_update_ms: u32, pub center: V3, pub radius: f64, pub triangles: Vec<ObstacleTriangle>, pub bindings: Vec<BindingState> }

// ---------------------------------------------------------------- admission

/// One triangle before its node is a scene index: the parsed node's identity (the original's `Map` key) and the local vertices.
pub struct RawBinding { pub node: *const Node, pub local: [[f64; 3]; 3] }

/// `admitMovingObstacle`'s "admit": the triangle bindings in walk order, `velFactor`, the press mode and the nested scene's root.
pub struct Admitted { pub root: Arc<Node>, pub bindings: Vec<RawBinding>, pub vel_factor: f64, pub press: Option<Press> }

/// trackNameEquals: names can carry a NUL and payload bytes after it.
fn name_is(name: &str, expected: &str) -> bool { name.split('\0').next() == Some(expected) }

fn find_child<'a>(parent: &'a Xml, name: &str) -> Option<&'a Xml> { parent.children.iter().find(|c| name_is(&c.name, name)) }

fn find_attribute<'a>(node: &'a Xml, name: &str) -> Option<&'a str> { node.attributes.iter().find(|(k, _)| name_is(k, name)).map(|(_, v)| v.as_str()) }

/// The `<object>` attribute of a movable's property, as the admission functions read it.
pub fn object_attribute<'a>(property: &'a Option<Arc<Xml>>, name: &str) -> Option<&'a str> {
    property.as_deref().and_then(|p| find_child(p, "object")).and_then(|o| find_attribute(o, name))
}

/// `trackObjectType`: the `type` attribute up to its first NUL.
pub fn object_type<'a>(property: &'a Option<Arc<Xml>>) -> Option<&'a str> { object_attribute(property, "type").map(|v| v.split('\0').next().unwrap_or("")) }

/// `itemGameOnly`: `onlyItemGame` is "true" (any case).
pub fn item_game_only(property: &Option<Arc<Xml>>) -> bool {
    object_attribute(property, "onlyItemGame").is_some_and(|v| name_is(&v.to_lowercase(), "true"))
}

/// JS `Number.parseFloat`: the longest decimal prefix after the whitespace and sign; NaN when there is none.
pub fn parse_float(text: &str) -> f64 {
    let s = text.trim_start_matches(|c: char| matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'));
    let b = s.as_bytes();
    let sign = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    if s[sign..].starts_with("Infinity") { return if b.first() == Some(&b'-') { f64::NEG_INFINITY } else { f64::INFINITY }; }
    let digits = |i: &mut usize| { let start = *i; while *i < b.len() && b[*i].is_ascii_digit() { *i += 1; } *i > start };
    let mut i = sign;
    let mut mantissa = digits(&mut i);
    if i < b.len() && b[i] == b'.' { i += 1; mantissa |= digits(&mut i); }
    if !mantissa { return f64::NAN; }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'+' || b[j] == b'-') { j += 1; }
        if digits(&mut j) { i = j; }
    }
    s[..i].parse::<f64>().unwrap_or(f64::NAN)
}

struct Walk { bindings: Vec<RawBinding>, press: Option<Press> }

fn label(node: &Node) -> &str { if node.name.is_empty() { node.class } else { &node.name } }

fn walk(node: &Arc<Node>, inside_obstacle: bool, inherited_cull: u32, state: &mut Walk) -> Result<(), String> {
    if let Some(prs) = &node.slots[1] {
        match &**prs {
            Obj::Prs(controller) => { compile(controller).map_err(|e| format!("{} {e}", label(node)))?; }
            _ => return Err(format!("{} PRS type is not supported", label(node))),
        }
    }
    let extra = node.additional_property.as_deref();
    if let Some(extra) = extra {
        if find_child(extra, "press").is_some() { state.press = Some(Press::Directional); }
        else if find_child(extra, "press100").is_some() { state.press = Some(Press::HardStop); }
    }
    let cull = match node.slots[4].as_deref() { Some(Obj::Backface { cull }) => *cull, _ => inherited_cull };
    if inside_obstacle && (node.class == "ReTriList" || node.class == "ReTriStrip") {
        let Some(vertices) = node.vertex_data.as_deref() else { return Err(format!("{} obstacle geometry has no positions", label(node))) };
        let Some(positions) = vertices.positions.as_ref() else { return Err(format!("{} obstacle geometry has no positions", label(node))) };
        let mut add = |first: u16, second: u16, third: u16| -> Result<(), String> {
            if first == second || second == third || first == third { return Ok(()); }
            let (b, c) = if cull == 3 { (third, second) } else { (second, third) };
            let (Some(pa), Some(pb), Some(pc)) = (positions.get(first as usize), positions.get(b as usize), positions.get(c as usize)) else {
                return Err(format!("{} obstacle index out of range", label(node)));
            };
            let f = |p: &[f32; 3]| [p[0] as f64, p[1] as f64, p[2] as f64];
            state.bindings.push(RawBinding { node: Arc::as_ptr(node), local: [f(pa), f(pb), f(pc)] });
            Ok(())
        };
        let indices = &vertices.indices;
        if node.class == "ReTriList" {
            let mut i = 0;
            while i + 2 < indices.len() { add(indices[i], indices[i + 1], indices[i + 2])?; i += 3; }
        } else {
            for i in 0..indices.len().saturating_sub(2) {
                if i % 2 == 0 { add(indices[i], indices[i + 1], indices[i + 2])?; } else { add(indices[i + 1], indices[i], indices[i + 2])?; }
            }
        }
    }
    let child_inside = extra.is_some_and(|e| find_child(e, "ob").is_some());
    for child in &node.children { walk(child, child_inside, cull, state)?; }
    Ok(())
}

/// `admitMovingObstacle`: Ok when the game admits the object as an obstacle, else the reason it does not.
pub fn admit(movable: &Movable) -> Result<Admitted, String> {
    if object_type(&movable.property) != Some("obstacle") { return Err("not an obstacle".into()); }
    let Some(root) = &movable.object else { return Err("nested object is not a Relement".into()) };
    let mut state = Walk { bindings: Vec::new(), press: None };
    walk(root, false, 2, &mut state)?;
    let text = object_attribute(&movable.property, "velFactor");
    let factor = text.map_or(1.0, parse_float);
    if !factor.is_finite() { return Err(format!("velFactor={} is invalid", text.unwrap_or(""))); }
    Ok(Admitted { root: root.clone(), bindings: state.bindings, vel_factor: fr(factor), press: state.press })
}

// ---------------------------------------------------------------- the animator

fn dot3(a: f64, x: f64, b: f64, y: f64, c: f64, z: f64) -> f64 { fr(fr(fr(a * x) + fr(b * y)) + fr(c * z)) }

/// `transformObstaclePoint`: the model's y-up matrix and vertex to the game's collision axes.
fn transform_point(point: &[f64; 3], m: &[f64; 16]) -> V3 {
    let x = fr(dot3(m[0], point[0], m[4], point[1], m[8], point[2]) + m[12]);
    let y = fr(dot3(m[1], point[0], m[5], point[1], m[9], point[2]) + m[13]);
    let z = fr(dot3(m[2], point[0], m[6], point[1], m[10], point[2]) + m[14]);
    V3::new(x, z, fr(-y))
}

fn triangle_normal(a: V3, b: V3, c: V3) -> Option<V3> {
    let ab = V3::new(fr(b.x - a.x), fr(b.y - a.y), fr(b.z - a.z));
    let ac = V3::new(fr(c.x - a.x), fr(c.y - a.y), fr(c.z - a.z));
    let cross = V3::new(fr(fr(ab.y * ac.z) - fr(ab.z * ac.y)), fr(fr(ab.z * ac.x) - fr(ab.x * ac.z)), fr(fr(ab.x * ac.y) - fr(ab.y * ac.x)));
    let length = fr(fr(fr(fr(cross.x * cross.x) + fr(cross.z * cross.z)) + fr(cross.y * cross.y)).sqrt());
    if length > 0.0 { Some(V3::new(fr(cross.x / length), fr(cross.y / length), fr(cross.z / length))) } else { None }
}

fn triangle_center(a: V3, b: V3, c: V3) -> V3 {
    let third = fr(0.3333300054);
    V3::new(fr(fr(fr(a.x + b.x) + c.x) * third), fr(fr(fr(a.y + b.y) + c.y) * third), fr(fr(fr(a.z + b.z) + c.z) * third))
}

fn point_distance_squared(p: V3, c: V3) -> f64 {
    let (dx, dy, dz) = (p.x - c.x, p.y - c.y, p.z - c.z);
    dx * dx + dy * dy + dz * dz
}

impl AnimatorState {
    pub fn new(def: &AnimatorDef) -> AnimatorState { AnimatorState { bindings: vec![BindingState::default(); def.bindings.len()], ..Default::default() } }

    /// `reset`: forget the previous frame so a re-anchored scene does not report one huge motion (the normals stay).
    pub fn reset(&mut self) {
        self.last_update_ms = 0;
        self.triangles.clear();
        for binding in &mut self.bindings { binding.previous_center = None; binding.motion = V3::ZERO; }
    }

    /// `update`: `matrices` are the scene's world matrices of the previous render, `camera` the paired kart position (None: never throttled).
    pub fn update(&mut self, def: &AnimatorDef, matrices: &[[f64; 16]], time_ms: f64, camera: Option<V3>) {
        let now = to_uint32(time_ms.trunc());
        let first = self.last_update_ms == 0;
        if first { self.last_update_ms = now; }
        if !first && self.should_throttle(now, camera) { return; }
        self.update_triangles(def, matrices, now);
        self.radius = self.triangle_radius();
    }

    /// `shouldThrottle`: a far obstacle only updates every 333 ms.
    pub fn should_throttle(&self, now: u32, camera: Option<V3>) -> bool {
        let Some(camera) = camera else { return false };
        if now.wrapping_sub(self.last_update_ms) >= 333 { return false; }
        let range = fr(fr(self.radius * 4.0) + 10.0);
        let dx = fr(self.center.x - camera.x);
        let dy = fr(self.center.y - camera.y);
        let dz = fr(self.center.z - camera.z);
        fr(fr(fr(dx * dx) + fr(dz * dz)) + fr(dy * dy)) > fr(range * range)
    }

    fn update_triangles(&mut self, def: &AnimatorDef, matrices: &[[f64; 16]], now: u32) {
        let elapsed = now.wrapping_sub(self.last_update_ms);
        self.triangles.clear();
        for (binding, state) in def.bindings.iter().zip(self.bindings.iter_mut()) {
            let matrix = &matrices[binding.node as usize];
            let a = transform_point(&binding.local[0], matrix);
            let b = transform_point(&binding.local[1], matrix);
            let c = transform_point(&binding.local[2], matrix);
            if let Some(normal) = triangle_normal(a, b, c) { state.normal = normal; }
            let center = triangle_center(a, b, c);
            if let (Some(previous), true) = (state.previous_center, elapsed != 0) {
                let e = fr(elapsed as f64);
                state.motion = V3::new(fr(fr(fr(center.x - previous.x) * 1e3) / e), fr(fr(fr(center.y - previous.y) * 1e3) / e), fr(fr(fr(center.z - previous.z) * 1e3) / e));
            }
            state.previous_center = Some(center);
            self.triangles.push(ObstacleTriangle { a, b, c, normal: state.normal, motion: state.motion });
        }
        self.center = V3::ZERO;
        if !self.bindings.is_empty() {
            let count = fr(self.bindings.len() as f64);
            let (mut x, mut y, mut z) = (0.0, 0.0, 0.0);
            for state in &self.bindings {
                let p = state.previous_center.expect("every binding was just updated");
                x = fr(x + p.x);
                y = fr(y + p.y);
                z = fr(z + p.z);
            }
            self.center = V3::new(fr(x / count), fr(y / count), fr(z / count));
        }
        self.last_update_ms = now;
    }

    /// `obstacleTriangleRadius`: the farthest vertex from the centre, as a float32.
    fn triangle_radius(&self) -> f64 {
        let mut squared = 0.0;
        for t in &self.triangles {
            squared = max(max(max(squared, point_distance_squared(t.a, self.center)), point_distance_squared(t.b, self.center)), point_distance_squared(t.c, self.center));
        }
        fr(squared.sqrt())
    }
}
