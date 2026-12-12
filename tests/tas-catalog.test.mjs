import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTable, withTable, serialize, refreshFacts, record, settle, isDue, offerKarts, acceptOlder, stampFor, toolStampFor, statusOf, summary, REQUIRED } from '../tools/tas-catalog.mjs';
import { offlineCatalog } from '../tools/tas-train-proxy.mjs';
import { admissionRule } from '../tools/kart-tracks.mjs';

const say = line => process.stdout.write(`${line}\n`);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-test-'));
const file = path.join(dir, 'catalog.json');
const tracks = [{ id: 'a_R01', title: 'A 一', theme: 'a', themeTitle: 'A', gameType: 'speed', reverse: false },
  { id: 'a_I01', title: 'A 二', theme: 'a', themeTitle: 'A', gameType: 'item', reverse: false }];
const karts = [{ itemId: 7, title: '車七' }];
const pass = (extra = {}) => ({ pass: true, ...extra });
const allTrackChecks = () => Object.fromEntries(REQUIRED.tracks.map(n => [n, pass()]));

try {
  fs.writeFileSync(file, serialize({ format: 2, required: REQUIRED, tracks: [], karts: [] }));

  let added = withTable(t => refreshFacts(t, tracks, karts), file).added;
  assert.deepEqual(added, { tracks: 2, karts: 1 });
  withTable(t => { t.tracks[0].name = '手寫的名字'; record(t, 'tracks', 'a_R01', { checks: { load: pass() }, laps: 2, outcome: 'partial' }); }, file);
  added = withTable(t => refreshFacts(t, tracks, karts), file).added;
  assert.deepEqual(added, { tracks: 0, karts: 0 });
  let table = readTable(file);
  assert.equal(table.tracks[0].name, '手寫的名字');
  assert.equal(table.tracks[0].checks.load.pass, true);
  assert.equal(table.tracks[0].status, 'unverified');
  say('ok  refresh keeps names and results');

  withTable(t => record(t, 'tracks', 'a_R01', { checks: allTrackChecks(), laps: 2, outcome: 'ok' }), file);
  assert.equal(readTable(file).tracks[0].status, 'ok');
  withTable(t => record(t, 'tracks', 'a_R01', { checks: allTrackChecks(), laps: 99999, outcome: 'ok' }), file);
  assert.equal(readTable(file).tracks[0].status, 'unverified', 'laps 99999 cannot be an ok track');
  say('ok  status follows the evidence');

  withTable(t => record(t, 'tracks', 'a_R01', { checks: allTrackChecks(), laps: 2, outcome: 'ok' }), file);
  withTable(t => { t.tracks[0].checks.parity.stamp = { tool: 'old', game: 'old' }; }, file);
  table = readTable(file);
  assert.equal(table.tracks[0].status, 'unverified');
  assert.equal(table.tracks[0].pending.code, 'stale');
  assert.ok(isDue(table.tracks[0], 'tracks'), 'a stale row is due');
  say('ok  a physics or game change makes a row unverified');
  {
    const cur = stampFor('tracks', 'a_R01');
    const at = game => withTable(t => { t.tracks[0].checks.parity.stamp = { tool: cur.tool, game }; }, file);
    at('before');
    assert.equal(readTable(file).tracks[0].status, 'unverified');
    withTable(t => acceptOlder(t, { game: ['before'] }, 'the change cannot move the kart'), file);
    table = readTable(file);
    assert.equal(table.tracks[0].status, 'ok', 'evidence at an accepted game stamp counts');
    assert.equal(summary(table).tracks.okOnOlder, 1, 'and the table says how many rows rest on it');
    const older = toolStampFor('physics before', 'tracks', 'a_R01');
    withTable(t => { t.tracks[0].checks.parity.stamp = { tool: older, game: 'before' }; }, file);
    assert.equal(readTable(file).tracks[0].status, 'unverified', 'accepting a game stamp does not cover a physics change');
    withTable(t => acceptOlder(t, { game: ['before'], tool: ['physics before'] }, 'existing tracks stay bit-identical'), file);
    assert.equal(readTable(file).tracks[0].status, 'ok', 'evidence at an accepted physics stamp counts');
    withTable(t => { t.accept.tool.at = 'earlier physics'; }, file);
    assert.equal(readTable(file).tracks[0].status, 'unverified', 'the next change of the physics ends it');
    at('before');
    withTable(t => { t.accept.game.at = 'an earlier game page'; }, file);
    assert.equal(readTable(file).tracks[0].status, 'unverified', 'the next change of the game page ends it');
    withTable(t => acceptOlder(t, null), file);
    assert.equal(readTable(file).accept, undefined);
    say('ok  an accepted change keeps the rows; it ends at the next change of that part');
  }


  withTable(t => { t.tracks[0].checks = Object.fromEntries(REQUIRED.tracks.map(n => [n, { pass: true, by: 'hand' }])); }, file);
  assert.equal(readTable(file).tracks[0].status, 'ok');
  assert.ok(isDue(readTable(file).tracks[0], 'tracks', { recheckHand: true }) && !isDue(readTable(file).tracks[0], 'tracks'));
  say('ok  hand checks stay until rechecked');

  withTable(t => record(t, 'tracks', 'a_I01', { exclude: { code: 'no-finish', reason: '沒有終點' }, outcome: 'excluded' }), file);
  table = readTable(file);
  assert.equal(table.tracks[1].status, 'excluded');
  assert.equal(table.tracks[1].exclude.reason, '沒有終點');
  assert.ok(!isDue(table.tracks[1], 'tracks') && isDue(table.tracks[1], 'tracks', { again: true }));
  withTable(t => { t.tracks[1].exclude.stamp = { tool: 'old', game: 'old' }; }, file);
  assert.equal(readTable(file).tracks[1].status, 'unverified');
  say('ok  exclusions carry a reason and are re-examined when stale');

  withTable(t => record(t, 'karts', 7, { checks: { data: pass() }, pending: { code: 'no-finish-yet', text: 'x' }, outcome: 'partial' }), file);
  table = readTable(file);
  assert.equal(table.karts[0].status, 'unverified');
  assert.ok(!isDue(table.karts[0], 'karts'));
  assert.ok(isDue({ ...table.karts[0], tried: undefined }, 'karts'));
  assert.deepEqual(table.karts[0].tried.stamp, stampFor('karts', 7));
  assert.equal(summary(table).karts.noFinishYet, 1);
  say('ok  a row is tried once per physics, game and finder version');

  assert.equal(admissionRule('路线包含分岔，当前训练规则仅接纳单闭环赛道').code, 'fork');
  assert.equal(admissionRule('路线不是完整闭环').code, 'open-route');
  assert.equal(admissionRule('起点下方未检测到路面').code, 'no-ground');
  assert.equal(admissionRule('赛道包含尚未接入的原版 runtime object：ToMovableObject mo_box002 的 object type=obstacle 尚未接入 M5 runtime。').code, 'moving-object');
  assert.equal(admissionRule('赛道包含尚未接入已证 consumer 的 road descriptor，已停止建立运行时查询。').code, 'road-surface');
  assert.equal(admissionRule('ENOENT: no such file'), null);
  say('ok  admission rules');

  {
    const offerFile = path.join(dir, 'offer.json');
    const game = [{ itemId: 7, title: '車七' }, { itemId: 8, title: '車八' }, { itemId: 9, title: '摩托車' }];
    const kartChecks = () => Object.fromEntries(REQUIRED.karts.map(n => [n, pass()]));
    fs.writeFileSync(offerFile, serialize({ format: 2, required: REQUIRED, tracks: [], karts: [] }));
    withTable(t => { refreshFacts(t, [], game.slice(0, 2)); record(t, 'karts', 7, { checks: kartChecks() }); record(t, 'karts', 8, { checks: kartChecks() }); }, offerFile);
    assert.deepEqual(readTable(offerFile).karts.map(k => k.status), ['ok', 'ok']);
    assert.deepEqual(withTable(t => offerKarts(t, [7, 9], game), offerFile), { offered: [7, 9], added: 1 });
    let offer = readTable(offerFile);
    assert.deepEqual(offer.karts.map(k => [k.id, k.status, k.exclude?.code ?? null]), [[7, 'ok', null], [8, 'excluded', 'not-offered'], [9, 'unverified', null]]);
    assert.ok(!isDue(offer.karts[1], 'karts', { again: true }), 'a kart that is not offered is never verified again');
    assert.equal(offer.karts[1].exclude.stamp, undefined, 'a choice carries no stamp, so it never goes stale');
    withTable(t => record(t, 'karts', 8, { checks: kartChecks() }), offerFile);
    assert.equal(readTable(offerFile).karts[1].status, 'excluded', 'a new result does not put the kart back');
    assert.throws(() => withTable(t => offerKarts(t, [7, 99], game), offerFile), /99/);
    assert.deepEqual(readTable(offerFile).offered.karts, [7, 9], 'a refused list changes nothing');
    withTable(t => offerKarts(t, null, game), offerFile);
    offer = readTable(offerFile);
    assert.deepEqual(offer.karts.map(k => k.status), ['ok', 'ok', 'unverified']);
    assert.equal(offer.offered, undefined);
    say('ok  only the offered karts are listed; the others keep their results');
  }

  {
    const cases = JSON.parse(fs.readFileSync(new URL('../training/tests/catalog-status-cases.json', import.meta.url), 'utf8'));
    assert.deepEqual(REQUIRED, cases.required, 'training/kt_service/store.py DEFAULT_REQUIRED follows the same list');
    for (const c of cases.cases) assert.equal(statusOf(c.row, c.kind, REQUIRED, {}), c.expect, c.name);
    say('ok  the status rule gives the cases that training/tests/test_catalog.py gives too');
    const view = JSON.parse(fs.readFileSync(new URL('../training/tests/offline-catalog-cases.json', import.meta.url), 'utf8'));
    assert.deepEqual(offlineCatalog(view.table), view.view);
    say('ok  the dev server answers the same menu catalog as the training service');
  }

  assert.ok(!fs.existsSync(`${file}.lock`));
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith('  {')).length, 3);
  assert.throws(() => withTable(t => { t.tracks.length = 0; throw new Error('boom'); }, file), /boom/);
  assert.ok(!fs.existsSync(`${file}.lock`) && readTable(file).tracks.length === 2, 'a failed edit writes nothing and frees the lock');
  assert.equal(settle(readTable(file)).tracks.length, 2);
  say('ok  lock and file layout');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
