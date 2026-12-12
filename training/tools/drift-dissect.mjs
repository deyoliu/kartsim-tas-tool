// Where a race fills its gauge: every run of the drift key, replayed in the tool's physics, split into drifts that turn the kart (a corner)
// and drifts that leave its direction of travel as it was (a cut drift on a straight: swing one way, counter-steer, swing back).
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/drift-dissect.mjs <frames.json> --track T --vehicle V --laps N [--list 40]
// A drift counts as a cut drift when the direction of travel 45 frames after it differs by less than --straight-deg (default 15) from the
// direction at its first frame. Per drift: start, frames, speed at the start, the slowest speed until 30 frames after it, gauge gained
// (slots count as 1 each), whether both arrows were held (the counter-steer), whether a mini-boost started within 20 frames of its end.
// The summary also gives the first nitro, the share of the race with a boost burning, and what was left unspent at the finish.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOOST, NITRO, gaugeSummary, stockOf } from './gauge-stats.mjs';

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i < 0 ? def : argv[i + 1]; };
const file = argv[0];
if (!file) throw new Error('usage: drift-dissect.mjs <frames.json> --track T --vehicle V --laps N [--list 40] [--straight-deg 15]');
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const frames = (Array.isArray(raw) ? raw : raw.frames).map(f => { const g = f.slice(0, 6); while (g.length < 6) g.push(0); return g; });
const here = path.dirname(fileURLToPath(import.meta.url));
const { openRace } = await import(pathToFileURL(path.join(here, '../../tools/race-core.mjs')).href);
const { base, env, step } = await openRace({ track: opt('track', 'desert_R01'), vehicle: Number(opt('vehicle', 1587)), laps: Number(opt('laps', 2)) });
const STRAIGHT = Number(opt('straight-deg', 15)), LIST = Number(opt('list', 40));

const rows = []; // per frame: speed km/h, direction of travel (rad), gauge + slots, physics state
env.reset(0);
let end = frames.length;
for (let f = 0; f < frames.length; f++) {
  step(frames[f]);
  const v = base.vehicle, vel = v.body.linearVelocity, st = v.state;
  rows.push({ kmh: Math.hypot(vel.x, vel.z) * 3.6, dir: Math.atan2(vel.x, vel.z), stock: stockOf(v), slots: st.nitro, phys: v.runtime.physicsState });
  if (base.done) { end = f + 1; break; }
}
const turn = (a, b) => { let d = Math.abs(a - b) % (2 * Math.PI); if (d > Math.PI) d = 2 * Math.PI - d; return d * 180 / Math.PI; };
const at = f => rows[Math.max(0, Math.min(end - 1, f))];

const drifts = [];
for (let f = 0; f < end; f++) {
  if (!frames[f][2] || (f > 0 && frames[f - 1][2])) continue;
  let to = f; while (to + 1 < end && frames[to + 1][2]) to++;
  let slowest = Infinity, both = false, mini = false;
  for (let k = f; k <= Math.min(end - 1, to + 30); k++) slowest = Math.min(slowest, rows[k].kmh);
  for (let k = f; k <= to; k++) if (frames[k][0] === 3) both = true;
  for (let k = to; k <= Math.min(end - 1, to + 20); k++) if (rows[k].phys === 2 && at(k - 1).phys !== 2) mini = true;
  // a slot that is spent inside the window would hide the gain: count the gauge gained frame by frame instead
  let gained = 0;
  for (let k = f; k <= Math.min(end - 1, to + 10); k++) gained += Math.max(0, rows[k].stock - at(k - 1).stock);
  drifts.push({ from: f, frames: to - f + 1, kmh: at(f - 1).kmh, slowest, gained, both, mini, turned: turn(at(f - 1).dir, at(to + 45).dir), boosting: BOOST.has(at(f - 1).phys) });
  f = to;
}
const cut = drifts.filter(d => d.turned < STRAIGHT), corner = drifts.filter(d => d.turned >= STRAIGHT);
const sum = (list, key) => list.reduce((a, d) => a + d[key], 0);
const mean = (list, key) => (list.length ? sum(list, key) / list.length : 0);
const say = line => process.stdout.write(`${line}\n`);
const firstNitro = rows.findIndex((r, i) => i < end && NITRO.has(r.phys)), summary = gaugeSummary(rows, end);
const boost = rows.slice(0, end).filter(r => BOOST.has(r.phys)).length, nitro = rows.slice(0, end).filter(r => NITRO.has(r.phys)).length;
const nitros = rows.slice(0, end).filter((r, i) => NITRO.has(r.phys) && !NITRO.has(at(i - 1).phys) || (i > 0 && r.slots < rows[i - 1].slots)).length;
say(`${path.basename(file)}: ${base.done ? 'finished' : 'NOT finished'} at frame ${end} (${(end * 0.016).toFixed(3)} s), wall hits ${base.vehicle.runtime.resultCrashCount}`);
say(`  boost burning ${(100 * boost / end).toFixed(1)} % of the race (nitro ${(100 * nitro / end).toFixed(1)} %), nitro starts about ${nitros}, first nitro at ${summary.firstNitroS === null ? "never" : summary.firstNitroS.toFixed(2) + " s"}, gauge gained ${summary.gaugeGained.toFixed(1)} = ${summary.gaugePerS.toFixed(2)} a second, left at the finish: ${summary.leftAtFinish.toFixed(2)} (slots + gauge)`);
const line = (name, list) => say(`  ${name}: ${list.length} drifts, ${sum(list, 'frames')} frames (${(100 * sum(list, 'frames') / end).toFixed(1)} % of the race), gauge gained ${sum(list, 'gained').toFixed(2)}, ` +
  `per drift: ${mean(list, 'frames').toFixed(0)} frames, +${mean(list, 'gained').toFixed(3)} gauge, ${mean(list, 'kmh').toFixed(0)} -> slowest ${mean(list, 'slowest').toFixed(0)} km/h, ` +
  `both arrows ${list.filter(d => d.both).length}, mini-boost after ${list.filter(d => d.mini).length}, started while boosting ${list.filter(d => d.boosting).length}`);
line(`cut drifts (travel direction changed < ${STRAIGHT} deg)`, cut);
line('corner drifts', corner);
const early = drifts.filter(d => d.from < (firstNitro < 0 ? end : firstNitro));
say(`  before the first nitro: ${early.length} drifts (${early.filter(d => d.turned < STRAIGHT).length} cut), gauge gained ${sum(early, 'gained').toFixed(2)}`);
if (LIST > 0) {
  say('  start_s frames kmh slowest gained turned_deg both mini kind');
  for (const d of drifts.slice(0, LIST)) say(`  ${(d.from * 0.016).toFixed(2).padStart(7)} ${String(d.frames).padStart(4)} ${d.kmh.toFixed(0).padStart(4)} ${d.slowest.toFixed(0).padStart(5)} ${d.gained.toFixed(3)} ${d.turned.toFixed(0).padStart(5)} ${d.both ? 'y' : '-'} ${d.mini ? 'y' : '-'} ${d.turned < STRAIGHT ? 'cut' : 'corner'}`);
}
