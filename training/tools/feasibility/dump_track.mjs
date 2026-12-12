// Dump village_R01 geometry: centre line, gates, start, and per-point corridor widths
// measured with the sim's own rayQuery (walls + ground extent).
// cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs <this> > track.json
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const lab = path.join(ROOT, '../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import(pathToFileURL(path.join(ROOT, '../tools/kart-vehicles.mjs')).href);
registerGameVehicles(VEHICLES);

const env = await sim.KartEnvironment.create(validateConfig({ trackId: 'village_R01', vehicleId: 1587, laps: 2 }));
const w = env.world, t = env.track, d = t.data;
const out = { length: t.length, totalGap: t.totalGap, gaps: t.gaps, firstSection: d.firstSection, lastSection: d.lastSection,
  start: d.start, sections: [], samples: [] };
// Ordered section loop
const order = []; let c = d.firstSection;
do { order.push(c); c = d.sections[c].outgoing[0].section; } while (c !== d.firstSection);
for (const i of order) {
  const s = d.sections[i];
  out.sections.push({ index: i, length: s.length, surface: s.surface, nframes: s.frames.length,
    first: s.frames[0].position, last: s.frames.at(-1).position,
    gate: { tri: s.outgoing[0].gate.triangles, normal: s.outgoing[0].gate.normal, final: s.outgoing[0].gate.final, name: s.outgoing[0].gate.name } });
}
// Dense polyline incl. gap corridors (section tail -> next section head)
const pts = [];
for (const i of order) {
  const s = d.sections[i];
  for (const f of s.frames) pts.push({ ...f.position, sec: i });
}
// resample every 2 m along xz+y
const dense = [];
for (let k = 0; k < pts.length; k++) {
  const a = pts[k], b = pts[(k + 1) % pts.length];
  const L = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z), n = Math.max(1, Math.ceil(L / 2));
  for (let j = 0; j < n; j++) { const f = j / n; dense.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f, sec: a.sec }); }
}
const MAXW = 60;
let hitKeys = null;
for (let k = 0; k < dense.length; k++) {
  const p = dense[k], q = dense[(k + 1) % dense.length], r = dense[(k + dense.length - 1) % dense.length];
  let fx = q.x - r.x, fz = q.z - r.z; const fl = Math.hypot(fx, fz) || 1; fx /= fl; fz /= fl;
  const lx = -fz, lz = fx; // lateral (sign: +lateral side "L")
  const res = { x: p.x, y: p.y, z: p.z, sec: p.sec, nx: lx, nz: lz };
  // ground height at centre
  const g0 = w.rayQuery({ x: p.x, y: p.y + 5, z: p.z }, { x: 0, y: -15, z: 0 }, false);
  if (g0 && !hitKeys) hitKeys = Object.keys(g0);
  res.ground = g0 ? g0.point.y : null;
  const gy = g0 ? g0.point.y : p.y;
  for (const [side, sg] of [['wl', 1], ['wr', -1]]) {
    let best = MAXW;
    for (const h of [0.3, 0.6, 1.0]) {
      const hit = w.rayQuery({ x: p.x, y: gy + h, z: p.z }, { x: lx * sg * MAXW, y: 0, z: lz * sg * MAXW }, true);
      if (hit) best = Math.min(best, Math.hypot(hit.point.x - p.x, hit.point.z - p.z));
    }
    res[side] = best;
    // ground extent: step 0.5 m until no ground within +-4 m of centre height
    let ext = 0;
    for (let s = 0.5; s <= MAXW; s += 0.5) {
      const g = w.rayQuery({ x: p.x + lx * sg * s, y: gy + 4, z: p.z + lz * sg * s }, { x: 0, y: -8, z: 0 }, false);
      if (!g) break; ext = s;
    }
    res[side === 'wl' ? 'gl' : 'gr'] = ext;
  }
  out.samples.push(res);
}
out.hitKeys = hitKeys;
process.stdout.write(JSON.stringify(out));
