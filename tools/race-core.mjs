// One race of the issue #1 setup (village_R01, 1587, 2 laps by default) with keyboard controls,
// shared by the key-sequence searches (tools/race-opt.mjs, tools/segment-search.mjs):
// in-place snapshots of the physics state, per-frame legality checks, the env.step path from GO,
// and key sequences as key tracks with time-local mutations.
//
// Snapshots: restore-in-place. A snapshot records the own fields (or elements / entries) of every
// mutable object reachable from the environment, and restoring writes them back into the same
// objects. Objects created after the snapshot simply become unreachable again. Static data (the
// runtime module, track, collision triangles, ~800k objects) is found once by discovery:
// everything reachable after reset that no discovery race changed. Append-only logs keep only
// their length.
//
// Legal: no teleport (moving further in a frame than the speed allows), the kart centre never crosses
// a wall between frames, and finite numbers. Route progress is the game's own (world/route-state.ts):
// it lets a kart skip one section gate and still finish, and freezes progress when two in a row are
// skipped, so a race that skips gates is legal exactly when it still reaches its score point or the finish.
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const here = path.dirname(fileURLToPath(import.meta.url));
const lab = path.resolve(here, '../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const cfg = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { VEHICLES, TRACK_IDS, validateConfig } = cfg;
const { registerGameVehicles } = await import('./kart-vehicles.mjs');
const { registerGameTracks, createBase } = await import('./kart-tracks.mjs');
const { KeyboardKartEnvironment } = await import('./keyboard-env.mjs');
registerGameVehicles(VEHICLES);
registerGameTracks(TRACK_IDS);

const isObj = v => v !== null && typeof v === 'object';
const isWeak = o => o instanceof WeakMap || o instanceof WeakSet;

function record(o) {
  if (ArrayBuffer.isView(o)) return o.slice();
  if (Array.isArray(o)) return o.slice();
  if (o instanceof Map) return [...o];
  if (o instanceof Set) return [...o];
  const keys = Object.keys(o), vals = new Array(keys.length);
  for (let i = 0; i < keys.length; i++) vals[i] = o[keys[i]];
  return { keys, vals };
}
function recordWeak(o, candidates) {
  const entries = [];
  for (const k of candidates) if (isObj(k) || typeof k === 'function') entries.push([k, o.has(k), o instanceof WeakMap ? o.get(k) : undefined]);
  return { weak: entries };
}
function writeBack(o, s) {
  if (s.weak) { for (const [k, has, v] of s.weak) has ? (o instanceof WeakMap ? o.set(k, v) : o.add(k)) : o.delete(k); return; }
  if (ArrayBuffer.isView(o)) { o.set(s); return; }
  if (Array.isArray(o)) { o.length = s.length; for (let i = 0; i < s.length; i++) o[i] = s[i]; return; }
  if (o instanceof Map) { o.clear(); for (const [k, v] of s) o.set(k, v); return; }
  if (o instanceof Set) { o.clear(); for (const v of s) o.add(v); return; }
  const { keys, vals } = s, now = Object.keys(o);
  if (now.length !== keys.length || now.some((k, i) => k !== keys[i])) for (const k of now) if (!keys.includes(k)) delete o[k];
  for (let i = 0; i < keys.length; i++) o[keys[i]] = vals[i];
}
function children(o, s, push) {
  if (s.weak) { for (const [, has, v] of s.weak) if (has && isObj(v)) push(v); return; }
  if (ArrayBuffer.isView(o)) return;
  if (o instanceof Map) { for (const [k, v] of s) { if (isObj(k)) push(k); if (isObj(v)) push(v); } return; }
  if (Array.isArray(o) || o instanceof Set) { for (const v of s) if (isObj(v)) push(v); return; }
  for (const v of s.vals) if (isObj(v)) push(v);
}
function changed(o, s) {
  if (s.weak) return s.weak.some(([k, has, v]) => o.has(k) !== has || (has && o instanceof WeakMap && !Object.is(o.get(k), v)));
  if (ArrayBuffer.isView(o) || Array.isArray(o)) return o.length !== s.length || s.some((v, i) => !Object.is(v, o[i]));
  if (o instanceof Map) return o.size !== s.length || s.some(([k, v]) => !Object.is(o.get(k), v));
  if (o instanceof Set) return o.size !== s.length || s.some(v => !o.has(v));
  const now = Object.keys(o);
  return now.length !== s.keys.length || s.keys.some((k, i) => !Object.is(o[k], s.vals[i]));
}

// Content hash of a snapshot: every recorded value in walk order, walked objects by their walk
// position and anything else by identity. Two races whose snapshots hash alike at the same frame
// are in the same state, so with the same keys from there on they finish alike.
// Log lengths are left out (restores share the log arrays), and so are fields nothing reads:
// DrivingInputAccumulator.driftPressCount only feeds getDriftEdgeMetadata, which has no caller.
const UNREAD = new Set(['driftPressCount']);
const ids = new Map(), f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
const idOf = o => { let i = ids.get(o); if (i === undefined) ids.set(o, i = ids.size + 1); return i; };
function contentHash(objs, saved, logs) {
  const at = new Map(objs.map((o, i) => [o, i]));
  let a = 0x811c9dc5, b = 0x01000193;
  const mix = x => { a = Math.imul(a ^ x, 0x01000193); b = Math.imul(b ^ x, 0x5bd1e995) ^ b >>> 13; };
  const value = v => {
    if (typeof v === 'number') { f64[0] = v; mix(u32[0]); mix(u32[1]); }
    else if (v === null || v === undefined || typeof v === 'boolean') mix(v === true ? 1 : v === false ? 2 : v === null ? 3 : 4);
    else if (typeof v === 'string') { mix(5); for (let i = 0; i < v.length; i++) mix(v.charCodeAt(i)); }
    else if (logs.includes(v)) mix(6);
    else { const i = at.get(v); i === undefined ? (mix(7), mix(idOf(v))) : (mix(8), mix(i)); }
  };
  saved.forEach((s, i) => {
    mix(0xabc0 + i);
    if (s.weak) for (const [k, has, v] of s.weak) { value(k); value(has); value(v); }
    else if (ArrayBuffer.isView(s) || Array.isArray(s)) { mix(s.length); for (const v of s) Array.isArray(v) && objs[i] instanceof Map ? (value(v[0]), value(v[1])) : value(v); }
    else { mix(s.keys.length); for (let j = 0; j < s.keys.length; j++) if (!UNREAD.has(s.keys[j])) { value(s.keys[j]); value(s.vals[j]); } }
  });
  return `${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}

/**
 * A race environment with snapshots. Call discover(seed, int) once before take().
 * Frames advance with step(keys): the env's own key handling and physics frame (env.step without
 * its observation rays). raceStep(seq) is the real env.step path from GO.
 */
export async function openRace({ track = 'village_R01', vehicle = 1587, laps = 2 } = {}) {
  const base = await createBase(sim, cfg, validateConfig({ trackId: track, vehicleId: Number(vehicle), laps: Number(laps) }));
  const env = new KeyboardKartEnvironment(base, 1);
  const world = base.world;
  const FIAT_STATIC = [base.r, base.track, base.config, base.signature];
  // A WeakMap cannot be listed (the route state lives in one, keyed by the kart), so its entries are
  // recorded for candidate keys: the keys discovery found among all objects, plus the snapshot's own.
  const weakKeys = new Map();
  let ROOTS = null, STOP = null;

  /**
   * Walk from roots, skipping `stop`; logs (append-only arrays) keep their length only. Weak
   * containers are recorded after the walk, for their discovered keys plus every walked object,
   * and their values walked in turn.
   */
  function takeFrom(roots, stop) {
    const logs = [base.poses, base.frames, env.keyLog, env.repressLog, env.stateLog].filter(Array.isArray);
    const seen = new Set(), objs = [], saved = [], weak = [];
    const queue = roots.filter(o => !stop.has(o));
    const push = c => { if (!seen.has(c) && !stop.has(c)) queue.push(c); };
    for (let i = 0; i < queue.length || weak.length; i++) {
      if (i >= queue.length) { // queue drained: record the weak containers met so far
        const keys = objs.slice();
        for (const o of weak.splice(0)) {
          const s = recordWeak(o, new Set([...(weakKeys.get(o) ?? []), ...keys]));
          objs.push(o); saved.push(s); children(o, s, push);
        }
        i--; continue;
      }
      const o = queue[i];
      if (seen.has(o)) continue;
      seen.add(o);
      if (logs.includes(o) || Object.isFrozen(o)) continue;
      if (isWeak(o)) { weak.push(o); continue; }
      const s = record(o);
      objs.push(o); saved.push(s);
      children(o, s, push);
    }
    return { objs, saved, logs: logs.map(a => [a, a.length]), hash: contentHash(objs, saved, logs) };
  }
  const take = () => takeFrom(ROOTS, STOP);
  function restore(snap) {
    const { objs, saved } = snap;
    for (let i = 0; i < objs.length; i++) writeBack(objs[i], saved[i]);
    for (const [a, n] of snap.logs) a.length = Math.min(a.length, n);
  }

  /** The real env path from GO (what tools/demo.py record replays): env.step per frame. */
  function raceStep(seq) {
    env.reset(0);
    let r;
    for (let f = 0; f < seq.length && !base.done; f++) r = env.step(seq[f]).result;
    r ??= env.result();
    return { finished: r.reason === 'finished', frames: r.timeMs / 16, collisions: r.collisions, reason: r.reason || 'sequence ended' };
  }

  /** Discovery: which objects can a race change? Races `seed` (env.step) and two random races. */
  function discover(seed, int) {
    env.reset(0);
    const full = takeFrom([env, base], new Set(FIAT_STATIC));
    const initial = new Set(full.objs), mutated = new Set();
    full.objs.forEach((o, i) => { if (full.saved[i].weak) weakKeys.set(o, full.saved[i].weak.filter(([, has]) => has).map(([k]) => k)); });
    const noteChanges = () => {
      // New objects need no entry: they hang off changed objects, which the snapshot walk starts from.
      full.objs.forEach((o, i) => { if (changed(o, full.saved[i])) mutated.add(o); });
    };
    const reference = raceStep(seed); noteChanges();
    for (let k = 0; k < 2; k++) { // short random races (wall hits, spins) for state the reference never touches
      env.reset(0);
      for (let f = 0; f < 900 && !base.done; f++) env.step([int(0, 3), int(0, 2), int(0, 2), int(0, 1), int(0, 2)]);
      noteChanges();
    }
    STOP = new Set([...FIAT_STATIC, ...[...initial].filter(o => !mutated.has(o))]);
    STOP.delete(env.warp); STOP.delete(env.warp.controller);
    for (const o of env.obstacles?.mutable() ?? []) STOP.delete(o); // a slow PRS cycle can stay still for a whole discovery race
    ROOTS = [env, base, ...mutated];
    return { reference, objects: initial.size, weakMaps: weakKeys.size, mutated: mutated.size };
  }

  /** One physics frame with `keys` held (the fast path: no observation rays). */
  function step(keys) { env.pressKeys(keys); env.frame(); }

  /** Per-frame legality of the race from the current state on: check() after each frame returns a reject reason or null. */
  function legality() {
    const v = base.vehicle, obstacles = env.obstacles;
    let px = v.body.position.x, py = v.body.position.y, pz = v.body.position.z;
    // A moving obstacle is no wall for the ray (kart-core's check asks the static track only): the kart pushed through a wall by one is the game's physics, see below.
    const walls = obstacles ? Object.create(world, { obstacleSurface: { value: undefined } }) : world;
    const check = () => {
      const p = v.body.position;
      if (env.warp.teleported) {
        px = p.x; py = p.y; pz = p.z;
        return [p.x, p.y, p.z].every(Number.isFinite) ? null : 'invalid-state';
      }
      // Route progress moves in ~15 m steps, so a teleport shows in the position: moved further than
      // the speed allows.
      const vel = v.body.linearVelocity, stepLen = Math.hypot(vel.x, vel.y, vel.z) * 0.016;
      const dx = p.x - px, dy = p.y - py, dz = p.z - pz, moved = Math.hypot(dx, dy, dz);
      if (moved > stepLen * 1.5 + 0.5) return 'teleport';
      if (moved > 1e-3 && walls.rayQuery({ x: px, y: py + 0.5, z: pz }, { x: dx, y: dy, z: dz }, true)) {
        // The game resolves a wall hit and then an obstacle's recoil in the same substep, so an obstacle that touches the kart can push its
        // centre through a wall (forest_R06, #26): that is what the game does, not a tunnelling exploit. Frames after it are judged as on every track.
        if (!obstacles?.touched) return 'wall-cross';
        check.waived++;
      }
      px = p.x; py = p.y; pz = p.z;
      if (![p.x, p.y, p.z].every(Number.isFinite)) return 'invalid-state';
      return null;
    };
    check.waived = 0;
    return check;
  }

  const START = base.track.data.start;
  /** Metres past the start/finish line along its forward direction: finer than route progress. */
  const pastLine = p => (p.x - START.position.x) * START.forward.x + (p.y - START.position.y) * START.forward.y
    + (p.z - START.position.z) * START.forward.z;

  return { base, env, world, take, restore, raceStep, discover, step, legality, pastLine };
}

/**
 * A control for legality(): moves the kart (where it is now) 0.4 m through the nearest static wall within `reach` m (16 directions, at the height
 * the check's ray runs) and returns the check's verdict and the wall's distance; null when no wall is that near. The kart is put back after.
 */
export function wallPassVerdict(race, reach = 60) {
  const { world, base } = race, body = base.vehicle.body, at = { ...body.position };
  const origin = { x: at.x, y: at.y + 0.5, z: at.z };
  let wall = null;
  for (let a = 0; a < 16; a++) {
    const d = { x: Math.cos(a * Math.PI / 8), z: Math.sin(a * Math.PI / 8) }, t = world.surface.queryBest(origin, { x: d.x * reach, y: 0, z: d.z * reach }, true);
    if (Number.isFinite(t) && t < 1 && (!wall || t * reach < wall.dist)) wall = { d, dist: t * reach };
  }
  if (!wall) return null;
  const put = along => { body.position.x = at.x + wall.d.x * along; body.position.z = at.z + wall.d.z * along; };
  put(wall.dist - 0.2);
  const check = race.legality();
  put(wall.dist + 0.2);
  const verdict = check();
  put(0);
  return { verdict, dist: wall.dist, check };
}

// ---------------------------------------------------------------- key tracks
// A sequence as seven key tracks (left, right, up, shift, ctrl, charger, down), each a sorted list of
// held intervals [start, end) in frames. Touching intervals of up..down are a re-press (2).
// Key k >= 2 is frame value k - 1; a frame is [steer, up, shift, ctrl, charger, down].
export const KEYS = ['left', 'right', 'up', 'shift', 'ctrl', 'charger', 'down'];
const held = (a, k) => k === 0 ? a[0] === 1 || a[0] === 3 : k === 1 ? a[0] === 2 || a[0] === 3 : a[k - 1] >= 1;
export function toTracks(seq) {
  const tracks = KEYS.map(() => []), open = KEYS.map(() => -1);
  for (let f = 0; f <= seq.length; f++) {
    const a = seq[f];
    for (let k = 0; k < KEYS.length; k++) {
      const h = a ? held(a, k) : false, again = a && k >= 2 && a[k - 1] === 2 && open[k] >= 0;
      if (open[k] >= 0 && (!h || again)) { tracks[k].push([open[k], f]); open[k] = -1; }
      if (h && open[k] < 0) open[k] = f;
    }
  }
  return tracks;
}
export function toSeq(tracks, len) {
  const seq = Array.from({ length: len }, () => [0, 0, 0, 0, 0, 0]);
  tracks.forEach((list, k) => list.forEach(([s, e], i) => {
    const repress = k >= 2 && i > 0 && list[i - 1][1] === s;
    for (let f = s; f < Math.min(e, len); f++) {
      if (k < 2) seq[f][0] |= k + 1; else seq[f][k - 1] = f === s && repress ? 2 : 1;
    }
  }));
  return seq;
}
/** Sorted, non-overlapping, inside [0, len); steer keys merge touching intervals. */
function valid(list, k, len) {
  for (let i = 0; i < list.length; i++) {
    const [s, e] = list[i];
    if (s < 0 || s >= e || s >= len) return false;
    if (i && list[i - 1][1] > s) return false;
  }
  if (k < 2) for (let i = list.length - 1; i > 0; i--) if (list[i - 1][1] === list[i][0]) { list[i - 1][1] = list[i][1]; list.splice(i, 1); }
  for (const iv of list) iv[1] = Math.min(iv[1], len);
  return true;
}
export const firstDiff = (a, b) => {
  for (let f = 0; f < Math.min(a.length, b.length); f++) for (let j = 0; j < 6; j++) if ((a[f][j] ?? 0) !== (b[f][j] ?? 0)) return f;
  return Math.min(a.length, b.length);
};
export const lastDiff = (a, b) => {
  for (let f = Math.min(a.length, b.length) - 1; f >= 0; f--) for (let j = 0; j < 6; j++) if ((a[f][j] ?? 0) !== (b[f][j] ?? 0)) return f;
  return -1;
};

// ---------------------------------------------------------------- mutations
/**
 * Time-local mutations shaped like the reference driver's play, drawn from `rand` (uniform [0,1)).
 * mutate(tracks, len, lo, hi) edits key edges inside frames [lo, hi) only (a warp moves everything
 * after its cut). Each returns { tracks, desc, op }; tracks share unedited key lists.
 */
export function makeMutator(rand) {
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const pick = list => list[Math.floor(rand() * list.length)];
  /** ±lo..hi, small steps likelier: P(d) ~ 1/d. */
  const signed = (lo, hi) => {
    let total = 0; for (let d = lo; d <= hi; d++) total += 1 / d;
    let r = rand() * total, d = lo; while ((r -= 1 / d) > 0 && d < hi) d++;
    return (rand() < 0.5 ? -1 : 1) * d;
  };
  const STEER_KEY = () => (rand() < 0.5 ? 0 : 1);
  const EDGE_KEY = () => pick([0, 0, 1, 1, 2, 3, 3, 3, 4, 5, 5]);
  const free = (list, s, e) => !list.some(([a, b]) => a < e && b > s);
  const inside = (f, lo, hi) => f >= lo && f < hi;
  const fmt = d => `${d > 0 ? '+' : ''}${d}`;

  /** Each returns a description and edits `t` (copy-on-write per key) or returns null. */
  const MUTATIONS = [
    [40, function edge(t, len, lo, hi) { // move one press or release of one key
      const k = EDGE_KEY(), list = t[k];
      const near = list.map((iv, i) => i).filter(i => list[i][0] < hi && list[i][1] > lo);
      if (!near.length) return null;
      const i = pick(near), end = int(0, 1), d = signed(1, 6), at = list[i][end];
      if (!inside(at, lo, hi)) return null;
      const next = list.map(iv => iv.slice()); next[i][end] += d;
      if (!valid(next, k, len)) return null;
      t[k] = next; return `edge ${KEYS[k]} ${end ? 'release' : 'press'} ${fmt(d)} @${at}`;
    }],
    [15, function block(t, len, lo, hi) { // move every edge inside a short window
      const s0 = int(lo, hi - 1), w = int(8, 60), d = signed(1, 4), e0 = Math.min(s0 + w, hi);
      for (let k = 0; k < 6; k++) {
        const next = t[k].map(([s, e]) => [s >= s0 && s < e0 ? s + d : s, e >= s0 && e < e0 ? e + d : e]);
        if (!valid(next, k, len)) return null;
        t[k] = next;
      }
      return `block ${s0}..${e0} ${fmt(d)} @${s0}`;
    }],
    [10, function driftTap(t, len, lo, hi) { // add or remove a short shift tap
      const list = t[3];
      if (rand() < 0.5) {
        const s = int(lo, hi - 2), n = int(1, 5);
        if (!free(list, s - 1, s + n + 1)) return null;
        t[3] = [...list, [s, Math.min(len, s + n)]].sort((a, b) => a[0] - b[0]);
        return `drift-tap add ${n} @${s}`;
      }
      const taps = list.map((iv, i) => [iv, i]).filter(([[s, e]]) => e - s <= 8 && inside(s, lo, hi));
      if (!taps.length) return null;
      const [[s, e], i] = pick(taps);
      t[3] = list.filter((_, j) => j !== i); return `drift-tap remove ${e - s} @${s}`;
    }],
    [10, function upRepress(t, len, lo, hi) { // same-frame up re-press (drift-exit boost): add, remove, move
      const list = t[2], kind = int(0, 2);
      const pairs = list.map((iv, i) => i).filter(i => i > 0 && list[i - 1][1] === list[i][0] && inside(list[i][0], lo, hi));
      if (kind === 0) {
        const long = list.map((iv, i) => i).filter(i => list[i][1] - list[i][0] >= 3 && list[i][0] < hi - 1 && list[i][1] > lo + 1);
        if (!long.length) return null;
        const i = pick(long), [s, e] = list[i], f = int(Math.max(s + 1, lo), Math.min(e - 1, hi - 1));
        const next = list.map(iv => iv.slice()); next.splice(i, 1, [s, f], [f, e]);
        t[2] = next; return `up-repress add @${f}`;
      }
      if (!pairs.length) return null;
      const i = pick(pairs), at = list[i][0], next = list.map(iv => iv.slice());
      if (kind === 1) { next[i - 1][1] = next[i][1]; next.splice(i, 1); t[2] = next; return `up-repress remove @${at}`; }
      const d = signed(1, 4), f = at + d;
      if (f <= next[i - 1][0] || f >= next[i][1]) return null;
      next[i - 1][1] = f; next[i][0] = f; t[2] = next; return `up-repress move ${fmt(d)} @${at}`;
    }],
    [12, function boostMove(t, len, lo, hi) { // move a whole nitro or charger press
      const k = rand() < 0.6 ? 4 : 5, list = t[k];
      const near = list.map((iv, i) => i).filter(i => inside(list[i][0], lo, hi));
      if (!near.length) return null;
      const i = pick(near), d = signed(1, 8), at = list[i][0];
      const next = list.map(iv => iv.slice()); next[i][0] += d; next[i][1] += d;
      if (!valid(next, k, len)) return null;
      t[k] = next; return `${KEYS[k]} move ${fmt(d)} @${at}`;
    }],
    [20, function warp(t, len, lo, hi) { // cut (or insert) d frames at p: everything after comes d frames earlier (later)
      // A kart that gains time somewhere needs its later keys earlier too, or it turns in late and crashes.
      const p = int(Math.max(1, lo), Math.min(len, hi) - 2), d = int(1, 3), cut = rand() < 0.8;
      const start = f => f < p ? f : cut ? (f < p + d ? p : f - d) : f + d;
      const end = f => f >= len ? len : f <= p ? f : cut ? (f < p + d ? p : f - d) : f + d; // a key held to the end stays held
      for (let k = 0; k < 6; k++) {
        const next = t[k].map(([s, e]) => [start(s), end(e)]).filter(([s, e]) => e > s);
        if (!valid(next, k, len)) return null;
        t[k] = next;
      }
      return `warp ${cut ? 'cut' : 'insert'} ${d} @${p}`;
    }],
    [13, function steerTap(t, len, lo, hi) { // add or remove a short steer tap
      const k = STEER_KEY(), list = t[k];
      if (rand() < 0.5) {
        const s = int(lo, hi - 2), n = int(1, 4);
        if (!free(list, s - 1, s + n + 1)) return null;
        t[k] = [...list, [s, Math.min(len, s + n)]].sort((a, b) => a[0] - b[0]);
        return `${KEYS[k]}-tap add ${n} @${s}`;
      }
      const taps = list.map((iv, i) => [iv, i]).filter(([[s, e]]) => e - s <= 4 && inside(s, lo, hi));
      if (!taps.length) return null;
      const [[s, e], i] = pick(taps);
      t[k] = list.filter((_, j) => j !== i); return `${KEYS[k]}-tap remove ${e - s} @${s}`;
    }],
  ];
  const TOTAL_WEIGHT = MUTATIONS.reduce((n, [w]) => n + w, 0);
  function mutate(tracks, len, lo = 0, hi = len) {
    for (;;) {
      let r = rand() * TOTAL_WEIGHT, op = MUTATIONS[0][1];
      for (const [w, fn] of MUTATIONS) { if ((r -= w) < 0) { op = fn; break; } }
      const t = tracks.slice(), desc = op(t, len, lo, hi);
      if (desc) return { tracks: t, desc, op: op.name };
    }
  }
  return { mutate, int };
}
