// TAS tool tests: text format round trip, incremental re-simulation == full re-simulation from GO,
// bruteforce results legal and reproducible, export verified in a fresh race. Run (also by
// tests/test_tas.py):
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tests/tas.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { formatInputs, parseInputs } = await import('../tools/tas-text.mjs');
const { TasSession, COLUMNS, validateInputs, trackMap } = await import('../tools/tas-session.mjs');
const { Bruteforce, startBruteforce } = await import('../tools/tas-bruteforce.mjs');
const { gateCrossings, gatesCrossed, routeNext, nextCheckpoint } = await import('../tools/tas-gates.mjs');
const { pickCheckpoints, gateBends, MIN_COUNT, MAX_COUNT, MIN_GAP, MAX_GAP, STRAIGHT_BEND } = await import('../tools/tas-checkpoints.mjs');
const { normalizeGates, sameGates, toggleGate, moveGate, parseStored } = await import('../tools/tas-checkpoint-edit.mjs');
const { planWindow, corners, startAdvance } = await import('../tools/tas-advance.mjs');
const { exportRace } = await import('../tools/tas-export.mjs');
// The pinned kart-train policy's deterministic race from the AI board's countdown (issue #11), the trainer's own export of its
// checkpoint: 117.344 s, 7334 frames. It replaced the 120.208 s v10c race, which does not finish under the board's start.
const demo = JSON.parse(fs.readFileSync(path.join(root, 'runs/demo/desert-117344.frames.json'), 'utf8'));
const FINISH = 7334;

test('text format round-trips every demo frames.json', () => {
  const dir = path.join(root, 'runs/demo');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.frames.json'));
  assert.ok(files.length >= 3);
  for (const f of files) {
    const frames = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const parsed = parseInputs(formatInputs(frames, { track: 'desert_R01' }));
    assert.deepEqual(parsed.inputs, frames.map(x => x.length === 5 ? [...x, 0] : x), f); // files from before the down key have 5 values
    assert.equal(parsed.meta.track, 'desert_R01');
  }
});

test('text format: the documented examples, repress without a hold, trailing zero frames, errors', () => {
  const { inputs } = parseInputs('0.000-0.064 up\n0.032 repress up\n0.048-0.096 left\n0.080 repress ctrl\n# tas frames=10\n');
  assert.equal(inputs.length, 10);
  assert.deepEqual(inputs.slice(0, 7), [[0, 1, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0], [0, 2, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0], [1, 0, 0, 2, 0, 0], [0, 0, 0, 0, 0, 0]]);
  assert.equal(inputs[5][3], 2); // a repress line with no hold is a one-frame press
  const back = parseInputs(formatInputs(inputs));
  assert.deepEqual(back.inputs, inputs);
  assert.throws(() => parseInputs('0.010-0.100 up'), /第 1 行.*16 ms/);
  assert.throws(() => parseInputs('0.000-0.100 jump'), /沒有「jump」/);
  assert.throws(() => parseInputs('0.096-0.048 up'), /結束時間/);
  assert.throws(() => parseInputs('0.000 repress left'), /方向鍵/);
});

test('down key: text round trip, old 5-value frames padded, and it brakes the kart', { timeout: 300000 }, async () => {
  const { inputs } = parseInputs('0.000-4.000 up\n4.000-4.800 down\n');
  assert.deepEqual(inputs[250], [0, 0, 0, 0, 0, 1]);
  assert.match(formatInputs(inputs), /4\.000-4\.800 down/);
  assert.deepEqual(validateInputs([[0, 1, 0, 0, 0]]), [[0, 1, 0, 0, 0, 0]]);
  const coasting = await TasSession.create({ inputs: parseInputs('0.000-4.000 up\n# tas frames=300\n').inputs }); // while up is held the game ignores down (continuous-motion.ts)
  const braking = await TasSession.create({ inputs });
  const f = 299; // 0.8 s after the down key went down
  assert.equal(braking.cols.kmh[249], coasting.cols.kmh[249]);
  assert.ok(braking.cols.kmh[f] < coasting.cols.kmh[f] - 20, `down should brake the kart: ${braking.cols.kmh[f]} vs ${coasting.cols.kmh[f]} km/h coasting`);
});

const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

test('incremental re-simulation equals a full re-simulation from GO', { timeout: 600000 }, async () => {
  const session = await TasSession.create({ inputs: demo });
  assert.equal(session.finishFrame, FINISH);
  const rng = (() => { let s = 7; return () => ((s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 >>> 0) / 2 ** 32); })();
  const edits = [50, 1234, 3000, 3001, 5000, 6999, 7300, FINISH - 1, 60, 6000];
  let current = demo.map(f => f.slice());
  for (const at of edits) {
    const key = 1 + Math.floor(rng() * 4); // up, shift, ctrl, charger
    current = current.map(f => f.slice());
    for (let f = at; f < Math.min(current.length, at + 1 + Math.floor(rng() * 20)); f++) current[f][key] = (current[f][key] + 1) % 3;
    const from = session.setInputs(current);
    assert.equal(from, at, 'first changed frame');
    assert.ok(session.lastSim.from <= at && session.lastSim.from % 60 === 0, 'restored the newest snapshot at or before the edit');
    const incremental = Object.fromEntries(Object.keys(COLUMNS).map(k => [k, session.cols[k].slice(0, session.simulated + 1)]));
    const finish = session.finishFrame, simulated = session.simulated;
    session.snaps.clear(); session.simulated = 0; // forget everything: a full run from GO
    session.resimulate(0);
    assert.equal(session.lastSim.from, 0);
    assert.equal(session.finishFrame, finish, `finish after edit @${at}`);
    assert.equal(session.simulated, simulated);
    for (const k of Object.keys(COLUMNS)) assert.ok(same(incremental[k], session.cols[k].slice(0, session.simulated + 1)), `column ${k} after edit @${at}`);
    // and the real env.step path from GO agrees on the finish
    const check = session.raceFromGo();
    if (finish !== null) assert.deepEqual([check.finished, check.frames], [true, finish]); else assert.equal(check.finished, false);
  }
});

const demo6 = demo.map(f => f.length === 5 ? [...f, 0] : f);
const frameOf = (inputs, f) => JSON.stringify(inputs[f]);
const unchanged = (inputs, from, to) => { for (let f = from; f < Math.min(to, inputs.length); f++) if (frameOf(inputs, f) !== frameOf(demo6, f)) return false; return true; };

test('bruteforce on the finish: improvements are legal, stay in the window, reproduce from GO, collisions are only reported', { timeout: 600000 }, async () => {
  const params = { score: { at: 'finish' }, from: 6450, to: FINISH, seconds: 40, modifyCount: 2, maxShift: 6, seed: 11 };
  const search = await Bruteforce.create({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, params });
  const found = [];
  await search.run(m => { if (m.type === 'improvement') found.push(m); });
  assert.ok(found.length >= 1, 'at least one improvement in the last 884 frames');
  const fresh = await TasSession.create({ inputs: demo });
  for (const m of found) {
    assert.ok(m.frames < FINISH);
    assert.ok(m.changedFrom >= 6450 - 1, `edit starts inside the window (${m.changedFrom})`);
    assert.ok(unchanged(m.inputs, 0, 6450), 'frames before the window unchanged');
    fresh.setInputs(m.inputs);
    assert.equal(fresh.firstIllegal, null, 'passes race-core legality');
    assert.equal(fresh.finishFrame, m.frames);
    assert.equal(fresh.cols.collisions[m.frames], m.collisions, 'the reported collision count is the race\'s');
    const check = fresh.raceFromGo();
    assert.deepEqual([check.finished, check.frames], [true, m.frames]);
    assert.deepEqual(parseInputs(formatInputs(m.inputs)).inputs, m.inputs);
  }
});

test('the score point may lie after the modify range: keys after the range stay, the cost is measured at the score frame', { timeout: 600000 }, async () => {
  // Near the end: earlier windows rarely keep the whole race finishing (desert keys derail), so they find nothing.
  const params = { from: 7100, to: 7170, score: { at: 'frame', frame: 7250 }, maxEvals: 400, seed: 5 };
  const search = await Bruteforce.create({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, params });
  assert.equal(search.params.to, 7170, 'the range is not stretched to the score point');
  const found = [], done = [];
  await search.run(m => { if (m.type === 'improvement') found.push(m); if (m.type === 'done') done.push(m); });
  assert.ok(found.length >= 1, 'an improvement at frame 7250 inside frames 7100..7170');
  const fresh = await TasSession.create({ inputs: demo });
  const baseline = fresh.cols.progress[7250];
  for (const m of found) {
    assert.ok(unchanged(m.inputs, 0, 7099) && unchanged(m.inputs, 7170, m.inputs.length), 'only keys inside [from, to) move');
    fresh.setInputs(m.inputs);
    assert.equal(fresh.firstIllegal, null, 'legal to the finish');
    assert.ok(Math.abs(fresh.cols.progress[7250] + m.cost[0]) < 1e-2, `cost is minus the progress at frame 7250 (${fresh.cols.progress[7250]} vs ${m.cost[0]})`);
    assert.ok(fresh.cols.progress[7250] > baseline && m.gain > 0);
    assert.equal(fresh.cols.collisions[7250], m.collisions);
  }
  assert.ok(done[0].gain > 0 && done[0].collisions >= 0 && done[0].inputs.length === demo.length);
});

// Our checkpoints (issue #4): chosen from the route geometry only, per track, deterministic.
// bendLimit = the worst bend (deg of route turning within 30 m of the gate) the track allows at that count: desert has 13+
// gates with no straight at all near 4 km, so it is bounded by STRAIGHT_BEND; village has a ~560 m run of corners with
// no gate below 34 deg, so its limit is that (see docs/tas-design.md for the numbers).
for (const [track, bendLimit] of [['desert_R01', STRAIGHT_BEND], ['village_R01', 35]]) {
  test(`checkpoints of ${track}: 10-15 per lap, spread evenly, on straights, and a pure function of the route`, { timeout: 300000 }, async () => {
    const session = await TasSession.create({ track, inputs: [] });
    const sections = session.race.world.data.sections;
    const cp = pickCheckpoints(sections);
    const again = pickCheckpoints(sections.map(s => ({ frames: s.frames }))); // a fresh array: no memo, geometry only
    assert.deepEqual({ ...again, tries: undefined }, { ...cp, tries: undefined }, 'deterministic');
    assert.ok(cp.count >= MIN_COUNT && cp.count <= MAX_COUNT && cp.gates.length === cp.count, `count ${cp.count}`);
    assert.deepEqual(cp.gates, [...new Set(cp.gates)].sort((a, b) => a - b), 'unique gate indices in route order');
    assert.ok(cp.gates.every(g => Number.isInteger(g) && g >= 0 && g < sections.length));
    const ideal = cp.length / cp.count;
    assert.ok(Math.abs(cp.gaps.reduce((a, b) => a + b, 0) - cp.length) < 1e-6, 'the gaps close the lap');
    assert.ok(cp.gaps.every(g => g >= MIN_GAP * ideal - 1e-6 && g <= MAX_GAP * ideal + 1e-6), `gaps ${cp.gaps.map(Math.round)} within ${MIN_GAP}-${MAX_GAP} x ${Math.round(ideal)}`);
    const all = gateBends(sections).gates, median = all.map(g => g.bend).sort((a, b) => a - b)[all.length >> 1];
    assert.deepEqual(cp.bends, cp.gates.map(g => all[g].bend), 'the reported bends are the bends of the chosen gates');
    assert.ok(Math.max(...cp.bends) <= bendLimit, `worst checkpoint bend ${Math.max(...cp.bends).toFixed(1)} deg`);
    const sorted = [...cp.bends].sort((a, b) => a - b);
    assert.ok(sorted[sorted.length >> 1] < median / 2, `median checkpoint bend ${sorted[sorted.length >> 1].toFixed(1)} vs median gate bend ${median.toFixed(1)}`);
    assert.ok(cp.bends.filter(b => b <= STRAIGHT_BEND).length >= cp.count * 0.6, 'most checkpoints are on a straight');
    console.error(`${track}: ${cp.count} checkpoints/lap, lap ${cp.length.toFixed(0)} m, gaps ${Math.min(...cp.gaps).toFixed(0)}-${Math.max(...cp.gaps).toFixed(0)} m (ideal ${ideal.toFixed(0)}), bends ${cp.bends.map(b => b.toFixed(1))}, gates ${cp.gates}`);
    const map = trackMap(session.race.world);
    assert.deepEqual(map.checkpoints.gates, cp.gates, 'GET /api/map carries them');
    assert.ok(map.checkpoints.gates.every(g => map.sections[g]));
    assert.equal(map.checkpoints.gateBend.length, map.sections.length, 'the bend of every gate, for the hand-edit tooltip');
    assert.deepEqual(map.checkpoints.gates.map(g => map.checkpoints.gateBend[g]), cp.bends.map(b => Math.round(b * 10) / 10));
  });
}

// village_R06 (#38): one section's frames run 29 % of the lap with no gate inside, longer than MAX_GAP x lap/N for every N.
// A circle of 100 vertices: section 0 spans 30 chords (30 % of the lap), sections 1-70 one chord each.
test('checkpoints exist when two adjacent gates are farther apart than any allowed gap', () => {
  const vertex = k => ({ position: { x: 500 * Math.cos(2 * Math.PI * k / 100), y: 0, z: 500 * Math.sin(2 * Math.PI * k / 100) } });
  const sections = [{ frames: Array.from({ length: 31 }, (_, k) => vertex(k)) }, ...Array.from({ length: 70 }, (_, i) => ({ frames: [vertex(30 + i), vertex(31 + i)] }))];
  const cp = pickCheckpoints(sections);
  const ideal = cp.length / cp.count, long = cp.gaps.findIndex(g => g > MAX_GAP * ideal + 1e-6);
  assert.ok(cp.count >= MIN_COUNT && cp.count <= MAX_COUNT && cp.gates.length === cp.count, `count ${cp.count}`);
  assert.deepEqual(cp.gates, [...new Set(cp.gates)].sort((a, b) => a - b), 'unique gate indices in route order');
  assert.ok(Math.abs(cp.gaps.reduce((a, b) => a + b, 0) - cp.length) < 1e-6, 'the gaps close the lap');
  assert.deepEqual([cp.gates[long], cp.gates[(long + 1) % cp.count]], [70, 0], 'the long gap is the gateless section, from gate 70 to gate 0');
  assert.ok(cp.gaps.every((g, i) => i === long || (g >= MIN_GAP * ideal - 1e-6 && g <= MAX_GAP * ideal + 1e-6)), `gaps ${cp.gaps.map(Math.round)}`);
});

test('hand-edited checkpoints: add, delete, move keep a unique route-ordered non-empty set; stored sets are validated', () => {
  const n = 20, base = [3, 9, 15];
  assert.deepEqual(normalizeGates([9, 3, 3, 15, -1, 20, 2.5, 'x'], n), [3, 9, 15], 'unique, in route order, only real gates');
  assert.deepEqual(toggleGate(base, 12, n), [3, 9, 12, 15], 'add on a gate keeps route order');
  assert.deepEqual(toggleGate(base, 0, n), [0, 3, 9, 15]);
  assert.deepEqual(toggleGate(base, 19, n), [3, 9, 15, 19], 'the finish line (last section) is a gate like any other');
  assert.deepEqual(toggleGate(base, 9, n), [3, 15], 'toggle on a checkpoint deletes it');
  assert.deepEqual(toggleGate([7], 7, n), [7], 'the last checkpoint stays');
  assert.deepEqual(toggleGate(base, 20, n), base, 'no such gate');
  assert.deepEqual(moveGate(base, 9, 17, n), [3, 15, 17], 'moving past another checkpoint re-orders');
  assert.deepEqual(moveGate(base, 9, 4, n), [3, 4, 15]);
  assert.deepEqual(moveGate(base, 9, 15, n), base, 'onto another checkpoint: nothing');
  assert.deepEqual(moveGate(base, 9, 9, n), base, 'onto itself: nothing');
  assert.deepEqual(moveGate(base, 8, 4, n), base, 'from a gate that is no checkpoint: nothing');
  assert.deepEqual(moveGate(base, 9, 25, n), base, 'to no gate: nothing');
  const input = [3, 9, 15]; toggleGate(input, 4, n); moveGate(input, 3, 5, n);
  assert.deepEqual(input, [3, 9, 15], 'the input is not changed');
  assert.ok(sameGates([1, 2], [1, 2]) && !sameGates([1, 2], [1, 3]) && !sameGates([1], [1, 2]));
  assert.deepEqual(parseStored('[15,3,9]', n), [3, 9, 15]);
  assert.equal(parseStored(null, n), null);
  assert.equal(parseStored('[]', n), null, 'an empty set is not a set');
  assert.equal(parseStored('not json', n), null);
  assert.equal(parseStored('{"a":1}', n), null);
  assert.equal(parseStored('[3,9,40]', n), null, 'a gate that is not on this route: the whole stored set is stale');
});

test('nextCheckpoint: the first checkpoint gate at or after a section, around the lap', () => {
  const next = [[1], [2], [3], [4], [5], [0]];
  assert.equal(nextCheckpoint(next, [1, 4], 0), 1);
  assert.equal(nextCheckpoint(next, [1, 4], 1), 1);
  assert.equal(nextCheckpoint(next, [1, 4], 2), 4);
  assert.equal(nextCheckpoint(next, [1, 4], 5), 1); // wraps past the finish line
  assert.equal(nextCheckpoint(next, [], 2), undefined);
  assert.equal(nextCheckpoint(undefined, [1], 2), undefined);
  assert.equal(nextCheckpoint(next, moveGate([1, 4], 4, 3, 6), 2), 3, 'a moved checkpoint is what the next one is');
});

test('a gate score can target a checkpoint: the baseline is the interpolated crossing time of that checkpoint', { timeout: 600000 }, async () => {
  const session = await TasSession.create({ inputs: demo, snapEvery: 16 });
  const world = session.race.world, next = routeNext(world), { gates } = pickCheckpoints(world.data.sections);
  const gate = gates[5], crossing = gateCrossings(session.cols.section, gate, next)[0];
  assert.ok(crossing > 100, `checkpoint gate ${gate} crossed at frame ${crossing}`);
  const search = new Bruteforce(session, { params: { from: crossing - 60, to: crossing - 5, score: { at: 'gate', gate } } });
  assert.equal(search.score.gate, gate);
  assert.ok(search.best.cost[0] > crossing - 1 && search.best.cost[0] <= crossing, `baseline ${search.best.cost[0]} lies between frames ${crossing - 1} and ${crossing}`);
});

test('a gate score is the interpolated crossing time of that gate', { timeout: 600000 }, async () => {
  const session = await TasSession.create({ inputs: demo, snapEvery: 16 });
  const next = routeNext(session.race.world);
  // Near the end: earlier gate windows rarely keep the whole race finishing (desert keys derail), so they find nothing in 25 s.
  const gate = session.cols.section[7050], crossing = gateCrossings(session.cols.section, gate, next).find(f => f > 7000);
  const params = { from: 7000, to: 7070, score: { at: 'gate', gate }, maxEvals: 400, seed: 9 };
  const search = new Bruteforce(session, { params });
  assert.equal(search.score.occurrence, gateCrossings(session.cols.section, gate, next).indexOf(crossing), 'default: the first crossing after `from`');
  assert.ok(search.best.cost[0] > crossing - 1 && search.best.cost[0] <= crossing, `baseline crossing time ${search.best.cost[0]} lies between the frames ${crossing - 1} and ${crossing}`);
  assert.notEqual(search.best.cost[0], Math.round(search.best.cost[0]), 'interpolated, not on a frame');
  const found = [], start = search.best.cost[0];
  await search.run(m => { if (m.type === 'improvement') found.push(m); });
  assert.ok(found.length >= 1);
  const fresh = await TasSession.create({ inputs: demo, snapEvery: 16 });
  let last = start;
  for (const m of found) {
    fresh.setInputs(m.inputs);
    const f = gateCrossings(fresh.cols.section, gate, next)[search.score.occurrence];
    assert.ok(m.cost[0] > f - 1 && m.cost[0] <= f, `cost ${m.cost[0]} between frames ${f - 1} and ${f}`);
    assert.ok(m.cost[0] < last && Math.abs(m.gain - (last - m.cost[0]) * 0.016) < 1e-9, 'each improvement beats the previous best by the reported seconds');
    last = m.cost[0];
  }
  assert.throws(() => new Bruteforce(session, { params: { from: 7000, to: 7070, score: { at: 'gate', gate: 7 } } }), /之後沒有通過門|起點之後/); // gate 7 is behind frame 7000
});

test('exit condition: a faster candidate that arrives with fewer nitro slots is rejected, unless keepNitro is off', { timeout: 600000 }, async () => {
  // The demo fires a nitro with ctrl at frame 1168 (slots 2 -> 1). Without ctrl until frame 1270 the kart is slower and still holds both.
  const slow = demo6.map(f => f.slice());
  for (let f = 1168; f < 1270; f++) slow[f][3] = 0;
  const session = await TasSession.create({ inputs: demo, snapEvery: 16 });
  const params = { from: 1150, to: 1190, score: { at: 'frame', frame: 1230 }, seed: 1 }; // frame 1230: the demo's nitro still runs, its slot is spent
  session.setInputs(slow);
  const strict = new Bruteforce(session, { params });
  assert.equal(strict.best.state.slots, 2);
  assert.deepEqual(strict.judge(demo6, 1168), { reject: 'nitro' });
  const loose = new Bruteforce(session, { params: { ...params, conditions: { keepNitro: false } } });
  const verdict = loose.judge(demo6, 1168);
  assert.ok(!verdict.reject && verdict.cost[0] < loose.best.cost[0] && verdict.state.slots === 1, 'faster and spent the slot');
  const slowTo = new Bruteforce(session, { params: { ...params, conditions: { keepNitro: false, minKmh: 400 } } });
  assert.deepEqual(slowTo.judge(demo6, 1168), { reject: 'speed' });
});

// The demo cut at frame 2240 (no finish, so no tail veto). `calm` is the demo itself: no wall is touched by frame 1940. `rough` is a faster candidate that touches
// a wall once on the way to frame 1940: the third improvement of a frame-scored search (keepNitro off, seed 2, 600 evaluations) on frames 1800..1860 with the score at
// frame 1940, written as edits to the demo [first frame, frames, key (0 steer, 1 up, 2 shift, 3 ctrl, 4 charger, 5 down), value].
const ROUGH_EDITS = [[1805, 7, 2, 1], [1812, 2, 4, 1], [1816, 1, 3, 1], [1820, 5, 1, 1], [1822, 1, 4, 0], [1829, 3, 0, 2], [1831, 7, 1, 1], [1832, 1, 0, 0], [1832, 2, 3, 1], [1833, 2, 0, 2],
  [1836, 1, 0, 3], [1836, 4, 2, 0], [1840, 2, 0, 2], [1840, 2, 4, 1], [1842, 1, 0, 0], [1844, 2, 0, 0], [1848, 2, 4, 0], [1850, 1, 0, 0], [1853, 1, 0, 2]];
const WALL_WINDOW = { from: 1800, to: 1860, score: { at: 'frame', frame: 1940 }, conditions: { keepNitro: false }, seed: 1 };
const wallPair = () => {
  const cut = demo6.slice(0, 2240), rough = cut.map(f => f.slice());
  for (const [a, len, key, val] of ROUGH_EDITS) for (let i = a; i < a + len; i++) rough[i][key] = val;
  let t0 = 0; while (t0 < cut.length && frameOf(cut, t0) === frameOf(rough, t0)) t0++;
  assert.equal(t0, 1805, 'the candidate differs from the demo from its first edit');
  return { cut, rough, t0 };
};

test('collisions are not a criterion: a faster candidate with more collisions is accepted', { timeout: 600000 }, async () => {
  const { cut, rough, t0 } = wallPair();
  const session = await TasSession.create({ inputs: cut, snapEvery: 16 });
  const search = new Bruteforce(session, { params: WALL_WINDOW });
  assert.equal(search.best.collisions, 0);
  const verdict = search.judge(rough, t0);
  assert.ok(!verdict.reject, `rejected: ${verdict.reject}`);
  assert.equal(verdict.collisions, 1);
  assert.ok(verdict.cost[0] < search.best.cost[0]);
});

test('wallFree: a candidate that touches a wall in the listed route sections is rejected, the same wall elsewhere is not', { timeout: 600000 }, async () => {
  const { cut, rough, t0 } = wallPair(); // the same pair as above: `rough` touches a wall once on the way to frame 1940; the demo does not
  const session = await TasSession.create({ inputs: cut, snapEvery: 16 });
  const base = WALL_WINDOW;
  const secs = Array.from(session.cols.section.slice(t0, 1941)), lo = Math.min(...secs), hi = Math.max(...secs); // the route sections of the stretch where the wall is touched
  const open = new Bruteforce(session, { params: base }).judge(rough, t0);
  assert.ok(!open.reject && open.collisions === 1, 'without wallFree the rough candidate is accepted');
  const here = new Bruteforce(session, { params: { ...base, wallFree: [[lo, hi]] } });
  assert.equal(here.judge(rough, t0).reject, 'wall', 'a wall contact in a wallFree section rejects the candidate');
  assert.equal(here.best.collisions, 0, 'the baseline is exempt');
  const elsewhere = new Bruteforce(session, { params: { ...base, wallFree: [[hi + 40, hi + 60]] } });
  assert.ok(!elsewhere.judge(rough, t0).reject, 'sections that are not where the kart touched the wall do not matter');
});

test('legality: teleports and invalid numbers are rejected, the demo is legal', { timeout: 600000 }, async () => {
  const session = await TasSession.create({ inputs: demo, snapEvery: 16 });
  const { race } = session, v = race.base.vehicle;
  const fresh = () => { race.restore(session.snaps.get(0)); return race.legality(); };
  let check = fresh();
  v.body.position.x += 300;
  assert.equal(check(), 'teleport');
  check = fresh();
  v.body.position.y = NaN;
  assert.equal(check(), 'invalid-state');
  fresh();
  assert.equal(session.cols.illegal.slice(0, session.simulated + 1).every(x => x === 0), true, 'the demo is legal');
});

test('legality: a pass through a static wall is a wall-cross on a track without obstacles (#26)', { timeout: 600000 }, async () => {
  const session = await TasSession.create({ inputs: demo, snapEvery: 16 });
  const { race } = session, body = race.base.vehicle.body;
  race.restore(session.snaps.get(608));
  const at = { ...body.position };
  const pass = (await import('../tools/race-core.mjs')).wallPassVerdict(race);
  assert.ok(pass, 'a static wall within 60 m of the desert demo at frame 608');
  assert.equal(pass.verdict, 'wall-cross');
  assert.equal(pass.check.waived, 0, 'no obstacles on this track: nothing is waived');
  assert.deepEqual({ ...body.position }, at, 'the kart is put back');
});

test('legality: a wall pass while an obstacle touches the kart is the game\'s physics (forest_R06), a teleport never is (#26)', { timeout: 600000 }, async t => {
  const { openRace, wallPassVerdict } = await import('../tools/race-core.mjs');
  let race;
  try { race = await openRace({ track: 'forest_R06', vehicle: 1587, laps: 2 }); } catch (e) { return t.skip(`forest_R06 does not open here: ${e.message}`); }
  const { env, base } = race, body = base.vehicle.body;
  assert.ok(env.obstacles, 'forest_R06 has moving obstacles');
  env.reset(0);
  for (let f = 0; f < 300; f++) race.step([0, 1, 0, 0, 0, 0]);
  const plain = wallPassVerdict(race);
  assert.ok(plain, 'a static wall within 60 m');
  assert.equal(plain.verdict, 'wall-cross', 'no obstacle touches the kart');
  env.obstacles.touched = true;
  const excused = wallPassVerdict(race);
  assert.equal(excused.verdict, null, 'the same pass with an obstacle touching the kart');
  assert.equal(excused.check.waived, 1);
  const check = race.legality();
  body.position.x += 300;
  assert.equal(check(), 'teleport', 'a teleport is not excused by a touching obstacle');
});

test('a one-gate skip (the game moves two sections in one update) is legal, still finishes, and counts as crossing the skipped gate', { timeout: 600000 }, async () => {
  const session = await TasSession.create({ inputs: demo, snapEvery: 16 });
  const { race } = session, { world, base } = race, v = base.vehicle, next = routeNext(world);
  race.restore(session.snaps.get(1504));
  const check = race.legality();
  const A = world.getRouteState(v).section, [B] = next[A], [C] = next[B];
  // A motion through B's gate only: the game's updateRoute also looks one gate past the next one, so the route moves A -> C.
  const gate = world.data.sections[B].outgoing[0].gate, points = gate.triangles.flat(), n = gate.normal;
  const mid = k => points.reduce((sum, p) => sum + p[k] / points.length, 0), at = d => ({ x: mid('x') + n.x * d, y: mid('y') + n.y * d, z: mid('z') + n.z * d });
  world.updateRoute(v, at(-0.5), at(0.5));
  const section = [A, world.getRouteState(v).section];
  assert.equal(section[1], C, 'one update moved the route past B');
  let finish = null;
  for (let f = 1504; f < demo6.length && finish === null; f++) {
    race.step(demo6[f]);
    assert.equal(check(), null, `legal at frame ${f + 1}`);
    section.push(world.getRouteState(v).section);
    if (base.done) finish = f + 1;
  }
  assert.ok(finish !== null && finish <= FINISH, `the race still finishes (${finish})`);
  assert.deepEqual(gatesCrossed(next, A, C), [A, B], 'the jump crossed the gates of A and B');
  assert.equal(gateCrossings(section, B, next)[0], 1, 'the skipped gate B counts as crossed in the jump');
  assert.equal(gateCrossings(section, A, next)[0], 1);
  assert.deepEqual(gatesCrossed(next, C, A), [], 'a move backwards crosses no gate');
});

test('a frame-scored search keeps only candidates whose race still finishes legally and no later than the starting keys', { timeout: 600000 }, async () => {
  const params = { from: 2600, to: 3151, score: { at: 'frame', frame: 3151 }, seconds: 20, seed: 3 };
  const search = await Bruteforce.create({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, params });
  const found = [], done = [];
  await search.run(m => { if (m.type === 'improvement') found.push(m); if (m.type === 'done') done.push(m); });
  assert.ok(done[0].rejects.tail >= 1, `candidates ahead at the score point that derail later are rejected (${JSON.stringify(done[0].rejects)})`);
  const fresh = await TasSession.create({ inputs: demo });
  for (const m of found) {
    fresh.setInputs(m.inputs);
    assert.equal(fresh.firstIllegal, null, 'legal to the finish');
    assert.ok(fresh.finishFrame !== null && fresh.finishFrame <= FINISH, `finishes no later than the starting keys (${fresh.finishFrame})`);
    assert.equal(m.finishFrame, fresh.finishFrame, 'the reported finish is the race\'s');
  }
  assert.ok(done[0].finishFrame !== null && done[0].finishFrame <= FINISH);
});

test('a stop sent while the search worker still opens its race ends that search before it starts', { timeout: 300000 }, async () => {
  const run = startBruteforce({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, params: { from: 6450, to: FINISH, seconds: 20, seed: 1 } }, () => {});
  run.stop();
  const done = await run.done;
  assert.equal(done.reason, 'stopped');
  assert.equal(done.evals, 0);
});

test('auto-advance rejects bad parameters before it opens a worker', () => {
  for (const params of [{ workers: 'x' }, { workers: 0 }, { seconds: -1 }, { scoring: 'nope' }, { maxWindows: 0 }, { speedTolerance: 'fast' }])
    assert.throws(() => startAdvance({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, params }, () => {}), Error, JSON.stringify(params));
});

test('planWindow: corners merge, windows start before the entry, the score point is a stable frame after the exit', { timeout: 600000 }, async () => {
  const session = await TasSession.create({ inputs: demo, snapEvery: 16 });
  const an = { cols: session.cols, simulated: session.simulated, finishFrame: session.finishFrame, next: routeNext(session.race.world) };
  const list = corners(an.cols, an.simulated);
  assert.ok(list.length >= 15, `${list.length} corners in two laps`);
  for (let i = 1; i < list.length; i++) assert.ok(list[i].entry - list[i - 1].exit >= 90 || list[i].exit - list[i - 1].entry >= 360, 'close corners are merged unless the window would be long');
  const c = an.cols;
  let cursor, previous;
  for (let n = 0; n < 5; n++) {
    const w = planWindow(an, undefined, cursor, { from: 1000, to: Infinity });
    assert.ok(w && w.score.at === 'frame', JSON.stringify(w));
    assert.ok(w.from < w.entry && w.entry < w.exit && w.exit < w.to && w.to <= w.scoreFrame);
    for (let f = w.scoreFrame; f < w.scoreFrame + 3; f++) { // never inside a drift or the drift-exit window; the nitro runs with more than the link window left unless the plan fell back to a calm frame
      assert.ok(c.slide[f] === 0 && c.exitWin[f] === 0, `frame ${f} is inside a drift or the exit window`);
      if (!w.relaxed) assert.ok([3, 4, 10].includes(c.state[f]) && c.boostMs[f] > 1500, `frame ${f} is not stable`);
    }
    for (let f = w.entry; f <= w.exit; f++) if (f % 7 === 0) assert.ok(f < w.scoreFrame);
    if (previous) { assert.ok(w.entry > previous.exit, 'the next corner'); assert.ok(w.from < previous.exit, 'windows overlap'); }
    previous = w; cursor = w.cursor;
  }
  const gate = planWindow(an, { ...(await import('../tools/tas-advance.mjs')).ADVANCE_DEFAULTS, scoring: 'gate' }, undefined, { from: 1000, to: Infinity });
  assert.equal(gate.score.at, 'gate');
  assert.equal(c.section[gate.scoreFrame - 1], gate.score.gate);
  assert.ok(gate.scoreFrame > gate.to);
});

test('auto-advance on a short range: windows overlap, the stitched race still finishes no later, and from GO it equals the report', { timeout: 900000 }, async () => {
  const events = [];
  const run = startAdvance({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, params: { from: 2400, maxWindows: 2, seconds: 20, workers: 2, seed: 3 } }, m => events.push(m));
  const report = await run.done;
  assert.equal(report.error, undefined);
  assert.equal(report.windows.length, 2);
  const [w1, w2] = report.windows;
  for (const w of report.windows) {
    assert.ok(w.from < w.entry && w.exit < w.to && w.to <= w.scoreFrame, JSON.stringify(w));
    assert.ok(w.evals > 0 && w.rejects && w.gainSeconds >= 0);
  }
  assert.ok(w2.from < w1.exit, `window 2 starts (${w2.from}) before window 1's exit (${w1.exit})`);
  assert.deepEqual(events.filter(e => e.type === 'window').map(e => e.index), [0, 1]);
  assert.ok(unchanged(report.inputs, 0, w1.from), 'nothing before the first window changes');
  assert.ok(report.final.finishFrame !== null && report.final.finishFrame <= FINISH, `the stitched race still finishes, no later (${report.final.finishFrame})`);
  assert.equal(report.final.illegal, null);
  assert.deepEqual([report.verify.finished, report.verify.match], [true, true]);
  assert.equal(report.inputs.length, report.final.finishFrame, 'no padding: the keys end at the finish');
  const fresh = await TasSession.create({ inputs: report.inputs, snapEvery: 16 });
  assert.equal(fresh.finishFrame, report.final.finishFrame, 'fresh race finish');
  assert.equal(fresh.cols.collisions[fresh.simulated], report.final.collisions);
  const check = fresh.raceFromGo();
  assert.deepEqual([check.finished, check.frames, check.collisions], [true, report.final.finishFrame, report.final.collisions]);
});

test('auto-advance through the last corner: the stitched race finishes, and from GO the finish frame and collisions equal the report', { timeout: 900000 }, async () => {
  const run = startAdvance({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, params: { from: 7150, maxWindows: 1, seconds: 25, workers: 2, seed: 3 } }, () => {});
  const report = await run.done;
  assert.equal(report.windows.length, 1);
  assert.equal(report.windows[0].score.at, 'finish', 'a window that ends near the finish is scored on the finish');
  assert.notEqual(report.final.finishFrame, null);
  assert.ok(report.final.finishFrame <= FINISH, `the finish does not get slower (${report.final.finishFrame})`);
  assert.equal(report.secondsSaved, (FINISH - report.final.finishFrame) * 0.016);
  assert.equal(report.verify.match, true);
  const fresh = await TasSession.create({ inputs: report.inputs, snapEvery: 16 });
  const check = fresh.raceFromGo();
  assert.deepEqual([check.finished, check.frames, check.collisions], [true, report.final.finishFrame, report.final.collisions]);
  assert.equal(fresh.finishFrame, report.final.finishFrame);
  assert.equal(report.inputs.length, report.final.finishFrame, 'trimmed to the finish');
});

test('export is verified in a fresh race', { timeout: 600000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-export-'));
  try {
    const { files, verify } = await exportRace({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs: demo, name: 'test', dir });
    assert.ok(Object.values(files).every(f => fs.existsSync(f)));
    assert.equal(verify.race.frames, FINISH);
    assert.equal(verify.fresh.frames, FINISH);
    assert.ok(verify.textRoundTrip && verify.jsonRoundTrip);
    assert.ok(verify.ksv.worstPositionErrorM < 0.5, `ksv trajectory error ${verify.ksv.worstPositionErrorM} m`);
    assert.equal(verify.match, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(files.frames, 'utf8')), demo.slice(0, FINISH), 'trimmed to the finish frame');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('obstacle hash: the plain-JS sha256 is node:crypto\'s, and the triangle hash keeps the bytes the trainer dump writes (#26)', async () => {
  const { createHash } = await import('node:crypto');
  const { sha256Hex, obstacleHash } = await import('../tools/tas-obstacle-hash.mjs');
  for (const n of [0, 1, 55, 56, 63, 64, 65, 127, 128, 1000]) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
    assert.equal(sha256Hex(bytes), createHash('sha256').update(bytes).digest('hex'), `${n} bytes`);
  }
  const p = (x, y, z) => ({ x, y, z });
  const triangles = [0, 1, 2].map(k => ({ a: p(k + 0.1, 2, 3), b: p(4, k + 0.5, 6), c: p(7, 8, k - 9.25), normal: p(0, 1, 0), motion: p(0.01 * k, -0.02, 0.5), velFactor: Math.fround(0.3) }));
  const h = createHash('sha256'), f = new Float64Array(16); // what tools/tas-obstacles.mjs hashed before the function moved
  for (const t of triangles) {
    f.set([t.a.x, t.a.y, t.a.z, t.b.x, t.b.y, t.b.z, t.c.x, t.c.y, t.c.z, t.normal.x, t.normal.y, t.normal.z, t.motion.x, t.motion.y, t.motion.z, t.velFactor]);
    h.update(new Uint8Array(f.buffer));
  }
  assert.equal(obstacleHash(triangles), h.digest('hex').slice(0, 16));
  assert.equal(obstacleHash([]), createHash('sha256').digest('hex').slice(0, 16));
});

test('forks (#35): the lap is the main loop, a fork\'s other ways and orphan sections are no part of it, odd fork shapes are still refused', async () => {
  const { routeLoop } = await import('../tools/route-loop.mjs');
  // Sections as the game builds them (track-course-graph.ts): `ways[i]` are section i's exits, outgoing[0] the main one; `final` lists "from>to" edges whose gate ends the race.
  const graph = (ways, final = []) => ways.map((exits, i) => ({ outgoing: exits.map(section => ({ section, gate: { final: final.includes(`${i}>${section}`) } })), incoming: [{}] }));
  // 0 -> 1 -> fork [2 | 4 5] -> merge 7 -> 0; 3 and 6 are the cut-out ends of the two ways.
  const forked = [[1], [2, 4], [7], [], [5], [7], [], [0]];
  assert.deepEqual(routeLoop(graph(forked), 0), { loop: [0, 1, 2, 7], alt: [4, 5], orphan: [3, 6], forks: [{ fork: 1, merge: 7, first: 4 }] });
  assert.deepEqual(routeLoop(graph([[1], [2], [0]]), 0).loop, [0, 1, 2], 'a track without a fork is the single loop');
  assert.throws(() => routeLoop(graph([[1], [2], [], [0]]), 0), /分岔/, 'a section nothing leads to is no fork, so a track without a fork still has to be one loop');
  assert.throws(() => routeLoop(graph([[1], [2, 4], [7], [], [5, 6], [7], [7], [0]]), 0), /分岔/, 'a fork inside a way');
  assert.throws(() => routeLoop(graph(forked, ['1>4']), 0), /分岔/, 'the final gate on a way');
  assert.throws(() => routeLoop(graph([[1], [2], [3], [0, 4], [0]]), 0), /分岔/, 'a way that crosses the start line');
  assert.throws(() => routeLoop(graph([[1], [2], [3, 4], [0], [1]]), 0), /分岔/, 'a way that goes back instead of on to the merge');
});

test('forks (#35): village_I02 opens, its lap length leaves out the ways round the forks, and its map and checkpoints stay on the lap', { timeout: 600000 }, async t => {
  const { openRace } = await import('../tools/race-core.mjs');
  let race;
  try { race = await openRace({ track: 'village_I02', vehicle: 1587, laps: 3 }); } catch (e) { return t.skip(`village_I02 does not open here: ${e.message}`); }
  const { track } = race.base, sections = track.data.sections;
  const everything = sections.reduce((sum, s) => sum + s.length, 0);
  assert.ok(track.length < everything - 200, `the lap ${track.length} m leaves out the 108 m and 131 m ways and the cut-out ends (all sections ${everything} m)`);
  assert.ok(Object.keys(track.gapBefore).length === sections.length && Object.values(track.gapBefore).every(Number.isFinite), 'gapBefore is a number on every section, orphans included');
  const map = trackMap(race.world);
  assert.equal(map.sections.length, sections.length);
  const ways = new Set([11, 18, 32, 38, 12, 13, 14, 15, 16, 17, 33, 34, 35, 36, 37]); // the report's fork graph: stubs and the 108 m / 131 m ways
  assert.ok(map.checkpoints.gates.length >= MIN_COUNT && map.checkpoints.gates.every(g => !ways.has(g)), `checkpoints ${map.checkpoints.gates}`);
  race.env.reset(0);
  for (let f = 0; f < 600; f++) race.step([0, 1, 0, 0, 0, 0]);
  assert.ok(Number.isFinite(race.base.courseProgress()));
});
