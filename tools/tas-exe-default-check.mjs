// The exe's default replay (app/src/race.rs default_setup: runs/demo/desert-117344.frames.json, issue #11) opens and finishes: what /api/info answers, and what the
// editor page shows for it (the finish on the time line). Checked on the exe's server, hidden, port 8793, the test folder (tools/tas-exe-run.mjs passes --web):
//   node tools/tas-exe-run.mjs --exe <exe> tools/tas-exe-default-check.mjs [--frames 7334] [--keys <the default replay>]
// --keys: the file the exe should have read; the check compares the exe's inputs with it. Needs playwright-core (PLAYWRIGHT_CORE) and Edge.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: { web: { type: 'string' }, frames: { type: 'string', default: '7334' }, keys: { type: 'string' } } });
if (!opt.web) { console.error('usage: tas-exe-default-check.mjs --web <the exe origin> (through tools/tas-exe-run.mjs)'); process.exit(2); }
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const FINISH = Number(opt.frames);
const seconds = frames => frames * 0.016;
const hundredths = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(Math.floor(ms / 10) % 100).padStart(2, '0')}`;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const info = await fetch(`${opt.web}/api/info`).then(r => r.json());
console.log(`/api/info: track ${info.track} vehicle ${info.vehicle} laps ${info.laps} finishFrame ${info.finishFrame} frames ${info.frames}`);
check(info.track === 'desert_R01' && Number(info.vehicle) === 1587, 'the exe opens desert_R01 with kart 1587');
check(info.finishFrame === FINISH, `the default replay finishes at frame ${FINISH} (${seconds(FINISH).toFixed(3)} s), the exe says ${info.finishFrame}`);
check(info.illegal === null && info.simulated === info.finishFrame, `legal to the finish (illegal ${JSON.stringify(info.illegal)}, simulated ${info.simulated}, collisions ${info.collisions})`);
if (opt.keys) {
  const wanted = JSON.parse(fs.readFileSync(opt.keys, 'utf8'));
  check(info.frames === wanted.length, `the exe holds as many frames as ${path.basename(opt.keys)} (${info.frames} of ${wanted.length})`);
}

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${opt.web}/`);
  await page.waitForFunction(() => window.__tasReady === true, null, { timeout: 300000, polling: 300 });
  await page.waitForFunction(() => window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 120000, polling: 300 });
  const shown = await page.evaluate(() => ({ track: window.__tas.state.info.track, finish: window.__tas.state.info.finishFrame, frames: window.__tas.state.info.frames }));
  check(shown.track === 'desert_R01' && shown.finish === FINISH, `the page's state: finish frame ${shown.finish}, ${shown.frames} frames`);
  await page.locator('.tab[data-page="editor"]').click();
  await page.waitForTimeout(1500);
  const text = hundredths(FINISH * 16);
  const texts = await page.evaluate(t => [...document.querySelectorAll('body *')].filter(e => e.children.length === 0 && e.textContent && e.textContent.includes(t) && e.offsetParent !== null).map(e => `${e.className || e.tagName}: ${e.textContent.trim().slice(0, 60)}`), text);
  console.log(`  visible text with ${text}: ${JSON.stringify(texts)}`);
  check(texts.length > 0, `the editor shows the finish time ${text} (the time line's finish)`);
  await page.screenshot({ path: path.join(process.env.TEMP ?? '.', 'tas-exe-default-check.png') });
  check(errors.length === 0, `no page error ${errors.join(' | ').slice(0, 200)}`);
} finally { await browser.close().catch(() => undefined); }
console.log(failed === 0 ? 'ALL OK' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
