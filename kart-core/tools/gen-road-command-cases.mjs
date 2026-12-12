// Reference cases for the Rust road surface commands (issue #37): KartSim's own applyRoadSurfaceConsumers (driving/road-consumers.ts) run on
// made-up kart states and road tags, with the road action and motion mode requests it makes (motion-state.ts beginRoadAction,
// rail-transitions.ts requestVehicleMotionMode). bin/road-command-check runs the same cases through Rust and compares every number by its bits.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/gen-road-command-cases.mjs [--n 20000] [--seed 1] --out <cases.jsonl>
// A line is {tag, in: [...], out: [...]}, numbers as 16 hex digits of their f64 bits. in: seconds, position, velocity, auxiliary direction (3 each), force,
// scratch v0..v4 (3 each), roadCooldown, physicsState, stateRemainingMs, motionMode, railReturnTimer, boostTime. out: velocity, force, scratch v0..v4, then the
// six scalars again. The tags are the game's own shapes (BH 0.5 900,146,131, MZ 0.4 757,354,0, BS8.5, JM2.6/0.4, JM1.9, DJ0/50/31) and mutations of them.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const driving = file => import(pathToFileURL(path.resolve(here, '../../external/KartSim/client/src/driving', file)).href);
const { applyRoadSurfaceConsumers } = await driving('road-consumers.ts');
const { beginRoadAction } = await driving('motion-state.ts');
const { requestVehicleMotionMode } = await driving('rail-transitions.ts');

const { values: opt } = parseArgs({ options: { n: { type: 'string', default: '20000' }, seed: { type: 'string', default: '1' }, out: { type: 'string' } } });
let s = Number(opt.seed) >>> 0;
const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
const pick = list => list[Math.floor(rnd() * list.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

const f64 = new Float64Array(1), bits = new BigUint64Array(f64.buffer);
const hex = x => { f64[0] = x; return bits[0].toString(16).padStart(16, '0'); };
const real = () => rnd() < 0.08 ? pick([0, -0, 1, -1]) : Math.fround((rnd() - 0.5) * 2 * 10 ** (rnd() * 4 - 1));

const digit = () => int(0, 9);
const number = () => pick([`${int(0, 999)}`, `${int(-99, 99)}`, `${int(0, 99)}.${digit()}`, `${digit()}.${digit()}${digit()}`, `-${int(0, 60)}`]);
const TEMPLATES = [
  () => `BH ${digit()}.${digit()} ${int(0, 999)},${int(0, 999)},${int(0, 999)}`,
  () => `BH ${digit()}.${digit()} ${int(0, 99)},${int(0, 99)},${int(0, 99)}`,
  () => `MZ ${digit()}.${digit()} ${int(0, 999)},${int(0, 999)},${int(0, 999)}`,
  () => `MZ ${digit()}.${digit()} ${int(0, 99)},${int(0, 99)},${int(0, 9)}`,
  () => `BS${digit()}.${digit()}`,
  () => `BS${digit()}.${digit()}${digit()}`,
  () => `JM${digit()}.${digit()}/${digit()}.${digit()}`,
  () => `JM${digit()}.${digit()}`,
  () => `JM${digit()}.${digit()}${digit()}`,
  () => `DJ${number()}/${number()}/${number()}`,
  () => `DJ${number()}/${number()}`,
  () => pick(['', 'bcharge', 'dirt', '점프', 'JM', 'DJ', 'BH', 'MZ', 'BS', 'MR', 'HW']),
];
const ALPHABET = '0123456789./ ,-+eEBHMZSJD';
function tag() {
  let t = pick(TEMPLATES)();
  if (rnd() < 0.4) for (let k = int(1, 3); k > 0; k--) {
    const at = int(0, Math.max(0, t.length - 1)), c = pick(ALPHABET);
    t = pick([() => t.slice(0, at) + c + t.slice(at + 1), () => t.slice(0, at) + c + t.slice(at), () => t.slice(0, at) + t.slice(at + 1)])();
  }
  return t;
}

const vec = a => ({ x: a[0], y: a[1], z: a[2] });
const lines = [];
for (let i = 0; i < Number(opt.n); i++) {
  const c = {
    tag: tag(), seconds: pick([0.0020000000949949026, Math.fround(0.0005), Math.fround(0.0000001), 0.002]),
    pos: [real(), real(), real()], vel: [real(), real(), real()], aux: [real(), real(), real()], force: [real(), real(), real()],
    scratch: Array.from({ length: 5 }, () => [real(), real(), real()]),
    roadCooldown: pick([0, 0, 62, Math.fround(0.30000001192092896), real(), Math.fround(0.0015)]), physicsState: pick([0, 0, 1, 2, 3, 13, 14, 15, 16, 18, int(0, 20)]),
    stateRemainingMs: pick([0, 0, 1000, 3000, 16, int(0, 5000)]), motionMode: pick([0, 0, 0, 1, 4, 5, 6]), railReturnTimer: real(), boostTime: real(),
  };
  const ctx = {
    wheels: { roadDescriptor: { road: { attributes: [{ name: 'surface', value: c.tag }] } }, auxiliaryDirection: vec(c.aux) },
    body: { position: vec(c.pos), linearVelocity: vec(c.vel), up: { x: 0, y: 1, z: 0 } },
    scratch: Object.fromEntries(c.scratch.map((v, k) => [`v${k}`, vec(v)])),
    runtime: { roadCooldown: c.roadCooldown, physicsState: c.physicsState, stateRemainingMs: c.stateRemainingMs, motionMode: c.motionMode, railReturnTimer: c.railReturnTimer },
    state: { boostTime: c.boostTime },
    setRoadActionState(state, milliseconds) { beginRoadAction(ctx, state, milliseconds); },
    requestMotionMode(lift, mode) { requestVehicleMotionMode(ctx, lift, mode); },
  };
  const force = vec(c.force);
  const flat = o => [o.x, o.y, o.z];
  const scalars = () => [ctx.runtime.roadCooldown, ctx.runtime.physicsState, ctx.runtime.stateRemainingMs, ctx.runtime.motionMode, ctx.runtime.railReturnTimer, ctx.state.boostTime];
  const input = [c.seconds, ...c.pos, ...c.vel, ...c.aux, ...c.force, ...c.scratch.flat(), ...scalars()];
  applyRoadSurfaceConsumers(ctx, c.seconds, force);
  const output = [...flat(ctx.body.linearVelocity), ...flat(force), ...[0, 1, 2, 3, 4].flatMap(k => flat(ctx.scratch[`v${k}`])), ...scalars()];
  lines.push(JSON.stringify({ tag: c.tag, in: input.map(hex), out: output.map(hex) }));
}
fs.writeFileSync(opt.out, `${lines.join('\n')}\n`);
process.stdout.write(`${lines.length} cases to ${opt.out}\n`);
