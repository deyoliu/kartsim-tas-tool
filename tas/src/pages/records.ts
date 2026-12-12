// 賽道紀錄頁：狀態表裡每張能練的賽道（照主題分組）一列。左邊遊戲自己的賽道卡，中間賽道名稱與這張賽道所有車裡最快的成績
// （訓練最佳與編輯器最佳較快的那個，標「訓練」或「編輯」）和那台車，右邊每台車的成績與每條訓練分支（時間、已練、接著練）。
// 全部照 train.ts 的狀態畫（分支清單在 train.records，頁面開著時才問）；沒有練過的賽道只有「開始練」。
// 版面只是 records.css（[data-rec=list]）。這一頁只在顯示時才做事：不畫、不問分支、不載圖。
import './records.css';
import { h, plain } from '../dom';
import { on, bestChecked } from '../store';
import { trackCard, kartCard } from '../cards';
import { train, fmtTime, fmtTrained, isLive, kartName, pickable, chooseCombo, watchRecords, canTrain, comboKey, currentCombo, type ServiceState } from '../train';

type Source = '訓練' | '編輯';
interface BranchRec { id: string; name: string; bestMs: number | null; trainedSeconds: number; running: boolean }
interface KartRec { kart: number; name: string; usable: boolean; trained: boolean; bestMs: number | null; source: Source | null; trainedSeconds: number; branches: BranchRec[] }
interface TrackRec {
  best: { ms: number; kart: number; name: string; source: Source } | null;
  karts: KartRec[];
  /** 現在的車在這張賽道還沒練過時，「開始練」用哪台車；不用提供時是 null */
  start: number | null;
  startLabel: string;
}

const faster = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));

/** 編輯器最佳（localStorage `tas:best:<賽道>:<車>`，ms）：賽道 → 車 → 時間。 */
function editorBests(): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i) ?? '', m = /^tas:best:(.+):(\d+)$/.exec(key);
    const ms = m ? Number(localStorage.getItem(key)) : 0;
    if (!m || !(ms > 0) || !bestChecked(m[1]!, m[2]!)) continue; // 起跑換過之後還沒打開查過的，可能是舊起跑的成績（store.ts 的 settleBest）
    const karts = out.get(m[1]!) ?? out.set(m[1]!, new Map()).get(m[1]!)!;
    karts.set(Number(m[2]), ms);
  }
  return out;
}

/** 每張能練的賽道一份：有紀錄的車（練過的組合加編輯器最佳）、最快的成績。純計算，不碰畫面。 */
function build(s: ServiceState): Map<string, TrackRec> {
  const edits = editorBests(), c = s.catalog, live = isLive(s.active) ? s.active : null;
  const combos = new Map(s.combos.map(x => [comboKey(x.track, x.kart), x]));
  const here = currentCombo()?.kart;
  const start = (c.karts.find(k => k.id === here && pickable(k)) ?? c.karts.find(pickable))?.id ?? null;
  const startLabel = canTrain() || s.install ? '開始練' : '開啟';
  const out = new Map<string, TrackRec>();
  for (const t of c.tracks) {
    if (!pickable(t)) continue;
    const mine = edits.get(t.id);
    const ids = new Set<number>([...s.combos.filter(x => x.track === t.id).map(x => x.kart), ...(mine?.keys() ?? [])]);
    const karts: KartRec[] = [...ids].map((id): KartRec => {
      const combo = combos.get(comboKey(t.id, id)), row = c.karts.find(k => k.id === id);
      const branches: BranchRec[] = (train.records.get(comboKey(t.id, id)) ?? []).map(b => {
        const running = !!live && live.track === t.id && live.kart === id && live.branch === b.id;
        return { id: b.id, name: plain(b.name), bestMs: b.bestMs, trainedSeconds: running ? live!.trainedSeconds : b.trainedSeconds, running };
      });
      const trainMs = branches.reduce<number | null>((m, b) => faster(m, b.bestMs), combo?.bestMs ?? null);
      const editMs = mine?.get(id) ?? null;
      const bestMs = faster(trainMs, editMs);
      return {
        kart: id, name: kartName(c, id), usable: !!row && pickable(row), trained: !!combo, bestMs,
        source: bestMs === null ? null : trainMs === bestMs ? '訓練' : '編輯', trainedSeconds: combo?.trainedSeconds ?? 0, branches,
      };
    }).sort((a, b) => (a.bestMs ?? Infinity) - (b.bestMs ?? Infinity) || a.kart - b.kart);
    const top = karts.find(k => k.bestMs !== null);
    out.set(t.id, {
      best: top ? { ms: top.bestMs!, kart: top.kart, name: top.name, source: top.source! } : null,
      karts, startLabel,
      start: start !== null && !karts.some(k => k.kart === start && k.trained) ? start : null,
    });
  }
  return out;
}

interface Row { el: HTMLElement; main: HTMLElement; det: HTMLElement; sig: string }

export function mountRecords(root: HTMLElement): { shown(on: boolean): void } {
  root.classList.add('page-records');
  const list = h('div', { class: 'rc-list' });
  const note = h('div', { class: 'rc-note' });
  root.append(note, list);

  // ---------------------------------------------------------------- pictures: only for what is in view, only while the page is shown
  const loaders = new WeakMap<Element, () => Promise<string | null>>();
  const waiting = new Set<HTMLImageElement>();
  const kartUrl = new Map<number, string | null>();
  let io: IntersectionObserver | undefined;
  const lazy = (img: HTMLImageElement, load: () => Promise<string | null>): void => { loaders.set(img, load); waiting.add(img); io?.observe(img); };
  const forget = (el: Element): void => { for (const img of el.querySelectorAll('img')) { waiting.delete(img); loaders.delete(img); io?.unobserve(img); } };
  const startLoading = (): void => {
    io?.disconnect();
    io = new IntersectionObserver(seen => {
      for (const s of seen) {
        const img = s.target as HTMLImageElement, load = loaders.get(img);
        if (!s.isIntersecting || !load) continue;
        io?.unobserve(img); loaders.delete(img); waiting.delete(img);
        void load().then(url => { if (url) img.src = url; else img.remove(); });
      }
    }, { root, rootMargin: '300px 0px' });
    for (const img of waiting) io.observe(img);
  };
  /** 車的小圖：載過的直接放，沒載過的捲進畫面再載；這台電腦沒有那張圖就把圖框拿掉。 */
  const kartImg = (kart: number): HTMLImageElement | null => {
    const known = kartUrl.get(kart);
    if (known === null) return null;
    const img = h('img', { class: 'rc-kart-img', alt: '', decoding: 'async' });
    img.addEventListener('error', () => img.remove());
    if (known) img.src = known;
    else lazy(img, () => kartCard(kart).then(url => { kartUrl.set(kart, url); return url; }));
    return img;
  };

  // ---------------------------------------------------------------- the rows
  const rows = new Map<string, Row>();
  let skeleton = '', shownNow = false;

  const sourceTag = (source: Source | null): HTMLElement | null => (source ? h('span', { class: 'rc-src' }, source) : null);

  function fillMain(row: Row, name: string, rec: TrackRec): void {
    const best = rec.best;
    forget(row.main);
    row.main.replaceChildren(
      h('div', { class: 'rc-name' }, name),
      best
        ? h('div', { class: 'rc-best' }, h('span', { class: 'n rc-time' }, fmtTime(best.ms)), sourceTag(best.source),
          h('span', { class: 'rc-who' }, kartImg(best.kart), h('span', {}, best.name)))
        : h('div', { class: 'rc-none' }, rec.karts.length ? h('span', { class: 'n rc-time' }, '—') : '還沒練過'));
  }

  function fillDet(row: Row, track: string, rec: TrackRec): void {
    forget(row.det);
    const go = (label: string, kart: number, branch: string | null, primary: boolean): HTMLButtonElement =>
      h('button', { class: `rc-go${primary ? ' primary' : ''}`, 'data-track': track, 'data-kart': kart, 'data-branch': branch ?? false, disabled: train.pending !== null }, label);
    const parts: HTMLElement[] = rec.karts.map(k => h('div', { class: 'rc-kart', 'data-kart': k.kart },
      h('div', { class: 'rc-khead' }, kartImg(k.kart), h('b', { class: 'rc-kname' }, k.name),
        h('span', { class: 'n rc-ktime' }, fmtTime(k.bestMs)), sourceTag(k.source),
        k.trainedSeconds > 0 ? h('span', { class: 'rc-hours' }, `已練 ${fmtTrained(k.trainedSeconds)}`) : null),
      ...k.branches.map(b => h('div', { class: 'rc-br', 'data-branch': b.id },
        h('span', { class: 'rc-bn' }, b.name), h('span', { class: 'n rc-bt' }, fmtTime(b.bestMs)), h('span', { class: 'rc-hours' }, fmtTrained(b.trainedSeconds)),
        b.running ? h('span', { class: 'live on rc-live' }, h('i'), '訓練中') : k.usable ? go('接著練', k.kart, b.id, false) : null))));
    if (rec.start !== null) parts.push(h('div', { class: 'rc-start' }, go(rec.startLabel, rec.start, null, true)));
    row.det.replaceChildren(...parts);
    row.det.classList.toggle('empty', rec.karts.length === 0);
  }

  function rebuild(s: ServiceState): void {
    for (const r of rows.values()) forget(r.el);
    rows.clear();
    const themes = new Map<string, HTMLElement[]>();
    for (const t of s.catalog.tracks) {
      if (!pickable(t)) continue;
      const art = h('div', { class: 'rc-art' }, h('b', {}, plain(t.name)));
      const img = h('img', { class: 'rc-art-img', alt: '', decoding: 'async' });
      img.addEventListener('error', () => { img.remove(); art.classList.remove('has-img'); });
      img.addEventListener('load', () => art.classList.add('has-img'));
      art.append(img);
      lazy(img, () => trackCard(t.id));
      const row: Row = { el: h('div', { class: 'card rc-row', 'data-track': t.id }), main: h('div', { class: 'rc-main' }), det: h('div', { class: 'rc-det' }), sig: '' };
      row.el.append(art, row.main, row.det);
      rows.set(t.id, row);
      (themes.get(t.theme) ?? themes.set(t.theme, []).get(t.theme)!).push(row.el);
    }
    list.replaceChildren(...[...themes].map(([id, els]) => h('section', { class: 'rc-theme' },
      h('h2', {}, plain(s.catalog.themes[id] ?? id), h('span', {}, `${els.length} 張`)), h('div', { class: 'rc-rows' }, ...els))));
  }

  function render(): void {
    if (!shownNow) return;
    const s = train.service;
    note.textContent = !s ? '正在連到訓練服務…' : rows.size === 0 && !s.catalog.tracks.some(pickable) ? '沒有能練的賽道' : '';
    if (!s) return;
    const key = JSON.stringify([s.catalog.themes, s.catalog.tracks.filter(pickable).map(t => [t.id, t.name, t.theme])]);
    if (key !== skeleton) { skeleton = key; rebuild(s); }
    const records = build(s);
    for (const t of s.catalog.tracks) {
      const row = rows.get(t.id), rec = records.get(t.id);
      if (!row || !rec) continue;
      const sig = JSON.stringify(rec);
      if (sig !== row.sig) { row.sig = sig; fillMain(row, plain(t.name), rec); fillDet(row, t.id, rec); }
    }
    const busy = train.pending !== null;
    for (const b of list.querySelectorAll<HTMLButtonElement>('button.rc-go')) b.disabled = busy;
  }

  list.addEventListener('click', e => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button.rc-go');
    if (b && !b.disabled) void chooseCombo(b.dataset.track!, Number(b.dataset.kart), b.dataset.branch);
  });
  on('train', render);

  return {
    shown(on_) {
      shownNow = on_;
      watchRecords(on_);
      if (on_) { render(); startLoading(); } else { io?.disconnect(); io = undefined; }
    },
  };
}
