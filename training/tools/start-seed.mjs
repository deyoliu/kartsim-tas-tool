// A whole race from a start template (TAS repo tools/tas-start-templates.json): the template's keys from GO, then the hand-off AI drives to the
// finish (its argmax and --samples draws); the fastest legal finish is written to --out. The brute-force resume (bruteforce-resume-kt.mjs)
// seeds its start step with these races, so the segment pass can polish the route after a swing start instead of the old keys, which never
// follow a changed start (docs/kt-repress.md, "The ACRL start transplanted onto desert").
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/start-seed.mjs
//       --template desert-two-swing-1[--templates tools/tas-start-templates.json] [--policy runs/ai/desert_R01.kt-116480.policy.json] [--samples 6] --out seed.frames.json
// Prints one JSON line: { template, finish, walls, fire (first nitro frame), gates: [{ n, frame, nitro }], drive (argmax or sample n) } or { error }.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values: a } = parseArgs({ options: {
  tas: { type: 'string', default: '.' }, templates: { type: 'string', default: 'tools/tas-start-templates.json' }, template: { type: 'string' },
  policy: { type: 'string', default: 'runs/ai/desert_R01.kt-116480.policy.json' }, samples: { type: 'string', default: '6' }, out: { type: 'string' },
  keys: { type: 'string' }, until: { type: 'string' },
} });
const load = name => import(pathToFileURL(path.resolve(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');
const { loadPolicy, drive } = await load('tas-ai-driver.mjs');

// --keys <file> --until <frame>: the head is the first frames of a key file instead of a template (the resume's start step hands the
// stretch a pass searched to the AI this way: the keys after the stretch need not finish)
const t = a.keys ? { name: path.basename(a.keys), track: 'desert_R01', vehicle: 1587, keys: JSON.parse(fs.readFileSync(a.keys, 'utf8')).slice(0, Number(a.until)) }
  : JSON.parse(fs.readFileSync(path.resolve(a.tas, a.templates), 'utf8')).templates.find(x => x.name === a.template);
if (!t) { process.stdout.write(`${JSON.stringify({ error: `no template ${a.template}` })}\n`); process.exit(1); }
const head = validateInputs(t.keys), policy = loadPolicy(path.resolve(a.tas, a.policy));
const s = await TasSession.create({ track: t.track, vehicle: t.vehicle, laps: 2, inputs: head, snapEvery: 16 });
const nitroOn = st => st === 3 || st === 4 || st === 10;
const races = [];
for (const sample of [null, ...Array.from({ length: Number(a.samples) }, (_, i) => i + 1)]) {
  s.setInputs(head);
  const snap = Math.max(...[...s.snaps.keys()].filter(f => f <= head.length));
  s.race.restore(s.snaps.get(snap));
  for (let f = snap; f < head.length; f++) s.race.step(head[f]);
  const keys = [...head, ...drive(s.race, policy, 20000, sample).keys];
  s.setInputs(keys);
  if (s.finishFrame === null || s.firstIllegal) continue;
  const c = s.cols, cuts = checkpointCuts({ cols: c, next: routeNext(s.race.world), finishFrame: s.finishFrame, simulated: s.simulated }, trackMap(s.race.world).checkpoints.gates);
  let fire = 1; while (fire < s.finishFrame && !nitroOn(c.state[fire])) fire++;
  races.push({ keys: keys.slice(0, s.finishFrame), finish: s.finishFrame, walls: c.collisions[s.finishFrame], fire, drive: sample ?? 'argmax',
    gates: cuts.slice(0, 6).map((x, i) => ({ n: i + 1, frame: x.frame, nitro: Number((c.slots[x.frame] + c.gauge[x.frame]).toFixed(3)) })) });
}
races.sort((x, y) => x.finish - y.finish);
// A race counts only if a fresh session replays it from GO to the same finish: the drives above run from a restored snapshot, and in the
// 2026-12-07 trial 3 of 7 seeds finished here but not from GO (the segment pass then refused them: its input must finish legally).
let chosen = null;
for (const r of races) {
  const fresh = await TasSession.create({ track: t.track, vehicle: t.vehicle, laps: 2, inputs: r.keys });
  if (fresh.finishFrame === r.finish && !fresh.firstIllegal) { chosen = r; break; }
  r.fromGo = fresh.finishFrame;
}
if (!chosen) { process.stdout.write(`${JSON.stringify({ template: t.name, error: 'no race that finishes from GO', finishes: races.map(r => [r.finish, r.fromGo]) })}\n`); process.exit(1); }
if (a.out) fs.writeFileSync(a.out, JSON.stringify(chosen.keys));
const { keys, ...best } = chosen;
process.stdout.write(`${JSON.stringify({ template: t.name, finishes: races.map(r => r.finish), ...best })}\n`);
