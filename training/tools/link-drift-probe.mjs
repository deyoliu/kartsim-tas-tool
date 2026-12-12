// What makes the drift-exit window open? From a snapshot, hold shift + a steer key for D frames (then release both, up held),
// optionally counter-steering (both steer keys, the way a drift is held) for the last C frames. Reports the largest slip angle,
// the frame the window (driftLifecycleB50 > 0) opens relative to the release, and when the next drift could start (driftDecay <= 0).
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/link-drift-probe.mjs <frames.json> [--at 3680] [--side 2]
import fs from 'node:fs';
import { TasSession } from '../../tools/tas-session.mjs';
const out = line => process.stdout.write(`${line}\n`);
const argv = process.argv.slice(2), opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i < 0 ? d : argv[i + 1]; };
const inputs = JSON.parse(fs.readFileSync(argv[0], 'utf8'));
const at = Number(opt('at', 3680)), side = Number(opt('side', 2));
const session = await TasSession.create({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs, snapEvery: 16 });
const { base, restore, step } = session.race, snap = session.snaps.get(at);
out(`from frame ${at}; D = shift frames, C = counter-steer frames at the end of D (both steer keys); rel = frames after release`);
for (const C of [0, 3, 8]) for (const D of [4, 6, 8, 10, 14, 20, 30, 45]) {
  if (C >= D) continue;
  restore(snap);
  let maxSlip = 0, open = null, close = null, decayZero = null, boost = null, minKmh = 1e9;
  for (let t = 0; t < D + 120; t++) {
    const drifting = t < D, counter = t >= D - C && t < D;
    step([drifting ? (counter ? 3 : side) : 0, 1, drifting ? 1 : 0, 0, 0, 0]);
    const r = base.vehicle.runtime, slip = Math.atan2(Math.abs(r.localRightSpeed), Math.abs(r.localForwardSpeed)) * 180 / Math.PI;
    maxSlip = Math.max(maxSlip, slip); minKmh = Math.min(minKmh, base.vehicle.displaySpeedKmh());
    if (t >= D) {
      if (open === null && r.driftLifecycleB50 > 0) open = t - D;
      if (open !== null && close === null && !(r.driftLifecycleB50 > 0)) close = t - D;
      if (decayZero === null && !(r.driftDecay > 0) && !r.triggerPhase) decayZero = t;
    }
  }
  out(`C=${C} D=${String(D).padStart(2)}: max slip ${maxSlip.toFixed(1).padStart(5)} deg, window opens rel ${open === null ? '-' : open}${close === null ? '' : ` closes rel ${close}`}, drift allowed again at t=${decayZero}, min ${minKmh.toFixed(0)} km/h`);
}
