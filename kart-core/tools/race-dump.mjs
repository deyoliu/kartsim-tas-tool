// Golden data for whole races of the Rust physics core (issue #8 P2c): KartSim's race state at GO, then for every
// frame of a key file the keys and the SHA-256 of the whole race state after that frame (race-state.mjs stateHash).
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/race-dump.mjs \
//     --track desert_R01 (--keys runs/demo/desert-117344.frames.json | --random <seed>) [--full 4000-4010] [--vehicle 1493] [--laps 3]
// (--vehicle, default 1587: the kart must have tools/kart-visual/<id>.json; another kart's dump gets a -kart<id> suffix)
// (--mid <section> [--speed m/s] [--slots n]: a practice start instead of GO, see below)
// Writes kart-core/data/race/<track>-<keys>.jsonl (gitignored): the constants and the GO state, one line per frame
// {frame, keys, hash}, and a last line {end: {frames, done, reason}}. --full adds the whole state to those frames' lines.
// On a track with moving obstacles (issue #34) the state also holds `obstacles` (race-state.mjs obstacleSnapshotter, in Rust's serde shape) and a line
// adds kartHash (the state without it), obstacleHash (the animators' triangles), and for coverage `touched` (the kart touched an obstacle this frame) and
// `surface` (animators in the surface) and `press` (the kart's pressState), so race-check can tell the kart, the obstacle state and the triangles apart and count the frames that mattered.
// The path is the TAS one (race-core step: keyboard-env pressKeys, then frame) from keyboard-env reset(0).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const { values: opt } = parseArgs({ options: {
  track: { type: 'string', default: 'desert_R01' }, keys: { type: 'string' }, random: { type: 'string' }, full: { type: 'string' }, vehicle: { type: 'string' },
  laps: { type: 'string' }, mid: { type: 'string' }, speed: { type: 'string' }, slots: { type: 'string' }, idle: { type: 'string' }, forward: { type: 'string' },
} });
const { openRace } = await import('../../tools/race-core.mjs');
const { raceSnapshotter, json, stateHash } = await import('./race-state.mjs');
const { kartVisual } = await import('../../tools/kart-visual.mjs');
const vehicle = Number(opt.vehicle ?? 1587);
const race = await openRace({ track: opt.track, vehicle, laps: Number(opt.laps ?? 2) });
const v = race.base.vehicle;
const snap = raceSnapshotter(race);
/** The race state with the moving obstacles' state under `obstacles` while they run (issue #34); a track without them dumps what it always did. */
const withObstacles = state => { const o = snap.obstacles(); return o ? { ...state, obstacles: o } : state; };

function randomKeys(seed, frames) {
  let s = seed >>> 0;
  const rnd = n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
  const out = [];
  while (out.length < frames) {
    const a = [rnd(4), rnd(5) ? 1 : rnd(3), rnd(3), rnd(3), rnd(3), rnd(6) ? 0 : 1];
    for (let k = 2 + rnd(16); k > 0; k--) out.push(a);
  }
  return out.slice(0, frames);
}
const keys = opt.idle !== undefined ? Array.from({ length: Number(opt.idle) }, () => [0, 0, 0, 0, 0, 0]) // --idle <frames>: no key held
  : opt.forward !== undefined ? Array.from({ length: Number(opt.forward) }, () => [0, 1, 0, 0, 0, 0]) // --forward <frames>: only up held
  : opt.random !== undefined ? randomKeys(Number(opt.random), 3000)
  : (j => Array.isArray(j) ? j : j.frames ?? j.inputs)(JSON.parse(fs.readFileSync(path.resolve(root, opt.keys ?? 'runs/demo/desert-117344.frames.json'), 'utf8')));
const name = (opt.idle !== undefined ? `idle${opt.idle}` : opt.forward !== undefined ? `forward${opt.forward}` : opt.random !== undefined ? `random${opt.random}` : path.basename(opt.keys ?? 'desert-117344.frames.json', '.frames.json'))
  + (opt.mid !== undefined ? `-mid${opt.mid}` : '')
  + (vehicle === 1587 ? '' : `-kart${vehicle}`);
const [from, to] = opt.full ? opt.full.split('-').map(Number) : [Infinity, -Infinity];

// --mid <route section> [--speed <m/s>] [--slots <0-2>]: a practice start (keyboard-env placeMidCourse: the kart on that section's first frame, lap 1, going that
// fast with that many nitro slots filled, no countdown) instead of GO; the dump head holds `mid` for race-check, which builds the same start itself.
let mid = null;
if (opt.mid !== undefined) {
  const env = race.env, w = race.base.world, section = Number(opt.mid);
  const order = []; let at = 0, k = w.data.firstSection; // lap 1 in route order without the start's own section, as placeMidCourse's `lap1`
  do { order.push([k, at]); at += w.sections[k].length; k = w.sections[k].outgoing[0].section; } while (k !== w.data.firstSection);
  const lap1 = order.filter(([k]) => k !== w.data.lastSection), index = lap1.findIndex(([k]) => k === section);
  if (index < 0) throw new Error(`section ${section} is not a practice start (lap 1 sections: ${lap1.map(([k]) => k).join(' ')})`);
  const slots = Number(opt.slots ?? 0), fast = Number(opt.speed ?? 0) * 3.6 / 250;
  env.midStart = 1; env.demoStart = 0;
  env.draws = [0, (index + 0.5) / lap1.length, fast, (slots + 0.5) / 3]; // the rolls reset() takes: the start kind, the section, the speed, the slots
  race.env.reset(0);
  mid = { section, completed: lap1[index][1], speed: fast * 250 / 3.6, slots };
} else race.env.reset(0);
const visual = kartVisual(race.base.config.vehicleId);
const lines = [json({
  vehicle: race.base.config.vehicleId, tuning: v.tuning, collisionShape: v.collisionShape, descriptors: snap.descriptorCount, laps: race.base.config.laps, ...(mid ? { mid } : {}),
  visual: { transformTime: visual.transformTime, autoChargeLowSpeed: visual.autoChargeLowSpeed, isTransformAutoCharge: visual.isTransformAutoCharge, clipMs: visual.clipMs },
  start: withObstacles(snap.state()),
})];
let frame = 0;
for (; frame < keys.length && !race.base.done; frame++) {
  const k = [...keys[frame]];
  while (k.length < 6) k.push(0);
  race.step(k);
  const kart = snap.state(), state = withObstacles(kart);
  // With obstacles, hash covers everything; kartHash is the kart side alone and obstacleHash the triangles the animators hold (tools/tas-obstacle-hash.mjs).
  lines.push(json({ frame, keys: k, hash: stateHash(state), ...(state.obstacles ? { kartHash: stateHash(kart), obstacleHash: snap.triangleHash(), touched: state.obstacles.touched, surface: state.obstacles.surface?.length ?? 0, press: kart.vehicle.runtime.pressState } : {}),
    ...(frame >= from && frame <= to ? { state } : {}) }));
}
lines.push(json({ end: { frames: frame, done: race.base.done, reason: race.base.reason } }));
const out = path.join(root, 'kart-core/data/race', `${opt.track}-${name}.jsonl`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, lines.join('\n') + '\n');
process.stdout.write(`${frame} frames (done ${race.base.done}) -> ${out}\n`);
