// Replay a TAS key file in the tool's physics and write the numbers the training service shows for a best race.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/race-stats.mjs <frames.json> --track T --vehicle V --laps N --json out.json
// finished: the replay is done exactly on the file's last frame (a race that does not replay as the one it came from does not count).
// timeMs = finish frame x 16. collisions = the game's wall-crash count, less the hits made while the ski lift has the kart (liftHits: the lift is a dead-end teleport,
// the kart runs into its end wall every time; owner 2026-12-12: one hit there is normal). nitroShare = share of the race with a nitro or dual booster burning
// (physicsState 3, 4, 10). boostShare = share with any boost burning: those plus the start boost (1) and the drift mini-boost (2). links = mini-boosts restarted while the previous one still ran (tools/link-scan.mjs). exceeds = instant accelerations (超越) started.
// throttleOffShare, driftShare = share of the frames with ↑ released, with the drift key down. downFrames = frames with ↓ down.
// firstNitroS, gaugePerS, leftAtFinish = when the first nitro starts, the gauge gained a second, what was left unspent at the finish (gauge-stats.mjs, shared with drift-dissect.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOOST, NITRO, gaugeSummary, stockOf } from './gauge-stats.mjs';

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i < 0 ? def : argv[i + 1]; };
const file = argv[0];
const out = opt('json', null);
if (!file || !out) throw new Error('usage: race-stats.mjs <frames.json> --track T --vehicle V --laps N --json out.json');

const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const frames = (Array.isArray(raw) ? raw : raw.frames).map(f => { const g = f.slice(0, 6); while (g.length < 6) g.push(0); return g; });
const n = frames.length;
const here = path.dirname(fileURLToPath(import.meta.url));
const { openRace } = await import(pathToFileURL(path.join(here, '../../tools/race-core.mjs')).href);
const race = await openRace({ track: opt('track', 'desert_R01'), vehicle: Number(opt('vehicle', 1587)), laps: Number(opt('laps', 2)) });
const { base, env, step } = race;
// The ski lift has the kart (TAS repo #28; the trainer copy's liftCarrying, kt-repress-setup.py): warp-next-controller.ts phases 1 to 3, from entering the warpnext section to the move.
const onLift = controller => controller.phase >= 1 && controller.phase <= 3;

const gauge = [];
let end = n, liftHits = 0, nitroFrames = 0, boostFrames = 0, links = 0, exceeds = 0, prevB44 = 0, prevInstant = false, throttleOff = 0, drift = 0, downFrames = 0;
env.reset(0);
for (let f = 0; f < n; f++) {
  const lifted = onLift(env.warp.controller), crashesBefore = base.vehicle.runtime.resultCrashCount;
  step(frames[f]);
  if (lifted) liftHits += base.vehicle.runtime.resultCrashCount - crashesBefore;
  if (frames[f][1] === 0) throttleOff++;
  if (frames[f][2] > 0) drift++;
  if (frames[f][5] > 0) downFrames++;
  const rt = base.vehicle.runtime;
  gauge.push({ stock: stockOf(base.vehicle), phys: rt.physicsState });
  if (NITRO.has(rt.physicsState)) nitroFrames++;
  if (BOOST.has(rt.physicsState)) boostFrames++;
  if (rt.driftLifecycleB44 > prevB44 + 1e-6 && prevB44 > 0) links++; // a boost restarted while the previous one still ran
  prevB44 = rt.driftLifecycleB44;
  if (rt.instantAccelerationActive && !prevInstant) exceeds++;
  prevInstant = !!rt.instantAccelerationActive;
  if (base.done) { end = f + 1; break; }
}
const finished = base.done && end === n;
const result = { finished, finishFrame: end, frames: n, timeMs: end * 16, collisions: base.vehicle.runtime.resultCrashCount - liftHits, liftHits,
  nitroShare: end ? +(nitroFrames / end).toFixed(4) : 0, boostShare: end ? +(boostFrames / end).toFixed(4) : 0, links, exceeds,
  throttleOffShare: end ? +(throttleOff / end).toFixed(4) : 0, driftShare: end ? +(drift / end).toFixed(4) : 0, downFrames,
  ...gaugeSummary(gauge, end) };
fs.writeFileSync(out, JSON.stringify(result));
process.stdout.write(`${JSON.stringify(result)}\n`);
