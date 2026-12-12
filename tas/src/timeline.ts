// 時間軸：整場的車速曲線、氮氣／小噴色帶、碰撞與存檔標記和游標。點或拖就是跳到那一格。顏色取自配色的 CSS 變數。
import { h } from './dom';
import { state, on, setCursor, last, end, FRAME_MS } from './store';
import { onPrefs } from './prefs';

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export function mountTimeline(root: HTMLElement): void {
  const canvas = h('canvas', { class: 'tl-canvas' });
  root.append(canvas);
  const ctx = canvas.getContext('2d')!;
  let dirty = true;
  const mark = () => { dirty = true; };

  const frameAt = (e: MouseEvent): number => {
    const r = canvas.getBoundingClientRect();
    return Math.round((e.clientX - r.left) / r.width * end());
  };
  let drag = false;
  canvas.addEventListener('mousedown', e => { drag = true; setCursor(frameAt(e)); });
  window.addEventListener('mousemove', e => { if (drag) setCursor(frameAt(e)); });
  window.addEventListener('mouseup', () => { drag = false; });

  function draw(): void {
    dirty = false;
    const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, hgt = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hgt * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const n = end(), m = last(), t = state.tel;
    if (!n || !t.kmh) return;
    const accent = css('--accent'), accent2 = css('--accent2'), muted = css('--muted'), text = css('--text'), bad = css('--bad');
    const x = (f: number) => f / n * w, base = hgt - 14, top = 6, vmax = 330;
    // 完賽後的 outro（#17）：沒有按鍵、車子定住
    if (n > m) { ctx.globalAlpha = .07; ctx.fillStyle = text; ctx.fillRect(x(m), 0, w - x(m), hgt); ctx.globalAlpha = 1; }
    // 色帶：氮氣（藍）、雙重氮氣（紫）、小噴（橘）
    const band = (pred: (s: number) => boolean, color: string): void => {
      ctx.fillStyle = color;
      let s = -1;
      for (let f = 0; f <= n + 1; f++) {
        const on = f <= n && pred(t.state[f]);
        if (on && s < 0) s = f;
        if (!on && s >= 0) { ctx.fillRect(x(s), base + 2, Math.max(1, x(f) - x(s)), 5); s = -1; }
      }
    };
    band(v => v === 3 || v === 4, accent2); band(v => v === 10, '#8a5cf6'); band(v => v === 2, '#f59e0b');
    // 車速曲線，下面淡淡填滿
    ctx.beginPath();
    let lastX = 0;
    for (let px = 0; px < w && Math.round(px / w * n) <= m; px++) {
      const f = Math.round(px / w * n), y = base - Math.min(1, t.kmh[f] / vmax) * (base - top);
      px ? ctx.lineTo(px, y) : ctx.moveTo(px, y);
      lastX = px;
    }
    ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.stroke();
    ctx.lineTo(lastX, base); ctx.lineTo(0, base); ctx.closePath();
    ctx.globalAlpha = .14; ctx.fillStyle = accent; ctx.fill(); ctx.globalAlpha = 1;
    // 碰撞
    ctx.fillStyle = bad;
    for (let f = 1; f <= n; f++) if (t.collisions[f] > t.collisions[f - 1]) ctx.fillRect(x(f) - 1, top, 2, base - top);
    // 不合法的第一格
    const ill = state.info?.illegal;
    if (ill) { ctx.fillStyle = '#e0a800'; ctx.fillRect(x(ill.frame) - 1, 0, 2, hgt); }
    // 完賽
    const fin = state.info?.finishFrame;
    if (fin) { ctx.fillStyle = text; ctx.fillRect(x(fin) - 1, 0, 2, 8); }
    // 存檔
    ctx.fillStyle = accent2;
    for (const s of state.saves) if (s.branch === state.active) { const px = x(s.frame); ctx.beginPath(); ctx.moveTo(px, hgt - 1); ctx.lineTo(px - 5, hgt - 9); ctx.lineTo(px + 5, hgt - 9); ctx.fill(); }
    // 游標
    ctx.fillStyle = accent; ctx.fillRect(x(state.cursor) - 1, 0, 3, hgt);
    ctx.beginPath(); ctx.arc(x(state.cursor) + .5, 6, 6, 0, Math.PI * 2); ctx.fill();
    // 秒數刻度
    ctx.fillStyle = muted; ctx.font = '15px sans-serif';
    const stepSeconds = n * FRAME_MS / 1000 > 120 ? 20 : 10;
    for (let s = 0; s * 1000 / FRAME_MS <= n; s += stepSeconds) ctx.fillText(`${s}s`, x(s * 1000 / FRAME_MS) + 8, 18);
  }

  on('tel', mark); on('cursor', mark); on('branches', mark); on('inputs', mark);
  onPrefs(mark); // 換配色：畫布的顏色是畫的當下讀的，要重畫
  new ResizeObserver(mark).observe(canvas);
  const loop = () => { if (dirty) draw(); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}
