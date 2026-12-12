// Nitro audit: replay a per-frame key file and audit every nitro: how long it ran, how it ended, and the gaps
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/nitro-audit.mjs <abs path to .frames.json> [track]
// split into "a nitro was in the slots but not used" vs "slots empty (gauge-limited)".
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const lab = path.join(root, '../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { VEHICLES, validateConfig } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import(pathToFileURL(path.join(root, '../tools/kart-vehicles.mjs')).href);
const { KeyboardKartEnvironment } = await import(pathToFileURL(path.join(root, '../tools/keyboard-env.mjs')).href);
registerGameVehicles(VEHICLES);
const [file, track = 'desert_R01'] = process.argv.slice(2);
const keys = JSON.parse(fs.readFileSync(file, 'utf8'));
const base = await sim.KartEnvironment.create(validateConfig({ trackId: track, vehicleId: 1587, laps: 2 }));
const env = new KeyboardKartEnvironment(base, 1);
env.reset();
const rows = [];
for (const a of keys) {
  const r = env.step(a);
  const v = base.vehicle, rt = v.runtime;
  rows.push({ s: rt.physicsState, left: rt.stateRemainingMs, slots: v.timeAttackSpeedSlots().filter(x => x >= 0).length,
    nslots: v.timeAttackSpeedSlots().length, g: rt.committedGauge / v.tuning.driftMaxGauge, up: a[1], kmh: Math.hypot(v.body.linearVelocity.x, v.body.linearVelocity.z) * 3.6,
    coll: r.info?.collisions ?? 0 });
  if (r.done) { process.stdout.write(`result ${JSON.stringify({ reason: r.info?.result?.reason ?? base.result?.reason, t: rows.length * 16 })}\n`); break; }
}
const N = s => s === 3 || s === 4 || s === 10;
const runs = []; let start = -1;
for (let i = 0; i < rows.length; i++) {
  if (N(rows[i].s) && start < 0) start = i;
  if (start >= 0 && (!N(rows[i].s) || i === rows.length - 1)) {
    const prev = rows[i - 1], next = rows[i];
    const cause = next.s === 2 ? 'small boost' : prev.left <= 40 ? 'ran out' : next.up === 0 ? 'throttle up' : next.up === 2 ? 're-press' : `other(s=${next.s})`;
    runs.push({ len: (i - start) * 0.016, cause, left: prev.left / 1000, dual: rows.slice(start, i).some(r => r.s === 10) });
    start = -1;
  }
}
const by = {};
for (const r of runs) { by[r.cause] ??= { n: 0, lost: 0 }; by[r.cause].n++; by[r.cause].lost += r.left; }
console.error = console.error;
process.stdout.write(`nitro runs ${runs.length}, mean ${(runs.reduce((a, r) => a + r.len, 0) / runs.length).toFixed(2)} s, total ${runs.reduce((a, r) => a + r.len, 0).toFixed(1)} s\n`);
for (const [k, v] of Object.entries(by)) process.stdout.write(`  ended by ${k}: ${v.n}, time left thrown away ${v.lost.toFixed(1)} s\n`);
let idleWithNitro = 0, idleEmpty = 0, other = 0, fullSlotsFrames = 0;
for (const r of rows) {
  if (r.slots === r.nslots) fullSlotsFrames++;
  if (N(r.s)) continue;
  if (r.s === 2) { other++; continue; }
  if (r.slots > 0) idleWithNitro++; else idleEmpty++;
}
process.stdout.write(`frames ${rows.length} (${(rows.length * 0.016).toFixed(1)} s); slots ${rows[0].nslots}\n`);
process.stdout.write(`no nitro running: holding a nitro ${(idleWithNitro * 0.016).toFixed(1)} s, slots empty ${(idleEmpty * 0.016).toFixed(1)} s, small boost ${(other * 0.016).toFixed(1)} s\n`);
process.stdout.write(`slots full (gauge charge has nowhere to go) ${(fullSlotsFrames * 0.016).toFixed(1)} s\n`);
const lens = runs.map(r => r.len.toFixed(1)).join(' ');
process.stdout.write(`run lengths: ${lens}\n`);
