// tools/fast-track-query.mjs must not change a single bit of the simulation: every demo key file,
// the village reference keys and seeded random keys are raced with KartSim's own queryBest and with
// the fast one, and each frame's observation, reward, kart position and velocity are hashed and
// compared. Run (also by tests/test_env.py):
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tests/fast-query.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { openRace } = await import('../tools/race-core.mjs');
const { setFastQuery } = await import('../tools/fast-track-query.mjs');
const { StaticTrackSurface } = await import(pathToFileURL(path.join(root, 'external/KartSim/client/src/world/static-track-surface.ts')).href);

const demoDir = path.join(root, 'runs/demo');
const keyFile = f => JSON.parse(fs.readFileSync(path.join(demoDir, f), 'utf8'));
const demos = fs.readdirSync(demoDir).filter(f => f.endsWith('.frames.json'));

/** Seeded random keys: each combo held 2-17 frames, throttle mostly held. */
function randomKeys(seed, frames) {
  let s = seed >>> 0;
  const rnd = n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
  const out = [];
  while (out.length < frames) {
    const a = [rnd(4), rnd(5) ? 1 : rnd(3), rnd(3), rnd(3), rnd(3)];
    for (let k = 2 + rnd(16); k > 0; k--) out.push(a);
  }
  return out.slice(0, frames);
}

/** One 32-bit hash per frame of the race's env.step path. */
function frameHashes(race, keys) {
  const hashes = [];
  const buf = new Float64Array(1), u32 = new Uint32Array(buf.buffer);
  const step = race.env.step.bind(race.env);
  const body = race.base.vehicle.body;
  race.env.step = a => {
    const r = step(a);
    let h = 2166136261;
    const mix = x => { buf[0] = x; h = Math.imul(h ^ u32[0], 16777619); h = Math.imul(h ^ u32[1], 16777619); };
    for (const x of r.observation) mix(x);
    mix(r.reward); mix(r.done ? 1 : 0);
    for (const v of [body.position, body.linearVelocity]) { mix(v.x); mix(v.y); mix(v.z); }
    hashes.push(h >>> 0);
    return r;
  };
  try { return { result: race.raceStep(keys), hashes }; } finally { race.env.step = step; }
}

function assertSame(race, keys, label) {
  setFastQuery(false);
  const slow = frameHashes(race, keys);
  setFastQuery(true);
  const fast = frameHashes(race, keys);
  const diverged = slow.hashes.findIndex((h, i) => h !== fast.hashes[i]);
  assert.equal(diverged, -1, `${label}: first different frame ${diverged}`);
  assert.equal(fast.hashes.length, slow.hashes.length, label);
  assert.deepEqual(fast.result, slow.result, label);
  return slow;
}

const races = new Map();
const raceOn = async track => races.get(track) ?? races.set(track, await openRace({ track, vehicle: 1587, laps: 2 })).get(track);

test('the race uses the patched class (same module instance)', async () => {
  const race = await raceOn('desert_R01');
  assert.ok(race.base.world.surface instanceof StaticTrackSurface);
  let calls = 0;
  const fast = StaticTrackSurface.prototype.queryBest;
  StaticTrackSurface.prototype.queryBest = function (...a) { calls++; return fast.apply(this, a); };
  try { race.raceStep(randomKeys(1, 30)); } finally { StaticTrackSurface.prototype.queryBest = fast; }
  assert.ok(calls > 0);
});

for (const f of demos) {
  const track = f.includes('desert') ? 'desert_R01' : 'village_R01'; // ref and own are village runs
  test(`${track} ${f}: every frame identical`, async () => {
    const { result } = assertSame(await raceOn(track), keyFile(f), `${track} ${f}`);
    if (f === 'ref.frames.json') assert.equal(result.frames * 16, 92320); // the reference keys still reproduce 1:32.320
  });
}

for (const track of ['desert_R01', 'village_R01', 'ice_R01', 'forest_R02']) {
  test(`${track} random keys: every frame identical`, async () => {
    const race = await raceOn(track);
    for (const seed of [7, 8]) assertSame(race, randomKeys(seed, 3000), `${track} seed ${seed}`);
  });
}
