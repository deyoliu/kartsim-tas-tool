// 遊戲畫面頁：啟動「遊戲自己的」應用（external/KartSim/client/src/generated/app.js 的 Bf0），
// 只把登入、Ready 畫面和整份車庫目錄這幾步換掉，之後的開賽（startRace）、賽道與車子與車手組裝、
// 每格的更新與繪製、HUD 都是遊戲原本的程式。物理與輸入的推進由 driver.ts 接手。
import './clock';
import { boot, type BootOptions } from './boot';
import { createDriver } from './driver';

const q = new URLSearchParams(location.search);
const options: BootOptions = {
  track: q.get('track') ?? 'desert_R01',
  vehicle: Number(q.get('vehicle') ?? 1587),
  character: Number(q.get('character') ?? 3), // 3 黑妞（Dizni）；1 宝宝、2 皮蛋、4 葱头、5 胖墩
};
const w = window as unknown as Record<string, unknown>;
w.__gameLog = [] as string[];
w.__gameLogAt = [] as number[]; // epoch ms of each entry: tools/tas-bench.mjs splits the startup with them
const log = (m: string) => { (w.__gameLog as string[]).push(m); (w.__gameLogAt as number[]).push(performance.timeOrigin + performance.now()); console.log(m); };

// 遊戲在建構子最後一步呼叫 loadVersionedResources()；建構前 window.__kartRenderQaApp 先被設定，
// 在這裡把那一步換成我們的啟動流程。
let app: unknown;
Object.defineProperty(window, '__kartRenderQaApp', {
  configurable: true,
  get: () => app,
  set(value: Record<string, unknown>) {
    app = value;
    value.loadVersionedResources = async () => {
      // ?airun=<輸入檔網址>&airesult=<結果網址>：不開編輯，只用上游的 AI 賽跑程式跑一份 AI 榜的輸入檔（airun.ts）。
      if (q.has('airun')) {
        void import('./airun').then(m => m.runAIRace(value, q, options, log), () => window.parent.postMessage({ type: 'airun', error: '遊戲畫面載入失敗' }, '*'));
        return;
      }
      try {
        const info = await boot(value, options, log);
        w.__gameInfo = info;
        // ?native=1：不接手遊戲自己的畫面迴圈（畫面對照的基準用，由 Playwright 的假時鐘推進）。
        const driver = q.has('native') ? { info, app: value } : createDriver(value, info);
        w.__game = driver;
        // ?replay=<.frames.json 網址>：只重播那份按鍵（PPO 訓練面板用），沒有編輯與快照。
        if (q.has('replay') && 'restart' in driver) void import('./replay').then(m => m.startReplay(driver as never, q.get('replay')!));
        w.__gameReady = true;
      } catch (error) {
        console.error(error);
        w.__gameError = String((error as Error)?.stack ?? error);
      }
    };
  },
});

await import('@client/generated/world.js');
await import('@client/generated/app.js');
