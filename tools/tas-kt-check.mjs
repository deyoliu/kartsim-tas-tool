// The kart-train driver (tools/tas-kt-driver.mjs) against the keys of the official trainer's export: drive from GO with the
// policy and compare, frame for frame, with a .frames.json that tools/kt-export-keys.py --tas-exact + kt-keys-to-frames.mjs
// made from the same checkpoint (training/docs/kart-train-export.md). Exit 1 on the first difference.
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-kt-check.mjs \
//       --policy runs/ai/desert_R01.kt-117312.policy.json --keys runs/demo/desert-117344.frames.json \
//       [--trajectory runs/kt-export/best-117312.keys.json]   (the upstream per-tick actions: names the first decision that differs)
// --sample <seed> --out <file>: a sampled drive (the hand-off's aiSamples) written to a file; the check is then only against --keys
// when that file is the same drive, e.g. kart-core's `ai-check <KartSim> <policy> <that file> desert_R01 1587 2 <seed>` (JS == Rust).
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { TasSession } from './tas-session.mjs';
import { loadPolicy, drive } from './tas-ai-driver.mjs';

const out = line => process.stdout.write(`${line}\n`); // the bootstrap mutes console.log
const { values: a } = parseArgs({ options: {
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  policy: { type: 'string' }, keys: { type: 'string' }, trajectory: { type: 'string' }, sample: { type: 'string' }, out: { type: 'string' },
} });
const expected = a.keys ? JSON.parse(fs.readFileSync(a.keys, 'utf8')) : [];
const session = await TasSession.create({ track: a.track, vehicle: a.vehicle, laps: a.laps, inputs: [[0, 0, 0, 0, 0, 0]] });
session.race.restore(session.snaps.get(0));
const clock = performance.now();
const d = drive(session.race, loadPolicy(a.policy), 20000, a.sample === undefined ? null : Number(a.sample));
if (a.out) fs.writeFileSync(a.out, JSON.stringify(d.keys));
const ms = performance.now() - clock;
const first = d.keys.findIndex((k, f) => f < expected.length && k.some((x, j) => x !== (expected[f][j] ?? 0)));
out(`${d.keys.length} frames (${d.reason}), expected ${expected.length}; first difference ${first < 0 ? 'none' : `frame ${first}: ${JSON.stringify(d.keys[first])} vs ${JSON.stringify(expected[first])}`}; ${ms.toFixed(0)} ms`);
if (first >= 0 && a.trajectory) {
  const ticks = JSON.parse(fs.readFileSync(a.trajectory, 'utf8')).ticks;
  out(`  upstream action at tick ${first}: ${ticks[first].action} (decision ${first >> 1}), keys ${JSON.stringify(ticks[first].keys)}, edges ${JSON.stringify(ticks[first].edges)}`);
}
if (a.keys && (first >= 0 || d.keys.length !== expected.length)) process.exit(1);
