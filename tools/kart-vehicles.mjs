// kart-ai-lab only allows four hard-coded vehicles (config.mjs VEHICLES, which also
// supplies each vehicle's engine grade). Register every kart from the game's own
// vehicle directory instead, with its native engine grade (9 = 迅 engine).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const KARTSIM = path.resolve(fileURLToPath(import.meta.url), '../../external/KartSim');
const DIRECTORY = path.join(KARTSIM, 'server-go/internal/data/economy/vehicle-directory.json');

/** All karts in the game: [{ id, name, grade, category }] (category: speed | item). */
export function gameVehicles() {
  const { vehicles } = JSON.parse(readFileSync(DIRECTORY, 'utf8'));
  return vehicles.filter(v => /^catalog:3:\d+$/.test(v.id))
    .map(v => ({ id: v.itemId, name: v.title, grade: v.engineGrade, category: v.category }));
}

/** Make kart-ai-lab's validateConfig / KartEnvironment accept every game kart. */
export function registerGameVehicles(VEHICLES) {
  const known = new Set(VEHICLES.map(v => v.id));
  for (const v of gameVehicles()) if (!known.has(v.id)) VEHICLES.push({ id: v.id, name: v.name, grade: v.grade });
}
