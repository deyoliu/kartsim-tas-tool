// Check a computed line against the sim's own collision: wall rays along the line (centre
// and +-0.9 m car half width) and ground under every metre. Also print the start/finish gate.
// node --import ./src/bootstrap.mjs <this> lines_m1.5.json
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCR = path.dirname(new URL(import.meta.url).pathname).replace(/^\//, '');
const lab = path.join(ROOT, '../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import(pathToFileURL(path.join(ROOT, '../tools/kart-vehicles.mjs')).href);
registerGameVehicles(VEHICLES);
const env = await sim.KartEnvironment.create(validateConfig({ trackId: 'village_R01', vehicleId: 1587, laps: 2 }));
const w = env.world, d = env.track.data;
const gate = d.sections[d.lastSection].outgoing[0].gate;
const gp = gate.triangles.flat();
const gx = gp.map(p => p.x), gz = gp.map(p => p.z);
console.error('finish gate xz span', Math.min(...gx).toFixed(1), Math.max(...gx).toFixed(1), Math.min(...gz).toFixed(1), Math.max(...gz).toFixed(1),
  'start', d.start.position.x.toFixed(1), d.start.position.z.toFixed(1));
const line = JSON.parse(readFileSync(path.join(SCR, process.argv[2]), 'utf8')).race;
let checked = 0, wallHits = 0, noGround = 0; const bad = [];
const ground = (x, z, yHint) => w.rayQuery({ x, y: yHint + 6, z }, { x: 0, y: -14, z: 0 }, false);
let yPrev = d.start.position.y;
for (let k = 0; k + 1 < line.length; k++) {
  const [ax, az] = line[k], [bx, bz] = line[k + 1];
  const L = Math.hypot(bx - ax, bz - az), n = Math.max(1, Math.ceil(L));
  const ux = (bx - ax) / L, uz = (bz - az) / L, px = -uz, pz = ux;
  for (let j = 0; j < n; j++) {
    const x = ax + (bx - ax) * j / n, z = az + (bz - az) * j / n;
    const g = ground(x, z, yPrev);
    checked++;
    if (!g) { noGround++; bad.push(['noground', x.toFixed(1), z.toFixed(1)]); continue; }
    yPrev = g.point.y;
    for (const off of [-0.9, 0, 0.9]) for (const h of [0.3, 0.8]) {
      const o = { x: x + px * off, y: g.point.y + h, z: z + pz * off };
      const hit = w.rayQuery(o, { x: ux * (L / n), y: 0, z: uz * (L / n) }, true);
      if (hit) { wallHits++; bad.push(['wall', x.toFixed(1), z.toFixed(1), off, h]); break; }
    }
  }
}
console.error(JSON.stringify({ checked, wallHits, noGround, firstBad: bad.slice(0, 15) }));
