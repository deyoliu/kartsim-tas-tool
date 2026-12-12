// How fast is one Node process at pure KartSim physics, and where does the time and memory go?
// Replays a frames.json race (env.step per frame, no IPC, no Python) several times.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/bench-physics.mjs <frames.json> [track] [reps] [fast|orig]
// fast (default) uses tools/fast-track-query.mjs; orig puts KartSim's own queryBest back for comparison.
// Add --cpu-prof --cpu-prof-dir=<dir> before --import for a V8 profile (summarise with tools/cpuprofile-top.mjs).
import fs from 'node:fs';
import { openRace } from './race-core.mjs';
import { setFastQuery } from './fast-track-query.mjs';

const [file, track = 'desert_R01', reps = '5', query = 'fast'] = process.argv.slice(2);
setFastQuery(query !== 'orig');
const seq = JSON.parse(fs.readFileSync(file, 'utf8'));
const mb = () => Math.round(process.memoryUsage().rss / 1e6);
const heap = () => Math.round(process.memoryUsage().heapUsed / 1e6);
const out = (...a) => process.stdout.write(a.join(' ') + '\n');

const rss0 = mb();
const t0 = performance.now();
const race = await openRace({ track, vehicle: 1587, laps: 2 });
out(`load ${((performance.now() - t0) / 1000).toFixed(1)} s, rss ${rss0} -> ${mb()} MB, heap ${heap()} MB`);
global.gc?.();
out(`after gc: rss ${mb()} MB, heap ${heap()} MB`);

for (let i = 0; i < Number(reps); i++) {
  const t = performance.now();
  const r = race.raceStep(seq);
  const s = (performance.now() - t) / 1000;
  out(`rep ${i}: ${r.frames} frames ${r.reason}, ${s.toFixed(2)} s, ${Math.round(r.frames / s)} frames/s, rss ${mb()} MB`);
}
