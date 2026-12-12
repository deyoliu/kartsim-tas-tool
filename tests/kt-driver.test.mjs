// The official trainer's driver (tools/tas-kt-driver.mjs) is the policy that made the kart-train export: driving from GO it
// presses the same key on every frame as the --tas-exact export of the same checkpoint (runs/demo/desert-117344.frames.json,
// 117.344 s, 7334 frames, 37 dual-booster taps among them; made under the AI board's start by the trainer copy, tools/kt-export-keys.py --tas-exact;
// the policy file keeps the name of the old start's 117.312 s of the same checkpoint). Run (also by tests/test_tas.py):
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tests/kt-driver.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const policyFile = path.join(root, 'runs/ai/desert_R01.kt-117312.policy.json'), keysFile = path.join(root, 'runs/demo/desert-117344.frames.json');
const { TasSession } = await import('../tools/tas-session.mjs');
const { loadPolicy, drive } = await import('../tools/tas-ai-driver.mjs');
const { loadKtPolicy } = await import('../tools/tas-kt-driver.mjs');
const missing = !fs.existsSync(policyFile) || !fs.existsSync(keysFile) ? 'runs/ai/desert_R01.kt-117312.policy.json or the desert-117344 keys are not here' : false;

test('the kart-train policy drives the exported 117.344 s race from GO, frame for frame', { timeout: 600000, skip: missing }, async () => {
  const expected = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
  const session = await TasSession.create({ inputs: [[0, 0, 0, 0, 0, 0]] });
  session.race.restore(session.snaps.get(0));
  const d = drive(session.race, loadPolicy(policyFile), 20000, null);
  assert.equal(d.reason, 'finished');
  assert.equal(d.keys.length, expected.length);
  assert.deepEqual(d.keys, expected.map(k => [...k, 0].slice(0, 6)));
  assert.ok(d.keys.some(k => k[3] === 1) && d.keys.some(k => k[3] === 2), 'the dual-booster taps are in the keys');
});

test('a sampled drive of the kart-train policy ends the race on its own rules and is repeatable', { timeout: 600000, skip: missing }, async () => {
  const run = async () => {
    const session = await TasSession.create({ inputs: [[0, 0, 0, 0, 0, 0]] });
    session.race.restore(session.snaps.get(0));
    return drive(session.race, loadPolicy(policyFile), 20000, 5);
  };
  const [a, b] = [await run(), await run()];
  assert.deepEqual(a.keys, b.keys);
  assert.ok(['finished', 'off-track', 'stuck', 'timeout'].includes(a.reason), a.reason);
});

// a kt-link-shaped model (84 inputs, a re-press-up choice, 16 ms decisions; tests/kt-variant.mjs, synthetic) loads from its file
// and the re-press acts only where the game lets it: the drift-exit window (driftLifecycleB50 > 0) open at the decision, on a
// throttle that was held. In a window it is TAS value 2 in the decision's first frame; anywhere else the plain held throttle, 1.
test('a re-press decision is value 2 only in an open drift-exit window, value 1 anywhere else; sizes come from the file', { timeout: 600000, skip: missing }, async () => {
  const { makeLinkVariant } = await import('./kt-variant.mjs');
  const file = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
  const start = async () => {
    const session = await TasSession.create({ inputs: [[0, 0, 0, 0, 0, 0]] });
    session.race.restore(session.snaps.get(0));
    return session.race;
  };
  const variants = { mixed: makeLinkVariant(file, { repeat: 1, repress: 'mixed' }), always: makeLinkVariant(file, { repeat: 1, repress: 'always' }) };
  for (const [name, variant] of Object.entries(variants)) {
    const d = drive(await start(), loadKtPolicy(variant), 20000, null);
    assert.ok(['finished', 'off-track', 'stuck', 'timeout'].includes(d.reason), `${name}: ${d.reason}`);
    assert.deepEqual(d.keys, drive(await start(), loadKtPolicy(variant), 20000, null).keys, `${name} is repeatable`);
    // replay the drive's own keys and read the window before every frame
    const race = await start(), rt = race.base.vehicle.runtime, open = [];
    for (const frame of d.keys) { open.push(rt.driftLifecycleB50 > 0); race.step(frame); }
    let inside = 0, outside = 0;
    d.keys.forEach((k, f) => {
      const held = f > 0 && d.keys[f - 1][1] >= 1;
      if (k[1] === 2) { assert.ok(open[f] && held, `${name}: frame ${f} re-presses outside a window or without a held throttle`); inside++; }
      else if (k[1] === 1 && open[f] && held && name === 'always') assert.fail(`${name}: frame ${f} is a re-press decision in an open window and says 1`);
      else if (k[1] === 1 && name === 'always') outside++;
    });
    assert.ok(inside > 0, `${name}: some re-press acts in a window`);
    if (name === 'always') assert.ok(outside > 100, 'always: re-press decisions outside a window are the plain held throttle (1)');
  }
  const { layers, ...rest } = variants.mixed;
  assert.throws(() => loadKtPolicy({ ...rest, layers, mean: rest.mean.slice(0, 82) }), /not a kart-train policy/);
  assert.throws(() => loadKtPolicy({ ...rest, layers, heads: [4, 4, 2, 2, 3] }), /not a kart-train policy/);
  assert.throws(() => loadKtPolicy({ ...rest, layers, heads: [4, 3, 2, 2, 2] }), /not a kart-train policy/);
});
