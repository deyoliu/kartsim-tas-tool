// issue #2 的回歸檢查：改一格按鍵後，在伺服器回覆前就跳格，快照不能被安全網關掉，
// 而且伺服器回覆後，畫面的位置要和新遙測一致。最後復原（undo）改動，伺服器上的按鍵回到原樣。
// 需要 tas 的 Vite（8790）和 tas-server（8791）在跑，以及 playwright-core（環境變數 PLAYWRIGHT_CORE 指到套件目錄，
// 或能直接 import）。用法：
//   node tools/tas-edit-seek.mjs [--frame 3000] [--web http://127.0.0.1:8790]
// 通過時結束碼 0，失敗時 1。等快照補滿約 1 分鐘。
import { createRequire } from 'node:module';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790'), frame = Number(opt('frame', 3000));
const requireFrom = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url);
const { chromium } = requireFrom('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', m => { if (m.type() === 'warning') console.log('[頁面警告]', m.text()); });
  await page.goto(`${web}/`);
  await page.locator(".tab[data-page=editor]").click();
  await page.waitForFunction(() => window.__tas?.world?.ready && window.__tas.state.tel.x, null, { timeout: 180000 });
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 300000, polling: 500 });
  const r = await page.evaluate(async F => {
    const S = window.__tas.store;
    const { world, state } = window.__tas;
    
    const sleep = ms => new Promise(res => setTimeout(res, ms));
    const before = JSON.stringify(state.inputs);
    const edited = state.inputs[F].slice(); edited[0] = edited[0] ? 0 : 1;
    S.setCursor(F); await sleep(200);
    const pending = S.editFrames(F, [edited]);
    S.setCursor(F + 300); await sleep(300);         // 伺服器回覆前跳格（#2 的觸發條件）
    const offBeforeReply = world.snapshotsOff;
    await pending; await sleep(300);
    const p = world.position(F + 300), t = state.tel;
    const drift = Math.hypot(p.x - t.x[F + 300], p.y - t.y[F + 300], p.z - t.z[F + 300]);
    const off = world.snapshotsOff;
    S.undo(); await sleep(500);
    while (state.busy) await sleep(100);
    return { offBeforeReply, off, drift, restored: JSON.stringify(state.inputs) === before };
  }, frame);
  console.log(JSON.stringify(r));
  const ok = !r.offBeforeReply && !r.off && r.drift <= 1e-3 && r.restored;
  console.log(ok ? '通過' : '失敗');
  process.exitCode = ok ? 0 : 1;
} finally {
  await browser.close();
}
