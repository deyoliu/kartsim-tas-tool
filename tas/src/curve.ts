// 進步曲線：這個賽道與車的訓練分支，時間軸是累計訓練秒數，往上是變快（越快越高）。上面一個下拉選單：「全部」或單一分支，一開始是現在這條，
// 選了就留著，直到換賽道與車或現在這條換了才回到現在這條（不存偏好）。選「全部」時每條分支一條線（顏色同「存檔與分支」的色點）：
// 從原分支分出來的線從分出去的那一秒開始，和原分支的線之間畫一條虛線連到分出去的那一點；現在這條畫粗一點。選單一分支只畫它的線，座標軸照它排。
// 線後面有每場完賽的考試賽（含破紀錄的那場），一場一個小點（分支自己的顏色、半透明，沒有圖例與文字），看得出平均大概在哪；成績軸取最快到點的第 90 百分位（不比線需要的窄），更慢的點不畫（#40）。
// 大小由容器決定（ResizeObserver），座標軸的字都是畫面上看得到的，沒有滑鼠移上去才出現的東西。
import { h, clear } from './dom';
import { branchColor, fmtTime, type Curve } from './train';

const NS = 'http://www.w3.org/2000/svg';
const L = 62, R = 16, T = 10, B = 32; // 座標軸留的邊
const X_STEPS = [60, 300, 600, 1800, 3600, 7200, 14400, 21600, 43200, 86400];
const Y_STEPS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600];

const el = (name: string, attrs: Record<string, string>): SVGElement => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};
const label = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
const hours = (seconds: number): string => seconds < 3600 ? `${Math.round(seconds / 60)} 分` : `${+(seconds / 3600).toFixed(1)} 小時`;

const ALL = 'all'; // the 「全部」 option; a branch id never looks like this (b1, b2, ...)

export function mountCurve(root: HTMLElement): { update(curves: Curve[], activeId: string, combo?: string): void } {
  const pick = h('select', { class: 'curve-pick', 'aria-label': '分支', onchange: () => { choice = pick.value; draw(); } }) as HTMLSelectElement;
  const plot = h('div', { class: 'curve-plot' });
  const svg = el('svg', { class: 'tr-chart' }) as SVGSVGElement;
  plot.append(svg as unknown as Node);
  root.append(pick, plot);
  let curves: Curve[] = [], activeId = '', comboId = '';
  let choice: string | null = null; // null: follow the branch being shown

  /** What is drawn: 「全部」, or the picked branch (the shown one when nothing is picked or the pick is gone). */
  const picked = (): string => {
    const want = choice ?? activeId;
    return want === ALL || curves.some(c => c.branch === want) ? want : ALL;
  };

  const forkPoint = (c: Curve): [number, number] | null => {
    const parent = curves.find(p => p.branch === c.parent);
    const before = parent?.points.filter(p => p[0] <= c.forkedAtSeconds).at(-1) ?? parent?.points[0];
    return before ? [c.forkedAtSeconds, before[1]] : null;
  };

  function draw(): void {
    clear(svg as unknown as Element);
    const w = plot.clientWidth, hgt = plot.clientHeight;
    if (!w || !hgt) return;
    svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
    const one = picked() !== ALL, shown = one ? curves.filter(c => c.branch === picked()) : curves;
    const all = shown.flatMap(c => c.points);
    const races = shown.flatMap(c => c.races ?? []); // 每場完賽的考試賽：背景的小點，看得出平均大概在哪
    if (!all.length && !races.length) {
      const t = el('text', { x: String(w / 2), y: String(hgt / 2), 'text-anchor': 'middle', class: 'tr-chart-empty' });
      t.textContent = '還沒有曲線'; svg.append(t);
      return;
    }
    // 全部：從 0 到最晚的一點（含分出去的那一秒）；單一分支：從它第一點到它最後一點
    let first = Infinity, last = 0;
    for (const p of all) { first = Math.min(first, p[0]); last = Math.max(last, p[0]); }
    for (const p of races) { first = Math.min(first, p[0]); last = Math.max(last, p[0]); }
    const tMin = one ? first : 0;
    const tMax = Math.max(tMin + 1, last, ...(one ? [] : curves.map(c => c.forkedAtSeconds)));
    // 成績軸：最快的（線或點）到「線需要的最慢處」與「點的第 90 百分位」兩者較慢的；更慢的點不畫，幾場很慢的比賽不會把圖壓扁
    const times = Float64Array.from(races, p => p[1]).sort();
    let lo = times.length ? times[0] : Infinity, hi = times.length ? times[Math.floor((times.length - 1) * 0.9)] : -Infinity;
    for (const p of all) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
    const span = Math.max(1, hi - lo);
    const x = (t: number) => L + (t - tMin) / (tMax - tMin) * (w - L - R);
    const y = (s: number) => T + (s - lo) / span * (hgt - T - B); // 越快越靠上：最快的在最上面
    // 座標軸：橫線是成績，下面是練了多久
    const yStep = Y_STEPS.find(s => span / s <= 4) ?? 600;
    for (let v = Math.ceil(lo / yStep) * yStep; v <= hi; v += yStep) {
      svg.append(el('line', { x1: String(L), x2: String(w - R), y1: y(v).toFixed(1), y2: y(v).toFixed(1), class: 'curve-grid' }));
      const t = el('text', { x: String(L - 10), y: (y(v) + 5).toFixed(1), 'text-anchor': 'end', class: 'curve-axis' });
      t.textContent = label(v); svg.append(t);
    }
    const xStep = X_STEPS.find(s => (tMax - tMin) / s <= 6) ?? 86400;
    for (let t = Math.max(xStep, Math.ceil(tMin / xStep) * xStep); t <= tMax; t += xStep) {
      const tx = el('text', { x: x(t).toFixed(1), y: String(hgt - 8), 'text-anchor': 'middle', class: 'curve-axis' });
      tx.textContent = hours(t); svg.append(tx);
    }
    const dot = (c: Curve) => {
      const color = branchColor(c.branch), current = c.branch === activeId;
      const fork = c.parent && !one ? forkPoint(c) : null;
      if (fork && c.points.length) {
        svg.append(el('polyline', { points: `${x(fork[0]).toFixed(1)},${y(fork[1]).toFixed(1)} ${x(c.points[0][0]).toFixed(1)},${y(c.points[0][1]).toFixed(1)}`, class: 'tr-fork-link', stroke: color, fill: 'none' }));
      }
      if (fork) svg.append(el('circle', { cx: x(fork[0]).toFixed(1), cy: y(fork[1]).toFixed(1), r: '4', class: 'tr-fork', stroke: color, fill: 'none', 'data-branch': c.branch }));
      if (!c.points.length) return;
      svg.append(el('polyline', { points: c.points.map(p => `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' '), class: `tr-line-path${current ? ' current' : ''}`, stroke: color, fill: 'none', 'data-branch': c.branch }));
      if (c.stale) return; // 歷史留著，但最後一點不是現在的最佳：不標點
      const last = c.points.at(-1)!;
      svg.append(el('circle', { cx: x(last[0]).toFixed(1), cy: y(last[1]).toFixed(1), r: current ? '6' : '4', class: 'tr-dot', fill: color }));
    };
    // 每條分支的小點是同一個 path 的一串零長度線段（圓頭線帽就是圓點）：不管幾千點都只有一個元素、一趟迴圈
    for (const c of shown) {
      if (!c.races?.length) continue;
      const d: string[] = [];
      for (const p of c.races) if (p[1] <= hi) d.push(`M${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}h0`);
      svg.append(el('path', { d: d.join(''), class: 'tr-races', stroke: branchColor(c.branch), 'data-branch': c.branch, 'data-count': String(d.length) }));
    }
    for (const c of shown) if (c.branch !== activeId) dot(c); // 現在這條最後畫，蓋在上面
    for (const c of shown) if (c.branch === activeId) dot(c);
  }

  /** 選單：「全部」，然後每條分支一項（名稱加最新成績）。 */
  function fillPick(): void {
    clear(pick);
    pick.append(h('option', { value: ALL }, '全部'));
    for (const c of curves) {
      const last = c.stale ? undefined : c.points.at(-1);
      pick.append(h('option', { value: c.branch }, `${c.name} ${last ? fmtTime(Math.round(last[1] * 1000)) : '—'}`));
    }
    pick.value = picked();
  }

  new ResizeObserver(draw).observe(plot);
  return {
    update(next, active, combo = '') {
      const sign = (list: Curve[]) => JSON.stringify(list.map(c => [c.branch, c.name, c.parent, c.forkedAtSeconds, c.points.length, c.points.at(-1), c.stale, c.races?.length, c.races?.at(-1)]));
      if (sign(next) === sign(curves) && active === activeId && combo === comboId) return;
      if (active !== activeId || combo !== comboId) choice = null; // 換了賽道與車、或現在這條換了：回到現在這條
      curves = next; activeId = active; comboId = combo;
      fillPick(); draw();
    },
  };
}
