// Check one track or one kart of the status table against the game (issue #24): the worker tools/tas-verify-all.mjs runs once per
// row, in its own process, so a crash or a stuck page costs one row. Prints one JSON line, the result for tas-catalog.mjs record():
//   { checks: { load, parity, finish } | { data, parity }, laps, exclude, pending, outcome, keys? }
// Run from external/KartSim/kart-ai-lab under its bootstrap, as tools/tas-verify.mjs is (it needs the TAS Vite, http://127.0.0.1:8790,
// and playwright-core: PLAYWRIGHT_CORE=<package dir>):
//   node --import ./src/bootstrap.mjs ../../../tools/tas-verify-track.mjs --track <id> [--kart 1587] [--keys <frames.json>] [--keys-out <file>]
//        --keys: keys to try first (the race tas-verify-all.mjs's finder training found)
//   node --import ./src/bootstrap.mjs ../../../tools/tas-verify-track.mjs --kart <id> [--keys <frames.json>]
//   --control   run the comparison against keys that were changed on one side only; it must come out as a mismatch (the lever
//               checking itself: a comparison that cannot say "different" proves nothing)
//   --web <origin>   --no-game: only the tool's side (load and finish; no parity, nothing recorded as passed)
//   --track <id> --keys <frames.json> --parity-only [--frames N] [--kart K] [--detail A-B] [--control]: only the game-against-tool comparison with
//        those keys (no search for finishing keys): the kart's position and, on tracks with moving obstacles (#26), the hash of the obstacles'
//        collision triangles frame by frame (--detail: the game's animator clocks, centres and first triangles for frames A..B, in the result).
//        With --control also the comparison against changed keys and against obstacles one frame off, which must both be seen.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRace } from './race-core.mjs';
import { TasSession, validateInputs } from './tas-session.mjs';
import { admissionRule } from './kart-tracks.mjs';
import { trackFolder } from './archive-reader.mjs';
import { findFinish } from './tas-finish-driver.mjs';
import { trackNeeds, gb } from './tas-resources-need.mjs';
import { readTable, TABLE, REFERENCE } from './tas-catalog.mjs';
import { kartVisual, cacheVisual } from './kart-visual.mjs';
import { obstacleHash } from './tas-obstacle-hash.mjs';

const TOLERANCE = 1e-4;
const MIN_FRAMES = 300;
const say = line => process.stdout.write(`${line}\n`);
const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const flag = name => args.includes(`--${name}`);
const web = opt('web') ?? 'http://127.0.0.1:8790';
const PROJECT = path.resolve(fileURLToPath(import.meta.url), '../..');

/**
 * The tool's side of the moving-obstacle comparison (#26): the hash and count of the collision triangles the animators hold at GO (index 0)
 * and after every frame, from a fresh reset of this race. It disturbs the race, so read the telemetry first.
 */
function obstacleTrace(race, keys) {
  const { env, base } = race, hash = [], count = [];
  const note = () => { const t = env.obstacles?.triangles() ?? []; hash.push(obstacleHash(t)); count.push(t.length); };
  env.reset(0); note();
  for (let f = 0; f < keys.length && !base.done; f++) { race.step(keys[f]); note(); }
  return { hash, count };
}

/** `shift` reads the tool's trace that many frames later: the control, an obstacle phase off by a frame must be seen. */
function compare(game, tool, frames, shift = 0) {
  let max = 0, at = 0, first = null;
  const n = Math.min(game.positions.length, (tool.finishFrame ?? frames) + 1, game.resetFrame ?? Infinity);
  for (let k = 0; k < n; k++) {
    const [x, y, z] = game.positions[k];
    const d = Math.hypot(Math.fround(x) - tool.x[k], Math.fround(y) - tool.y[k], Math.fround(z) - tool.z[k]);
    if (d > max) { max = d; at = k; }
    if (first === null && d > TOLERANCE) first = k;
  }
  // The same frames, the obstacles: identical triangles (the hash covers every vertex, normal, motion and velFactor), not a tolerance.
  let obstacleFirst = null, obstacleCompared = 0;
  const m = Math.min(n, tool.obstacles.hash.length - shift);
  for (let k = 0; k < m; k++) {
    if (game.obstacles[k] !== tool.obstacles.hash[k + shift] || game.obstacleCounts[k] !== tool.obstacles.count[k + shift]) { obstacleFirst = k; break; }
    obstacleCompared++;
  }
  const animators = game.obstacleCounts.some(c => c > 0) || tool.obstacles.count.some(c => c > 0);
  return { maxDiff: max, at, first, compared: n - 1, toolFinish: tool.finishFrame, gameFinish: game.finishFrame, gameReset: game.resetFrame,
    obstacles: animators ? { compared: obstacleCompared, first: obstacleFirst, game: obstacleFirst === null ? null : game.obstacles[obstacleFirst],
      tool: obstacleFirst === null ? null : tool.obstacles.hash[obstacleFirst + shift] } : null };
}

async function openGame(browser, track, vehicle) {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  await page.goto(`${web}/game.html?track=${track}&vehicle=${vehicle}`, { timeout: 180000 });
  await page.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000 });
  return { page, error: await page.evaluate(() => window.__gameError) };
}

async function parity(page, session, keys, frames, perturb, { shift = 0, detail } = {}) {
  const gameKeys = perturb ? keys.map((k, f) => (f >= 300 && f < 360 ? [k[0] === 1 ? 2 : 1, ...k.slice(1)] : k)) : keys;
  const game = await page.evaluate(([inputs, detail]) => {
    const g = window.__game; g.setInputs(inputs);
    const r = g.verify(inputs.length, { detail });
    return { finishFrame: r.finishFrame, resetFrame: r.resetFrame ?? null, positions: r.positions.map(p => [p.x, p.y, p.z]),
      obstacles: r.obstacles, obstacleCounts: r.obstacleCounts, obstacleDetail: r.obstacleDetail };
  }, [gameKeys, detail]);
  const tool = { finishFrame: session.finishFrame, x: session.cols.x, y: session.cols.y, z: session.cols.z, obstacles: obstacleTrace(session.race, keys) };
  const result = compare(game, tool, frames, shift);
  if (detail) result.detail = { game: game.obstacleDetail };
  return result;
}

const matches = c => c.maxDiff <= TOLERANCE && c.compared >= MIN_FRAMES && (c.gameReset !== null || c.toolFinish === c.gameFinish)
  && (c.obstacles === null || c.obstacles.first === null);

async function verifyTrack(browser, id, kart) {
  const table = readTable(path.resolve(opt('table') ?? TABLE));
  const row = table.tracks.find(t => t.id === id);
  if (!row) return { outcome: 'unknown-track', pending: { code: 'unknown-track', text: '狀態表沒有這張賽道' } };

  const needs = trackNeeds(row), missing = needs.filter(n => n.state !== 'present');
  if (!needs.some(n => n.name === `track_${trackFolder(id)}.rho` || /^DataPack/i.test(n.name)))
    return { outcome: 'not-in-archive', pending: { code: 'not-in-archive', text: '遊戲資源裡找不到這張賽道的檔案' } };
  if (missing.length) {
    const bytes = missing.reduce((n, m) => n + m.size, 0);
    return { outcome: 'needs-download', pending: { code: 'needs-download', text: `還缺 ${missing.length} 個遊戲資源檔（約 ${gb(bytes)}），還沒下載`, bytes, files: missing.map(m => m.name) } };
  }

  let laps = null, game = null;
  if (browser) {
    game = await openGame(browser, id, kart);
    if (game.error) { await game.page.close(); return { outcome: 'load-failed', checks: { load: { pass: false, side: 'game', message: String(game.error).slice(0, 300) } }, pending: { code: 'load-failed', text: '遊戲自己打不開這張賽道', message: String(game.error).slice(0, 300) } }; }
    laps = (await game.page.evaluate(() => window.__game.trackInfo())).laps;
    if (laps === null) { await game.page.close(); return { outcome: 'excluded', exclude: { code: 'no-lap-count', reason: '遊戲的賽道資料沒有圈數，遊戲自己也跑不起來' } }; }
  } else laps = 2;
  if (laps < 1 || laps > 5) { await game?.page.close(); return { outcome: 'excluded', laps, exclude: { code: 'laps-out-of-range', reason: `遊戲在這張賽道要跑 ${laps} 圈，工具的物理只支援 1 到 5 圈` } }; }

  let race;
  try { race = await openRace({ track: id, vehicle: kart, laps }); }
  catch (e) {
    await game?.page.close();
    const rule = admissionRule(String(e.message));
    return rule ? { outcome: 'excluded', laps, exclude: rule, checks: { load: { pass: false, side: 'tool', message: String(e.message).slice(0, 300) } } }
      : { outcome: 'load-failed', laps, checks: { load: { pass: false, side: 'tool', message: String(e.message).slice(0, 300) } }, pending: { code: 'load-failed', text: '工具的物理打不開這張賽道', message: String(e.message).slice(0, 300) } };
  }
  const result = { laps, checks: { load: { pass: true, laps, lengthM: Math.round(race.base.track.length) } } };

  const found = findFinish(race, { track: id, kart, keysFile: opt('keys') });
  const tried = found.tried.length;
  if (found.keys.length < MIN_FRAMES) { await game?.page.close(); return { ...result, outcome: 'no-keys', pending: { code: 'no-finish-yet', text: '還沒有開得動的按鍵（最長的嘗試只跑了幾秒）', tried } }; }
  if (!game) { return { ...result, outcome: 'tool-only', finished: found.finished, frames: found.frames, source: found.source }; }

  const session = await TasSession.create({ track: id, vehicle: kart, laps, inputs: found.keys });
  const same = await parity(game.page, session, found.keys, found.keys.length, false);
  await game.page.close();
  result.checks.parity = { pass: matches(same), frames: found.keys.length, ...same };
  const finished = found.finished && matches(same) && same.gameReset === null && same.toolFinish !== null;
  const keysFile = finished ? { frames: found.keys, track: id, vehicle: kart, laps, source: found.source } : null;
  result.checks.finish = { pass: finished, source: found.source, frames: found.frames, timeMs: found.timeMs, collisions: found.collisions, tried, reason: found.reason };
  if (keysFile) result.keys = keysFile;
  if (!result.checks.parity.pass) { result.outcome = 'parity-mismatch'; result.pending = { code: 'parity-mismatch', text: '工具的物理和遊戲跑出來的位置對不上，要查原因', maxDiff: same.maxDiff, at: same.at, first: same.first }; }
  else if (!result.checks.finish.pass) { result.outcome = 'no-finish-yet'; result.pending = { code: 'no-finish-yet', text: '物理一致、還沒有完賽', frames: found.keys.length, tried }; }
  else result.outcome = 'finished';
  return result;
}

async function verifyKart(browser, id) {
  const data = {};
  try { kartVisual(id); } catch (e) {
    if (!/missing/.test(String(e.message))) throw e;
    try { await cacheVisual(id); } catch (err) {
      if (err.part) return { outcome: 'needs-download', pending: { code: 'needs-download', text: `這台車的資料在還沒下載的遊戲資源檔 ${err.part} 裡`, files: [err.part] } };
      if (/not in the item table/.test(String(err.message))) return { outcome: 'excluded', exclude: { code: 'not-in-game', reason: '遊戲的物品表裡沒有這台車' } };
      return { outcome: 'data-failed', pending: { code: 'data-failed', text: '讀不到這台車的資料', message: String(err.message).slice(0, 300) } };
    }
  }
  let visual;
  try { visual = kartVisual(id); } catch (e) { return { outcome: 'data-failed', pending: { code: 'data-failed', text: '讀不到這台車的資料', message: String(e.message).slice(0, 300) } }; }
  const clips = visual.clipMs;
  if (!Array.isArray(clips) || clips.length !== 7 || !clips.every(v => Number.isFinite(v) && v > 0))
    return { outcome: 'no-clips', pending: { code: 'no-clips', text: '這台車的變形動畫片段長度還沒有（要從訓練器的車輛資料產生）' } };
  Object.assign(data, { pass: true, folder: visual.folder, clipMs: clips, transformTime: visual.transformTime });
  const result = { checks: { data } };
  if (!browser) return { ...result, outcome: 'tool-only' };

  const keysFile = opt('keys') ?? [path.join(PROJECT, 'runs/demo/ref.frames.json'), path.join(PROJECT, 'runs/demo/desert-117344.frames.json')].find(f => fs.existsSync(f));
  if (!keysFile) return { ...result, outcome: 'no-reference-keys', pending: { code: 'no-reference-keys', text: '沒有拿來比對的參考按鍵（runs/demo）' } };
  const j = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
  const all = validateInputs(Array.isArray(j) ? j : j.frames ?? j.inputs), frames = Math.min(all.length, 3000), keys = all.slice(0, frames);
  const track = /desert/.test(keysFile) ? 'desert_R01' : REFERENCE.track;
  const game = await openGame(browser, track, id);
  if (game.error) { await game.page.close(); return { ...result, outcome: 'load-failed', pending: { code: 'load-failed', text: '遊戲自己打不開這台車', message: String(game.error).slice(0, 300) } }; }
  let session;
  try { session = await TasSession.create({ track, vehicle: id, laps: 2, inputs: keys }); }
  catch (e) { await game.page.close(); return { ...result, outcome: 'data-failed', pending: { code: 'data-failed', text: '工具的物理建不出這台車', message: String(e.message).slice(0, 300) } }; }
  const same = await parity(game.page, session, keys, frames, false);
  await game.page.close();
  result.checks.parity = { pass: matches(same), track, frames, ...same };
  result.outcome = result.checks.parity.pass ? 'ok' : 'parity-mismatch';
  if (!result.checks.parity.pass) result.pending = { code: 'parity-mismatch', text: '工具的物理和遊戲跑出來的位置對不上，要查原因', maxDiff: same.maxDiff, at: same.at, first: same.first };
  return result;
}

async function control(browser) {
  const keysFile = [path.join(PROJECT, 'runs/demo/ref.frames.json'), path.join(PROJECT, 'runs/demo/desert-117344.frames.json')].find(f => fs.existsSync(f));
  if (!keysFile) return { outcome: 'no-reference-keys', pending: { code: 'no-reference-keys', text: '沒有拿來比對的參考按鍵（runs/demo）' } };
  const j = JSON.parse(fs.readFileSync(keysFile, 'utf8')), keys = validateInputs(Array.isArray(j) ? j : j.frames ?? j.inputs).slice(0, 3000);
  const track = /desert/.test(keysFile) ? 'desert_R01' : REFERENCE.track;
  const game = await openGame(browser, track, REFERENCE.kart);
  if (game.error) throw new Error(game.error);
  const session = await TasSession.create({ track, vehicle: REFERENCE.kart, laps: 2, inputs: keys });
  const straight = await parity(game.page, session, keys, keys.length, false);
  const changed = await parity(game.page, session, keys, keys.length, true);
  await game.page.close();
  const works = matches(straight) && !matches(changed);
  return { control: { works, sameKeys: straight, changedKeys: changed }, outcome: works ? 'control-ok' : 'control-broken' };
}

/**
 * Game against tool on one track with the given keys, no search for keys (--track X --keys F --parity-only [--frames N] [--kart K] [--detail A-B]),
 * the check for tracks whose keys are made elsewhere (moving obstacles, #26). With --control the same three more times, and each must be seen:
 * keys changed on the game side only (the kart differs), the obstacles' phase off by one frame (the triangles differ, the kart does not), and the
 * straight run must match.
 */
async function verifyKeys(browser, id, kart, controls) {
  const j = JSON.parse(fs.readFileSync(path.resolve(opt('keys')), 'utf8'));
  const keys = validateInputs(Array.isArray(j) ? j : j.frames ?? j.inputs).slice(0, Number(opt('frames') ?? Infinity));
  const game = await openGame(browser, id, kart);
  if (game.error) { await game.page.close(); return { outcome: 'load-failed', pending: { code: 'load-failed', text: String(game.error).slice(0, 300) } }; }
  const laps = (await game.page.evaluate(() => window.__game.trackInfo())).laps;
  const detail = opt('detail')?.split('-').map(Number);
  const run = async (perturb, shift) => {
    const session = await TasSession.create({ track: id, vehicle: kart, laps, inputs: keys });
    return parity(game.page, session, keys, keys.length, perturb, { shift, detail });
  };
  const straight = await run(false, 0);
  if (!controls) { await game.page.close(); return { laps, checks: { parity: { pass: matches(straight), frames: keys.length, ...straight } }, outcome: matches(straight) ? 'ok' : 'parity-mismatch' }; }
  const changedKeys = await run(true, 0), shifted = await run(false, 1);
  await game.page.close();
  const works = matches(straight) && !matches(changedKeys) && changedKeys.maxDiff > TOLERANCE
    && !matches(shifted) && shifted.maxDiff <= TOLERANCE && shifted.obstacles?.first != null;
  return { laps, control: { works, sameKeys: straight, changedKeys, obstaclesOneFrameOff: shifted }, outcome: works ? 'control-ok' : 'control-broken' };
}

const { chromium } = flag('no-game') ? {} : createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const browser = chromium ? await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] }) : null;
let out;
try {
  if (flag('parity-only') || (flag('control') && opt('track'))) out = await verifyKeys(browser, opt('track'), Number(opt('kart') ?? REFERENCE.kart), flag('control'));
  else if (flag('control')) out = await control(browser);
  else if (opt('track')) out = await verifyTrack(browser, opt('track'), Number(opt('kart') ?? REFERENCE.kart));
  else if (opt('kart')) out = await verifyKart(browser, Number(opt('kart')));
  else { console.error('usage: tas-verify-track.mjs --track <id> [--kart 1587] | --kart <id> | --control  [--web <origin>] [--no-game] [--keys-out <file>]'); process.exit(2); }
} catch (e) {
  out = { outcome: 'crashed', pending: { code: 'crashed', text: '驗證程式自己出錯了', message: String(e.stack ?? e).slice(0, 600) } };
} finally {
  await browser?.close();
}
if (out.keys && opt('keys-out')) { fs.mkdirSync(path.dirname(opt('keys-out')), { recursive: true }); fs.writeFileSync(opt('keys-out'), JSON.stringify(out.keys)); out.keysFile = opt('keys-out'); }
delete out.keys;
say(JSON.stringify(out));
process.exit(0);
