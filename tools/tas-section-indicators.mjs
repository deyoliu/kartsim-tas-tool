// Issue #9, experiment 4: which per-window measure of the starting keys predicts where the overnight search finds time.
// Reads a tools/tas-score-compare.mjs result (one advance pass, the windows it searched and what each found) and, on the
// starting keys, measures every window's modify range:
//   lost     seconds lost to the race's top speed: sum over frames of (1 - kmh / top) * 16 ms (top = 99th percentile kmh)
//   noBoost  share of the frames with no boost running (physicsState 0)
//   walls    collisions inside the range
//   toFinish seconds from the range's end to the finish (the tail the old keys must still drive)
// and prints each measure's Spearman rank correlation with the window's gain and with its share of `tail` rejects
// (candidates faster at the score point that the old keys after it could not follow).
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-section-indicators.mjs \
//       --result runs/chain/e3.json --inputs runs/demo/desert-117344.frames.json [--track desert_R01] [--mode exit]
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { TasSession } from './tas-session.mjs';

const FRAME_S = 0.016;
const out = line => process.stdout.write(line + String.fromCharCode(10)); // the bootstrap mutes console.log
const { values: a } = parseArgs({ options: {
  result: { type: 'string' }, inputs: { type: 'string' }, track: { type: 'string', default: 'desert_R01' },
  vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' }, mode: { type: 'string', default: 'exit' },
} });
const result = JSON.parse(fs.readFileSync(a.result, 'utf8'));
const run = result.results.find(r => (r.scoring ?? r.mode) === a.mode);
if (!run) throw new Error(`no mode ${a.mode} in ${a.result}`);
const s = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs: JSON.parse(fs.readFileSync(a.inputs, 'utf8')), snapEvery: 60 });
const c = s.cols, finish = s.finishFrame;
const sorted = Array.from(c.kmh.subarray(1, finish)).sort((x, y) => x - y), top = sorted[Math.floor(sorted.length * 0.99)];

const rows = run.windows.filter(w => w.evals > 0).map(w => {
  let lost = 0, idle = 0;
  for (let f = w.from; f < w.to; f++) { lost += Math.max(0, 1 - c.kmh[f] / top) * FRAME_S; if (c.state[f] === 0) idle++; }
  const tried = Object.values(w.rejects).reduce((n, x) => n + x, 0) || 1;
  return { index: w.index, from: w.from, to: w.to, gain: w.gainSeconds ?? 0, tailShare: (w.rejects.tail ?? 0) / tried,
    lost, noBoost: idle / (w.to - w.from), walls: c.collisions[w.to] - c.collisions[w.from], toFinish: (finish - w.to) * FRAME_S };
});

/** Spearman rank correlation (average ranks for ties). */
function spearman(xs, ys) {
  const rank = v => { const o = v.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]), r = new Array(v.length);
    for (let i = 0; i < o.length;) { let j = i; while (j + 1 < o.length && o[j + 1][0] === o[i][0]) j++; for (let k = i; k <= j; k++) r[o[k][1]] = (i + j) / 2; i = j + 1; } return r; };
  const rx = rank(xs), ry = rank(ys), n = xs.length, mx = rx.reduce((p, q) => p + q, 0) / n, my = ry.reduce((p, q) => p + q, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (rx[i] - mx) * (ry[i] - my); sxx += (rx[i] - mx) ** 2; syy += (ry[i] - my) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

out(`${a.track} ${a.mode}: ${rows.length} windows searched, top speed ${top.toFixed(1)} km/h, finish ${finish}`);
out('window  frames      gain s  tail%  lost s  noBoost  walls  toFinish s');
for (const r of rows) out(`${String(r.index).padStart(6)}  ${`${r.from}-${r.to}`.padEnd(10)}  ${r.gain.toFixed(3).padStart(6)}  ${(r.tailShare * 100).toFixed(0).padStart(5)}  ${r.lost.toFixed(2).padStart(6)}  ${r.noBoost.toFixed(2).padStart(7)}  ${String(r.walls).padStart(5)}  ${r.toFinish.toFixed(1).padStart(10)}`);
const gains = rows.map(r => r.gain), tails = rows.map(r => r.tailShare);
for (const k of ['lost', 'noBoost', 'walls', 'toFinish']) {
  const xs = rows.map(r => r[k]);
  out(`${k.padEnd(9)} rank correlation with gain ${spearman(xs, gains).toFixed(2).padStart(5)}, with tail share ${spearman(xs, tails).toFixed(2).padStart(5)}`);
}
