// Does the trainer replay a whole race's keys (env KT_DEMO, kt-repress-setup.py patch) as the TAS physics plays them? Compares each row of a run's
// train-demo.csv (the kart's position after the replayed frames) with a TAS session of the same key file at that frame.
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/demo-keys-check.mjs <train-demo.csv> --keys <file.frames.json> [--from 0 --to 176]
//   --from/--to: only the rows whose replayed frame count is in that range (a run with two demos: one check per key file)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
const { values: a, positionals: [csv] } = parseArgs({ allowPositionals: true, options: {
  keys: { type: 'string' }, from: { type: 'string', default: '0' }, to: { type: 'string', default: '1e9' }, track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' },
} });
const { TasSession } = await import(pathToFileURL(path.resolve('tools/tas-session.mjs')).href);
const s = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: 2, inputs: JSON.parse(fs.readFileSync(a.keys, 'utf8')), snapEvery: 600 });
const rows = fs.readFileSync(csv, 'utf8').trim().split('\n').slice(1).map(l => l.split(',').map(Number)).filter(r => r[2] > 0 && r[2] >= Number(a.from) && r[2] <= Number(a.to));
let worst = 0, shown = 0;
for (const [, , frames, x, y, z, kmh] of rows) {
  const distance = Math.hypot(s.cols.x[frames] - x, s.cols.y[frames] - y, s.cols.z[frames] - z);
  worst = Math.max(worst, distance);
  if (shown++ < 8 || distance > 1e-3)
    process.stdout.write(`${frames} frames: trainer ${x.toFixed(4)},${y.toFixed(4)},${z.toFixed(4)} ${kmh} km/h; TAS section ${s.cols.section[frames]} ${s.cols.kmh[frames].toFixed(1)} km/h; distance ${distance.toExponential(2)} m\n`);
}
process.stdout.write(`${rows.length} rows, largest distance ${worst.toExponential(2)} m\n`);
process.exit(0);
