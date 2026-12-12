// 選賽道與車：沒有訓練在跑就開始練（練過的接著練），編輯器也換成它。開著時隨訓練狀態更新：只在內容真的變了才重畫，
// 不然每幾秒一次的輪詢會把正在操作的下拉選單收掉。
import { h, clear, plain } from './dom';
import { on } from './store';
import { openModal } from './dialog';
import { train, fmtTime, fmtTrained, pickable, chooseCombo, canTrain, currentCombo, type ServiceState } from './train';
import { trackCard, kartCard } from './cards';

let refresh: (() => void) | undefined;
on('train', () => refresh?.());

export function openPicker(): void {
  if (!train.service) return;
  const modal = openModal('選賽道與車', 'picker');
  const first = train.service as ServiceState;
  const pick = { track: '', kart: 0 }, filter = { theme: '', type: '', onlyOk: true, text: '' };
  {
    const here = currentCombo(), c = first.catalog;
    pick.track = (c.tracks.find(t => t.id === here?.track && pickable(t)) ?? c.tracks.find(pickable))?.id ?? '';
    pick.kart = (c.karts.find(k => k.id === here?.kart && pickable(k)) ?? c.karts.find(pickable))?.id ?? 0;
  }
  const note = h('div', { class: 'picker-note' });
  const count = h('div', { class: 'picker-count' });
  const themeSel = h('select', { class: 'pick-theme', 'aria-label': '主題', onchange: () => { filter.theme = themeSel.value; lists(); } }) as HTMLSelectElement;
  const typeSel = h('select', { class: 'pick-type', 'aria-label': '種類', onchange: () => { filter.type = typeSel.value; lists(); } },
    h('option', { value: '' }, '全部種類'), h('option', { value: 'speed' }, '競速'), h('option', { value: 'item' }, '道具')) as HTMLSelectElement;
  const only = h('input', { type: 'checkbox', class: 'pick-only', checked: true, onchange: () => { filter.onlyOk = only.checked; lists(); } }) as HTMLInputElement;
  const search = h('input', { type: 'search', class: 'pick-search', placeholder: '找賽道或車的名字', oninput: () => { filter.text = search.value.trim(); lists(); } }) as HTMLInputElement;
  const trackList = h('div', { class: 'pick-list pick-tracks' }), kartList = h('div', { class: 'pick-list pick-karts' });
  const summary = h('span', { class: 'pick-summary' });
  const go = h('button', { class: 'primary pick-go', onclick: () => { modal.close(); void chooseCombo(pick.track, pick.kart); } }) as HTMLButtonElement;
  modal.body.append(note,
    h('div', { class: 'pick-filters' }, themeSel, typeSel, search, h('label', { class: 'pick-only-label' }, only, ' 只看能選的')),
    count, h('div', { class: 'picker-grid' }, h('div', {}, h('div', { class: 'picker-head' }, '賽道'), trackList), h('div', {}, h('div', { class: 'picker-head' }, '車'), kartList)),
    h('div', { class: 'pick-bar' }, summary, go));

  // 圖只在那一列捲進畫面時才要（賽道有幾百列）；這台電腦沒有那張圖就把圖框拿掉，只剩名字。
  const pictures = new WeakMap<Element, () => Promise<string | null>>();
  // 一個清單一個觀察者，以那個清單為框、上下多留 120 px：快捲到的那幾列先要。
  const watch = (list: Element): IntersectionObserver => {
    const io: IntersectionObserver = new IntersectionObserver(seen => {
      for (const s of seen) {
        const img = s.target as HTMLImageElement, load = pictures.get(img);
        if (!s.isIntersecting || !load) continue;
        io.unobserve(img); pictures.delete(img);
        void load().then(url => { if (url) img.src = url; else img.remove(); });
      }
    }, { root: list, rootMargin: '120px 0px' });
    return io;
  };
  const lazyTracks = watch(trackList), lazyKarts = watch(kartList);

  type Row = { name: string; status: string; note: string | null };
  const item = (cls: string, id: string, row: Row, line: string, selected: boolean, here: boolean, choose: () => void, watcher: IntersectionObserver, picture: () => Promise<string | null>): HTMLElement => {
    const img = h('img', { class: 'pick-img', alt: '', decoding: 'async' }) as HTMLImageElement;
    img.addEventListener('error', () => img.remove());
    pictures.set(img, picture);
    watcher.observe(img);
    return h('button', {
      class: `pick-item ${cls}${selected ? ' sel' : ''}${here ? ' active' : ''}${pickable(row) ? '' : ' locked'}`, 'data-id': id,
      onclick: () => { if (pickable(row)) choose(); },
    }, img, h('span', { class: 'pick-name' }, plain(row.name)), h('span', { class: pickable(row) ? 'picker-trained' : 'pick-locked' }, line));
  };
  const bestLine = (track: string, kart: number): string => {
    const done = (train.service as ServiceState).combos.find(x => x.track === track && x.kart === kart);
    return done ? `${done.bestMs ? fmtTime(done.bestMs) : '還沒跑完全程'} · 已練 ${fmtTrained(done.trainedSeconds)}` : '還沒練過';
  };
  const lockedLine = (row: Row): string => `尚未驗證${row.note ? ` · ${row.note}` : ''}`;

  const lists = (): void => {
    const state = train.service as ServiceState, c = state.catalog, here = currentCombo(), text = filter.text.toLowerCase();
    const keep = (row: Row): boolean => (!filter.onlyOk || pickable(row)) && (!text || row.name.toLowerCase().includes(text));
    const tracks = c.tracks.filter(t => keep(t) && (!filter.theme || t.theme === filter.theme) && (!filter.type || t.type === filter.type));
    const karts = c.karts.filter(keep);
    const trains = canTrain();
    note.textContent = trains || state.install ? '' : '這台電腦還不能訓練';
    count.textContent = `賽道：能選 ${c.tracks.filter(pickable).length} 張，共 ${c.tracks.length} 張　車：能選 ${c.karts.filter(pickable).length} 台，共 ${c.karts.length} 台`;
    lazyTracks.disconnect(); lazyKarts.disconnect(); clear(trackList); clear(kartList);
    for (const t of tracks) trackList.append(item('pick-track', t.id, t, pickable(t) ? bestLine(t.id, pick.kart) : lockedLine(t), t.id === pick.track, here?.track === t.id, () => { pick.track = t.id; lists(); }, lazyTracks, () => trackCard(t.id, 'thumb')));
    for (const k of karts) kartList.append(item('pick-kart', String(k.id), k, pickable(k) ? bestLine(pick.track, k.id) : lockedLine(k), k.id === pick.kart, here?.kart === k.id, () => { pick.kart = k.id; lists(); }, lazyKarts, () => kartCard(k.id, 'thumb')));
    if (!tracks.length) trackList.append(h('div', { class: 'picker-note' }, '沒有符合的賽道'));
    if (!karts.length) kartList.append(h('div', { class: 'picker-note' }, '沒有符合的車'));
    const track = c.tracks.find(t => t.id === pick.track), kart = c.karts.find(k => k.id === pick.kart);
    const ready = !!track && !!kart && pickable(track) && pickable(kart);
    summary.textContent = ready ? `${plain(track!.name)} · ${plain(kart!.name)}　${bestLine(track!.id, kart!.id)}` : '先選一個能選的賽道和一台車';
    go.textContent = trains ? (state.combos.some(x => x.track === pick.track && x.kart === pick.kart) ? '接著練' : '開始練') : state.install ? '準備訓練環境並開始練' : '只換編輯器';
    go.disabled = !ready || train.pending !== null;
  };
  let drawn = '';
  const draw = (): void => {
    const state = train.service as ServiceState, c = state.catalog;
    // Redraw when anything the lists show changed: the whole answer of the service except what changes with every poll (the machine's load, the run in flight, the install's progress, the settings).
    const { machine, active, install, settings, ...shown } = state;
    const signature = JSON.stringify([shown, install?.phase, active?.track, active?.kart, train.link, train.combo, train.pending !== null]);
    if (signature === drawn) return;
    drawn = signature;
    const keepTheme = themeSel.value;
    clear(themeSel);
    themeSel.append(h('option', { value: '' }, '全部主題'), ...Object.entries(c.themes).sort((a, b) => a[1].localeCompare(b[1], 'zh')).map(([id, title]) => h('option', { value: id }, title)));
    themeSel.value = c.themes[keepTheme] !== undefined ? keepTheme : '';
    filter.theme = themeSel.value;
    lists();
  };
  draw();
  refresh = draw;
  modal.onClose = () => { refresh = undefined; lazyTracks.disconnect(); lazyKarts.disconnect(); };
}
