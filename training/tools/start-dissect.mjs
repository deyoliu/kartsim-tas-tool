// The start of a race, frame by frame from GO until the first nitro has ended (owner 2026-12-07: the ACRL village record starts with two
// swings that fill one gauge, then fires the nitro through the first corner). Replays a key file in the TAS physics (TasSession) and prints
//   - the keys as runs of identical frames (steer, up, drift, nitro, charger) with the state at the end of each run: km/h, the largest
//     slip angle in the run, gauge, slots, physics state, route section;
//   - the drifts (frames the kart is in an active drift) with their steer side, length, peak slip and the gauge they committed;
//   - when each slot fills, when the first nitro fires and ends, and checkpoint gates 1-3 (time, km/h).
// Row f + 1 of the telemetry is the state after the keys of frame f (frame 0 = GO); the tables print the keys of a frame and the state after it.
//   cd <TAS repo>/external/KartSim/kart-ai-lab && ../../../bin/node.exe --import ./src/bootstrap.mjs ../../../training/tools/start-dissect.mjs <frames.json>
//       [--track village_R01] [--tas <TAS repo>] [--after 0.5] [--frames <out.tsv>: every frame as a table]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`);
const { values: a, positionals: files } = parseArgs({ allowPositionals: true, options: {
  tas: { type: 'string', default: process.env.TAS_REPO ?? 'D:/side-project/kartrider-tas-tool' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  after: { type: 'string', default: '0.5' }, frames: { type: 'string' },
} });
if (files.length !== 1) { process.stderr.write('usage: start-dissect.mjs <frames.json> [--track t] [--after s] [--frames out.tsv]\n'); process.exit(2); }
const load = name => import(pathToFileURL(path.join(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');

const raw = JSON.parse(fs.readFileSync(files[0], 'utf8'));
const inputs = validateInputs(Array.isArray(raw) ? raw : raw.frames ?? raw.inputs);
const s = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs });
const c = s.cols, t = f => (f * FRAME_S).toFixed(3);
const nitro = st => st === 3 || st === 4 || st === 10;
let fire = 1; while (fire <= s.simulated && !nitro(c.state[fire])) fire++;
let end = fire; while (end <= s.simulated && nitro(c.state[end])) end++;
const last = Math.min(s.simulated - 1, end + Math.round(Number(a.after) / FRAME_S)); // keys of frames 0..last, states 1..last + 1
const cuts = checkpointCuts({ cols: c, next: routeNext(s.race.world), finishFrame: s.finishFrame, simulated: s.simulated }, trackMap(s.race.world).checkpoints.gates).slice(0, 3);
const STEER = ['-', 'L', 'R', 'LR'], key = f => `${STEER[inputs[f][0]]} up${inputs[f][1]} dr${inputs[f][2]} n${inputs[f][3]} ch${inputs[f][4]}`;

out(`${path.basename(files[0])} on ${a.track}: finish ${s.finishFrame === null ? 'n/a' : t(s.finishFrame)} s, collisions ${c.collisions[s.simulated]}`);
out(`keys as runs of identical frames (frame range, seconds), then the state after the run's last frame (slip: largest in the run)`);
out(`  frames        t        keys                    km/h  slip  gauge slots state section`);
for (let f = 0; f <= last;) {
  let g = f; while (g + 1 <= last && key(g + 1) === key(f)) g++;
  let slip = 0; for (let r = f + 1; r <= g + 1; r++) slip = Math.max(slip, c.slip[r]);
  out(`  ${`${f}-${g}`.padEnd(11)} ${t(f).padStart(6)} ${key(f).padEnd(24)} ${c.kmh[g + 1].toFixed(0).padStart(5)} ${slip.toFixed(0).padStart(5)} ${c.gauge[g + 1].toFixed(2).padStart(6)} ${String(c.slots[g + 1]).padStart(5)} ${String(c.state[g + 1]).padStart(5)} ${String(c.section[g + 1]).padStart(7)}`);
  f = g + 1;
}
out(`drifts (state rows in an active drift or drag-slide; side = the steer held most in it)`);
for (let f = 1; f <= last + 1;) {
  if (!c.slide[f]) { f++; continue; }
  let g = f; while (g + 1 <= last + 1 && c.slide[g + 1]) g++;
  const side = [0, 0, 0, 0]; let slip = 0;
  for (let r = f; r <= g; r++) { side[inputs[r - 1][0]]++; slip = Math.max(slip, c.slip[r]); }
  const most = side.indexOf(Math.max(...side));
  out(`  ${t(f - 1)}-${t(g)} s (${g - f + 1} frames): side ${STEER[most]} (L ${side[1]}, R ${side[2]}, LR ${side[3]}), peak slip ${slip.toFixed(0)} deg, gauge ${c.gauge[f - 1].toFixed(2)} -> ${c.gauge[Math.min(g + 1, s.simulated)].toFixed(2)}, ${c.kmh[f].toFixed(0)} -> ${c.kmh[g].toFixed(0)} km/h`);
  f = g + 1;
}
const slotAt = []; for (let f = 1; f <= last + 1; f++) while (slotAt.length < c.slots[f]) slotAt.push(f);
let low = fire; for (let f = fire; f < Math.min(end + 60, s.simulated); f++) if (c.kmh[f] < c.kmh[low]) low = f;
out(`slots filled at ${slotAt.map((f, i) => `#${i + 1} ${t(f)} s`).join(', ') || 'none'}; first nitro ${fire > s.simulated ? 'none' : `${t(fire)}-${t(end)} s (${c.kmh[fire].toFixed(0)} -> ${c.kmh[end].toFixed(0)} km/h, sections ${c.section[fire]}-${c.section[end]})`}; slowest from the nitro to 1 s after it ${c.kmh[low].toFixed(0)} km/h at ${t(low)} s (section ${c.section[low]})`);
out(`checkpoint gates: ${cuts.map((x, i) => `#${i + 1} ${t(x.frame)} s ${c.kmh[x.frame].toFixed(0)} km/h`).join(', ')}`);
if (a.frames) {
  const rows = ['frame\tt\tsteer\tup\tdrift\tnitro\tcharger\tkmh\tslip\tgauge\tslots\tstate\tslide\texitWin\tsection'];
  for (let f = 0; f <= last; f++) rows.push([f, t(f), ...inputs[f].slice(0, 5), c.kmh[f + 1].toFixed(1), c.slip[f + 1].toFixed(1), c.gauge[f + 1].toFixed(3), c.slots[f + 1], c.state[f + 1], c.slide[f + 1], c.exitWin[f + 1], c.section[f + 1]].join('\t'));
  fs.writeFileSync(a.frames, `${rows.join('\n')}\n`);
}
