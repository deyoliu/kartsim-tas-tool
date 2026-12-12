// Official-trainer (KartSim kart-train) driver for the AI hand-off (#9): the policy tools/kt-export-policy.py of
// training/tools/kt-export-policy.py wrote ("format": "kart-train-v1") drives a race on from its current state.
//
// What it reproduces is the race tools/kt-export-keys.py --tas-exact exports (docs/kart-train-export.md in the PPO repo),
// so driving from GO gives those keys frame for frame:
//  - the observation is kartrl.ts RlEnv.observe() (82 values: car state, 5 route gates, 11 wall/edge probes, finish),
//    decided every `repeat` (2) physics ticks and held for both;
//  - the policy is live/live-policy.ts: obs normalised in 32 bits, double accumulation over 32-bit weights, every layer's
//    output rounded to 32 bits, the argmax of each head;
//  - a tick's keys are applied as keyboard-env pressKeys does (releases first, then presses, in slot order), and the
//    dual-booster taps the export's "assist" rule adds are written as TAS frames the way tools/kt-keys-to-frames.mjs
//    converts them (a down+up pair on a released key becomes one held frame, a press on a key held becomes a re-press).
//    The environment taps the booster key on the first tick a tap would arm the dual booster (kartenv.ts tapDualBooster:
//    booster burning, dual-booster state 8). The TAS physics runs with the game's auto dual booster, which arms it on the
//    same tick by itself (state 7, forced to 6), so the tap is recognised there: the dual-booster state turned 6 during
//    the last tick, while a booster burns.
// The observation size, the action heads and the ticks per decision come from the file, so the kt-link models (re-press
// action, 16 ms decisions) load without another port. obsSize 82 is the official trainer's; 84 adds the drift-exit window
// timer and the running mini-boost timer (webclone-repress kartrl.ts: o[82] = B50 > 0 ? min(1, B50 / 0.5) : 0, o[83] likewise
// for B44). heads = [steer 4, accel 3 or 4, drift 2, booster 2, exceed 2]; accel 3 is the fourth choice "re-press up":
// the throttle released and pressed again in the decision's first tick (TAS value 2 in that frame), which only counts when
// the drift-exit window is open at the decision (driftLifecycleB50 > 0) and the throttle was held; anywhere else it is the
// plain held throttle (value 1). Its previous-action observation is accel 1 (held).
// kart-core/src/tas/kt.rs is the Rust twin; this file is the reference.
const f32 = Math.fround;
export const KT_FORMAT = 'kart-train-v1';
const N_GATES = 5;
const RAY_DEG = [-90, -60, -40, -25, -12, 0, 12, 25, 40, 60, 90];
const RAY_COS = RAY_DEG.map(d => Math.cos(d * Math.PI / 180));
const RAY_SIN = RAY_DEG.map(d => Math.sin(d * Math.PI / 180));
const RAY_RANGE = RAY_DEG.map(d => Math.abs(d) >= 60 ? 30 : 80);
const RAY_STEPS = [2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 8, 8, 8];
const FALL_PROBE_M = 30;
export const KT_OBS_SIZE = 82; // the official trainer's; 84 = plus the two drift-exit timers
const KT_LINK_OBS_SIZE = 84;
const START_WINDOW_MS = 100;
const NO_REPRESS = {};

/** The policy file with its weights as Float32Arrays (rows flattened). */
export function loadKtPolicy(p) {
  const rows = l => l.b.length, cols = l => l.w[0].length;
  const layers = p.layers.map(l => ({ rows: rows(l), cols: cols(l), w: Float32Array.from(l.w.flat()), b: Float32Array.from(l.b), out: new Float32Array(rows(l)) }));
  const heads = p.heads, ok = [[4], [3, 4], [2], [2], [2]], size = p.obsSize;
  if (![KT_OBS_SIZE, KT_LINK_OBS_SIZE].includes(size) || heads.length !== 5 || !heads.every((n, i) => ok[i].includes(n)) || !(p.repeat >= 1)
    || p.mean.length !== size || p.scale.length !== size || layers[0].cols !== size || layers.at(-1).rows !== heads.reduce((a, b) => a + b, 0)) throw new Error('not a kart-train policy of the 82- or 84-value observation');
  return { format: KT_FORMAT, repeat: p.repeat, heads: p.heads, obsSize: size, mean: Float32Array.from(p.mean), scale: Float32Array.from(p.scale), layers, input: new Float32Array(size) };
}

/** [steer, accel, drift, booster, exceed]: live-policy.ts act (the argmax of each head), or with `rand` a draw from each head's softmax. */
export function ktAct(policy, obs, rand) {
  const x = policy.input;
  for (let i = 0; i < x.length; i++) x[i] = Math.max(-8, Math.min(8, f32(f32(obs[i] - policy.mean[i]) / policy.scale[i])));
  let from = x;
  policy.layers.forEach((l, index) => {
    const last = index === policy.layers.length - 1;
    for (let r = 0, k = 0; r < l.rows; r++) {
      let sum = l.b[r];
      for (let c = 0; c < l.cols; c++, k++) sum += l.w[k] * from[c];
      l.out[r] = last ? sum : Math.tanh(sum);
    }
    from = l.out;
  });
  const action = []; let at = 0;
  for (const n of policy.heads) {
    let best = 0;
    for (let k = 1; k < n; k++) if (from[at + k] > from[at + best]) best = k;
    if (rand) {
      let sum = 0; const p = [];
      for (let k = 0; k < n; k++) { p.push(Math.exp(from[at + k] - from[at + best])); sum += p[k]; }
      let r = rand() * sum; best = n - 1;
      for (let k = 0; k < n; k++) { r -= p[k]; if (r < 0) { best = k; break; } }
    }
    action.push(best); at += n;
  }
  return action;
}

/** kartrl.ts steerObservation: -1 left, +1 right, +-2 both held with that side pressed last. */
export function steerObservation(steer, previous) {
  if (steer !== 3) return steer === 1 ? -1 : steer === 2 ? 1 : 0;
  return previous === 1 ? -2 : Math.abs(previous) === 2 ? previous : 2;
}

function floorY(surface, x, yTop, z, depth) {
  const f = surface.queryBest({ x, y: yTop, z }, { x: 0, y: -depth, z: 0 }, false);
  return f <= 1 ? yTop - depth * f : NaN;
}

/** kartrl.ts buildTrackInfo's gate part and finish-context.ts buildFinishContext, once per loaded track. */
const tracks = new WeakMap();
function trackInfo(world) {
  let info = tracks.get(world);
  if (info) return info;
  const sections = world.sections, surface = world.surface, first = world.data.firstSection;
  const gate = g => {
    const pts = [...g.triangles[0], ...g.triangles[1]];
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y), zs = pts.map(p => p.z);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2, z = (Math.min(...zs) + Math.max(...zs)) / 2;
    const low = Math.min(...ys);
    const road = floorY(surface, x, low + 12, z, 30);
    const len = Math.hypot(g.normal.x, g.normal.y, g.normal.z) || 1;
    return { c: { x, y: Number.isNaN(road) ? low : road, z }, n: { x: g.normal.x / len, y: g.normal.y / len, z: g.normal.z / len } };
  };
  const distances = finalLap => {
    const d = sections.map(() => Infinity);
    for (let pass = 0; pass < sections.length; pass++) {
      let changed = false;
      sections.forEach((s, i) => {
        for (const edge of s.outgoing) {
          const boundary = edge.section === first || (finalLap && edge.gate.final);
          const candidate = s.length + (boundary ? 0 : d[edge.section]);
          if (candidate < d[i]) { d[i] = candidate; changed = true; }
        }
      });
      if (!changed) break;
    }
    return d;
  };
  info = {
    gateOut: sections.map(s => gate((s.outgoing[0] ?? s.incoming[0]).gate)),
    next: sections.map((s, i) => s.outgoing[0]?.section ?? i),
    finish: { regular: distances(false), final: distances(true), first },
  };
  tracks.set(world, info);
  return info;
}

/** finish-context.ts finishContext: [on the last lap, metres to the finish]. */
function finishContext(context, route, laps) {
  if (route.lap > laps) return [0, 0];
  const last = route.lap === laps;
  const current = (last ? context.final : context.regular)[route.section] - route.localDistance;
  const remaining = last ? current : current + Math.max(0, laps - route.lap - 1) * context.regular[context.first] + context.final[context.first];
  return [last ? 1 : 0, Number.isFinite(remaining) ? Math.max(0, remaining) : Math.max(0, context.regular[context.first] || 0) * Math.max(1, laps - route.lap + 1)];
}

const A = { x: 0, y: 0, z: 0 }, B = { x: 0, y: 0, z: 0 }, DOWN7 = { x: 0, y: -7, z: 0 }, DOWN_FALL = { x: 0, y: -FALL_PROBE_M, z: 0 };

/**
 * kartrl.ts RlEnv.observe() for the race `base` (a kart-ai-lab KartEnvironment): `wall` = the kart touched a wall during the
 * last decision's ticks, `prev` = the last decision's [steer observation, accel, drift, booster, exceed], `official` =
 * less than 100 ms of race. Returns the 82 values as 32-bit floats.
 */
export function ktObserve(base, wall, prev, official, size = KT_OBS_SIZE) {
  const v = base.vehicle, world = base.world, surface = world.surface, laps = base.config.laps;
  const info = trackInfo(world), route = world.getRouteState(v), section = route.section;
  const o = new Float32Array(size), st = v.state, body = v.body, p = body.position;
  let fx = body.forward.x, fz = body.forward.z, h = Math.hypot(fx, fz) || 1; fx /= h; fz /= h;
  let rx = body.right.x, rz = body.right.z; h = Math.hypot(rx, rz) || 1; rx /= h; rz /= h;
  A.x = p.x; A.y = p.y + 1; A.z = p.z;
  const below = surface.queryBest(A, DOWN_FALL, false);
  const ground = below <= 1 ? p.y + 1 - FALL_PROBE_M * below : p.y;
  let i = 0;
  o[i++] = st.forwardSpeed / 60; o[i++] = st.lateralSpeed / 20; o[i++] = body.linearVelocity.y / 20;
  o[i++] = Math.max(-2, Math.min(2, st.yawRate / 3)); o[i++] = body.forward.y * 2; o[i++] = body.right.y * 2;
  o[i++] = st.steering * 5; o[i++] = st.drifting ? 1 : 0; o[i++] = st.driftDirection;
  o[i++] = Math.min(st.driftTime, 2) / 2; o[i++] = Math.max(-1.5, Math.min(1.5, st.slipAngle));
  o[i++] = Math.min(st.boostGauge, 1.5); o[i++] = st.nitro / 2; o[i++] = Math.min(st.boostTime, 3) / 3;
  const phase = v.runtime.physicsState, exceedCapacity = v.tuning.instAccelGaugeLength;
  o[i++] = phase === 1 ? 1 : 0; o[i++] = wall ? 1 : 0;
  o[i++] = phase === 2 ? 1 : 0; o[i++] = phase === 3 || phase === 4 ? 1 : 0; o[i++] = phase === 10 ? 1 : 0;
  o[i++] = [2, 4, 5, 6].includes(v.runtime.animationSlot) ? 1 : 0;
  o[i++] = exceedCapacity > 0 ? v.runtime.instantGauge / exceedCapacity : 0;
  o[i++] = v.runtime.instantAccelerationActive ? 1 : 0;
  const chargerCapacity = v.tuning.chargerSystemBoosterUseCount >>> 0;
  const chargerEnabled = !!v.runtime.chargerEnabled && chargerCapacity > 0;
  o[i++] = chargerEnabled ? 1 : 0;
  o[i++] = chargerEnabled ? Math.min(1, (v.runtime.chargerPendingUses >>> 0) / chargerCapacity) : 0;
  o[i++] = chargerEnabled && v.runtime.chargerActive ? 1 : 0;
  const chargerDuration = Math.max(1, Number(v.tuning.chargerSystemUseTime) || 0);
  o[i++] = chargerEnabled && v.runtime.chargerActive
    ? Math.max(0, Math.min(1, (Number(v.runtime.chargerExpiryMs) - Number(v.runtime.currentUpdateMs)) / chargerDuration)) : 0;
  o[i++] = official ? 1 : 0;
  o[i++] = prev[0]; o[i++] = prev[1]; o[i++] = prev[2]; o[i++] = prev[3]; o[i++] = prev[4];
  o[i++] = Math.min(1, Math.max(0, (p.y - ground) / 5)); // airborne (the jump hint is northeu_r02's only)
  for (let g = 0, s = section; g < N_GATES; g++, s = info.next[s]) {
    const gate = info.gateOut[s], dx = gate.c.x - p.x, dz = gate.c.z - p.z;
    o[i++] = Math.max(-4, Math.min(4, (dx * fx + dz * fz) / 100));
    o[i++] = Math.max(-4, Math.min(4, (dx * rx + dz * rz) / 100));
    o[i++] = Math.max(-2, Math.min(2, (gate.c.y - p.y) / 30));
    o[i++] = gate.n.x * fx + gate.n.z * fz; o[i++] = gate.n.x * rx + gate.n.z * rz;
  }
  const rays = RAY_DEG.length;
  for (let k = 0; k < rays; k++) {
    const dx = fx * RAY_COS[k] + rx * RAY_SIN[k], dz = fz * RAY_COS[k] + rz * RAY_SIN[k], range = RAY_RANGE[k];
    let x = p.x, z = p.z, y = ground, dist = 0, hit = range, drop = 0;
    for (const step of RAY_STEPS) {
      if (dist >= range) break;
      const nx = x + dx * step, nz = z + dz * step;
      A.x = nx; A.y = y + 3; A.z = nz;
      const f = surface.queryBest(A, DOWN7, false);
      if (!(f <= 1)) {
        // Road ends inside this step: a wall in between counts as a wall, otherwise locate the edge.
        A.x = x; A.y = y + 0.6; A.z = z; B.x = nx - x; B.y = 0; B.z = nz - z;
        const w = surface.queryBest(A, B, true);
        if (w <= 1) { hit = dist + step * w; break; }
        let lo = 0, hiEdge = 1;
        for (let r = 0; r < 3; r++) {
          const mid = (lo + hiEdge) / 2;
          A.x = x + dx * step * mid; A.y = y + 3; A.z = z + dz * step * mid;
          if (surface.queryBest(A, DOWN7, false) <= 1) lo = mid; else hiEdge = mid;
        }
        hit = dist + step * lo; drop = 1; break;
      }
      const ny = y + 3 - 7 * f;
      A.x = x; A.y = y + 0.6; A.z = z; B.x = nx - x; B.y = ny - y; B.z = nz - z;
      const w = surface.queryBest(A, B, true);
      if (w <= 1) { hit = dist + step * w; break; }
      x = nx; z = nz; y = ny; dist += step;
    }
    o[i + k] = Math.min(hit, range) / 80; o[i + rays + k] = drop;
  }
  const [last, metres] = finishContext(info.finish, route, laps);
  o[80] = last; o[81] = metres / 1000;
  if (size === KT_LINK_OBS_SIZE) {
    const exitWindow = v.runtime.driftLifecycleB50, boosting = v.runtime.driftLifecycleB44;
    o[82] = exitWindow > 0 ? Math.min(1, exitWindow / 0.5) : 0; o[83] = boosting > 0 ? Math.min(1, boosting / 0.5) : 0;
  }
  return o;
}

/** A decision's head values as the keys held (accel 3, re-press up, holds the throttle). */
function decisionKeys([steer, accel, drift, boost, exceed]) {
  return { left: steer === 1 || steer === 3, right: steer === 2 || steer === 3, up: accel === 1 || accel === 3, down: accel === 2, drift: drift === 1, boost: boost === 1, exceed: exceed === 1 };
}

/**
 * The TAS frame [steer, up, drift, booster, exceed, down] for one tick of the export: `keys` the decision's keys (booleans),
 * `repress` the keys the decision presses again (only on the decision's first tick), `up` the keys the export's kart held
 * after the previous tick, `ours` the keys the TAS frames held (updated), `tap` whether the environment taps the booster key
 * before the driver's keys. kt-keys-to-frames.mjs ticksToFrames on this tick's edges.
 */
function tickFrame(keys, repress, up, ours, tap) {
  const frame = [(keys.left ? 1 : 0) | (keys.right ? 2 : 0), 0, 0, 0, 0, 0];
  for (const [slot, key] of [[1, 'up'], [2, 'drift'], [3, 'boost'], [4, 'exceed'], [5, 'down']]) {
    const pressed = (keys[key] && !up[key]) || (tap && key === 'boost');
    const tapOnly = pressed && !keys[key];
    const value = keys[key] || tapOnly ? (repress[key] || pressed && ours[key] ? 2 : 1) : 0;
    frame[slot] = value;
    ours[key] = value >= 1;
  }
  return frame;
}

/**
 * Drive `race` (race-core openRace at the state to drive from) with the policy until the race ends (finish, or the env's
 * off-track / stuck / clock rules) or `maxFrames` frames: { keys (6 values per 16 ms frame), reason }. With `rand` the
 * actions are drawn from the policy's softmax instead of its argmax.
 */
export function ktDrive(race, policy, maxFrames = 20000, rand = null) {
  const { env, base } = race, v = base.vehicle, rt = v.runtime;
  // what a practice run starting here would have (keyboard-env followDemo)
  base.previousDistance = base.farthest = base.courseProgress(); base.lastProgressAt = base.elapsed;
  const names = ['left', 'right', 'up', 'drift', 'boost', 'exceed', 'down'];
  const up = Object.fromEntries(names.map((k, i) => [k, !!env.held[i]])), ours = { ...up };
  let prev = [0, 0, 0, 0, 0], wall = false, keys = null, repress = null, dualStart = null;
  const out = [];
  for (let t = 0; t < maxFrames && !base.done; t++) {
    if (t % policy.repeat === 0) {
      const official = base.now - env.startNow < START_WINDOW_MS;
      const action = ktAct(policy, ktObserve(base, wall, prev, official, policy.obsSize), rand);
      keys = decisionKeys(action);
      const [steer, accel, drift, boost, exceed] = action;
      // kartrl.ts step: a re-press acts only in an open drift-exit window and on a throttle that was held (kartenv.ts
      // applyKeys); its first tick is the TAS value 2. The last action goes into the next observation as held.
      repress = accel === 3 && rt.driftLifecycleB50 > 0 && up.up ? { up: true } : NO_REPRESS;
      prev = [steerObservation(steer, prev[0]), accel === 1 || accel === 3 ? 1 : accel === 2 ? -1 : 0, drift, boost, exceed];
      wall = false;
    } else repress = NO_REPRESS;
    // the booster key the environment taps: the dual-booster state turned 6 in the last tick (kartenv.ts tapDualBooster, state 8)
    const burning = rt.physicsState === 3 || rt.physicsState === 4;
    const tap = dualStart !== null && burning && rt.dualBoosterState === 6 && dualStart !== 6 && !(keys.boost && !up.boost);
    dualStart = rt.dualBoosterState;
    out.push(tickFrame(keys, repress, up, ours, tap));
    race.step(out.at(-1));
    for (const k of names) up[k] = keys[k];
    wall ||= !!rt.collisionMotionHit;
    if (base.done) break;
    if ((t + 1) % policy.repeat === 0) {
      const distance = base.courseProgress(), p = v.body.position;
      if (distance > base.farthest + 1) { base.farthest = distance; base.lastProgressAt = base.elapsed; }
      const corridor = base.corridorDistance();
      if (![p.x, p.y, p.z, v.displaySpeedKmh()].every(Number.isFinite)) base.reason = 'invalid-state';
      else if (env.offTrack(corridor)) base.reason = 'off-track';
      else if (base.elapsed - base.lastProgressAt > 8000) base.reason = 'stuck';
      else if (base.elapsed >= base.config.maxEpisodeSeconds * 1000) base.reason = 'timeout';
      if (base.reason) { base.done = true; break; }
    }
  }
  return { keys: out, reason: base.reason || (base.done ? 'done' : 'frames') };
}
