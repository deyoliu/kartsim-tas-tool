// Replay-page check (PPO training panel's game view): a training race's best.frames.json plus the start slot offset in
// its best.json, played in KartSim's own game code from the 7 s countdown with one full tick per 16 ms (driver.verify,
// after setStartOffset), must finish at best.json's timeMs. Needs the TAS Vite (tas/launch.ps1 or `npm run dev` in tas/,
// http://127.0.0.1:8790) and playwright-core (PLAYWRIGHT_CORE=<package dir>). Plain node:
//   node tools/tas-replay-check.mjs <dir with best.frames.json + best.json> [more…] [--web <origin>]
// Exit 1 unless every folder finishes at its timeMs.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const w = args.indexOf('--web');
const web = w >= 0 ? args.splice(w, 2)[1] : 'http://127.0.0.1:8790';
if (!args.length) { console.error('usage: tas-replay-check.mjs <dir> [more…] [--web origin]'); process.exit(2); }
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
let failures = 0;
try {
  for (const dir of args) {
    const frames = JSON.parse(fs.readFileSync(path.join(dir, 'best.frames.json'), 'utf8'));
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'best.json'), 'utf8'));
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.goto(`${web}/game.html?track=${info.track}&vehicle=${info.vehicle}`);
    await page.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000 });
    const error = await page.evaluate(() => window.__gameError);
    if (error) throw new Error(error);
    const game = await page.evaluate(({ frames, offset }) => {
      const g = window.__game; g.setStartOffset(offset); g.setInputs(frames);
      const r = g.verify(frames.length);
      return { finishFrame: r.finishFrame, finishElapsedMs: r.finishElapsedMs };
    }, { frames, offset: info.offset ?? 0 });
    await page.close();
    const ok = game.finishElapsedMs === info.timeMs;
    if (!ok) failures++;
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${dir}: offset ${info.offset}, game finish frame ${game.finishFrame} (${game.finishElapsedMs} ms), recorded ${info.timeMs} ms\n`);
  }
} finally { await browser.close(); }
process.exit(failures ? 1 : 0);
