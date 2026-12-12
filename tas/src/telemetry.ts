// 數值面板（RAM watch）：游標那一格的車子狀態。車速、氮氣、集氣、狀態用大字，其餘的數值排成緊湊的一格一格。
import { h, clear } from './dom';
import { state, on, telAt } from './store';
import { fmtTime } from './train';

const STATE: Record<number, string> = { 0: '一般', 2: '小噴', 3: '氮氣', 4: '氮氣', 10: '雙重氮氣' };
const SLIDE = ['—', '拖漂', '漂移中'];
const ILLEGAL: Record<number, string> = { 1: '瞬移', 2: '穿牆', 3: '數值無效' };

export function mountTelemetry(root: HTMLElement): void {
  const speed = h('span', { class: 'n tm-speed' });
  const slots = h('div', { class: 'tm-slots' });
  const gaugeBar = h('i', {}), gaugeText = h('span', { class: 'n tm-gauge-v' });
  const pill = h('span', { class: 'tm-state' });
  const grid = h('div', { class: 'tm-grid' });
  const big = (label: string, ...body: Node[]) => h('div', { class: 'tm-big' }, h('div', { class: 'tm-label' }, label), ...body);
  root.append(
    h('div', { class: 'tm-bigs' },
      big('車速', h('div', { class: 'tm-line' }, speed, h('small', {}, 'km/h'))),
      big('氮氣', slots),
      big('集氣', h('div', { class: 'tm-gauge' }, gaugeBar), gaugeText),
      big('狀態', pill)),
    grid);
  let prev: Record<string, string> = {};

  function render(): void {
    const t = state.tel, f = telAt(state.cursor); // outro：車子停在完賽那格
    if (!t.kmh) return;
    const v = (name: string) => t[name]?.[f] ?? 0;
    const accel = f > 0 ? (v('kmh') - t.kmh[f - 1]) / 0.016 : 0;
    speed.textContent = String(Math.round(v('kmh')));
    const count = v('slots');
    clear(slots);
    for (let i = 0; i < Math.max(2, count); i++) slots.append(h('i', { class: i < count ? 'on' : '' }));
    const gauge = Math.max(0, Math.min(100, v('gauge') * 100));
    gaugeBar.style.width = `${gauge.toFixed(1)}%`; gaugeText.textContent = `${Math.floor(gauge)}%`;
    const name = STATE[v('state')] ?? String(v('state'));
    pill.textContent = name; pill.className = `tm-state${v('state') === 2 ? ' jet' : v('state') ? ' boost' : ''}`;
    const finish = state.info?.finishFrame;
    const rows: Array<[string, string]> = [
      ['加速度', `${accel.toFixed(0)} km/h/s`], ['加速剩餘', v('boostMs') > 0 && v('state') ? `${(v('boostMs') / 1000).toFixed(2)} s` : '—'],
      ['側滑角', `${v('slip').toFixed(1)}°`], ['漂移', SLIDE[v('slide')] ?? '—'],
      ['進度', `${v('progress').toFixed(1)} m`], ['圈', String(v('lap'))],
      ['碰撞', String(v('collisions'))], ['瞬加', v('instant') ? '作用中' : '—'],
      ['位置 x', v('x').toFixed(2)], ['高度', v('y').toFixed(2)],
      ['位置 z', v('z').toFixed(2)], ['完賽', finish ? fmtTime(finish * 16) : '未完賽'],
      ['合法', v('illegal') ? ILLEGAL[v('illegal')] ?? '不合法' : state.info?.illegal && f >= state.info.illegal.frame ? '此後不合法' : '是'],
    ];
    clear(grid);
    const next: Record<string, string> = {};
    for (const [k, val] of rows) {
      next[k] = val;
      grid.append(h('span', { class: 'tm-k' }, k), h('span', { class: `tm-v${prev[k] !== undefined && prev[k] !== val ? ' chg' : ''}` }, val));
    }
    prev = next;
  }
  on('cursor', render); on('tel', render);
}
