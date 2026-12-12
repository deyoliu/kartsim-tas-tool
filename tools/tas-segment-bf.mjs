// Issue #12 comparison, bruteforce arm: one checkpoint segment of a race searched for a fixed wall-clock budget, the way
// the overnight optimizer would (#9): `workers` searches with their own seeds edit only the keys inside the segment and
// are scored at the finish (so the old keys after the segment must still finish, no later). The best finish wins.
//   --list prints the checkpoint segments of the race (CP n -> n+1: first and last frame).
//
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-segment-bf.mjs \
//       --inputs runs/demo/desert-117344.frames.json --segment 5 --seconds 3600 --workers 11 --out runs/seg/bf-5.json
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { TasSession, trackMap } from './tas-session.mjs';
import { openSearchWorker } from './tas-bruteforce.mjs';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`); // the bootstrap mutes console.log
const { values: a } = parseArgs({ options: {
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  inputs: { type: 'string' }, segment: { type: 'string' }, list: { type: 'boolean' },
  seconds: { type: 'string', default: '3600' }, workers: { type: 'string', default: '4' }, seed: { type: 'string', default: '1' }, out: { type: 'string' },
} });
const inputs = JSON.parse(fs.readFileSync(a.inputs, 'utf8'));
const race = { track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps) };
const session = await TasSession.create({ ...race, inputs, snapEvery: 60 });

/** Checkpoint segments of the session's race: [first frame, end frame) between consecutive checkpoint crossings, GO first. */
function segments(s) {
  const gates = new Set(trackMap(s.race.world).checkpoints.gates), sec = s.cols.section, last = s.finishFrame ?? s.simulated;
  const cuts = [0];
  for (let f = 1; f <= last; f++) if (sec[f] !== sec[f - 1] && gates.has(sec[f - 1])) cuts.push(f);
  if (cuts.at(-1) !== last) cuts.push(last);
  return cuts.slice(0, -1).map((from, n) => ({ n, from, to: cuts[n + 1] }));
}

const list = segments(session);
if (a.list) {
  for (const s of list) out(`CP ${s.n} -> ${s.n + 1}: frames ${s.from}-${s.to} (${((s.to - s.from) * FRAME_S).toFixed(2)} s)`);
  process.exit(0);
}
const seg = list[Number(a.segment)];
if (!seg) throw new Error(`no segment ${a.segment}: the race has ${list.length}`);
const workers = Number(a.workers), started = Date.now();
out(`segment CP ${seg.n} -> ${seg.n + 1}, frames ${seg.from}-${seg.to}; baseline finish ${session.finishFrame}; ${workers} workers, ${a.seconds} s`);
const pool = Array.from({ length: workers }, () => openSearchWorker({ ...race, inputs }));
try {
  await Promise.all(pool.map(w => w.opened));
  const results = await Promise.all(pool.map((w, k) => w.search(inputs, { from: seg.from, to: seg.to, score: { at: 'finish' },
    seconds: Number(a.seconds), seed: (Number(a.seed) + k * 7919) >>> 0 }, () => undefined)));
  const good = results.filter(r => r.type === 'search-done');
  if (!good.length) throw new Error(results.find(r => r.type === 'error')?.message ?? 'no search finished');
  const best = good.reduce((x, y) => (y.gain > x.gain ? y : x));
  const check = best.gain > 0 ? await pool[0].verify(best.inputs) : null;
  const finish = best.gain > 0 ? check.frames : session.finishFrame;
  const summary = { segment: seg, baseline: session.finishFrame, finishFrame: finish, secondsSaved: (session.finishFrame - finish) * FRAME_S,
    verified: check ? check.finished && check.frames === finish : null, evals: good.reduce((n, r) => n + r.evals, 0),
    rejects: good.reduce((r, x) => { for (const [k, v] of Object.entries(x.rejects ?? {})) r[k] = (r[k] ?? 0) + v; return r; }, {}),
    elapsed: (Date.now() - started) / 1000 };
  out(JSON.stringify(summary));
  if (a.out) {
    fs.mkdirSync(path.dirname(a.out), { recursive: true });
    fs.writeFileSync(a.out, JSON.stringify({ ...summary, inputs: best.gain > 0 ? best.inputs : null }));
  }
} finally { for (const w of pool) w.close(); }
