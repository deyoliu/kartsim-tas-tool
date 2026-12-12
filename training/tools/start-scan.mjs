// The start of a race (GO to the first corners): when the first nitro slot is filled and fired, and when the first checkpoint gates are crossed.
// Replays key files in the TAS physics (the TAS repo's TasSession, like wall-scan.mjs) and prints, per file: a table every --step seconds
// (speed, physics state, nitro slots, drift gauge, route section, keys), the frame each nitro slot count was first reached, the first nitro
// (physics state 3, 4, 10), and the crossing time of the first --gates checkpoint gates. Several files side by side show what a start change buys.
//   cd <TAS repo>/external/KartSim/kart-ai-lab && ../../../bin/node.exe --import ./src/bootstrap.mjs ../../../training/tools/start-scan.mjs <a.frames.json> [b.frames.json ...]
//       [--tas <TAS repo>] [--until 14] [--step 0.5] [--gates 4] [--table]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`);
const { values: a, positionals: files } = parseArgs({ allowPositionals: true, options: {
  tas: { type: 'string', default: process.env.TAS_REPO ?? 'D:/side-project/kartrider-tas-tool' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  until: { type: 'string', default: '14' }, step: { type: 'string', default: '0.5' }, gates: { type: 'string', default: '4' }, table: { type: 'boolean', default: false },
} });
if (!files.length) { process.stderr.write('usage: start-scan.mjs <frames.json> [more] [--tas <TAS repo>] [--until s] [--step s] [--gates n] [--table]\n'); process.exit(2); }
const load = name => import(pathToFileURL(path.join(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');

const rows = [];
for (const file of files) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const inputs = validateInputs(Array.isArray(raw) ? raw : raw.frames ?? raw.inputs ?? raw.results?.[0]?.inputs); // a keys file, or a pass result (tas-segment-pass --out)
  const session = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs });
  const { kmh, state, slots, gauge, section } = session.cols;
  const an = { cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated };
  const cuts = checkpointCuts(an, trackMap(session.race.world).checkpoints.gates).slice(0, Number(a.gates));
  const until = Math.round(Number(a.until) / FRAME_S), nitro = s => s === 3 || s === 4 || s === 10;
  let firstNitro = -1; for (let f = 0; f < until && firstNitro < 0; f++) if (nitro(state[f])) firstNitro = f;
  const slotAt = []; for (let f = 0; f < until; f++) while (slotAt.length < slots[f]) slotAt.push(f);
  let swingFrames = 0; for (let f = 0; f < until; f++) if (inputs[f][0] === 1 || inputs[f][0] === 2) swingFrames++;
  out(`\n${path.basename(file)}: finish ${session.finishFrame === null ? 'n/a' : (session.finishFrame * FRAME_S).toFixed(3)} s`);
  out(`  first nitro (state 3/4/10) at ${firstNitro < 0 ? 'none' : `${(firstNitro * FRAME_S).toFixed(3)} s, ${kmh[firstNitro].toFixed(0)} km/h`}; slot counts first reached: ${slotAt.map((f, i) => `${i + 1} at ${(f * FRAME_S).toFixed(2)} s`).join(', ') || 'never'}`);
  out(`  checkpoint gates crossed at ${cuts.map((c, i) => `#${i + 1} ${(c.frame * FRAME_S).toFixed(3)} s (${kmh[c.frame].toFixed(0)} km/h, ${slots[c.frame]} slots, gauge ${gauge[c.frame].toFixed(2)})`).join('; ')}`);
  out(`  steered frames in the first ${a.until} s: ${swingFrames}`);
  if (a.table) {
    out('  time   km/h  state slots gauge section keys(steer up shift ctrl chg down)');
    for (let t = 0; t <= Number(a.until); t += Number(a.step)) { const f = Math.round(t / FRAME_S); out(`  ${t.toFixed(2).padStart(5)} ${kmh[f].toFixed(0).padStart(5)} ${String(state[f]).padStart(5)} ${String(slots[f]).padStart(5)} ${gauge[f].toFixed(2).padStart(5)} ${String(section[f]).padStart(7)} ${inputs[f].join('')}`); }
  }
  rows.push({ file, firstNitro: firstNitro < 0 ? null : firstNitro * FRAME_S, slotAt: slotAt.map(f => f * FRAME_S), gates: cuts.map(c => ({ gate: c.gate, t: c.frame * FRAME_S, kmh: kmh[c.frame], slots: slots[c.frame], gauge: gauge[c.frame] })), finish: session.finishFrame === null ? null : session.finishFrame * FRAME_S });
}
if (rows.length > 1) {
  out('\nagainst the first file:');
  for (const r of rows.slice(1)) out(`  ${path.basename(r.file)}: first nitro ${r.firstNitro === null || rows[0].firstNitro === null ? 'n/a' : `${(r.firstNitro - rows[0].firstNitro).toFixed(3)} s`}; gates ${r.gates.map((g, i) => `#${i + 1} ${(g.t - rows[0].gates[i].t).toFixed(3)} s`).join(', ')}; finish ${r.finish === null || rows[0].finish === null ? 'n/a' : `${(r.finish - rows[0].finish).toFixed(3)} s`}`);
}
