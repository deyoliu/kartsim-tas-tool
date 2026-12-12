// How races take one corner: for every key file, each visit of the route sections lo..hi (frames, seconds in it, km/h in / lowest / out,
// wall hits), and with --trace a per-frame list of the first file around its wall hits (keys, speed, slide, boost state, nitro).
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/corner-trace.mjs
//       --sections 118-126 [--trace 2600-2800] [--every 4] <keys.frames.json> [more files]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
const { values: a, positionals: files } = parseArgs({ allowPositionals: true, options: {
  sections: { type: 'string', default: '118-126' }, trace: { type: 'string' }, every: { type: 'string', default: '4' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' },
} });
const { TasSession } = await import(pathToFileURL(path.resolve('tools/tas-session.mjs')).href);
const out = line => process.stdout.write(`${line}\n`);
const [lo, hi] = a.sections.split('-').map(Number);
for (const [n, file] of files.entries()) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8')), inputs = Array.isArray(data) ? data : data.keys;  // a key file, or a wall-fix search result
  const s = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: 2, inputs, snapEvery: 600 });
  const c = s.cols, last = s.finishFrame ?? s.simulated;
  out(`${path.basename(file)}: ${s.finishFrame === null ? 'does not finish' : `${(last * 0.016).toFixed(3)} s`}, ${c.collisions[last]} wall hits${s.firstIllegal ? `, illegal at ${s.firstIllegal.frame}` : ''}`);
  let b = -1;
  for (let f = 0; f <= last + 1; f++) {
    const inside = f <= last && c.section[f] >= lo && c.section[f] <= hi;
    if (inside && b < 0) b = f;
    if (!inside && b >= 0) {
      let low = Infinity; const hits = [];
      for (let k = b; k < f; k++) { low = Math.min(low, c.kmh[k]); if (k > 0 && c.collisions[k] > c.collisions[k - 1]) hits.push(`${k} (section ${c.section[k]}, ${Math.round(c.kmh[k - 1])}->${Math.round(c.kmh[k])} km/h)`); }
      out(`  sections ${lo}-${hi}: frames ${b}-${f - 1} (${((f - b) * 0.016).toFixed(3)} s), km/h in ${Math.round(c.kmh[b])} low ${Math.round(low)} out ${Math.round(c.kmh[f - 1])}, nitro in ${(c.slots[b] + c.gauge[b]).toFixed(2)} out ${(c.slots[f - 1] + c.gauge[f - 1]).toFixed(2)}, wall hits: ${hits.join(', ') || 'none'}`);
      b = -1;
    }
  }
  if (n === 0 && a.trace) {
    const [t0, t1] = a.trace.split('-').map(Number);
    out('  frame section km/h slip slide state slots gauge hits | steer up drift nitro');
    for (let f = t0; f <= Math.min(t1, last); f += Number(a.every)) {
      const k = inputs[f] ?? [];
      out(`  ${f} ${c.section[f]} ${Math.round(c.kmh[f])} ${c.slip?.[f]?.toFixed?.(0) ?? '-'} ${c.slide[f]} ${c.state[f]} ${c.slots[f]} ${c.gauge[f].toFixed(2)} ${c.collisions[f]} | ${'-LRB'[k[0]]} ${k[1]} ${k[2]} ${k[3]}`);
    }
  }
}
process.exit(0);
