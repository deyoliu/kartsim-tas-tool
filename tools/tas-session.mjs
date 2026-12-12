// One TAS race: the inputs are the single source of truth, everything else (per-frame telemetry,
// snapshots, the finish frame) is derived from them by the fast physics path of tools/race-core.mjs.
//
// Frame f of a column is the state after f 16 ms frames from GO (row 0 = the grid). An edit at
// frame k restores the newest snapshot at or before k, re-simulates from there and drops the
// snapshots after it (TMInterface's auto-rewind). Snapshots are taken every `snapEvery` frames.
//
// Used by tools/tas-server.mjs, tools/tas-bruteforce.mjs (each worker owns a session) and
// tests/tas.test.mjs. Start under kart-ai-lab's bootstrap (see tas-server.mjs).
import { openRace } from './race-core.mjs';
import { pickCheckpoints } from './tas-checkpoints.mjs';
import { routeLoop } from './route-loop.mjs';

export const COLUMNS = {
  x: Float32Array, y: Float32Array, z: Float32Array, // physics world position (y up)
  qw: Float32Array, qx: Float32Array, qy: Float32Array, qz: Float32Array,
  kmh: Float32Array, state: Uint8Array, // physicsState: 0 none, 2 small boost, 3/4 nitro, 10 dual nitro
  boostMs: Int32Array, // stateRemainingMs of the running boost
  slip: Float32Array, // slip angle in degrees
  gauge: Float32Array, // committed drift gauge / one bar
  slots: Uint8Array, // filled nitro slots
  progress: Float32Array, lap: Uint8Array, collisions: Uint16Array,
  section: Uint16Array, // route section (checkpoint) the kart is in; it changes when the kart crosses that section's outgoing gate
  slide: Uint8Array, // 1 = drag-slide (拖漂), 2 = drifting
  instant: Uint8Array, // instant acceleration running
  exitWin: Uint8Array, // 1 = the drift-exit small-boost window is open (runtime.driftLifecycleB50 > 0)
  status: Uint16Array, // the pose status word of the .ksv
  illegal: Uint8Array, // 0 legal, else index into ILLEGAL
};
export const ILLEGAL = [null, 'teleport', 'wall-cross', 'invalid-state']; // section skips are the game's business (see race-core.mjs legality)

/** Small deterministic PRNG for discovery's random races. */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 >>> 0) / 2 ** 32);
}

export class TasSession {
  /** Use TasSession.create: the race and its discovery are async. */
  constructor(race, options) {
    this.race = race;
    this.options = options;
    this.snapEvery = options.snapEvery;
    this.inputs = [];
    this.capacity = 0;
    this.cols = {};
    this.snaps = new Map(); // frame -> snapshot
    this.simulated = 0; // rows 0..simulated are valid telemetry
    this.finishFrame = null; // frame count at which the race finished, or null
    this.firstIllegal = null; // { frame, reason }
    this.lastSim = { from: 0, frames: 0, ms: 0 };
  }

  static async create({ track = 'desert_R01', vehicle = 1587, laps = 2, inputs, snapEvery = 60 } = {}) {
    const race = await openRace({ track, vehicle, laps });
    const session = new TasSession(race, { track, vehicle: Number(vehicle), laps: Number(laps), snapEvery });
    const seed = validateInputs((inputs ?? [[0, 1, 0, 0, 0, 0]]).map(f => f.slice())); // 5-value frames (from before the down key) get down = 0
    const r = rng(1), int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
    session.discovery = race.discover(seed, int);
    session.setInputs(seed);
    return session;
  }

  get track() { return this.options.track; }
  get vehicle() { return this.options.vehicle; }
  get laps() { return this.options.laps; }

  /** Replace all inputs and re-simulate from the first changed frame. Returns the first changed frame. */
  setInputs(next) {
    const old = this.inputs;
    let from = 0;
    const n = Math.min(old.length, next.length);
    while (from < n && sameFrame(old[from], next[from])) from++;
    this.inputs = next.map(f => f.slice());
    if (from === old.length && old.length === next.length && this.simulated > 0) return from;
    this.resimulate(from);
    return from;
  }

  /** Replace frames [from, from + removed) by `frames` (inserting, shortening or extending the race). */
  edit(from, frames, removed = frames.length) {
    const next = this.inputs.slice(0, from);
    while (next.length < from) next.push([0, 0, 0, 0, 0, 0]);
    next.push(...frames.map(f => f.slice()), ...this.inputs.slice(from + removed));
    return this.setInputs(next);
  }

  ensureCapacity(n) {
    if (n + 1 <= this.capacity) return;
    const cap = Math.max(n + 1, Math.ceil(this.capacity * 1.5), 1024);
    for (const [name, Type] of Object.entries(COLUMNS)) {
      const col = new Type(cap);
      if (this.cols[name]) col.set(this.cols[name].subarray(0, Math.min(this.capacity, cap)));
      this.cols[name] = col;
    }
    this.capacity = cap;
  }

  /** Telemetry row `f` from the vehicle as it is now. */
  record(f, illegal = 0) {
    const { base } = this.race, v = base.vehicle, rt = v.runtime, c = this.cols, p = v.body.position;
    const q = base.r.PL(v.body), camera = v.driveCameraRuntime();
    const codes = { 1: 7, 2: 3, 3: 1, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 13: 5, 14: 6, 18: 4 };
    c.x[f] = p.x; c.y[f] = p.y; c.z[f] = p.z;
    c.qw[f] = q.w; c.qx[f] = q.x; c.qy[f] = q.y; c.qz[f] = q.z;
    c.kmh[f] = v.displaySpeedKmh();
    c.state[f] = rt.physicsState;
    c.boostMs[f] = rt.stateRemainingMs;
    c.slip[f] = Math.atan2(Math.abs(rt.localRightSpeed), Math.abs(rt.localForwardSpeed)) * 180 / Math.PI;
    c.gauge[f] = rt.committedGauge / v.tuning.driftMaxGauge;
    c.slots[f] = v.timeAttackSpeedSlots().filter(s => s >= 0).length;
    c.progress[f] = base.courseProgress();
    const route = this.race.world.getRouteState(v);
    c.lap[f] = route.lap;
    c.section[f] = route.section;
    c.collisions[f] = rt.resultCrashCount;
    c.slide[f] = rt.oneSubstepDrift ? 1 : rt.activeDrift ? 2 : 0;
    c.instant[f] = rt.instantAccelerationActive ? 1 : 0;
    c.exitWin[f] = rt.driftLifecycleB50 > 0 ? 1 : 0;
    c.status[f] = (codes[camera.stateCode] || 0) | (v.driftVisualRuntime().active ? 128 : 0)
      | (camera.stateCode === 10 ? 8192 : 0) | (camera.action8 ? 32768 : 0);
    c.illegal[f] = illegal;
  }

  /** Rebuild telemetry from frame `from` on: restore the newest snapshot <= from and run to the end of the inputs or the finish. */
  resimulate(from, until = this.inputs.length) {
    const t0 = performance.now(), { race, snapEvery } = this;
    const { base, env, take, restore, step, legality } = race;
    let start = Math.min(from, this.simulated);
    let snapFrame = -1;
    for (const f of this.snaps.keys()) if (f <= start && f > snapFrame) snapFrame = f;
    if (snapFrame < 0) { env.reset(0); snapFrame = 0; } else restore(this.snaps.get(snapFrame));
    for (const f of [...this.snaps.keys()]) if (f > snapFrame) this.snaps.delete(f);
    if (snapFrame === 0 && !this.snaps.has(0)) this.snaps.set(0, take());
    this.ensureCapacity(this.inputs.length);
    if (this.firstIllegal && this.firstIllegal.frame > snapFrame) this.firstIllegal = null;
    this.finishFrame = null;
    // Only the first illegal frame is marked: the check is stateful, so after it the rows mean nothing.
    const check = this.firstIllegal ? null : legality();
    if (snapFrame === 0) this.record(0);
    let f = snapFrame;
    for (; f < until; f++) {
      if (f > snapFrame && f % snapEvery === 0) this.snaps.set(f, take());
      step(this.inputs[f]);
      const reason = !this.firstIllegal && check ? check() : null;
      if (reason) this.firstIllegal = { frame: f + 1, reason };
      this.record(f + 1, reason ? ILLEGAL.indexOf(reason) : 0);
      if (base.done) { this.finishFrame = f + 1; f++; break; }
    }
    this.simulated = f;
    this.lastSim = { from: snapFrame, frames: f - snapFrame, ms: performance.now() - t0 };
    return this.lastSim;
  }

  /** Re-simulate to frame `until` only (the inputs stay): for bruteforce targets that stop early. */
  get seconds() { return this.finishFrame === null ? null : this.finishFrame * 0.016; }

  /** Columns as plain arrays for frames [from, to] inclusive (rounded for the wire). */
  telemetry(from = 0, to = this.simulated) {
    to = Math.min(to, this.simulated);
    const out = { from, to };
    for (const [name, col] of Object.entries(this.cols)) {
      const slice = col.subarray(from, to + 1);
      out[name] = col instanceof Float32Array ? Array.from(slice, v => Math.round(v * 1e4) / 1e4) : Array.from(slice);
    }
    return out;
  }

  summary() {
    return { track: this.track, vehicle: this.vehicle, laps: this.laps, frames: this.inputs.length, simulated: this.simulated,
      finishFrame: this.finishFrame, finishSeconds: this.seconds, snapEvery: this.snapEvery, snapshots: this.snaps.size,
      illegal: this.firstIllegal, lastSim: this.lastSim,
      collisions: this.simulated ? this.cols.collisions[this.simulated] : 0 };
  }

  /** The real env.step path from GO in this session's own race (used by verification and tests). */
  raceFromGo(inputs = this.inputs) { return this.race.raceStep(inputs); }
}

const lapSections = new WeakMap(); // sections array -> the main loop's sections, for a track with forks

/**
 * The track seen from above, for the browser's map: road and wall triangles (x, z), each route
 * section's centre line, and its outgoing gate (checkpoint) as a segment across the road. Gates are
 * the game's own (world/gates.ts): a section only advances when the kart's motion crosses its gate.
 */
export function trackMap(world) {
  const d = world.data, round = v => Math.round(v * 100) / 100;
  const road = [], walls = [];
  for (const t of d.collisionTriangles) (t.normal.y > 0.5 ? road : walls).push(...[t.a, t.b, t.c].flatMap(p => [round(p.x), round(p.z)]));
  const sections = d.sections.map((section, i) => {
    const gate = (section.outgoing[0] ?? section.incoming[0]).gate, n = gate.normal; // an orphan section of a fork (route-loop.mjs) has no way out
    const across = Math.hypot(n.x, n.z) > 1e-6 ? { x: -n.z / Math.hypot(n.x, n.z), z: n.x / Math.hypot(n.x, n.z) } : { x: 1, z: 0 };
    const points = gate.triangles.flat();
    const cx = points.reduce((a, p) => a + p.x, 0) / points.length, cz = points.reduce((a, p) => a + p.z, 0) / points.length;
    const along = points.map(p => (p.x - cx) * across.x + (p.z - cz) * across.z);
    const lo = Math.min(...along), hi = Math.max(...along);
    return {
      center: section.frames.map(f => [round(f.position.x), round(f.position.z)]),
      gate: [[round(cx + across.x * lo), round(cz + across.z * lo)], [round(cx + across.x * hi), round(cz + across.z * hi)]],
      name: gate.name || '', next: section.outgoing.map(o => o.section),
    };
  });
  // Checkpoints lie on the lap only: the main loop, not a fork's other ways or its orphans (their gateBend is 0).
  const { loop } = routeLoop(d.sections, d.firstSection), onlyLoop = loop.length < d.sections.length;
  if (onlyLoop && !lapSections.has(d.sections)) lapSections.set(d.sections, loop.map(i => d.sections[i])); // pickCheckpoints remembers per array
  const picked = pickCheckpoints(onlyLoop ? lapSections.get(d.sections) : d.sections);
  const { count, length, bends, gaps, limit, window } = picked;
  const gates = onlyLoop ? picked.gates.map(g => loop[g]) : picked.gates;
  const gateBend = onlyLoop ? d.sections.map((_, i) => picked.gateBend[loop.indexOf(i)] ?? 0) : picked.gateBend;
  return { road, walls, sections, checkpoints: { gates, count, length, bends, gaps, limit, window, gateBend: gateBend.map(b => Math.round(b * 10) / 10) }, first: d.firstSection, last: d.lastSection, start: [round(d.start.position.x), round(d.start.position.z)] };
}

export function sameFrame(a, b) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && (a[5] ?? 0) === (b[5] ?? 0);
}

/** Check a Frame[] from a JSON body: 6 integers in range per frame; a 5-value frame (files from before the down key) gets down = 0. */
export function validateInputs(inputs) {
  if (!Array.isArray(inputs)) throw new Error('inputs must be an array');
  const max = [3, 2, 2, 2, 2, 2];
  inputs.forEach((f, i) => {
    if (Array.isArray(f) && f.length === 5) f.push(0);
    if (!Array.isArray(f) || f.length !== 6 || !f.every((x, j) => Number.isInteger(x) && x >= 0 && x <= max[j]))
      throw new Error(`frame ${i} is not [steer 0-3, up, shift, ctrl, charger, down 0-2]: ${JSON.stringify(f)}`);
  });
  return inputs;
}
