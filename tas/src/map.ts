// 俯瞰圖：賽道（路面、牆）、我們自己切的檢查點、可切換的分段線、整場的行車線、目前的車位。
// 分段線是遊戲自己的（world/gates.ts）：車子這一格的移動線段穿過下一道門，路段才往前推進；
// 遙測的 section 欄位就是車子所在的路段，路段改變的那一格 = 穿過前一個路段的門。
// 編號：路段 i 的出口門是門 i+1，最後一道是終點線。
// 檢查點（tools/tas-checkpoints.mjs，伺服器由賽道幾何算出，GET /api/map 的 checkpoints）= 其中挑出的一道門，
// 那道門和它之前到上一個檢查點的幾道門併成一組。預設只畫檢查點；「分段線」開關打開才畫全部的門。
// 操作：滾輪縮放、拖曳平移、雙擊回到全圖；點檢查點 = 跳過去並當區段起點，Shift+點檢查點 = 區段終點。
// 起終點線也能點（#18）：它的通過依序是 GO（第 0 格）、每圈結束、完賽，所以能選「起跑→檢查點 1」「最後檢查點→終點」。
// 編輯檢查點（右上角按鈕）：顯示全部分段線，點分段線 = 在那裡新增檢查點，點檢查點 = 刪除，把檢查點拖到另一道分段線 = 移過去；
// 「回復自動」換回伺服器算的那一組。調整後的整組依賽道存在 localStorage（tools/tas-checkpoint-edit.mjs 是純邏輯）。
import { h } from './dom';
import { api } from './api';
import { state, on, emit, setCursor, setMessage, seconds, loadCheckpoints, saveCheckpoints } from './store';
import { gatesCrossed } from '@tools/tas-gates.mjs';
import { toggleGate, moveGate, sameGates } from '@tools/tas-checkpoint-edit.mjs';
import { routeLoop } from '@tools/route-loop.mjs';
import { wallHits, sectionsOf, rangeOf, mountStretchBar, stretchColor, type Hit } from './stretches';

interface TrackMap {
  road: number[]; walls: number[]; start: [number, number]; first: number; last: number;
  sections: Array<{ center: Array<[number, number]>; gate: [[number, number], [number, number]]; name: string; next: number[] }>;
  checkpoints: { gates: number[]; count: number; length: number; bends: number[]; gaps: number[]; limit: number; window: number; gateBend: number[] };
}
/** 岔路的另一條路（#35）：離主路的線，不要求 AI 走，只讓人看見這裡也有路。 */
const WAY_COLOR = '#b7f23a';
/** 第 gate 道門被穿過的格（每圈一次）。 */
type Crossings = Map<number, Array<{ frame: number; lap: number }>>;

/**
 * root 是蓋在編輯器上的俯瞰圖視窗裡的那一塊。視窗關著時不畫（setActive(false)），打開時重畫一次。
 * 俯瞰圖自己的 Esc：編輯檢查點中先結束編輯、有選區段先取消選取，這時不關視窗（再按一次才關）。
 */
export function mountMap(root: HTMLElement): { refresh(): Promise<void>; setActive(on: boolean): void } {
  const canvas = h('canvas', { class: 'map-canvas' });
  const info = h('div', { class: 'map-info' });
  const tip = h('div', { class: 'map-tip' });
  const segText = h('span', { class: 'grow' });
  const seg = h('div', { class: 'map-seg' }, segText,
    h('button', { onclick: () => { if (state.segment) jump(state.segment.from); } }, '起點'),
    h('button', { onclick: () => { if (state.segment) jump(state.segment.to); } }, '終點'),
    h('button', { 'aria-label': '取消選取', onclick: () => select(null) }, '×'));
  const detail = h('input', { type: 'checkbox', onchange: () => draw() }) as HTMLInputElement;
  const detailBox = h('label', { class: 'map-detail' }, detail, '分段線');
  const editBtn = h('button', { class: 'map-edit', onclick: () => setEditing(!editing) }, '編輯檢查點');
  const circleBtn = h('button', { class: 'map-circle', onclick: () => setCircling(!circling) }, '圈選路段');
  const tools = h('div', { class: 'map-tools' }, circleBtn, editBtn, detailBox);
  const editText = h('span', { class: 'grow' });
  const editBar = h('div', { class: 'map-editbar' }, editText,
    h('button', { onclick: () => setCheckpoints(auto, true) }, '回復自動'),
    h('button', { onclick: () => setEditing(false) }, '完成'));
  root.append(canvas, info, tip, tools, seg, editBar);
  const stretchBar = mountStretchBar(root, () => draw());
  let active = false;

  let map: TrackMap | undefined;
  let crossings: Crossings = new Map();
  let base: HTMLCanvasElement | undefined; // 靜態層：路面、牆
  let view = { scale: 1, ox: 0, oy: 0, rot: false, w: 0, h: 0, dpr: 1 };
  let zoom = { k: 1, tx: 0, ty: 0 }; // 使用者的縮放平移，套在 fit 的結果上（畫布像素）
  let ways: Array<Array<[number, number]>> = []; // 岔路的每一條另一條路的中線（沒有岔路的賽道是空的）
  let hover = -1;
  let cps: number[] = []; // 檢查點的門（路線順序）：自動的，或手動調整過的
  let auto: number[] = []; // 伺服器算的那一組
  let editing = false;
  let detailBefore = false; // 進編輯前「分段線」勾選的狀態，離開時還原
  let cpDrag: { from: number; to: number; x: number; y: number; moved: boolean } | null = null; // 正在把檢查點拖去別的門
  let suppressClick = false; // 剛拖完（檢查點或平移），緊接著的 click 不算
  let pickA = -1; // 區段起點的門（還沒選終點時）
  // 圈選路段（#32）：撞牆的位置一直畫；圈選時沿賽道拖曳（或點撞牆標記）圈一段，圈好的清單在 stretchBar（草稿）
  let circling = false;
  let hits: Hit[] = []; // 這場比賽的每一次撞牆
  let trackPts: Array<{ sec: number; x: number; z: number }> = []; // 每個路段中線上的點（找離滑鼠最近的路段用）
  let circ: { a: number; b: number; x: number; y: number; moved: boolean } | null = null; // 正在拖的：起訖路段

  /** 世界 (x, z) → 畫布像素。y 往下 = +z，從上往下看不鏡像；賽道比較直立時轉 90° 塞進窄欄。 */
  const px = (x: number, z: number): [number, number] => {
    const [a, b] = view.rot ? [view.ox + z * view.scale, view.oy - x * view.scale] : [view.ox + x * view.scale, view.oy + z * view.scale];
    return [a * zoom.k + zoom.tx, b * zoom.k + zoom.ty];
  };

  function fit(): void {
    const r = root.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr)), hgt = Math.max(1, Math.round(r.height * dpr));
    canvas.width = w; canvas.height = hgt;
    // 只對準路線本身（每個路段的中線與門的兩端）加一點邊，不是整個模型：地面常比賽道大好幾倍，賽道會縮在中間（#32）
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const take = (x: number, z: number): void => {
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    };
    for (const s of map!.sections) { for (const [x, z] of s.center) take(x, z); take(...s.gate[0]); take(...s.gate[1]); }
    if (!(maxX >= minX)) for (let i = 0; i < map!.road.length; i += 2) take(map!.road[i], map!.road[i + 1]); // 沒有路段時退回整個模型
    const margin = 6 + 0.04 * Math.max(maxX - minX, maxZ - minZ);
    minX -= margin; maxX += margin; minZ -= margin; maxZ += margin;
    const pad = 14 * dpr, top = 50 * dpr, bottom = (circling ? 150 : 40) * dpr, bw = w - 2 * pad, bh = hgt - bottom - top;
    const plain = Math.min(bw / (maxX - minX), bh / (maxZ - minZ)), turned = Math.min(bw / (maxZ - minZ), bh / (maxX - minX));
    const rot = turned > plain * 1.15, scale = rot ? turned : plain;
    view = rot
      ? { scale, rot, w, h: hgt, dpr, ox: pad + (bw - (maxZ - minZ) * scale) / 2 - minZ * scale, oy: top + (bh - (maxX - minX) * scale) / 2 + maxX * scale }
      : { scale, rot, w, h: hgt, dpr, ox: pad + (bw - (maxX - minX) * scale) / 2 - minX * scale, oy: top + (bh - (maxZ - minZ) * scale) / 2 - minZ * scale };
  }

  function drawBase(): void {
    const m = map!;
    base ??= document.createElement('canvas');
    base.width = view.w; base.height = view.h;
    const g = base.getContext('2d')!;
    const tris = (flat: number[], fill: string) => {
      g.fillStyle = fill; g.strokeStyle = fill; g.lineWidth = 0.6;
      g.beginPath();
      for (let i = 0; i < flat.length; i += 6) {
        const a = px(flat[i], flat[i + 1]), b = px(flat[i + 2], flat[i + 3]), c = px(flat[i + 4], flat[i + 5]);
        g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.lineTo(c[0], c[1]); g.closePath();
      }
      g.fill(); g.stroke();
    };
    tris(m.road, '#3b4150');
    tris(m.walls, '#7c8597');
  }

  function crossed(gate: number): boolean { return (crossings.get(gate) ?? []).some(c => c.frame <= state.cursor); }
  /** 可以點的門的通過：起終點線是 GO（第 0 格）、每圈結束、完賽。起跑格在線後面的賽道（沙漠），GO 後幾格會先過一次線，
   *  那時圈數才從 0 變 1，不是一圈結束，所以只留過線時圈數 ≥ 2 的。 */
  function passes(gate: number): Array<{ frame: number; lap: number }> {
    const list = crossings.get(gate) ?? [];
    return gate === map?.last ? [{ frame: 0, lap: 0 }, ...list.filter(c => c.lap >= 2)] : list;
  }
  const clickable = (gate: number) => cps.includes(gate) || gate === map?.last;

  /** 門 i 是否在選取的區段裡（起點門之後到終點門，可以跨圈）。 */
  function inSegment(i: number): boolean {
    const s = state.segment, n = map!.sections.length;
    if (!s) return false;
    if (s.a < 0) return i <= s.b;
    const span = (s.b - s.a + n) % n || n, d = (i - s.a + n) % n;
    return d > 0 && d <= span;
  }

  function line(from: number, to: number, color: string, width: number): void {
    const g = canvas.getContext('2d')!, t = state.tel;
    g.strokeStyle = color; g.lineWidth = width * view.dpr; g.beginPath();
    for (let f = from; f <= to; f++) { const [a, b] = px(t.x[f], t.z[f]); f === from ? g.moveTo(a, b) : g.lineTo(a, b); }
    g.stroke();
  }

  /** 路段 secs 的中線，照順序接起來（每隔幾個點取一個，夠畫了）。 */
  function centerline(secs: number[]): Array<[number, number]> {
    const pts: Array<[number, number]> = [];
    for (const i of secs) { const c = map!.sections[i].center; for (let k = 0; k < c.length; k += 3) pts.push(c[k]); if (c.length) pts.push(c[c.length - 1]); }
    return pts;
  }
  function ribbon(g: CanvasRenderingContext2D, pts: Array<[number, number]>, color: string, width: number, dash: number[] = []): void {
    if (pts.length < 2) return;
    g.save(); g.strokeStyle = color; g.lineWidth = width * view.dpr; g.lineCap = 'round'; g.lineJoin = 'round'; g.setLineDash(dash.map(v => v * view.dpr));
    g.beginPath();
    pts.forEach(([x, z], k) => { const [a, b] = px(x, z); k ? g.lineTo(a, b) : g.moveTo(a, b); });
    g.stroke(); g.restore();
  }
  /** 每個岔口的另一條路：從岔口路段的尾端，經過那條路的路段，到接回主路的路段的頭。主路是 routeLoop 的 loop，不在這裡。 */
  function findWays(): Array<Array<[number, number]>> {
    const secs = map!.sections;
    if (!secs.some(s => s.next.length > 1)) return [];
    const { forks } = routeLoop(secs.map(s => ({ outgoing: s.next.map(section => ({ section, gate: { final: false } })), incoming: [] })), map!.first);
    return forks.map(({ fork, merge, first }) => {
      const way: number[] = [];
      for (let i = first; i !== merge; i = secs[i].next[0]) way.push(i);
      return [secs[fork].center.at(-1), ...centerline(way), secs[merge].center[0]].filter((p): p is [number, number] => !!p);
    });
  }
  /** 這條分支圈好的路段（圈選時是草稿）：一段一種顏色、中間一個編號；拖到一半的那段用白色虛線。 */
  function drawStretches(g: CanvasRenderingContext2D, d: number): void {
    const n = map!.sections.length;
    stretchBar.list().forEach((s, k) => {
      const pts = centerline(sectionsOf(s, n));
      ribbon(g, pts, `${stretchColor(k)}99`, 12);
      if (!pts.length) return;
      const [cx, cy] = px(...pts[Math.floor(pts.length / 2)]);
      g.fillStyle = stretchColor(k); g.beginPath(); g.arc(cx, cy, 10 * d, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#101319'; g.font = `bold ${13 * d}px sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(String(k + 1), cx, cy + d * 0.5);
    });
    if (circ && circ.moved) ribbon(g, centerline(sectionsOf(rangeOf(circ.a, circ.b, n), n)), '#ffffffcc', 12, [6, 5]);
  }
  /** 撞牆的位置：每一次一個紅點，圈選時畫大一點。 */
  function drawHits(g: CanvasRenderingContext2D, d: number): void {
    const r = (circling ? 7 : 5) * d;
    for (const hit of hits) {
      const [x, y] = px(hit.x, hit.z);
      g.fillStyle = '#ff3b6b'; g.strokeStyle = '#ffffff'; g.lineWidth = 1.5 * d;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); g.stroke();
    }
  }
  /** 畫布上 (mx, my) 最近的路段中線點屬於哪個路段；離得比 radius（畫布像素）遠就是 -1。 */
  function sectionAt(mx: number, my: number, radius: number): number {
    let best = -1, bestD = radius * radius;
    for (const p of trackPts) { const [a, b] = px(p.x, p.z), dist = (a - mx) ** 2 + (b - my) ** 2; if (dist < bestD) { bestD = dist; best = p.sec; } }
    return best;
  }
  /** 畫布上 (mx, my) 附近（radius 畫布像素內）最近的撞牆標記。 */
  function hitAt(mx: number, my: number, radius: number): Hit | undefined {
    let best: Hit | undefined, bestD = radius * radius;
    for (const hit of hits) { const [a, b] = px(hit.x, hit.z), dist = (a - mx) ** 2 + (b - my) ** 2; if (dist < bestD) { bestD = dist; best = hit; } }
    return best;
  }

  function draw(): void {
    if (!map || !base || !active) return;
    const g = canvas.getContext('2d')!, d = view.dpr, t = state.tel, sg = state.segment;
    g.clearRect(0, 0, view.w, view.h);
    g.drawImage(base, 0, 0);
    for (const pts of ways) ribbon(g, pts, WAY_COLOR, 5);
    drawStretches(g, d);
    // 行車線：走過的亮、還沒走的暗，選取的區段另外標
    if (t.x) {
      const n = t.x.length, cut = Math.min(state.cursor, n - 1);
      line(0, cut, '#4ea1ff', 1.5);
      line(cut, n - 1, '#4ea1ff55', 1.5);
      if (sg) line(Math.min(sg.from, n - 1), Math.min(sg.to, n - 1), '#3fe0d0', 3);
    }
    drawHits(g, d);
    // 分段線（細部層）：只在開關打開時畫；選取的區段裡的細門另外上色
    const showAll = detail.checked, isCp = new Set(cps), moving = cpDrag?.moved ? cpDrag : null;
    g.font = `${10 * d}px sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
    const labelEvery = zoom.k >= 3 ? 1 : zoom.k >= 1.6 ? 5 : 10;
    const side = (p: number[], q: number[], gap: number): [number, number] => [q[0] + (q[0] - p[0]) * 0.25 + gap * Math.sign(q[0] - p[0] || 1), q[1] + (q[1] - p[1]) * 0.25];
    if (showAll) map.sections.forEach((s, i) => {
      if (isCp.has(i) || i === map!.last) return;
      const [a, b] = s.gate, p = px(a[0], a[1]), q = px(b[0], b[1]);
      g.strokeStyle = sg && inSegment(i) ? '#2a9d9399' : crossed(i) ? '#6fd28a66' : '#ffb34766';
      g.lineWidth = 1 * d;
      g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke();
      if ((i + 1) % labelEvery === 0) { g.fillStyle = '#8a93a3'; const [lx, ly] = side(p, q, 6 * d); g.fillText(String(i + 1), lx, ly); }
    });
    // 檢查點（終點線也畫，白色）
    const drawn = [...cps, ...(isCp.has(map.last) ? [] : [map.last])];
    for (const i of drawn) {
      const [a, b] = map.sections[i].gate, p = px(a[0], a[1]), q = px(b[0], b[1]);
      const finish = i === map.last, on_ = i === hover, ends = sg && (i === sg.a || i === sg.b) || i === pickA;
      g.strokeStyle = moving?.from === i ? '#ffffff44' : ends ? '#3fe0d0' : finish ? '#ffffff' : on_ ? '#ffe08a' : sg && inSegment(i) ? '#2a9d93' : crossed(i) ? '#6fd28a' : '#ffb347';
      g.lineWidth = (finish ? 2.5 : 3) * d;
      g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke();
      g.fillStyle = ends ? '#3fe0d0' : on_ ? '#ffe08a' : '#e4e9f2';
      g.font = `bold ${11 * d}px sans-serif`;
      const [lx, ly] = side(p, q, 7 * d);
      g.fillText(isCp.has(i) ? `${finish ? '終點·' : ''}${cps.indexOf(i) + 1}` : '終點', lx, ly);
    }
    // 編輯：游標下可以新增的門、拖曳的落點
    const mark = (i: number, color: string, width: number) => {
      const [a, b] = map!.sections[i].gate, p = px(a[0], a[1]), q = px(b[0], b[1]);
      g.strokeStyle = color; g.lineWidth = width * d; g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke();
      g.fillStyle = color; g.font = `bold ${11 * d}px sans-serif`;
      const [lx, ly] = side(p, q, 7 * d); g.fillText(String(i + 1), lx, ly);
    };
    if (editing && !moving && hover >= 0 && !isCp.has(hover)) mark(hover, '#ffe08a', 3);
    if (moving && moving.to !== moving.from) mark(moving.to, '#3fe0d0', 4);
    // 車
    if (t.x) {
      const f = Math.min(state.cursor, t.x.length - 1), g2 = Math.min(f + 3, t.x.length - 1), g1 = Math.max(0, g2 - 6);
      const [cx, cy] = px(t.x[f], t.z[f]), [ax, ay] = px(t.x[g1], t.z[g1]), [bx, by] = px(t.x[g2], t.z[g2]);
      const ang = Math.atan2(by - ay, bx - ax);
      g.save(); g.translate(cx, cy); g.rotate(ang);
      g.fillStyle = '#ff5a5a'; g.strokeStyle = '#000'; g.lineWidth = d;
      g.beginPath(); g.moveTo(8 * d, 0); g.lineTo(-5 * d, 5 * d); g.lineTo(-5 * d, -5 * d); g.closePath(); g.fill(); g.stroke();
      g.restore();
    }
    renderInfo();
  }

  const cpName = (i: number) => i < 0 ? '起跑' : cps.includes(i) ? `檢查點 ${cps.indexOf(i) + 1}` : i === map!.last ? '起終點線' : `門 ${i + 1}`;
  /** 區段起點的名稱：起終點線的第 0 次通過是 GO。 */
  const startName = (a: number, from: number) => a === map!.last && from === 0 ? '起跑' : cpName(a);
  /** 檢查點 i 併了哪幾道分段線：上一個檢查點之後到它自己（可以繞過圈首，所以回傳門數和起訖門號）。 */
  function group(i: number): { first: number; count: number } {
    const k = cps.indexOf(i), prev = cps[(k - 1 + cps.length) % cps.length], n = map!.sections.length;
    const count = (i - prev + n) % n || n;
    return { first: (i - count + 1 + n) % n, count };
  }

  function renderInfo(): void {
    const t = state.tel, m = map;
    if (!t.section || !m) { info.textContent = ''; return; }
    const f = Math.min(state.cursor, t.section.length - 1);
    // 最近穿過的門 = 目前所在路段的前一個
    let lastGate = -1, lastFrame = 0;
    for (const gate of cps) for (const c of crossings.get(gate) ?? []) if (c.frame <= f && c.frame >= lastFrame) { lastGate = gate; lastFrame = c.frame; }
    const count = `每圈 ${cps.length} 個檢查點${edited() ? ' · 手動調整' : ''}`;
    info.textContent = lastGate < 0
      ? `${count} · 還沒過第一個`
      : `第 ${t.lap[f] || 1} 圈 · 過了${cpName(lastGate)} ${seconds(lastFrame)} s · 距今 ${seconds(f - lastFrame)} s · ${count}`;
    const s = state.segment;
    seg.style.display = !editing && !circling && (s || pickA >= 0) ? '' : 'none';
    editBar.style.display = editing ? 'flex' : 'none';
    stretchBar.el.style.display = circling ? 'flex' : 'none';
    editText.textContent = `每圈 ${cps.length} 個檢查點${edited() ? ' · 手動調整' : ''} · 點分段線＝新增 · 點檢查點＝刪除 · 拖到另一道分段線＝移過去`;
    segText.textContent = s
      ? `區段 ${startName(s.a, s.from)} → ${cpName(s.b)}：${seconds(s.to - s.from)} s · 第 ${s.from}–${s.to} 格`
      : `區段起點 ${startName(pickA, passes(pickA)[pickNth]?.frame ?? -1)}，Shift+點終點的檢查點或起終點線`;
  }

  function computeCrossings(): void {
    crossings = new Map();
    const s = state.tel.section, lap = state.tel.lap;
    if (!s) return;
    for (let f = 1; f < s.length; f++) if (s[f] !== s[f - 1]) {
      for (const gate of gatesCrossed(state.routeNext, s[f - 1], s[f])) { // 跳過一道門時，這一格也算過了被跳過的門
        const list = crossings.get(gate) ?? [];
        list.push({ frame: f, lap: lap[f] });
        crossings.set(gate, list);
      }
    }
  }

  /** 區段的格：起點門的第 nth 次通過（a = -1 是起跑 = 第 0 格；起終點線的第 0 次也是 GO）之後第一次通過終點門。 */
  function resolve(a: number, nth: number, b: number): typeof state.segment {
    const from = a < 0 ? 0 : passes(a)[nth]?.frame;
    if (from === undefined) return null;
    const ends = b === map!.last ? passes(b).slice(1) : crossings.get(b) ?? []; // 起終點線當終點：各圈結束，不算起跑那次過線
    const to = ends.find(c => c.frame > from)?.frame;
    return to === undefined ? null : { a, b, from, to };
  }
  let segNth = 0; // 起點門是第幾次通過（改按鍵後重算區段用）
  function select(s: typeof state.segment): void {
    state.segment = s; pickA = -1;
    if (s && s.a >= 0) segNth = passes(s.a).findIndex(c => c.frame === s.from);
    draw();
  }

  /** 畫布上 (mx, my) 到第 i 道門（橫過路面的線段）的距離。 */
  function gateDistance(i: number, mx: number, my: number): number {
    const [a, b] = map!.sections[i].gate, p = px(a[0], a[1]), q = px(b[0], b[1]);
    const vx = q[0] - p[0], vy = q[1] - p[1], len = vx * vx + vy * vy || 1;
    const u = Math.max(0, Math.min(1, ((mx - p[0]) * vx + (my - p[1]) * vy) / len));
    return Math.hypot(mx - p[0] - u * vx, my - p[1] - u * vy);
  }
  /** ids 裡離 (mx, my) 最近、且在 radius（畫布像素）內的門；沒有 = -1。 */
  function nearest(ids: Iterable<number>, mx: number, my: number, radius: number): number {
    let best = -1, bestD = radius;
    for (const i of ids) { const dist = gateDistance(i, mx, my); if (dist < bestD) { bestD = dist; best = i; } }
    return best;
  }
  /** 滑鼠附近（8 px 內）的檢查點或起終點線；編輯時沒有就找任一道分段線（一般模式分段線細部層只能看）。 */
  function gateAt(mx: number, my: number): number {
    if (!map) return -1;
    const r = 8 * view.dpr, cp = nearest(editing ? cps : [...cps, map.last], mx, my, r);
    return cp >= 0 || !editing ? cp : nearest(map.sections.keys(), mx, my, r);
  }

  function jump(frame: number): void {
    if (state.playing) { state.playing = false; emit('play'); }
    setCursor(frame);
  }

  // 縮放平移：重畫靜態層要走一遍所有三角形，用 rAF 合併
  let pending = 0;
  function rezoom(): void { if (!pending) pending = requestAnimationFrame(() => { pending = 0; drawBase(); draw(); }); }
  const local = (e: { clientX: number; clientY: number }): [number, number] => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * view.dpr, (e.clientY - r.top) * view.dpr]; };
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const [mx, my] = local(e), f = Math.exp(-e.deltaY * 0.0015), k = Math.min(40, Math.max(1, zoom.k * f)), r = k / zoom.k;
    zoom = k === 1 ? { k: 1, tx: 0, ty: 0 } : { k, tx: mx - (mx - zoom.tx) * r, ty: my - (my - zoom.ty) * r };
    rezoom();
  }, { passive: false });
  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | null = null;
  canvas.addEventListener('mousedown', e => {
    if (circling) { // 圈選時：左鍵沿賽道拖曳圈一段（不拖就是點撞牆標記），右鍵拖曳平移
      if (e.button === 2) drag = { x: e.clientX, y: e.clientY, tx: zoom.tx, ty: zoom.ty, moved: false };
      else if (e.button === 0) { const [mx, my] = local(e), s = sectionAt(mx, my, 40 * view.dpr); circ = { a: s, b: s, x: e.clientX, y: e.clientY, moved: false }; }
      return;
    }
    if (e.button !== 0) return;
    if (editing && hover >= 0 && cps.includes(hover)) cpDrag = { from: hover, to: hover, x: e.clientX, y: e.clientY, moved: false }; // 按在檢查點上 = 拖它，不是平移
    else drag = { x: e.clientX, y: e.clientY, tx: zoom.tx, ty: zoom.ty, moved: false };
  });
  window.addEventListener('mousemove', e => {
    if (circ) {
      if (!circ.moved && Math.hypot(e.clientX - circ.x, e.clientY - circ.y) < 4) return;
      circ.moved = true;
      const s = sectionAt(...local(e), 60 * view.dpr);
      if (s >= 0) { if (circ.a < 0) circ.a = s; circ.b = s; }
      draw();
      return;
    }
    if (cpDrag) {
      if (!cpDrag.moved && Math.hypot(e.clientX - cpDrag.x, e.clientY - cpDrag.y) < 4) return;
      cpDrag.moved = true; canvas.style.cursor = 'grabbing';
      const [mx, my] = local(e), free = [...map!.sections.keys()].filter(i => !cps.includes(i));
      cpDrag.to = nearest([cpDrag.from, ...free], mx, my, Infinity); // 落點 = 離游標最近、還不是檢查點的門（或放回原處）
      tip.textContent = cpDrag.to === cpDrag.from ? '放開＝不動' : `放開＝移到門 ${cpDrag.to + 1}`;
      tip.style.display = 'block';
      tip.style.left = `${e.clientX - root.getBoundingClientRect().left + 12}px`;
      tip.style.top = `${e.clientY - root.getBoundingClientRect().top + 12}px`;
      draw();
      return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true; canvas.style.cursor = 'grabbing'; tip.style.display = 'none';
    zoom = { ...zoom, tx: drag.tx + dx * view.dpr, ty: drag.ty + dy * view.dpr };
    rezoom();
  });
  window.addEventListener('mouseup', () => {
    if (circ) { // 拖過 = 圈 a 到 b；沒拖 = 點撞牆標記，圈它所在的路段和前後各一段
      const c = circ, n = map!.sections.length; circ = null;
      const hit = c.moved ? undefined : hitAt(...local({ clientX: c.x, clientY: c.y }), 12 * view.dpr);
      const range = c.moved ? (c.a >= 0 && c.b >= 0 ? rangeOf(c.a, c.b, n) : null) : hit && hit.section >= 0 ? { from: (hit.section - 1 + n) % n, to: (hit.section + 1) % n } : null;
      const said = range ? stretchBar.add(range, n) : null;
      if (said) setMessage(said);
      draw();
    }
    if (cpDrag) {
      const d = cpDrag; cpDrag = null;
      if (d.moved) {
        suppressClick = true; setTimeout(() => { suppressClick = false; });
        canvas.style.cursor = ''; tip.style.display = 'none';
        if (d.to !== d.from) setCheckpoints(moveGate(cps, d.from, d.to, map!.sections.length), true); else draw();
      }
    }
    // 放開就結束平移：緊接著的 click 由 suppressClick 擋（忙的時候計時器比下一次移動晚到，留著 drag 會讓沒按鍵的移動也拖動地圖）
    if (drag?.moved) { canvas.style.cursor = ''; suppressClick = true; setTimeout(() => { suppressClick = false; }); }
    drag = null;
  });
  canvas.addEventListener('dblclick', () => { zoom = { k: 1, tx: 0, ty: 0 }; rezoom(); });

  canvas.addEventListener('mousemove', e => {
    if (drag?.moved || cpDrag) return;
    if (circling) { canvas.style.cursor = 'crosshair'; return; }
    const [mx, my] = local(e), i = gateAt(mx, my);
    if (i !== hover) { hover = i; draw(); }
    if (i < 0) { tip.style.display = 'none'; canvas.style.cursor = ''; return; }
    canvas.style.cursor = editing && cps.includes(i) ? 'grab' : 'pointer';
    const list = editing ? crossings.get(i) ?? [] : passes(i), bend = `彎曲 ${map!.checkpoints.gateBend[i].toFixed(0)}°`;
    const label = cps.includes(i)
      ? `${cpName(i)}${i === map!.last ? ' · 起終點線' : ''} · 門 ${group(i).first + 1}–${i + 1} · ${group(i).count} 道併成一組 · ${bend}`
      : `${i === map!.last ? '起終點線 · ' : ''}門 ${i + 1} · ${bend}`;
    const action = editing ? (cps.includes(i) ? '點：刪除這個檢查點　拖曳：移到別的分段線' : '點：在這道門新增檢查點')
      : list.length ? '點：跳過去並當區段起點　Shift+點：區段終點' : '';
    const pass = (c: { frame: number; lap: number }) => c.lap === 0 ? '起跑 GO · 第 0 格'
      : i === map!.last && !editing ? `第 ${c.lap - 1} 圈結束 ${seconds(c.frame)} s · 第 ${c.frame} 格` : `第 ${c.lap} 圈 ${seconds(c.frame)} s · 第 ${c.frame} 格`;
    tip.textContent = [label, ...(list.length ? list.map(pass) : ['這場沒有通過']), action].filter(Boolean).join('\n');
    tip.style.display = 'block';
    tip.style.left = `${e.clientX - root.getBoundingClientRect().left + 12}px`;
    tip.style.top = `${e.clientY - root.getBoundingClientRect().top + 12}px`;
  });
  canvas.addEventListener('mouseleave', () => { hover = -1; tip.style.display = 'none'; draw(); });
  canvas.addEventListener('contextmenu', e => { if (circling) e.preventDefault(); });
  canvas.addEventListener('click', e => {
    if (circling || suppressClick) return;
    if (editing) { if (hover >= 0) toggle(hover); return; }
    const list = passes(hover);
    if (!list.length) return;
    if (e.shiftKey) { // 終點：起點是剛點的門、目前的區段起點，或起跑
      const a = pickA >= 0 ? pickA : state.segment?.a ?? -1;
      const nth = pickA >= 0 ? pickNth : state.segment ? segNth : 0;
      const s = resolve(a, nth, hover);
      if (s) select(s); else setMessage(`${cpName(a)} 之後沒有通過 ${cpName(hover)}`);
      return;
    }
    // 跳到游標之後的下一次通過；已經是最後一次就回到第一次
    const next = list.find(c => c.frame > state.cursor) ?? list[0];
    state.segment = null; pickA = hover; pickNth = list.indexOf(next);
    jump(next.frame);
    draw();
  });
  let pickNth = 0;
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !active) return;
    if (circling) { setCircling(false); e.stopImmediatePropagation(); }
    else if (editing) { setEditing(false); e.stopImmediatePropagation(); }
    else if (state.segment || pickA >= 0) { select(null); e.stopImmediatePropagation(); }
  });

  const edited = () => !sameGates(cps, auto);
  /** 換一組檢查點：區段若用到已經不是檢查點的門就取消，存進 localStorage（和自動的一樣就刪掉紀錄）。 */
  function setCheckpoints(gates: number[], save: boolean): void {
    cps = state.checkpoints = gates;
    if (save) saveCheckpoints(state.info!.track, edited() ? gates : null);
    const s = state.segment;
    if (s && (!clickable(s.b) || (s.a >= 0 && !clickable(s.a)))) state.segment = null;
    if (pickA >= 0 && !clickable(pickA)) pickA = -1;
    emit('map');
    draw();
  }
  function toggle(gate: number): void {
    if (cps.includes(gate) && cps.length < 2) { setMessage('至少要留一個檢查點'); return; }
    setCheckpoints(toggleGate(cps, gate, map!.sections.length), true);
  }
  /** 圈選路段開或關：關掉時沒套用的草稿丟掉，圖上回到這條分支現在圈好的；和編輯檢查點不同時開。 */
  function setCircling(on_: boolean): void {
    if (on_ === circling) return;
    if (on_) setEditing(false);
    circling = on_; circ = null;
    circleBtn.classList.toggle('active', circling);
    if (!circling) stretchBar.discard();
    hover = -1; tip.style.display = 'none'; canvas.style.cursor = circling ? 'crosshair' : '';
    resize(); // 圈選時下面要留位置給控制列
  }
  function setEditing(on_: boolean): void {
    if (on_ === editing) return;
    if (on_) setCircling(false);
    editing = on_; cpDrag = null;
    editBtn.classList.toggle('active', editing);
    if (editing) { detailBefore = detail.checked; detail.checked = true; } else detail.checked = detailBefore; // 編輯時一定看得到全部的門
    detail.disabled = editing;
    hover = -1; tip.style.display = 'none'; canvas.style.cursor = '';
    draw();
  }

  // 檢查腳本用（tools/tas-stretches-check.mjs）：世界座標在視窗裡的位置、這場的撞牆標記
  const client = (x: number, z: number): [number, number] => { const [a, b] = px(x, z), r = canvas.getBoundingClientRect(); return [r.left + a / view.dpr, r.top + b / view.dpr]; };
  (window as unknown as { __tasMap: unknown }).__tasMap = {
    client,
    hits: (): Hit[] => hits,
    sectionAt: (cx: number, cy: number): number => sectionAt(...local({ clientX: cx, clientY: cy }), 60 * view.dpr),
    /** 路段 section 被點得到的那些點（視窗座標）：檢查要把滑鼠放在這些點上。 */
    pointsOf: (section: number): Array<[number, number]> => trackPts.filter(p => p.sec === section).map(p => client(p.x, p.z)),
  };

  function resize(): void { if (!map || !active) return; fit(); drawBase(); draw(); }
  new ResizeObserver(resize).observe(root);
  on('cursor', draw);
  on('tel', () => {
    computeCrossings();
    hits = wallHits(state.tel);
    const s = state.segment;
    if (s) state.segment = resolve(s.a, s.a < 0 ? 0 : segNth, s.b); // 按鍵改了：同一對門、同一次通過重新算格
    draw();
  });

  return {
    setActive(on_: boolean): void {
      if (on_ === active) return;
      active = on_;
      if (active) resize(); else { setCircling(false); hover = -1; tip.style.display = 'none'; }
    },
    async refresh(): Promise<void> {
      map = await api<TrackMap>('/api/map');
      state.routeNext = map.sections.map(s => s.next);
      auto = map.checkpoints.gates;
      state.lapGate = map.last;
      cps = state.checkpoints = loadCheckpoints(state.info!.track, map.sections.length) ?? auto;
      // 每個路段中線上每三點取一點，再加首尾的中點：短路段只有兩個中線點時，唯一取到的點就是它的起點，也是前一段的終點，
      // 兩段的距離一樣，永遠是前一段贏，這段就點不到了（走在縮放的浮點誤差上，有時點得到有時點不到）
      trackPts = map.sections.flatMap((s, sec) => {
        const c = s.center, a = c[0], b = c[c.length - 1];
        return [...c.filter((_, k) => k % 3 === 0), [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as [number, number]].map(([x, z]) => ({ sec, x, z }));
      });
      ways = findWays();
      hits = wallHits(state.tel);
      emit('map');
      computeCrossings();
      resize();
    },
  };
}
