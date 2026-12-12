// Our own checkpoints (issue #4): the game has no smaller checkpoint set than its route section gates (desert_R01 153,
// village_R01 61), so a checkpoint here is one of those gates, chosen from the track geometry alone (not from any run's
// driving): the checkpoint is the exit gate of its section, and the gates since the previous checkpoint form its group.
// Segments of the bruteforce ("每段找最快再拼起來") start and end at checkpoints, so each one is chosen on a straight where
// two segments join well, and they are spread evenly along the lap.
//
// Imports nothing (Node only: the server sends the result in GET /api/map, the browser never recomputes it).
//
//   bend(g)   the route's total turning, in degrees of 3D direction change (summed over the polyline vertices of the
//             route frames), within WINDOW metres of gate g along the course on either side. 0 = dead straight.
//   choice    N checkpoints per lap, MIN_COUNT <= N <= MAX_COUNT. For each N the cyclic assignment of N gates that
//             minimises  BEND_WEIGHT * sum(bend) + SPACING_WEIGHT * sum(((gap - lap/N) / (lap/N))^2)  is found exactly by dynamic
//             programming. The largest N whose gates all have bend <= STRAIGHT_BEND and whose gaps stay within
//             [MIN_GAP, MAX_GAP] x lap/N wins; with none, the N with the smallest worst bend.
// Everything is a pure function of the route frames, so the same track always gives the same checkpoints.

export const WINDOW = 30; // m on either side of the gate
export const MIN_COUNT = 10, MAX_COUNT = 15; // checkpoints per lap
export const STRAIGHT_BEND = 15; // deg within the window that still counts as a straight
export const BEND_WEIGHT = 8; // cost per degree of bend
export const SPACING_WEIGHT = 100; // cost of a gap that is off by 100 % of the ideal gap, squared
export const MIN_GAP = 0.5, MAX_GAP = 1.8; // allowed gap, as a fraction of lap length / N

/** The route as one closed polyline over one lap: vertices with their arc length (xz plane, metres) and each gate's vertex. */
function lapPolyline(sections) {
  const pts = [], gateVertex = [];
  sections.forEach((section, i) => {
    section.frames.forEach((f, k) => { if (!(i > 0 && k === 0)) pts.push(f.position); }); // a section starts where the last one ended
    gateVertex.push(pts.length - 1);
  });
  const arc = [0];
  for (let k = 1; k < pts.length; k++) arc.push(arc[k - 1] + Math.hypot(pts[k].x - pts[k - 1].x, pts[k].z - pts[k - 1].z));
  return { pts, arc, gateVertex, length: arc[arc.length - 1] };
}

/** Direction change (degrees) at vertex k between the chords k-1 -> k and k -> k+1 (cyclic); 0 when a chord has no length. */
function turnAt(pts, k) {
  const n = pts.length - 1; // pts[n] is the start of the next lap = pts[0]: the lap closes with the finish gate
  const a = pts[(k - 1 + n) % n], b = pts[k % n], c = pts[(k + 1) % n];
  const u = [b.x - a.x, b.y - a.y, b.z - a.z], v = [c.x - b.x, c.y - b.y, c.z - b.z];
  const lu = Math.hypot(...u), lv = Math.hypot(...v);
  if (lu < 0.05 || lv < 0.05) return 0;
  const dot = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (lu * lv);
  return Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
}

/** Per gate: its distance along the lap (m, from the start of section 0) and the bend within WINDOW of it. */
export function gateBends(sections, window = WINDOW) {
  const { pts, arc, gateVertex, length } = lapPolyline(sections);
  const n = pts.length - 1, turn = Array.from({ length: n }, (_, k) => turnAt(pts, k));
  const cyclic = d => { d = Math.abs(d) % length; return Math.min(d, length - d); };
  return {
    length,
    gates: sections.map((_, g) => {
      const s = arc[gateVertex[g]];
      let bend = 0;
      for (let k = 0; k < n; k++) if (cyclic(arc[k] - s) <= window) bend += turn[k];
      return { gate: g, arc: s, bend };
    }),
  };
}

/**
 * The cyclic choice of `count` gates among those with bend <= `limit` whose gaps lie within [MIN_GAP, MAX_GAP] x lap/count,
 * minimising  BEND_WEIGHT * sum(bend) + SPACING_WEIGHT * sum(((gap - lap/count) / (lap/count))^2); null when there is none. Exact dynamic
 * programming over every rotation (which eligible gate comes first). With `gateless`, a gap between two adjacent gates (no gate
 * inside it, so no layout can split it) may also be longer than MAX_GAP x lap/count.
 */
function choose(gates, length, count, limit, gateless = false) {
  const ideal = length / count, lo = MIN_GAP * ideal, hi = MAX_GAP * ideal;
  const eligible = gates.filter(g => g.bend <= limit), n = eligible.length;
  const gapCost = d => SPACING_WEIGHT * ((d - ideal) / ideal) ** 2;
  const tooLong = (gap, a, b) => gap > hi && !(gateless && (eligible[a].gate + 1) % gates.length === eligible[b].gate); // a, b: eligible indices, b right after a
  let best = null;
  for (let first = 0; first < n; first++) {
    const dist = eligible.map((g, i) => g.arc - eligible[first].arc + (i < first ? length : 0)); // along the lap from `first` (rotated order)
    const order = eligible.map((_, i) => (first + i) % n);
    const cost = Array.from({ length: count }, () => new Float64Array(n).fill(Infinity)), from = Array.from({ length: count }, () => new Int32Array(n).fill(-1));
    const d = i => dist[order[i]];
    cost[0][0] = BEND_WEIGHT * eligible[first].bend;
    for (let k = 1; k < count; k++) for (let j = k; j < n; j++) {
      for (let i = j - 1; i >= k - 1; i--) {
        const gap = d(j) - d(i);
        if (tooLong(gap, order[i], order[j])) break;
        if (gap < lo || cost[k - 1][i] === Infinity) continue;
        const c = cost[k - 1][i] + BEND_WEIGHT * eligible[order[j]].bend + gapCost(gap);
        if (c < cost[k][j]) { cost[k][j] = c; from[k][j] = i; }
      }
    }
    for (let j = count - 1; j < n; j++) {
      const closing = length - d(j);
      if (cost[count - 1][j] === Infinity || closing < lo || tooLong(closing, order[j], first)) continue;
      const total = cost[count - 1][j] + gapCost(closing);
      if (total < (best?.total ?? Infinity)) {
        const picked = []; let a = j;
        for (let k = count - 1; k >= 0; k--) { picked.push(eligible[order[a]].gate); a = from[k][a]; }
        best = { total, picked: picked.sort((x, y) => x - y) };
      }
    }
  }
  return best?.picked ?? null;
}

/** The smallest bend limit at which `count` checkpoints are possible (binary search over the distinct bends). */
function smallestLimit(gates, length, count, gateless) {
  const limits = [...new Set(gates.map(g => g.bend))].sort((a, b) => a - b);
  if (!choose(gates, length, count, limits.at(-1), gateless)) return null;
  let lo = 0, hi = limits.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (choose(gates, length, count, limits[mid], gateless)) hi = mid; else lo = mid + 1; }
  return limits[lo];
}

/** Describe a set of gates: gaps (m, cyclic) and bends. */
function describe(gates, length, picked) {
  const order = picked.map(g => ({ g, arc: gates[g].arc })).sort((a, b) => a.arc - b.arc);
  const gaps = order.map((c, i) => (order[(i + 1) % order.length].arc - c.arc + length) % length || length);
  return { gates: order.map(c => c.g), bends: order.map(c => gates[c.g].bend), arcs: order.map(c => c.arc), gaps };
}

/**
 * The checkpoints of a track: `{ gates, count, length, bends, gaps, ... }`. `gates` are route section indices (the
 * exit gate of that section, the same index GET /api/map and the bruteforce `{at:'gate'}` use), in route order.
 * `sections` is world.data.sections (only frames[].position is read).
 *
 * For each count N, T(N) is the smallest bend limit at which N evenly spread checkpoints exist. The largest N whose
 * T(N) <= STRAIGHT_BEND wins, and its checkpoints are the best spread among all gates with bend <= STRAIGHT_BEND. On a
 * track too winding for that, the N with the smallest T(N) wins (the larger N on a tie) and the limit is T(N).
 * When no N has a layout because two adjacent gates are more than MAX_GAP x lap/N apart along the route frames (village_R06:
 * section 28's frames run 1.8 km, 29 % of the lap, the game's own section length), the same choice runs again with such a
 * gap allowed (`gateless`); tracks with a layout are never affected.
 */
export function pickCheckpoints(sections) {
  const known = memo.get(sections);
  if (known) return known;
  const { length, gates } = gateBends(sections);
  const layouts = gateless => {
    const limits = [];
    for (let count = MIN_COUNT; count <= MAX_COUNT; count++) limits.push({ count, limit: smallestLimit(gates, length, count, gateless) });
    return { limits, feasible: limits.filter(t => t.limit !== null) };
  };
  let gateless = false, { limits, feasible } = layouts(false);
  if (!feasible.length) ({ limits, feasible } = layouts(gateless = true));
  if (!feasible.length) throw new Error('no checkpoint layout exists for this route');
  const straight = feasible.filter(t => t.limit <= STRAIGHT_BEND);
  const pick = straight.length ? straight.at(-1) : feasible.reduce((a, b) => b.limit <= a.limit ? b : a);
  const limit = Math.max(pick.limit, STRAIGHT_BEND);
  const result = { ...describe(gates, length, choose(gates, length, pick.count, limit, gateless)), count: pick.count, length, limit, window: WINDOW, limits, gateBend: gates.map(g => g.bend) };
  memo.set(sections, result);
  return result;
}
const memo = new WeakMap(); // sections array -> result (the desert search takes ~0.7 s)
