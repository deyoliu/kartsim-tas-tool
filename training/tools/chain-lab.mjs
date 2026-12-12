// Chain lab: does chaining drift taps into drift-exit boosts (連噴) beat nitro on a straight?
// A scripted driver follows the route; from CHAIN_START each scenario repeats one pattern.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/chain-lab.mjs [kart] [seconds]
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const lab = path.resolve(fileURLToPath(import.meta.url), '../../../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import('../../tools/kart-vehicles.mjs');
const { KeyboardKartEnvironment } = await import('../../tools/keyboard-env.mjs');
registerGameVehicles(VEHICLES);

const KART = Number(process.argv[2] ?? 1587), MS = Number(process.argv[3] ?? 7) * 1000, CHAIN_START = 1500;

function angleTo(base, ahead) {
  const v = base.vehicle, b = v.body, s = base.world.sampleRoute(v, ahead);
  if (!s.sampled) return 0;
  const dx = s.point.x - b.position.x, dz = s.point.z - b.position.z;
  return Math.atan2(dx * b.right.x + dz * b.right.z, dx * b.forward.x + dz * b.forward.z);
}
const steerKey = a => (Math.abs(a) < 0.04 ? 0 : a > 0 ? 1 : 2); // body.right points left

/**
 * Chain pattern: every `period` ms hold shift + a steer key for `hold` ms (alternating sides,
 * or toward the route when `follow`), then release up for one frame once the exit window opens.
 */
function chain({ hold, period, follow = false, instant = false, nitro = false }) {
  let reupDone = false, side = 1;
  return (t, base) => {
    const v = base.vehicle, rt = v.runtime;
    const k = { steer: steerKey(angleTo(base, 15)), up: 1, shift: 0, ctrl: 0, gauge: 0 };
    if (t < CHAIN_START) return k;
    if (nitro && rt.physicsState === 0 && v.timeAttackSpeedSlots().some(x => x >= 0)) k.ctrl = 1;
    if (instant && rt.physicsState >= 2 && !rt.instantAccelerationActive && rt.instantGauge >= v.tuning.instAccelGaugeMinUsable) k.gauge = 1;
    if (!hold) return k;
    const phase = (t - CHAIN_START) % period;
    if (phase === 0) side = -side;
    if (phase < hold) { k.shift = 1; k.steer = follow ? (k.steer || (side > 0 ? 1 : 2)) : (side > 0 ? 1 : 2); }
    if (rt.driftLifecycleB50 <= 0) reupDone = false;
    else if (!reupDone) { k.up = 0; reupDone = true; }
    return k;
  };
}

async function run(name, p, setup) {
  const base = await sim.KartEnvironment.create(validateConfig({ trackId: 'village_R01', vehicleId: KART, laps: 2 }));
  const env = new KeyboardKartEnvironment(base, 1);
  env.reset(0);
  const v = base.vehicle, rt = v.runtime, policy = chain(p);
  setup?.(v);
  const frames = {}; let maxKmh = 0, small = 0, prev = 0, kmhSum = 0, n = 0;
  for (let t = 0; t < MS; t += 16) {
    const k = policy(t, base);
    const r = env.step([k.steer, k.up, k.shift, k.ctrl, k.gauge]);
    const s = rt.physicsState; if (s === 2 && prev !== 2) small++; prev = s;
    if (t >= CHAIN_START) { frames[s] = (frames[s] ?? 0) + 1; kmhSum += v.displaySpeedKmh(); n++; }
    maxKmh = Math.max(maxKmh, v.displaySpeedKmh());
    if (r.done) break;
  }
  const share = Object.entries(frames).map(([s, c]) => `${s}:${Math.round(c / n * 100)}%`).join(' ');
  return `${base.courseProgress().toFixed(0)} m\tavg ${(kmhSum / n).toFixed(0)} max ${maxKmh.toFixed(0)} end ${v.displaySpeedKmh().toFixed(0)} km/h\t小噴 ${small}\tcrash ${rt.resultCrashCount}\tstates ${share}\t${name}`;
}

const nitroSlots = v => { v.runtime.speedSlots[0] = 6; v.runtime.speedSlots[1] = 6; };
const fullInstant = v => { v.runtime.instantGauge = v.tuning.instAccelGaugeLength; };
const scenarios = [
  ['只按住上', {}],
  ['氮氣 ×2（一有就用）', { nitro: true }, nitroSlots],
  ['氮氣 ×2＋瞬加', { nitro: true, instant: true }, v => { nitroSlots(v); fullInstant(v); }],
  ['連噴：點 250 ms／每 500 ms，左右交替', { hold: 250, period: 500 }],
  ['連噴：點 250 ms／每 600 ms', { hold: 250, period: 600 }],
  ['連噴：點 300 ms／每 700 ms', { hold: 300, period: 700 }],
  ['連噴：點 220 ms／每 450 ms', { hold: 220, period: 450 }],
  ['連噴 250/500＋瞬加', { hold: 250, period: 500, instant: true }, fullInstant],
];
process.stdout.write(`kart ${KART}, village_R01 start straight, ${MS / 1000} s; chain from ${CHAIN_START / 1000} s\n`);
for (const [name, p, setup] of scenarios) process.stdout.write((await run(name, p, setup)) + '\n');
process.exit(0);
