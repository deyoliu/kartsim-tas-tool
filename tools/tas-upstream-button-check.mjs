// The 「上傳到 AI 榜」 button of the 匯入匯出 window (issue #11, tas/src/io.ts + upstream.ts + app/src/upstream/prepare.rs), checked on the REAL exe
// against the local stand-in (tools/upstream-standin.mjs). Nothing here reaches kartweb.app or any upstream server; the only account is the
// stand-in's dummy one (test-user / test-pass-123). The exe runs hidden on its own port with KARTSIM_TAS_TEST=<temp folder>, so the owner's
// real %LOCALAPPDATA%\kartsim-tas is never read or written (checked: its upstream files are the same before and after).
//   node tools/tas-upstream-button-check.mjs --exe <kartsim-tas.exe> [--port 8793] [--standin-port 8881]
//        [--keys <.frames.json>] [--expect <the Node exporter's .ai.json of the same keys>] [--track forest_I04] [--laps 3] [--ms 69040]
// Needs playwright-core (PLAYWRIGHT_CORE=<package dir>) and Edge. On the secondary machine run it in the logged-on desktop through the lock helper
// (C:\Users\Public\kt\k11z\k11z-button.cmd). Exit code 0 = all as expected.
// Checked, in the page of the exe (forest_I04, kart 1587, 3 laps, the keys loaded into the editor):
//   - no account saved: the button is there and disabled; saving the account in the 設定 tab (the real card) enables it
//   - a click asks 「上傳這場到 AI 榜？」; 取消 sends nothing; 上傳 shows a percent on the button, 0 to 100, a hidden game iframe while it races,
//     and ends with the toast 「已上傳 1:09.04」 (forest_I04; for another race the time of --ms); the iframe is gone; the button is back to its text and enabled
//   - the stand-in got ONE input file whose bytes are what the exe made (SHA-256), and that file's ticks, frames and race info equal the Node
//     exporter's file (only exportedAt and tas.source differ), then a `finished` result of 69040 ms with a replay
//   - a second click: 「這場已經傳過」 and the stand-in holds no second row
//   - keys cut short (no finish): the toast 「這場還沒有完賽」, no iframe is made and the stand-in saw no request at all
//   - wall-clock seconds of the whole upload; the owner's upstream files unchanged
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { exited } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';
import { startStandIn } from './upstream-standin.mjs';

const { values: opt } = parseArgs({ options: {
  exe: { type: 'string' }, port: { type: 'string', default: '8793' }, 'standin-port': { type: 'string', default: '8881' },
  keys: { type: 'string', default: 'C:\\Users\\Public\\kt\\k11\\forest_I04-b20.frames.json' },
  expect: { type: 'string', default: 'C:\\Users\\Public\\kt\\k11\\forest_I04-b20.ai.json' },
  track: { type: 'string', default: 'forest_I04' }, laps: { type: 'string', default: '3' }, ms: { type: 'string', default: '69040' },   // the race the keys make: forest_I04 3 laps 1:09.04; desert_R01 2 laps with desert-117344: --ms 117344
} });
if (!opt.exe) { console.error('usage: tas-upstream-button-check.mjs --exe <kartsim-tas.exe> [--port 8793] [--standin-port 8881] [--keys <file>] [--expect <file>] [--track <id>] [--laps <n>] [--ms <finish ms>]'); process.exit(2); }
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

const ACCOUNT = 'test-user', PASSWORD = 'test-pass-123';
const origin = `http://127.0.0.1:${opt.port}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TRACK = opt.track, LAPS = Number(opt.laps), MS = Number(opt.ms);
const TIME =`${Math.floor(MS / 60000)}:${String(Math.floor(MS / 1000) % 60).padStart(2, '0')}.${String(Math.floor(MS / 10) % 100).padStart(2, '0')}`; // m:ss.xx, the third decimal cut, as the page shows it
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`); };

const keys = JSON.parse(fs.readFileSync(opt.keys, 'utf8'));
const frames = Array.isArray(keys) ? keys : keys.inputs ?? keys.frames;
const expected = JSON.parse(fs.readFileSync(opt.expect, 'utf8'));
const standin = await startStandIn({ port: Number(opt['standin-port']) });
const profile = tempDir('upstream-button');
const realDir = path.join(process.env.REAL_LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? '', 'kartsim-tas');
const snapshot = () => ['upstream-account.bin', 'upstream-token.bin', 'upstream-runs'].map(n => { const f = path.join(realDir, n); return fs.existsSync(f) ? `${n}:${fs.statSync(f).size}:${fs.statSync(f).mtimeMs}` : `${n}:absent`; }).join(' ');
const realBefore = snapshot();
console.log(`owner's upstream files before: ${realBefore}; stand-in ${standin.url}; test folder ${profile}`);

const post = async (route, body) => {
  const res = await fetch(`${origin}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
  return { status: res.status, json: await res.json().catch(() => null) };
};

let proc = null, browser = null;
try {
  if (await fetch(`${origin}/api/upstream/account`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) throw new Error(`port ${opt.port} already answers; stop it first`);
  proc = spawn(path.resolve(opt.exe), [], { windowsHide: true, stdio: 'ignore', env: { ...process.env, KARTSIM_TAS_TEST: profile, KARTSIM_TAS_PORT: opt.port, KARTSIM_TAS_HIDDEN: '1', KARTSIM_UPSTREAM_URL: standin.url } });
  for (const end = Date.now() + 120000; ; await sleep(300)) {
    if (proc.exitCode !== null) throw new Error(`the exe exited with ${proc.exitCode}`);
    if (await fetch(`${origin}/api/boot`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok, () => false)) break;
    if (Date.now() > end) throw new Error('the exe never answered');
  }
  // the race the editor shows: forest_I04, kart 1587, 3 laps and the keys
  const opened = await post('/api/open', { track: TRACK, vehicle: 1587, laps: LAPS, inputs: frames });
  check('the exe opens the race with kart 1587 and the keys (the race finishes)', opened.status === 200 && opened.json?.summary?.finishFrame != null, `${opened.status} finishFrame ${JSON.stringify(opened.json?.summary?.finishFrame ?? opened.json)}`);

  browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // every prepare answer, with the input file the exe made (read the moment the answer arrives: the run folder goes after the upload)
  const prepared = [];
  page.on('response', r => {
    if (!r.url().endsWith('/api/upstream/prepare')) return;
    const entry = { status: r.status(), json: null, input: null };
    prepared.push(entry);
    void r.json().then(async j => { entry.json = j; if (j.id) entry.input = await fetch(`${origin}/api/upstream/runs/${j.id}/input`).then(x => x.text()); });
  });
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => window.__tasReady === true, null, { timeout: 300000, polling: 300 });
  await page.waitForFunction(() => window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 120000, polling: 300 });
  const shown = await page.evaluate(() => ({ track: window.__tas.state.info.track, vehicle: window.__tas.state.info.vehicle, finish: window.__tas.state.info.finishFrame }));
  check('the editor shows that race', shown.track === TRACK && shown.vehicle === 1587 && shown.finish != null, JSON.stringify(shown));

  const button = page.locator('.io-pane button.io-up');
  const openIo = async () => { await page.locator('.tab[data-page="editor"]').click(); await page.locator('.ed-br button[data-open="io"]').click(); await sleep(300); };
  const toastText = () => page.locator('.toast.on').textContent({ timeout: 100 }).catch(() => '');
  const waitToast = async (match, ms = 900000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const t = await toastText(); if (t && match(t)) return t; } return ''; };
  const gameFrames = () => page.evaluate(() => [...document.querySelectorAll('iframe')].filter(f => f.src.includes('airun=')).length);

  // ---- no account: disabled; the settings card enables it
  await openIo();
  check('the button is in the 匯入匯出 window with its text', (await button.count()) === 1 && (await button.textContent()) === '上傳到 AI 榜');
  check('no account saved: the button is disabled', await button.isDisabled());
  await page.locator('.tab[data-page="settings"]').click(); await sleep(300);
  await page.locator('input[name="upstream-account"]').fill(ACCOUNT);
  await page.locator('input[name="upstream-secret"]').fill(PASSWORD);
  await page.locator('.set-up button.primary').click(); await sleep(800);
  await openIo();
  check('after the account is saved in the 設定 tab the button is enabled', await button.isEnabled());
  check('the button has no title and its text is at least 15 px', await button.evaluate(b => !b.hasAttribute('title') && parseFloat(getComputedStyle(b).fontSize) >= 15));

  // ---- the question; cancel
  const mark0 = standin.log.length;
  await button.click();
  await page.locator('.confirm').waitFor({ timeout: 5000 });
  check('a click asks 「上傳這場到 AI 榜？」 with 上傳 and 取消', (await page.locator('.confirm .confirm-text').textContent()) === '上傳這場到 AI 榜？' && (await page.locator('.confirm .yes').textContent()) === '上傳' && (await page.locator('.confirm .no').textContent()) === '取消');
  await page.locator('.confirm .no').click(); await sleep(300);
  check('取消: nothing is prepared, no iframe, the stand-in saw nothing', prepared.length === 0 && (await gameFrames()) === 0 && standin.log.length === mark0 && (await button.textContent()) === '上傳到 AI 榜');

  // ---- the upload
  await sleep(5000); // the 「已儲存」 toast fades
  const percents = [], seenFrame = { max: 0 };
  let sampling = true;
  const sampler = (async () => { while (sampling) { const t = await button.textContent().catch(() => null); if (t && /%$/.test(t)) percents.push(Number(t.slice(0, -1))); seenFrame.max = Math.max(seenFrame.max, await gameFrames().catch(() => 0)); await sleep(120); } })();
  const began = Date.now();
  await button.click();
  await page.locator('.confirm .yes').click();
  const toast = await waitToast(t => t !== '');
  const wallS = (Date.now() - began) / 1000;
  sampling = false; await sampler;
  console.log(`  upload wall-clock ${wallS.toFixed(1)} s; button percents seen: ${[...new Set(percents)].join(' ')}`);
  check(`the toast says 「已上傳 ${TIME}」`, toast === `已上傳 ${TIME}`, toast);
  check('the button showed percents from the start to the end, in order', percents.length >= 8 && percents[0] <= 5 && percents.at(-1) >= 90 && percents.every((p, i) => i === 0 || p >= percents[i - 1]) && new Set(percents).size >= 6, `${percents.length} samples, ${[...new Set(percents)].length} different`);
  check('a hidden game iframe existed while it raced and is gone afterwards', seenFrame.max === 1 && (await gameFrames()) === 0, `most iframes at once ${seenFrame.max}`);
  await sleep(300);
  check('the button is back to its text and enabled', (await button.textContent()) === '上傳到 AI 榜' && await button.isEnabled());
  const landed = standin.log.slice(mark0).filter(e => e.method === 'POST' && e.path.startsWith('/api/ai-runs'));
  check('the stand-in got one input POST and one result POST, both 200', landed.length === 2 && landed.every(e => e.status === 200), landed.map(e => `${e.path}=${e.status}`).join(' '));
  const row = standin.runs.at(-1);
  check('the stand-in holds a finished run of the exported time with a replay, the track, kart 1587, the laps, speed 7', standin.runs.length === 1 && row.status === 'finished' && row.elapsedMs === MS && row.replay?.length > 0 && row.trackId === TRACK && row.kartId === 1587 && row.laps === LAPS && row.speed === 7 && row.booster === 0, `${row.status} ${row.elapsedMs} replay ${row.replay?.length} bytes ${row.filename}`);
  check('the file is named <track>-<kart>-<ms>.ai.json', row.filename === `${TRACK}-1587-${MS}.ai.json`, row.filename);
  // the file the exe made: the run folder is gone after the upload, so it was read when prepare answered (below, from the first answer's id)
  check('the page asked prepare once and it answered the finish time', prepared.length === 1 && prepared[0].status === 200 && prepared[0].json?.finishMs === MS && prepared[0].input !== null, JSON.stringify(prepared[0]?.json));
  const made = JSON.parse(prepared[0].input);
  const norm = f => { const c = structuredClone(f); delete c.exportedAt; delete c.tas.source; return JSON.stringify(c); };
  check('the input file the exe made equals the Node exporter\'s (exportedAt and tas.source aside): ticks, edges, frames, taps, race info', norm(made) === norm(expected), `${made.ticks.length} ticks, ${made.ticks.reduce((n, t) => n + t.edges.length, 0)} edges; the Node file ${expected.ticks.length} ticks`);
  check('the stand-in received exactly the bytes the exe made (SHA-256)', row.sourceHash === crypto.createHash('sha256').update(prepared[0].input, 'utf8').digest('hex'), row.sourceHash.slice(0, 16));

  // ---- a second click: the same keys are on the board
  await sleep(5000); // the first toast fades
  const mark1 = standin.log.length;
  await button.click();
  await page.locator('.confirm .yes').click();
  const again = await waitToast(t => t !== '');
  check('a second click: 「這場已經傳過」 and the stand-in holds no second row', again === '這場已經傳過' && standin.runs.length === 1, again);
  console.log(`  second click ${standin.log.length - mark1} stand-in requests`);

  // ---- keys that do not finish
  const cut = await post('/api/inputs', { inputs: frames.slice(0, 600) });
  check('the keys are cut to 600 frames', cut.status === 200);
  await sleep(6000); // the toast of the second click fades; the second race's iframe must be gone by now too
  const mark2 = standin.log.length, preparedBefore = prepared.length;
  await button.click();
  await page.locator('.confirm .yes').click();
  const unfinished = await waitToast(t => t.includes('完賽'), 120000);
  check('not a finish: the toast says 「這場還沒有完賽」', unfinished === '這場還沒有完賽', unfinished);
  check('not a finish: no iframe is made and the stand-in saw nothing', prepared.length === preparedBefore + 1 && (await gameFrames()) === 0 && standin.log.length === mark2 && (await button.isEnabled()));
  check('no page error', errors.length === 0, errors.join(' | ').slice(0, 300));
  check('the owner\'s upstream files are the same as before', snapshot() === realBefore, `${realBefore} -> ${snapshot()}`);
} catch (err) {
  failed++;
  console.log(`FAIL ${err.stack ?? err}`);
} finally {
  if (browser) await browser.close().catch(() => undefined);
  if (proc) {
    try { execFileSync('taskkill', ['/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
    if (!await exited(proc, 15000)) try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
    await exited(proc, 15000);
  }
  await standin.close();
  removeTemp(profile);
}
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
