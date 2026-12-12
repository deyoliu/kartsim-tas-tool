// Technique lab: measure what each driving technique is worth in KartSim's physics.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/technique-lab.mjs [kart] [track]
//
// A scripted driver follows the route centre line with real key presses (16 ms
// decisions through KeyboardKartEnvironment). Each scenario changes one technique
// against the same baseline from the same start; the report is the distance
// gained by a fixed race time and the gauge/speed it ends with.
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const lab = path.resolve(fileURLToPath(import.meta.url), '../../../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import('../../tools/kart-vehicles.mjs');
const { KeyboardKartEnvironment } = await import('../../tools/keyboard-env.mjs');
registerGameVehicles(VEHICLES);

const KART = Number(process.argv[2] ?? 1587), TRACK = process.argv[3] ?? 'village_R01';
const NITRO = 6;

/** Route-following steering: the key that turns toward the route point `ahead` metres on. */
function autoSteer(base, ahead) {
  const v = base.vehicle, b = v.body, s = base.world.sampleRoute(v, ahead);
  if (!s.sampled) return 0;
  const dx = s.point.x - b.position.x, dz = s.point.z - b.position.z;
  const angle = Math.atan2(dx * b.right.x + dz * b.right.z, dx * b.forward.x + dz * b.forward.z);
  return Math.abs(angle) < 0.04 ? 0 : angle > 0 ? 1 : 2; // body.right points left in this world
}

/**
 * Drive one scenario for `ms` of race time. `script(t, car)` returns key overrides
 * for that 16 ms frame: { steer, up, shift, ctrl, gauge } (steer 'auto' = follow route).
 * `setup(vehicle)` may preload state (e.g. a nitro slot) right after reset.
 */
async function run(name, script, { ms = 3200, setup } = {}) {
  const base = await sim.KartEnvironment.create(validateConfig({ trackId: TRACK, vehicleId: KART, laps: 2 }));
  const env = new KeyboardKartEnvironment(base, 1);
  env.reset(0);
  const v = base.vehicle, rt = v.runtime;
  setup?.(v);
  let maxKmh = 0, crashes = 0, boosts = { 2: 0, 3: 0, 10: 0 }, prevState = 0;
  for (let t = 0; t < ms; t += 16) {
    const ahead = Math.max(12, Math.hypot(v.body.linearVelocity.x, v.body.linearVelocity.z) * 0.45);
    const k = { steer: 'auto', up: 1, shift: 0, ctrl: 0, gauge: 0, ...script(t, { v, rt, base }) };
    const steer = k.steer === 'auto' ? autoSteer(base, ahead) : k.steer;
    const r = env.step([steer, k.up, k.shift, k.ctrl, k.gauge]);
    maxKmh = Math.max(maxKmh, v.displaySpeedKmh());
    if (rt.physicsState !== prevState && boosts[rt.physicsState] !== undefined) boosts[rt.physicsState]++;
    prevState = rt.physicsState;
    if (r.done) { crashes = -1; break; }
  }
  const out = {
    name, metres: +base.courseProgress().toFixed(1), kmh: +v.displaySpeedKmh().toFixed(1), maxKmh: +maxKmh.toFixed(1),
    gauge: +(rt.committedGauge + rt.pendingGauge).toFixed(0), slots: v.timeAttackSpeedSlots().filter(s => s >= 0).length,
    instant: +rt.instantGauge.toFixed(0), crashes: crashes < 0 ? 'ended' : v.runtime.resultCrashCount,
    smallBoosts: boosts[2], nitros: boosts[3], dual: boosts[10],
  };
  return out;
}

const between = (t, a, b) => t >= a && t < b;
const nitroSlot = v => { v.runtime.speedSlots[0] = NITRO; };
const fullInstant = v => { v.runtime.instantGauge = v.tuning.instAccelGaugeLength; };

// Drift taps on the straight: hold shift (with a steer key) for `hold` ms starting at each time in `at`.
const tap = (t, at, hold, dir = 1) => at.some(s => between(t, s, s + hold)) ? { shift: 1, steer: dir } : {};
// Small boost: release up for one frame `gap` ms after each drift ends, then press again.
const reup = (t, at, hold, gap) => at.some(s => between(t, s + hold + gap, s + hold + gap + 16)) ? { up: 0 } : {};

const scenarios = [
  ['基準：開賽就按住上', () => ({})],
  ['起跑太晚：開賽 0.2 秒後才按上', t => t < 200 ? { up: 0 } : {}],
  ['氮氣：0.8 秒時按（起跑加速中）', t => between(t, 800, 832) ? { ctrl: 1 } : {}, { setup: nitroSlot }],
  ['氮氣：1.6 秒時按（起跑加速後）', t => between(t, 1600, 1632) ? { ctrl: 1 } : {}, { setup: nitroSlot }],
  ['雙重加速：氮氣後 25% 時再按一次', t => between(t, 1600, 1632) || between(t, 2380, 2412) ? { ctrl: 1 } : {}, { setup: nitroSlot }],
  ['雙重加速太早：10% 時再按', t => between(t, 1600, 1632) || between(t, 1910, 1942) ? { ctrl: 1 } : {}, { setup: nitroSlot }],
  ['氮氣中放開上 1 幀', t => between(t, 1600, 1632) ? { ctrl: 1 } : between(t, 2000, 2016) ? { up: 0 } : {}, { setup: nitroSlot }],
  ['氮氣＋瞬間加速同時（1.6 秒）', t => between(t, 1600, 1632) ? { ctrl: 1, gauge: 1 } : {}, { setup: v => { nitroSlot(v); fullInstant(v); } }],
  ['瞬間加速在起跑加速中（0.8 秒）', t => between(t, 800, 832) ? { gauge: 1 } : {}, { setup: fullInstant }],
  ['瞬間加速：滿格在 1.6 秒時用', t => between(t, 1600, 1632) ? { gauge: 1 } : {}, { setup: fullInstant }],
];

const results = [];
for (const [name, script, opts] of scenarios) results.push(await run(name, script, opts));
const base = results[0].metres;
console.error = () => {};
process.stdout.write(`kart ${KART} track ${TRACK}, 3.2 s of race time from the start\n`);
for (const r of results)
  process.stdout.write(`${(r.metres - base >= 0 ? '+' : '') + (r.metres - base).toFixed(1)} m\t${r.kmh} km/h (max ${r.maxKmh})\tgauge ${r.gauge} slots ${r.slots} instant ${r.instant}\t2:${r.smallBoosts} 3:${r.nitros} 10:${r.dual}\tcrash ${r.crashes}\t${r.name}\n`);
process.exit(0);
