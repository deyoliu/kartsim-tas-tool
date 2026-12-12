// #9 prototype: can a "structural" edit find the desert start's left-right swing (drift left, drift right: one nitro
// slot filled before the first checkpoint, fired before the first corner) that the owner knows beats driving straight?
// The starting keys drive straight there (0 slots, 12 % gauge at the first checkpoint), and the bruteforce only moves
// existing key edges by a few frames, so it cannot invent a swing. This lists swing templates over the first segment
// (start frame, first side, both durations; drift held through both, throttle held, the old keys after), scores each
// at the first checkpoint gate like the overnight optimizer (crossing time minus nitroValue x (slots + gauge)), then lets
// the bruteforce polish the best few for `--seconds` each.
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-swing-probe.mjs \
//       --inputs runs/demo/desert-117344.frames.json [--nitro 0.5,0.9] [--seconds 60] [--out runs/swing/probe.json]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { TasSession, trackMap } from './tas-session.mjs';
import { Bruteforce } from './tas-bruteforce.mjs';
import { checkpointCuts } from './tas-advance.mjs';
import { routeNext } from './tas-gates.mjs';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`); // the bootstrap mutes console.log
const { values: a } = parseArgs({ options: {
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  inputs: { type: 'string' }, nitro: { type: 'string', default: '0.5,0.9' }, seconds: { type: 'string', default: '60' },
  top: { type: 'string', default: '3' }, out: { type: 'string' },
} });
const keys = JSON.parse(fs.readFileSync(a.inputs, 'utf8')).map(f => [...f, 0, 0, 0, 0, 0, 0].slice(0, 6));
const session = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs: keys, snapEvery: 16 });
const an = { cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated };
const first = checkpointCuts(an, trackMap(session.race.world).checkpoints.gates)[0];
out(`first checkpoint: gate ${first.gate} at frame ${first.frame} (${(first.frame * FRAME_S).toFixed(3)} s)`);

/** Swing template: from `start`, d1 frames drifting to `side` (1 left, 2 right), then d2 frames to the other side. */
function swing(start, side, d1, d2) {
  const k = keys.map(f => f.slice());
  for (let f = start; f < start + d1 + d2 && f < k.length; f++) { k[f][0] = f < start + d1 ? side : 3 - side; k[f][1] = 1; k[f][2] = 1; }
  return k;
}
const templates = [];
for (let start = 0; start <= first.frame - 40; start += 8) for (const side of [1, 2]) for (let d1 = 6; d1 <= 36; d1 += 6) for (let d2 = 6; d2 <= 36; d2 += 6)
  if (start + d1 + d2 < first.frame - 10) templates.push({ start, side, d1, d2 });

const results = [];
for (const nitro of a.nitro.split(',').map(Number)) {
  session.setInputs(keys);
  const bf = new Bruteforce(session, { params: { from: 0, to: first.frame, score: { at: 'gate', gate: first.gate }, nitroValue: nitro, tailVeto: false } });
  const straight = bf.start;
  out(`nitro ${nitro}: straight crosses at ${(straight.crossing * FRAME_S).toFixed(3)} s with ${straight.state.slots} slots, gauge ${straight.state.gauge.toFixed(2)}, score ${(straight.cost[0] * FRAME_S).toFixed(3)} s`);
  const scored = [];
  const started = Date.now();
  for (const t of templates) {
    const r = bf.evaluate(swing(t.start, t.side, t.d1, t.d2), 0, null);
    if (!r.reject) scored.push({ ...t, score: r.cost[0] * FRAME_S, crossing: r.crossing * FRAME_S, slots: r.state.slots, gauge: r.state.gauge, walls: r.collisions });
  }
  scored.sort((x, y) => x.score - y.score);
  const beat = scored.filter(s => s.score < straight.cost[0] * FRAME_S);
  out(`  ${templates.length} templates in ${((Date.now() - started) / 1000).toFixed(1)} s: ${scored.length} reach the gate legally, ${beat.length} beat straight, ${scored.filter(s => s.slots > straight.state.slots).length} gain a slot`);
  for (const s of scored.slice(0, 5)) out(`  ${s.side === 1 ? 'L' : 'R'} @${s.start} ${s.d1}+${s.d2}: score ${s.score.toFixed(3)} s, crossing ${s.crossing.toFixed(3)} s, slots ${s.slots}, gauge ${s.gauge.toFixed(2)}, walls ${s.walls}`);
  const polished = [];
  for (const s of scored.slice(0, Number(a.top))) { // the bruteforce from the template, as the overnight optimizer would
    session.setInputs(swing(s.start, s.side, s.d1, s.d2));
    const search = new Bruteforce(session, { params: { from: 0, to: first.frame, score: { at: 'gate', gate: first.gate }, nitroValue: nitro, tailVeto: false, seconds: Number(a.seconds) } });
    let done;
    await search.run(m => { if (m.type === 'done') done = m; });
    const b = search.best;
    polished.push({ template: s, score: b.cost[0] * FRAME_S, crossing: b.crossing * FRAME_S, slots: b.state.slots, gauge: b.state.gauge, evals: done.evals, inputs: done.inputs.slice(0, first.frame + 60) });
    out(`  polished ${s.side === 1 ? 'L' : 'R'} @${s.start} ${s.d1}+${s.d2}: score ${(b.cost[0] * FRAME_S).toFixed(3)} s, crossing ${(b.crossing * FRAME_S).toFixed(3)} s, slots ${b.state.slots}, gauge ${b.state.gauge.toFixed(2)} (${done.evals} evals)`);
  }
  results.push({ nitro, straight: { score: straight.cost[0] * FRAME_S, crossing: straight.crossing * FRAME_S, slots: straight.state.slots, gauge: straight.state.gauge }, top: scored.slice(0, 20), polished });
}
if (a.out) { fs.mkdirSync(path.dirname(a.out), { recursive: true }); fs.writeFileSync(a.out, JSON.stringify({ first, results })); }
