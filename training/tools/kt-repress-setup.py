"""Build webclone-repress: a copy of the official trainer (KartSim kart-train) whose actions can re-press the throttle.

Runs on the secondary, beside kart-train-baseline. The upstream tree (webclone/) is only read. Every change below is an exact
text patch of the copy: when upstream changes a patched line, the patch stops with a message instead of guessing.

What the copy does differently (owner decisions 2026-12-07, docs/kt-repress.md):
  * Actions: accel head has a fourth choice, "re-press up". The decision's first tick releases the throttle and presses it
    again in the same millisecond (the TAS value 2). It only counts inside a drift-exit window (driftLifecycleB50 > 0): there
    the press starts a mini-boost (小噴). Anywhere else it is the plain held throttle, because a release only clears the boost
    the kart is on (vehicle-commands forward-up). nitro/exceed/drift keep two choices: the nitro and exceed keys act on the
    press edge only, so "off then on" over two decisions already is a press, and a drift re-press would only meet the cooldown.
  * Observation: 82 inputs of the trainer plus two timers, the drift-exit window and the running mini-boost (both in 0..1).
    Without them the policy cannot see that a window is open.
  * Environment == export == TAS physics: the AI board's 7 s countdown at the official start (issue #11, the tool's only start,
    tools/keyboard-env.mjs countdown()) and the TAS key order (releases first, then presses, slot order), the same two patches as
    kt-export-keys.py --tas-exact, now in the training env.
  * A mini-boost start is counted from the running timer jumping (driftLifecycleB44), so a chained boost that restarts a
    running boost is rewarded too (upstream's physicsState 2 -> 2 sees nothing).
  * Warm start: rl/action_space.py expands a kart-train checkpoint (82 inputs, heads 4/3/2/2/2): new input columns are zero,
    the new accel logit is the "up" logit minus 3, so the deterministic race is unchanged.

  python tools/kt-repress-setup.py [--refresh]
"""
import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

BASELINE = Path(os.environ.get("KT_BASELINE", r"D:\side-project\kart-train-baseline"))
UPSTREAM = BASELINE / "kart-train" / "webclone"
ROOT = BASELINE / "kart-train" / "webclone-repress"


def sub(text, old, new, what):
    if text.count(old) != 1:
        raise SystemExit(f"patch '{what}': expected the text exactly once, found {text.count(old)}. Upstream changed: re-derive the patch.\n{old[:160]}")
    return text.replace(old, new, 1)


def sub_re(text, pattern, new, what, flags=re.S):
    result, count = re.subn(pattern, lambda _: new, text, count=1, flags=flags)
    if count != 1:
        raise SystemExit(f"patch '{what}': pattern not found. Upstream changed: re-derive the patch.")
    return result


def read(path):
    return path.read_text("utf-8")


def write(path, text):
    path.write_text(text, "utf-8", newline="\r\n")


def whole_file(path, expected_sha, new, what):
    """Replace a small file as a whole; refuse when upstream's version is not the one this was written against."""
    old = read(path)
    sha = hashlib.sha256(old.encode()).hexdigest()[:16]
    if sha != expected_sha:
        raise SystemExit(f"patch '{what}': {path.name} is {sha}, written against {expected_sha}. Upstream changed: re-derive it.")
    write(path, new)


# ---------------------------------------------------------------- bench/action-space.ts
ACTION_SPACE_TS = '''// Shared by training and the page driver. Keep the original 0..71 IDs intact;
// append the 24 left+right chords so old policies and recorded actions still work.
// 96..127 (this copy): the accel head's fourth choice, "re-press up" (release then press in one millisecond), with
// steer 0..3 (both included) x drift x booster x exceed. Accel 3 never meets the old IDs.
export const N_ACTIONS = 128;

export function encodeAction(choice: readonly number[]): number {
  const steer = choice[0]!, accel = choice[1]!, drift = choice[2]!, boost = choice[3]!, exceed = choice[4]!;
  if (accel === 3) return 96 + steer + 4 * drift + 8 * boost + 16 * exceed;
  return steer === 3
    ? 72 + accel + 3 * drift + 6 * boost + 12 * exceed
    : steer + 3 * accel + 9 * drift + 18 * boost + 36 * exceed;
}

export function decodeAction(action: number): [number, number, number, number, number] {
  if (!Number.isInteger(action) || action < 0 || action >= N_ACTIONS) throw new Error(`Invalid driving action ${action}`);
  if (action >= 96) {
    const repress = action - 96;
    return [repress % 4, 3, Math.floor(repress / 4) % 2, Math.floor(repress / 8) % 2, Math.floor(repress / 16) % 2];
  }
  if (action >= 72) {
    const chord = action - 72;
    return [3, chord % 3, Math.floor(chord / 3) % 2, Math.floor(chord / 6) % 2, Math.floor(chord / 12) % 2];
  }
  return [action % 3, Math.floor(action / 3) % 3, Math.floor(action / 9) % 2,
    Math.floor(action / 18) % 2, Math.floor(action / 36) % 2];
}

/** The previous input observation: -1 left, +1 right; ±2 both held with that side pressed last.
 * Key edges are dispatched left then right. Entering both from right presses left last;
 * entering from none/left presses right last. Holding both preserves the last-pressed side.
 */
export function steerObservation(steer: number, previous: number): number {
  if (steer !== 3) return steer === 1 ? -1 : steer === 2 ? 1 : 0;
  return previous === 1 ? -2 : Math.abs(previous) === 2 ? previous : 2;
}
'''

# ---------------------------------------------------------------- rl/action_space.py
ACTION_SPACE_PY = '''"""Driving action IDs, the heads of this copy (accel has a "re-press up" choice) and how older checkpoints load into it."""
import math

import numpy as np
import torch

LEGACY_HEADS = [3, 3, 2, 2, 2]
V1_HEADS = [4, 3, 2, 2, 2]   # the official trainer's own heads (kt-s1..kt-s4)
HEADS = [4, 4, 2, 2, 2]  # steer(none,left,right,both), accel(none,up,down,re-press up), drift, booster, exceed
N_ACTIONS = 128
BASE_OBS_DIM = 82        # the official trainer's observation
OBS_DIM = 84             # plus the drift-exit window and the running mini-boost timer
NEW_OBS_MEAN = [0.05, 0.05]   # about what the two timers average in a race, so a normalised input is O(1)
NEW_OBS_VAR = [0.05, 0.05]
REPRESS_LOGIT_OFFSET = 3.0    # new accel logit = the "up" logit minus this: argmax never picks it, sampling does 5% of the time


def encode_actions(choices):
    """Keep IDs 0..71; 72..95 are both-direction chords; 96..127 are the re-press-up actions. Accepts an array ending in five heads."""
    a = np.asarray(choices)
    steer, accel, drift, boost, exceed = np.moveaxis(a, -1, 0)
    old = steer + 3 * accel + 9 * drift + 18 * boost + 36 * exceed
    both = 72 + accel + 3 * drift + 6 * boost + 12 * exceed
    repress = 96 + steer + 4 * drift + 8 * boost + 16 * exceed
    return np.where(accel == 3, repress, np.where(steer == 3, both, old)).astype(np.uint8)


def decode_action(action):
    if not 0 <= action < N_ACTIONS or int(action) != action:
        raise ValueError(f"invalid driving action {action}")
    if action >= 96:
        r = action - 96
        return [r % 4, 3, r // 4 % 2, r // 8 % 2, r // 16 % 2]
    if action >= 72:
        chord = action - 72
        return [3, chord % 3, chord // 3 % 2, chord // 6 % 2, chord // 12 % 2]
    return [action % 3, action // 3 % 3, action // 9 % 2, action // 18 % 2, action // 36 % 2]


def checkpoint_heads(checkpoint):
    rows = checkpoint["policy"]["actor.4.bias"].shape[0]
    heads = checkpoint.get("heads")
    if heads is None:
        heads = next((list(h) for h in (HEADS, V1_HEADS, LEGACY_HEADS) if sum(h) == rows), None)
    heads = list(heads) if heads else None
    if heads not in (LEGACY_HEADS, V1_HEADS, HEADS) or sum(heads) != rows:
        raise ValueError(f"unsupported policy action heads {heads} ({rows} outputs)")
    return heads


def policy_weights(checkpoint, heads, expand=False):
    """Expand the actor's accel head (kart-train's heads -> this copy's); leave the trunk, critic and normaliser untouched.

    The new "re-press up" logit is a copy of the "up" logit minus REPRESS_LOGIT_OFFSET: always below "up", so every
    deterministic decision is the one the checkpoint made, while sampling tries the re-press 5% of the time it would hold up.
    Initialising a new run resets Adam; resuming a run must keep its head sizes.
    """
    previous = checkpoint_heads(checkpoint)
    weights = checkpoint["policy"]
    if previous == list(heads):
        return weights
    if not expand or previous != V1_HEADS or list(heads) != HEADS:
        raise ValueError(f"cannot load action heads {previous} as {heads}; use --init with a new run to expand the accel head")
    updated = dict(weights)
    at = previous[0] + previous[1]   # first logit after the accel head
    for suffix in ("weight", "bias"):
        key = f"actor.4.{suffix}"
        old = weights[key]
        new = old.new_empty((old.shape[0] + 1, *old.shape[1:]))
        new[:at], new[at + 1:], new[at] = old[:at], old[at:], old[previous[0] + 1]
        if suffix == "bias":
            new[at] -= REPRESS_LOGIT_OFFSET
        updated[key] = new
    return updated


def observation_weights(weights, obs_dim, expand=False):
    """Load the 84-input layout; a kart-train checkpoint (82 inputs) gets two zero-weight columns and the two timers' normaliser."""
    old_dim = len(weights["obs_mean"])
    if old_dim == obs_dim:
        return weights
    if expand and old_dim == BASE_OBS_DIM and obs_dim == OBS_DIM:
        updated = dict(weights)
        for key in ("actor.0.weight", "critic.0.weight"):
            old = weights[key]
            updated[key] = torch.cat([old, old.new_zeros(old.shape[0], OBS_DIM - BASE_OBS_DIM)], dim=1)
        updated["obs_mean"] = torch.cat([weights["obs_mean"], weights["obs_mean"].new_tensor(NEW_OBS_MEAN)])
        updated["obs_var"] = torch.cat([weights["obs_var"], weights["obs_var"].new_tensor(NEW_OBS_VAR)])
        return updated
    raise ValueError(f"cannot load {old_dim} observations; this copy needs {obs_dim} inputs (82 expands with --init)")
'''


# ---------------------------------------------------------------- bench/kartrl.ts: the first corner
FIRST_CORNER_TS = '''/** The section after the first corner of a lap (tools/first-corner.mjs in the TAS repo runs the same rule on the tool's physics data and prints the numbers).
 *  `loop`: the lap's sections in order; `turn`: degrees (+ left) each one turns by: the bend inside it, first frame to last, plus the bend into it from the section before. Sections that turn 4 degrees or more
 *  are put in a run while the next one is at most two sections further and turns the same way; the first run that adds up to 25 degrees or more is the corner (a track with none:
 *  its first run, else a quarter of the lap). The start rewards go on until the kart enters the section after it. */
export function firstCornerEnd(loop: number[], turn: number[]): number {
  const runs: { to: number; deg: number }[] = [];
  let run: { to: number; deg: number } | undefined;
  turn.forEach((deg, i) => {
    if (Math.abs(deg) < 4) return;
    if (run && Math.sign(run.deg) === Math.sign(deg) && i - run.to <= 2) { run.to = i; run.deg += deg; }
    else { run = { to: i, deg }; runs.push(run); }
  });
  const found = runs.find(r => Math.abs(r.deg) >= 25) ?? runs[0];
  return loop[found ? Math.min(found.to + 1, loop.length - 1) : Math.floor(loop.length / 4)]!;
}

'''

# ---------------------------------------------------------------- bench/kartrl.ts: wall stretches
WALL_STRETCH_TS = '''/** Stretches of the lap where a wall hit costs extra (env KT_WALL_STRETCHES, training workers only, TAS repo #32): route sections from..to, both included;
 *  from > to is a stretch across the start line. `cost` is metres per touching decision, on top of wallPenalty. */
export interface WallStretch { from: number; to: number; cost: number }

/** The extra cost of a hit whose decision began in route section `before` and ended in `after`: a stretch counts when either is inside it (as localSectionStart/End do),
 *  the dearer one where stretches meet. */
export function stretchCost(stretches: readonly WallStretch[] | undefined, before: number, after: number): number {
  let cost = 0;
  for (const s of stretches ?? []) {
    const inside = (n: number) => s.from <= s.to ? n >= s.from && n <= s.to : n >= s.from || n <= s.to;
    if ((inside(before) || inside(after)) && s.cost > cost) cost = s.cost;
  }
  return cost;
}

'''


def patch_ski_lift(kenv, bench):
    shutil.copyfile(Path(__file__).resolve().parents[2] / "tools" / "warp-next.mjs", bench / "warp-next.mjs")
    kenv = sub(kenv, 'import { NormalRaceCoordinator } from "./src/vehicle/normal-race-coordinator.ts";\n',
               'import { NormalRaceCoordinator } from "./src/vehicle/normal-race-coordinator.ts";\n'
               'import { WarpNextController } from "./src/vehicle/warp-next-controller.ts";\nimport { WarpNext } from "./warp-next.mjs";\n', "kartenv warp import")
    kenv = sub(kenv, 'const HANDLED_SURFACES = new Set([...PASSIVE_SURFACES, "rail", "rail-rain"]);',
               '// "warpnext": the ski lift, wired below (warp-next.mjs).\nconst HANDLED_SURFACES = new Set([...PASSIVE_SURFACES, "rail", "rail-rain", "warpnext"]);', "kartenv handled surfaces")
    kenv = sub(kenv, "  v: any; coord: any; acc!: DrivingInputAccumulator;\n",
               "  v: any; coord: any; acc!: DrivingInputAccumulator;\n"
               "  /** The ski lift's warp (warp-next.mjs): the coordinator's route-tag sink and the per-tick controller. */\n"
               "  readonly warp: any = new WarpNext(WarpNextController, { vehicle: () => this.v, world: () => this.world, coordinator: () => this.coord, now: () => this.now });\n",
               "kartenv warp field")
    sink = '    this.coord = new NormalRaceCoordinator("solo", this.world, v, () => {},\n'
    if kenv.count(sink) != 2:
        raise SystemExit(f"patch 'kartenv warp sink': expected the coordinator construction twice (reset, resetAt), found {kenv.count(sink)}. Upstream changed: re-derive the patch.")
    kenv = kenv.replace(sink, '    this.coord = new NormalRaceCoordinator("solo", this.world, v, this.warp.tag,\n')
    kenv = sub(kenv, "  reset(preStart?: (msToStart: number) => Keys, startSlot?: number): Obs {\n    const v: any = this.newVehicle();\n",
               "  reset(preStart?: (msToStart: number) => Keys, startSlot?: number): Obs {\n    this.warp.reset();\n    const v: any = this.newVehicle();\n", "kartenv warp reset")
    # driving-loop.ts: the controller runs after the physics step and the route pass (and updateModeInventory), before the animation input is read.
    kenv = sub(kenv, "    this.runCoordinator();\n    v.updateModeInventory();\n    const input = v.consumeKartAnimationInput();\n",
               "    this.runCoordinator();\n    v.updateModeInventory();\n    this.warp.tick();\n    const input = v.consumeKartAnimationInput();\n", "kartenv warp tick")
    # The game's low-speed reset needs the reset interaction, which a warp in progress turns off (vehicle-commands.ts isVehicleLowSpeedAutomaticResetActive).
    kenv = sub(kenv, "      const lowSpeedWithThrottle = (this.held.up || this.held.down) &&\n",
               "      const lowSpeedWithThrottle = (this.held.up || this.held.down) && v.runtime.automaticResetInteractionActive &&\n", "kartenv warp low-speed reset")
    return kenv


LIFT_CARRY_TS = '''/** The ski lift has the kart (TAS repo #28): the game's warp-next-controller.ts phases 1 to 3, from the tick the kart enters the warpnext section until the
 *  tick that moves it to the next section 3 s later. The kart has no drive there and the lift moves it whatever it does (phase 4 is the second after the move,
 *  where it drives again). */
export function liftCarrying(controller: { phase: number }): boolean { return controller.phase >= 1 && controller.phase <= 3; }

'''


def patch_lift_carry(rl):
    """The ski lift (TAS repo #28). Measured on ice_R01 (kt-lift-check.ts): a kart that enters the lift at speed hits the lift's end wall about 0.3 s later, every
    time, and at 200 km/h bounces back ~90 km/h; the route distance then reads 4949 m against a best of 5511 m and the reverse guard ended the episode `stuck`
    (8 of 9 scripted entries; the ninth came in at 50 km/h) while the game would have moved the kart 3 s after it entered. The owner (2026-12-12): the lift is a dead-end
    teleport, a hit inside it is normal. So while the lift has the kart (liftCarrying, per tick at the tick's start): no wall costs (the per-decision wall
    penalty with its section and stretch extras, the wall speed-loss penalty), no throttle-off cost (KT_LIFT_PENALTY, charged for the ticks off the lift only),
    and the stall, creep and reverse clocks stand still. The observation's wall flag is untouched. A kart that stops short of the lift is never on it: unchanged."""
    rl = sub(rl, "export class RlEnv {\n", LIFT_CARRY_TS + "export class RlEnv {\n", "lift carry function")
    rl = sub(rl, '    let wall = false, ended = "";\n',
             '    let wall = false, ended = "";\n'
             "    // wallPaid: a wall contact on a tick the lift did not have the kart; liftTicks: ticks that began on the lift (liftCarrying).\n"
             "    let wallPaid = false, liftTicks = 0;\n", "lift carry counters")
    rl = sub(rl, "      const o = this.env.step(tickKeys);\n",
             "      const lifted = liftCarrying(this.env.warp.controller);\n      const o = this.env.step(tickKeys);\n", "lift carry tick start")
    rl = sub(rl, "      wall ||= o.wall;\n",
             "      wall ||= o.wall;\n      if (lifted) liftTicks++; else wallPaid ||= o.wall;\n", "lift carry tick wall")
    rl = sub(rl, "    this.steps++;\n",
             "    this.steps++;\n"
             "    // While the lift has the kart the stall, creep and reverse clocks stand still: the lift moves the kart whatever it does.\n"
             "    const lifting = liftTicks > 0 || liftCarrying(this.env.warp.controller);\n"
             "    if (lifting) { this.bestStep++; this.creepStep++; }\n", "lift carry clocks")
    rl = sub(rl, "    const reversed = guard.reversed;\n", "    const reversed = guard.reversed && !lifting;\n", "lift carry reverse")
    rl = sub(rl, "- (wall ? REWARD_PER_M * wallPenalty : 0);\n", "- (wallPaid ? REWARD_PER_M * wallPenalty : 0);\n", "lift carry wall penalty")
    rl = sub(rl, "    if (wall && this.options.wallSpeedPenalty) {\n", "    if (wallPaid && this.options.wallSpeedPenalty) {\n", "lift carry wall speed penalty")
    rl = sub(rl, "reward -= REWARD_PER_M * this.options.liftPenalty * this.options.repeat / PENALTY_TICKS;",
             "reward -= REWARD_PER_M * this.options.liftPenalty * (this.options.repeat - liftTicks) / PENALTY_TICKS;", "lift carry throttle-off cost")
    return rl


def patch_still_roads(kenv, bench):
    """Still movable roads (#24). Upstream (stationary-roads.ts) joins a road tagged movable that never moves into the static collision,
    with the movable tag dropped and the extraction's float32 vertices. The game runs every movable road as a MovingTrackSurface
    (vehicle/load-track-map.ts movingRoadTriangles): vertices from the node's scene matrix, normals recomputed, ties won over the static
    surface. The two differ by one float32 step, enough to part the kart from the game's a few seconds after such a road (fairy_R02 frame
    1454). The copy keeps the same rule for which roads are still and gives the world the game's surface for them, rebased once, as the
    tool does (tools/kart-tracks.mjs settleStillRoads, trackWorld). Tracks without still roads build the same world as before."""
    scene = read(bench / "obstacle-scene.ts")
    for signature in ("function baseTransform(node: any): TrackTransform {", "function composeMatrix(transform: TrackTransform): number[] {",
                      "function multiply(a: number[], b: number[]): number[] {"):
        scene = sub(scene, f"\n{signature}", f"\nexport {signature}", f"obstacle-scene export {signature.split('(')[0][9:]}")
    write(bench / "obstacle-scene.ts", scene)

    roads = read(bench / "stationary-roads.ts")
    roads = sub(roads, 'import { isMovableRoad, roadDescriptorIssue, staticRoadIssue } from "./src/resources/track-road-descriptor.ts";\n',
                'import { isMovableRoad, roadDescriptorIssue } from "./src/resources/track-road-descriptor.ts";\n', "stationary-roads import")
    roads = sub(roads, 'import type { TrackRouteSummary } from "./src/resources/track-model-admission.ts";\n',
                'import type { TrackRouteSummary } from "./src/resources/track-model-admission.ts";\n'
                'import { MovingTrackSurface } from "./src/world/moving-track-surface.ts";\n'
                'import { baseTransform, composeMatrix, multiply } from "./obstacle-scene";\n', "stationary-roads surface import")
    roads = sub(roads, '/** Preserve raw resources; project only proven stationary faces into static collision. */\n'
                       'export function admitStationaryRoads(road: TrackRouteSummary): {\n  road: TrackRouteSummary;',
                '/** Preserve raw resources; proven stationary faces go to road.stillRoadTriangles as they are (stillRoadSurface), out of the static collision. */\n'
                'export function admitStationaryRoads(road: TrackRouteSummary): {\n  road: TrackRouteSummary & { stillRoadTriangles?: any[] };', "stationary-roads signature")
    roads = sub(roads, "  const descriptors = new Map<RoadDescriptor, RoadDescriptor>();\n", "", "stationary-roads descriptors")
    roads = sub_re(roads, r"    let projected = descriptors\.get\(descriptor\);\n.*?    triangles\.push\(\{ \.\.\.triangle, roadDescriptor: projected \}\);\n",
                   "    triangles.push(triangle);\n", "stationary-roads keep")
    roads = sub(roads, "    road: { ...road, collisionTriangles: [...road.collisionTriangles, ...triangles],\n      deferredRoadTriangles: deferred,\n"
                       "      collisionStats: { ...road.collisionStats,\n        admittedTriangleCount: road.collisionTriangles.length + triangles.length,\n"
                       "        deferredTriangleCount: deferred.length },\n",
                "    road: { ...road, stillRoadTriangles: triangles,\n      deferredRoadTriangles: deferred,\n"
                "      collisionStats: { ...road.collisionStats, deferredTriangleCount: deferred.length },\n", "stationary-roads result")
    roads = sub(roads, "    rejected: rejections,\n  };\n}\n", '''    rejected: rejections,
  };
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** The world matrix the game's scene gives a model node (resources/track-scene-assembly.js buildNode): identity times each local matrix down the lineage. */
function sceneWorldMatrix(mesh: RoadMeshRef): number[] {
  const lineage: any[] = [];
  for (let m: RoadMeshRef | undefined = mesh; m; m = m.parent) lineage.unshift(m.node);
  return lineage.reduce((world, node) => multiply(world, composeMatrix(baseTransform(node))), IDENTITY);
}

/** The game's MovingTrackSurface for the still roads, over their nodes' scene matrices, rebased the way the game's resetSceneClock does. The matrices
 *  never change, so the game's per-frame update (stage-update.ts updateMovingRoads) would publish the same values again and is not run. */
export function stillRoadSurface(triangles: readonly any[], obbQuery: any): MovingTrackSurface {
  const matrices = new Map(triangles.map(t => [t.origin.mesh.node, sceneWorldMatrix(t.origin.mesh)] as [object, number[]]));
  const surface = new MovingTrackSurface(triangles as any, node => matrices.get(node), obbQuery, { p3553ObbQuery: obbQuery });
  surface.rebase();
  return surface;
}
''', "stationary-roads surface")
    write(bench / "stationary-roads.ts", roads)

    kenv = sub(kenv, 'import { admitStationaryRoads, type StationaryRoadAdmission } from "./stationary-roads";\n',
               'import { admitStationaryRoads, stillRoadSurface, type StationaryRoadAdmission } from "./stationary-roads";\n', "kartenv still-road import")
    kenv = sub(kenv, '      makeObstacleSurface: () => { throw new Error("obstacle not wired"); },\n    } as any);\n',
               '      makeObstacleSurface: () => { throw new Error("obstacle not wired"); },\n    } as any);\n'
               '    // Still movable roads as the game runs them (TAS repo #24, stationary-roads.ts stillRoadSurface).\n'
               '    if (road.stillRoadTriangles) this.world.movingSurface = stillRoadSurface(road.stillRoadTriangles, this.world.triangleObbQuery);\n',
               "kartenv still-road surface")
    return kenv


def patch_game_model(bench):
    """The model file the game races. KartSim always races the ice tracks that ship a Christmas model (track_xmas.1s: other
    sections, other collision triangles) on that model (client/src/resources/xmas-theme.ts, vehicle/load-track-map.ts);
    upstream's trainer reads track.1s, so a race trained there does not replay in the game. Both readers follow the game here."""
    extract = read(bench / "rho-extract.ts")
    extract = sub(extract, 'import { Rho5Reader } from "./src/codecs/rho5";\n',
                  'import { Rho5Reader } from "./src/codecs/rho5";\nimport { isXmasTrack } from "./src/resources/xmas-theme";\n', "rho-extract xmas import")
    extract = sub(extract, 'const trackFile = reverse && file === "track.1s" ? "track_rvs.1s" : file;\n',
                  'const plainFile = reverse && file === "track.1s" ? "track_rvs.1s" : file;\n'
                  'const xmasFile = isXmasTrack(sourceTrackId) && ["track.1s", "track_rvs.1s"].includes(plainFile) ? plainFile.replace("track", "track_xmas") : "";\n'
                  'const shipped = (name: string) => (index.rho as any[]).some(r => r.name.toLowerCase() === `track_${sourceTrackId}.rho`.toLowerCase() && r.files.some((f: any) => f.path === name))\n'
                  '  || (index.rho5 ?? []).some((pack: any) => pack.files.some((f: any) => f.path.toLowerCase() === `track_/${sourceTrackId}/${name}`.toLowerCase()));\n'
                  'const trackFile = xmasFile && shipped(xmasFile) ? xmasFile : plainFile;\n', "rho-extract xmas model")
    write(bench / "rho-extract.ts", extract)

    info = read(bench / "track-info.ts")
    info = sub(info, 'import { Rho5Reader } from "./src/codecs/rho5";\n',
               'import { Rho5Reader } from "./src/codecs/rho5";\nimport { isXmasTrack } from "./src/resources/xmas-theme";\n', "track-info xmas import")
    info = sub(info, '    const sourcePath = entry.kind === "rho5"\n      ? `${entry.folder}/${reverse ? "track_rvs.1s" : "track.1s"}`\n      : reverse ? "track_rvs.1s" : "track.1s";\n',
               '    const plainFile = reverse ? "track_rvs.1s" : "track.1s", folder = entry.kind === "rho5" ? `${entry.folder}/` : "";\n'
               '    const xmasPath = `${folder}${plainFile.replace("track", "track_xmas")}`;\n'
               '    const sourcePath = isXmasTrack(sourceTrack) && entry.archive.files.some((file: any) => file.path.toLowerCase() === xmasPath.toLowerCase()) ? xmasPath : `${folder}${plainFile}`;\n',
               "track-info xmas model")
    write(bench / "track-info.ts", info)


def patch_bench(bench):
    patch_game_model(bench)
    whole_file(bench / "action-space.ts", "2409466f306ac73a", ACTION_SPACE_TS, "action-space.ts")

    # ---- kartenv.ts: the AI board's countdown, the TAS key order, and the re-press (the two --tas-exact patches of kt-export-keys.py)
    kenv = read(bench / "kartenv.ts")
    kenv = sub(kenv, "export interface Keys { up?: boolean; down?: boolean; left?: boolean; right?: boolean; drift?: boolean; boost?: boolean; exceed?: boolean }",
               "export interface Keys { up?: boolean; down?: boolean; left?: boolean; right?: boolean; drift?: boolean; boost?: boolean; exceed?: boolean;\n"
               "  /** Release the throttle and press it again in the same millisecond (the TAS value 2); only acts when up is held. */\n  repressUp?: boolean }\n"
               "/** One tick of a TAS key file; every key but steer is 0 released, 1 held, 2 released and pressed again in the tick. */\n"
               "export type TasFrame = readonly [steer: 0 | 1 | 2 | 3, up: number, drift: number, boost: number, exceed: number, down?: number];",
               "Keys.repressUp")
    kenv = sub_re(kenv, r"    for \(let i = 0; i < this\.preStartTicks; i\+\+\) \{.*?    v\.synchronizeClock\(this\.now\);\n", '''    // The AI board's countdown, the tool's only start (issue #11; tools/keyboard-env.mjs countdown()): the kart is locked, the first step at
    // GO - 7000 only sets the race clock, then 437 steps of 16 ms, GO - 6984 ... GO - 8 (the last falls 8 ms before GO). GO only releases the lock
    // and synchronizes the vehicle clock, no physics step runs there, and the first driven step advances the following 16 ms. Moving obstacles are
    // updated all through it and rendered at GO (ObstacleManager.run is the step, then the render).
    this.startAt = this.now;
    const go = this.startAt;
    v.clock.lastMs = 0;
    this.now = go - 7000; this.runCoordinator();
    for (let t = go - 7000 + this.tickMs; t < go; t += this.tickMs) { this.now = t; this.runCoordinator(); }
    v.setRaceMotionLocked(false);
    this.now = go;
    const synchronize = () => v.synchronizeClock(go);
    if (this.obstacles) this.obstacles.run(this.world, go, synchronize); else synchronize();
''', "kartenv countdown")
    kenv = sub(kenv, "this.startAt = this.now + this.preStartTicks * this.tickMs;", "this.startAt = this.now;", "kartenv startAt")
    # Moving obstacles at GO as the game has them (#26): the page re-anchors its scene at START - START_OBSTACLE_PHASE_MS (timeattack/action-dispatch.ts
    # resetSceneClock), measured frame by frame against the game (tools/tas-verify-track.mjs); upstream's `+ tickMs` belongs to its own 30-tick warm-up.
    kenv = sub(kenv, "this.obstacles?.reset(this.startAt + this.tickMs - START_OBSTACLE_PHASE_MS);",
               "this.obstacles?.reset(this.startAt - START_OBSTACLE_PHASE_MS);", "kartenv obstacle phase")
    kenv = sub_re(kenv, r"  private applyKeys\(keys: Keys\): void \{.*?\n  \}\n", '''  private applyKeys(keys: Keys): void {
    // TAS order (tools/keyboard-env.mjs pressKeys): one tick's releases first, then its presses, each in slot order.
    // A re-press of a held throttle is a release and a press of that slot.
    const events: { action: number; down: boolean }[] = [];
    const slots = ["left", "right", "up", "drift", "boost", "exceed", "down"] as const;
    const action = Object.fromEntries(KEY_ORDER) as Record<keyof Keys, number>;
    const repress = !!keys.repressUp && !!keys.up && !!this.held.up;
    for (const down of [false, true]) {
      for (const name of slots) {
        if ((!!keys[name] === down && down !== !!this.held[name]) || (name === "up" && repress) || (!!this.rePress[name] && !!keys[name] && !!this.held[name]))
          events.push({ action: action[name], down });
      }
    }
    for (const name of slots) this.held[name] = !!keys[name];
    if (events.length) this.acc.dispatch(events, effect => this.route(effect));
  }
''', "kartenv applyKeys")
    # ---- the race's keys as TAS frames, kept per tick (kartrl.ts logFinish saves a record training race's frames to train-records/)
    kenv = sub(kenv, '    if (this.dualBoost === "assist") this.lastTap = this.tapDualBooster(keys);\n    this.applyKeys(keys);\n',
               '    if (this.dualBoost === "assist") this.lastTap = this.tapDualBooster(keys);\n    this.recordFrame(keys);\n    this.applyKeys(keys);\n', "kartenv record call")
    kenv = sub(kenv, "  private applyKeys(keys: Keys): void {\n", '''  /** The race's keys as TAS frames ([steer 0-3, up, drift, ctrl, charger, down]; 0 released, 1 held, 2 re-pressed), one per tick from GO, written the way
   *  tools/kt-keys-to-frames.mjs writes an export's ticks: a dual-booster tap on a released key is one held frame, on a held key a re-press. */
  tasFrames: number[][] = [];
  private tasHeld: Record<string, boolean> = {};
  private recordFrame(keys: Keys): void {
    if (this.now - this.startAt <= this.tickMs + 1e-6) { this.tasFrames = []; this.tasHeld = {}; }  // the first tick after GO
    const frame = [(keys.left ? 1 : 0) | (keys.right ? 2 : 0)];
    for (const name of ["up", "drift", "boost", "exceed", "down"] as const) {
      const want = !!keys[name];
      const pressed = (want && !this.held[name]) || (name === "up" && !!keys.repressUp && want && !!this.held.up) || (name === "boost" && this.lastTap !== undefined) ||
        (!!this.rePress[name] && want && !!this.held[name]);
      const value = want || pressed ? (pressed && this.tasHeld[name] ? 2 : 1) : 0;
      this.tasHeld[name] = value >= 1;
      frame.push(value);
    }
    this.tasFrames.push(frame);
  }

  private applyKeys(keys: Keys): void {
''', "kartenv record frames")
    kenv = sub(kenv, "  step(keys: Keys): Obs {\n    this.lastTap = undefined;\n", '''  stepFrame([steer, up, drift, boost, exceed, down = 0]: TasFrame): Obs {
    this.lastTap = undefined;
    if (this.done) return this.obs(false);
    this.now += this.tickMs;
    const keys: Keys = { left: steer === 1 || steer === 3, right: steer === 2 || steer === 3, up: up > 0, drift: drift > 0, boost: boost > 0, exceed: exceed > 0, down: down > 0 };
    this.rePress = { up: up === 2, drift: drift === 2, boost: boost === 2, exceed: exceed === 2, down: down === 2 };
    this.recordFrame(keys);
    this.applyKeys(keys);
    this.rePress = {};
    return this.advance();
  }
  private rePress: Record<string, boolean> = {};

  step(keys: Keys): Obs {
    this.lastTap = undefined;
''', "kartenv stepFrame")
    kenv = patch_ski_lift(kenv, bench)
    kenv = patch_still_roads(kenv, bench)
    write(bench / "kartenv.ts", kenv)

    # ---- obstacle-scene.ts: a movable's root is posed as the game poses it (#26): by the ToMovableObject's own transform (vehicle/load-track-map.ts
    # rootPoseOverrides), a PRS channel the node lacks falls back to that transform's decomposition (readPoseOverrideFallback). Upstream reads the
    # root node's own transform; the two differ by float rounding, one float32 step of a triangle vertex now and then.
    scene = read(bench / "obstacle-scene.ts")
    scene = sub(scene, "interface NodeState {\n  node: any;\n  base: TrackTransform;\n", "interface NodeState {\n  node: any;\n  base: TrackTransform;\n  fallback: TrackTransform;\n", "obstacle-scene NodeState")
    scene = sub(scene, "function buildNode(node: any): NodeState {\n  const prs = node.slotOccurrences?.[1]?.value;\n  const animated = prs && isTrackPrs(prs) ? prs : undefined;\n  return {\n    node, base: baseTransform(node), prs: animated,\n",
               '''/** The game's readPoseOverrideFallback: basis columns made unit length, their lengths multiplied into the scale. */
function poseOverrideFallback({ position, basis, scale }: TrackTransform): TrackTransform {
  const column = (s: number) => { const h = Math.hypot(basis[0]![s]!, basis[1]![s]!, basis[2]![s]!); return h === 0 ? 1 : h; };
  const [a, b, c] = [column(0), column(1), column(2)] as [number, number, number];
  return { position: [...position], basis: basis.map(row => [row[0]! / a, row[1]! / b, row[2]! / c]),
    scale: [scale[0]! * a, scale[1]! * b, scale[2]! * c] };
}

function buildNode(node: any, override?: TrackTransform): NodeState {
  const prs = node.slotOccurrences?.[1]?.value;
  const animated = prs && isTrackPrs(prs) ? prs : undefined;
  const base = override
    ? { position: Array.from(override.position), scale: Array.from(override.scale), basis: override.basis.map(row => Array.from(row)) }
    : baseTransform(node);
  return {
    node, base, fallback: override ? poseOverrideFallback(base) : base, prs: animated,
''', "obstacle-scene buildNode")
    scene = sub(scene, "    children: (node.children ?? []).map(buildNode), matrix: [],\n", "    children: (node.children ?? []).map((child: any) => buildNode(child)), matrix: [],\n", "obstacle-scene children")
    scene = sub(scene, "? sampleTrackPrs(state.prs, state.runtime, timeMs, state.base)\n", "? sampleTrackPrs(state.prs, state.runtime, timeMs, state.fallback)\n", "obstacle-scene fallback")
    scene = sub(scene, "const root = buildNode(object.object);", "const root = buildNode(object.object, object.transform);", "obstacle-scene root pose")
    write(bench / "obstacle-scene.ts", scene)

    # ---- kartrl.ts: re-press action (window only), mini-boost starts from the timer, two more observations
    rl = read(bench / "kartrl.ts")
    rl = sub(rl, "export const OBS_DIM = CAR_DIM + N_GATES * 5 + RAY_DEG.length * 2;\n",
             "export const OBS_DIM = CAR_DIM + N_GATES * 5 + RAY_DEG.length * 2;\n"
             "/** The trainer's 82 inputs plus two drift-exit timers: the window that arms a pressed throttle, and the running mini-boost. */\n"
             "export const REPRESS_OBS_DIM = FINISH_OBS_DIM + 2;\n"
             "/** Link reward (miniBoostReward, metres per second): a re-press while a mini-boost still runs puts its timer (driftLifecycleB44) back up, and every\n"
             " *  second of boost that adds pays. A tap that comes late adds half a second, the taps of a burst a few hundredths each, so a burst pays what it adds. */\n"
             "/** A mini-boost that starts over a running nitro ends the nitro (vehicle-commands forward-up): measured -9 m after 2 s on average, paid back as this many metres. */\n"
             "export const OVER_NITRO_M = 4;\n"
             "/** Nitro break (nitroBreak, KT_NITRO_BREAK): the game's state timer (stateRemainingMs) counts down this many milliseconds per tick, so a boost with no more than this left\n"
             " *  ends by itself in the tick whatever the keys do. Not an early end. */\n"
             "export const NITRO_TICK_MS = 16;\n"
             "/** Slide pay (slipReward, KT_SLIP_REWARD): a drift pays for its trigger time and the first SLIP_PAID_S seconds of its gauge window (where the game weighs the gauge 3, then 1.5,\n"
             " *  then 1/(2 t): later a slide fills it ever more slowly, so a long shallow slide must not keep paying); SLIP_TICK_S is one tick of the game's clock.\n"
             " *  SLIP_TRIGGER_FLOOR: in the trigger time a tick pays as if the kart slid at least this fast (m/s). Measured on the village reference's start swing replayed on forest_I04:\n"
             " *  the six decisions of the trigger time slide 0 to 14 m/s and fill no gauge, so without the floor they pay next to nothing and a policy never holds the key through them. */\n"
             "export const SLIP_PAID_S = 0.5, SLIP_TICK_S = 0.016, SLIP_TRIGGER_FLOOR = 20;\n", "kartrl OBS")
    rl = sub(rl, "this.obs = new Float32Array(FINISH_OBS_DIM);", "this.obs = new Float32Array(REPRESS_OBS_DIM);", "kartrl obs array")
    rl = sub(rl, "      this.env.resetAt(s.section, { position: { x, y, z }, forward, up: { x: 0, y: 1, z: 0 } });\n",
             "      this.env.warp.reset();\n      this.env.resetAt(s.section, { position: { x, y, z }, forward, up: { x: 0, y: 1, z: 0 } });\n", "kartrl warp reset on practice start")
    rl = sub(rl, "private gauge = 0; private boosters = 0; private miniBoostActive = false; private missingGroundSteps = 0;",
             "private gauge = 0; private boosters = 0; private miniBoostActive = false; private missingGroundSteps = 0;\n"
             "  /** Since the last reward: seconds the mini-boost timer (driftLifecycleB44) was put back up while the boost still ran, and mini-boosts started over a nitro. */\n"
             "  private linkExtendS = 0; private overNitro = 0; private lastB44 = 0;\n"
             "  /** Of the decision just taken (KT_SLIP_REWARD): sideways metres slid while it paid, and the ticks it did not pay because a booster slot was in hand / a nitro was burning. */\n"
             "  private slipM = 0; private slipSlotTicks = 0; private slipBurnTicks = 0;\n"
             "  /** Of the decision just taken: metres charged for nitros it cut short (KT_NITRO_BREAK), and the gauge gained on its ticks that began with no slot in hand and no nitro burning (KT_GAUGE_WHEN_EMPTY). */\n"
             "  private nitroBreakM = 0; private gaugePaid = 0;\n"
             "  /** This episode, for train-finishes.csv: wall contacts, decisions ending in a drag-slide, link restarts, seconds of boost they added. */\n"
             "  private epWalls = 0; private wallPrev = false; private epDrag = 0; private epLinks = 0; private epLinkS = 0;\n"
             "  /** LS stage (KT_START_SHAPE, KT_CORNER; docs/kt-repress.md): the start-only gauge and nitro reward, the corner practice episode and the head-on hit that ends it. */\n"
             "  private startWindow = false; private nitroPaid = false; private shapeGauge = 0; private shapeBoosters = 0;\n"
             "  /** The start rewards' window: the kart has been in a section before the window's end (it waits for GO behind the line, in the lap's last section). */\n"
             "  private startInLap = false;\n"
             "  /** For train-starts.csv: seconds after GO at which the first drift began and the first nitro burned while the window was open; -1 = neither. */\n"
             "  private startDriftS = -1; private startNitroS = -1;\n"
             "  private cornerEpisode = false; private cornerStart = -1; private cornerEnd = -1; private contactAge = -1; private contactFromKmh = 0; private epReward = 0;", "kartrl fields")
    rl = sub(rl, "    this.miniBoostActive = this.env.v.runtime.physicsState === 2;\n    this.exceeding",
             "    this.miniBoostActive = this.env.v.runtime.physicsState === 2;\n"
             "    this.lastB44 = this.env.v.runtime.driftLifecycleB44 > 0 ? this.env.v.runtime.driftLifecycleB44 : 0; this.linkExtendS = 0; this.overNitro = 0;\n"
             "    this.epWalls = 0; this.wallPrev = false; this.epDrag = 0; this.epLinks = 0; this.epLinkS = 0;\n"
             "    this.contactAge = -1; this.contactFromKmh = 0; this.epReward = 0;\n"
             "    this.startWindow = this.official && !!this.options.startShape; this.nitroPaid = false; this.startInLap = false; this.startDriftS = -1; this.startNitroS = -1; this.shapeGauge = this.gauge; this.shapeBoosters = this.boosters;\n"
             "    this.exceeding", "kartrl reset")
    # LS stage, reset side: about `share` of the practice resets start a few sections before a wall corner, already moving, almost on the line
    rl = sub(rl, "    if (this.official) this.env.reset();\n    else {\n",
             "    const corner = this.options.corner;\n"
             "    const cornerPool = !this.official && corner && rng() < corner.share\n"
             "      ? starts.filter((p: any) => corner.ranges.some(([a, b]) => p.section >= a && p.section <= b)) : [];\n"
             "    this.cornerEpisode = cornerPool.length > 0; this.cornerStart = -1; this.cornerEnd = -1;\n"
             "    if (this.official) this.env.reset();\n    else {\n", "kartrl corner pool")
    # Saved swing start (env KT_START_KEYS, off unless set; docs/kt-repress.md "The desert human start"): a share of the official starts replay a
    # start template from GO, tick by tick through applyKeys (the TAS key order, so a template plays as in the TAS physics), before the first
    # observation. The policy then learns to drive on from a state it does not reach by itself. The replayed ticks earn nothing; the race clock runs.
    rl = sub(rl, "    if (this.official) this.env.reset();\n    else {\n",
             "    this.startedBy = \"own\"; this.zoneStep = -1; this.gateKmh = -1; this.replayFrames = 0;\n"
             "    if (this.official) {\n"
             "      this.env.reset();\n"
             "      let draw = rng();\n"
             "      const sk = this.options.startKeys, dm = (this.options.demo ?? []).find(d => (draw -= d.share) < 0);\n"
             "      if (dm) {\n"
             "        const demo = RlEnv.demoKeys(dm.file);\n"
             "        const frames = dm.from + Math.floor(rng() * (dm.to - dm.from + 1)), began = Date.now();\n"
             "        for (let i = 0; i < frames; i++) this.env.stepFrame(demo[i]!);\n"
             "        this.startedBy = dm.name; this.replayFrames = frames;\n"
             "        const p = this.env.v.body.position;\n"
             "        this.appendRow(\"train-demo.csv\", \"wall_epoch,decisions,frames,x,y,z,kmh,replay_ms\\n\",\n"
             "          `${frames},${p.x},${p.y},${p.z},${this.env.v.displaySpeedKmh().toFixed(1)},${Date.now() - began}`);\n"
             "      } else if (sk && rng() < sk.share) {\n"
             "        sk.templates ??= JSON.parse(readFileSync(sk.file, \"utf8\")).templates.filter((t: any) => sk.names.includes(t.name)).map((t: any) => t.keys);\n"
             "        const pick = Math.floor(rng() * sk.templates!.length) % sk.templates!.length, keys = sk.templates![pick];\n"
             "        for (const f of keys) this.env.step({ left: f[0] === 1 || f[0] === 3, right: f[0] === 2 || f[0] === 3, up: f[1] > 0, repressUp: f[1] === 2,\n"
             "          drift: f[2] === 1, boost: f[3] === 1, exceed: f[4] === 1, down: f[5] === 1 });\n"
             "        this.startedBy = \"template\"; this.replayFrames = keys.length;\n"
             "        // train-startkeys.csv: the state at the hand-off, to compare with the TAS physics at the template's last frame (cols x, y, z, state)\n"
             "        const p = this.env.v.body.position;\n"
             "        this.appendRow(\"train-startkeys.csv\", \"wall_epoch,decisions,template_index,frames,x,y,z,physics_state\\n\",\n"
             "          `${pick},${keys.length},${p.x},${p.y},${p.z},${this.env.v.runtime.physicsState}`);\n"
             "      }\n"
             "    } else {\n", "kartrl start keys")
    rl = sub(rl, "    this.startWindow = this.official && !!this.options.startShape;",
             "    const shape = this.options.startShape;\n"
             "    this.startWindow = this.official && !!shape && this.startedBy !== \"template\" && (this.startedBy === \"own\" || this.section < this.startEnd(shape));\n"
             "    this.crashSeen = this.env.v.runtime.resultCrashCount;", "kartrl start keys no start shape")
    rl = sub(rl, "  private startWindow = false;", "  private startedBy = \"own\"; private zoneStep = -1; private zoneKmh = 0; private gateKmh = -1; private crashSeen = 0; private replayFrames = 0;\n"
             "  private static readonly demoFiles = new Map<string, TasFrame[]>();\n"
             "  private static demoKeys(file: string): TasFrame[] {\n"
             "    if (!RlEnv.demoFiles.has(file)) RlEnv.demoFiles.set(file, JSON.parse(readFileSync(file, \"utf8\")));\n"
             "    return RlEnv.demoFiles.get(file)!;\n"
             "  }\n"
             "  /** Where the start rewards end: the person's endSection, else the end of the track's first corner (buildTrackInfo's firstCornerEnd). */\n"
             "  private startEnd(shape: { endSection?: number }): number { return shape.endSection ?? this.info.firstCornerEnd!; }\n"
             "  private startWindow = false;", "kartrl start keys field")
    rl = sub(rl, "      const use = pool.length ? pool : starts;\n",
             "      const use = cornerPool.length ? cornerPool : pool.length ? pool : starts;\n", "kartrl corner use")
    rl = sub(rl, "      const side = (rng() * 2 - 1) * 2.5, turn = (rng() * 2 - 1) * 0.15;\n",
             "      if (this.cornerEpisode) { this.cornerStart = s.section; this.cornerEnd = corner!.ranges.find(([a, b]) => s.section >= a && s.section <= b)![2]; }\n"
             "      const spread = this.cornerEpisode ? 0.3 : 1;  // a corner start is on the line (+-0.75 m, +-2.6 deg), not up to 2.5 m and 8.6 deg off it\n"
             "      const side = (rng() * 2 - 1) * 2.5 * spread, turn = (rng() * 2 - 1) * 0.15 * spread;\n", "kartrl corner spread")
    rl = sub(rl, "      if (this.options.flyingStart) {\n        const v = this.env.v, speed = (120 + rng() * 100) / 3.6, velocity = v.body.linearVelocity;\n",
             "      if (this.options.flyingStart || this.cornerEpisode) {\n"
             "        const [lo, hi] = this.cornerEpisode ? corner!.speed : [120, 220];\n"
             "        const v = this.env.v, speed = (lo + rng() * (hi - lo)) / 3.6, velocity = v.body.linearVelocity;\n", "kartrl corner speed")
    rl = sub(rl, '''    const [steer, accel, drift, boost, exceed] = decodeAction(action);
    const keys: Keys = { left: steer === 1 || steer === 3, right: steer === 2 || steer === 3, up: accel === 1, down: accel === 2, drift: drift === 1, boost: boost === 1,
      exceed: exceed === 1 };
    const sectionBefore = this.section;
    let wall = false, ended = "";
    for (let i = 0; i < this.options.repeat; i++) {
      const o = this.env.step(keys);
''', '''    let [steer, accel, drift, boost, exceed] = decodeAction(action);
    // Accel 3 re-presses the throttle in the decision's first tick. Only a drift-exit window (driftLifecycleB50 > 0) turns the press
    // into a mini-boost; anywhere else a release just clears the boost the kart is on (vehicle-commands forward-up), so outside a
    // window it is the plain held throttle (what the old pipeline's guard-repress did).
    const repress = accel === 3 && this.env.v.runtime.driftLifecycleB50 > 0;
    if (accel === 3) accel = 1;
    const keys: Keys = { left: steer === 1 || steer === 3, right: steer === 2 || steer === 3, up: accel === 1, down: accel === 2, drift: drift === 1, boost: boost === 1,
      exceed: exceed === 1, repressUp: repress };
    const holding: Keys = { ...keys, repressUp: false };
    const sectionBefore = this.section;
    let wall = false, ended = "";
    // The start window's own settings (KT_START_SHAPE.wallScale and .slide) apply to the whole decision on the window's state at its START: the block that closes the window
    // runs late in the step, so the decision that closes it still has them, like it still pays the start rewards. Own official starts only, like the wait cost.
    // slipNow: the slide pay setting of this decision, the ordinary one (KT_SLIP_REWARD) or the start's own (shape.slide) if that is larger.
    const startOwn = this.startWindow && this.startedBy === "own" ? this.options.startShape : undefined;
    const slipNow = Math.max(this.options.slipReward ?? 0, startOwn?.slide ?? 0);
    this.slipM = 0; this.slipSlotTicks = 0; this.slipBurnTicks = 0; this.nitroBreakM = 0; this.gaugePaid = 0;
    for (let i = 0; i < this.options.repeat; i++) {
      const rt0 = this.env.v.runtime, st0 = this.env.v.state, before = rt0.physicsState;
      // The two nitro items of TAS repo #33 look at the tick's start: whether a booster slot is in hand or a nitro burns (physicsState 3, 4, 10: the slide pay's own condition),
      // how long the burning boost has left and which kind it is, and the gauge and slots to measure the tick's gain against.
      const burningBefore = before === 3 || before === 4 || before === 10, freeBefore = !(st0.nitro > 0) && !burningBefore;
      const remainingMs = rt0.stateRemainingMs, teamBefore = before === 4 || (before === 10 && rt0.dualBoosterTeam);
      const gaugeBefore = Math.min(st0.boostGauge, 1), slotsBefore = st0.nitro, rescuesBefore = this.env.rescues, tickKeys = i === 0 ? keys : holding;
      const o = this.env.step(tickKeys);
      // Gauge reward only when empty (KT_GAUGE_WHEN_EMPTY): the gain of a tick that began with no slot in hand and no nitro burning, measured as the gauge reward measures a
      // decision (a gauge that fills turns into a slot: no net change; spending a slot is not a loss). A tick that begins with a slot or a burning nitro pays nothing.
      if (this.options.gaugeWhenEmpty && freeBefore) {
        const st = this.env.v.state;
        this.gaugePaid += Math.min(st.boostGauge, 1) - gaugeBefore + Math.max(0, st.nitro - slotsBefore);
      }
      // Nitro break (KT_NITRO_BREAK): a burning nitro or dual boost that the driver's own keys end before it ran out, charged the share of its length it still had at the tick's
      // start (the keys act before the physics tick, so that is what was left when they acted). Two causes only: a mini-boost took over (physicsState 2) or the throttle was released
      // (the release clears the state, vehicle-commands forward-up, and the boost had more than a tick left). A boost that ran out, a finish, a fall or a reset (rescue) costs nothing.
      if (this.options.nitroBreak && burningBefore && !o.done && this.env.rescues === rescuesBefore) {
        const after = this.env.v.runtime.physicsState;
        if (after === 2 || (after === 0 && !tickKeys.up && remainingMs > NITRO_TICK_MS)) {
          const tuning = this.env.v.tuning, fullMs = teamBefore ? tuning.teamBoosterTime : tuning.normalBoosterTime;
          if (fullMs > 0) this.nitroBreakM += this.options.nitroBreak * Math.min(1, remainingMs / fullMs);
        }
      }
      const b44 = this.env.v.runtime.driftLifecycleB44;
      // Slide pay (KT_SLIP_REWARD, TAS repo #33), per tick: a drift the kart is in (activeDrift: the key was taken, the trigger time counts), in its trigger time or the
      // first SLIP_PAID_S seconds of its gauge window, pays the sideways metres slid. Not while a booster slot is in hand (state.nitro) or a nitro / the dual booster burns
      // (physicsState 3, 4, 10; the start boost 1 and the mini-boost 2 do not stop it).
      const rt = this.env.v.runtime;
      if (slipNow && rt.activeDrift && (rt.triggerPhase || rt.driftGaugeElapsed < SLIP_PAID_S)) {
        if (this.env.v.state.nitro > 0) this.slipSlotTicks++;
        else if (rt.physicsState === 3 || rt.physicsState === 4 || rt.physicsState === 10) this.slipBurnTicks++;
        else this.slipM += Math.max(Math.abs(rt.localRightSpeed), rt.triggerPhase ? SLIP_TRIGGER_FLOOR : 0) * SLIP_TICK_S;
      }
      // A link (owner 2026-12-07): the boost timer goes back up while the boost still runs; what it adds, in seconds, is what pays (docs/kt-repress.md,
      // "Link reward"). A first start pays nothing: measured about 0 m in a slide. A start over a running nitro (state 3, 4, 10) ends the nitro and costs.
      if (b44 > this.lastB44 + 1e-6 && this.lastB44 > 0) { this.linkExtendS += b44 - this.lastB44; this.epLinks++; }
      if ((before === 3 || before === 4 || before === 10) && this.env.v.runtime.physicsState === 2) this.overNitro++;
      this.lastB44 = b44 > 0 ? b44 : 0;
''', "kartrl step")
    rl = sub(rl, '''    const miniBoostActive = this.env.v.runtime.physicsState === 2;
    if (this.options.miniBoostReward && miniBoostActive && !this.miniBoostActive)
      reward += REWARD_PER_M * this.options.miniBoostReward;
    this.miniBoostActive = miniBoostActive;
''', '''    const miniBoostActive = this.env.v.runtime.physicsState === 2;
    // A mini-boost over a burning nitro costs OVER_NITRO_M here; with KT_NITRO_BREAK on, the nitro break charges that same event by what the nitro still had, so this one stays out.
    if (this.options.miniBoostReward) reward += REWARD_PER_M * (this.options.miniBoostReward * this.linkExtendS - (this.options.nitroBreak ? 0 : OVER_NITRO_M * this.overNitro));
    // per-episode numbers for runs/<step>/train-finishes.csv (a wall contact is counted once, when it starts; a drag-slide decision is one that ends in the game's flag)
    if (wall && !this.wallPrev) this.epWalls++;
    // LS stage, corner practice: a head-on hit (the kart is `failKmh` slower within 4 decisions of the first touching one; this.speedKmh is still the speed
    // before this decision) ends the episode with the fall penalty. A brush loses a few km/h and does not.
    let cornerFail = false;
    if (this.cornerEpisode) {
      if (wall && !this.wallPrev) { this.contactAge = 0; this.contactFromKmh = this.speedKmh; }
      if (this.contactAge >= 0) {
        if (this.contactFromKmh - this.env.v.displaySpeedKmh() > this.options.corner!.failKmh) cornerFail = true;
        if (++this.contactAge > 3) this.contactAge = -1;
      }
    }
    const zone = this.options.wallEnd;
    if (zone) {
      const inNow = this.section >= zone.from && this.section <= zone.to, inBefore = sectionBefore >= zone.from && sectionBefore <= zone.to;
      if (inNow && !inBefore) { this.zoneStep = this.steps; this.zoneKmh = this.speedKmh; }
      const gate = zone.gate;
      if (gate && inNow && this.section >= gate.section && sectionBefore < gate.section) {
        this.gateKmh = this.env.v.displaySpeedKmh();
        reward -= REWARD_PER_M * gate.mPerKmh * Math.max(0, this.gateKmh - gate.kmh);
      }
      const crashes = this.env.v.runtime.resultCrashCount, hit = (inNow || inBefore) && crashes > this.crashSeen;
      this.crashSeen = crashes;
      if (hit && zone.hitM) reward -= REWARD_PER_M * zone.hitM; else if (hit) cornerFail = true;
      if (hit || (inBefore && !inNow)) {
        const zoneS = this.zoneStep >= 0 ? (this.steps - this.zoneStep) * this.options.repeat * 0.016 : -1;
        if (zone.pace && !hit && zoneS >= 0 && this.section > zone.to) reward += REWARD_PER_M * zone.pace.mPerS * (zone.pace.seconds - zoneS);
        const kind = this.cornerEpisode ? "corner" : !this.official ? "practice" : this.startedBy === "own" || this.startedBy === "template" ? "official" : this.startedBy;
        this.appendRow("train-zone.csv", "wall_epoch,decisions,kind,result,entered,zone_s,entry_kmh,kmh,gate_kmh\\n",
          `${kind},${hit ? "hit" : this.section > zone.to ? "clean" : "back"},${this.zoneStep >= 0 ? 1 : 0},` +
          `${zoneS >= 0 ? zoneS.toFixed(2) : ""},${this.zoneStep >= 0 ? Math.round(this.zoneKmh) : ""},${Math.round(this.env.v.displaySpeedKmh())},${this.gateKmh >= 0 ? Math.round(this.gateKmh) : ""}`);
        this.zoneStep = -1; this.gateKmh = -1;
      }
    }
    this.wallPrev = wall;
    if (this.env.v.runtime.oneSubstepDrift) this.epDrag++;
    this.epLinkS += this.linkExtendS;
    this.linkExtendS = 0; this.overNitro = 0;
    this.miniBoostActive = miniBoostActive;
    // LS stage, start only (official starts, from GO until the kart enters section endSection, after the first corner): the gauge it gained, like --gauge-reward, and a
    // one-off bonus for the nitro it fires in that stretch. Nothing after it, so there is nothing to farm later in the race.
    const shape = this.options.startShape;
    if (shape && this.startWindow) {
      const st = this.env.v.state, gauge = Math.min(st.boostGauge, 1), boosters = st.nitro, phys = this.env.v.runtime.physicsState;
      reward += REWARD_PER_M * shape.gaugeM * (gauge - this.shapeGauge + Math.max(0, boosters - this.shapeBoosters));
      this.shapeGauge = gauge; this.shapeBoosters = boosters;
      const fired = phys === 3 || phys === 4 || phys === 10;
      if (this.startDriftS < 0 && this.env.v.runtime.activeDrift) this.startDriftS = raceMs / 1000;
      if (fired && !this.nitroPaid) { this.nitroPaid = true; this.startNitroS = raceMs / 1000; reward += REWARD_PER_M * shape.nitroM; }
      // Wait cost (waitM, metres per second): every decision of the window that ends with no nitro burned yet. The decision a nitro first burns in is not charged;
      // a start that replays a demo or a template has burned (or not) its nitro before the policy drives, so those starts pay no wait cost.
      else if (!this.nitroPaid && shape.waitM && this.startedBy === "own") reward -= REWARD_PER_M * shape.waitM * this.options.repeat * SLIP_TICK_S;
      // The window ends when the kart comes into section startEnd from the sections before it. At GO it stands behind the line, in the lap's last section, which is
      // past startEnd on every track: until 2026-12-11 only sections under 100 counted as "past", so on a track with fewer than 100 sections (forest_I04) the window
      // closed at the first decision and the start rewards never paid (every row of train-starts.csv was 0.032 s with no gauge).
      if (this.section < this.startEnd(shape)) this.startInLap = true;
      else if (this.startInLap) {
        this.startWindow = false;
        this.logStart(raceMs, boosters + gauge, this.nitroPaid, this.epReward + reward);
      }
    }
''', "kartrl mini-boost reward")
    # one row per training race that runs from the official start to the finish (the stochastic policy), for the panel's training curve
    rl = sub(rl, "    if (ended === \"finished\") { this.outcome = OUTCOME.finished; done = 1; }\n",
             "    if (ended === \"finished\") {\n"
             "      this.outcome = OUTCOME.finished; done = 1; this.logFinish();\n"
             "      // Nitro left over at a finish costs (KT_FINISH_LEFTOVER, metres per booster slot, a part of one for a part of the gauge): the finish is the one moment\n"
             "      // a spent boost is worth nothing more, so a boost still in hand there was a boost not burning on the way (TAS repo #33). Races that end any other way pay nothing.\n"
             "      if (this.options.finishLeftover) reward -= REWARD_PER_M * this.options.finishLeftover * (this.env.v.state.nitro + Math.min(this.env.v.state.boostGauge, 1));\n"
             "    }\n", "kartrl finish log call")
    rl = sub(rl, '    else if (ended === "fell" || this.missingGroundSteps > decisionsFor(MISSING_GROUND_GRACE_TICKS, this.options.repeat)) {\n',
             '    else if (cornerFail) { this.outcome = OUTCOME.fell; reward -= FALL_PENALTY; done = 1; }  // LS: a head-on hit ends a corner-practice episode like a fall\n'
             '    else if (this.cornerEpisode && this.section >= this.cornerEnd && this.section < this.cornerEnd + 25) { this.outcome = OUTCOME.truncated; done = 2; }  // LS: the corner is behind it\n'
             '    else if (ended === "fell" || this.missingGroundSteps > decisionsFor(MISSING_GROUND_GRACE_TICKS, this.options.repeat)) {\n', "kartrl corner end")
    rl = sub(rl, "    return [reward, done];\n  }\n",
             "    this.epReward += reward;\n"
             "    if (done && this.cornerEpisode) this.logCorner(cornerFail ? \"hit\" : done === 2 && this.section >= this.cornerEnd ? \"clean\" : \"other\");\n"
             "    return [reward, done];\n  }\n", "kartrl corner log call")
    rl = sub(rl, "  /** Fills this.obs; returns the floor-probe fraction under the car (Infinity = nothing below). */\n", r'''  /** runs/<step>/train-finishes.csv (KT_FINISH_LOG, training workers only): wall_epoch, the trainer's decisions at the last written round (progress.csv beside it), race_s,
   *  wall contacts, share of decisions in a drag-slide, link restarts, seconds of boost they added. One row per official-start race that finishes. */
  private logFinish(): void {
    const path = this.options.finishLog;
    if (!path || !this.official) return;
    try {
      const dir = path.replace(/[\\/][^\\/]*$/, "");
      let decisions = 0;
      try { const rows = readFileSync(`${dir}/progress.csv`, "utf8").trimEnd().split("\n"); decisions = Number(rows[rows.length - 1]!.split(",")[1]) || 0; } catch { /* no round written yet */ }
      mkdirSync(dir, { recursive: true });
      try { writeFileSync(path, "wall_epoch,decisions,race_s,collisions,drag_share,links,link_s\n", { flag: "wx" }); } catch { /* the header is there */ }
      appendFileSync(path, `${(Date.now() / 1000).toFixed(3)},${decisions},${(this.raceMs / 1000).toFixed(3)},${this.epWalls},` +
        `${(this.epDrag / Math.max(1, this.steps)).toFixed(4)},${this.epLinks},${this.epLinkS.toFixed(3)}\n`);
      // train-records/<race ms>.frames.json: the keys of a race faster than every race saved so far (the workers share the folder), as TAS frames from GO.
      // tools/kt-export-sweep.py replays each in the TAS physics and publishes the ones that reproduce (a training race is sampled, so no checkpoint drives it again).
      if (this.raceMs < RlEnv.recordMs) {
        const records = `${dir}/train-records`;
        mkdirSync(records, { recursive: true });
        RlEnv.recordMs = Math.min(this.raceMs, ...readdirSync(records).map(name => parseInt(name, 10)).filter(ms => ms > 0));
        if (this.raceMs <= RlEnv.recordMs) writeFileSync(`${records}/${Math.round(this.raceMs)}.frames.json`, JSON.stringify(this.env.tasFrames));
      }
    } catch { /* a log must never stop the training */ }
  }
  private static recordMs = Infinity;  // the fastest race this process knows of in train-records/

  /** One row in a CSV beside train-finishes.csv (written by the training workers only): the wall clock and the trainer's decisions at the last written round first. */
  private appendRow(name: string, header: string, row: string): void {
    const path = this.options.finishLog;
    if (!path) return;
    try {
      const dir = path.replace(/[\\/][^\\/]*$/, "");
      let decisions = 0;
      try { const rows = readFileSync(`${dir}/progress.csv`, "utf8").trimEnd().split("\n"); decisions = Number(rows[rows.length - 1]!.split(",")[1]) || 0; } catch { /* no round written yet */ }
      mkdirSync(dir, { recursive: true });
      try { writeFileSync(`${dir}/${name}`, header, { flag: "wx" }); } catch { /* the header is there */ }
      appendFileSync(`${dir}/${name}`, `${(Date.now() / 1000).toFixed(3)},${decisions},${row}\n`);
    } catch { /* a log must never stop the training */ }
  }

  /** runs/<step>/train-corners.csv (LS stage): one row per corner-practice episode: the section it started in, clean = it passed the corner, hit = a head-on wall hit ended it, other, seconds driven, reward, wall contacts. */
  private logCorner(result: string): void {
    this.appendRow("train-corners.csv", "wall_epoch,decisions,start_section,result,seconds,reward,walls\n",
      `${this.cornerStart},${result},${(this.steps * this.options.repeat * 0.016).toFixed(2)},${this.epReward.toFixed(3)},${this.epWalls}`);
  }

  private logStart(raceMs: number, filled: number, nitro: boolean, windowReward: number): void {  // windowReward: every reward from GO up to this decision
    this.appendRow("train-starts.csv", "wall_epoch,decisions,seconds,slots_plus_gauge,nitro_fired,walls,replayed,first_drift_s,first_nitro_s,window_reward\n",
      `${(raceMs / 1000).toFixed(3)},${filled.toFixed(2)},${nitro ? 1 : 0},${this.epWalls},${this.replayFrames},${this.startDriftS.toFixed(3)},${this.startNitroS.toFixed(3)},${windowReward.toFixed(3)}`);
  }

  /** Fills this.obs; returns the floor-probe fraction under the car (Infinity = nothing below). */
''', "kartrl finish log")
    rl = sub(rl, "  repeat: number; maxSteps: number; officialProb: number; rng: () => number;\n",
             "  repeat: number; maxSteps: number; officialProb: number; rng: () => number;\n"
             "  /** Path of runs/<step>/train-finishes.csv (set for the training workers only). */\n"
             "  finishLog?: string;\n"
             "  /** LS stage (env KT_START_SHAPE, training workers only): official starts only, from GO until the route reaches section endSection: metres per full gauge gained, one-off metres for firing a nitro,\n"
             "   *  waitM metres per second charged until the first nitro has burned, wallScale (0 to 1, absent = 1) the share of every wall cost still charged while the window is open,\n"
             "   *  slide (absent = 0) a slide pay setting the window uses when it is larger than the ordinary one (KT_SLIP_REWARD). */\n"
             "  startShape?: { endSection?: number; gaugeM: number; nitroM: number; waitM?: number; wallScale?: number; slide?: number };\n"
             "  /** LS stage (env KT_CORNER, training workers only): share of the practice resets that start in one of ranges [from, to, endSection] already moving at speed [min, max] km/h;\n"
             "   *  such an episode ends (truncated) at endSection, and a hit that costs more than failKmh within 4 decisions ends it with the fall penalty. */\n"
             "  corner?: { share: number; ranges: [number, number, number][]; speed: [number, number]; failKmh: number };\n"
             "  /** Env KT_START_KEYS {share, file, names}, training workers only: share of the official starts that first replay one of the named templates of file\n"
             "   *  (TAS repo tools/tas-start-templates.json, keys from GO). templates is filled on first use. */\n"
             "  startKeys?: { share: number; file: string; names: string[]; templates?: number[][][] };\n"
             "  demo?: { name: string; share: number; file: string; from: number; to: number }[];\n"
             "  /** gate: entering route section gate.section faster than gate.kmh costs mPerKmh metres of reward per km/h over.\n"
             "   *  pace: a pass that drove in and left the zone without a hit earns mPerS metres per second under pace.seconds, and loses them per second over.\n"
             "   *  hitM: a counted hit costs hitM metres and the episode goes on; without it the hit ends the episode with the fall penalty. */\n"
             "  wallEnd?: { from: number; to: number; gate?: { section: number; kmh: number; mPerKmh: number }; pace?: { seconds: number; mPerS: number }; hitM?: number };\n", "kartrl finish option")
    rl = sub(rl, 'import { KartEnv, type Keys } from "./kartenv";\n',
             'import { KartEnv, type Keys, type TasFrame } from "./kartenv";\nimport { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";\n', "kartrl fs import")
    rl = sub(rl, '''    if (wall && this.options.wallSpeedPenalty) {
      // this.speedKmh is still the speed before this decision (observe() below refreshes it).
      reward -= REWARD_PER_M * this.options.wallSpeedPenalty * Math.max(0, this.speedKmh - this.env.v.displaySpeedKmh());
    }
''', '''    if (wall && this.options.wallSpeedPenalty) {
      // this.speedKmh is still the speed before this decision (observe() below refreshes it). Scaled by startWallScale like the per-decision wall cost above.
      reward -= REWARD_PER_M * this.options.wallSpeedPenalty * Math.max(0, this.speedKmh - this.env.v.displaySpeedKmh()) * startWallScale;
    }
''', "kartrl wall speed penalty")
    rl = sub(rl, "    o[80] = last; o[81] = metres / 1000;\n",
             "    o[80] = last; o[81] = metres / 1000;\n"
             "    const exitWindow = v.runtime.driftLifecycleB50, boosting = v.runtime.driftLifecycleB44;\n"
             "    o[82] = exitWindow > 0 ? Math.min(1, exitWindow / 0.5) : 0; o[83] = boosting > 0 ? Math.min(1, boosting / 0.5) : 0;\n", "kartrl observe")
    # A decision without the throttle (released, or the brake) costs metres, per 0.032 s like the wall penalty (KT_LIFT_PENALTY).
    # Why: with wall hits made expensive the policy brakes into corners instead of drifting through them (TAS repo #28).
    rl = sub(rl, "  wallSpeedPenalty?: number;\n",
             "  wallSpeedPenalty?: number;\n  /** Metres a decision without the throttle costs, per 0.032 s (KT_LIFT_PENALTY). */\n  liftPenalty?: number;\n"
             "  /** Metres charged at a finish for each booster slot, and the gauge's fill, still unspent (KT_FINISH_LEFTOVER). */\n  finishLeftover?: number;\n"
             "  /** Metres paid per sideways metre slid in a drift, while no booster slot is in hand and no nitro burns (KT_SLIP_REWARD). */\n  slipReward?: number;\n"
             "  /** The whole-race gauge reward pays only on ticks that begin with no booster slot in hand and no nitro burning (KT_GAUGE_WHEN_EMPTY). */\n  gaugeWhenEmpty?: boolean;\n"
             "  /** Metres charged per full boost when a burning nitro is ended early by a mini-boost or a released throttle, in proportion to what it had left (KT_NITRO_BREAK). */\n  nitroBreak?: number;\n", "kartrl lift option")
    rl = sub(rl, "    let reward = REWARD_PER_M * (potential - this.potential) - (wall ? REWARD_PER_M * wallPenalty : 0);\n",
             "    let reward = REWARD_PER_M * (potential - this.potential) - (wall ? REWARD_PER_M * wallPenalty : 0);\n"
             "    if (this.options.liftPenalty && !keys.up) reward -= REWARD_PER_M * this.options.liftPenalty * this.options.repeat / PENALTY_TICKS;\n"
             "    if (slipNow) reward += REWARD_PER_M * slipNow * this.slipM;\n"
             "    reward -= REWARD_PER_M * this.nitroBreakM;\n", "kartrl lift penalty")
    # ---- the whole-race gauge reward only while empty (KT_GAUGE_WHEN_EMPTY, TAS repo #33): the tick loop above sums the gain of the ticks that began with no slot in hand and no nitro
    # burning (gaugePaid); the start window's own gauge reward (KT_START_SHAPE.gaugeM) is a separate block and stays as it is.
    rl = sub(rl, "      reward += REWARD_PER_M * this.options.gaugeReward * (gauge - this.gauge + Math.max(0, boosters - this.boosters));\n",
             "      reward += REWARD_PER_M * this.options.gaugeReward * (this.options.gaugeWhenEmpty ? this.gaugePaid : gauge - this.gauge + Math.max(0, boosters - this.boosters));\n",
             "kartrl gauge when empty")
    # ---- the end of the first corner: KT_START_SHAPE without endSection (TAS repo #33). Computed here, once per track, from the gates the trainer already builds: the
    # service has no road geometry, and a trainer copy that is run by itself (a fresh install, a bench) then works the same on any track.
    rl = sub(rl, "  /** Native forks and the outgoing branch with the shortest remaining route to the finish. */\n  shortcutForks?: BranchFork[];\n",
             "  /** The section after the first corner of the lap (firstCornerEnd): where the start rewards end unless the person gave endSection. */\n  firstCornerEnd?: number;\n"
             "  /** Native forks and the outgoing branch with the shortest remaining route to the finish. */\n  shortcutForks?: BranchFork[];\n", "kartrl first corner field")
    rl = sub(rl, "export function buildTrackInfo(env: KartEnv, equalBranches = false): TrackInfo {\n", FIRST_CORNER_TS + "export function buildTrackInfo(env: KartEnv, equalBranches = false): TrackInfo {\n",
             "kartrl first corner function")
    rl = sub(rl, "  info.shortcutStarts = starts.filter(start => shortcutSections.has(start.section));\n",
             "  info.shortcutStarts = starts.filter(start => shortcutSections.has(start.section));\n"
             "  const head = (u: Vec, v: Vec) => Math.atan2(v.x - u.x, v.z - u.z), wrap = (d: number) => Math.atan2(Math.sin(d), Math.cos(d));\n"
             "  const ends = loop.map(i => { const p: Vec[] = sections[i]!.frames.map((f: any) => f.position);\n"
             "    return { first: head(p[0]!, p[Math.min(1, p.length - 1)]!), last: head(p[Math.max(0, p.length - 2)]!, p[p.length - 1]!), whole: head(p[0]!, p[p.length - 1]!) }; });\n"
             "  info.firstCornerEnd = firstCornerEnd(loop, ends.map((e, k) => (wrap(e.whole - e.first) + wrap(e.first - ends[(k + ends.length - 1) % ends.length]!.last)) * 180 / Math.PI));\n", "kartrl first corner info")
    # ---- extra wall cost on stretches of the lap (KT_WALL_STRETCHES, TAS repo #32): upstream's --local-wall-penalty/--local-section-start/-end are one stretch; the tool
    # keeps a list per branch. The flags stay in place and work as before; the tool no longer passes them.
    rl = sub(rl, "export class RlEnv {\n", WALL_STRETCH_TS + "export class RlEnv {\n", "kartrl wall stretch function")
    rl = sub(rl, "  /** Extra wall cost applied only when a collision touches one of these route sections. */\n  localWallPenalty?: number;\n",
             "  /** Extra wall cost on stretches of the lap, any number of them (env KT_WALL_STRETCHES, see stretchCost). */\n  wallStretches?: WallStretch[];\n"
             "  /** Extra wall cost applied only when a collision touches one of these route sections. */\n  localWallPenalty?: number;\n", "kartrl wall stretch option")
    # ---- wall costs scaled down while the start window is open (KT_START_SHAPE.wallScale, TAS repo #33): one factor for every wall cost of the decision, the per-decision
    # penalty with the local section and the stretches (inside wallPenalty) and the speed-loss penalty (patched above). Fall, stall and lift penalties are not wall costs.
    rl = sub(rl, "    const wallPenalty = ((this.options.wallPenalty ?? WALL_PENALTY_M) +\n",
             "    const startWallScale = startOwn?.wallScale ?? 1;  // the window's state at the start of this decision (startOwn, above)\n"
             "    const wallPenalty = ((this.options.wallPenalty ?? WALL_PENALTY_M) +\n", "kartrl wall scale")
    rl = sub(rl, "      (localWall ? (this.options.localWallPenalty ?? 0) : 0)) * this.options.repeat / PENALTY_TICKS;\n",
             "      (localWall ? (this.options.localWallPenalty ?? 0) : 0) +\n"
             "      (wall ? stretchCost(this.options.wallStretches, sectionBefore, this.section) : 0)) * this.options.repeat / PENALTY_TICKS * startWallScale;\n", "kartrl wall stretch penalty")
    rl = patch_lift_carry(rl)
    write(bench / "kartrl.ts", rl)

    # ---- env-server.ts
    server = read(bench / "env-server.ts")
    server = sub(server, 'import { RlEnv, OBS_DIM, N_ACTIONS, buildTrackInfo } from "./kartrl";',
                 'import { RlEnv, OBS_DIM, REPRESS_OBS_DIM, N_ACTIONS, buildTrackInfo } from "./kartrl";', "env-server import")
    server = sub(server, "const finishAware = true, obsDim = FINISH_OBS_DIM;", "const finishAware = true, obsDim = REPRESS_OBS_DIM;", "env-server obsDim")
    server = sub(server, "const info = buildTrackInfo(shared, equalBranches);\n",
                 "const info = buildTrackInfo(shared, equalBranches);\n"
                 'if (mode === "train" && process.env.KT_START_SHAPE) {\n'
                 "  const shape = JSON.parse(process.env.KT_START_SHAPE);  // one line per worker, so the trainer's log says where the start rewards end and why\n"
                 '  console.error(`RESULT start rewards: gauge ${shape.gaugeM} m, first nitro ${shape.nitroM} m, wait cost ${shape.waitM ?? 0} m per second until the first nitro, wall costs x${shape.wallScale ?? 1} while the window is open, slide pay at least ${shape.slide ?? 0} while the window is open, until section ${shape.endSection ?? info.firstCornerEnd} (${shape.endSection === undefined ? "the end of the first corner" : "as set"})`);\n'
                 "}\n"
                 'if (mode === "train" && process.env.KT_FINISH_LEFTOVER) console.error(`RESULT finish leftover: ${process.env.KT_FINISH_LEFTOVER} m per booster slot`);\n'
                 'if (mode === "train" && process.env.KT_SLIP_REWARD) console.error(`RESULT slide pay: ${process.env.KT_SLIP_REWARD} m per sideways metre, off while a booster slot is in hand or a nitro burns`);\n'
                 'if (mode === "train" && process.env.KT_GAUGE_WHEN_EMPTY === "1") console.error(`RESULT gauge when empty: the gauge reward pays only on ticks with no booster slot in hand and no nitro burning`);\n'
                 'if (mode === "train" && process.env.KT_NITRO_BREAK) console.error(`RESULT nitro break: ${process.env.KT_NITRO_BREAK} m per full boost cut short by a mini-boost or a released throttle, in proportion to what it had left`);\n'
                 'if (mode === "train" && process.env.KT_WALL_STRETCHES) for (const s of JSON.parse(process.env.KT_WALL_STRETCHES)) console.error(`RESULT wall stretch: sections ${s.from} to ${s.to}, ${s.cost} m more per touching decision`);\n', "env-server start rewards log")
    server = sub(server, "{ repeat, maxSteps, officialProb: evalMode ? 1 : Number(officialArg ?? 0.25), rng, finishAware,",
                 '{ repeat, maxSteps, officialProb: evalMode ? 1 : Number(officialArg ?? 0.25), rng, finishAware,\n'
                 '     finishLog: mode === "train" ? process.env.KT_FINISH_LOG : undefined,\n'
                 '     startShape: mode === "train" && process.env.KT_START_SHAPE ? JSON.parse(process.env.KT_START_SHAPE) : undefined,\n'
                 '     corner: mode === "train" && process.env.KT_CORNER ? JSON.parse(process.env.KT_CORNER) : undefined,\n'
                 '     startKeys: mode === "train" && process.env.KT_START_KEYS ? JSON.parse(process.env.KT_START_KEYS) : undefined,\n'
                 '     demo: mode === "train" && process.env.KT_DEMO ? [JSON.parse(process.env.KT_DEMO)].flat() : undefined,\n'
                 '     wallEnd: mode === "train" && process.env.KT_WALL_END ? JSON.parse(process.env.KT_WALL_END) : undefined,\n'
                 '     liftPenalty: mode === "train" && process.env.KT_LIFT_PENALTY ? Number(process.env.KT_LIFT_PENALTY) : undefined,\n'
                 '     finishLeftover: mode === "train" && process.env.KT_FINISH_LEFTOVER ? Number(process.env.KT_FINISH_LEFTOVER) : undefined,\n'
                 '     slipReward: mode === "train" && process.env.KT_SLIP_REWARD ? Number(process.env.KT_SLIP_REWARD) : undefined,\n'
                 '     gaugeWhenEmpty: mode === "train" && process.env.KT_GAUGE_WHEN_EMPTY === "1" ? true : undefined,\n'
                 '     nitroBreak: mode === "train" && process.env.KT_NITRO_BREAK ? Number(process.env.KT_NITRO_BREAK) : undefined,\n'
                 '     wallStretches: mode === "train" && process.env.KT_WALL_STRETCHES ? JSON.parse(process.env.KT_WALL_STRETCHES) : undefined,', "env-server finish log")
    write(bench / "env-server.ts", server)

    # ---- race-probe.ts (the export's faithful solo)
    probe = read(bench / "race-probe.ts")
    probe = sub(probe, "model.obsDim !== 82 ||", "model.obsDim !== 84 ||", "race-probe obsDim")
    probe = sub(probe, "up: accel === 1,\n    down: accel === 2,", "up: accel === 1 || accel === 3,\n    down: accel === 2,", "race-probe actionMask")
    probe = sub(probe, "edges: [...tap, ...edgesBetween(held, now)]",
                "edges: [...tap, ...(keys.repressUp && held.up && now.up ? [{ action: 2, down: false }, { action: 2, down: true }] : []), ...edgesBetween(held, now)]",
                "race-probe re-press edges")
    write(bench / "race-probe.ts", probe)


def patch_live(live):
    policy = read(live / "live-policy.ts")
    policy = sub(policy, 'file.heads.slice(1).join() !== "3,2,2,2"', '!["3,2,2,2", "4,2,2,2"].includes(file.heads.slice(1).join())', "live-policy heads")
    policy = sub(policy, "accel (0 none, 1 forward, 2 back)", "accel (0 none, 1 forward, 2 back, 3 re-press forward)", "live-policy comment")
    write(live / "live-policy.ts", policy)


def patch_rl(rl):
    whole_file(rl / "action_space.py", "e7be485f44725356", ACTION_SPACE_PY, "action_space.py")
    train = read(rl / "train.py")
    # kartenv.ts is bundled from the game client's folder: the ski lift's module (patch_ski_lift) has to be copied there with it
    train = sub(train, '           "obstacle-scene.ts",\n           "virtual-walls.mjs"]', '           "obstacle-scene.ts",\n           "virtual-walls.mjs", "warp-next.mjs"]', "train sources warp-next")
    train = sub(train, "from action_space import HEADS, checkpoint_heads, encode_actions, policy_weights, observation_weights",
                "from action_space import BASE_OBS_DIM, HEADS, OBS_DIM, checkpoint_heads, encode_actions, policy_weights, observation_weights", "train import")
    train = sub(train, "if self.obs_dim != 82:", "if self.obs_dim != OBS_DIM:", "train Worker obs dim")
    train = sub(train, "accel_bias = [-0.5, -1.0, 1.5] if reverse_start else [0, 1.5, -0.5]",
                "accel_bias = [-0.5, -1.0, 1.5, -3.0] if reverse_start else [0, 1.5, -0.5, -3.0]", "train accel bias")
    train = sub(train, "    saved_finish = saved_obs_dim == 82\n    if checkpoint is not None:\n        if saved_obs_dim != 82:\n"
                       '            ap.error("checkpoint uses a retired observation layout; start a new 82-input run")',
                "    saved_finish = saved_obs_dim in (BASE_OBS_DIM, OBS_DIM)\n    if checkpoint is not None:\n        if not saved_finish:\n"
                '            ap.error("checkpoint uses a retired observation layout; start a new 84-input run")', "train saved obs")
    train = sub(train, 'print("expanded steering from 3 to 4 choices: original action IDs and deterministic choices preserved; left+right starts with low probability", flush=True)',
                'print(f"expanded {saved_heads}/{saved_obs_dim} inputs to {heads}/{eval_env.obs_dim}: deterministic choices preserved; re-press up starts at 5% of up", flush=True)',
                "train expansion message")
    # the timed race counts what the driver did with the new action: re-presses asked / inside a window, windows, boost starts, slide share
    train = sub(train, '''    previous = obs[0].copy()
    last_charge = last_use = final_500_at = None
    while True:
        action, _, _ = policy.act(torch.from_numpy(obs).to(device), deterministic)
        obs, final, tail = env.step(encode(action))
''', '''    previous = obs[0].copy()
    last_charge = last_use = final_500_at = None
    link = {"asked": 0, "fired": 0, "windows": 0, "starts": 0, "links": 0, "link_end": 0, "slide": 0, "drag": 0, "link_s": 0.0, "reward": 0.0}
    fall = repeat * TICK_S / 0.5  # how far obs 83 (the mini-boost timer / 0.5 s) falls in one decision when the boost is not restarted
    while True:
        action, _, _ = policy.act(torch.from_numpy(obs).to(device), deterministic)
        if int(action[0, 1]) == 3:
            link["asked"] += 1
            link["fired"] += int(obs[0, 82] > 0)
        obs, final, tail = env.step(encode(action))
        link["reward"] += float(tail[0, 0])  # the eval env pays the link reward too (it does not steer the race): reward(R) - reward(0) = R * 0.05 per paid link
''', "train drive_race head")
    train = sub(train, '''        drifting += current[OBS_DRIFTING] > 0.5
''', '''        drifting += current[OBS_DRIFTING] > 0.5
        link["windows"] += int(current[82] > 0.9 and previous[82] < 0.1)
        # a start: the timer (obs 83) was off and is on. A link: it was running and went back up instead of falling (owner 2026-12-07:
        # a new mini-boost while the previous one still runs). link_end: the link came with at most 0.08 s of the old boost left (the paid kind).
        started = previous[83] <= 0 and current[83] > 0.5
        restarted = previous[83] > 0 and current[83] > 0.5 and current[83] > previous[83] - fall + 0.005
        link["starts"] += int(started or restarted)
        link["links"] += int(restarted)
        link["link_end"] += int(restarted and previous[83] * 0.5 <= 0.08 + 1e-4)
        sliding = 0.785 <= abs(float(current[10])) <= 1.047  # side-slip angle 45-60 degrees (obs 10, radians)
        link["slide"] += int(sliding)
        link["drag"] += int(abs(float(current[10])) >= 0.876)  # the game's drag-slide flag (oneSubstepDrift, 拖飄): side speed > 1.2 x forward speed = slip > 50.2 degrees (0.876 rad)
        link["link_s"] += float((current[83] - max(0.0, previous[83] - fall)) * 0.5) if restarted else 0.0  # seconds of boost the restart added
''', "train drive_race counters")
    train = sub(train, 'f"drifting={drifting / max(steps, 1):.0%} collisions={collisions} "',
                'f"drifting={drifting / max(steps, 1):.0%} collisions={collisions} "\n'
                '                   f"represses={link[\'asked\']}/{link[\'fired\']} windows={link[\'windows\']} boost_starts={link[\'starts\']} links={link[\'links\']} link_end={link[\'link_end\']} "\n'
                '                   f"link_s={link[\'link_s\']:.2f} reward={link[\'reward\']:.2f} "\n'
                '                   f"slip45_60={link[\'slide\'] / max(steps, 1):.1%} drag={link[\'drag\'] / max(steps, 1):.1%} "', "train did string")
    # the timed races pay the link and exceed rewards too, so a race line's reward is checkable: reward(R) - reward(0) (it only reports, the eval races are deterministic)
    train = sub(train, "kart=args.kart, env=ghost if record is None else record_env,",
                "kart=args.kart, env=ghost if record is None else record_env, mini_boost_reward=args.mini_boost_reward, low_speed_exceed_reward=args.low_speed_exceed_reward,", "train eval env reward")
    # each round's line: how often the rollouts re-press the throttle inside and outside a drift-exit window (obs 82 > 0)
    samples_line = "        samples = (obs_buf, act_buf, logp_buf, rew_buf, done_buf, val_buf, last_value)\n"
    train = sub(train, samples_line,
                samples_line
                + "        in_window = obs_buf[:, :, 82] > 0\n"
                + "        pressed = act_buf[:, :, 1] == 3\n"
                + "        repress_in = float(pressed[in_window].float().mean()) if bool(in_window.any()) else 0.0\n"
                + "        repress_out = float(pressed[~in_window].float().mean())\n"
                + "        window_share = float(in_window.float().mean())\n", "train rollout re-press share")
    train = sub(train, 'f"| sim={sim_s / round_s:.0%} update={update_s / round_s:.0%}")',
                'f"repress_in_window={repress_in:.1%} outside={repress_out:.1%} windows={window_share:.1%} "\n'
                '                f"| sim={sim_s / round_s:.0%} update={update_s / round_s:.0%}")', "train round line")
    train = sub(train, "remaining = float(previous[81]) * 1000 if len(previous) == 82 else None",
                "remaining = float(previous[81]) * 1000 if len(previous) >= 82 else None", "train remaining")
    train = sub(train, "            if len(current) == 82:\n", "            if len(current) >= 82:\n", "train current len")
    # Saving a checkpoint replaces last.pt / best.pt. Windows refuses the replace while a reader has the old file open (the tool's service
    # copying it to the branch, a virus scanner), and upstream lets that PermissionError end the training (village_I04, 2026-12-10, 41 minutes
    # in). Upstream already waits such a reader out for load-status.json; the checkpoints get the same.
    train = sub(train, '"heads": heads}, temporary)\n        temporary.replace(path)\n',
                '"heads": heads}, temporary)\n'
                "        for attempt in range(100):\n"
                "            try:\n"
                "                temporary.replace(path)\n"
                "                break\n"
                "            except PermissionError:\n"
                "                if attempt == 99:\n"
                "                    raise\n"
                "                time.sleep(0.1)\n", "train checkpoint replace")
    # progress.csv gets a last column `episodes`: the practice episodes that ended in that round (the number episode_m is the mean of), so the tool
    # can show how many races a branch has run in all (training/kt_service/trainer.py read_progress). At the END so nothing that reads by position moves.
    train = sub(train, '"race_outcome", "race_s", "race_m", "best_s"])', '"race_outcome", "race_s", "race_m", "best_s", "episodes"])', "train progress header episodes")
    train = sub(train, "        log.writerow(row)\n        csv_file.flush()\n", "        row.append(len(ep_m))\n        log.writerow(row)\n        csv_file.flush()\n", "train progress row episodes")
    train = patch_noise_hold(train)
    write(rl / "train.py", train)


NOISE_HOLD_CLASS = '''class NoiseHold:
    """--noise-hold: the rollouts' sampling noise of the steer and drift heads kept over time (TAS repo #33). Each env keeps the Gumbel noise of its
    last decision and redraws it with probability `p` (one decision's seconds / the hold seconds), and at the first decision of an episode. The action is
    still argmax(logits + noise) of the policy's own distribution, so nothing is forced; a choice the policy gives probability q now lasts about the hold
    seconds instead of one decision, which is what a drift (held about 0.2 s before it exists) needs. The noise of the other heads is drawn fresh as ever."""
    HELD = (0, 2)  # the steer head and the drift head

    def __init__(self, heads, envs, p, device):
        self.p = p
        self.noise = {i: torch.zeros(envs, heads[i], device=device) for i in self.HELD}
        self.fresh = torch.ones(envs, dtype=torch.bool, device=device)

    def redraw(self, rows):
        redraw = self.fresh[rows] | (torch.rand(self.fresh[rows].shape[0], device=self.fresh.device) < self.p)
        self.fresh[rows] = False
        return redraw


'''


def patch_noise_hold(train):
    """--noise-hold S (default 0 = every decision draws its own noise, the same draws and random stream as upstream). Only the rollouts' `actor.act` uses it."""
    train = sub(train, "class Policy(nn.Module):\n", NOISE_HOLD_CLASS + "class Policy(nn.Module):\n", "train NoiseHold class")
    train = sub(train, "    def act(self, obs, deterministic=False):\n        x = self.norm(obs)\n",
                "    def act(self, obs, deterministic=False, hold=None, rows=None):\n        x = self.norm(obs)\n"
                "        redraw = hold.redraw(rows) if hold is not None and not deterministic else None\n", "train act signature")
    train = sub(train, "        for part in self.actor(x).split(self.heads, dim=-1):\n            log_probs = part.log_softmax(-1)\n            if deterministic:\n                choice = part.argmax(-1)\n            else:\n",
                "        for i, part in enumerate(self.actor(x).split(self.heads, dim=-1)):\n            log_probs = part.log_softmax(-1)\n            if deterministic:\n                choice = part.argmax(-1)\n"
                "            elif redraw is not None and i in hold.noise:\n"
                "                drawn = -torch.empty_like(log_probs).exponential_().log()\n"
                "                noise = torch.where(redraw.unsqueeze(-1), drawn, hold.noise[i][rows])\n"
                "                hold.noise[i][rows] = noise\n"
                "                choice = (log_probs + noise).argmax(-1)\n"
                "            else:\n", "train act held noise")
    train = sub(train, '    ap.add_argument("--seed", type=int, default=1)\n',
                '    ap.add_argument("--noise-hold", type=float, default=0.0,\n'
                '                    help="seconds a rollout keeps its sampled steer and drift noise on average (0 = every decision draws its own); evaluation races are not affected")\n'
                '    ap.add_argument("--seed", type=int, default=1)\n', "train noise-hold flag")
    train = sub(train, '    if args.pipeline < 1:\n        ap.error("--pipeline must be at least 1")\n',
                '    if args.pipeline < 1:\n        ap.error("--pipeline must be at least 1")\n'
                '    if args.noise_hold < 0:\n        ap.error("--noise-hold must not be negative")\n', "train noise-hold check")
    train = sub(train, "    obs = obs.to(act_device)\n    if args.async_update:\n",
                "    obs = obs.to(act_device)\n"
                "    hold = NoiseHold(heads, B, min(1.0, args.repeat * TICK_S / args.noise_hold), act_device) if args.noise_hold > 0 else None\n"
                '    if hold is not None:\n        print(f"RESULT noise hold: {args.noise_hold:g} s, redraw {hold.p:.3f} per decision (steer and drift heads, rollouts only)", flush=True)\n'
                "    if args.async_update:\n", "train noise-hold setup")
    train = sub(train, "            action, logp, value = actor.act(current)\n",
                "            action, logp, value = actor.act(current, hold=hold, rows=slice(lo, hi))\n", "train launch act")
    train = sub(train, "                current = torch.from_numpy(part_nxt).to(act_device)\n",
                "                if hold is not None:\n                    hold.fresh[lo:hi] = torch.from_numpy(tail[lo:hi, 1] != 0).to(act_device)  # a new episode starts with fresh noise\n"
                "                current = torch.from_numpy(part_nxt).to(act_device)\n", "train noise-hold episode end")
    train = sub(train, "                    returns_acc = np.zeros(B, dtype=np.float64)\n                    groups = pipeline_groups(",
                "                    returns_acc = np.zeros(B, dtype=np.float64)\n                    if hold is not None:\n                        hold.fresh[:] = True\n                    groups = pipeline_groups(", "train noise-hold load reset")
    return train


def patch_forks(bench, rl):
    """Routes that fork (TAS repo #35; owner 2026-12-12: nothing has to be marked or taken, the AI finds out for itself which way to go).
    Upstream has --equal-branch-progress: the ways of a fork pay the same progress from fork to merge, and entering a way that is not outgoing[0]
    forfeits nothing. Here it is on by itself wherever the route has a fork (no flag, no setting), and practice episodes may also start on the other
    ways of a fork, so the AI drives each of them (upstream starts only on the main loop). Both are no-ops on a track without a fork. Upstream locks the
    switch to village_I02 in three places (train.py, env-server.ts, newmap.py): the locks go. A fork that equal progress cannot handle (xyy_R02: its main
    way has no length of its own) stops the env server at start with one sentence naming the fork."""
    kr = read(bench / "kartrl.ts")
    kr = sub(kr, "  branchProgress?: { metres: number[]; exits: number[][] };\n",
             "  branchProgress?: { metres: number[]; exits: number[][] };\n"
             "  /** Sections off the main loop that a practice episode may also start on: the other ways of a fork. Empty on a track that does not fork. */\n"
             "  alternatives?: number[];\n", "forks interface")
    kr = sub(kr, "      if (s !== merge || merge === fork || !(mainLength > 0 && alternateLength > 0)) unsupported();\n",
             "      if (s !== merge || merge === fork) unsupported();\n"
             "      if (!(mainLength > 0 && alternateLength > 0))\n"
             "        throw new Error(`the fork at section ${fork} (way in at ${first}, merge ${merge}) has a way of no length: main ${mainLength.toFixed(1)} m, alternative ${alternateLength.toFixed(1)} m`);\n",
             "forks zero-length way")
    kr = sub(kr, '  const starts: TrackInfo["starts"] = [];\n  for (const s of loop) {\n',
             '  const starts: TrackInfo["starts"] = [];\n'
             "  // The ways of a fork other than outgoing[0] (#35): sections off the loop that a kart can drive through, with a way in and a way out (a stub has no way out,\n"
             "  // a reverse track's orphan no way in). Practice episodes start on them as on any loop section.\n"
             "  const onLoop = new Set(loop);\n"
             "  const forkTrack = sections.some(s => s.outgoing.length > 1);\n"
             "  const alternatives = forkTrack ? sections.flatMap((s, i) => !onLoop.has(i) && s.outgoing.length > 0 && s.incoming.length > 0 ? [i] : []) : [];\n"
             "  for (const s of [...loop, ...alternatives]) {\n", "forks starts")
    kr = sub(kr, "  info.shortcutForks = shortestBranchForks(sections, env.road.firstSection);\n",
             "  info.alternatives = alternatives;\n"
             "  info.shortcutForks = shortestBranchForks(sections, env.road.firstSection);\n", "forks alternatives")
    kr = sub(kr, "  if (equalBranches) {\n"
                 "    const exits = sections.map(s => s.outgoing.map((e: { section: number }) => e.section));\n"
                 "    info.branchProgress = equalizeBranchProgress(exits, chord, loop);\n"
                 "  }\n",
             "  // Equal progress on any track whose route forks, with or without --equal-branch-progress (it has the same result): no setting, nothing to ask the AI to do.\n"
             "  if (equalBranches || forkTrack) {\n"
             "    const exits = sections.map(s => s.outgoing.map((e: { section: number }) => e.section));\n"
             "    try { info.branchProgress = equalizeBranchProgress(exits, chord, loop); }\n"
             "    catch (error: any) { throw new Error(`route forks, equal progress is not possible on ${env.trackId}: ${error.message}`); }\n"
             "  }\n", "forks equal progress")
    kr = sub(kr, "  readonly shortcutEntries = new Map<number, number>();\n",
             "  readonly shortcutEntries = new Map<number, number>();\n"
             "  /** Practice starts per section over the lifetime of this env: the log line of env-server.ts shows how many fell on the ways of a fork. */\n"
             "  readonly practiceStarts = new Map<number, number>();\n", "forks start counter field")
    kr = sub(kr, "      const s = use[Math.floor(rng() * use.length) % use.length]!;\n",
             "      const s = use[Math.floor(rng() * use.length) % use.length]!;\n"
             "      this.practiceStarts.set(s.section, (this.practiceStarts.get(s.section) ?? 0) + 1);\n", "forks start counter")
    write(bench / "kartrl.ts", kr)

    server = read(bench / "env-server.ts")
    server = sub(server, 'const equalBranches = equalBranchesArg === "1";\n'
                         r'if (equalBranches && !/(?:^|[\\/])village_I02-track\.1s$/i.test(track)) {' "\n"
                         '  throw new Error("Equal branch progress is currently enabled only for village_I02");\n'
                         "}\n",
                 'const equalBranches = equalBranchesArg === "1";\n', "forks env-server lock")
    server = sub(server, "const info = buildTrackInfo(shared, equalBranches);\n",
                 "const info = buildTrackInfo(shared, equalBranches);\n"
                 'if (mode === "train" && info.branchProgress) console.error(`RESULT equal branch progress: on, forks ${info.branchProgress.exits.flatMap((to, from) => to.length > 1 ? [`${from}>${to.join("|")}`] : []).join(" ")}, '
                 'practice starts also on ${info.alternatives!.length} section(s) off the loop`);\n', "forks env-server startup line")
    server = sub(server, 'console.error(`RESULT shortcutEntries=${shortcuts || "none"}`);',
                 'console.error(`RESULT shortcutEntries=${shortcuts || "none"}`);\n'
                 "if (info.alternatives?.length) {\n"
                 "  const started = new Map<number, number>(), off = new Set(info.alternatives);\n"
                 "  for (const e of envs) for (const [section, count] of e.practiceStarts) started.set(section, (started.get(section) ?? 0) + count);\n"
                 "  let all = 0, onAlternatives = 0;\n"
                 "  for (const [section, count] of started) { all += count; if (off.has(section)) onAlternatives += count; }\n"
                 "  console.error(`RESULT practiceStarts=${all} onAlternatives=${onAlternatives} bySection=${[...started].sort((a, b) => a[0] - b[0])"
                 '.map(([section, count]) => `${section}${off.has(section) ? "*" : ""}:${count}`).join(",")} (* = off the main loop)`);\n'
                 "}", "forks env-server practice starts line")
    write(bench / "env-server.ts", server)

    train = read(rl / "train.py")
    train = sub(train, '    if args.equal_branch_progress and virtual_walls.base_track(args.map) != "village_I02":\n'
                       '        ap.error("--equal-branch-progress is currently supported only for village_I02")\n\n',
                "", "forks train.py lock")
    train = sub(train, 'help="experimental for village_I02 only: score parallel paths equally at their merge")',
                'help="score parallel paths equally at their merge (this copy does it by itself on every track whose route forks)")', "forks train.py help")
    write(rl / "train.py", train)
    newmap = read(rl / "newmap.py")
    newmap = sub(newmap, '("--equal-branch-progress", "岔路同等计分（实验）", "并行的几条路在汇合处记同样的进度", "village_I02"),',
                 '("--equal-branch-progress", "岔路同等计分（实验）", "并行的几条路在汇合处记同样的进度", None),', "forks newmap lock")
    write(rl / "newmap.py", newmap)


def copy_tree(src, dst, skip=()):
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__", *skip), dirs_exist_ok=False)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--refresh", action="store_true", help="delete webclone-repress (not its rl/runs) and copy again from upstream")
    ap.add_argument("--dest", default="webclone-repress", help="folder name under kart-train to build in (a staging copy to test a patch beside a running training)")
    args = ap.parse_args()
    global ROOT
    ROOT = BASELINE / "kart-train" / args.dest
    if not UPSTREAM.is_dir():
        raise SystemExit(f"no upstream trainer at {UPSTREAM}")
    runs = ROOT / "rl" / "runs"
    if ROOT.exists():
        if not args.refresh:
            raise SystemExit(f"{ROOT} exists; use --refresh to rebuild it from upstream (its rl/runs are kept)")
        keep = ROOT.parent / f"{ROOT.name}.runs-keep"
        if runs.is_dir() and keep.is_dir():
            # An earlier rebuild stopped half way and what it set aside is still there, maybe the only copy: the newer files go on top of it, nothing of it is deleted.
            shutil.copytree(runs, keep, dirs_exist_ok=True)
            shutil.rmtree(runs)
        elif runs.is_dir():
            try:
                os.rename(runs, keep)  # all or nothing: with a file of it open (a training still writing) nothing moves. shutil.move would copy and then delete what it could.
            except OSError as e:
                raise SystemExit(f"{runs} is in use, nothing was changed: stop the training that writes there first ({e})")
        if (ROOT / "site").exists():
            os.rmdir(ROOT / "site")  # a junction to upstream's site: remove the link only, never what it points to
        for attempt in range(15):  # a process that just ended (an export's node) can hold a folder for a moment
            try:
                shutil.rmtree(ROOT)
                break
            except OSError as e:
                if attempt == 14:
                    raise SystemExit(f"{ROOT} is in use and is now half deleted; its runs are safe in {keep}. Run this again once nothing uses it ({e})")
                time.sleep(2)
    ROOT.mkdir(parents=True)
    print("copying upstream rl, bench, live, race, KartSim-src ...", flush=True)
    copy_tree(UPSTREAM / "rl", ROOT / "rl", skip=("runs", "kart-img", "track-img", "test_*.py", "*.pt"))
    copy_tree(UPSTREAM / "bench", ROOT / "bench")
    copy_tree(UPSTREAM / "live", ROOT / "live", skip=("test-*.cjs", "test_*.py"))
    copy_tree(UPSTREAM / "race", ROOT / "race")
    copy_tree(UPSTREAM / "KartSim-src", ROOT / "KartSim-src")
    # upstream's resource mirror (4 GB), read only: the env server loads the rails from it and train.py hashes two files of it
    subprocess.run(["cmd", "/c", "mklink", "/J", str(ROOT / "site"), str(UPSTREAM / "site")], check=True, capture_output=True,
                   creationflags=0x08000000)
    (ROOT / "rl" / "runs").mkdir()
    keep = ROOT.parent / f"{ROOT.name}.runs-keep"
    if keep.is_dir():
        shutil.rmtree(ROOT / "rl" / "runs")
        shutil.move(str(keep), str(ROOT / "rl" / "runs"))
    patch_bench(ROOT / "bench")
    patch_live(ROOT / "live")
    patch_rl(ROOT / "rl")
    patch_forks(ROOT / "bench", ROOT / "rl")
    print(f"built {ROOT}")


if __name__ == "__main__":
    sys.exit(main())
