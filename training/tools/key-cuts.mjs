// Where a key file crosses the checkpoint gates and when it is inside given route-section ranges, as one JSON line on stdout: the brute force's resume script
// (tools/bruteforce-resume-kt.mjs) turns it into the --from / --to frames of the start step and of the corner steps.
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/key-cuts.mjs <keys.frames.json> --tas . [--sections 90-100,119-126]
// {"finish":7280,"gates":[{"n":1,"gate":5,"frame":190,"nitro":0.15},...] (nitro = slots + gauge at the crossing),"visits":[{"range":"90-100","enter":1900,"leave":2120},...]}
// A visit is one stretch of frames whose route section lies inside the range (sorted by enter; a lap is one visit).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values: a, positionals: files } = parseArgs({ allowPositionals: true, options: {
  tas: { type: 'string', default: '.' }, track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' },
  sections: { type: 'string', default: '90-100,119-126' },
} });
const load = name => import(pathToFileURL(path.resolve(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');

const raw = JSON.parse(fs.readFileSync(files[0], 'utf8'));
const inputs = validateInputs(Array.isArray(raw) ? raw : raw.frames ?? raw.inputs);
const session = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: 2, inputs });
const gates = checkpointCuts({ cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated }, trackMap(session.race.world).checkpoints.gates);
const last = session.finishFrame ?? session.simulated, section = session.cols.section, visits = [];
for (const range of a.sections.split(',').filter(Boolean)) {
  const [lo, hi] = range.split('-').map(Number);
  for (let f = 0, enter = -1; f <= last + 1; f++) {
    const inside = f <= last && section[f] >= lo && section[f] <= hi;
    if (inside && enter < 0) enter = f;
    if (!inside && enter >= 0) { visits.push({ range, enter, leave: f }); enter = -1; }
  }
}
visits.sort((x, y) => x.enter - y.enter);
process.stdout.write(`${JSON.stringify({ finish: session.finishFrame, gates: gates.map((g, i) => ({ n: i + 1, gate: g.gate, frame: g.frame,
  nitro: Number((session.cols.slots[g.frame] + session.cols.gauge[g.frame]).toFixed(3)) })), visits })}\n`);
