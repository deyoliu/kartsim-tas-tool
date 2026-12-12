// Slip lab: what a held slip angle (側滑角) is worth, to test the "50-56° golden drag-slide" claim.
// Kart 1587 on village_R01's longest straight (section 32), warmed up 1 s at a held speed with the
// transform animation running, then 16 ms keyboard frames. Two experiments:
//
//   hold  Held slip. Before every 2 ms substep the heading is set to (velocity direction + slip),
//         yaw rate to 0 and the velocity turned back onto the straight (|v| kept). Only the force
//         along the velocity changes speed, so this isolates speed change vs slip. Each substep's
//         drive / tire / drag forces are recorded and projected onto the velocity.
//         Modes: release (no Shift: drag-slide above 50.2°, grip below), shift (Shift + Left held: drift).
//   keys  Keys only. Shift + Left until the slip nears the target, Left + Right (drift counter-steer)
//         until it stops growing, then Shift released and a 16 ms Left/none/Right controller holds the
//         drag-slide for 1 s. Velocity is free to turn; compared with driving straight from the same speed.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/slip-lab.mjs [hold|keys|all]
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const here = path.dirname(fileURLToPath(import.meta.url));
const lab = path.resolve(here, '../../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const cfg = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { DrivingAction: A } = await import(pathToFileURL(path.resolve(here, '../../external/KartSim/client/src/input/driving-input.ts')).href);
const { registerGameVehicles } = await import('../../tools/kart-vehicles.mjs');
const { KeyboardKartEnvironment } = await import('../../tools/keyboard-env.mjs');
registerGameVehicles(cfg.VEHICLES);

const WHAT = process.argv[2] ?? 'all';
const D = 180 / Math.PI, SECTION = 32, WARM = 1000, MS = 1500, FIT_FROM = 250;
const base = await sim.KartEnvironment.create(cfg.validateConfig({ trackId: 'village_R01', vehicleId: 1587, laps: 2 }));
const env = new KeyboardKartEnvironment(base, 1);
env.reset(0);

// Six independent keys (a real keyboard can hold Left and Right together), same routing as keyboard-env.
const KEYS = [A.SteerLeft, A.SteerRight, A.Forward, A.Drift, A.UseItemOrBooster, A.GaugeState];
let want = [0, 0, 1, 0, 0, 0];
env.pressKeys = function () {
  const events = [];
  for (const down of [false, true]) KEYS.forEach((id, i) => { if (!!want[i] !== !!this.held6[i] && !!want[i] === down) events.push({ action: id, down }); });
  this.held6 = want.slice(); this.held = want.map(Boolean);
  this.input.dispatch(events, effect => {
    if (['forward-down', 'forward-up', 'drift-start', 'drift-stop', 'reverse-down', 'reverse-up', 'instant-acceleration', 'use-item-or-booster'].includes(effect.kind))
      base.vehicle.handleDrivingCommand(effect, this.input.snapshot());
  });
};
const keys = s => [+s.includes('L'), +s.includes('R'), +s.includes('U'), +s.includes('S'), +s.includes('C'), 0];
const DUMMY = [0, 1, 0, 0, 0];

const hspeed = b => Math.hypot(b.linearVelocity.x, b.linearVelocity.z);
const vdir = b => Math.atan2(b.linearVelocity.x, b.linearVelocity.z);
const heading = b => Math.atan2(b.forward.x, b.forward.z);
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const slipOf = rt => Math.atan2(Math.abs(rt.localRightSpeed), Math.abs(rt.localForwardSpeed)) * D;
function rotateY(vec, a) { const c = Math.cos(a), s = Math.sin(a), x = vec.x, z = vec.z; vec.x = x * c + z * s; vec.z = z * c - x * s; }

/**
 * Per-substep instruments on the vehicle instance: tangential (along horizontal velocity) parts of
 * the drive, tire and drag forces, the total, and whether the drive used driftEscapeForce. `hold`
 * (radians or null) clamps the slip before each substep.
 */
const probe = { on: false, n: 0, escape: 0, drive: 0, tire: 0, drag: 0, susp: 0, road: 0, extra: 0, staged: 0, perp: 0, total: 0, hold: null, d0: null, p0: null, side: 0 };
function instrument(v) {
  const along = (f) => { const b = v.body, s = hspeed(b) || 1; return (f.x * b.linearVelocity.x + f.z * b.linearVelocity.z) / s; };
  // Sideways part, + toward the side the kart's nose points to (turns the velocity toward the heading).
  const across = (f) => { const b = v.body, s = hspeed(b) || 1, nx = -b.linearVelocity.z / s, nz = b.linearVelocity.x / s, side = Math.sign(b.forward.x * nx + b.forward.z * nz) || 1; return (f.x * nx + f.z * nz) * side; };
  const wrapForce = (name, idx, key) => {
    const orig = v[name].bind(v);
    v[name] = (...args) => {
      const f = args[idx], before = { x: f.x, y: f.y, z: f.z };
      if (key === 'drive' && probe.on && v.runtime.oneSubstepDrift) probe.escape++;
      const r = orig(...args);
      if (probe.on) probe[key] += along({ x: f.x - before.x, y: 0, z: f.z - before.z });
      return r;
    };
  };
  wrapForce('applyLongitudinal', 2, 'drive');
  wrapForce('applySteeringAndTires', 2, 'tire');
  wrapForce('applyDrag', 0, 'drag');
  wrapForce('applySuspension', 1, 'susp');
  wrapForce('applyRoadConsumers', 1, 'road');
  const integ = v.integrateVelocity.bind(v);
  v.integrateVelocity = (seconds, force, torque, extra) => {
    if (probe.on) { probe.total += along({ x: force.x + extra.x, z: force.z + extra.z }); probe.extra += along(extra); probe.perp += across({ x: force.x + extra.x, z: force.z + extra.z }); probe.n++; }
    return integ(seconds, force, torque, extra);
  };
  const rebuild = v.rebuildBodyState.bind(v);
  v.rebuildBodyState = (force, torque) => {
    if (probe.hold !== null) {
      const b = v.body, lv = b.linearVelocity, s = hspeed(b);
      lv.x = probe.d0.x * s; lv.z = probe.d0.z * s;
      const a = wrap(Math.atan2(probe.d0.x, probe.d0.z) + probe.side * probe.hold - heading(b));
      for (const vec of [b.right, b.forward, b.up]) rotateY(vec, a);
      b.angularVelocity.y = 0;
      const ox = b.position.x - probe.p0.x, oz = b.position.z - probe.p0.z, t = ox * probe.d0.x + oz * probe.d0.z;
      b.position.x = probe.p0.x + t * probe.d0.x; b.position.z = probe.p0.z + t * probe.d0.z;
    }
    const r = rebuild(force, torque);
    if (probe.on) probe.staged += along(force);
    return r;
  };
}

/** Place the kart on the straight at `kmh`, warm up 1 s (nitro: Ctrl at warm start, 2 slots). */
function place({ kmh, nitro }) {
  env.reset(0);
  const w = base.world, { position: p, forward: f } = w.sections[SECTION].frames[0];
  base.vehicle.reset(p.x, p.y + 0.3, p.z, Math.atan2(f.x, f.z));
  const v = base.vehicle, rt = v.runtime;
  if (!v.__slipLab) { instrument(v); v.__slipLab = true; }
  let completed = 0; { let k = w.data.firstSection; while (k !== SECTION) { completed += w.sections[k].length; k = w.sections[k].outgoing[0].section; } }
  w.routeStates.set(v, { section: SECTION, lap: 1, localDistance: 0, completedDistance: completed, distance: completed, resetAux68: 0, resetAux74: 0, resetAux80: 0, resetAux8C: 0 });
  base.coordinator = new base.r.NormalRaceCoordinator('training', w, v, undefined, { isSoloMode: t => t === 'training', isMultiplayerMode: () => false });
  env.startNow = -Infinity; env.held6 = [0, 0, 0, 0, 0, 0];
  const target = kmh / 3.6, b = v.body;
  const setSpeed = () => { const s = hspeed(b) || 1; b.linearVelocity.x *= target / s; b.linearVelocity.z *= target / s; };
  b.linearVelocity.x = f.x * target; b.linearVelocity.z = f.z * target;
  if (nitro) { rt.speedSlots[0] = 6; rt.speedSlots[1] = 6; }
  for (let t = -WARM; t < 0; t += 16) {
    want = keys(nitro && t === -WARM ? 'UC' : 'U'); env.step(DUMMY); setSpeed();
  }
  b.linearVelocity.x = b.forward.x * target; b.linearVelocity.z = b.forward.z * target; b.linearVelocity.y = 0;
  b.angularVelocity.x = b.angularVelocity.y = b.angularVelocity.z = 0;
  rt.committedGauge = 0; rt.pendingGauge = 0; rt.speedSlots[0] = -1; rt.speedSlots[1] = -1;
  return v;
}

function fit(rows) { // least-squares slope of km/h over seconds
  const n = rows.length, mt = rows.reduce((s, r) => s + r.t, 0) / n, mk = rows.reduce((s, r) => s + r.kmh, 0) / n;
  return rows.reduce((s, r) => s + (r.t - mt) * (r.kmh - mk), 0) / rows.reduce((s, r) => s + (r.t - mt) ** 2, 0);
}

/** Held-slip trial: mode 'release' (no Shift) or 'shift' (Shift + Left held: a drift). */
function holdTrial({ kmh, nitro, slip, mode, ms = MS, fitFrom = FIT_FROM }) {
  const v = place({ kmh, nitro }), b = v.body, rt = v.runtime;
  probe.d0 = { x: Math.sin(vdir(b)), z: Math.cos(vdir(b)) }; probe.p0 = { x: b.position.x, z: b.position.z };
  // Slide to the kart's right (velocity on the -right side) so that Left is steering into it.
  probe.side = 1; probe.hold = slip / D;
  { const a = wrap(Math.atan2(probe.d0.x, probe.d0.z) + slip / D - heading(b)); const r = { ...b.right }; rotateY(r, a);
    if (slip > 0 && (r.x * probe.d0.x + r.z * probe.d0.z) > 0) probe.side = -1; }
  Object.assign(probe, { n: 0, escape: 0, drive: 0, tire: 0, drag: 0, susp: 0, road: 0, extra: 0, staged: 0, perp: 0, total: 0 });
  const rows = [], states = new Set(); let dist = 0, transformed = 0;
  for (let t = 0; t < ms; t += 16) {
    probe.on = t >= fitFrom;
    want = keys(mode === 'shift' ? 'LSU' : 'U'); env.step(DUMMY);
    const k = hspeed(b) * 3.6; dist += hspeed(b) * 0.016;
    rows.push({ t: (t + 16) / 1000, kmh: k }); states.add(rt.physicsState); transformed += env.animation.transformed ? 1 : 0;
  }
  probe.on = false; probe.hold = null;
  const fitRows = rows.filter(r => r.t * 1000 > fitFrom), n = probe.n || 1;
  return { rate: fit(fitRows), dKmh: rows.at(-1).kmh - kmh, dist, escape: probe.escape / n,
    drive: probe.drive / n, tire: probe.tire / n, drag: probe.drag / n, total: probe.total / n,
    susp: probe.susp / n, road: probe.road / n, extra: probe.extra / n, staged: probe.staged / n,
    turn: probe.perp / n / v.tuning.mass / (rows.reduce((q, r) => q + r.kmh, 0) / rows.length / 3.6) * D,
    forceRate: probe.total / n / v.tuning.mass * 3.6, states: [...states].join(''), transformed: transformed / rows.length };
}

/**
 * Keys-only trial. enter: Shift + Left until the predicted slip reaches the target; brake: Left + Right
 * with Shift (drift counter-steer, full 10°) until the slip stops growing; hold 1 s: drag = Shift
 * released, Left / none / Right from a 200 ms slip prediction. (A held drift cannot be modulated by keys:
 * releasing either steer key ends it, so drift-at-a-slip is measured only by `hold`.)
 * Position (not velocity) is pinned to the straight's centre line so the turning kart never meets a wall.
 */
function keysTrial({ kmh, nitro, target, style }) {
  const v = place({ kmh, nitro }), b = v.body, rt = v.runtime;
  const d0 = { x: Math.sin(vdir(b)), z: Math.cos(vdir(b)) }, p0 = { x: b.position.x, z: b.position.z };
  const pin = () => { const ox = b.position.x - p0.x, oz = b.position.z - p0.z, t = ox * d0.x + oz * d0.z; b.position.x = p0.x + t * d0.x; b.position.z = p0.z + t * d0.z; };
  let phase = style === 'grip' ? 'hold' : 'enter', t = 0, prev = 0, holdAt = style === 'grip' ? 0 : -1, dv0 = vdir(b), phaseAt = 0;
  const hold = [], c0 = rt.resultCrashCount;
  Object.assign(probe, { n: 0, escape: 0, drive: 0, tire: 0, drag: 0, susp: 0, road: 0, extra: 0, staged: 0, perp: 0, total: 0 });
  for (; t < 3500; t += 16) {
    const s = slipOf(rt), ds = (s - prev) / 0.016; prev = s;
    if (phase === 'enter' && (s + Math.max(0, ds) * 0.1 >= target || t >= 1500)) { phase = 'brake'; phaseAt = t; }
    if (phase === 'brake' && (ds <= 0 || t - phaseAt >= 300)) { phase = 'hold'; holdAt = t; dv0 = vdir(b); }
    if (phase === 'hold' && t - holdAt >= 1000) break;
    let k = { enter: 'LSU', brake: 'LRSU' }[phase] ?? 'U';
    if (phase === 'hold') {
      const pred = s + ds * 0.2;
      if (style === 'grip') k = 'LU';
      else k = pred < target - 0.5 ? 'LU' : pred > target + 0.5 ? 'RU' : 'U';
    }
    probe.on = phase === 'hold'; want = keys(k); env.step(DUMMY); pin();
    if (phase === 'hold') hold.push({ t: (t - holdAt + 16) / 1000, kmh: hspeed(b) * 3.6, slip: slipOf(rt) });
  }
  probe.on = false;
  if (hold.length < 10) return null;
  const m = hold.reduce((q, r) => q + r.slip, 0) / hold.length;
  const sd = Math.sqrt(hold.reduce((q, r) => q + (r.slip - m) ** 2, 0) / hold.length);
  return { enterMs: holdAt, kmh0: hold[0].kmh, slip: m, sd, rate: fit(hold), escape: probe.escape / (probe.n || 1),
    turn: Math.abs(wrap(vdir(b) - dv0)) * D / (hold.length * 0.016), crash: rt.resultCrashCount - c0,
    forces: ['drive', 'tire', 'drag', 'susp', 'total'].map(key => probe[key] / (probe.n || 1)) };
}

const f0 = (x, d = 0) => (x >= 0 ? '+' : '') + x.toFixed(d);
const out = [];
const SLIPS = [0, 40, 45, 48, 50, 51, 52, 54, 56, 58, 60, 62, 65, 70, 80];
const CASES = [[200, false], [270, false], [200, true], [270, true]];
const label = (kmh, nitro) => `${kmh} km/h ${nitro ? 'nitro+dual' : 'no boost'}`;

if (WHAT === 'hold' || WHAT === 'all') {
  out.push('## hold: slip held every substep, velocity kept on the straight. rate = km/h per s (fit 0.25-1.5 s);',
    '## gain = metres vs slip 0 over 1.5 s; turn = deg/s the sideways force would turn the velocity if it were free;',
    '## esc = share of substeps on driftEscapeForce; forces = mean N along velocity (mass 100), susp = suspension + gravity');
  for (const [kmh, nitro] of CASES) {
    for (const mode of ['release', 'shift']) {
      out.push(`--- ${label(kmh, nitro)}, ${mode === 'release' ? 'Shift released (drag-slide >50.2°, grip below)' : 'Shift+Left held (drift)'}`,
        'slip | rate  | dKmh1.5s | gain m | turn | esc  | drive  tire   drag   susp   total | states trans');
      let ref = null;
      for (const slip of SLIPS) {
        const r = holdTrial({ kmh, nitro, slip, mode });
        if (slip === 0) ref = r;
        out.push(`${String(slip).padStart(4)} | ${f0(r.rate, 1).padStart(5)} | ${f0(r.dKmh, 1).padStart(8)} | ${f0(r.dist - ref.dist, 2).padStart(6)} | ${r.turn.toFixed(0).padStart(4)} | ${r.escape.toFixed(2)} | ${[r.drive, r.tire, r.drag, r.susp, r.total].map(x => f0(x).padStart(6)).join(' ')} | ${r.states} ${r.transformed.toFixed(2)}`);
      }
    }
  }
}

if (WHAT === 'keys' || WHAT === 'all') {
  out.push('## keys: Shift+Left to the target slip, Left+Right counter-steer to stop the spin, then 1 s holding it with 16 ms taps.',
    '## slip = mean±sd over the hold; rate = km/h per s; plain = rate driving straight for 1 s from the same speed; turn = velocity',
    '## direction change deg/s; cost = (plain - rate) / turn = km/h given up per degree turned; esc = drag-slide substeps;',
    '## forces = mean N along velocity: drive tire drag suspension total');
  const plain = new Map();
  const plainRate = (kmh, nitro) => { const key = `${Math.round(kmh)}${nitro}`; if (!plain.has(key)) plain.set(key, holdTrial({ kmh: Math.round(kmh), nitro, slip: 0, mode: 'release', ms: 1000, fitFrom: 0 }).rate); return plain.get(key); };
  for (const [kmh, nitro] of CASES) {
    out.push(`--- ${label(kmh, nitro)}`, 'style | target | hold at | kmh0 | slip      | rate   | plain | turn | cost  | esc  | crash | drive  tire   drag   susp   total');
    const line = (style, target, r) => { const pr = plainRate(r.kmh0, nitro);
      return `${style.padEnd(5)} | ${String(target).padStart(6)} | ${String(r.enterMs).padStart(7)} | ${r.kmh0.toFixed(0)} | ${r.slip.toFixed(1).padStart(4)}±${r.sd.toFixed(1).padEnd(4)} | ${f0(r.rate, 1).padStart(6)} | ${f0(pr, 1).padStart(5)} | ${r.turn.toFixed(0).padStart(4)} | ${((pr - r.rate) / r.turn).toFixed(2).padStart(5)} | ${r.escape.toFixed(2)} | ${String(r.crash).padStart(5)} | ${r.forces.map(x => f0(x).padStart(6)).join(' ')}`; };
    out.push(line('grip', 'Left', keysTrial({ kmh, nitro, target: 0, style: 'grip' })));
    for (const target of [48, 50, 52, 54, 56, 58, 60, 62, 65, 70, 80]) {
      const r = keysTrial({ kmh, nitro, target, style: 'drag' });
      out.push(r ? line('drag', target, r) : `drag  | ${String(target).padStart(6)} | never reached`);
    }
  }
}
process.stdout.write(out.join('\n') + '\n');
process.exit(0);
