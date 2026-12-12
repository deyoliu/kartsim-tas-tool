// Golden data for the Rust obstacle scene (issue #34 phase 2): the moving obstacles of a track posed with no kart on the track, so nothing
// throttles. kart-core/src/bin/obstacle-check.rs replays the same times and compares line by line.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/obstacle-dump.mjs --track forest_R06 [--frames 3000] [--full A-B] [--out F]
// The times are the ones keyboard-env.mjs countdown() and frame() run the obstacles at: the scene is anchored at GO - 464 ms (start), then for
// every race clock time t = GO - 7000, GO - 6992 ... GO - 16, GO, GO + 16 ... the animators update (the game's updateWorldObstacles, over the
// previous pose) and then the scene renders. One line per time: {i, t, m, o, n}: the hash of every node's world matrix (f64 bits, scene order),
// the obstacleHash of the animators' triangles (tools/tas-obstacle-hash.mjs) and their count. --full A-B (line numbers) adds `x`: every node's matrix
// and each animator's clock, centre, radius and first triangle, for the lines A..B. Writes kart-core/data/obstacles/<track>.jsonl (gitignored).
// kart-ai-lab's bootstrap swallows console.log: process.stdout.write.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { obstacleHash } from './tas-obstacle-hash.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { values: opt } = parseArgs({ options: { track: { type: 'string' }, frames: { type: 'string', default: '3000' }, full: { type: 'string' }, out: { type: 'string' } } });
if (!opt.track) throw new Error('give --track');
const say = line => process.stdout.write(`${line}\n`);
const { updateWorldObstacles } = await import(pathToFileURL(path.join(root, 'external/KartSim/client/src/world/obstacle-lifecycle.ts')).href);
const { MovingObstacles, START_OBSTACLE_PHASE_MS } = await import('./moving-obstacles.mjs');
const { openRace } = await import('./race-core.mjs');
const { json } = await import('../kart-core/tools/race-state.mjs');

const race = await openRace({ track: opt.track, vehicle: 1587, laps: 2 });
race.env.reset(0);
const go = race.base.now; // the race clock at GO (the countdown's last coordinator run)
// A fresh MovingObstacles: env.obstacles ran the countdown just now and its animators keep that run's last normals (reset() leaves them).
const obstacles = MovingObstacles.of(race.base.track.movables ?? []);
if (!obstacles) { say(`${opt.track}: no moving obstacles the trainer simulates`); process.exit(0); }

const walk = (state, visit) => { visit(state); for (const child of state.children) walk(child, visit); };
const nodes = [];
for (const rootState of obstacles.roots) walk(rootState, state => nodes.push(state)); // scene order: roots in order, each depth first

const frames = Number(opt.frames);
const times = [go - 7000];
for (let t = go - 437 * 16; t < go; t += 16) times.push(t);
times.push(go);
for (let k = 1; k <= frames; k++) times.push(go + 16 * k);
const [fullFrom, fullTo] = opt.full ? opt.full.split('-').map(Number) : [Infinity, -Infinity];

const sha16 = f64 => crypto.createHash('sha256').update(Buffer.from(f64.buffer, f64.byteOffset, f64.byteLength)).digest('hex').slice(0, 16);
const matrixHash = () => { const f = new Float64Array(nodes.length * 16); nodes.forEach((s, i) => f.set(s.matrix, i * 16)); return sha16(f); };
/** obstacleHash with node:crypto (same bytes: a, b, c, normal, motion, velFactor per triangle as f64), which is fast enough for 3000 lines; checked against the original below. */
function fastHash(triangles) {
  const f = new Float64Array(triangles.length * 16);
  triangles.forEach((t, i) => f.set([t.a.x, t.a.y, t.a.z, t.b.x, t.b.y, t.b.z, t.c.x, t.c.y, t.c.z, t.normal.x, t.normal.y, t.normal.z, t.motion.x, t.motion.y, t.motion.z, t.velFactor], i * 16));
  return sha16(f);
}

const world = { data: {} }; // the animators only need the scene lookups that start() installs, and the world's pairing fields
obstacles.start(world, go - START_OBSTACLE_PHASE_MS);
const lines = [json({ track: opt.track, go, anchor: go - START_OBSTACLE_PHASE_MS, obstacles: obstacles.animators.length, nodes: nodes.length, frames: times.length })];
let checked = 0;
times.forEach((t, i) => {
  updateWorldObstacles(world, t, undefined);
  obstacles.render(t);
  const triangles = obstacles.triangles();
  const line = { i, t, m: matrixHash(), o: fastHash(triangles), n: triangles.length };
  if (i % 400 === 0) { if (line.o !== obstacleHash(triangles)) throw new Error(`fastHash differs from obstacleHash at line ${i}`); checked++; }
  if (i >= fullFrom && i <= fullTo) {
    line.x = { matrices: nodes.map(s => Array.from(s.matrix)),
      animators: obstacles.animators.map(a => [a.lastUpdateMs, a.center, a.radius, a.currentTriangles.length, a.currentTriangles[0] ? [a.currentTriangles[0].a, a.currentTriangles[0].b, a.currentTriangles[0].c, a.currentTriangles[0].normal, a.currentTriangles[0].motion] : null]) };
  }
  lines.push(json(line));
});
const out = path.resolve(opt.out ?? path.join(root, 'kart-core/data/obstacles', `${opt.track}.jsonl`));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, lines.join('\n') + '\n');
say(`${opt.track}: GO at ${go}, ${obstacles.animators.length} obstacles, ${nodes.length} nodes, ${times.length} times (${checked} lines checked against obstacleHash) -> ${out}`);
