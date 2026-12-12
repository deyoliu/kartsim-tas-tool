// 鍵位表（piano roll）：每列一格、每欄一個鍵，顯示游標附近的一段。
// 點一下：方向鍵開／關；其餘四鍵 0 放開 → 1 按住 → 2 重按（同一毫秒放開再按）。拖過去連續套用同一個值。
// 右鍵：清成 0。滾輪移動游標。
import { h, clear } from './dom';
import { state, on, setCursor, editFrames, undo, redo, end, locked, finishFrame, KEY_LABELS, EMPTY_FRAME, seconds, type Frame } from './store';

const ROW_H = 28; // 一列的高度（px），和 editor.css 的 .kt-row 一樣；一次顯示幾列由區塊的高度決定，區塊本身不隨內容變大變小（橫軌版面是一欄一格，由 editor.css 的 [data-ed=lanes] 轉）
const ORDER = [0, 1, 2, 6, 3, 4, 5]; // 欄的順序：← → ↑ ↓ 漂移 氮氣 充電（↓ 是第 6 個鍵，排在 ↑ 旁邊）
const value = (f: Frame | undefined, k: number) => !f ? 0 : k < 2 ? (f[0] >> k) & 1 : f[k - 1] ?? 0;

export function mountKeyTable(root: HTMLElement): void {
  const body = h('div', { class: 'kt-body' });
  const head = h('div', { class: 'kt-row kt-head' }, h('span', { class: 'kt-f' }, '格'), h('span', { class: 'kt-t' }, '秒'),
    ...ORDER.map(k => h('span', { class: 'kt-k' }, KEY_LABELS[k])), h('span', { class: 'kt-v' }, 'km/h'));
  const insert = h('button', { onclick: () => { if (!locked(state.cursor)) void editFrames(state.cursor, [EMPTY_FRAME()], 0); } }, '插入一格');
  const remove = h('button', { onclick: () => { if (!locked(state.cursor)) void editFrames(state.cursor, [], 1); } }, '刪除一格');
  const tools = h('div', { class: 'kt-tools' }, insert, remove, h('button', { onclick: undo }, '復原'), h('button', { onclick: redo }, '重做'));
  root.append(tools, head, body);

  function render(): void {
    // 完賽了：列到 outro 的最後一格，完賽格起的列空白、不能改（#17）
    const rows = finishFrame() !== null ? end() + 1 : state.inputs.length;
    insert.toggleAttribute('disabled', locked(state.cursor)); remove.toggleAttribute('disabled', locked(state.cursor));
    // 一次顯示幾格：版面（CSS）說格子往哪個方向排。直排＝一格一列（ROW_H），橫排＝一格一欄（grid-auto-columns 給的寬）；這裡不看是哪一種版面。
    const style = getComputedStyle(body), across = style.display === 'grid' && style.gridAutoFlow.startsWith('column');
    const shownRows = Math.max(5, Math.floor(across ? body.clientWidth / (parseFloat(style.gridAutoColumns) || ROW_H) : body.clientHeight / ROW_H)), half = Math.floor(shownRows / 2);
    const first = Math.max(0, Math.min(state.cursor - half, Math.max(0, rows - shownRows)));
    clear(body);
    for (let f = first; f < Math.min(rows, first + shownRows); f++) {
      const out = locked(f), inputs = out ? undefined : state.inputs[f];
      const row = h('div', { class: `kt-row${f === state.cursor ? ' cur' : ''}${f % 10 === 0 ? ' tick' : ''}${out ? ' outro' : ''}`, 'data-f': f });
      row.append(h('span', { class: 'kt-f', 'data-go': f }, String(f)), h('span', { class: 'kt-t', 'data-go': f }, seconds(f)));
      for (const k of ORDER) {
        const v = value(inputs, k);
        row.append(out ? h('span', { class: 'kt-k kt-c' }) : h('span', { class: `kt-k kt-c${v ? ' on' + v : ''}`, 'data-f': f, 'data-k': k }, v === 2 ? '↻' : v ? '■' : ''));
      }
      const kmh = out ? undefined : state.tel.kmh?.[f];
      row.append(h('span', { class: 'kt-v' }, kmh === undefined ? '' : String(Math.round(kmh))));
      body.append(row);
    }
  }

  let paint: { k: number; v: number; from: number; to: number; at: number; before: Frame[] } | null = null;
  const apply = (f: number, k: number, v: number): void => {
    const cell = state.inputs[f];
    if (!cell || locked(f)) return;
    if (k < 2) cell[0] = v ? cell[0] | 1 << k : cell[0] & ~(1 << k);
    else cell[k - 1] = v;
  };
  const cellOf = (e: Event): { f: number; k: number } | null => {
    const el = (e.target as HTMLElement).closest('[data-k]') as HTMLElement | null;
    return el ? { f: Number(el.dataset.f), k: Number(el.dataset.k) } : null;
  };
  body.addEventListener('mousedown', e => {
    const go = (e.target as HTMLElement).dataset.go;
    if (go !== undefined) { setCursor(Number(go)); return; }
    const c = cellOf(e);
    if (!c) return;
    e.preventDefault();
    const now = value(state.inputs[c.f], c.k);
    const v = e.button === 2 ? 0 : c.k < 2 ? 1 - now : (now + 1) % 3;
    paint = { k: c.k, v, from: c.f, to: c.f, at: c.f, before: state.inputs.map(x => x.slice()) };
    apply(c.f, c.k, v);
    render();
  });
  body.addEventListener('mouseover', e => {
    if (!paint) return;
    const c = cellOf(e);
    if (!c) return;
    const step = c.f >= paint.at ? 1 : -1; // 滑鼠移太快跳過的格也補上
    for (let f = paint.at; f !== c.f + step; f += step) apply(f, paint.k, paint.v);
    paint.at = c.f;
    paint.from = Math.min(paint.from, c.f); paint.to = Math.max(paint.to, c.f);
    render();
  });
  window.addEventListener('mouseup', () => {
    if (!paint) return;
    const { from, to, before } = paint;
    paint = null;
    const after = state.inputs.slice(from, to + 1).map(x => x.slice());
    // editFrames 自己記復原用的舊值：先把本機換回舊的，再走一次正式的編輯
    state.inputs.splice(from, to - from + 1, ...before.slice(from, to + 1));
    void editFrames(from, after);
  });
  body.addEventListener('contextmenu', e => e.preventDefault());
  body.addEventListener('wheel', e => { e.preventDefault(); setCursor(state.cursor + Math.sign(e.deltaY) * (e.shiftKey ? 10 : 1)); }, { passive: false });

  on('inputs', render);
  on('cursor', render);
  on('tel', render);
  new ResizeObserver(render).observe(body);
}
