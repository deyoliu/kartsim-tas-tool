// The vehicle constants the Rust core reads (issue #8): for every kart whose visual settings are extracted
// (tools/kart-visual/<id>.json), KartSim's own tuning record (physics/bundled.ts spec catalog, standard speed 7,
// driving/physics-parameters.ts), the game's collision box (tools/kart-visual.mjs kartCollision) and the transform
// settings. Built with KartSim's code instead of porting its catalog (7 modules, mostly paths no kart here takes).
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/vehicle-table.mjs
// Writes kart-core/data/vehicles.json (gitignored: derived from the game data). app/build-exe.ps1 runs it.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const client = path.join(root, 'external/KartSim/client/src');
const load = file => import(pathToFileURL(path.join(client, file)).href);
const [{ bundledVehicleSpecCatalog }, { vehiclePhysicsParameters }] = await Promise.all([load('physics/bundled.ts'), load('driving/physics-parameters.ts')]);
const { gameVehicles } = await import('../../tools/kart-vehicles.mjs');
const { kartVisual, kartCollision } = await import('../../tools/kart-visual.mjs');
const { json } = await import('./race-state.mjs');

const grades = new Map(gameVehicles().map(v => [v.id, v]));
const ids = fs.readdirSync(path.join(root, 'tools/kart-visual')).filter(f => /^\d+\.json$/.test(f)).map(f => Number(f.slice(0, -5))).sort((a, b) => a - b);
const vehicles = {};
for (const id of ids) {
  const kart = grades.get(id);
  if (!kart) throw new Error(`kart ${id} is not in the game's vehicle directory`);
  const visual = kartVisual(id);
  const spec = bundledVehicleSpecCatalog().lookup(id, 7).spec;
  vehicles[id] = {
    name: kart.name,
    tuning: vehiclePhysicsParameters(spec, visual, kart.grade),
    collisionShape: kartCollision(spec, visual.box),
    visual: { transformTime: visual.transformTime, autoChargeLowSpeed: visual.autoChargeLowSpeed, isTransformAutoCharge: visual.isTransformAutoCharge, clipMs: visual.clipMs },
  };
}
const out = path.join(root, 'kart-core/data/vehicles.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, json({ vehicles }) + '\n');
process.stdout.write(`${ids.length} karts (${ids.join(', ')}) -> ${out}\n`);
