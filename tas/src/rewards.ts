// 獎勵調整：列出訓練器每一個加減分項目，每項一行（名稱、輸入、預設值）。點名稱才展開說明、允許範圍與鎖住的原因；點「預設 N」把預設值放回輸入。
// 項目表在訓練服務（kt_service/rewards.py）：標籤、說明、預設值與允許範圍都是它給的，這裡不留第二份；規則（名稱要填、不能重名、
// 數值在範圍內）也由服務檢查，頁面照字顯示它的回答。輸入框的值是這條分支現在實際用的值，包括服務自己改的（例如練滿 1 小時又有合法完賽後集氣加分改成 50）。
// 改了數值、填好名稱、按「套用」：原分支存檔並停止，新分支從它的模型接著練。名稱與「套用」在清單下面，清單捲動時一直看得到。
import { h, clear, plain } from './dom';
import { on } from './store';
import { train, applyRewards, watchRewards, canTrain, activeHere, comboKey, type ScalarItem, type Stretch } from './train';

const show = (v: number | boolean) => typeof v === 'boolean' ? (v ? '開' : '關') : String(v);

export function mountRewards(root: HTMLElement): { visible(on: boolean): void } {
  const name = h('input', { type: 'text', class: 'rw-name', placeholder: '新分支的名稱', maxlength: 40 }) as HTMLInputElement;
  const applyBtn = h('button', { class: 'primary rw-apply' }, '套用') as HTMLButtonElement;
  const reason = h('span', { class: 'bad rw-reason' });
  const top = h('div', { class: 'rw-top' }, h('div', { class: 'row' }, name, applyBtn), reason);
  const body = h('div', { class: 'rw-body' });
  root.append(body, top);

  /** 每個項目一個輸入：key -> 目前輸入的內容（數字用文字，開關用 boolean） */
  const inputs = new Map<string, { el: HTMLInputElement; row: HTMLElement; item: ScalarItem; touched: boolean }>();
  let drawnFor = '', visible = false;

  const typed = (key: string): number | boolean | string => {
    const { el, item } = inputs.get(key)!;
    if (item.kind === 'switch') return el.checked;
    return el.value.trim() === '' ? '' : Number(el.value);
  };
  const changed = (): string[] => [...inputs.keys()].filter(k => {
    const entry = inputs.get(k)!;
    return !entry.item.locked && typed(k) !== entry.item.value;
  });
  const setInput = (key: string, value: number | boolean): void => {
    const { el, item } = inputs.get(key)!;
    if (item.kind === 'switch') el.checked = !!value; else el.value = String(value);
  };
  /** 改過的列加記號；和預設不同的列，「預設 N」換成醒目的顏色。 */
  function refreshMarks(): void {
    const now = new Set(changed());
    for (const [key, entry] of inputs) {
      entry.row.classList.toggle('changed', now.has(key));
      entry.row.classList.toggle('off-default', typed(key) !== entry.item.default);
    }
  }

  /** 圈選的路段（在俯瞰圖上圈）：一段一行，編號和俯瞰圖上的一樣；沒有圈就寫沒有。這裡只看，不改。 */
  const stretchLines = h('div', { class: 'rw-stretch-list' });
  function fillStretches(list: Stretch[]): void {
    clear(stretchLines);
    if (!list.length) { stretchLines.append(h('span', { class: 'dim' }, '沒有')); return; }
    [...list].sort((a, b) => a.from - b.from).forEach((s, k) => stretchLines.append(h('div', {}, `${k + 1}　第 ${s.from} 到 ${s.to} 段路　加扣 ${s.cost}`)));
  }
  function stretchRow(key: string, label: string, list: Stretch[]): HTMLElement {
    fillStretches(list);
    return h('div', { class: 'rw-row rw-stretches', 'data-key': key }, h('span', { class: 'rw-label' }, plain(label)), stretchLines);
  }

  function build(list: NonNullable<typeof train.rewards>): void {
    clear(body); inputs.clear();
    for (const group of list.groups) {
      body.append(h('div', { class: 'sub-title rw-group' }, group));
      for (const item of list.items.filter(i => i.group === group)) {
        if (item.kind === 'stretches') { body.append(stretchRow(item.key, item.label, item.value)); continue; }
        const el = h('input', item.kind === 'switch'
          ? { type: 'checkbox', class: 'rw-input', disabled: !!item.locked }
          : { type: 'number', class: 'rw-input', step: 'any', min: item.low, max: item.high, disabled: !!item.locked }) as HTMLInputElement;
        const toggle = () => row.classList.toggle('open');
        const label = h('span', { class: 'rw-label', role: 'button', tabindex: '0', onclick: toggle,
          onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } }, plain(item.label));
        const reset = h('button', { class: 'rw-default', disabled: !!item.locked, onclick: () => { setInput(item.key, item.default); entry.touched = true; refreshMarks(); } }, `預設 ${show(item.default)}`);
        const text = [item.text, item.kind === 'switch' ? '' : `範圍 ${item.low}～${item.high}`, item.locked ?? ''].filter(Boolean).join('。');
        const row = h('div', { class: `rw-row${item.locked ? ' locked' : ''}`, 'data-key': item.key }, label, el, reset, h('span', { class: 'rw-text' }, plain(text)));
        const entry = { el, row, item, touched: false };
        el.addEventListener('input', () => { entry.touched = true; refreshMarks(); });
        el.addEventListener('change', () => { entry.touched = true; refreshMarks(); });
        inputs.set(item.key, entry);
        setInput(item.key, item.value);
        body.append(row);
      }
    }
    refreshMarks();
  }

  /** 服務回的目前值有變（例如服務自己把集氣加分改成 50）：沒被使用者動過的輸入跟著換，動過的不蓋掉。 */
  function sync(list: NonNullable<typeof train.rewards>): void {
    for (const item of list.items) {
      if (item.kind === 'stretches') { fillStretches(item.value); continue; }
      const entry = inputs.get(item.key);
      if (!entry) continue;
      const old = entry.item.value;
      entry.item = item;
      if (item.value !== old && !entry.touched) setInput(item.key, item.value);
    }
    refreshMarks();
  }

  function render(): void {
    if (!visible) return;
    const a = activeHere(), usable = canTrain(), list = train.rewards;
    applyBtn.disabled = !usable || !a || !list || train.pending !== null;
    if (!usable || !a) {
      drawnFor = ''; clear(body); inputs.clear();
      body.append(h('div', { class: 'dim pad' }, !usable ? '這台電腦還不能訓練' : '還沒有開始練'));
      return;
    }
    if (!list || list.branch !== a.branch) return;
    const key = `${comboKey(a.track, a.kart)}~${a.branch}`;
    if (key !== drawnFor) { drawnFor = key; build(list); }
    top.dataset.branch = a.branch;
    sync(list);
  }

  applyBtn.addEventListener('click', async () => {
    reason.textContent = '';
    const values: Record<string, number | boolean | string> = {};
    for (const key of changed()) values[key] = typed(key);
    const problem = await applyRewards(name.value, values);
    if (problem) { reason.textContent = problem; return; }
    name.value = '';
    drawnFor = ''; // 新分支接著練：項目清單換成新分支的
    watchRewards(true);
  });
  name.addEventListener('input', () => { reason.textContent = ''; });
  on('train', render);
  return { visible: v => { visible = v; watchRewards(v); render(); } };
}
