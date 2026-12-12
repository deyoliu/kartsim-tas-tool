// Frames per second of KartSim on the TAS path (race-core step: pressKeys + frame, no observation), the JS side of
// kart-core's race-bench (issue #8 P2c). Uses the keys of a race-dump.mjs file.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/race-bench.mjs <race dump.jsonl> [reps]
import fs from 'node:fs';
import path from 'node:path';

const [file, reps = '5'] = process.argv.slice(2);
const track = path.basename(file).split('-')[0];
const keys = fs.readFileSync(file, 'utf8').trim().split('\n').slice(1).map(l => JSON.parse(l)).filter(r => r.keys).map(r => r.keys);
const { openRace } = await import('../../tools/race-core.mjs');
const out = s => process.stdout.write(s + '\n');
const t0 = performance.now();
const race = await openRace({ track, vehicle: 1587, laps: 2 });
out(`load ${Math.round(performance.now() - t0)} ms, rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
for (let rep = 0; rep < Number(reps); rep++) {
  race.env.reset(0);
  const t = performance.now();
  let frames = 0;
  for (const k of keys) { if (race.base.done) break; race.step(k); frames++; }
  const s = (performance.now() - t) / 1000;
  out(`rep ${rep}: ${frames} frames (done ${race.base.done}), ${s.toFixed(3)} s, ${Math.round(frames / s)} frames/s, rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
}
