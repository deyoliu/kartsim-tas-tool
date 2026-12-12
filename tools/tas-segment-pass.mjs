// #9: one checkpoint-by-checkpoint pass (tools/tas-advance.mjs plan 'checkpoints', the AI driving on after each kept
// segment) per setting, from the same keys, to compare settings by the pass's final finish.
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs tools/tas-segment-pass.mjs \
//       --inputs runs/demo/desert-117344.frames.json --seconds 15 --workers 11 --nitro 0,0.5,0.9 [--lookahead 0] [--from 1800] [--to 2400]
//       [--to-gate 2: the frame of the 2nd checkpoint gate as --to] [--swing false] [--corner false] [--link false] [--wall-free 90-100,119-126]
// --wall-free: route sections where a candidate may not touch a wall (tas-bruteforce.mjs wallFree; the starting keys are exempt)
// --out: { start, results: [{ ..., inputs (the pass's whole race), stretchInputs (the stitched keys after the last window, which may not finish) }] }
// --human <speed.json> (tools/tas-human-compare.mjs): the same total seconds, a quarter spread evenly and the rest by the
// seconds each segment loses to the human record.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { TasSession, trackMap } from './tas-session.mjs';
import { startAdvance, checkpointCuts } from './tas-advance.mjs';
import { humanSeconds } from './tas-human-compare.mjs';
import { routeNext } from './tas-gates.mjs';

const out = line => process.stdout.write(`${line}\n`); // the bootstrap mutes console.log
const { values: a } = parseArgs({ options: {
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  inputs: { type: 'string' }, seconds: { type: 'string', default: '15' }, workers: { type: 'string', default: '4' },
  nitro: { type: 'string', default: '0' }, lookahead: { type: 'string', default: '0' }, to: { type: 'string' }, seed: { type: 'string', default: '1' },
  policy: { type: 'string' }, out: { type: 'string' }, human: { type: 'string' },
  from: { type: 'string' }, 'to-gate': { type: 'string' }, swing: { type: 'string' }, corner: { type: 'string' }, link: { type: 'string' }, 'wall-free': { type: 'string' },
} });
const inputs = JSON.parse(fs.readFileSync(a.inputs, 'utf8'));
const race = { track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps) };
const session = await TasSession.create({ ...race, inputs, snapEvery: 60 });
const checkpoints = trackMap(session.race.world).checkpoints.gates;
let toFrame = a.to ? Number(a.to) : undefined;
if (a['to-gate']) { // the frame at which the keys cross the n-th checkpoint gate (1-based)
  const cut = checkpointCuts({ cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated }, checkpoints)[Number(a['to-gate']) - 1];
  if (!cut) throw new Error(`no checkpoint gate ${a['to-gate']}`);
  toFrame = cut.frame;
}
const wallFree = a['wall-free'] ? a['wall-free'].split(',').map(r => r.split('-').map(Number)) : undefined;
const policy = a.policy ?? path.resolve(`runs/ai/${a.track}.policy.json`);
out(`${a.track}: start finish ${session.finishFrame} (${(session.finishFrame * 0.016).toFixed(3)} s), policy ${fs.existsSync(policy) ? policy : 'none'}`);
let segmentSeconds;
if (a.human) {
  const an = { cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated };
  segmentSeconds = humanSeconds(an, JSON.parse(fs.readFileSync(a.human, 'utf8')), checkpoints, Number(a.seconds));
  out(`seconds by segment (by the loss to the human): ${segmentSeconds.join(',')}`);
}
const results = [];
for (const nitro of a.nitro.split(',').map(Number)) {
  const params = { plan: 'checkpoints', checkpoints, seconds: Number(a.seconds), workers: Number(a.workers), nitroValue: nitro,
    lookahead: Number(a.lookahead), seed: Number(a.seed), ...(segmentSeconds ? { segmentSeconds } : {}), ...(toFrame !== undefined ? { to: toFrame } : {}), ...(a.from ? { from: Number(a.from) } : {}),
    ...(a.swing ? { swing: a.swing === 'true' } : {}), ...(a.corner ? { corner: a.corner === 'true' } : {}), ...(a.link ? { link: a.link === 'true' } : {}), ...(wallFree ? { wallFree } : {}), ...(fs.existsSync(policy) ? { policy } : {}) };
  // the stitched keys after the last window: with --to the pass ends on its fastest whole race, which is the input when the keys after the
  // stretch no longer finish (old keys moved in time leave the road), so the stretch's own gain is only in these
  let stretch = null;
  const run = startAdvance({ ...race, inputs, params }, m => {
    if (m.type === 'window' && m.inputs) stretch = m.inputs;
    if (m.type === 'window') out(`  [nitro ${nitro}] segment ${m.segment} ${m.from}-${m.to}: gate ${m.gainSeconds?.toFixed(3) ?? "-"} s, score ${m.scoreGain?.toFixed?.(3) ?? "-"}, lead ${m.lead?.toFixed(3) ?? "-"}${m.back ? " back" : ""}${m.seed ? `, seed ${m.seed}` : ""}, finish ${m.finishFrame ?? "-"}${m.error ? `, ${m.error}` : ''}`);
  });
  const r = await run.done;
  const row = { nitro, error: r.error, finishFrame: r.final?.finishFrame ?? null, secondsSaved: r.secondsSaved ?? null, collisions: r.final?.collisions,
    verify: r.verify?.match, undone: r.windows?.filter(w => w.undone).length, elapsed: Math.round(r.elapsed ?? 0) };
  results.push({ ...row, inputs: r.inputs, stretchInputs: stretch });
  out(`  [nitro ${nitro}] ${JSON.stringify(row)}`);
}
if (a.out) { fs.mkdirSync(path.dirname(a.out), { recursive: true }); fs.writeFileSync(a.out, JSON.stringify({ start: session.finishFrame, results })); }
