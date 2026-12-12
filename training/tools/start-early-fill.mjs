// Two-swing start that fills one nitro slot as early as possible while keeping speed (owner 2026-12-07: "時間能偷就要偷"; the
// earliest template, desert-two-swing-5, fills at 2.560 s but drops to 55 km/h, 1.3 s behind at gate 1). Physics only, no hand-off AI:
// a start is the pre-roll of a base template (its first P frames), swing 1 (steer d with drift for A1 frames, then both steer keys for B1),
// a gap of G1 frames steering the other way, swing 2 (A2 + B2), an up re-press R1 frames into the gap (or into swing 2; -1 = none), an
// optional third drift (gap G2, A3 frames, steer d), then up and steer s until a slot fills; the nitro key is pressed on that frame.
// A candidate is legal when it has no wall hit and no illegal frame up to 40 frames after the press, and reaches --min-kmh at the fill
// frame. Score: the fill frame, ties broken by route progress at frame 240 (3.84 s). Starts that fill early from scratch all hit the wall
// (a 300-eval random run: fills at 2.37 s, all at < 15 km/h), so the search mutates from the base template's own shape (BASE_PARAMS,
// read off desert-two-swing-1), with one random start in 10. Writes the --top best as start templates
// (tools/tas-start-templates.json shape) to --out, named --prefix-1..N, the parameters in `source`.
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/start-early-fill.mjs
//       [--base desert-two-swing-1] [--evals 4000] [--min-kmh 200] [--seed 1] [--top 3] --out runs/start-compare/early-fill.json
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const out = line => process.stdout.write(`${line}\n`);
const { values: a } = parseArgs({ options: {
  tas: { type: 'string', default: '.' }, base: { type: 'string', default: 'desert-two-swing-1' }, evals: { type: 'string', default: '4000' },
  'min-kmh': { type: 'string', default: '200' }, seed: { type: 'string', default: '1' }, top: { type: 'string', default: '3' },
  prefix: { type: 'string', default: 'desert-early-fill' }, out: { type: 'string' }, small: { type: 'boolean', default: false },
  swings: { type: 'string', default: '4' }, // at most this many drifts (2: the owner's two short swings, left then right)
  'params-file': { type: 'string' }, // a JSON parameter set (as the log prints them) to evaluate first, e.g. to rebuild a logged start with --evals 1
  after: { type: 'string', default: '40' }, // wall hits count up to this many frames after the nitro press (0: up to the press; the hand-off AI steers after it)
} });
const { TasSession } = await import(pathToFileURL(path.resolve(a.tas, 'tools', 'tas-session.mjs')).href);
const templates = JSON.parse(fs.readFileSync(path.resolve(a.tas, 'tools', 'tas-start-templates.json'), 'utf8')).templates;
const base = templates.find(t => t.name === a.base);
const minKmh = Number(a["min-kmh"]), TAIL = 260, AFTER = 40, FIX = 240; // progress at frame FIX compares starts that fill at different frames

let s = Number(a.seed) >>> 0 || 1;
const rand = () => ((s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 >>> 0) / 2 ** 32);
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const SPACE = { P: [20, 70], d: [1, 2], A1: [3, 45], B1: [0, 20], G1: [2, 16], R1: [-1, 30], A2: [3, 45], B2: [0, 16], G2: [2, 16], A3: [0, 35], G3: [2, 16], A4: [0, 30], s: [0, 2] };
const BASE_PARAMS = { P: 58, d: 2, A1: 21, B1: 17, G1: 8, R1: 12, A2: 25, B2: 0, G2: 14, A3: 25, G3: 8, A4: 0, s: 1 };
if (Number(a.swings) < 4) { SPACE.A4 = [0, 0]; BASE_PARAMS.A4 = 0; }
if (Number(a.swings) < 3) { SPACE.A3 = [0, 0]; BASE_PARAMS.A3 = 0; }
if (a.small) { // --small: only short swings (3-15 frames each, up to four), searched from a short-swing shape instead of the base template's
  Object.assign(SPACE, { A1: [3, 15], B1: [0, 6], A2: [3, 15], B2: [0, 6], A3: [0, SPACE.A3[1] ? 15 : 0], A4: [0, SPACE.A4[1] ? 15 : 0] });
  Object.assign(BASE_PARAMS, { P: 40, A1: 10, B1: 2, G1: 6, R1: 8, A2: 10, B2: 2, G2: 6, A3: SPACE.A3[1] ? 10 : 0, G3: 6, A4: SPACE.A4[1] ? 10 : 0, s: 0 });
}
const randomParams = () => Object.fromEntries(Object.entries(SPACE).map(([k, [lo, hi]]) => [k, int(lo, hi)]));
function mutate(p) {
  const q = { ...p };
  for (let n = int(1, 4); n--;) {
    const k = Object.keys(SPACE)[int(0, Object.keys(SPACE).length - 1)], [lo, hi] = SPACE[k];
    q[k] = Math.max(lo, Math.min(hi, q[k] + (rand() < 0.5 ? -1 : 1) * int(1, k === "d" || k === "s" ? 1 : int(0, 1) ? 3 : 10)));
  }
  return q;
}

function keysOf(p) {
  const k = base.keys.slice(0, p.P).map(f => f.slice(0, 4).concat([0, 0]).map((x, i) => (i === 3 ? 0 : x)));
  while (k.length < p.P) k.push([0, 1, 0, 0, 0, 0]);
  const o = 3 - p.d, push = (n, steer, drift, up = 1) => { for (let i = 0; i < n; i++) k.push([steer, up, drift, 0, 0, 0]); };
  push(p.A1, p.d, 1); push(p.B1, 3, 1);
  const gap = k.length;
  push(p.G1, o, 0); push(p.A2, o, 1); push(p.B2, 3, 1);
  if (p.R1 >= 0 && gap + p.R1 < k.length) k[gap + p.R1][1] = 2;
  if (p.A3) { push(p.G2, p.d, 0); push(p.A3, p.d, 1); }
  if (p.A4) { push(p.G3, 3 - p.d, 0); push(p.A4, 3 - p.d, 1); } // a fourth drift the other way (owner 2026-12-07: the AI can fill with the smallest swings)
  push(TAIL - k.length, p.s === 0 ? 0 : p.s === 1 ? p.d : o, 0);
  return k;
}

const session = await TasSession.create({ track: base.track, vehicle: base.vehicle, laps: 2, inputs: keysOf(randomParams()), snapEvery: 12 });
const c = session.cols;
function evaluate(p) {
  const keys = keysOf(p);
  session.setInputs(keys);
  let fill = -1;
  for (let f = 1; f < TAIL; f++) if (c.slots[f] >= 1) { fill = f; break; }
  if (fill < 0) return { p, ok: false, fill: 1e9 };
  const press = fill; // telemetry col f is the state after key f-1: key `fill` is the first one pressed with the slot full
  const k2 = keys.slice(0, press + 1).concat(Array.from({ length: Math.max(AFTER, FIX - press) + 1 }, () => keys[press].slice()));
  k2[press] = k2[press].slice(); k2[press][3] = 1;
  for (let i = press + 1; i < k2.length; i++) { k2[i][2] = 0; k2[i][3] = 0; }
  session.setInputs(k2);
  const end = press + 1 + AFTER;
  let illegal = false;
  for (let f = 1; f <= end; f++) if (c.illegal[f]) illegal = true;
  const fired = [3, 4, 10].includes(c.state[press + 1]);
  const wEnd = press + 1 + Number(a.after);
  let firstWall = -1; for (let f = 1; f <= end; f++) if (firstWall < 0 && c.collisions[f] > c.collisions[0]) firstWall = f;
  const r = { p, keys: k2.slice(0, press + 1), fill, kmh: c.kmh[fill], walls: c.collisions[wEnd] - c.collisions[0], firstWall, fired, prog: c.progress[end], at: c.progress[FIX], illegal };
  r.ok = !illegal && fired && r.walls === 0 && r.kmh >= minKmh;
  return r;
}
const better = (x, y) => (x.ok !== y.ok ? x.ok : x.fill !== y.fill ? x.fill < y.fill : x.at > y.at);

// the base template as the reference: its own keys with the press as it has it
session.setInputs(base.keys.concat(Array.from({ length: Math.max(AFTER, FIX + 1 - base.keys.length) }, () => { const f = base.keys.at(-1).slice(); f[2] = 0; f[3] = 0; return f; })));
const bEnd = base.keys.length + AFTER;
let bFill = -1; for (let f = 1; f <= bEnd; f++) if (c.slots[f] >= 1) { bFill = f; break; }
out(`base ${base.name}: fill ${bFill} (${(bFill * 0.016).toFixed(3)} s) ${c.kmh[bFill].toFixed(0)} km/h, progress ${c.progress[bEnd].toFixed(1)} at frame ${bEnd}, ${c.progress[FIX].toFixed(1)} at ${FIX}, walls ${c.collisions[bEnd] - c.collisions[0]}`);

const evals = Number(a.evals), pool = [], front = new Map(); // fill frame -> the wall-free start with the most speed there
let best = null;
const t0 = Date.now();
for (let i = 0; i < evals; i++) {
  const p = i === 0 ? (a['params-file'] ? JSON.parse(fs.readFileSync(a['params-file'], 'utf8')) : BASE_PARAMS) : pool.length && rand() < 0.9 ? mutate(pool[int(0, Math.min(pool.length, 8) - 1)].p) : rand() < 0.5 ? mutate(BASE_PARAMS) : randomParams();
  const r = evaluate(p);
  if (r.fired && !r.illegal && r.walls === 0 && !(front.get(r.fill)?.kmh >= r.kmh)) front.set(r.fill, r); // wall-free, any speed
  if (r.ok) { pool.push(r); pool.sort((x, y) => (better(x, y) ? -1 : 1)); pool.length = Math.min(pool.length, 40); }
  if (!best || better(r, best)) {
    best = r;
    out(`#${i} fill ${r.fill} (${(r.fill * 0.016).toFixed(3)} s) ${r.kmh?.toFixed(0)} km/h walls ${r.walls} (first ${r.firstWall}) fired ${r.fired} ok ${r.ok} at${FIX} ${r.at?.toFixed(1)} ${JSON.stringify(r.p)}`);
  }
  if (i % 500 === 499) out(`  ${i + 1} evals, ${((Date.now() - t0) / 1000).toFixed(0)} s, ${pool.length} legal kept`);
}
out('wall-free starts, fastest at the fill frame for each fill frame (km/h, progress at frame 240):');
for (const [f, r] of [...front].sort((x, y) => y[0] - x[0])) if (f <= bFill + 2) out(`  fill ${f} (${(f * 0.016).toFixed(3)} s) ${r.kmh.toFixed(0)} km/h at${FIX} ${r.at.toFixed(1)}`);
const seen = new Set(), top = [];
for (const r of pool) { const key = r.keys.map(f => f.join('')).join(); if (!seen.has(key) && top.length < Number(a.top)) { seen.add(key); top.push(r); } }
top.forEach((r, i) => out(`top ${i + 1}: fill ${r.fill} (${(r.fill * 0.016).toFixed(3)} s) ${r.kmh.toFixed(0)} km/h prog ${r.prog.toFixed(1)} at${FIX} ${r.at.toFixed(1)} ${JSON.stringify(r.p)}`));
if (a.out) {
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  fs.writeFileSync(a.out, JSON.stringify({ templates: top.map((r, i) => ({
    name: `${a.prefix}-${i + 1}`, track: base.track, vehicle: base.vehicle, keys: r.keys,
    source: `start-early-fill.mjs from ${base.name}'s pre-roll: ${JSON.stringify(r.p)}; slot full at frame ${r.fill} (${(r.fill * 0.016).toFixed(3)} s), ${r.kmh.toFixed(0)} km/h, nitro on the last key`,
  })) }));
  out(`wrote ${a.out}`);
}
