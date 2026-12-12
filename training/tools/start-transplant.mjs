// Transplant a start from another race (owner 2026-12-07: the ACRL village record's two swings, one slot, nitro at 3.0 s) onto a key file
// (desert 116.480): the first L frames of the donor keys (mirrored left-right with --mirror) replace the opening, and the race goes on in
// three ways, each a whole race in the TAS physics:
//   ai        the hand-off AI (tas-ai-driver.mjs) drives from frame L to the finish: its argmax and --samples draws;
//   old       the base keys from the frame where the base run had the route progress the splice has at L (+-d frames, --shifts);
//   ai@k      the AI argmax to checkpoint gate k (1..--gates), then the base keys from the frame of matching progress.
// For every candidate: gates 1-3 (seconds and km/h, against the base), first nitro, finish and wall hits; the fastest legal finish is
// written with --out. With --policy set to the model that drove the base (desert 116.480: runs/ai/desert_R01.kt-116480.policy.json,
// tas-kt-check reproduces it 7280/7280 frames from GO), the AI rows compare the start with the same driver.
//   cd <TAS repo>/external/KartSim/kart-ai-lab && ../../../bin/node.exe --import ./src/bootstrap.mjs ../../../training/tools/start-transplant.mjs
//       --base <TAS repo>/runs/demo/kt-desert-116480.frames.json --donor <TAS repo>/runs/demo/ref.frames.json --cuts 189,200
//       --policy <TAS repo>/runs/ai/desert_R01.kt-116480.policy.json [--samples 6] [--first-sample 1: draw seeds from here, fresh ones for prefixes a search picked] [--mirror both|no|yes] [--out best.frames.json]
//   --keys <file.json>: instead of the donor, a list of prefixes [{label, keys}] (start-search.mjs writes them) spliced the same way.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`);
const { values: a } = parseArgs({ options: {
  tas: { type: 'string', default: process.env.TAS_REPO ?? 'D:/side-project/kartrider-tas-tool' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  base: { type: 'string' }, donor: { type: 'string' }, keys: { type: 'string' }, cuts: { type: 'string', default: '189' }, mirror: { type: 'string', default: 'both' },
  policy: { type: 'string' }, samples: { type: 'string', default: '6' }, 'first-sample': { type: 'string', default: '1' }, shifts: { type: 'string', default: '-6,-3,0,3,6' }, gates: { type: 'string', default: '4' },
  out: { type: 'string' }, json: { type: 'string' },
} });
const load = name => import(pathToFileURL(path.join(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');
const { loadPolicy, drive } = await load('tas-ai-driver.mjs');
const read = f => { const r = JSON.parse(fs.readFileSync(f, 'utf8')); return validateInputs(Array.isArray(r) ? r : r.frames ?? r.inputs); };

const base = read(a.base);
const s = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs: base, snapEvery: 16 });
const gates = trackMap(s.race.world).checkpoints.gates, policy = a.policy ? loadPolicy(a.policy) : null;
const nitroOn = st => st === 3 || st === 4 || st === 10;

/** Simulate `keys`; what the report needs, copied out of the session's columns. */
function measure(keys) {
  s.setInputs(keys);
  const c = s.cols, cuts = checkpointCuts({ cols: c, next: routeNext(s.race.world), finishFrame: s.finishFrame, simulated: s.simulated }, gates);
  let fire = 1; while (fire <= s.simulated && !nitroOn(c.state[fire])) fire++;
  return { keys, finish: s.finishFrame, illegal: s.firstIllegal, walls: c.collisions[s.simulated], fire: fire > s.simulated ? null : fire,
    gates: cuts.map(x => ({ frame: x.frame, kmh: c.kmh[x.frame], nitro: c.slots[x.frame] + c.gauge[x.frame] })), progress: c.progress.slice(0, s.simulated + 1) };
}
/** The frame at which the base run first reaches route progress `p`. */
const baseFrameAt = p => { let f = 0; while (f < ref.progress.length - 1 && ref.progress[f] < p) f++; return f; };
/** `head` up to frame `from`, then the AI drives on (the search worker's drive). */
function aiFrom(head, from, sample) {
  s.setInputs(head);
  let snap = 0; for (const f of s.snaps.keys()) if (f <= from && f > snap) snap = f;
  s.race.restore(s.snaps.get(snap));
  for (let f = snap; f < from; f++) s.race.step(head[f]);
  const r = drive(s.race, policy, 20000, sample);
  return [...head.slice(0, from), ...r.keys];
}
const oldAfter = (head, from, progress, shift) => [...head.slice(0, from), ...base.slice(Math.max(0, baseFrameAt(progress) + shift)).map(f => f.slice())];

const ref = measure(base);
const t = f => (f === null || f === undefined ? '  n/a ' : (f * FRAME_S).toFixed(3));
const dt = (f, g) => (f === null || f === undefined || g === null || g === undefined ? '' : ` (${f - g >= 0 ? '+' : ''}${((f - g) * FRAME_S).toFixed(3)})`);
const row = (label, r) => `${label.padEnd(30)} gates ${[0, 1, 2].map(i => `${t(r.gates[i]?.frame)}${dt(r.gates[i]?.frame, ref.gates[i]?.frame)} ${r.gates[i] ? `${r.gates[i].kmh.toFixed(0)} km/h n${r.gates[i].nitro.toFixed(2)}` : '-'}`).join(' | ')}; nitro ${t(r.fire)}; finish ${t(r.finish)}${dt(r.finish, ref.finish)}, walls ${r.walls}${r.illegal ? `, illegal ${r.illegal.reason} at ${r.illegal.frame}` : ''}`;
out('gates 1-3: crossing s (against the base), km/h, n = nitro slots + gauge there');
out(row('base', ref));

const prefixes = [];
if (a.keys) for (const p of JSON.parse(fs.readFileSync(a.keys, 'utf8'))) prefixes.push({ label: p.label, keys: validateInputs(p.keys) });
else {
  const donor = read(a.donor), mirrors = a.mirror === 'both' ? [false, true] : [a.mirror === 'yes'];
  for (const cut of a.cuts.split(',').map(Number)) for (const m of mirrors)
    prefixes.push({ label: `${m ? 'mirrored ' : ''}donor 0-${cut - 1}`, keys: donor.slice(0, cut).map(f => (m ? [[0, 2, 1, 3][f[0]], ...f.slice(1)] : f.slice())) });
}
const all = [];
for (const p of prefixes) {
  const L = p.keys.length, head = [...p.keys, ...base.slice(L)]; // the base keys after the prefix: only to have a whole race to measure the prefix in
  const at = measure(head), progress = at.progress[L];
  out(`\n${p.label}: ${L} frames, at frame ${L} progress ${progress.toFixed(1)} m (base ${ref.progress[L].toFixed(1)} m, base reaches it at frame ${baseFrameAt(progress)}), walls by then ${s.cols.collisions[Math.min(L, s.simulated)]}`);
  const tries = [];
  for (const d of a.shifts.split(',').map(Number)) tries.push([`old keys, shift ${d}`, oldAfter(p.keys, L, progress, d)]);
  if (policy) {
    for (const sample of [null, ...Array.from({ length: Number(a.samples) }, (_, i) => i + Number(a['first-sample']))]) tries.push([sample === null ? 'AI argmax' : `AI sample ${sample}`, aiFrom(head, L, sample)]);
    const ai = measure(tries.find(x => x[0] === 'AI argmax')[1]);
    for (let k = 1; k <= Number(a.gates); k++) {
      const g = ai.gates.find((x, i) => i === k - 1 && x.frame > L);
      if (g) tries.push([`AI to gate ${k}, then old keys`, oldAfter(ai.keys, g.frame, ai.progress[g.frame], 0)]);
    }
  }
  for (const [label, keys] of tries) {
    const r = measure(keys);
    out(row(`  ${label}`, r));
    all.push({ prefix: p.label, label, ...r });
  }
  const ai = all.filter(r => r.prefix === p.label && r.label.startsWith('AI ') && !r.label.includes('then')), fin = ai.filter(r => r.finish !== null && !r.illegal).map(r => r.finish).sort((x, y) => x - y);
  const mean = i => { const xs = ai.map(r => r.gates[i]?.frame).filter(x => x !== undefined); return xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : null; };
  if (ai.length) out(`  AI drives (${ai.length}): mean gate 2 ${t(mean(1))}, gate 3 ${t(mean(2))}; ${fin.length} finish, best ${t(fin[0])}, median ${t(fin[fin.length >> 1])}`);
}
const legal = all.filter(r => r.finish !== null && !r.illegal).sort((x, y) => x.finish - y.finish);
out(`\nfastest legal: ${legal.length ? `${legal[0].prefix} / ${legal[0].label}: ${t(legal[0].finish)} s${dt(legal[0].finish, ref.finish)}` : 'none'}`);
if (a.out && legal.length) fs.writeFileSync(a.out, JSON.stringify(legal[0].keys.slice(0, legal[0].finish)));
if (a.json) fs.writeFileSync(a.json, JSON.stringify(all.map(({ keys, progress, ...r }) => r)));
