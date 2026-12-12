// issue #6 的回歸檢查：TAS 頁面照正常速度播放時，甩尾和氮氣的音效要和畫面同步。
// 先模擬一般的操作（閒置補快照、拖時間軸、暫停時逐格），再按播放鍵照 1× 播放幾段，記下：
//   - 遊戲畫面每一格什麼時候顯示（driver.seek 回傳的真實時間）；
//   - 每一格遊戲狀態裡的甩尾（physics.state.drifting，車子音效就是看它）和加速狀態（audioState：3/4 氮氣、10 雙重）；
//   - 車子音效每個 AudioBufferSourceNode 的 start／stop 呼叫，以及它實際開始出聲的時間（AudioContext 暫停時排的音，恢復時才響）。
// 通過條件（擁有者 2026-12-04 定的）：甩尾、氮氣開始的那格顯示時，對應的音效在前後 1 格（16 ms）內開始出聲；
// 另外甩尾是循環音，甩尾結束那格的前後 16 ms 內要停，播放中不能有多出來（沒有對應事件）的甩尾或氮氣音效。
// 只播放、不改按鍵，不動伺服器上的比賽。需要 tas 的 Vite（8790）和 tas-server（8791）在跑，以及 playwright-core
// （環境變數 PLAYWRIGHT_CORE 指到套件目錄，或能直接 import）。用法：
//   node tools/tas-audio-sync.mjs [--from 600] [--seconds 6] [--plays 3] [--web http://127.0.0.1:8790] [--log runs/audio-sync.json]
// 通過時結束碼 0，失敗時 1。紀錄（每格顯示時間、每個音效呼叫）寫到 --log。約 2–3 分鐘。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790'), from = Number(opt('from', 600)), seconds = Number(opt('seconds', 6));
const plays = Number(opt('plays', 3)), logPath = path.resolve(opt('log', 'runs/audio-sync.json'));
const requireFrom = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url);
const { chromium } = requireFrom('playwright-core');
const FRAME = 16, TOL = 16;

const browser = await chromium.launch({ channel: 'msedge', headless: true,
  args: ['--use-angle=d3d11', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', m => { if (m.type() === 'warning' || m.type() === 'error') console.log('[頁面]', m.text()); });
  page.on('pageerror', e => console.log('[頁面錯誤]', e.message));
  await page.goto(`${web}/`);
  await page.locator(".tab[data-page=editor]").click();
  await page.waitForFunction(() => window.__tas?.world?.ready && window.__tas.state.tel.x, null, { timeout: 180000 });
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 300000, polling: 500 });
  await page.evaluate(async () => {
    const S = window.__tas.store;
    window.__S = S;
    const w = window.__tas.world.frame.contentWindow, game = w.__game, app = game.app, ctx = app.audio.context;
    const now = () => performance.now(); // 外層頁面的真實時間（iframe 的 performance.now 是虛擬時鐘）
    const log = window.__audioLog = { nodes: [], ctx: [{ state: ctx.state, t: now() }], ticks: [], seeks: [] };
    ctx.addEventListener('statechange', () => log.ctx.push({ state: ctx.state, t: now() }));
    // 車子音效的種類：用 AudioBuffer 對照車子音效執行器（kart-audio-runtime.ts）的欄位。
    // 在兩次 tick 之間取：tick 裡 TAS 可能把 app.audio.kartAudio 換成不出聲的替身。
    const ka = app.audio.kartAudio, kinds = new Map([[ka.drift, 'drift'], [ka.dualBooster, 'dual']]);
    for (const [s, b] of ka.stateBuffers) if (s === 3 || s === 4) kinds.set(b, 'nitro');
    kinds.delete(undefined);
    const P = w.AudioBufferSourceNode.prototype, start = P.start, stop = P.stop, ids = new WeakMap();
    P.start = function (...a) {
      const kind = kinds.get(this.buffer);
      if (kind) { ids.set(this, log.nodes.length); log.nodes.push({ kind, start: now(), ctxState: ctx.state, stop: null }); }
      return start.apply(this, a);
    };
    P.stop = function (...a) {
      const i = ids.get(this);
      if (i !== undefined && log.nodes[i].stop === null) log.nodes[i].stop = now();
      return stop.apply(this, a);
    };
    // 每一次遊戲更新之後的狀態（格 = 虛擬時間相對 GO），以及每次 seek 顯示哪一格、什麼時候顯示完
    // 包在原型上：stages 物件本身在快照裡，加在它身上的欄位會被還原掉
    const proto = Object.getPrototypeOf(app.presenter.stages), update = proto.update;
    proto.update = function (...a) {
      const r = update.apply(this, a);
      const ph = app.session.physics;
      log.ticks.push({ frame: Math.round((a[0].nowMs - game.startAt) / 16), drifting: ph.state.drifting, audio: ph.audioState(), t: now() });
      return r;
    };
    const seek = game.seek;
    game.seek = function (f, v) { seek.call(this, f, v); log.seeks.push({ f, t: now(), playing: window.__tas.state.playing }); };
  });
  const settle = () => page.waitForFunction(() => { const { world, state } = window.__tas; return state.busy === 0 && !state.playing && world.lastSeek.frames === state.cursor; }, null, { polling: 50, timeout: 60000 });
  const jump = async f => { await page.evaluate(f => window.__S.setCursor(f), f); await settle(); };
  const play = page.locator('button.play');
  const windows = []; // 每段播放的 [開始, 結束] 真實時間
  for (let p = 0; p < plays; p++) {
    const start = from + p * Math.round(seconds * 1000 / FRAME);
    // 一般的操作：拖到後面、暫停時逐格走過幾格（AudioContext 這時是暫停的）、閒置讓背景補快照，再回來播放
    await jump(start + 150);
    for (let i = 0; i < 20; i++) { await page.keyboard.press('ArrowRight'); await settle(); }
    await page.waitForTimeout(1500);
    await jump(start);
    await page.waitForTimeout(1500);
    const t0 = await page.evaluate(() => performance.now());
    await play.click();
    await page.waitForTimeout(seconds * 1000);
    await play.click();
    const t1 = await page.evaluate(() => performance.now());
    windows.push([t0, t1]);
  }
  const data = await page.evaluate(() => ({ ...window.__audioLog, rate: window.__tas.state.rate }));
  if (data.rate !== 1) throw new Error(`播放速度是 ${data.rate}×，這個檢查要 1×`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, JSON.stringify({ windows, ...data }));

  // AudioContext 在 t 時是不是在跑；排在暫停時的音，從下一次恢復開始出聲
  const audibleFrom = t => {
    let state = data.ctx[0].state, last = data.ctx[0].t;
    for (const c of data.ctx) { if (c.t > t) { if (state === 'running') return t; if (c.state === 'running') return c.t; } state = c.state; last = c.t; }
    return state === 'running' ? t : Infinity;
  };
  const nodes = data.nodes.map(n => ({ ...n, heard: audibleFrom(n.start) }));
  const fmt = ms => `${ms >= 0 ? '+' : ''}${ms.toFixed(1)} ms`;
  const problems = [], offsets = { drift: [], driftEnd: [], nitro: [] };
  windows.forEach(([t0, t1], w) => {
    const seeks = data.seeks.filter(s => s.t > t0 && s.t < t1 && s.playing);
    if (seeks.length < 10) { problems.push(`第 ${w + 1} 段播放只顯示了 ${seeks.length} 格`); return; }
    const first = seeks[0].f - 1, lastF = seeks.at(-1).f;
    // 這段播放每一格的狀態：取播放期間最後一次算到那格的 tick
    const byFrame = new Map();
    for (const k of data.ticks) if (k.t > t0 && k.t < t1 + 50) byFrame.set(k.frame, k);
    const shownAt = F => seeks.find(s => s.f >= F)?.t; // 第 F 格出現在畫面上的時間（跳過的格算在下一次顯示）
    const inWindow = n => n.heard > seeks[0].t - 50 && n.heard < t1;
    const used = new Set(), boostChanges = []; // boostChanges：換成 3/4/10 的格的顯示時間（10 → 3 遊戲也會重播加速音）
    const expectStart = (kinds, F, label, bucket) => {
      const t = shownAt(F);
      const n = nodes.filter(n => kinds.includes(n.kind) && !used.has(n) && Math.abs(n.heard - t) <= TOL);
      if (!n.length) {
        const near = nodes.filter(n => kinds.includes(n.kind) && inWindow(n)).map(n => n.heard - t).sort((a, b) => Math.abs(a) - Math.abs(b))[0];
        problems.push(`第 ${w + 1} 段：第 ${F} 格${label}開始，16 ms 內沒有音效開始出聲（最近的 ${near === undefined ? '沒有' : fmt(near)}）`);
      } else { used.add(n[0]); bucket.push(n[0].heard - t); }
    };
    let prev = byFrame.get(first);
    for (let F = first + 1; F <= lastF; F++) {
      const cur = byFrame.get(F);
      if (!cur || !prev) { prev = cur ?? prev; continue; }
      const nitro = s => s === 3 || s === 4 || s === 10;
      if (cur.drifting && !prev.drifting) expectStart(['drift'], F, '甩尾', offsets.drift);
      if (nitro(cur.audio) && !nitro(prev.audio)) expectStart(['nitro', 'dual'], F, '氮氣', offsets.nitro);
      if (cur.audio === 10 && prev.audio !== 10 && nitro(prev.audio)) expectStart(['dual'], F, '雙重氮氣', offsets.nitro);
      if (nitro(cur.audio) && cur.audio !== prev.audio) boostChanges.push(shownAt(F));
      if (!cur.drifting && prev.drifting) {
        // 甩尾結束：這格顯示時，出聲中的甩尾音都要在 16 ms 內停掉
        const t = shownAt(F);
        const ringing = nodes.filter(n => n.kind === 'drift' && n.heard < t - TOL && (n.stop === null || n.stop > t + TOL || n.stop < n.heard));
        const stops = nodes.filter(n => n.kind === 'drift' && n.stop !== null && Math.abs(n.stop - t) <= TOL);
        if (ringing.length) problems.push(`第 ${w + 1} 段：第 ${F} 格甩尾結束，還有 ${ringing.length} 個甩尾音在響`);
        else if (stops.length) offsets.driftEnd.push(stops[0].stop - t);
      }
      prev = cur;
    }
    // 播放中出聲、卻沒有對應事件的甩尾或氮氣音效（第一格除外：播放開始時照當下的狀態補上，AudioContext 恢復後才出聲）
    for (const n of nodes) {
      if (!inWindow(n) || used.has(n) || n.start <= seeks[0].t) continue;
      if (n.kind !== 'drift' && boostChanges.some(t => Math.abs(n.heard - t) <= TOL)) continue;
      problems.push(`第 ${w + 1} 段：多出來的${n.kind === 'drift' ? '甩尾' : '氮氣'}音效（${fmt(n.heard - seeks[0].t)}，畫面上沒有對應的開始）${n.ctxState !== 'running' ? `，是在 AudioContext ${n.ctxState} 時排的` : ''}`);
    }
  });
  const summary = (name, a) => a.length ? `${name} ${a.length} 次，最大偏差 ${fmt(a.reduce((m, v) => (Math.abs(v) > Math.abs(m) ? v : m), 0))}` : `${name} 0 次`;
  console.log(`播放 ${windows.length} 段 × ${seconds} 秒：${summary('甩尾開始', offsets.drift)}；${summary('甩尾結束', offsets.driftEnd)}；${summary('氮氣開始', offsets.nitro)}`);
  if (!offsets.drift.length || !offsets.nitro.length) { problems.push('播放範圍裡沒有同時遇到甩尾和氮氣的開始，換 --from'); }
  for (const p of problems.slice(0, 40)) console.log('  ' + p);
  if (problems.length > 40) console.log(`  …共 ${problems.length} 個問題`);
  failed = problems.length > 0;
  console.log(failed ? `不同步：${problems.length} 個問題（紀錄 ${path.relative(process.cwd(), logPath)}）` : `同步（紀錄 ${path.relative(process.cwd(), logPath)}）`);
} catch (e) {
  console.error(e); failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
