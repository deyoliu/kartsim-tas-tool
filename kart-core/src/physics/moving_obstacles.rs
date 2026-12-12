//! tools/moving-obstacles.mjs: the moving obstacles of a track the way the game has them, frame by frame (issue #34).
//! The Node file poses the scene the animators read: every obstacle node's world matrix as the page's renderer left it after
//! the previous frame, from the node's own transform and PRS animation. Here the same scene is a flat list of nodes in
//! depth-first order (a parent comes before its children) and one 4x4 f64 column-major matrix per node. Matrices are f64
//! with the JS multiply order and no float32 rounding (do not use the f32 helpers of resources/route.rs).
use super::moving_obstacle::{admit, item_game_only, AnimatorDef, AnimatorState, Binding, Press};
use super::state::V3;
use super::track_prs_animation::{compile, Prs, PrsRuntime, Transform};
use crate::math::hypot3;
use crate::resources::track_file::{Movable, Node, Obj, Pose};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;

/// `START_OBSTACLE_PHASE_MS` (timeattack/lifecycle.ts): the scene is anchored this long before GO, as the game's `resetSceneClock(startAtMs - 464)`.
pub const START_OBSTACLE_PHASE_MS: f64 = 464.0;

/// A scene node: its parent, rest transform (`base`, a root's is its ToMovableObject's pose), the transform a channel the node lacks
/// falls back to (`fallback`: the base, or for a root the decomposition `readPoseOverrideFallback` makes of its pose), and its PRS.
#[derive(Clone, Debug, PartialEq)]
pub struct SceneNode { pub parent: Option<u32>, pub base: Transform, pub fallback: Transform, pub prs: Option<Prs> }

/// Everything about a track's obstacles that a race does not change; part of the Track, shared by every race on it.
#[derive(Clone, Debug, PartialEq)]
pub struct ObstacleSet { pub nodes: Vec<SceneNode>, pub roots: Vec<u32>, pub animators: Vec<AnimatorDef> }

/// What a race changes (a new `Sim` field, snapshotted with the vehicle): the scene's poses and PRS runtimes, the animators'
/// own state and the world's obstacle bookkeeping. `matrices` and `runtimes` have one entry per scene node, `animators` one per animator.
/// The last five fields are the lifecycle's (world/obstacle-lifecycle.ts, `MovingObstacles.touching`); `surface` lists the animators
/// whose triangles the current ObstacleSurface holds.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObstacleWorld {
    pub started: bool,
    pub matrices: Vec<[f64; 16]>,
    pub runtimes: Vec<PrsRuntime>,
    pub animators: Vec<AnimatorState>,
    pub paired: bool,
    pub kart_paired: bool,
    pub surface: Option<Vec<u32>>,
    pub touching: bool,
    pub touched: bool,
}

fn to_f64(v: [f32; 3]) -> [f64; 3] { [v[0] as f64, v[1] as f64, v[2] as f64] }

/// `baseTransform`: a node's own transform.
pub(super) fn base_transform(node: &Node) -> Transform { Transform { position: to_f64(node.position), scale: to_f64(node.scale), basis: node.transform.map(to_f64) } }

/// The ToMovableObject's pose, which the game poses a root with (`rootPoseOverrides`).
fn pose_transform(pose: &Pose) -> Transform { Transform { position: to_f64(pose.position), scale: to_f64(pose.scale), basis: pose.basis.map(to_f64) } }

/// `readPoseOverrideFallback`: the basis columns made unit length, their lengths multiplied into the scale.
fn pose_override_fallback(t: &Transform) -> Transform {
    let column = |s: usize| { let h = hypot3(t.basis[0][s], t.basis[1][s], t.basis[2][s]); if h == 0.0 { 1.0 } else { h } };
    let (a, b, c) = (column(0), column(1), column(2));
    Transform {
        position: t.position,
        basis: t.basis.map(|row| [row[0] / a, row[1] / b, row[2] / c]),
        scale: [t.scale[0] * a, t.scale[1] * b, t.scale[2] * c],
    }
}

/// `composeMatrix`, column-major, the layout `transformObstaclePoint` reads.
pub(super) fn compose_matrix(t: &Transform) -> [f64; 16] {
    let [sx, sy, sz] = t.scale;
    let b = &t.basis;
    [
        b[0][0] * sx, b[1][0] * sx, b[2][0] * sx, 0.0,
        b[0][1] * sy, b[1][1] * sy, b[2][1] * sy, 0.0,
        b[0][2] * sz, b[1][2] * sz, b[2][2] * sz, 0.0,
        t.position[0], t.position[1], t.position[2], 1.0,
    ]
}

pub(super) fn multiply(a: &[f64; 16], b: &[f64; 16]) -> [f64; 16] {
    let mut out = [0.0; 16];
    for column in 0..4 {
        for row in 0..4 {
            out[column * 4 + row] = a[row] * b[column * 4] + a[4 + row] * b[column * 4 + 1] + a[8 + row] * b[column * 4 + 2] + a[12 + row] * b[column * 4 + 3];
        }
    }
    out
}

impl ObstacleSet {
    /// `MovingObstacles.of`: the obstacles the trainer simulates among a track's movables (not item-game-only, admitted by the game,
    /// with collision triangles), or None when there are none.
    pub fn of(movables: &[Movable]) -> Option<ObstacleSet> {
        let mut set = ObstacleSet { nodes: Vec::new(), roots: Vec::new(), animators: Vec::new() };
        let mut scene: HashMap<*const Node, u32> = HashMap::new(); // parsed node -> scene node; a node met twice maps to the later one, as the original's Map
        let mut pending = Vec::new();
        for movable in movables {
            if item_game_only(&movable.property) { continue; }
            let Ok(admitted) = admit(movable) else { continue };
            if admitted.bindings.is_empty() { continue; }
            let root = set.add_node(&admitted.root, None, Some(&movable.pose), &mut scene);
            set.roots.push(root);
            pending.push((root, admitted));
        }
        for (root, admitted) in pending {
            let bindings = admitted.bindings.iter().map(|b| Binding { node: scene[&b.node], local: b.local }).collect();
            set.animators.push(AnimatorDef { name: admitted.root.name.clone(), bindings, root, vel_factor: admitted.vel_factor, press: admitted.press });
        }
        (!set.animators.is_empty()).then_some(set)
    }

    /// `buildNode` over a node and its children, depth first.
    fn add_node(&mut self, node: &Arc<Node>, parent: Option<u32>, pose: Option<&Pose>, scene: &mut HashMap<*const Node, u32>) -> u32 {
        let index = self.nodes.len() as u32;
        let base = pose.map_or_else(|| base_transform(node), pose_transform);
        let fallback = if pose.is_some() { pose_override_fallback(&base) } else { base.clone() };
        let prs = match node.slots[1].as_deref() {
            Some(Obj::Prs(controller)) => Some(compile(controller).expect("admission compiled this controller")),
            _ => None,
        };
        self.nodes.push(SceneNode { parent, base, fallback, prs });
        scene.insert(Arc::as_ptr(node), index);
        for child in &node.children { self.add_node(child, Some(index), None, scene); }
        index
    }

    /// The triangle count of every animator together.
    pub fn triangle_count(&self) -> usize { self.animators.iter().map(|a| a.bindings.len()).sum() }
}

impl ObstacleWorld {
    pub fn new(set: &ObstacleSet) -> ObstacleWorld {
        ObstacleWorld {
            matrices: vec![[0.0; 16]; set.nodes.len()],
            runtimes: vec![PrsRuntime::default(); set.nodes.len()],
            animators: set.animators.iter().map(AnimatorState::new).collect(),
            ..Default::default()
        }
    }

    /// `start`: re-anchor the scene at `time_ms` and let the race run the obstacles from its next step (a fresh PRS runtime per node,
    /// animators forgetting the previous frame, the obstacle bookkeeping cleared), then pose it.
    pub fn start(&mut self, set: &ObstacleSet, time_ms: f64) {
        // tools/moving-obstacles.mjs start: the normals the game's reset keeps go back to a fresh load's zero (a triangle degenerate at GO reports it).
        for animator in &mut self.animators {
            animator.reset();
            for binding in &mut animator.bindings { binding.normal = V3::ZERO; }
        }
        for runtime in &mut self.runtimes { *runtime = PrsRuntime::default(); }
        self.paired = false;
        self.kart_paired = false;
        self.surface = None;
        self.touching = false;
        self.touched = false;
        self.started = true;
        self.render(set, time_ms);
    }

    /// `stop`: no obstacles until the next start.
    pub fn stop(&mut self) {
        self.started = false;
        self.kart_paired = false;
        self.surface = None;
        self.touching = false;
        self.touched = false;
    }

    /// `render`: pose the scene at `time_ms`; call it after the coordinator step at `time_ms`. Nothing before start.
    pub fn render(&mut self, set: &ObstacleSet, time_ms: f64) {
        if !self.started { return; }
        for (i, node) in set.nodes.iter().enumerate() {
            let local = compose_matrix(&match &node.prs {
                Some(prs) => prs.sample(&mut self.runtimes[i], time_ms, &node.fallback),
                None => node.base.clone(),
            });
            self.matrices[i] = match node.parent { Some(parent) => multiply(&self.matrices[parent as usize], &local), None => local };
        }
        self.touched = self.touching;
        self.touching = false;
    }

    /// The animators' own update of one frame (`updateWorldObstacles` without the pairing): `camera(i)` is the paired kart position of
    /// animator `i` (None: not paired, never throttled).
    pub fn update_animators(&mut self, set: &ObstacleSet, time_ms: f64, camera: impl Fn(usize) -> Option<V3>) {
        for (i, def) in set.animators.iter().enumerate() { self.animators[i].update(def, &self.matrices, time_ms, camera(i)); }
    }

    /// `triangles()`: what every animator holds now, in animator order.
    pub fn triangles(&self) -> impl Iterator<Item = (usize, &super::moving_obstacle::ObstacleTriangle)> {
        self.animators.iter().enumerate().flat_map(|(i, a)| a.triangles.iter().map(move |t| (i, t)))
    }

    /// `obstacleHash` of `triangles()`.
    pub fn triangle_hash(&self, set: &ObstacleSet) -> String { obstacle_hash(self.triangles().map(|(i, t)| (set.animators[i].vel_factor, t))) }

    /// A hash of every node's world matrix (f64 bits, node order), for tools/obstacle-dump.mjs's `m`.
    pub fn matrix_hash(&self) -> String {
        let mut bytes = Vec::with_capacity(self.matrices.len() * 128);
        for matrix in &self.matrices { for v in matrix { bytes.extend_from_slice(&v.to_le_bytes()); } }
        hex16(&bytes)
    }
}

fn hex16(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes))[..16].to_string() }

/// tools/tas-obstacle-hash.mjs `obstacleHash`: sha256 (first 16 hex digits) of every triangle's a, b, c, normal, motion and velFactor as f64.
pub fn obstacle_hash<'a>(triangles: impl Iterator<Item = (f64, &'a super::moving_obstacle::ObstacleTriangle)>) -> String {
    let mut bytes = Vec::new();
    for (vel_factor, t) in triangles {
        for v in [t.a, t.b, t.c, t.normal, t.motion] { for x in [v.x, v.y, v.z] { bytes.extend_from_slice(&x.to_le_bytes()); } }
        bytes.extend_from_slice(&vel_factor.to_le_bytes());
    }
    hex16(&bytes)
}

/// The press mode as the JS prints it (`a.pressMode ?? '-'`).
pub fn press_name(press: Option<Press>) -> &'static str {
    match press { None => "-", Some(Press::Directional) => "directional", Some(Press::HardStop) => "hard-stop" }
}

impl ObstacleSet {
    /// Why a race on this track would reach a PRS path Rust does not port (see `Prs::unported`), or None.
    pub fn unported(&self) -> Option<&'static str> { self.nodes.iter().find_map(|n| n.prs.as_ref().and_then(Prs::unported)) }
}
