// Golden data for the Rust TAS session (issue #8 P2d): a real tools/tas-session.mjs TasSession, a fixed script of
// edits (middle, insert, shorten, break the finish, revert, cut the end and extend), and after each step the first
// changed frame, the summary and the telemetry from that frame on. kart-core's tas-check replays the script.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/tas-dump.mjs \
//     --track desert_R01 --keys runs/demo/desert-117344.frames.json
// Writes kart-core/data/tas/<track>-<keys>.json (gitignored).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const { values: opt } = parseArgs({ options: { track: { type: 'string', default: 'desert_R01' }, keys: { type: 'string', default: 'runs/demo/desert-117344.frames.json' } } });
const { TasSession } = await import('../../tools/tas-session.mjs');
const inputs = JSON.parse(fs.readFileSync(path.resolve(root, opt.keys), 'utf8')).map(f => { const g = f.slice(); while (g.length < 6) g.push(0); return g; });
const session = await TasSession.create({ track: opt.track, vehicle: 1587, laps: 2, inputs });

let s = 12345;
const rnd = n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
const randomFrames = n => Array.from({ length: n }, () => [rnd(4), rnd(5) ? 1 : rnd(3), rnd(3), rnd(3), rnd(3), rnd(6) ? 0 : 1]);
const n = inputs.length;
const script = [
  { edit: { from: 1000, frames: randomFrames(40), removed: 40 } },
  { edit: { from: 4000, frames: randomFrames(10), removed: 0 } },
  { edit: { from: 200, frames: randomFrames(5), removed: 20 } },
  { edit: { from: n - 600, frames: randomFrames(300), removed: 300 } },
  { set: inputs },
  { edit: { from: n - 50, frames: [], removed: 50 } },
  { edit: { from: n - 50, frames: Array.from({ length: 300 }, () => [0, 1, 0, 0, 0, 0]), removed: 0 } },
  { set: inputs },
];

const view = from => { const { lastSim, ...summary } = session.summary(); return { from, summary, telemetry: session.telemetry(from) }; };
const steps = [view(0)];
for (const step of script) {
  const from = step.set ? session.setInputs(step.set) : session.edit(step.edit.from, step.edit.frames, step.edit.removed);
  steps.push(view(from));
}
const name = path.basename(opt.keys, '.frames.json');
const out = path.join(root, 'kart-core/data/tas', `${opt.track}-${name}.json`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ track: opt.track, vehicle: 1587, laps: 2, inputs, script, steps }));
process.stdout.write(`${steps.length} steps, finish ${steps.map(x => x.summary.finishFrame).join(' ')} -> ${out}\n`);
