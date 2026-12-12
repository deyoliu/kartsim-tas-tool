// What is a re-pressed throttle worth in a drift-exit window? Metres gained or lost, by what the kart was doing.
//
// Replays a key file (TAS frames, [steer, up, shift, ctrl, charger, down]) in the shared physics with snapshots. At the first
// frame of every drift-exit window (driftLifecycleB50 turns > 0) it keeps a snapshot and races two continuations of the same
// keys: as they are, and with the throttle re-pressed (up = 2) in that frame. The difference in distance driven after
// HORIZON seconds is what that one mini-boost was worth there (it ends the nitro the kart is on: vehicle-commands forward-up).
// Used to pick --mini-boost-reward: noticeable next to the metres a link gains, smaller than what overwriting a nitro costs.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/kt-repress-value.mjs <frames.json> [--horizon 3] [--track T] [--vehicle V]
//
// --restart: the value of a LINK, a re-press while a mini-boost (state 2) is still running (driftLifecycleB44 > 0). Every --every-th frame
// of a running mini-boost (>150 km/h, the window opened by hand like --artificial) is tried, and the gain is binned by how much of the boost
// was left: a restart near the end extends the boost by about half a second, a restart right after the start adds almost nothing.
import fs from 'node:fs';
import { openRace } from '../../tools/race-core.mjs';

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i < 0 ? def : argv[i + 1]; };
const say = line => process.stdout.write(`${line}\n`);
const raw = JSON.parse(fs.readFileSync(argv[0], 'utf8'));
const frames = (Array.isArray(raw) ? raw : raw.frames).map(f => { const g = f.slice(0, 6); while (g.length < 6) g.push(0); return g; });
const horizons = String(opt('horizon', '3')).split(',').map(Number).map(s => Math.round(s / 0.016));
const race = await openRace({ track: opt('track', 'desert_R01'), vehicle: Number(opt('vehicle', 1587)), laps: 2 });
const { base, env, step, take, restore } = race;
let seed = 12345;
const int = (lo, hi) => { seed = (seed * 1664525 + 1013904223) >>> 0; return lo + (seed % (hi - lo + 1)); };
race.discover(frames, int);

const rt = () => base.vehicle.runtime;
const restart = argv.includes('--restart');
const every = Number(opt('every', 3));
const artificial = argv.includes('--artificial'); // open a window by hand every 100 frames (speed > 150 km/h): the price of a mini-boost without the open-loop noise of the real windows
const pos = () => { const p = base.vehicle.body.position; return [p.x, p.y, p.z]; };
/** Distance driven over the next `n` frames from the current state, with frame `first` replaced when given. */
function drive(from, n, first) {
  let last = pos(), total = 0;
  const out = [];
  for (let k = 0; k < n && from + k < frames.length && !base.done; k++) {
    step(k === 0 && first ? first : frames[from + k]);
    const p = pos(); total += Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]); last = p;
    if (horizons.includes(k + 1)) out.push(total);
  }
  return out;
}

env.reset(0);
const rows = [];
let wasOpen = false;
const reach = Math.max(...horizons);
for (let f = 0; f < frames.length && !base.done; f++) {
  const open = restart ? f % every === 0 && rt().physicsState === 2 && rt().driftLifecycleB44 > 0 && base.vehicle.displaySpeedKmh() > 150 && frames[f][1] >= 1
    : artificial ? f % 100 === 0 && base.vehicle.displaySpeedKmh() > 150 && frames[f][1] >= 1 : rt().driftLifecycleB50 > 0;
  if (open && (artificial || restart || !wasOpen)) {
    const state = rt().physicsState, left = restart ? rt().driftLifecycleB44 * 1000 : rt().stateRemainingMs, kmh = base.vehicle.displaySpeedKmh();
    const snapshot = take();
    const keep = frames[f].slice(); keep[1] = 2;
    const original = drive(f, reach, null);
    restore(snapshot);
    if (artificial || restart) rt().driftLifecycleB50 = 0.5;
    const pressed = drive(f, reach, keep);
    restore(snapshot);
    if (original.length === horizons.length && pressed.length === horizons.length) rows.push({ f, state, left, kmh, delta: pressed.map((d, i) => d - original[i]) });
  }
  wasOpen = open;
  step(frames[f]);
}
if (restart) {
  say(`restarts tried ${rows.length}; metres gained by re-pressing while a mini-boost runs, by the time the boost had left; after ${horizons.map(h => (h * 0.016).toFixed(1) + ' s').join(' / ')}`);
  const bins = [[0, 50], [50, 120], [120, 250], [250, 380], [380, 500]];
  for (const [lo, hi] of bins) {
    const set = rows.filter(r => r.left >= lo && r.left < hi);
    if (!set.length) continue;
    const mean = i => set.reduce((s, r) => s + r.delta[i], 0) / set.length;
    say(`left ${String(lo).padStart(3)}-${String(hi).padStart(3)} ms n=${String(set.length).padStart(3)} mean ${horizons.map((_, i) => mean(i).toFixed(2).padStart(7)).join(' ')} m   min ${Math.min(...set.map(r => r.delta[0])).toFixed(2)} max ${Math.max(...set.map(r => r.delta[0])).toFixed(2)}`);
  }
  process.exit(0);
}
const kind = r => [3, 4, 10].includes(r.state) ? 'nitro' : r.state === 2 ? 'mini-boost' : 'none';
say(`windows ${rows.length}; metres gained by a re-press at the window's first frame, after ${horizons.map(h => (h * 0.016).toFixed(1) + ' s').join(' / ')}`);
for (const k of ['none', 'mini-boost', 'nitro']) {
  const set = rows.filter(r => kind(r) === k);
  if (!set.length) continue;
  const mean = i => set.reduce((s, r) => s + r.delta[i], 0) / set.length;
  say(`${k.padEnd(10)} n=${String(set.length).padStart(2)} mean ${horizons.map((_, i) => mean(i).toFixed(2).padStart(7)).join(' ')} m   min ${Math.min(...set.map(r => r.delta[0])).toFixed(1)} max ${Math.max(...set.map(r => r.delta[0])).toFixed(1)}`);
}
const nitro = rows.filter(r => kind(r) === 'nitro');
if (nitro.length) {
  say('nitro windows by time the nitro had left (ms): delta m at the first horizon');
  for (const r of nitro.sort((a, b) => a.left - b.left)) say(`  f ${r.f} ${String(Math.round(r.left)).padStart(5)} ms left, ${r.kmh.toFixed(0)} km/h: ${r.delta[0].toFixed(2)}`);
}
