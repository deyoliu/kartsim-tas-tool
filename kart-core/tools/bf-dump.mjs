// Golden data for the Rust bruteforce and auto-advance (issue #8 P3a): the real tools/tas-bruteforce.mjs and
// tools/tas-advance.mjs on fixed cases with an evaluation budget (maxEvals), so a search is a pure function of its
// seed. Records every message a search sends (timing fields dropped) and each auto-advance report.
// kart-core's bf-check runs the same cases on the Rust core and compares.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/bf-dump.mjs [--only <name part>]
// --only runs just the cases whose name contains the text and merges them into the existing cases.json (same name = replaced).
// Reads the inputs of kart-core/data/tas/<track>-<keys>.json (tas-dump.mjs writes them); writes kart-core/data/bf/cases.json (gitignored).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const { TasSession, trackMap } = await import('../../tools/tas-session.mjs');
const { Bruteforce } = await import('../../tools/tas-bruteforce.mjs');
const { startAdvance } = await import('../../tools/tas-advance.mjs');

const inputsOf = name => JSON.parse(fs.readFileSync(path.join(root, 'kart-core/data/tas', `${name}.json`), 'utf8')).inputs;
const TIMING = new Set(['elapsed']);
const strip = m => JSON.parse(JSON.stringify(m, (k, v) => (TIMING.has(k) ? undefined : v)));

const searches = [
  { name: 'desert frame', keys: 'desert_R01-desert-117344', params: { from: 1900, to: 2050, score: { at: 'frame', frame: 2150 }, maxEvals: 300, seed: 7 } },
  { name: 'village gate', keys: 'village_R01-ref', params: { from: 3000, to: 3100, score: { at: 'gate', gate: 'at 3200' }, maxEvals: 150, seed: 3 } },
  { name: 'desert gate', keys: 'desert_R01-desert-117344', params: { from: 5000, to: 5100, score: { at: 'gate', gate: 'at 5250' }, maxEvals: 300, seed: 3 } },
  // cut: the race does not finish, so there is no tail veto and frame / gate improvements are kept
  { name: 'desert frame, unfinished', keys: 'desert_R01-desert-117344', cut: 2400, params: { from: 1900, to: 2050, score: { at: 'frame', frame: 2150 }, maxEvals: 200, seed: 7 } },
  { name: 'desert gate, unfinished', keys: 'desert_R01-desert-117344', cut: 5600, params: { from: 5000, to: 5100, score: { at: 'gate', gate: 'at 5250' }, maxEvals: 200, seed: 3 } },
  { name: 'village finish', keys: 'village_R01-ref', params: { from: 5500, to: 5700, maxEvals: 120, seed: 11 } },
  { name: 'desert finish, all keys', keys: 'desert_R01-desert-117344', params: { from: 7250, to: 7450, maxEvals: 120, seed: 5, modifyCount: 3, maxShift: 10,
    keys: ['left', 'right', 'up', 'shift', 'ctrl', 'charger', 'down'] } },
  // #18: the lap line (the map's last section) as the score gate; 'lapN-K' is K frames before the end of lap N+1 (lap1 = finish)
  { name: 'desert lap line, lap 1', keys: 'desert_R01-desert-117344', params: { from: 'lap0-180', to: 'lap0-60', score: { at: 'gate', gate: 'lap', occurrence: 'lap0' }, maxEvals: 200, seed: 13 } },
  { name: 'village lap line, finish', keys: 'village_R01-ref', params: { from: 'lap1-200', to: 'lap1-80', score: { at: 'gate', gate: 'lap', occurrence: 'lap1' }, maxEvals: 150, seed: 17 } },
  { name: 'desert start, swing and nitro value', keys: 'desert_R01-desert-117344', params: { from: 0, to: 192, score: { at: 'gate', gate: 'at 150' }, nitroValue: 0.5, tailVeto: false, swing: true, maxEvals: 200, seed: 3 } },
  { name: 'desert gate, nitro value with the tail veto', keys: 'desert_R01-desert-117344', params: { from: 5000, to: 5100, score: { at: 'gate', gate: 'at 5250' }, nitroValue: 0.9, swing: true, maxEvals: 150, seed: 5 } },
  { name: 'desert corner rework', keys: 'desert_R01-desert-117344', params: { from: 2400, to: 2560, score: { at: 'gate', gate: 'at 2620' }, nitroValue: 0.5, tailVeto: false, corner: true, maxEvals: 200, seed: 21 } },
  // link (link噴): re-press of up in exit windows and templates of the AI-made record (tools/link-templates.json) replayed at drift exits
  { name: 'desert link only', keys: 'desert_R01-desert-117344', params: { from: 2400, to: 2620, score: { at: 'gate', gate: 'at 2700' }, nitroValue: 0.5, tailVeto: false, link: true, linkRate: 1, maxEvals: 300, seed: 31 } },
  { name: 'desert link mixed with swing and corner', keys: 'desert_R01-desert-117344', params: { from: 5000, to: 5200, score: { at: 'gate', gate: 'at 5300' }, nitroValue: 0.5, tailVeto: false, swing: true, corner: true, link: true, maxEvals: 300, seed: 33 } },
  { name: 'village link only, finish', keys: 'village_R01-ref', params: { from: 3000, to: 3200, link: true, linkRate: 0.6, maxEvals: 200, seed: 35 } },
  { name: 'desert frame, speed', keys: 'desert_R01-desert-117344', params: { from: 4000, to: 4100, score: { at: 'frame', frame: 4200 }, conditions: { minKmh: 250 }, maxEvals: 100, seed: 9 } },
];
const advances = [
  { name: 'village advance', keys: 'village_R01-ref', params: { workers: 2, maxEvals: 30, maxWindows: 3, seed: 2 } },
  { name: 'desert advance', keys: 'desert_R01-desert-117344', params: { workers: 2, maxEvals: 120, maxWindows: 3, seed: 6, from: 1000 } },
  { name: 'desert advance, gains', keys: 'desert_R01-desert-117344', params: { workers: 2, maxEvals: 300, maxWindows: 3, seed: 1, from: 7000 } }, // windows that gain (frame and finish scores)
  { name: 'desert checkpoints, AI driving on', keys: 'desert_R01-desert-117344', params: { plan: 'checkpoints', checkpoints: 'map', policy: path.join(root, 'runs/ai/desert_R01.policy.json'),
    nitroValue: 0.5, workers: 2, maxEvals: 60, maxWindows: 4, seed: 2 } }, // #9: segments, swings, AI tails, going back
  { name: 'desert advance, gate', keys: 'desert_R01-desert-117344', params: { workers: 2, maxEvals: 25, maxWindows: 2, scoring: 'gate', seed: 4, from: 3000 } },
];

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const wanted = c => !only || c.name.includes(only);
searches.splice(0, searches.length, ...searches.filter(wanted));
advances.splice(0, advances.length, ...advances.filter(wanted));
const sessions = new Map();
const sessionFor = async track => {
  if (!sessions.has(track)) sessions.set(track, await TasSession.create({ track, vehicle: 1587, laps: 2, inputs: [[0, 1, 0, 0, 0, 0]], snapEvery: 16 }));
  return sessions.get(track);
};
const out = { searches: [], advances: [] };
for (const c of searches) {
  const track = c.keys.split('-')[0], inputs = inputsOf(c.keys).slice(0, c.cut), session = await sessionFor(track);
  session.setInputs(inputs);
  const lap = session.race.world.data.lastSection;
  // Every crossing counts for `occurrence` (the server counts from GO), but only lap ends name a lap: on a track whose
  // grid is behind the line (desert) the kart crosses it just after GO, as the lap goes 0 -> 1.
  const crossings = [...session.cols.section.keys()].filter(f => f > 0 && session.cols.section[f - 1] === lap && session.cols.section[f] !== lap);
  const lapEnds = crossings.filter(f => session.cols.lap[f] >= 2);
  for (const k of ['from', 'to']) if (typeof c.params[k] === 'string') { const [, n, back] = c.params[k].match(/^lap(\d+)-(\d+)$/); c.params[k] = lapEnds[n] - Number(back); }
  if (c.params.score?.gate === 'lap') c.params.score = { ...c.params.score, gate: lap, occurrence: crossings.indexOf(lapEnds[Number(c.params.score.occurrence.slice(3))]) };
  else if (typeof c.params.score?.gate === 'string') c.params.score.gate = session.cols.section[Number(c.params.score.gate.split(' ')[1])];
  const t = Date.now(), messages = [];
  await new Bruteforce(session, { params: c.params }).run(m => { if (m.type !== 'progress') messages.push(strip(m)); });
  const done = messages.at(-1);
  out.searches.push({ ...c, track, inputs, messages });
  process.stdout.write(`${c.name}: ${done.evals} evals, ${done.accepted} improvements, rejects ${JSON.stringify(done.rejects)}, ${Date.now() - t} ms
`);
}
for (const c of advances) {
  const track = c.keys.split('-')[0], inputs = inputsOf(c.keys), t = Date.now();
  if (c.params.checkpoints === 'map') c.params.checkpoints = trackMap((await sessionFor(track)).race.world).checkpoints.gates;
  const report = strip(await startAdvance({ track, vehicle: 1587, laps: 2, inputs, params: c.params }, () => {}).done);
  if (report.error) throw new Error(`${c.name}: ${report.error}`);
  out.advances.push({ ...c, track, inputs, report });
  process.stdout.write(`${c.name}: ${report.windows.length} windows, ${report.initial.finishFrame} -> ${report.final.finishFrame} frames, verify ${report.verify.match}, ${Date.now() - t} ms
`);
}
const file = path.join(root, 'kart-core/data/bf/cases.json');
fs.mkdirSync(path.dirname(file), { recursive: true });
if (only && fs.existsSync(file)) { // merge: the cases run now replace those of the same name, new ones are appended
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const k of ['searches', 'advances']) {
    const names = new Set(out[k].map(c => c.name));
    out[k] = [...old[k].filter(c => !names.has(c.name)), ...out[k]];
  }
}
fs.writeFileSync(file, JSON.stringify(out));
process.stdout.write(`-> ${file}
`);
