// Search the timing of a transplanted start (start-transplant.mjs) while keeping its shape: the donor's opening (ACRL village: pre-roll,
// swing 1, a gap with an up re-press, swing 2, a third short drift, the tail; tools/start-dissect.mjs found the boundaries) cut into key
// segments, each stretched or shrunk by up to --range frames (--pre-range for the pre-roll: when the first swing starts), optionally
// mirrored; the donor's nitro presses are dropped and the nitro key is pressed on the first frame a slot is ready in the normal state
// (physics state 0). The hand-off AI drives on from the frame after the press to checkpoint gate --gate, and a candidate scores the
// crossing time minus --nitro seconds x (slots + gauge) there (the overnight optimizer's score). Random search with mutation of the best.
// Writes the best --top prefixes (keys up to the hand-off) as [{label, keys}] for start-transplant.mjs --keys, with the base's own opening
// of the same length as a control.
//   cd <TAS repo>/external/KartSim/kart-ai-lab && ../../../bin/node.exe --import ./src/bootstrap.mjs ../../../training/tools/start-search.mjs
//       --base <TAS repo>/runs/demo/kt-desert-116480.frames.json --donor <TAS repo>/runs/demo/ref.frames.json
//       --policy <TAS repo>/runs/ai/desert_R01.kt-116480.policy.json [--must-fire: only openings that fire the nitro within 1.44 s of their end] [--evals 300] [--gate 3] [--out prefixes.json]
//       [--shape tools/start-shape-desert-human.json --mirror no: the donor from a phase list read off the desert human record instead of --donor]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`);
const { values: a } = parseArgs({ options: {
  tas: { type: 'string', default: process.env.TAS_REPO ?? 'D:/side-project/kartrider-tas-tool' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  base: { type: 'string' }, donor: { type: 'string' }, policy: { type: 'string' },
  bounds: { type: 'string', default: '0,58,96,103,126,147,168,188' }, range: { type: 'string', default: '8' }, 'pre-range': { type: 'string', default: '30' },
  mirror: { type: 'string', default: 'both' }, evals: { type: 'string', default: '300' }, gate: { type: 'string', default: '3' }, nitro: { type: 'string', default: '0.5' },
  'must-fire': { type: 'boolean', default: false }, seed: { type: 'string', default: '1' }, drives: { type: 'string', default: '3' }, top: { type: 'string', default: '4' }, out: { type: 'string' },
  shape: { type: 'string' },
} });
const load = name => import(pathToFileURL(path.join(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');
const { loadPolicy, drive, mulberry32 } = await load('tas-ai-driver.mjs');
const read = f => { const r = JSON.parse(fs.readFileSync(f, 'utf8')); return validateInputs(Array.isArray(r) ? r : r.frames ?? r.inputs); };

const base = read(a.base), policy = loadPolicy(a.policy);
// --shape <json>: the donor built from a phase list instead of another race (desert 2026-12-07: read off the desert human record video):
// { "pre": frames of the base's own opening, "phases": [{ "frames", "steer": 0 none | 1 left | 2 right | 3 both, "drift": 0|1, "repress": index of an up re-press in the phase }] }.
// The phases become the segments (--bounds is ignored).
let donor;
if (a.shape) {
  const shape = JSON.parse(fs.readFileSync(a.shape, 'utf8'));
  donor = base.slice(0, shape.pre).map(f => f.slice());
  const bounds = [0, shape.pre];
  for (const p of shape.phases) {
    for (let i = 0; i < p.frames; i++) donor.push([p.steer, i === p.repress ? 2 : 1, p.drift, 0, 0, 0]);
    bounds.push(donor.length);
  }
  a.bounds = bounds.join(',');
} else donor = read(a.donor);
const s = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs: base, snapEvery: 16 });
const gates = trackMap(s.race.world).checkpoints.gates, G = Number(a.gate) - 1, NITRO = Number(a.nitro);
const cutsOf = () => checkpointCuts({ cols: s.cols, next: routeNext(s.race.world), finishFrame: s.finishFrame, simulated: s.simulated }, gates);
const baseCut = cutsOf()[G], horizon = baseCut.frame + 300;
const scoreAt = cut => (cut ? cut.frame * FRAME_S - NITRO * (s.cols.slots[cut.frame] + s.cols.gauge[cut.frame]) : Infinity);
const baseScore = scoreAt(baseCut);
const bounds = a.bounds.split(',').map(Number), SEGS = bounds.length - 1, DRIVES = Number(a.drives);

/** The donor opening with segment i stretched by d[i] frames (copies of, or cuts around, the segment's middle frame). */
function opening(d, mirror) {
  const keys = [];
  for (let i = 0; i < SEGS; i++) {
    const seg = donor.slice(bounds[i], bounds[i + 1]).map(f => f.slice()), mid = seg.length >> 1;
    if (d[i] > 0) seg.splice(mid, 0, ...Array.from({ length: d[i] }, () => seg[mid].slice()));
    else if (d[i] < 0) seg.splice(Math.max(1, mid + Math.floor(d[i] / 2)), Math.min(-d[i], seg.length - 1));
    keys.push(...seg);
  }
  for (const f of keys) { f[3] = 0; f[4] = 0; if (mirror) f[0] = [0, 2, 1, 3][f[0]]; }
  return keys;
}
/** Opening, nitro on the first ready frame, the AI to past gate G: { score, cut, prefix (keys up to the hand-off), fire }. */
function evaluate(d, mirror) {
  const keys = opening(d, mirror), filler = Array.from({ length: 90 }, () => [0, 1, 0, 0, 0, 0]);
  s.setInputs([...keys, ...filler]);
  const c = s.cols;
  let fire = -1; for (let f = 1; f < s.simulated && fire < 0; f++) if (c.slots[f] > 0 && c.state[f] === 0) fire = f;
  const prefix = [...keys, ...filler].slice(0, fire < 0 ? keys.length : Math.max(fire + 1, 1)).map(f => f.slice());
  if (fire >= 0) prefix[fire][3] = 1;
  if (fire < 0 && a['must-fire']) return { d, mirror, score: Infinity, scores: [], cut: null, nitro: null, walls: 0, fire, prefix }; // not the shape: no nitro right after the swings
  return { d, mirror, ...handOff(prefix), fire, prefix };
}
/** The AI argmax and DRIVES - 1 draws from the end of `prefix` to past gate G: the mean score and the argmax drive's numbers. */
function handOff(prefix) {
  const runs = [null, ...Array.from({ length: DRIVES - 1 }, (_, i) => i + 1)].map(sample => {
    s.setInputs(prefix);
    let snap = 0; for (const f of s.snaps.keys()) if (f <= prefix.length && f > snap) snap = f;
    s.race.restore(s.snaps.get(snap));
    for (let f = snap; f < prefix.length; f++) s.race.step(prefix[f]);
    const r = drive(s.race, policy, horizon - prefix.length, sample);
    s.setInputs([...prefix, ...r.keys]);
    const cut = cutsOf()[G];
    return { score: scoreAt(cut) + (s.firstIllegal ? 1e9 : 0), cut: cut?.frame ?? null, nitro: cut ? s.cols.slots[cut.frame] + s.cols.gauge[cut.frame] : null,
      walls: s.cols.collisions[Math.min(s.simulated, cut?.frame ?? s.simulated)] };
  });
  return { ...runs[0], score: runs.reduce((n, r) => n + r.score, 0) / runs.length, scores: runs.map(r => r.score), walls: Math.max(...runs.map(r => r.walls)) };
}

const label = r => `${r.mirror ? 'mirrored' : 'as is'} d=[${r.d.join(',')}] fire ${r.fire < 0 ? 'none' : (r.fire * FRAME_S).toFixed(3)}`;
const show = r => `${label(r).padEnd(52)} score ${r.score.toFixed(3)} (${(r.score - baseScore >= 0 ? '+' : '') + (r.score - baseScore).toFixed(3)}; drives ${r.scores.map(x => x.toFixed(2)).join('/')}), argmax: gate ${a.gate} ${r.cut === null ? 'n/a' : (r.cut * FRAME_S).toFixed(3)}, nitro ${r.nitro?.toFixed(2)}, walls ${r.walls}`;
out(`base: gate ${a.gate} at ${(baseCut.frame * FRAME_S).toFixed(3)} s, score ${baseScore.toFixed(3)} (nitro ${NITRO} s per slot + gauge)`);
const control = handOff(base.slice(0, bounds[SEGS] + 1)); // the base's own opening, the same AI drives from the same frame: the noise floor of the score
out(`control (base keys to frame ${bounds[SEGS]}, then the AI): score ${control.score.toFixed(3)} (drives ${control.scores.map(x => x.toFixed(2)).join('/')}), argmax gate ${a.gate} ${(control.cut * FRAME_S).toFixed(3)} s`);
const rand = mulberry32(Number(a.seed)), int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const R = Number(a.range), PRE = Number(a['pre-range']), mirrors = a.mirror === 'both' ? [false, true] : [a.mirror === 'yes'];
const clampD = (i, v) => Math.max(i === 0 ? -PRE : -R, Math.min(i === 0 ? PRE : R, v));
const seen = new Set(), results = [];
const tryOne = (d, m) => { const k = `${m}:${d}`; if (seen.has(k)) return; seen.add(k); const r = evaluate(d, m); results.push(r); results.sort((x, y) => x.score - y.score); if (r === results[0]) out(`  ${results.length}: ${show(r)}`); };
const started = Date.now();
for (const m of mirrors) tryOne(Array(SEGS).fill(0), m);
while (seen.size < Number(a.evals)) {
  if (rand() < 0.6 && results.length) { // mutate one of the best few
    const p = results[int(0, Math.min(3, results.length - 1))], d = p.d.slice();
    for (let n = int(1, 3); n > 0; n--) { const i = int(0, SEGS - 1); d[i] = clampD(i, d[i] + (rand() < 0.5 ? -1 : 1) * int(1, i === 0 ? 8 : 4)); }
    tryOne(d, rand() < 0.9 ? p.mirror : mirrors[int(0, mirrors.length - 1)]);
  } else tryOne(Array.from({ length: SEGS }, (_, i) => (rand() < 0.5 ? int(i === 0 ? -PRE : -R, i === 0 ? PRE : R) : 0)), mirrors[int(0, mirrors.length - 1)]);
}
out(`${seen.size} candidates in ${((Date.now() - started) / 1000).toFixed(0)} s; best:`);
const top = results.slice(0, Number(a.top));
for (const r of top) out(`  ${show(r)}`);
if (a.out) {
  const L = top[0].prefix.length;
  fs.writeFileSync(a.out, JSON.stringify([...top.map(r => ({ label: label(r), keys: r.prefix })), { label: `base 0-${L - 1} (control)`, keys: base.slice(0, L) }]));
}
