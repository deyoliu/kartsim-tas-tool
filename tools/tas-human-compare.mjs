// Compare a TAS run with a human record read off a video's speedometer (one km/h reading per second of race time).
// Both speed traces are integrated into distance; the human's is scaled so both cover the same race distance.
// For each checkpoint segment (tas-advance.mjs plan 'checkpoints') it prints how long each run takes and how much we lose.
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-human-compare.mjs \
//       --inputs runs/seg-pass/chain-12.frames.json --human runs/ref-video/xun-speed.json
// The human file: { "label", "laps": [lap seconds...], "start": race seconds of the first reading, "kmh": [one per second] }, and optionally
// "fine": { "start", "step", "kmh" }: denser readings (tools/tas-video-frames.mjs) that replace the 1-s ones inside their range.
// --seconds-per-segment 60: print only humanSeconds() as the comma list kart-core's segment-pass takes (--segment-seconds).
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { checkpointCuts } from './tas-advance.mjs';

const FRAME_S = 0.016;

/**
 * Per checkpoint segment of `an` ({ cols: { kmh, section }, next, finishFrame }, as the search workers' analyze gives it):
 * { ours, human, lost } seconds and the lowest km/h of each; plus the totals. Segment k runs from checkpoint k to k + 1.
 */
export function humanLoss(an, human, gates) {
  const { kmh } = an.cols, n = an.finishFrame;
  const ours = new Float64Array(n + 1);
  for (let f = 0; f < n; f++) ours[f + 1] = ours[f] + kmh[f] / 3.6 * FRAME_S;
  const finish = human.laps.reduce((s, x) => s + x, 0);
  const fine = human.fine, fineEnd = fine ? fine.start + fine.step * (fine.kmh.length - 1) : -1;
  const hk = t => {
    if (fine && t >= fine.start && t <= fineEnd) { const i = (t - fine.start) / fine.step, k = Math.min(Math.floor(i), fine.kmh.length - 2); return fine.kmh[k] + (fine.kmh[k + 1] - fine.kmh[k]) * (i - k); }
    if (fine && t < fine.start) return fine.kmh[0] * t / fine.start;
    const i = t - human.start; if (i < 0) return 0; const k = Math.floor(i); if (k >= human.kmh.length - 1) return human.kmh.at(-1); return human.kmh[k] + (human.kmh[k + 1] - human.kmh[k]) * (i - k); };
  const step = 0.01, hd = [0];
  for (let t = 0; t < finish; t += step) hd.push(hd.at(-1) + hk(t + step / 2) / 3.6 * step);
  const scale = ours[n] / hd.at(-1);
  const humanTimeAt = d => { const want = d / scale; let lo = 0, hi = hd.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (hd[m] < want) lo = m + 1; else hi = m; } return lo * step; };
  const bounds = [0, ...checkpointCuts(an, gates).map(c => c.frame), n];
  const segments = [];
  for (let k = 0, prevH = 0; k < bounds.length - 1; k++) {
    const f0 = bounds[k], f1 = bounds[k + 1], h1 = k === bounds.length - 2 ? finish : humanTimeAt(ours[f1]);
    let minOurs = Infinity; for (let f = f0; f < f1; f++) minOurs = Math.min(minOurs, kmh[f]);
    let minHuman = Infinity; for (let t = prevH; t < h1; t += 0.1) minHuman = Math.min(minHuman, hk(t));
    segments.push({ ours: (f1 - f0) * FRAME_S, human: h1 - prevH, lost: (f1 - f0) * FRAME_S - (h1 - prevH), minOurs, minHuman });
    prevH = h1;
  }
  return { segments, ours: n * FRAME_S, human: finish, scale, metres: ours[n] };
}

/** Seconds per segment for an overnight pass: the same total as `seconds` x segments, a quarter spread evenly, the rest by the loss. */
export function humanSeconds(an, human, gates, seconds) {
  const lost = humanLoss(an, human, gates).segments.map(s => Math.max(0, s.lost));
  const total = seconds * lost.length, even = total / 4 / lost.length, sum = lost.reduce((x, y) => x + y, 0) || 1;
  return lost.map(l => Math.round(even + total * 3 / 4 * l / sum));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { TasSession, trackMap } = await import('./tas-session.mjs');
  const { routeNext } = await import('./tas-gates.mjs');
  const out = line => process.stdout.write(`${line}\n`);
  const { values: a } = parseArgs({ options: {
    track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
    inputs: { type: 'string' }, human: { type: 'string' }, 'seconds-per-segment': { type: 'string' },
  } });
  const session = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs: JSON.parse(fs.readFileSync(a.inputs, 'utf8')) });
  const human = JSON.parse(fs.readFileSync(a.human, 'utf8'));
  const an = { cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated };
  const gates = trackMap(session.race.world).checkpoints.gates;
  if (a['seconds-per-segment']) { out(humanSeconds(an, human, gates, Number(a['seconds-per-segment'])).join(',')); process.exit(0); }
  const r = humanLoss(an, human, gates);
  const { lap, state, slide, collisions } = session.cols, n = session.finishFrame, lapFrame = lap.findIndex(l => l >= 2);
  out(`ours ${r.ours.toFixed(3)} s, ${r.metres.toFixed(0)} m by speedometer; human ${human.label} ${r.human.toFixed(2)} s, distance scale ${r.scale.toFixed(3)}`);
  out(`lap 1: ours ${(lapFrame * FRAME_S).toFixed(2)} s, human ${human.laps[0].toFixed(2)} s; lap 2: ours ${((n - lapFrame) * FRAME_S).toFixed(2)} s, human ${human.laps[1].toFixed(2)} s`);
  let nitroF = 0, slideF = 0;
  for (let f = 0; f < n; f++) { if (state[f] === 3 || state[f] === 4 || state[f] === 10) nitroF++; if (slide[f]) slideF++; }
  out(`ours: nitro ${(nitroF * FRAME_S).toFixed(1)} s, sliding ${(slideF * FRAME_S).toFixed(1)} s, collisions ${collisions[n - 1]}, mean ${(r.metres / r.ours * 3.6).toFixed(1)} km/h vs human ${(r.metres / r.human * 3.6).toFixed(1)} km/h`);
  out('segment  ours_s  human_s  lost_s  ours_min  human_min   at its end: ours_s  human_s  behind_s');
  let atOurs = 0, atHuman = 0;
  r.segments.forEach((s, k) => {
    atOurs += s.ours; atHuman += s.human;
    out(`${String(k).padStart(7)} ${s.ours.toFixed(2).padStart(7)} ${s.human.toFixed(2).padStart(8)} ${s.lost.toFixed(2).padStart(7)} ${s.minOurs.toFixed(0).padStart(9)} ${s.minHuman.toFixed(0).padStart(10)}   ${atOurs.toFixed(3).padStart(18)} ${atHuman.toFixed(3).padStart(8)} ${(atOurs - atHuman).toFixed(3).padStart(9)}`);
  });
}
