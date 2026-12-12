// 編輯器頁：遊戲畫面、播放控制、時間軸、鍵位表、數值面板、存檔與分支，六個區塊一直都在，位置與大小不隨點擊改變
// （版面全在 editor.css 的 grid，區塊太小時在區塊裡面捲動）。俯瞰圖與匯入匯出按一下才出現，蓋在上面，按關閉或 Esc 收起來。
// 畫面是遊戲自己的計時賽（iframe）。cursorF 是播放時的小數格；遊戲只走整數格，慢動作是停在一格上。
import './editor.css';
import { h, typing } from '../dom';
import { GameView, fitView16 } from '../gameview';
import { state, on, emit, setCursor, end, telAt, FRAME_MS, saveState, loadSave, undo, redo, finishFrame } from '../store';
import { mountKeyTable } from '../keytable';
import { mountTimeline } from '../timeline';
import { mountTelemetry } from '../telemetry';
import { mountBranches } from '../branches';
import { mountIo } from '../io';
import { mountMap } from '../map';
import { bindAudio } from '../audio';
import { fmtTime } from '../train';
import { getPrefs } from '../prefs';
import { dialogOpen } from '../dialog';

export interface EditorPage {
  world: GameView;
  /** 3D 畫面的外框：載入中的進度條開機時放在這裡面 */
  view: HTMLElement;
  map: { refresh(): Promise<void> };
  place(force?: boolean): void;
  shown(on: boolean): void;
}

const icon = (d: string): HTMLElement => {
  const span = h('span', { class: 'ico' });
  span.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${d}"/></svg>`;
  return span;
};
const ICONS = { first: 'M3 4h3v12H3zM17 4v12L7 10z', last: 'M14 4h3v12h-3zM3 4v12l10-6z', play: 'M5 3v14l12-7z', pause: 'M4 3h4v14H4zM12 3h4v14h-4z' };

export function mountEditor(root: HTMLElement): EditorPage {
  root.classList.add('page-editor');
  const view = h('div', { class: 'view16' });
  const viewSlot = h('div', { class: 'ed-view slot' }, view);
  fitView16(viewSlot, view);
  const ctrl = h('div', { class: 'card ed-ctrl' });
  const tl = h('div', { class: 'card ed-tl' }, h('div', { class: 'tl-box' }));
  const num = h('div', { class: 'card ed-num' });
  const keys = h('div', { class: 'card ed-keys' });
  const saves = h('div', { class: 'card ed-br' });
  const mapBody = h('div', { class: 'map' }), ioBody = h('div', { class: 'pane io-pane' });

  // ---------------------------------------------------------------- overlays: 俯瞰圖, 匯入匯出
  const overlays = new Map<string, HTMLElement>();
  const trackMapRef: { setActive?: (on: boolean) => void } = {};
  const overlay = (id: string, title: string, body: HTMLElement, cls: string): HTMLElement => {
    const el = h('div', { class: 'ov', 'data-overlay': id },
      h('div', { class: `ov-card ${cls}` }, h('div', { class: 'ov-head' }, h('b', {}, title), h('button', { class: 'primary ov-close', onclick: () => closeOverlays() }, '關閉')), body));
    el.addEventListener('mousedown', e => { if (e.target === el) closeOverlays(); });
    overlays.set(id, el);
    return el;
  };
  const openOverlay = (id: string): void => {
    closeOverlays();
    overlays.get(id)?.classList.add('on');
    if (id === 'map') trackMapRef.setActive?.(true);
  };
  function closeOverlays(): void {
    for (const el of overlays.values()) el.classList.remove('on');
    trackMapRef.setActive?.(false);
  }

  const brBody = h('div', { class: 'br-body' });
  saves.append(
    h('div', { class: 'br-tools' }, h('button', { 'data-open': 'map', onclick: () => openOverlay('map') }, '俯瞰圖'), h('button', { 'data-open': 'io', onclick: () => openOverlay('io') }, '匯入匯出')),
    brBody);
  root.append(saves, viewSlot, ctrl, tl, num, keys, overlay('map', '俯瞰圖', mapBody, 'map-card'), overlay('io', '匯入匯出', ioBody, 'io-card'));

  mountKeyTable(keys);
  mountTimeline(tl.firstElementChild as HTMLElement);
  mountTelemetry(num);
  mountBranches(brBody);
  mountIo(ioBody);
  const trackMap = mountMap(mapBody);
  trackMapRef.setActive = trackMap.setActive;

  // ---------------------------------------------------------------- world
  const world = new GameView(view);
  bindAudio(world);
  // 改按鍵後到伺服器回覆前（busy > 0），遙測還是舊按鍵算的，不能拿來檢查快照（issue #2）
  world.onResize = () => place(true); // 版面或視窗的大小變了，遊戲畫布被清掉：把目前這一格重畫
  world.expected = f => state.busy === 0 && state.tel.x && f < state.tel.x.length ? { x: state.tel.x[f], y: state.tel.y[f], z: state.tel.z[f] } : undefined;

  let cursorF = 0, drawn = -1, pageShown = false;
  function place(force = false): void {
    if (!state.tel.x || !world.ready) return;
    const f = state.cursor;
    if (f === drawn && !force) return;
    drawn = f;
    world.show(state.inputs, f, { finish: finishFrame(), frames: end() + 1, best: state.best.previous });
  }

  // The loop runs only while this page is shown (shown() starts and stops it): a hidden page asks for no animation frames.
  // 輕量 has no game view to draw: the loop then runs only while the cursor plays and sleeps until the next play.
  const lite = getPrefs().lite;
  let lastTime = 0, raf = 0;
  const startLoop = (): void => { if (pageShown && !raf) { lastTime = 0; raf = requestAnimationFrame(loop); } };
  const loop = (time: number) => {
    raf = lite && !state.playing ? 0 : requestAnimationFrame(loop);
    const dt = lastTime ? Math.min(100, time - lastTime) : 0;
    lastTime = time;
    if (state.playing) {
      cursorF += dt / FRAME_MS * state.rate;
      if (cursorF >= end()) { cursorF = end(); state.playing = false; emit('play'); }
      const f = Math.floor(cursorF);
      if (f !== state.cursor) { state.cursor = f; emit('cursor'); }
    }
    const busy = state.cursor !== drawn;
    place();
    // 閒置（沒在播放、這一格沒跳格）時補快照，每一格最多花約 16 ms，不會卡住點擊
    if (!state.playing && !busy && world.ready) world.work(16);
  };
  // 游標改變時不在這裡重算畫面：時間軸、數值、俯瞰圖立刻更新，3D 畫面在下一個動畫格跟上（拖曳時只算最後一個位置）
  on('cursor', () => { if (!state.playing) cursorF = state.cursor; });
  on('tel', () => place(true)); on('best', () => place(true));

  // ---------------------------------------------------------------- transport
  const timeBig = h('div', { class: 'n tb-t' }), frameText = h('div', { class: 'tb-f' });
  const note = h('div', { class: 'ctrl-note' });
  const playBtn = h('button', { class: 'primary play', 'data-act': 'play' });
  const rate = h('select', { 'data-act': 'rate', 'aria-label': '播放速度' }, ...[0.1, 0.25, 0.5, 1, 2, 4].map(r => h('option', { value: r, selected: r === 1 }, `${r}×`))) as HTMLSelectElement;
  rate.addEventListener('change', () => { state.rate = Number(rate.value); });
  function setPlaying(on_: boolean): void {
    if (on_ && state.cursor >= end()) { state.cursor = 0; cursorF = 0; emit('cursor'); }
    state.playing = on_; cursorF = state.cursor; emit('play');
    if (on_) startLoop();
  }
  const step = (n: number) => { setPlaying(false); setCursor(state.cursor + n); };
  const renderPlay = () => { playBtn.replaceChildren(icon(state.playing ? ICONS.pause : ICONS.play), state.playing ? '暫停' : '播放'); };
  on('play', renderPlay); renderPlay();
  playBtn.addEventListener('click', () => setPlaying(!state.playing));
  const act = (name: string, label: string | Node, fn: () => void, aria?: string) => h('button', { class: 'tp', 'data-act': name, 'aria-label': aria, onclick: fn }, label);
  ctrl.append(
    h('div', { class: 'timebox' }, timeBig, frameText),
    h('div', { class: 'tp-row' },
      act('first', icon(ICONS.first), () => step(-1e9), '回到起跑'),
      act('prev', '◀ 1', () => step(-1)),
      playBtn,
      act('next', '1 ▶', () => step(1)),
      act('last', icon(ICONS.last), () => step(1e9), '到最後'),
      act('finish', '完賽', () => { const f = finishFrame(); if (f) step(f - state.cursor); }),
      rate),
    note);
  function renderTransport(): void {
    const f = state.cursor, i = state.info;
    timeBig.textContent = fmtTime(f * FRAME_MS);
    frameText.textContent = `第 ${f} 格${f > telAt(f) ? ' · 完賽後' : ''}`;
    note.textContent = state.busy ? '重算中' : i?.illegal ? `不合法：第 ${i.illegal.frame} 格 ${i.illegal.reason}` : '';
    note.classList.toggle('bad', !state.busy && !!i?.illegal);
  }
  on('cursor', renderTransport); on('tel', renderTransport); on('status', renderTransport);
  renderTransport();

  window.addEventListener('keydown', e => {
    if (!pageShown) return;
    const k = e.key;
    if (k === 'Escape') { if (!e.defaultPrevented) closeOverlays(); return; } // 先被俯瞰圖或對話框用掉的 Esc 不再關視窗
    if (typing(e.target) || dialogOpen()) return;
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'Z')) { e.preventDefault(); undo(); }
    else if ((e.ctrlKey || e.metaKey) && (k === 'y' || k === 'Y')) { e.preventDefault(); redo(); }
    else if (e.ctrlKey || e.metaKey || e.altKey) return;
    else if (k === ' ') { e.preventDefault(); setPlaying(!state.playing); }
    else if (k === 'ArrowLeft' || k === ',') { e.preventDefault(); step(e.shiftKey ? -10 : -1); }
    else if (k === 'ArrowRight' || k === '.') { e.preventDefault(); step(e.shiftKey ? 10 : 1); }
    else if (k === 'Home') step(-1e9);
    else if (k === 'End') step(1e9);
    else if (k === 's' || k === 'S') saveState();
    else if (k === 'l' || k === 'L') { const s = state.saves.at(-1); if (s) void loadSave(s.id); }
  });

  return {
    world, view, map: trackMap, place,
    shown(on_) {
      pageShown = on_;
      if (!on_) { if (state.playing) setPlaying(false); closeOverlays(); cancelAnimationFrame(raf); raf = 0; }
      else { place(); startLoop(); }
    },
  };
}
