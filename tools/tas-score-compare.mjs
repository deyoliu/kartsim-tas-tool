// Issue #10 comparison: the same corner windows searched with the score point at the segment-end gate
// (scoring 'gate': the first route gate crossed after the modify range) and after the corner exit
// (scoring 'exit': a frame where the nitro runs again, outside the drift, the drift-exit boost window and
// the nitro link window). Same windows, budget, workers and seeds; the windows are chained like
// auto-advance does (each is searched on the result of the one before), and the stitched inputs are
// re-raced from GO.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/tas-score-compare.mjs \
//       --track desert_R01 --inputs ../../../runs/demo/desert-117344.frames.json --from 6400 --windows 3 --seconds 60 --workers 4 [--seed 1] [--out file.json]
//
// Per mode it prints the windows (modify range, score frame, gain at the score point) and, for the stitched
// inputs: the finish frame (or that the race no longer finishes), collisions, and the seconds the stitched
// kart is ahead of the baseline kart where the last window ends (the time to reach the baseline's progress
// at `reference`, the last window's score frame + 60). Output goes to stdout (JSON, one object per mode).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { TasSession } from './tas-session.mjs';
import { startAdvance } from './tas-advance.mjs';

const { values: a } = parseArgs({ options: {
  track: { type: 'string' }, inputs: { type: 'string' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  from: { type: 'string', default: '0' }, windows: { type: 'string', default: '3' }, seconds: { type: 'string', default: '60' },
  workers: { type: 'string', default: '4' }, seed: { type: 'string', default: '1' }, modes: { type: 'string', default: 'gate,exit' }, out: { type: 'string' },
} });
const out = line => process.stdout.write(`${line}\n`);
const inputs = JSON.parse(fs.readFileSync(a.inputs, 'utf8'));
const race = { track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps) };
const base = await TasSession.create({ ...race, inputs, snapEvery: 16 });
const baseline = { finishFrame: base.finishFrame, collisions: base.cols.collisions[base.simulated] };
const progress = base.cols.progress.slice(0, base.simulated + 1);
out(`baseline ${a.track}: finish ${baseline.finishFrame} (${(baseline.finishFrame * 0.016).toFixed(3)} s), ${baseline.collisions} collisions`);

/** Frame (fractional) at which `cols.progress` first reaches `target` at or after `from`, or null. */
function reach(cols, last, target, from = 0) {
  for (let f = Math.max(1, from); f <= last; f++) if (cols.progress[f] >= target) {
    const p0 = cols.progress[f - 1], p1 = cols.progress[f];
    return p1 === p0 ? f : f - 1 + (target - p0) / (p1 - p0);
  }
  return null;
}

const results = [];
for (const scoring of a.modes.split(',')) {
  const started = Date.now();
  const run = startAdvance({ ...race, inputs, params: { from: Number(a.from), maxWindows: Number(a.windows), seconds: Number(a.seconds), workers: Number(a.workers), seed: Number(a.seed), scoring } },
    m => { if (m.type === 'window') out(`  [${scoring}] window ${m.index}: modify ${m.from}-${m.to}, score ${JSON.stringify(m.score)} @${m.scoreFrame}, gain ${m.gainSeconds?.toFixed(3) ?? 'n/a'} s, finish ${m.finishFrame ?? '-'}, evals ${m.evals}, accepted ${m.accepted}, ${JSON.stringify(m.rejects)}${m.skipped ? ` skipped: ${m.skipped}` : ''}`); });
  const report = await run.done;
  if (report.error) { out(`  [${scoring}] error ${report.error}`); results.push({ scoring, error: report.error }); continue; }
  const last = report.windows.filter(w => w.scoreFrame).at(-1);
  const reference = last ? last.scoreFrame + 60 : null;
  base.setInputs(inputs);
  const t0 = reference ? reach(base.cols, base.simulated, progress[reference]) : null;
  base.setInputs(report.inputs);
  const t1 = reference ? reach(base.cols, base.simulated, progress[reference]) : null;
  const row = {
    scoring, windows: report.windows.map(({ index, entry, exit, from, to, scoreFrame, score, gainSeconds, evals, accepted, rejects, collisionsBefore, collisionsAt }) => ({ index, entry, exit, from, to, scoreFrame, score, gainSeconds, evals, accepted, rejects, collisionsBefore, collisionsAt })),
    evals: report.windows.reduce((n, w) => n + w.evals, 0), accepted: report.windows.reduce((n, w) => n + w.accepted, 0),
    reference, secondsAheadAtReference: t0 !== null && t1 !== null ? (t0 - t1) * 0.016 : null,
    finishFrame: report.final.finishFrame, secondsSaved: report.secondsSaved, collisions: report.final.collisions, illegal: report.final.illegal,
    verifyMatch: report.verify.match, elapsed: (Date.now() - started) / 1000,
  };
  results.push(row);
  out(`  [${scoring}] stitched: finish ${row.finishFrame ?? 'none'}, saved ${row.secondsSaved?.toFixed(3) ?? 'n/a'} s, ahead at ${reference}: ${row.secondsAheadAtReference?.toFixed(3) ?? 'n/a'} s, collisions ${row.collisions}, verify ${row.verifyMatch}, ${row.elapsed.toFixed(0)} s`);
}
const summary = { track: a.track, from: Number(a.from), seconds: Number(a.seconds), workers: Number(a.workers), seed: Number(a.seed), baseline, results };
if (a.out) { fs.mkdirSync(path.dirname(a.out), { recursive: true }); fs.writeFileSync(a.out, JSON.stringify(summary, null, 1)); }
out(JSON.stringify(summary));
process.exit(0);
