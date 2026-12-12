// Benchmark KartSim's headless physics: load every allowed track, drive one
// episode with the built-in route-following guide, report sim speed and result.
// Run from kart-ai-lab so its bootstrap (tsx + raw loader) applies:
//   node --import ./src/bootstrap.mjs ../../../training/tools/bench-kartsim.mjs [laps]
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const lab = process.cwd();
const sim = await import(pathToFileURL(path.join(lab, 'src/simulator.mjs')).href);
const { TRACK_IDS, DEFAULT_CONFIG } = await import(pathToFileURL(path.join(lab, 'src/config.mjs')).href);
const laps = Number(process.argv[2] || 1);

const t0 = performance.now();
const cat = await sim.catalog();
console.log(`catalog ${(performance.now() - t0).toFixed(0)} ms, vehicles: ${cat.vehicles.map(v => v.id).join(',')}`);

const rows = [];
for (const id of TRACK_IDS) {
  const info = cat.tracks.find(t => t.id === id);
  if (!info.available) { rows.push({ track: id, status: 'unavailable', note: info.reason }); continue; }
  const env = await sim.KartEnvironment.create({ ...DEFAULT_CONFIG, trackId: id, laps, maxEpisodeSeconds: 300 });
  let obs = env.reset(0), out, steps = 0;
  const start = performance.now();
  do { out = env.step(sim.guideAction(obs)); obs = out.observation; steps++; } while (!out.done);
  const wall = (performance.now() - start) / 1000;
  const r = out.result;
  rows.push({ track: id, name: info.name, lengthM: Math.round(info.length), reason: r.reason,
    simTimeS: (r.timeMs / 1000).toFixed(1), progress: (r.progress * 100).toFixed(0) + '%',
    crashes: r.collisions, steps, stepsPerSec: Math.round(steps / wall),
    realtimeX: Math.round(r.timeMs / 1000 / wall) });
}
console.table(rows);
