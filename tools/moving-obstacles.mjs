// The moving obstacles of a track for the tool's physics (issue #26), the way the GAME has them, frame by frame (tools/tas-verify-track.mjs
// --parity-only compares the collision triangles of every frame with the game page's). The official trainer's obstacle-scene.ts has the same
// arithmetic in the same order; the trainer copy's patch (training/tools/kt-repress-setup.py) makes its two differences from the game the game's.
//
// The game already owns the collision part: world/obstacle-lifecycle.ts runs inside every NormalRaceCoordinator step (update the
// animators, pair the kart, commit an ObstacleSurface the kart collides with next step). What a headless race lacks is the scene the
// animators read: the world matrix of every obstacle node as the page's renderer left it after the previous frame. This file poses that
// scene from each node's own transform and PRS animation (resources/track-prs-animation.ts) and hands the world the lookups.
//
// Timing: start(world, t) re-anchors the scene at t = GO - START_OBSTACLE_PHASE_MS, which is the game's resetSceneClock(startAtMs - 464)
// (timeattack/action-dispatch.ts, called when the countdown starts), so the obstacles are 464 ms into their animation at the GO tick
// (the PRS animations sample their first frame until the anchor). From then on the world runs the obstacles: start comes before the
// countdown's first tick (GO - 7000) and the animators update all through it. render(t) runs after the coordinator step at t, so the step at t
// reads the poses of the step before (the game renders after it drives). Times are the race clock, which equals the game's (some PRS cycle
// modes sample the absolute time, track-prs-animation.ts mapPrsTime). An anchor 16 ms later (what the trainer copy had) is a different pose at GO.
//
// State (all reachable from the env, so race-core snapshots carry it; mutable() lists it for snapshot discovery): the node poses and PRS
// runtimes here, the animators' own fields, and the world's obstacleSurface, obstacleKartPairs, obstacleKartPaired.
// A track without such obstacles gets no MovingObstacles (of() returns null) and runs exactly as before.
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const client = path.resolve(fileURLToPath(import.meta.url), '../../external/KartSim/client/src');
const load = file => import(pathToFileURL(path.join(client, file)).href);
const { admitMovingObstacle } = await load('resources/moving-obstacle.ts');
const { createPrsRuntime, isTrackPrs, sampleTrackPrs } = await load('resources/track-prs-animation.ts');
const { itemGameOnly } = await load('resources/track-model-admission.ts');
export const { START_OBSTACLE_PHASE_MS } = await load('timeattack/lifecycle.ts');

const IDENTITY_BASIS = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

export function baseTransform(node) {
  return { position: Array.from(node.position ?? [0, 0, 0]), scale: Array.from(node.scale ?? [1, 1, 1]),
    basis: (node.transform ?? IDENTITY_BASIS).map(row => Array.from(row)) };
}

/** Column-major, the layout transformObstaclePoint reads. */
export function composeMatrix({ position, basis, scale }) {
  const [sx, sy, sz] = scale;
  return [
    basis[0][0] * sx, basis[1][0] * sx, basis[2][0] * sx, 0,
    basis[0][1] * sy, basis[1][1] * sy, basis[2][1] * sy, 0,
    basis[0][2] * sz, basis[1][2] * sz, basis[2][2] * sz, 0,
    position[0], position[1], position[2], 1,
  ];
}

export function multiply(a, b) {
  const out = new Array(16);
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) {
    out[column * 4 + row] = a[row] * b[column * 4] + a[4 + row] * b[column * 4 + 1]
      + a[8 + row] * b[column * 4 + 2] + a[12 + row] * b[column * 4 + 3];
  }
  return out;
}

/**
 * The game poses a movable's root with the pose of its ToMovableObject (vehicle/load-track-map.ts rootPoseOverrides, resources/track-scene-assembly.js
 * poseOverrideMatrix), not with the root node's own transform, and gives a PRS channel the node lacks the override's decomposition
 * (readPoseOverrideFallback: basis columns made unit length, their lengths multiplied into the scale). The two differ by float rounding (1e-8), which is
 * enough to move a triangle vertex by one float32 step. The trainer's obstacle-scene.ts reads the node's own transform; the trainer copy's patch
 * (training/tools/kt-repress-setup.py) makes it do what the game does.
 */
function poseOverrideFallback({ position, basis, scale }) {
  const column = s => { const h = Math.hypot(basis[0][s], basis[1][s], basis[2][s]); return h === 0 ? 1 : h; };
  const [a, b, c] = [column(0), column(1), column(2)];
  return { position: [...position], basis: basis.map(row => [row[0] / a, row[1] / b, row[2] / c]), scale: [scale[0] * a, scale[1] * b, scale[2] * c] };
}

/** A scene node: its parsed node (static), rest transform (`override` = the game's pose for a root), PRS track and runtime, children, and the world matrix of the last render. */
function buildNode(node, override) {
  const prs = node.slotOccurrences?.[1]?.value, animated = prs && isTrackPrs(prs) ? prs : undefined;
  const base = override ? { position: Array.from(override.position), scale: Array.from(override.scale), basis: override.basis.map(row => Array.from(row)) } : baseTransform(node);
  return { node, base, fallback: override ? poseOverrideFallback(base) : base, prs: animated, runtime: animated ? createPrsRuntime() : undefined,
    children: (node.children ?? []).map(child => buildNode(child)), matrix: undefined };
}

function pose(state, parent, timeMs) {
  const local = composeMatrix(state.prs ? sampleTrackPrs(state.prs, state.runtime, timeMs, state.fallback) : state.base);
  state.matrix = parent ? multiply(parent, local) : local;
  for (const child of state.children) pose(child, state.matrix, timeMs);
}

function walk(state, visit) { visit(state); for (const child of state.children) walk(child, visit); }

// The animator only checks that its root has bounds (moving-obstacle.ts update); the trainer computes them but nothing reads the values.
const ROOT_BOUNDS = Object.freeze({ kind: 'ordinary' });

export class MovingObstacles {
  /** The obstacles the trainer simulates among a track's objects (ToMovableObject), or null when there are none. */
  static of(trackObjects) {
    const obstacles = new MovingObstacles(trackObjects);
    return obstacles.animators.length ? obstacles : null;
  }

  constructor(trackObjects) {
    // The trainer's choice (kartenv.ts, obstacle-scene.ts): not item-game-only, admitted by the game, with collision triangles.
    this.roots = [];
    this.animators = [];
    for (const object of trackObjects) {
      if (object.kind !== 'ToMovableObject' || itemGameOnly(object)) continue;
      const admission = admitMovingObstacle(object);
      if (admission.status !== 'admit' || admission.collisionTriangleCount === 0) continue;
      this.roots.push(buildNode(object.object, object.transform));
      this.animators.push(admission.animator);
    }
    this.scene = new Map(); // parsed node -> scene node
    for (const root of this.roots) walk(root, state => this.scene.set(state.node, state));
    this.renderRoots = new Set(this.roots.map(root => root.node));
    this.world = null;
    /** Whether the kart's collision box overlapped an obstacle's triangles in a query of the last frame (touched; touching while the frame runs): the game's obstacle response (a recoil impulse) acted on it. */
    this.touching = this.touched = false;
    this.queryObstacleObb = box => {
      const hits = Object.getPrototypeOf(this.world).queryObstacleObb.call(this.world, box);
      if (hits.length > 0) this.touching = true;
      return hits;
    };
  }

  /** Re-anchor the scene at timeMs and let `world` run the obstacles from its next step (the trainer's reset plus its run wiring). */
  start(world, timeMs) {
    // The game's reset keeps each triangle's last normal, which a triangle degenerate at GO then reports (ice_I11): back to the
    // fresh load's zero normal, so a race after a reset starts as a fresh game does.
    for (const animator of this.animators) {
      animator.reset();
      for (const binding of animator.bindings) binding.normal = { x: 0, y: 0, z: 0 };
    }
    for (const root of this.roots) walk(root, state => { if (state.prs) state.runtime = createPrsRuntime(); });
    world.data.obstacleAnimators = this.animators;
    world.obstacleClientWorldElements = node => this.scene.get(node)?.matrix;
    world.obstacleClientWorldBounds = node => this.renderRoots.has(node) ? ROOT_BOUNDS : undefined;
    world.obstacleSurface = undefined;
    world.obstacleKartPairs = new WeakSet();
    world.obstacleKartPaired = false;
    world.pendingObstacleTriangles = undefined;
    world.queryObstacleObb = this.queryObstacleObb;
    this.touching = this.touched = false;
    this.world = world;
    this.render(timeMs);
  }

  /** No obstacles until the next start (a new race: kart-ai-lab's reset runs a coordinator step before the countdown). */
  stop() {
    const world = this.world;
    if (!world) return;
    world.data.obstacleAnimators = undefined;
    world.obstacleClientWorldElements = world.obstacleClientWorldBounds = world.obstacleSurface = undefined;
    world.obstacleKartPaired = false;
    delete world.queryObstacleObb; // back to the prototype's
    this.touching = this.touched = false;
    this.world = null;
  }

  /** Pose the scene at timeMs; call it after the coordinator step at timeMs. Nothing before start. */
  render(timeMs) {
    if (!this.world) return;
    for (const root of this.roots) pose(root, undefined, timeMs);
    this.touched = this.touching;
    this.touching = false;
  }

  /** The triangles the animators hold now (what each pairs into the next ObstacleSurface). */
  triangles() { return this.animators.flatMap(animator => animator.updateSnapshot()); }

  /** Everything here that a race changes, for race-core's snapshot discovery: none of it may count as static. */
  mutable() {
    const out = [this, ...this.animators];
    for (const animator of this.animators) out.push(animator.bindings, ...animator.bindings);
    for (const root of this.roots) walk(root, state => { out.push(state); if (state.runtime) out.push(state.runtime); });
    return out;
  }
}
