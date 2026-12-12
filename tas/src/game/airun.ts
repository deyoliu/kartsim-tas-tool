// AI 榜輸入檔模式（#11）：game.html?airun=<輸入檔網址>&airesult=<結果網址>[&player=<暱稱>][&track=<賽道>&vehicle=<車>]
// 把一份上游 AI 榜的輸入檔（kart-ai-live-trajectory-v1）交給上游自己的 AI 賽跑程式（client/src/timeattack/ai-race.ts）跑完，
// 不畫面、不出聲、不開編輯，結果和 .ksv 錄影就是榜上會收的那份。流程和 tools/tas-upstream-check.mjs 從外面做的一樣：
// 把 selection.aiRace 放進 app.startRace、用虛擬時鐘（clock.ts）一格一格推進、遊戲自己的 AIFrameClock 把畫面格換成 16 ms 的步。
// 和那支檢查不同的地方只有：迴圈每隔一小段就把主執行緒還給瀏覽器（同來源的 iframe 和工具的畫面共用一條執行緒），
// 而且頁面被藏起來（視窗最小化）也照跑。
//
// 訊息（window.parent.postMessage，type 都是 'airun'）：
//   { frame, of }                                  進度：輸入檔跑到第幾格、共幾格，一秒最多四次
//   { done: true, result, wallMs }                 跑完而且結果已經 POST 出去；result = { status, elapsedMs, runMs, runtimeVersion }
//   { error: '<一句話>', detail? }                 失敗；detail 給記錄檔看
// 結果 POST 到 airesult：JSON { result, replay }，replay 是 .ksv 位元組的 base64（這場沒有錄影就是空字串）。
// status：finished（elapsedMs = runMs = 完賽格數 × 16）、unfinished（elapsedMs 0，runMs = 輸入檔的長度）。
// runtimeVersion 由 vite.config.mjs 的 define 給上游的 ai-race.ts（tools/airun-version.mjs 說明內容）。
// 車手欄位用遊戲預設，只有 player 可以換（.ksv 裡的 recorderName 與 players[0].playerName）。
import { boot, type BootOptions } from './boot';
import { clock } from './clock';
import { AIFrameClock, parseAIInput, type AIInputRecording } from '@client/timeattack/ai-input-file';
import type { AIRaceRequest } from '@client/timeattack/ai-race';
import { replayBase64 } from '@client/timeattack/ranked-race';

const HZ = 60;           // 虛擬畫面的頻率，和 tools/tas-upstream-check.mjs 一樣
const START_MS = 100000; // 虛擬時鐘的起點
const SLICE_MS = 8;      // 連續跑這麼久（真實時間）就把主執行緒還出去
const REPORT_MS = 250;   // 進度訊息的最短間隔

class Failure extends Error {
  constructor(message: string, readonly detail?: string) { super(message); }
}
const tell = (message: Record<string, unknown>): void => window.parent.postMessage({ type: 'airun', ...message }, '*');
const nextTask = (): Promise<void> => {
  // MessageChannel 不像 setTimeout 會在藏起來的頁面被拉長到一秒一次
  const channel = new MessageChannel();
  return new Promise(resolve => { channel.port1.onmessage = () => resolve(); channel.port2.postMessage(null); });
};

async function readInput(url: string): Promise<AIInputRecording> {
  const response = await fetch(url, { cache: 'no-store' }).catch(error => { throw new Failure('讀不到指法檔', String(error)); });
  if (!response.ok) throw new Failure('讀不到指法檔', `${url}: ${response.status}`);
  try { return parseAIInput(new Uint8Array(await response.arrayBuffer())); }
  catch (error) { throw new Failure('指法檔不能用', (error as Error)?.message); }
}

/** One race: the game's own restart, then page frames on the virtual clock until upstream's code has a result. */
async function race(app: any, request: AIRaceRequest, input: AIInputRecording): Promise<void> {
  const presenter = app.presenter;
  presenter.presentationDisposed = true; // 停掉遊戲自己的畫面迴圈（如 driver.ts）
  presenter.presentationScheduler?.dispose();
  Object.getPrototypeOf(app).returnToReady = async () => undefined; // 遊戲在完賽後會自己回準備畫面
  const muted = new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : () => undefined) });
  app.audio.interfaceAudio = muted;
  let t = START_MS;
  clock.set(t);
  presenter.stages.enter();
  const stage = presenter.currentRaceStage;
  const kartAudio = app.audio.kartAudio;
  app.audio.kartAudio = muted;
  try { stage.restartRace(); } finally { app.audio.kartAudio = kartAudio; } // 遊戲自己的重來：生命週期、AI 請求（resetAIRace）、倒數
  if (stage.action2D) stage.action2D.scheduleStart = () => undefined; // 不要 3-2-1 的橫幅
  const step = 1000 / HZ, limit = Math.ceil((7000 + input.durationMs + 20000) / step);
  let frames = 0, reported = 0;
  const one = (): void => {
    clock.set(t);
    const nowMs = Math.trunc(t) >>> 0;
    presenter.redrawOnly = false;
    presenter.frameTimeSeconds = Math.max(0, nowMs / 1000 - presenter.previousRenderTime);
    presenter.previousRenderTime = nowMs / 1000;
    presenter.stages.enter();
    const live = app.audio.kartAudio;
    app.audio.kartAudio = muted;
    try { presenter.stages.update({ nowMs, rawMs: nowMs }); } finally { app.audio.kartAudio = live; }
    t += step;
    frames++;
  };
  while (!request.result && frames < limit) {
    const until = clock.real() + SLICE_MS;
    do one(); while (!request.result && frames < limit && clock.real() < until);
    if (clock.real() - reported >= REPORT_MS) { reported = clock.real(); tell({ frame: request.cursor, of: input.ticks.length }); }
    await nextTask();
  }
  clock.set(null);
  if (request.error) throw new Failure('結果沒有算出來', request.error);
  if (!request.result) throw new Failure('賽跑沒有結果', `no result after ${frames} frames, cursor ${request.cursor}`);
}

export async function runAIRace(app: any, q: URLSearchParams, options: BootOptions, log: (message: string) => void): Promise<void> {
  const began = clock.real();
  try {
    // 遊戲在頁面藏起來時會暫停 AI 賽跑（stage-update.ts 讀 document.hidden）；這個頁面不靠畫面，藏起來也要跑
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    // 這個頁面不出聲：節點連不到輸出（開機時的引擎聲、倒數數字也是），AudioContext 照常跑，遊戲的啟動不會卡在等音訊
    const connect = AudioNode.prototype.connect as any;
    (AudioNode.prototype as any).connect = function (this: AudioNode, destination: unknown, ...rest: unknown[]) {
      return destination instanceof AudioDestinationNode ? destination : connect.call(this, destination, ...rest);
    };
    const inputUrl = q.get('airun')!, resultUrl = q.get('airesult');
    if (!resultUrl) throw new Failure('沒有結果網址');
    const input = await readInput(inputUrl);
    // 賽道與車以輸入檔為準；網址上給了就必須一致
    if (q.has('track') && q.get('track')!.toLowerCase() !== input.trackId.toLowerCase()) throw new Failure('賽道和指法檔不同', `${q.get('track')} / ${input.trackId}`);
    if (q.has('vehicle') && Number(q.get('vehicle')) !== input.kartId) throw new Failure('車和指法檔不同', `${q.get('vehicle')} / ${input.kartId}`);
    options.track = input.trackId; options.vehicle = input.kartId;
    const request: AIRaceRequest = { id: 1, input, cursor: 0, clock: new AIFrameClock(), restore() {}, onReturn() {}, onResult() {} };
    const startRace = app.startRace;
    app.startRace = function (this: unknown, selection: Record<string, unknown>) { selection.aiRace = request; return startRace.call(this, selection); };
    const player = q.get('player');
    if (player && app.records) { // .ksv 裡的車手名：遊戲取自 records.currentEquipment()
      const current = app.records.currentEquipment.bind(app.records);
      app.records.currentEquipment = () => { const equipment = current(); return equipment && { ...equipment, playerName: player }; };
    }
    try { await boot(app, options, log); }
    catch (error) { throw new Failure('遊戲畫面載入失敗', String((error as Error)?.stack ?? error)); }
    const laps = app.track?.data?.lapTarget;
    if (laps !== input.laps) throw new Failure('圈數和指法檔不同', `game ${laps} / file ${input.laps}`);
    await race(app, request, input);
    const { status, elapsedMs, runMs, runtimeVersion } = request.result!;
    const result = { status, elapsedMs, runMs, runtimeVersion };
    const body = JSON.stringify({ result, replay: request.replay ? replayBase64(request.replay) : '' });
    const response = await fetch(resultUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      .catch(error => { throw new Failure('結果沒有送出', String(error)); });
    if (!response.ok) throw new Failure('結果沒有送出', `${resultUrl}: ${response.status}`);
    tell({ frame: input.ticks.length, of: input.ticks.length });
    tell({ done: true, result, wallMs: Math.round(clock.real() - began) });
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure('賽跑中斷了', String((error as Error)?.stack ?? error));
    (window as unknown as Record<string, unknown>).__gameError = `${failure.message}: ${failure.detail ?? ''}`;
    console.error(error);
    tell({ error: failure.message, detail: failure.detail });
  }
}
