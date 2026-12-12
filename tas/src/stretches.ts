// 圈選路段（#32）：在俯瞰圖上圈出幾段賽道，碰牆每一拍在那幾段再多扣幾公尺，存在訓練分支上（服務 kt_service/rewards.py 的 KT_WALL_STRETCHES），
// 按「套用」照 #22 的做法開新分支接著練。這裡是純的部分（撞牆位置、一段路是哪幾段、兩段會不會重疊）和俯瞰圖底下那條控制列；
// 畫在俯瞰圖上與滑鼠操作在 map.ts。一段路的形狀只有一種：{ from, to, cost }，from 到 to 段路（含），from 比 to 大是跨過起點。
import { h, clear } from './dom';
import { on, type Tel } from './store';
import { train, applyRewards, canTrain, activeHere, comboKey, type Stretch } from './train';

export const STRETCHES_KEY = 'KT_WALL_STRETCHES';
/** 新圈一段的加扣：和全賽道的撞牆扣分（新賽道起始 10）一樣大，等於讓那一段的撞牆貴一倍。 */
export const DEFAULT_COST = 10;
/** 每一段的顏色（俯瞰圖上的線、控制列的編號）。 */
export const STRETCH_COLORS = ['#e06cc3', '#59d6d6', '#ffe08a', '#b69cff', '#ff9f6b', '#8fd66f'];
export const stretchColor = (k: number): string => STRETCH_COLORS[k % STRETCH_COLORS.length];

export interface Hit { frame: number; section: number; x: number; z: number }

/** 一場比賽的每一次撞牆：遊戲的碰撞計數往上加的那一格；不到半秒（31 格）內接著的算同一次（和 training/tools/wall-scan.mjs 同一個規則）。 */
export function wallHits(tel: Tel): Hit[] {
  const c = tel.collisions, hits: Hit[] = [];
  if (!c || !tel.section) return hits;
  let lastStep = -1e9;
  for (let f = 1; f < c.length; f++) {
    if (c[f] <= c[f - 1]) continue;
    if (f - lastStep > 31) hits.push({ frame: f, section: tel.section[f], x: tel.x[f], z: tel.z[f] });
    lastStep = f;
  }
  return hits;
}

/** 一段路包含的路段編號，照路線順序（跨過起點的先到最後一段再從 0 接下去）；n 是一圈的路段數。 */
export function sectionsOf(s: { from: number; to: number }, n: number): number[] {
  const out: number[] = [];
  if (s.from >= n || s.to >= n) return out;
  for (let k = 0, i = s.from; k < n; k++, i = (i + 1) % n) { out.push(i); if (i === s.to) break; }
  return out;
}

/** 沿賽道從路段 a 拖到路段 b 圈出的那一段：走短的那一邊，往前或往後拖都一樣。 */
export function rangeOf(a: number, b: number, n: number): { from: number; to: number } {
  return (b - a + n) % n <= n / 2 ? { from: a, to: b } : { from: b, to: a };
}

const sameList = (a: Stretch[], b: Stretch[]): boolean => JSON.stringify(a) === JSON.stringify(b);
const byStart = (a: Stretch, b: Stretch): number => a.from - b.from || a.to - b.to;

/**
 * 俯瞰圖底下的控制列：這條分支圈好的路段（服務送的 active.wallStretches）先複製一份草稿，
 * 在圖上圈新的、在這裡改每段的加扣或拿掉，再取名按「套用」。離開圈選就丟掉沒套用的草稿。
 */
export function mountStretchBar(root: HTMLElement, changed: () => void) {
  const chips = h('div', { class: 'st-chips' });
  const name = h('input', { type: 'text', class: 'st-name', placeholder: '新分支的名稱', maxlength: 40 }) as HTMLInputElement;
  const applyBtn = h('button', { class: 'primary st-apply' }, '套用') as HTMLButtonElement;
  const reason = h('span', { class: 'bad st-reason' });
  const bar = h('div', { class: 'map-stretches' }, chips, h('div', { class: 'st-row' }, name, applyBtn, reason));
  root.append(bar);

  let draft: Stretch[] = [], shownFor = '', savedSig = '', uiSig = '';
  const saved = (): Stretch[] => [...(train.service?.active?.wallStretches ?? [])].sort(byStart);
  const dirty = (): boolean => !sameList([...draft].sort(byStart), saved());

  function render(): void {
    clear(chips);
    if (!canTrain() || !activeHere()) {
      chips.append(h('span', { class: 'dim' }, !canTrain() ?'這台電腦還不能訓練' : '還沒有開始練'));
      applyBtn.disabled = true; name.disabled = true;
      return;
    }
    name.disabled = false;
    draft.forEach((s, k) => {
      const cost = h('input', { type: 'number', class: 'st-cost', step: 'any', min: 0, value: String(s.cost), 'aria-label': '加扣' }) as HTMLInputElement;
      cost.addEventListener('input', () => { s.cost = cost.value.trim() === '' ? NaN : Number(cost.value); reason.textContent = ''; renderApply(); });
      chips.append(h('span', { class: 'st-chip', style: `border-color:${stretchColor(k)}` },
        h('b', { style: `background:${stretchColor(k)}` }, String(k + 1)), '加扣', cost,
        h('button', { class: 'st-x', 'aria-label': '拿掉', onclick: () => { draft.splice(k, 1); reason.textContent = ''; render(); changed(); } }, '×')));
    });
    renderApply();
  }
  function renderApply(): void { applyBtn.disabled = !canTrain() || !activeHere() || !dirty() || train.pending !== null; }

  const clone = (): Stretch[] => saved().map(s => ({ ...s }));
  /** 換了分支就重抄一份草稿；服務送來的清單變了、而草稿沒被動過，也重抄。 */
  function sync(): void {
    const a = train.service?.active, key = a ? `${comboKey(a.track, a.kart)}~${a.branch}` : '', now = JSON.stringify(saved()), ui = `${canTrain()}${activeHere() !== null}`;
    const clean = JSON.stringify([...draft].sort(byStart)) === savedSig;
    const fresh = key !== shownFor || (now !== savedSig && clean);
    shownFor = key; savedSig = now;
    if (fresh) { draft = clone(); reason.textContent = ''; }
    if (fresh || ui !== uiSig) { uiSig = ui; render(); changed(); } else renderApply();
  }
  on('train', sync);

  applyBtn.addEventListener('click', async () => {
    reason.textContent = '';
    const problem = await applyRewards(name.value, { [STRETCHES_KEY]: [...draft].sort(byStart) });
    if (problem) { reason.textContent = problem; return; }
    name.value = '';
    shownFor = ''; sync();
  });
  name.addEventListener('input', () => { reason.textContent = ''; });

  return {
    el: bar,
    list: (): readonly Stretch[] => draft,
    /** 加一段；和已經圈的重疊就回一句原因，什麼都不加。 */
    add(range: { from: number; to: number }, n: number): string | null {
      const taken = new Set(draft.flatMap(s => sectionsOf(s, n)));
      if (sectionsOf(range, n).some(i => taken.has(i))) return '和圈好的重疊';
      if (draft.length >= 12) return '最多圈 12 段';
      draft.push({ ...range, cost: DEFAULT_COST });
      draft.sort(byStart);
      reason.textContent = '';
      render(); changed();
      return null;
    },
    /** 丟掉沒套用的草稿，回到這條分支現在圈好的。 */
    discard(): void { draft = saved().map(s => ({ ...s })); reason.textContent = ''; render(); changed(); },
  };
}
