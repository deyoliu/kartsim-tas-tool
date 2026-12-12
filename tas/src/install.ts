// 安裝畫面：這台電腦還沒有訓練環境（服務答 installed:false 而且帶 install）時蓋住整個工具，不能略過，裝好自己消失。
// 四種樣子：能裝（下載多少、要用多少硬碟、現在剩多少，一顆按鈕）、空間不夠（只說還差多少，沒有按鈕）、進行中（百分比、進度條、第幾步）、
// 沒成功（一句白話的原因、再試一次）。資料與指令都在 train.ts（state 的 install、startInstall）；中斷、關工具、關機後再開工具由服務自己接著做，
// 這裡看到的就是進行中。裝好的那一刻整頁重新載入一次：遊戲資源與賽道卡、車圖是裝好之後才有的，開機時載入的清單要重來。
// 沒有 install（開發模式、壞掉的環境）就不出現，工具照常用、只是不能訓練。
import './install.css';
import { h, plain } from './dom';
import { on, persist } from './store';
import { train, fmtBytes, startInstall, type InstallState } from './train';

export function mountInstall(): void {
  const app = document.getElementById('app')!;
  const title = h('h1', { class: 'inst-title' });
  const tiles = h('div', { class: 'inst-tiles' });
  const percent = h('div', { class: 'n inst-percent' });
  const fill = h('div');
  const bar = h('div', { class: 'inst-bar' }, fill);
  const step = h('div', { class: 'inst-step' });
  const error = h('p', { class: 'inst-error' });
  const go = h('button', { class: 'primary inst-go', onclick: () => void startInstall() });
  const run = h('div', { class: 'inst-run' }, percent, bar, step);
  const el = h('div', { class: 'install', role: 'dialog', 'aria-label': '準備訓練環境', hidden: true },
    h('div', { class: 'card inst-card' }, title, tiles, run, error, go));
  document.body.append(el);

  const tile = (label: string, bytes: number): HTMLElement => h('div', { class: 'st' }, h('div', { class: 'lb' }, label), h('div', { class: 'n v' }, fmtBytes(bytes)));
  let shown = false;
  // 蓋住的時候，其他地方的鍵盤快速鍵（換頁、播放…）一律不動作；畫面自己的按鈕照常可以用鍵盤按。
  window.addEventListener('keydown', e => { if (shown && !el.contains(e.target as Node)) e.stopPropagation(); }, true);

  function render(): void {
    const s = train.service;
    const i: InstallState | null = s && !s.installed && train.link === 'up' ? s.install ?? null : null;
    if (!i) {
      if (shown && s?.installed) { persist(); location.reload(); }
      else if (shown && train.link === 'up') { shown = false; el.hidden = true; app.inert = false; } // 連線斷一下不算：畫面留著
      return;
    }
    shown = true;
    el.hidden = false;
    app.inert = true; // 後面的頁面不能點、也收不到鍵盤
    const running = i.phase === 'running', failed = i.phase === 'failed', short = !running && !failed && !i.enough;
    title.textContent = running ? '正在準備' : failed ? '沒有成功' : short ? '硬碟空間不夠' : '準備訓練環境';
    tiles.hidden = running || failed;
    if (!tiles.hidden) tiles.replaceChildren(...(short ? [tile('還差', i.missingBytes)]
      : [tile('要下載', i.downloadBytes), tile('需要硬碟', i.diskBytes), tile('現在剩', i.diskFree)]));
    run.hidden = !running;
    if (running) {
      const value = Math.min(99, Math.floor(i.doneBytes / Math.max(1, i.totalBytes) * 100));
      percent.textContent = `${value}%`;
      fill.style.width = `${value}%`;
      const at = i.steps.findIndex(x => x.id === i.current?.id) + 1;
      step.textContent = i.current ? [`第 ${at}／${i.steps.length} 步`, plain(i.current.label), plain(i.current.note ?? '')].filter(Boolean).join('　') : '';
    }
    error.hidden = !failed;
    error.textContent = failed ? plain(i.error ?? '') : '';
    go.hidden = running || short;
    go.textContent = failed ? '再試一次' : '開始準備';
    go.disabled = train.pending !== null;
  }
  on('train', render);
  render();
}
