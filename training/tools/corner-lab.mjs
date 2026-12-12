// Corner lab: time a scripted driver through a stretch of track with different
// cornering techniques, to measure what drifting, the drift-exit boost (小噴) and
// drift taps (點飄/連噴) are worth in KartSim's physics.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/corner-lab.mjs [kart] [to_metres]
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const lab = path.resolve(fileURLToPath(import.meta.url), '../../../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import('../../tools/kart-vehicles.mjs');
const { KeyboardKartEnvironment } = await import('../../tools/keyboard-env.mjs');
registerGameVehicles(VEHICLES);

const KART = Number(process.argv[2] ?? 1587), TO = Number(process.argv[3] ?? 964), LIMIT_MS = 240000;

/** Signed angle (rad, + = right) from the car's heading to the route point `ahead` metres on. */
function angleTo(base, ahead) {
  const v = base.vehicle, b = v.body, s = base.world.sampleRoute(v, ahead);
  if (!s.sampled) return 0;
  const dx = s.point.x - b.position.x, dz = s.point.z - b.position.z;
  return Math.atan2(dx * b.right.x + dz * b.right.z, dx * b.forward.x + dz * b.forward.z);
}
// body.right points to the car's left in this world, so a positive angle (toward body.right) needs SteerLeft (key 1).
const key = a => (a > 0 ? 1 : 2);

/**
 * A cornering policy. p: { drift: 'none'|'single'|'taps', smallBoost, theta (rad turn ahead
 * that starts a drift), exit (rad near-angle that ends a single drift), tap (ms), gap (ms),
 * lift (m/s grip speed cap in turns) }.
 */
function makePolicy(p) {
  let driftStart = -1, tapOff = -1, reupDone = false;
  return (t, base) => {
    const v = base.vehicle, rt = v.runtime, vel = v.body.linearVelocity, sp = Math.hypot(vel.x, vel.z);
    const near = angleTo(base, Math.max(12, sp * 0.45)), far = angleTo(base, Math.max(25, sp * 1.0));
    const k = { steer: Math.abs(near) < 0.04 ? 0 : key(near), up: 1, shift: 0, ctrl: 0, gauge: 0 };
    // 小噴: the drift-exit window (driftLifecycleB50) is open; release up for one frame so the
    // next frame's press is a forward-down inside the window, as a player does when the drift mark breaks.
    if (rt.driftLifecycleB50 <= 0) reupDone = false;
    else if (p.smallBoost && !reupDone && rt.physicsState !== 3 && rt.physicsState !== 10) { k.up = 0; reupDone = true; }
    const turning = Math.abs(far) > p.theta && sp > 30;
    const boosting = rt.physicsState === 3 || rt.physicsState === 10;
    // Nitro on a straight-ish stretch from plain driving; instant acceleration only on top of a boost.
    if (p.nitro && rt.physicsState === 0 && Math.abs(far) < p.nitroTurn && v.timeAttackSpeedSlots().some(x => x >= 0)) k.ctrl = 1;
    if (p.instant && (boosting || rt.physicsState === 2) && !rt.instantAccelerationActive
        && rt.instantGauge >= v.tuning.instAccelGaugeMinUsable) k.gauge = 1;
    if (p.drift === 'none') {
      if (turning && sp > p.lift) k.up = 0;
    } else if (p.drift === 'single') {
      if (driftStart < 0 && turning) driftStart = t;
      if (driftStart >= 0) {
        if (Math.abs(near) < p.exit || t - driftStart > p.maxDrift) {
          driftStart = -1;
        } else { k.shift = 1; k.steer = key(far); }
      }
    } else if (p.drift === 'taps') {
      if (turning && driftStart < 0 && t >= tapOff + p.gap) driftStart = t;
      if (driftStart >= 0) {
        if (t - driftStart < p.tap) { k.shift = 1; k.steer = key(far); }
        else { driftStart = -1; tapOff = t; }
      }
    }
    return k;
  };
}

async function run(name, p) {
  const base = await sim.KartEnvironment.create(validateConfig({ trackId: 'village_R01', vehicleId: KART, laps: 2 }));
  const env = new KeyboardKartEnvironment(base, 1);
  env.reset(0);
  const v = base.vehicle, rt = v.runtime, policy = makePolicy(p);
  let small = 0, prev = 0, t = 0, end = '', nitros = 0, prev3 = 0;
  for (; t < LIMIT_MS; t += 16) {
    const k = policy(t, base);
    const r = env.step([k.steer, k.up, k.shift, k.ctrl, k.gauge]);
    if (rt.physicsState === 2 && prev !== 2) small++;
    prev = rt.physicsState;
    if (process.env.TRACE && t % 480 === 0) process.stderr.write(`${(t/1000).toFixed(1)}s ${base.courseProgress().toFixed(0)}m ${v.displaySpeedKmh().toFixed(0)}kmh steer${k.steer} up${k.up} near${angleTo(base, 12).toFixed(2)} crash${rt.resultCrashCount} lat${base.corridorDistance().lateral.toFixed(1)}
`);
    if (rt.physicsState === 3 && prev3 !== 3) nitros++;
    prev3 = rt.physicsState;
    if (base.courseProgress() >= TO) { end = 'reached'; break; }
    if (r.done) { end = base.reason; break; }
  }
  return { name, s: (t / 1000).toFixed(2), end, crashes: rt.resultCrashCount, small, nitros,
    gauge: Math.round(rt.committedGauge + rt.pendingGauge + v.timeAttackSpeedSlots().filter(x => x >= 0).length * v.tuning.driftMaxGauge) };
}

const grip = { drift: 'none', theta: 0.35, lift: 45 };
const single = { drift: 'single', theta: 0.45, exit: 0.15, maxDrift: 900, gap: 48, smallBoost: false };
const taps = { drift: 'taps', theta: 0.35, tap: 150, gap: 250, smallBoost: false };
const scenarios = [
  ['抓地過彎（彎道限速 45 m/s）', grip],
  ['抓地過彎（彎道限速 55 m/s）', { ...grip, lift: 55 }],
  ['單次漂移', single],
  ['單次漂移＋小噴', { ...single, smallBoost: true }],
  ['單次漂移＋小噴（較早起漂 0.35）', { ...single, smallBoost: true, theta: 0.35 }],
  ['單次漂移＋小噴（較晚收漂 0.08）', { ...single, smallBoost: true, exit: 0.08 }],
  ['點飄連續（0.15 秒，不接小噴）', taps],
  ['連噴（點飄 0.15 秒＋每次小噴）', { ...taps, smallBoost: true }],
  ['連噴（點飄 0.1 秒＋小噴、間隔 0.2）', { ...taps, smallBoost: true, tap: 100, gap: 200 }],
  ['連噴（點飄 0.25 秒＋小噴、間隔 0.35）', { ...taps, smallBoost: true, tap: 250, gap: 350 }],
];
const best = { ...single, smallBoost: true };
const race = [
  ['抓地過彎', grip],
  ['單漂＋小噴', best],
  ['單漂＋小噴＋氮氣', { ...best, nitro: true, nitroTurn: 0.3 }],
  ['單漂＋小噴＋氮氣＋瞬間加速', { ...best, nitro: true, nitroTurn: 0.3, instant: true }],
  ['同上，氮氣不挑直線', { ...best, nitro: true, nitroTurn: 9, instant: true }],
  ['連噴 0.25＋小噴＋氮氣＋瞬間加速', { ...taps, smallBoost: true, tap: 250, gap: 350, nitro: true, nitroTurn: 0.3, instant: true }],
];
if (TO > 964) scenarios.splice(0, scenarios.length, ...race);
process.stdout.write(`kart ${KART}, start → ${TO} m of village_R01\n`);
for (const [name, p] of process.env.TRACE ? scenarios.slice(0, 1) : scenarios) {
  const r = await run(name, p);
  process.stdout.write(`${r.s} s\t${r.end}\tcrash ${r.crashes}\t小噴 ${r.small}\t氮氣 ${r.nitros}\tgauge ${r.gauge}\t${name}\n`);
}
process.exit(0);
