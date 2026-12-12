// Robustness: replay a per-frame key file from starts nudged by a few 1e-4 m, the size of the gap between
// Node's GO state and the real game's (its countdown steps physics and settles the kart ~1e-4 m).
// A race that only finishes from the exact start will not replay in the game.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/tas-robustness.mjs <abs .frames.json> [track] [trials]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lab = path.join(root, 'external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import(pathToFileURL(path.join(root, 'tools/kart-vehicles.mjs')).href);
const { KeyboardKartEnvironment } = await import(pathToFileURL(path.join(root, 'tools/keyboard-env.mjs')).href);
registerGameVehicles(VEHICLES);
const [file, track = 'desert_R01', trials = '8'] = process.argv.slice(2);
const keys = JSON.parse(fs.readFileSync(file, 'utf8'));
const base = await sim.KartEnvironment.create(validateConfig({ trackId: track, vehicleId: 1587, laps: 2 }));
const env = new KeyboardKartEnvironment(base, 1);
function race(dx, dz) {
  env.reset();
  const p = base.vehicle.body.position; p.x += dx; p.z += dz;
  let r;
  for (const a of keys) { r = env.step(a); if (r.done) break; }
  const res = r.result ?? {};
  return { ok: res.reason === 'finished' || res.completed, t: (res.timeMs ?? NaN) / 1000, reason: res.reason, coll: res.collisions };
}
const out = [['exact', race(0, 0)]];
for (let i = 0; i < Number(trials); i++) {
  const ang = 2 * Math.PI * i / Number(trials), eps = 1e-4;
  out.push([`${eps} m @ ${Math.round(ang * 180 / Math.PI)} deg`, race(eps * Math.cos(ang), eps * Math.sin(ang))]);
}
for (const [name, r] of out) process.stdout.write(`${name.padEnd(18)} ${r.reason} ${r.t.toFixed(3)} s, collisions ${r.coll}\n`);
