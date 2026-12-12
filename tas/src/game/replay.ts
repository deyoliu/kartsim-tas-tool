// 重播模式（game.html?replay=<按鍵檔網址>）：只播一份 .frames.json，從 GO 到完賽再加一小段 outro，播完從頭再來，
// 沒有編輯、快照與探索。遊戲自己的 3D 畫面一直重播一份按鍵（舊訓練面板用過，現在給 tools/tas-replay-check.mjs）。
// 按鍵檔旁邊的 best.json（同資料夾；沒有就不換）一變，馬上換成新的那份；best.json 的 offset 是這場的起跑槽位偏移（m，沒有就 0）。畫面照 1× 即時推進，不出聲。
// 每次開始播就 postMessage 給上層 { type: 'replay', info }，說明目前播的是哪一份（面板的標題用）；還沒有按鍵檔時 info 是 null。
import { clock } from './clock';

type Action = number[];
interface Driver { setStartOffset(m: number): void; setInputs(inputs: Action[], frames: number): void; restart(): void; advance(n: number, present: boolean, catchUp: number, keep: boolean): void; readonly cursor: number }
interface Info { timeMs: number; offset?: number; timesteps?: number; updated?: number; [k: string]: unknown }

const FRAME_MS = 16;
const OUTRO = 400;      // 完賽後再播的格數：歡呼與成績面板（遊戲在完賽後約 3 秒顯示）
const MAX_BURST = 4;    // 一次畫面更新最多追這麼多格；更慢的機器就慢動作，不跳格
const POLL_MS = 15000;
// ?fps=<n>: draw at most n frames per second (the replay still runs in real time, several ticks per drawn frame). The panel (PPO training) asks for 30 to leave CPU to the training.
const FPS_CAP = Number(new URLSearchParams(location.search).get('fps')) || 0;
const MIN_GAP_MS = FPS_CAP > 0 ? 1000 / FPS_CAP - 3 : 0;

export function startReplay(driver: Driver, framesUrl: string): void {
  const infoUrl = framesUrl.replace(/[^/]*$/, 'best.json');
  const get = async (url: string) => { const r = await fetch(url, { cache: 'no-store' }); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.json(); };
  let total = 0, acc = 0, last = 0, playing = false, current = '';
  const stamp = (i: Info) => `${i.timeMs}/${i.timesteps}/${i.updated}`;

  async function load(): Promise<void> {
    // The writer saves the frames, then the info file: info, frames, info again that matches means they belong together.
    let info: Info = await get(infoUrl).catch(() => ({ timeMs: 0 })), frames: Action[] = await get(framesUrl);
    for (let tries = 0; tries < 3; tries++) {
      const again: Info = await get(infoUrl).catch(() => info);
      if (stamp(again) === stamp(info)) break;
      info = again; frames = await get(framesUrl);
    }
    driver.setStartOffset(Number(info.offset ?? 0)); // 訓練回合的起跑槽位：從同一個位置開始才重現同一場
    driver.setInputs(frames, frames.length + OUTRO);
    total = frames.length + OUTRO;
    current = stamp(info);
    driver.restart();
    acc = 0; last = clock.real(); playing = true;
    window.parent.postMessage({ type: 'replay', info }, '*');
  }
  async function reload(): Promise<void> {
    playing = false;
    try { await load(); } catch (error) { window.parent.postMessage({ type: 'replay', info: null }, '*'); setTimeout(reload, 5000); } // no record yet
  }

  // A hidden or minimized panel pauses the view: this page's own visibility, or the panel's postMessage { type: 'panel-visibility', hidden }.
  let panelHidden = false, looping = false;
  const hidden = () => document.hidden || panelHidden;
  function wake(): void { if (!hidden() && !looping) { looping = true; last = clock.real(); requestAnimationFrame(frame); } }
  document.addEventListener('visibilitychange', wake);
  addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window.parent || e.data?.type !== 'panel-visibility') return;
    panelHidden = !!e.data.hidden; wake();
  });

  function frame(): void {
    if (hidden()) { looping = false; return; }   // stop asking for frames until shown again
    requestAnimationFrame(frame);
    if (!playing) return;
    const now = clock.real();
    if (now - last < MIN_GAP_MS) return;
    acc += Math.min(now - last, 100);
    last = now;
    const n = Math.min(Math.floor(acc / FRAME_MS), MAX_BURST);
    if (n === 0) return;
    acc = Math.min(acc - n * FRAME_MS, FRAME_MS);
    driver.advance(n, true, n, false);
    if (driver.cursor >= total) void reload(); // 播完：同一份從頭再來（新的最佳已經在下面的輪詢換掉了）
  }

  setInterval(async () => {
    try { if (stamp(await get(infoUrl)) !== current) void reload(); } catch { /* the server restarts: keep playing */ }
  }, POLL_MS);
  void reload();
  wake();
}
