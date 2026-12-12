// 3D 畫面：一個 iframe 放遊戲自己的計時賽場景（tas/game.html，由 tas/src/game/ 用遊戲的 startRace 組裝）。
// 賽道、車子、車手、特效、HUD 都是遊戲自己的程式畫的，這裡只負責「把第 f 格之後的狀態顯示出來」：
// 按鍵（state.inputs）是唯一的真相，iframe 裡的遊戲用同一份按鍵從 GO 重跑，位置和 Node 遙測一致（見 docs/tas-design.md）。
import type { Frame } from './store';

interface GameDriver {
  info: { track: string; vehicle: number; kart: { title: string }; characterEntry: { title: string } };
  cursor: number;
  positions: Array<{ x: number; y: number; z: number }>;
  lastSeek: { frames: number; ms: number; from: number };
  setInputs(inputs: Frame[], frames: number): void;
  setPreviousBest(ms: number | null): void;
  seek(frame: number, validFrom: number): void;
  render(): void;
  setAudio(audio: { volume: number; muted: boolean; running: boolean }): void;
  work(budgetMs: number): boolean;
  distrustSnapshots(): void;
  verify(frames: number): { finishFrame: number | null };
  reset(): void;
  stats(): { every: number; ready: boolean; discovering: boolean; keyframes: number[]; job: number };
  setStartOffset(m: number): void;
  restart(): void;
  advance(n: number, present: boolean, catchUp: number, keep: boolean): void;
}
interface GameWindow extends Window { __game?: GameDriver; __gameReady?: boolean; __gameError?: string; __gameLog?: string[] }

const STEPS = 6; // 啟動時 log 的行數（讀取資源索引 → 比賽資源就緒），用來估進度

/** 16:9 的畫面框在格子裡盡量放大，大小與位置取整數像素（畫面截圖才和遊戲自己的頁面逐像素同大小，tools/tas-hud-check.mjs）。 */
export function fitView16(slot: HTMLElement, view: HTMLElement): void {
  new ResizeObserver(() => {
    const cw = slot.clientWidth, ch = slot.clientHeight, w = Math.floor(Math.min(cw, ch * 16 / 9) / 2) * 2, hh = Math.round(w * 9 / 16);
    Object.assign(view.style, { width: `${w}px`, height: `${hh}px`, left: `${Math.floor((cw - w) / 2)}px`, top: `${Math.floor((ch - hh) / 2)}px` });
  }).observe(slot);
}

export class GameView {
  private readonly frame = document.createElement('iframe');
  private game?: GameDriver;
  /** 瀏覽器端遊戲目前用的按鍵（自己的一份拷貝）。和 state.inputs 第一個不同的格 = 要重跑的起點。 */
  private used: Frame[] = [];
  private frames = 0;
  private best: number | null = null;
  lastSeek = { frames: 0, ms: 0, from: 0 };
  /** 畫面的框大小變了、遊戲自己也改完畫布之後呼叫（編輯器在這裡把目前這一格整格重畫）。 */
  onResize?: () => void;

  constructor(readonly element: HTMLElement) {
    this.frame.className = 'game-frame';
    this.frame.setAttribute('allow', 'autoplay');
    // 大小變了（換版面、縮放視窗）：遊戲自己的 resize 在這之後才改畫布大小、把剛畫的清掉，所以過兩個動畫格再請擁有者整格重畫一次（onResize）
    new ResizeObserver(() => { this.game?.render(); requestAnimationFrame(() => requestAnimationFrame(() => this.onResize?.())); }).observe(element);
  }

  /** The iframe exists from the first load on: a view that is never loaded (輕量 mode) has no document at all. */
  async load(track: string, vehicle: number, progress: (value: number, message: string) => void): Promise<void> {
    if (!this.frame.isConnected) this.element.append(this.frame);
    this.frame.src = `/game.html?track=${encodeURIComponent(track)}&vehicle=${vehicle}`;
    const win = () => this.frame.contentWindow as GameWindow | null;
    for (;;) {
      const w = win();
      if (w?.__gameError) throw new Error(w.__gameError.split('\n')[0]);
      if (w?.__gameReady && w.__game) break;
      const log = w?.__gameLog ?? [];
      progress(Math.min(0.95, log.length / STEPS), log.at(-1) ?? '載入遊戲');
      await new Promise(r => setTimeout(r, 200));
    }
    this.game = win()!.__game!;
  }

  setAudio(audio: { volume: number; muted: boolean; running: boolean }): void { this.game?.setAudio(audio); }

  /** 閒置時補快照（跳格才會快）；回傳還有沒有工作。 */
  work(budgetMs: number): boolean { return this.game?.work(budgetMs) ?? false; }

  get ready(): boolean { return this.game !== undefined; }
  get info() { return this.game?.info; }

  /**
   * 顯示第 frame 格之後的狀態。inputs 改過就從第一個改動的格重跑（往後走）或從 GO 重跑（往前或改到過去）。
   * race：完賽格（之後是 outro，按鍵不用）、時間軸格數、之前最佳（ms；改了完賽格起要重跑，#17）。
   */
  show(all: Frame[], frame: number, race: { finish: number | null; frames: number; best: number | null }): void {
    const game = this.game;
    if (!game) return;
    const inputs = race.finish === null ? all : all.slice(0, race.finish);
    let diff = Math.min(this.used.length, inputs.length);
    for (let i = 0; i < diff; i++) {
      const a = this.used[i], b = inputs[i];
      if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2] || a[3] !== b[3] || a[4] !== b[4] || (a[5] ?? 0) !== (b[5] ?? 0)) { diff = i; break; }
    }
    // same keys: they end at the finish, so diff = their length would drop the outro's keyframes on every seek (#8)
    const same = diff === inputs.length && this.used.length === inputs.length;
    if (!same || this.frames !== race.frames) {
      this.used.length = diff;
      for (let i = diff; i < inputs.length; i++) this.used.push(inputs[i].slice());
      this.frames = race.frames;
      game.setInputs(this.used, race.frames);
    }
    if (same) diff = Infinity;
    if (race.best !== this.best) {
      this.best = race.best;
      game.setPreviousBest(race.best);
      if (race.finish !== null) diff = Math.min(diff, race.finish - 1); // 完賽那格的歡呼或沮喪就看它
    }
    game.seek(frame, diff);
    this.lastSeek = game.lastSeek;
    // 安全網：從快照還原後推進的結果要和伺服器（Node）的遙測一致，不一致就改回不用快照、從 GO 重算這一格
    const t = this.expected?.(frame), p = game.positions[frame];
    if (t && p && Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z) > 1e-3 && game.lastSeek.from > 0) {
      console.warn(`快照還原後第 ${frame} 格位置差 ${Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z).toFixed(4)} m，改回從 GO 重算`);
      game.distrustSnapshots();
      game.seek(frame, diff);
      this.lastSeek = game.lastSeek;
      this.snapshotsOff = true;
    }
  }

  /** 快照準備到哪裡：準備好了是空字串（檢查工具等它變空才開始量）。 */
  snapshotStatus(frames: number): string {
    if (this.snapshotsOff) return '跳轉加速已關閉（和伺服器對不上）';
    const st = this.game?.stats();
    if (!st) return '';
    if (st.discovering) return '準備快速跳轉中';
    if (!st.ready) return '';
    const want = Math.floor(Math.max(0, frames - 1) / st.every) + 1, have = st.keyframes.length;
    return have < want ? `快速跳轉準備 ${have}/${want}` : '';
  }

  // ---------------------------------------------------------------- replay (the 訓練 page)
  // The same driver as the editor's view, but one race from GO to its end and again: no snapshots, no discovery, no sound.
  private replayTotal = 0;
  private silenced = false;

  /** Starts `frames` from GO (start slot `offset` m, `tail` frames after the last key for the finish and its cheer). */
  replayLoad(frames: Frame[], offset: number, tail: number): void {
    const game = this.game;
    if (!game) return;
    if (!this.silenced) { game.setAudio({ volume: 0, muted: true, running: false }); this.silenced = true; }
    game.setStartOffset(offset);
    game.setInputs(frames, frames.length + tail);
    game.restart();
    this.replayTotal = frames.length + tail;
  }

  /** Plays `n` more frames and draws the last one; true once the race and its tail are over. */
  replayAdvance(n: number): boolean {
    const game = this.game;
    if (!game) return false;
    game.advance(n, true, n, false);
    return game.cursor >= this.replayTotal;
  }

  /** 伺服器遙測裡第 f 格的位置（pages/editor.ts 設定），用來檢查快照。 */
  expected?: (f: number) => { x: number; y: number; z: number } | undefined;
  snapshotsOff = false;

  /** 瀏覽器端遊戲算出的位置（第 f 格），用來和伺服器的遙測對照。 */
  position(frame: number): { x: number; y: number; z: number } | undefined { return this.game?.positions[frame]; }
}
