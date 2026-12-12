// Does the trainer replay a start template (env KT_START_KEYS, kt-repress-setup.py patch) as the TAS physics plays it? Compares each row of a
// run's train-startkeys.csv (the kart's position and physics state after the replay) with a TAS session of the same template keys.
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/start-keys-check.mjs
//       <train-startkeys.csv> --templates <file> --names a,b   (the names in the order of the file, as KT_START_KEYS filters them)
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values: a, positionals: [csv] } = parseArgs({ allowPositionals: true, options: {
  tas: { type: 'string', default: '.' }, templates: { type: 'string' }, names: { type: 'string' },
} });
const { TasSession, validateInputs } = await import(pathToFileURL(path.resolve(a.tas, 'tools', 'tas-session.mjs')).href);
const names = a.names.split(',');
const templates = JSON.parse(fs.readFileSync(a.templates, 'utf8')).templates.filter(t => names.includes(t.name));
const tas = [];
for (const t of templates) {
  const s = await TasSession.create({ track: t.track, vehicle: t.vehicle, laps: 2, inputs: validateInputs(t.keys) });
  tas.push({ name: t.name, frames: t.keys.length, at: f => ({ f, x: s.cols.x[f], y: s.cols.y[f], z: s.cols.z[f], state: s.cols.state[f] }) });
}
const rows = fs.readFileSync(csv, 'utf8').trim().split('\n').slice(1).map(l => l.split(','));
let worst = 0;
for (const r of rows) {
  const [, , index, frames, x, y, z, state] = r, t = tas[Number(index)];
  // the TAS column index of the state after the last key frame (checked: the closest of frames - 1 .. frames + 1)
  const near = [-1, 0, 1].map(d => t.at(t.frames + d)).map(p => ({ ...p, d: Math.hypot(p.x - x, p.y - y, p.z - z) })).sort((p, q) => p.d - q.d)[0];
  worst = Math.max(worst, near.d);
  process.stdout.write(`${t.name} (${frames} frames): trainer ${Number(x).toFixed(4)},${Number(y).toFixed(4)},${Number(z).toFixed(4)} state ${state}; TAS col ${near.f} ${near.x.toFixed(4)},${near.y.toFixed(4)},${near.z.toFixed(4)} state ${near.state}; distance ${near.d.toExponential(2)} m\n`);
}
process.stdout.write(`${rows.length} rows, largest distance ${worst.toExponential(2)} m\n`);
