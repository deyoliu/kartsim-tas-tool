// Which KartSim code runs while racing (issue #8 P2c): V8 precise coverage over whole races of the env.step path, counted
// only after the tracks are loaded, so the list is what the Rust physics core has to port.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/physics-coverage.mjs
// Races: every runs/demo key file on its track, and two seeded random races (wall hits, spins, reversing) per track.
// Prints (to stdout directly: race-core silences console.log) executed lines per file; writes the executed functions per file to kart-core/data/physics-coverage.json.
import fs from 'node:fs';
import path from 'node:path';
import { Session } from 'node:inspector/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const { openRace } = await import('../../tools/race-core.mjs');
const TRACKS = ['village_R01', 'desert_R01', 'ice_R01', 'forest_R02'];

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

const demoDir = path.join(root, 'runs/demo');
const demos = fs.readdirSync(demoDir).filter(f => f.endsWith('.frames.json'));
const races = [];
for (const track of TRACKS) races.push([track, await openRace({ track, vehicle: 1587, laps: 2 })]);

const session = new Session();
session.connect();
await session.post('Profiler.enable');
await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
await session.post('Profiler.takePreciseCoverage'); // resets the counters: loading is not counted

let frames = 0;
for (const [track, race] of races) {
  const runs = demos.filter(f => (f.startsWith('desert') ? 'desert_R01' : 'village_R01') === track)
    .map(f => JSON.parse(fs.readFileSync(path.join(demoDir, f), 'utf8')));
  runs.push(randomKeys(track.length * 7919, 3000), randomKeys(track.length * 104729, 3000));
  for (const keys of runs) frames += race.raceStep(keys).frames;
}
const { result } = await session.post('Profiler.takePreciseCoverage');

const files = [];
for (const script of result) {
  if (!script.url.startsWith('file:')) continue;
  const file = fileURLToPath(script.url);
  const rel = path.relative(root, file).replaceAll('\\', '/');
  if (rel.startsWith('..') || rel.includes('node_modules')) continue;
  const source = fs.readFileSync(file, 'utf8');
  const lineOf = [];
  for (let i = 0, line = 0; i <= source.length; i++) { lineOf.push(line); if (source[i] === '\n') line++; }
  const lines = new Uint8Array(lineOf.at(-1) + 1);
  // Larger ranges first, so a function's own count overrides its enclosing one.
  const fns = script.functions.map(f => ({ name: f.functionName, ...f.ranges[0] }))
    .sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset));
  for (const f of fns) lines.fill(f.count > 0 ? 1 : 0, lineOf[f.startOffset], lineOf[Math.min(f.endOffset, source.length)] + 1);
  const executed = fns.filter(f => f.count > 0 && f.name);
  if (!executed.length) continue;
  files.push({ file: rel, lines: lines.reduce((a, b) => a + b, 0), total: lines.length,
    functions: executed.map(f => ({ name: f.name, line: lineOf[f.startOffset] + 1, calls: f.count })).sort((a, b) => a.line - b.line) });
}
files.sort((a, b) => b.lines - a.lines);
for (const f of files) process.stdout.write(`${String(f.lines).padStart(6)} / ${String(f.total).padStart(6)}  ${String(f.functions.length).padStart(4)} fn  ${f.file}\n`);
process.stdout.write(`${files.reduce((a, f) => a + f.lines, 0)} executed lines in ${files.length} files, ${frames} frames raced\n`);
fs.writeFileSync(path.join(root, 'kart-core/data/physics-coverage.json'), JSON.stringify(files, null, 1));
