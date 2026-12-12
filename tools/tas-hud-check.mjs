// issue #7 的回歸檢查：TAS 頁面的遊戲畫面在各種跳格操作後，儀表盤、圈數、名次要和「從起跑一格一格播放到同一格」的畫面一致。
// 四種操作各做 N 次（預設 20）：拖時間軸、◀1／▶1、改按鍵後跳格、播放後暫停。每次截下遊戲畫面，
// 之後另開一頁 game.html（不用快照）從 GO 逐格播放到同樣的格截圖，比 HUD 的區域。兩頁都不畫 3D 世界（天空、賽道、車、
// 甩尾痕、粒子，見 hideWorld）：粒子是隨機的，甩尾痕在跳格後本來就可能不同，都不是這裡要比的；HUD 照常更新和繪製。
// 改按鍵用「不改變比賽的改法」：某鍵這一格是 1（按下）、前一格是 0（放開）時改成 2（重按），按鍵事件完全相同，
// 所以基準不用重算；但頁面仍會把它當成改動（快照作廢、從編輯點前的快照重算）。每次改完都復原（undo）並確認按鍵回到原樣。
// 需要 tas 的 Vite（8790）和 tas-server（8791）在跑，以及 playwright-core（環境變數 PLAYWRIGHT_CORE 指到套件目錄，
// 或能直接 import）。用法：
//   node tools/tas-hud-check.mjs [--count 20] [--seed 7] [--web http://127.0.0.1:8790] [--out runs/hud-check]
// 全部一致時結束碼 0，否則 1。不一致的截圖（實際與基準）存到 --out（每次執行先清空）。約 5 分鐘。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790'), count = Number(opt('count', 20)), out = path.resolve(opt('out', 'runs/hud-check'));
const requireFrom = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url);
const { chromium } = requireFrom('playwright-core');

// HUD 的區域（畫面寬高的比例）：下方儀表盤、右上圈數與時間、左邊名次、左上道具欄
const REGIONS = {
  gauge: [0.373, 0.824, 0.631, 1], lap: [0.824, 0, 1, 0.206], rank: [0, 0.206, 0.167, 0.389], slots: [0, 0, 0.135, 0.13],
};
const PIXEL = 40;     // 某個顏色分量差超過這個值算不同
const TOLERANCE = 0.01; // 區域裡不同的像素比例上限

/** 在遊戲的 renderer 上略過 3D 世界（天空與主場景）和動態模糊，只留 HUD。比賽與 HUD 的更新不受影響。 */
function hideWorld(app) {
  const renderer = app.renderer, render = renderer.render;
  renderer.render = function (scene, camera) {
    const host = app.presenter.currentRaceStage?.host;
    if (host && (scene === host.scene || scene === host.getTrack().skydome)) { this.clear(); return; }
    return render.call(this, scene, camera);
  };
  const blur = app.session?.kartMotionBlur;
  if (blur) blur.render = () => undefined;
}

let seed = Number(opt('seed', 7)) >>> 0;
const random = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a, b) => a + Math.floor(random() * (b - a + 1));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
let failed = false, pendingEdit = null; // 改了還沒復原的格 { e, frame }：出錯或頁面重新載入時用原本的按鍵寫回
try {
  // ------------------------------------------------------------ TAS 頁面上的操作
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', m => { if (m.type() === 'warning') console.log('[頁面警告]', m.text()); });
  await page.goto(`${web}/`);
  await page.locator(".tab[data-page=editor]").click();
  await page.waitForFunction(() => window.__tas?.world?.ready && window.__tas.state.tel.x, null, { timeout: 180000 });
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 300000, polling: 500 });
  await page.evaluate(async () => {
    const S = window.__tas.store;
    window.__S = S;
  });
  await page.evaluate(src => (0, eval)(`(${src})`)(window.__tas.world.game.app), hideWorld.toString());
  // Vite 偵測到原始碼改動時會重新載入頁面，之後的截圖就不是這次跳格的結果了
  let reloaded = false;
  page.on('framenavigated', f => { if (f === page.mainFrame()) reloaded = true; });
  const { inputs, last, track, vehicle } = await page.evaluate(() => {
    const { state } = window.__tas;
    return { inputs: state.inputs, last: window.__S.last(), track: state.info.track, vehicle: state.info.vehicle };
  });
  const original = JSON.stringify(inputs);
  const frameEl = page.locator('.ed-view iframe.game-frame'), box = await frameEl.boundingBox();
  const size = { width: Math.round(box.width), height: Math.round(box.height) };
  const timeline = await page.locator('canvas.tl-canvas').boundingBox();

  /** 等畫面顯示游標那格、伺服器沒有待回的請求，再等兩個動畫格讓畫面送出。 */
  const settle = async () => {
    await page.waitForFunction(() => { const { world, state } = window.__tas; return state.busy === 0 && !state.playing && world.lastSeek.frames === state.cursor; }, null, { polling: 50, timeout: 60000 });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  };
  const cursor = () => page.evaluate(() => window.__tas.state.cursor);
  const jump = async f => { await page.evaluate(f => window.__S.setCursor(f), f); await settle(); };
  const shots = []; // { op, i, frame, png }
  const shoot = async (op, i) => { await settle(); shots.push({ op, i, frame: await cursor(), png: await frameEl.screenshot() }); };

  // 拖時間軸：按下、拖過幾個位置、放開
  const xOf = f => timeline.x + (f / last) * timeline.width, yOf = timeline.y + timeline.height / 2;
  for (let i = 0; i < count; i++) {
    const a = pick(1, last - 1), b = pick(1, last - 1);
    await page.mouse.move(xOf(a), yOf); await page.mouse.down();
    await page.mouse.move(xOf(b), yOf, { steps: 8 }); await page.mouse.up();
    await shoot('drag', i);
  }
  // ◀1／▶1：每 5 下換一個起點，起點在關鍵格（每 60 格）前 2 格，走過關鍵格再走回來
  const next = page.locator('button[data-act="next"]'), prev = page.locator('button[data-act="prev"]');
  for (let i = 0; i < count; i++) {
    if (i % 5 === 0) await jump(pick(2, Math.floor((last - 5) / 60)) * 60 - 2);
    await ([0, 1, 2].includes(i % 5) ? next : prev).click();
    await shoot('step', i);
  }
  // 改按鍵後跳格：改第 E 格，伺服器回覆前就跳到 E 之後，回覆後截圖，再復原
  const neutral = [];
  for (let f = 1; f < last - 250; f++) for (let k = 1; k <= 4; k++) if (inputs[f][k] === 1 && inputs[f - 1][k] === 0) neutral.push([f, k]);
  if (neutral.length < count) throw new Error(`找不到 ${count} 個不改變比賽的改法（只有 ${neutral.length} 個）`);
  for (let i = 0; i < count; i++) {
    const [e, k] = neutral[pick(0, neutral.length - 1)], t = e + pick(1, 240);
    await jump(e);
    pendingEdit = { e, frame: inputs[e] };
    const moved = await page.evaluate(async ([e, k, t]) => {
      const S = window.__S, { state } = window.__tas;
      const before = [state.tel.x[t], state.tel.z[t]];
      const edited = state.inputs[e].slice(); edited[k] = 2;
      const pending = S.editFrames(e, [edited]);
      S.setCursor(t);
      await pending;
      return Math.hypot(state.tel.x[t] - before[0], state.tel.z[t] - before[1]);
    }, [e, k, t]);
    if (moved > 0) { console.log(`改第 ${e} 格的第 ${k} 個值改變了比賽（第 ${t} 格差 ${moved} m），基準不適用`); failed = true; }
    await shoot('edit', i);
    await page.evaluate(() => window.__S.undo());
    await settle();
    if (await page.evaluate(([e, f]) => JSON.stringify(window.__tas.state.inputs[e]) === JSON.stringify(f), [e, inputs[e]])) pendingEdit = null;
  }
  // 播放：從隨機的格播放一小段後暫停
  const play = page.locator('button.play');
  for (let i = 0; i < count; i++) {
    await jump(pick(1, last - 120));
    await play.click(); await page.waitForTimeout(pick(200, 1200)); await play.click();
    await shoot('play', i);
  }
  const after = await page.evaluate(() => ({ inputs: JSON.stringify(window.__tas.state.inputs), off: window.__tas.world.snapshotsOff }));
  if (after.inputs !== original) { console.log('按鍵沒有復原！'); failed = true; }
  if (after.off) console.log('注意：安全網關掉了快照（之後的跳格都從 GO 重算）');
  await page.close();
  if (reloaded) throw new Error('TAS 頁面途中被重新載入（Vite 偵測到原始碼改動），這次的截圖不可信，請重跑');

  // ------------------------------------------------------------ 基準：從 GO 逐格播放到同樣的格
  const ref = await browser.newPage({ viewport: size });
  let refReloaded = false;
  await ref.goto(`${web}/game.html?track=${encodeURIComponent(track)}&vehicle=${vehicle}`);
  await ref.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000 });
  const err = await ref.evaluate(() => window.__gameError);
  if (err) throw new Error(err);
  ref.on('framenavigated', f => { if (f === ref.mainFrame()) refReloaded = true; });
  await ref.evaluate(([inputs, src]) => { const g = window.__game; (0, eval)(`(${src})`)(g.app); g.distrustSnapshots(); g.setInputs(inputs); }, [inputs, hideWorld.toString()]);
  const refs = new Map();
  for (const f of [...new Set(shots.map(s => s.frame))].sort((a, b) => a - b)) {
    await ref.evaluate(f => { const g = window.__game; for (let k = Math.max(1, g.cursor + 1); k <= f; k++) g.seek(k); if (g.cursor !== f) g.seek(f); }, f);
    await ref.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    refs.set(f, await ref.screenshot());
  }
  if (refReloaded) throw new Error('基準頁途中被重新載入（Vite 偵測到原始碼改動），基準截圖不可信，請重跑');
  await ref.close();
  const cmp = await browser.newPage(); // 比對用空白頁：不會被 Vite 重新載入

  // ------------------------------------------------------------ 比對 HUD 區域（在瀏覽器裡解 PNG）
  const results = [];
  for (const s of shots) {
    const diff = await cmp.evaluate(async ([a, b, regions, pixel]) => {
      const load = async b64 => { const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob()); const c = new OffscreenCanvas(bmp.width, bmp.height); const x = c.getContext('2d'); x.drawImage(bmp, 0, 0); return x.getImageData(0, 0, bmp.width, bmp.height); };
      const [p, q] = await Promise.all([load(a), load(b)]);
      if (p.width !== q.width || p.height !== q.height) return { size: `${p.width}x${p.height} vs ${q.width}x${q.height}` };
      const r = {};
      for (const [name, [x0, y0, x1, y1]] of Object.entries(regions)) {
        let bad = 0, n = 0;
        for (let y = Math.floor(y0 * p.height); y < Math.floor(y1 * p.height); y++) for (let x = Math.floor(x0 * p.width); x < Math.floor(x1 * p.width); x++) {
          const i = (y * p.width + x) * 4; n++;
          if (Math.abs(p.data[i] - q.data[i]) > pixel || Math.abs(p.data[i + 1] - q.data[i + 1]) > pixel || Math.abs(p.data[i + 2] - q.data[i + 2]) > pixel) bad++;
        }
        r[name] = bad / n;
      }
      return r;
    }, [s.png.toString('base64'), refs.get(s.frame).toString('base64'), REGIONS, PIXEL]);
    const ok = !diff.size && Object.values(diff).every(v => v <= TOLERANCE);
    results.push({ ...s, diff, ok });
    if (!ok || s.i === 0) {
      const name = `${s.op}-${String(s.i).padStart(2, '0')}-f${s.frame}`;
      fs.writeFileSync(path.join(out, `${name}-page.png`), s.png);
      fs.writeFileSync(path.join(out, `${name}-ref.png`), refs.get(s.frame));
    }
  }
  for (const op of ['drag', 'step', 'edit', 'play']) {
    const rs = results.filter(r => r.op === op), bad = rs.filter(r => !r.ok);
    const worst = Math.max(...rs.flatMap(r => Object.values(r.diff).filter(v => typeof v === 'number')));
    console.log(`${op}: ${rs.length - bad.length}/${rs.length} 一致，最大不同像素比例 ${(worst * 100).toFixed(2)}%` +
      (bad.length ? `；不一致的格 ${bad.map(r => `${r.frame}(${Object.entries(r.diff).filter(([, v]) => typeof v !== 'number' || v > TOLERANCE).map(([k, v]) => `${k} ${typeof v === 'number' ? (v * 100).toFixed(0) + '%' : v}`).join(' ')})`).join('、')}` : ''));
    if (bad.length) failed = true;
  }
  console.log(`截圖：${out}`);
  console.log(failed ? '失敗' : '通過');
} finally {
  if (pendingEdit) await restore(pendingEdit);
  await browser.close();
}
process.exitCode = failed ? 1 : 0;

/** 出錯時把改過的那一格寫回原本的按鍵（另開一頁，用頁面自己的 store 送給伺服器）。 */
async function restore({ e, frame }) {
  const b = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const p = await b.newPage();
    await p.goto(`${web}/`);
    await p.locator(".tab[data-page=editor]").click();
    await p.waitForFunction(() => window.__tas?.state?.inputs?.length, null, { timeout: 180000 });
    const ok = await p.evaluate(async ([e, frame]) => {
      const S = window.__tas.store, { state } = window.__tas;
      if (JSON.stringify(state.inputs[e]) !== JSON.stringify(frame)) await S.editFrames(e, [frame]);
      while (state.busy) await new Promise(r => setTimeout(r, 100));
      return JSON.stringify(state.inputs[e]) === JSON.stringify(frame);
    }, [e, frame]);
    console.log(ok ? `第 ${e} 格的改動已寫回原本的按鍵` : `第 ${e} 格沒能寫回原本的按鍵 ${JSON.stringify(frame)}，請手動復原`);
  } finally { await b.close(); }
}
