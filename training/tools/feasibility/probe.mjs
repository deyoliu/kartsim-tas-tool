// (1) straight-line acceleration from GO (throttle only, and with start booster)
// (2) cornering: teleport onto the highway straight at a set speed, hold steer (grip) or
//     steer+shift (drift) and measure the velocity vector's turn rate -> radius, lateral accel.
// node --import ./src/bootstrap.mjs <this>
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const lab = path.join(ROOT, '../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import(pathToFileURL(path.join(ROOT, '../tools/kart-vehicles.mjs')).href);
const { KeyboardKartEnvironment } = await import(pathToFileURL(path.join(ROOT, '../tools/keyboard-env.mjs')).href);
registerGameVehicles(VEHICLES);
const base = await sim.KartEnvironment.create(validateConfig({ trackId: 'village_R01', vehicleId: 1587, laps: 2 }));
const env = new KeyboardKartEnvironment(base, 1);
const v = base.vehicle, w = base.world;
const spd = () => Math.hypot(v.body.linearVelocity.x, v.body.linearVelocity.z);

// (1) acceleration from GO
for (const startBoost of [false, true]) {
  env.reset(0);
  const rows = []; let dist = 0, prev = { ...v.body.position };
  for (let f = 0; f < 800; f++) {
    // without start boost: press up 0.2 s late (outside the +-100 ms window)
    const up = startBoost ? 1 : (f >= 13 ? 1 : 0);
    env.pressKeys([0, up, 0, 0, 0]);
    base.now += 16; base.elapsed += 16;
    base.coordinator.run(base.now, env.input.snapshot()); v.updateModeInventory();
    const p = v.body.position; dist += Math.hypot(p.x - prev.x, p.z - prev.z); prev = { ...p };
    rows.push([(f + 1) * 0.016, spd(), dist, v.runtime.physicsState, v.runtime.resultCrashCount]);
  }
  const at = t => rows[Math.round(t / 0.016) - 1];
  console.error(`accel startBoost=${startBoost}: ` + [1, 2, 3, 4, 6, 8, 10, 12].map(t => `t${t}s v=${(at(t)[1] * 3.6).toFixed(0)}km/h d=${at(t)[2].toFixed(0)}m st${at(t)[3]} c${at(t)[4]}`).join(' | '));
  // fit k in a = (2304 - 3v - 0.663v^2)/k on no-boost frames, 120-190 km/h
  let num = 0, den = 0;
  for (let i = 1; i < rows.length; i++) {
    const [t, s] = rows[i], s0 = rows[i - 1][1];
    if (rows[i][3] !== 0 || rows[i][4] > 0 || s < 120 / 3.6 || s > 190 / 3.6) continue;
    const a = (s - s0) / 0.016, F = 2304 - 3 * s - 0.663 * s * s;
    num += F * F; den += F * a;
  }
  if (den) console.error(`  fitted mass scale k = ${(num / den).toFixed(2)} (a = (2304*mult - 3v - 0.663v^2)/k)`);
}

// (2) cornering probe on the highway straight (section 32)
const d = base.track.data;
const sec = d.sections[32];
const a0 = sec.frames[0].position, a1 = sec.frames.at(-1).position;
const hx = a1.x - a0.x, hz = a1.z - a0.z, hl = Math.hypot(hx, hz), fx = hx / hl, fz = hz / hl;
function teleport(kmh, lateral) {
  // body.right = car's left. Lateral +: toward car's left.
  env.reset(0);
  const heading = Math.atan2(fx, fz);
  const px = a0.x + fx * 40, pz = a0.z + fz * 40;
  v.reset(px, a0.y + 0.3, pz, heading);
  const r = v.body.right;
  v.reset(px + r.x * lateral, a0.y + 0.3, pz + r.z * lateral, heading);
  w.resetRouteState(v, v.body.position);
  base.coordinator = new base.r.NormalRaceCoordinator('training', w, v, undefined,
    { isSoloMode: t => t === 'training', isMultiplayerMode: () => false });
  base.coordinator.run(base.now, env.input.snapshot());
  // settle on the ground for a few frames with zero input, then set speed
  for (let i = 0; i < 20; i++) { base.now += 16; base.coordinator.run(base.now, env.input.snapshot()); }
  const s = kmh / 3.6;
  v.body.linearVelocity.x = v.body.forward.x * s; v.body.linearVelocity.z = v.body.forward.z * s;
}
const out = [];
for (const mode of ['grip', 'drift']) for (const kmh of [120, 160, 200, 240, 280, 305]) {
  teleport(kmh, -12); // start on the right side, turn left
  const c0 = v.runtime.resultCrashCount; const hist = [];
  for (let f = 0; f < 75; f++) { // 1.2 s
    env.pressKeys([1, 1, mode === 'drift' ? 1 : 0, 0, 0]);
    base.now += 16; base.coordinator.run(base.now, env.input.snapshot()); v.updateModeInventory();
    const lv = v.body.linearVelocity;
    hist.push([Math.atan2(lv.x, lv.z), spd(), Math.atan2(v.body.forward.x, v.body.forward.z)]);
  }
  const crashed = v.runtime.resultCrashCount - c0;
  // turn rate of velocity direction over 0.4-1.2 s
  const i0 = 25, i1 = 74;
  let dth = 0; for (let i = i0 + 1; i <= i1; i++) { let x = hist[i][0] - hist[i - 1][0]; x = Math.atan2(Math.sin(x), Math.cos(x)); dth += x; }
  const om = Math.abs(dth) / ((i1 - i0) * 0.016);
  const vm = hist.slice(i0, i1 + 1).reduce((s, h) => s + h[1], 0) / (i1 - i0 + 1);
  out.push({ mode, setKmh: kmh, kmhStart: +(hist[0][1] * 3.6).toFixed(0), kmhEnd: +(hist[i1][1] * 3.6).toFixed(0),
    omega: +om.toFixed(3), radius: +(vm / om).toFixed(1), aLat: +(vm * om).toFixed(1), crashed });
}
console.error(JSON.stringify(out, null, 0).replaceAll('},{', '},\n{'));
