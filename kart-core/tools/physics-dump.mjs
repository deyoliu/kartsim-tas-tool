// Golden data for the Rust physics core (issue #8 P2c): the vehicle state before and after physics steps of a real
// race, from KartSim itself, so a Rust step can be fed the "before" state and checked against the "after" one.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/physics-dump.mjs \
//     --track desert_R01 (--keys runs/demo/desert-117344.frames.json | --random <seed>) [--every 50] [--frames 4000-4100] [--shape]
// --frame dumps whole vehicle frames (update: clock, 8 substeps, gauges) instead of substeps: {frame, now, input, before, after}.
// --random drives 3000 frames of seeded random keys (wall hits, spins, reversing), as physics-coverage.mjs does.
// Writes kart-core/data/dump/<track>-<keys>.jsonl (gitignored): one line for the vehicle's constants (tuning, collision
// shape, ...), then per dumped frame one line per substep {frame, substep, seconds, input, before, after}.
// --shape prints the vehicle state's shape (paths and kinds) instead of dumping.
// Numbers are written exactly (shortest round-trip), -0 as -0.0. References to track data are written as indices:
// a road descriptor as {"descriptor": n}, n its order of first use in the collision triangles.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const { values: opt } = parseArgs({ options: {
  track: { type: 'string', default: 'desert_R01' }, keys: { type: 'string' },
  every: { type: 'string', default: '50' }, frames: { type: 'string' }, shape: { type: 'boolean' }, random: { type: 'string' }, frame: { type: 'boolean' },
} });
const { openRace } = await import('../../tools/race-core.mjs');
const race = await openRace({ track: opt.track, vehicle: 1587, laps: 2 });
const v = race.base.vehicle;

const { vehicleSnapshotter, json } = await import('./race-state.mjs');
const snap = vehicleSnapshotter(race);
const vehicleState = snap.vehicle;

function shape(x, p, out) {
  if (x === null || typeof x !== 'object') { out.push(`${p}: ${x === null ? 'null' : typeof x}`); return out; }
  if (Array.isArray(x)) { out.push(`${p}: array(${x.length})`); if (x.length) shape(x[0], `${p}[]`, out); return out; }
  for (const [k, y] of Object.entries(x)) shape(y, p ? `${p}.${k}` : k, out);
  return out;
}

function randomKeys(seed, frames) {
  let s = seed >>> 0;
  const rnd = n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
  const out = [];
  while (out.length < frames) {
    const a = [rnd(4), rnd(5) ? 1 : rnd(3), rnd(3), rnd(3), rnd(3), rnd(6) ? 0 : 1];
    for (let k = 2 + rnd(16); k > 0; k--) out.push(a);
  }
  return out.slice(0, frames);
}
const keys = opt.random !== undefined ? randomKeys(Number(opt.random), 3000)
  : JSON.parse(fs.readFileSync(path.resolve(root, opt.keys ?? 'runs/demo/desert-117344.frames.json'), 'utf8'));
const keysName = opt.random !== undefined ? `random${opt.random}` : path.basename(opt.keys ?? 'desert-117344.frames.json', '.frames.json');
race.env.reset(0);
if (opt.shape) {
  process.stdout.write(shape(vehicleState(), '', []).join('\n') + '\n');
  process.stdout.write(`constants: ${Object.keys(v.tuning).length} tuning keys; collisionShape ${JSON.stringify(v.collisionShape).slice(0, 300)}\n`);
  process.exit(0);
}
const [from, to] = opt.frames ? opt.frames.split('-').map(Number) : [0, Infinity];
const every = Number(opt.every);
const out = path.join(root, 'kart-core/data/dump', `${opt.track}-${keysName}${opt.frame ? '-frames' : ''}.jsonl`);
fs.mkdirSync(path.dirname(out), { recursive: true });
const lines = [json({ tuning: v.tuning, collisionShape: v.collisionShape, descriptors: snap.descriptorCount })];

let frame = 0, substep = 0;
const dumping = () => frame >= from && frame <= to && frame % every === 0;
if (opt.frame) {
  const update = v.update.bind(v);
  v.update = (now, input, track) => {
    const before = dumping() ? vehicleState() : null;
    const clock = update(now, input, track);
    if (before) lines.push(json({ frame, now, input, before, after: vehicleState() }));
    return clock;
  };
} else {
  const step = v.stepSubstep.bind(v);
  v.stepSubstep = (seconds, input, track) => {
    const before = dumping() ? vehicleState() : null;
    step(seconds, input, track);
    if (before) lines.push(json({ frame, substep, seconds, input, before, after: vehicleState() }));
    substep++;
  };
}
for (; frame < keys.length && !race.base.done; frame++) { substep = 0; race.step(keys[frame]); }
fs.writeFileSync(out, lines.join('\n') + '\n');
process.stdout.write(`${lines.length - 1} ${opt.frame ? 'frames' : 'substeps'} from ${frame} frames -> ${out}\n`);
