// Golden data for the Rust map (issue #8 P3a): tools/tas-session.mjs trackMap (GET /api/map) for each track, as JSON.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/map-dump.mjs village_R01 desert_R01 ice_R01 forest_R02
// Writes kart-core/data/map/<track>.json (gitignored); kart-core's map-check compares its own with them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const { openRace } = await import('../../tools/race-core.mjs');
const { trackMap } = await import('../../tools/tas-session.mjs');
fs.mkdirSync(path.join(root, 'kart-core/data/map'), { recursive: true });
for (const track of process.argv.slice(2)) {
  const race = await openRace({ track, vehicle: 1587, laps: 2 });
  const t0 = performance.now();
  const map = trackMap(race.world);
  const ms = performance.now() - t0;
  fs.writeFileSync(path.join(root, 'kart-core/data/map', `${track}.json`), JSON.stringify(map));
  process.stdout.write(`${track}: ${map.checkpoints.count} checkpoints, ${Math.round(ms)} ms in JS\n`);
}
