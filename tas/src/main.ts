// 入口：上面的細狀態列、四個頁面、最下面的頁籤，加上開機載入。頁面一次全部掛好、之後不重建，換頁只換顯示哪一頁
// （沒顯示的頁用 visibility 藏起來，版面大小照舊，所以遊戲畫面不會被縮成 0）。各頁自己讀 store 與 train 的狀態、自己畫。
import { h, typing } from './dom';
import { dialogOpen } from './dialog';
import { api } from './api';
import { init, state, setCursor, emit } from './store';
import * as store from './store';
import { startCombo, loadStartBest, enableAutoLoad, train, refresh, startPolling } from './train';
import { getPrefs, setPrefs, type PageId } from './prefs';
import { applyVolume } from './audio';
import { mountStatusBar } from './statusbar';
import { mountToast } from './toast';
import { mountInstall } from './install';
import { mountEditor, type EditorPage } from './pages/editor';
import { mountTrain, type TrainPage } from './pages/train';
import { mountRecords } from './pages/records';
import { mountSettings } from './pages/settings';

interface Page { id: PageId; label: string; mount(root: HTMLElement): { shown?(on: boolean): void } }

let editor!: EditorPage, trainPage!: TrainPage;
/** 頁籤、數字鍵 1–4 與上次停在哪一頁（prefs.tab）都從這一張表來。 */
const PAGES: Page[] = [
  { id: 'train', label: '訓練', mount: root => (trainPage = mountTrain(root)) },
  { id: 'editor', label: '編輯器', mount: root => (editor = mountEditor(root)) },
  { id: 'records', label: '賽道紀錄', mount: mountRecords },
  { id: 'settings', label: '設定', mount: mountSettings },
];

const lite = getPrefs().lite;
const app = document.getElementById('app')!;
const statusBar = h('header', { class: 'status' });
const pagesBox = h('main', { class: 'pages' });
const tabBar = h('nav', { class: 'tabs', role: 'tablist' });
const bar = h('div', { class: 'load-bar' }, h('div'));
const loadText = h('div', {}, '載入中');
const overlay = h('div', { class: 'overlay' }, h('div', { class: 'load-box' }, loadText, bar));
app.append(statusBar, pagesBox, tabBar, overlay);

// ---------------------------------------------------------------- pages and tabs
const handles = new Map<PageId, { shown?(on: boolean): void }>();
const rootOf = new Map<PageId, HTMLElement>(), tabOf = new Map<PageId, HTMLElement>();
mountToast();
mountInstall();
mountStatusBar(statusBar);
for (const page of PAGES) {
  const root = h('section', { class: 'page', 'data-page': page.id });
  pagesBox.append(root);
  rootOf.set(page.id, root);
  handles.set(page.id, page.mount(root));
  const tab = h('button', { class: 'tab', 'data-page': page.id, role: 'tab', onclick: () => showPage(page.id) }, page.label);
  tabBar.append(tab);
  tabOf.set(page.id, tab);
}
function showPage(id: PageId): void {
  for (const page of PAGES) if (page.id !== id) handles.get(page.id)?.shown?.(false);
  for (const page of PAGES) {
    const on = page.id === id;
    rootOf.get(page.id)!.classList.toggle('on', on);
    tabOf.get(page.id)!.classList.toggle('on', on);
    tabOf.get(page.id)!.setAttribute('aria-selected', String(on));
  }
  handles.get(id)?.shown?.(true);
  setPrefs({ tab: id });
}
showPage(getPrefs().tab);

window.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
  if (typing(e.target) || dialogOpen()) return;
  const page = PAGES['1234'.indexOf(e.key)];
  if (page && e.key >= '1' && e.key <= '4') showPage(page.id);
});

// store: the page's store module, for the page checks (tools/tas-edit-seek.mjs and others); the built page (the exe) has no /src/store.ts to import
(window as unknown as { __tas: unknown }).__tas = { world: editor.world, state, store, train };

// ---------------------------------------------------------------- start
const progress = (v: number, m: string) => { (bar.firstChild as HTMLElement).style.width = `${Math.round(v * 100)}%`; loadText.textContent = m; };
try {
  progress(0.02, '連線到伺服器');
  // The 3D scene needs only the track and kart, so it loads while the server is still building the race.
  // The training service says which track and kart to open on (the one that trains, else the last one); the status bar shows it from here on.
  const boot = await startCombo(await api<{ track: string; vehicle: number }>('/api/boot'), text => progress(0.03, text));
  const scene = lite ? Promise.resolve() : editor.world.load(boot.track, boot.vehicle, (v, m) => progress(0.05 + v * 0.95, m));
  await init();
  progress(0.05, '載入 AI 最佳');
  await loadStartBest(); // the AI's best race of this combination is the branch the tool opens on
  const info = state.info!;
  await editor.map.refresh();
  // The editor needs only the server's data: hand it over now and keep loading the 3D view in its own box.
  overlay.classList.add('in-view');
  editor.view.append(overlay);
  setCursor(0);
  emit('cursor');
  document.title = `TAS · ${info.track}`;
  (window as unknown as { __tasUiReady: boolean }).__tasUiReady = true;
  enableAutoLoad(); // from here on, a better best race from the training replaces 「AI 最佳」 by itself
  await scene;
  if (!lite && (info.track !== boot.track || info.vehicle !== boot.vehicle)) await editor.world.load(info.track, info.vehicle, (v, m) => progress(0.05 + v * 0.95, m));
  overlay.remove();
  editor.place(true); applyVolume();
  (window as unknown as { __tasReady: boolean }).__tasReady = true;
  // The training page's replay is a second 3D view: it loads only now, after the editor's (one scene load at a time). 輕量 loads no view.
  if (!lite) trainPage.loadReplay(info.track, info.vehicle).catch(e => console.error('replay view', e));
} catch (e) {
  console.error(e);
  loadText.textContent = `載入失敗：${(e as Error).message}`;
  // A computer that cannot open a race yet (no game files before the install) still needs the install screen: ask the training service anyway.
  startPolling();
  void refresh();
}
