// #19: key files for the validator (tools/tas-verify.mjs) made the way users make them: per source, its keys and, when
// `search` is given, the result of a bruteforce on them and of an auto-advance on them. Writes runs/verify/<track>-<kind>.frames.json and
// prints how many frames each changed and its finish. Seeds and budgets are fixed, so a rerun writes the same files.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/tas-verify-samples.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TasSession, validateInputs } from './tas-session.mjs';
import { Bruteforce } from './tas-bruteforce.mjs';
import { startAdvance } from './tas-advance.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const out = path.join(root, 'runs/verify');
fs.mkdirSync(out, { recursive: true });
const say = line => process.stdout.write(`${line}\n`); // race-core (through tas-session) silences console.log

// the 1:32.320 reference leaves the searches nothing to gain, so village's searched keys start from an AI race
const sources = [
  { track: 'village_R01', name: 'ref', keys: 'runs/demo/ref.frames.json' },
  { track: 'village_R01', name: 'ai', keys: 'runs/demo/village-121168.frames.json', search: { from: 7300, to: 7550, maxEvals: 600, seed: 11 } },
  { track: 'desert_R01', name: 'ai', keys: 'runs/demo/desert-117344.frames.json', search: { from: 6970, to: 7220, maxEvals: 600, seed: 5 } },
];
const changed = (a, b) => a.reduce((n, f, i) => n + (JSON.stringify(f) === JSON.stringify(b[i]) ? 0 : 1), Math.abs(a.length - b.length));

for (const { track, name, keys: source, search } of sources) {
  const inputs = validateInputs(JSON.parse(fs.readFileSync(path.join(root, source), 'utf8')));
  const write = (kind, keys, finishFrame) => {
    const file = path.join(out, `${track}-${name}${kind}.frames.json`);
    fs.writeFileSync(file, JSON.stringify({ track, vehicle: 1587, frames: keys }));
    say(`${path.relative(root, file)}: ${changed(inputs, keys)} frames changed, finish ${finishFrame} (${(finishFrame * 0.016).toFixed(3)} s)`);
  };
  const session = await TasSession.create({ track, vehicle: 1587, laps: 2, inputs });
  write('', inputs, session.finishFrame);
  if (!search) continue;

  let done;
  await new Bruteforce(session, { params: search }).run(m => { if (m.type === 'done') done = m; });
  write('-bruteforce', done.inputs, done.finishFrame);

  const report = await startAdvance({ track, vehicle: 1587, laps: 2, inputs, params: { workers: 2, maxEvals: 600, maxWindows: 4, seed: 1, from: 6000 } }, () => {}).done;
  if (report.error) throw new Error(`${track} advance: ${report.error}`);
  write('-advance', report.inputs, report.final.finishFrame);
}
