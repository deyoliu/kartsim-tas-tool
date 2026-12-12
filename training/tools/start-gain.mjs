// What would the owner's start swing (drift left, drift right right after GO, to fill the gauge before the first corner) buy on desert?
// Takes the start of a key file (116.480), lists swing templates like the TAS repo's tas-swing-probe.mjs (start frame, first side, both
// durations; throttle and drift held through both; the old keys after), scores each at the first checkpoint gate, and replays the best few and
// the plain start with the nitro key held (ctrl = 1 from the template on, so the nitro fires as soon as a slot is ready) to see
//   - when each nitro slot is ready and when the first nitro starts,
//   - when gates #1..#4 are crossed, and the lead against the plain start (the old keys after the swing are NOT re-tuned: a lower bound),
//   - with --polish N: the same after the TAS brute force polished the first segment for N seconds, scoring at gate #2 by time alone.
//   cd <TAS repo>/external/KartSim/kart-ai-lab && ../../../bin/node.exe --import ./src/bootstrap.mjs ../../../training/tools/start-gain.mjs <frames.json>
//       [--tas <TAS repo>] [--top 4] [--polish 0] [--until 16]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`);
const { values: a, positionals: files } = parseArgs({ allowPositionals: true, options: {
  tas: { type: 'string', default: process.env.TAS_REPO ?? 'D:/side-project/kartrider-tas-tool' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  top: { type: 'string', default: '4' }, polish: { type: 'string', default: '0' }, until: { type: 'string', default: '16' }, nitro: { type: 'string', default: '0.7' }, gate: { type: 'string', default: '2' }, swingUntil: { type: 'string', default: '6' }, startStep: { type: 'string', default: '12' },
} });
if (!files.length) { process.stderr.write('usage: start-gain.mjs <frames.json> [--tas dir] [--top n] [--polish seconds] [--until s]\n'); process.exit(2); }
const load = name => import(pathToFileURL(path.join(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { Bruteforce } = await load('tas-bruteforce.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');
const { routeNext } = await load('tas-gates.mjs');

const raw = JSON.parse(fs.readFileSync(files[0], 'utf8'));
const keys = validateInputs(Array.isArray(raw) ? raw : raw.frames ?? raw.inputs).map(f => [...f, 0, 0, 0, 0, 0, 0].slice(0, 6));
const session = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs: keys, snapEvery: 16 });
const gatesOf = () => checkpointCuts({ cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated }, trackMap(session.race.world).checkpoints.gates);
const cuts0 = gatesOf();
out(`gates of ${path.basename(files[0])}: ${cuts0.slice(0, 4).map((c, i) => `#${i + 1} gate ${c.gate} at ${(c.frame * FRAME_S).toFixed(3)} s`).join(', ')}`);
const first = cuts0[Number(a.gate) - 1], until = Math.round(Number(a.until) / FRAME_S), nitroOn = s => s === 3 || s === 4 || s === 10;

function swing(start, side, d1, d2) {
  const k = keys.map(f => f.slice());
  for (let f = start; f < start + d1 + d2 && f < k.length; f++) { k[f][0] = f < start + d1 ? side : 3 - side; k[f][1] = 1; k[f][2] = 1; }
  return k;
}
/** ctrl (the nitro key) held from `from` through frame `to`: a slot that is ready fires at once. */
function holdNitro(k) { return k.map(f => f.slice()); }  // the file's own keys after the template: only the swing changes

function describe(label, inputs, base) {
  session.setInputs(inputs);
  const { state, slots, kmh, collisions } = session.cols, cuts = gatesOf().slice(0, 4);
  let fn = -1; for (let f = 0; f < until && fn < 0; f++) if (nitroOn(state[f])) fn = f;
  const slotAt = []; for (let f = 0; f < until; f++) while (slotAt.length < slots[f]) slotAt.push(f);
  const r = { label, firstNitro: fn < 0 ? null : fn * FRAME_S, slotAt: slotAt.map(f => f * FRAME_S), gates: cuts.map(c => c.frame * FRAME_S), walls: collisions[until], finish: session.finishFrame === null ? null : session.finishFrame * FRAME_S };
  const d = (x, y) => (x === null || y === null || x === undefined || y === undefined ? 'n/a' : (x - y >= 0 ? '+' : '') + (x - y).toFixed(3));
  out(`${label.padEnd(34)} slot1 ${r.slotAt[0]?.toFixed(2) ?? 'never'} s, first nitro ${r.firstNitro?.toFixed(2) ?? 'never'} s${base ? ` (${d(r.firstNitro, base.firstNitro)})` : ''}; gates ${r.gates.map((g, i) => `${g.toFixed(3)}${base ? ` (${d(g, base.gates[i])})` : ''}`).join(' | ')}; walls in ${a.until} s ${r.walls}`);
  return r;
}

// templates scored at gate #1 (crossing time minus nitroValue x (slots + gauge), the overnight optimizer's score)
session.setInputs(keys);
const bf = new Bruteforce(session, { params: { from: 0, to: first.frame, score: { at: 'gate', gate: first.gate }, nitroValue: Number(a.nitro), tailVeto: false } });
const straight = bf.start;
const templates = [];
for (let start = 0; start <= Number(a.swingUntil) / FRAME_S - 40; start += Number(a.startStep)) for (const side of [1, 2]) for (let d1 = 12; d1 <= 36; d1 += 12) for (let d2 = 12; d2 <= 36; d2 += 12)
  if (start + d1 + d2 < Number(a.swingUntil) / FRAME_S) templates.push({ start, side, d1, d2 });
const scored = [];
for (const t of templates) { const r = bf.evaluate(swing(t.start, t.side, t.d1, t.d2), 0, null); if (!r.reject && r.collisions === 0) scored.push({ ...t, score: r.cost[0] * FRAME_S, slots: r.state.slots, gauge: r.state.gauge, crossing: r.crossing * FRAME_S }); }
scored.sort((x, y) => x.score - y.score);
out(`${templates.length} templates, ${scored.length} legal and wall-free; plain start scores ${(straight.cost[0] * FRAME_S).toFixed(3)} s (crossing ${(straight.crossing * FRAME_S).toFixed(3)} s, ${straight.state.slots} slots, gauge ${straight.state.gauge.toFixed(2)}); ${scored.filter(s => s.score < straight.cost[0] * FRAME_S).length} score better`);
for (const s of scored.slice(0, 5)) out(`  ${s.side === 1 ? 'L' : 'R'} @${s.start} ${s.d1}+${s.d2} frames: score ${s.score.toFixed(3)}, crossing ${s.crossing.toFixed(3)} s, slots ${s.slots}, gauge ${s.gauge.toFixed(2)}`);

// the same starts driven on with the file's own keys after the swing; walls and gates measured up to --until
const hold = Math.round((Number(a.until) + 2) / FRAME_S);
out('\nstart                              (differences against the plain start of the file)');
const base = describe('plain start (as in the file)', keys, null);
describe('plain start, nitro key held', holdNitro(keys, 0, hold), base);
const results = [];
for (const s of scored.slice(0, Number(a.top))) {
  const label = `${s.side === 1 ? 'L' : 'R'} @${s.start} ${s.d1}+${s.d2}, nitro key held`;
  const inputs = holdNitro(swing(s.start, s.side, s.d1, s.d2), s.start, hold);
  results.push({ s, inputs, r: describe(label, inputs, base) });
}

const seconds = Number(a.polish);
if (seconds > 0) {
  out(`\npolished by the TAS brute force for ${seconds} s each over GO to gate #2, scored at gate #2 as crossing time minus ${a.nitro} s x (slots + gauge), the way the overnight optimizer scores a segment`);
  const gate2 = cuts0[1];
  const polish = async (label, inputs, swing = false) => {
    session.setInputs(inputs);
    const search = new Bruteforce(session, { params: { from: 0, to: gate2.frame, score: { at: 'gate', gate: gate2.gate }, nitroValue: Number(a.nitro), swing, corner: false, link: false, tailVeto: false, seconds } });
    let done; await search.run(m => { if (m.type === 'done') done = m; });
    const polished = [...done.inputs.slice(0, gate2.frame + 60), ...inputs.slice(gate2.frame + 60)];
    return describe(label, polished, base);
  };
  await polish('plain keys, polished, swing off', holdNitro(keys), false);
  await polish('plain keys, polished, swing on', holdNitro(keys), true);
}
