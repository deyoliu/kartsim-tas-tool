// Rank karts by driving them in the real KartSim physics with one fixed driver
// (kart-ai-lab's route-following guideAction, no drifting), one lap per track.
// Run from external/KartSim/kart-ai-lab:
//   node --import ./src/bootstrap.mjs ../../../training/tools/rank-karts.mjs [grade=9] [category=speed]
// Writes docs/kart-ranking-grade<g>.csv and prints the table sorted by total time.
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { gameVehicles, registerGameVehicles } from '../../tools/kart-vehicles.mjs';

const lab = path.join(process.cwd(), 'src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { DEFAULT_CONFIG, VEHICLES } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
registerGameVehicles(VEHICLES);

const grade = Number(process.argv[2] ?? 9), category = process.argv[3] ?? 'speed';
const TRACKS = ['village_R01', 'forest_R02'];
const karts = gameVehicles().filter(v => v.grade === grade && v.category === category);

function lap(env) {
  let obs = env.reset(0), out;
  do { out = env.step(sim.guideAction(obs)); obs = out.observation; } while (!out.done);
  return out.result;
}

const rows = [];
for (const kart of karts) {
  const row = { id: kart.id, name: kart.name };
  try {
    for (const track of TRACKS) {
      const env = await sim.KartEnvironment.create({ ...DEFAULT_CONFIG, trackId: track, vehicleId: kart.id, laps: 1, maxEpisodeSeconds: 200 });
      const r = lap(env);
      row[track] = r.completed ? r.timeMs / 1000 : null;
      row[`${track}_crash`] = r.collisions;
    }
  } catch (e) { row.error = e.message.slice(0, 80); }
  row.total = TRACKS.every(t => row[t]) ? +TRACKS.reduce((s, t) => s + row[t], 0).toFixed(3) : null;
  rows.push(row);
  process.stderr.write(`${rows.length}/${karts.length} ${kart.id} ${row.total ?? row.error ?? 'DNF'}\n`);
}
rows.sort((a, b) => (a.total ?? Infinity) - (b.total ?? Infinity));
const cols = ['id', 'name', ...TRACKS.flatMap(t => [t, `${t}_crash`]), 'total', 'error'];
const out = path.resolve(fileURLToPath(import.meta.url), `../../docs/kart-ranking-grade${grade}-${category}.csv`);
writeFileSync(out, '﻿' + [cols.join(','), ...rows.map(r => cols.map(c => r[c] ?? '').join(','))].join('\n') + '\n');
console.table(rows.slice(0, 15));
console.log(`${rows.filter(r => r.total).length}/${rows.length} karts finished both tracks; full table: ${out}`);
