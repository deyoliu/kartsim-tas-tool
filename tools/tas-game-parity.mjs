// 位置對照：瀏覽器裡「遊戲自己的比賽」（tas/game.html）用同一份按鍵從 GO 跑，和 tas-server 的 Node 遙測逐格比對。
// 需要 tas 的 Vite（8790）和 tas-server（8791）在跑，以及 playwright-core（環境變數 PLAYWRIGHT_CORE 指到套件目錄，
// 或能直接 import）。用法：
//   node tools/tas-game-parity.mjs [格數=全部] [--track village_R01] [--api http://127.0.0.1:8791] [--web http://127.0.0.1:8790]
// 輸出最大位置誤差（m）、發生的格、牆鐘時間；最大誤差 > 0.15 m 時結束碼 1。
import { createRequire } from 'node:module';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const api = opt('api', 'http://127.0.0.1:8791'), web = opt('web', 'http://127.0.0.1:8790');
const requireFrom = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url);
const { chromium } = requireFrom('playwright-core');

const info = await (await fetch(`${api}/api/info`)).json();
const inputs = (await (await fetch(`${api}/api/inputs`)).json()).inputs;
const frames = Number(args.find(a => /^\d+$/.test(a)) ?? inputs.length);
const tel = await (await fetch(`${api}/api/telemetry?from=0&to=${frames}`)).json();
const track = opt('track', info.track);

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(`${web}/game.html?track=${track}&vehicle=${info.vehicle}`);
  await page.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000 });
  const err = await page.evaluate(() => window.__gameError);
  if (err) throw new Error(err);
  const t0 = Date.now();
  const pos = await page.evaluate(({ inputs, frames }) => {
    const g = window.__game; g.setInputs(inputs); g.seek(frames, 0);
    return g.positions.map(p => [p.x, p.y, p.z]);
  }, { inputs, frames });
  let max = 0, at = 0;
  for (let k = 0; k <= frames && k < pos.length; k++) {
    const d = Math.hypot(pos[k][0] - tel.x[k], pos[k][1] - tel.y[k], pos[k][2] - tel.z[k]);
    if (d > max) { max = d; at = k; }
  }
  console.log(`${track} 車 ${info.vehicle}：${frames} 格，最大位置誤差 ${max.toExponential(3)} m（第 ${at} 格），瀏覽器 seek ${Date.now() - t0} ms`);
  process.exitCode = max > 0.15 ? 1 : 0;
} finally { await browser.close(); }
