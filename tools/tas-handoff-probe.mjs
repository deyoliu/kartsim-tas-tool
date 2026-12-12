// #9/#12: how much the AI loses when it drives on from a race's checkpoints, with and without a tiny edit before.
// For each checkpoint k of the race: the keys up to the checkpoint (as they are, or with one frame changed 30 frames
// before it), then the policy drives on; prints how much later than the race it crosses checkpoints k+1 and k+3.
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-handoff-probe.mjs \
//       --inputs runs/seg-pass/rs-33.frames.json [--workers 4]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { TasSession, trackMap } from './tas-session.mjs';
import { openSearchWorker } from './tas-bruteforce.mjs';
import { checkpointCuts } from './tas-advance.mjs';

const out = line => process.stdout.write(`${line}\n`); // the bootstrap mutes console.log
const { values: a } = parseArgs({ options: {
  track: { type: 'string', default: 'desert_R01' }, inputs: { type: 'string' }, workers: { type: 'string', default: '4' }, policy: { type: 'string' }, samples: { type: 'string', default: '0' },
} });
const inputs = JSON.parse(fs.readFileSync(a.inputs, 'utf8'));
const race = { track: a.track, vehicle: 1587, laps: 2 };
const session = await TasSession.create({ ...race, inputs });
const gates = trackMap(session.race.world).checkpoints.gates;
const policies = (a.policy ?? path.resolve(`runs/ai/${a.track}.policy.json`)).split(',');
const drivers = [...policies.map(p => ({ policy: p, sample: null, name: path.basename(path.dirname(p)) + '/' + path.basename(p) })),
  ...Array.from({ length: Number(a.samples) }, (_, i) => ({ policy: policies[0], sample: i + 1, name: `sample ${i + 1}` }))];
const pool = Array.from({ length: Number(a.workers) }, () => openSearchWorker({ ...race, inputs }));
await Promise.all(pool.map(w => w.opened));
const base = checkpointCuts(await pool[0].analyze(inputs), gates).map(c => c.frame);
const variants = {
  none: keys => keys,
  steer: (keys, f) => keys.map((k, i) => (i === f ? [k[0] ? 0 : 1, ...k.slice(1)] : k)),
  drift: (keys, f) => keys.map((k, i) => (i === f ? [k[0], k[1], k[2] ? 0 : 1, ...k.slice(3)] : k)),
};
const jobs = [];
for (let k = 0; k < base.length - 1; k++) for (const v of Object.keys(variants)) for (let d = 0; d < drivers.length; d++) jobs.push({ k, v, d });
const results = new Map();
let next = 0;
await Promise.all(pool.map(async w => {
  while (next < jobs.length) {
    const { k, v, d } = jobs[next++], c = base[k];
    const r = await w.drive(variants[v](inputs, c - 30), c, drivers[d].policy, drivers[d].sample);
    const cuts = checkpointCuts(await w.analyze(r.inputs), gates).map(x => x.frame);
    const late = j => (cuts[j] === undefined || base[j] === undefined ? null : (cuts[j] - base[j]) * 0.016);
    results.set(`${k}:${v}:${d}`, [late(k + 1), late(k + 3)]);
  }
}));
pool.forEach(w => w.close());
const fmt = x => (x === null ? '   off' : x.toFixed(2).padStart(6));
const best = (k, v) => [0, 1].map(i => { const xs = drivers.map((_, d) => results.get(`${k}:${v}:${d}`)[i]).filter(x => x !== null); return xs.length ? Math.min(...xs) : null; });
out(`AI driving on from each checkpoint of ${a.inputs}: seconds later than the race at checkpoint k+1 / k+3, fastest of ${drivers.length} drivers`);
out('  k   none(+1 +3)    steer(+1 +3)    drift(+1 +3)');
const sums = new Map();
const add = (key, xs) => { const t = sums.get(key) ?? [0, 0]; xs.forEach((x, i) => { t[i] += x ?? 0; }); sums.set(key, t); };
for (let k = 0; k < base.length - 1; k++) {
  out(`${String(k).padStart(3)}  ${Object.keys(variants).map(v => best(k, v).map(fmt).join(' ')).join('   ')}`);
  for (const v of Object.keys(variants)) { add(`best:${v}`, best(k, v)); drivers.forEach((_, d) => add(`${d}:${v}`, results.get(`${k}:${v}:${d}`))); }
}
const row = key => Object.keys(variants).map(v => sums.get(`${key}:${v}`).map(fmt).join(' ')).join('   ');
out(`sum  ${row('best')}`);
drivers.forEach((x, d) => out(`     ${row(d)}  ${x.name}`));
