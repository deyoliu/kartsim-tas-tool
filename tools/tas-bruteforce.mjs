// TAS bruteforce (TMInterface's bf): random small edits to the keys inside a frame window, kept when
// the score gets better. The modify range and the score point are separate: the score point may lie
// after the range, and the keys after the range stay as they are and only run to produce the score.
// Runs in a worker_threads worker with its own race, so the API stays free.
//
// params: {
//   from, to        frame window [from, to): only key edges inside it move
//   score           where the cost is measured (lower is better):
//                   { at: 'finish' }                      finish frame, then metres past the line
//                   { at: 'frame', frame }                -(course progress in m) after `frame` frames
//                   { at: 'gate', gate, occurrence? }     the time (in frames, interpolated between the two frames
//                                                          around the crossing) at which the kart crosses the
//                                                          outgoing gate of route section `gate` (the index of GET
//                                                          /api/map sections and state.segment.a/b; a one-gate skip
//                                                          counts as crossing the skipped gate, see tas-gates.mjs).
//                                                          `occurrence` counts crossings of that gate from GO (0-based);
//                                                          default: the first one after `from`
//   conditions      hard exit conditions at a frame / gate score point (ignored for finish):
//                   { keepNitro: true (default), minKmh?: number }. keepNitro: nitro slots, then drift gauge, must
//                   be >= the starting keys' at the same score point (lexicographic)
//   nitroValue      gate score only: seconds one nitro slot is worth (default 0). The cost is the crossing time minus
//                   nitroValue x (slots + gauge) at the crossing, so a line that is slower to the gate but arrives with
//                   more nitro can win (#9: the desert start's left-right swing that fills a slot before the first corner)
//   swing           true: one candidate in SWING_RATE is a swing instead (#9, the owner's desert start): on a stretch of
//                   the window, steer and drift there replaced by d1 frames steering to one side then d2 to the other,
//                   drift and throttle held through both (6..36 frames each); edge moves then polish it
//   corner          true: one candidate in CORNER_RATE (of those that are not a swing) reworks a corner as a block
//                   (#9: the human record carries 40-80 km/h more through corners and drifts less): half of them shift
//                   steer and drift on 8..48 frames 1..12 frames earlier or later (turn in earlier / later), the other
//                   half release drift on 6..40 frames (grip instead of drift)
//   link            true: one candidate in `linkRate` (default LINK_RATE; of those that are not a swing or corner rework) is a
//                   link boost (link噴, 連噴): the drift-exit small boost is fired by re-pressing up (value 2, which clears a running
//                   nitro and starts the 0.5 s boost) inside the exit window (driftLifecycleB50, from the telemetry). Either (LINK_SINGLE)
//                   a re-press at one frame of a window (half of them the window's first frame), or 1..LINK_MAX templates replayed at a drift
//                   exit of the keys (steer and shift copied, mirrored when the drift goes the other way, re-presses moved by -1..1 frame;
//                   throttle must be held there): the templates are the units of the AI-made record (tools/link-templates.json),
//                   so tap lengths, counter-steer rhythm and the re-press delay come from it. Edge moves polish the result.
//   linkRate        share of candidates that are link candidates (default LINK_RATE; 1 = link only)
//   wallFree        [[firstSection, lastSection], ...]: a candidate that touches a wall while the kart is in one of these route sections is rejected
//                   ('wall'); the starting keys (the baseline) are exempt, so a window whose old keys hit still needs a faster candidate that does not
//                   (the desert's corners A and B, 90-100 and 119-126: the policy takes them through the wall; the human record does not)
//   tailVeto        false: no tail veto (the overnight optimizer goes checkpoint by checkpoint; what follows is re-searched)
//   modifyCount     edges moved per candidate (default 2)
//   maxShift        largest shift of one edge in frames (default 6)
//   keys            allowed keys, names of KEY_NAMES (default all)
//   seconds         time budget (default 60)
//   maxEvals        evaluation budget instead of `seconds` (for tests: the same seed then gives the same search
//                   on any machine, and kart-core's Rust bruteforce gives the same one)
//   seed            PRNG seed
// }
// A candidate must stay legal (race-core legality: no teleport, wall crossing or invalid number; route
// progress is the game's own, so a one-gate skip is legal when the race still finishes). Wall collisions are
// not a criterion (the game allows them); their count at the score point is reported.
// The whole race must survive an edit: when the starting keys finish legally, a frame or gate candidate that
// beats the best at its score point is raced on to the finish and rejected as 'tail' unless it finishes,
// legally, no later than the starting keys (falling LAG frames behind their progress ends that race early).
// So the score point ranks the candidates and the finish only vetoes. Every improvement of a finish score is
// re-raced from GO through env.step (the path demo.py record replays) before it is reported.
//
// openSearchWorker() spawns tools/tas-bruteforce-worker.mjs: one persistent session that runs any number
// of searches, analyses and verifications. startBruteforce() is the one-search form; its onMessage gets
//   { type: 'ready', baseline } / { type: 'improvement', ... } / { type: 'progress', ... } / { type: 'done', reason, ... }
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { toTracks, toSeq, KEYS } from './race-core.mjs';
import { TasSession } from './tas-session.mjs';
import { gateCrossings, gatesCrossed, routeNext } from './tas-gates.mjs';

export const DEFAULTS = { modifyCount: 2, maxShift: 6, seconds: 60, score: { at: 'finish' }, keys: KEYS.filter(k => k !== 'down') }; // down only when asked
const SNAP = 16, LAG = 30, EPS = 1e-6, FRAME_S = 0.016, MAX_SLOTS = 3; // more nitro slots than any kart has
const SWING_RATE = 0.1, SWING_MIN = 6, SWING_MAX = 36;
const CORNER_RATE = 0.2, SHIFT_SPAN = [8, 48], SHIFT_MAX = 12, GRIP_SPAN = [6, 40];
// link: the templates (training/tools/link-templates-build.mjs, from the AI-made village record) and the shape of a link candidate
const LINK_RATE = 0.2, LINK_SINGLE = 0.3, LINK_MORE = 0.3, LINK_MAX = 4;
const LINKS = JSON.parse(fs.readFileSync(new URL('./link-templates.json', import.meta.url), 'utf8'));
const LINK_TAIL = 2; // frames after the anchor that may tell the drift side (the builder's TAIL)
/** The side a drift goes: nearest single-key steer value (1 left, 2 right) looking back from the anchor, else forward; 0 if none. */
const driftSide = (steerAt, anchor) => {
  for (let k = anchor - 1; k >= 0; k--) if (steerAt(k) === 1 || steerAt(k) === 2) return steerAt(k);
  for (let k = anchor; k < anchor + LINK_TAIL; k++) if (steerAt(k) === 1 || steerAt(k) === 2) return steerAt(k);
  return 0;
};

/** Lexicographic comparison of costs (lower is better); differences below EPS are ties. */
const better = (a, b) => { for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > EPS) return a[i] < b[i]; return false; };

/** Validate a score point (the parameter `score`). */
export function normalizeScore(score = { at: 'finish' }) {
  const int = (v, name, min) => { if (!Number.isInteger(v) || v < min) throw new Error(`score.${name} must be an integer >= ${min}`); return v; };
  if (score.at === 'finish') return { at: 'finish' };
  if (score.at === 'frame') return { at: 'frame', frame: int(score.frame, 'frame', 1) };
  if (score.at === 'gate') return { at: 'gate', gate: int(score.gate, 'gate', 0), occurrence: score.occurrence === undefined ? undefined : int(score.occurrence, 'occurrence', 0) };
  throw new Error(`不認識的評分點 ${JSON.stringify(score.at)}（finish、frame 或 gate）`);
}

export class Bruteforce {
  static async create(job) {
    const session = await TasSession.create({ track: job.track, vehicle: job.vehicle, laps: job.laps, inputs: job.inputs, snapEvery: SNAP });
    return new Bruteforce(session, job);
  }

  /** `session` holds the inputs to improve (and keeps following the best). `job.params`: see the top of this file. */
  constructor(session, job) {
    this.session = session;
    this.params = { ...DEFAULTS, ...Object.fromEntries(Object.entries(job.params ?? {}).filter(([, v]) => v !== undefined)) }; // an undefined value keeps the default
    const p = this.params, len = session.inputs.length;
    this.score = normalizeScore(p.score);
    this.conditions = { keepNitro: p.conditions?.keepNitro !== false, minKmh: p.conditions?.minKmh };
    if (this.conditions.minKmh !== undefined && !Number.isFinite(this.conditions.minKmh)) throw new Error('conditions.minKmh must be a number');
    p.from = Math.max(0, Math.min(len - 1, p.from ?? 0));
    p.to = Math.max(p.from + 1, Math.min(len, p.to ?? len));
    this.wallFree = (p.wallFree ?? []).map(([a, b]) => [a, b]); // route sections where a candidate may not touch a wall
    this.allowed = new Set(p.keys.map(k => KEYS.indexOf(k)).filter(k => k >= 0));
    if (!this.allowed.size) throw new Error('沒有可以改的鍵');
    let s = (p.seed ?? 1) >>> 0 || 1;
    this.rand = () => ((s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 >>> 0) / 2 ** 32);
    this.next = routeNext(session.race.world);
    this.scoreFrame = this.locate();
    // The starting keys must be legal up to the score point; when they finish legally, candidates must too (the tail veto).
    if (session.firstIllegal && session.firstIllegal.frame <= this.scoreFrame) throw new Error(`目前的按鍵在第 ${session.firstIllegal.frame} 格不合法（${session.firstIllegal.reason}）`);
    p.to = Math.max(p.from + 1, Math.min(p.to, this.scoreFrame)); // keys after the score point cannot change the score
    // The tail veto: what a frame / gate candidate's race must still do after its score point.
    this.nitroFrames = this.score.at === 'gate' ? (p.nitroValue ?? 0) / FRAME_S : 0; // cost frames per nitro slot
    if (!(this.nitroFrames >= 0)) throw new Error('nitroValue must be >= 0');
    this.tail = p.tailVeto !== false && this.score.at !== 'finish' && session.finishFrame !== null && !session.firstIllegal
      ? { finish: session.finishFrame, progress: session.cols.progress.slice(0, session.finishFrame + 1) } : null;
    const { check, ...start } = this.evaluate(session.inputs, 0, null);
    if (start.reject) throw new Error('目前的按鍵算不出評分點');
    this.best = this.start = start; // the start: what the exit conditions compare with
  }

  /** The frame at which the current inputs reach the score point (from the session's telemetry); fixes a default gate occurrence. */
  locate() {
    const { session, params: p, score } = this, c = session.cols;
    if (score.at === 'finish') {
      if (session.finishFrame === null) throw new Error('目前的按鍵沒有跑完全程，無法用完賽時間當評分點');
      return session.finishFrame;
    }
    if (score.at === 'frame') {
      if (score.frame <= p.from || score.frame > session.simulated) throw new Error(`評分點的格要在 ${p.from + 1}..${session.simulated}`);
      return score.frame;
    }
    const crossings = gateCrossings(c.section, score.gate, this.next, session.simulated);
    score.occurrence ??= crossings.findIndex(f => f > p.from);
    const f = crossings[score.occurrence];
    if (f === undefined || score.occurrence < 0) throw new Error(`目前的按鍵在第 ${p.from} 格之後沒有通過門 ${score.gate}`);
    if (f <= p.from) throw new Error(`評分點（門 ${score.gate} 第 ${score.occurrence + 1} 次，第 ${f} 格）要在修改範圍的起點之後`);
    return f;
  }

  /** The score plane of a gate score: crossing fraction between two positions. */
  gatePlane() {
    if (this.plane) return this.plane;
    const gate = this.session.race.world.data.sections[this.score.gate]?.outgoing[0]?.gate;
    if (!gate) throw new Error(`沒有門 ${this.score.gate}`);
    const o = gate.triangles[0][0], n = gate.normal;
    return this.plane = (a, b) => {
      const d0 = (a[0] - o.x) * n.x + (a[1] - o.y) * n.y + (a[2] - o.z) * n.z, d1 = (b[0] - o.x) * n.x + (b[1] - o.y) * n.y + (b[2] - o.z) * n.z;
      return d0 === d1 ? 1 : Math.max(0, Math.min(1, d0 / (d0 - d1)));
    };
  }

  describe(best = this.best) {
    const { score } = this;
    return score.at === 'finish' ? `${(best.frames * FRAME_S).toFixed(3)} s`
      : score.at === 'frame' ? `${(-best.cost[0]).toFixed(2)} m @ ${score.frame} 格`
        : `${(best.cost[0] * FRAME_S).toFixed(3)} s 過門 ${score.gate}`;
  }

  /** Improvement in the unit of the score: seconds (finish, gate) or metres (frame). */
  gain(previous, now) { return this.score.at === 'frame' ? previous.cost[0] - now.cost[0] : (previous.cost[0] - now.cost[0]) * FRAME_S; }

  /** Why a candidate with a better cost still fails the hard exit conditions, or null. */
  conditionReject(state, ref) {
    if (this.score.at === 'finish') return null;
    if (this.conditions.keepNitro && (state.slots < ref.slots || (state.slots === ref.slots && state.gauge < ref.gauge - 1e-9))) return 'nitro';
    if (this.conditions.minKmh !== undefined && state.kmh < this.conditions.minKmh) return 'speed';
    return null;
  }

  // ------------------------------------------------------------ candidates
  /** `modifyCount` edits inside the window: move an edge, or (rarely) add or remove a short tap. */
  candidate() {
    const { rand } = this, p = this.params, len = this.session.inputs.length;
    const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
    const keys = [...this.allowed];
    const shift = () => { // P(d) ~ 1/d
      let total = 0; for (let d = 1; d <= p.maxShift; d++) total += 1 / d;
      let r = rand() * total, d = 1; while ((r -= 1 / d) > 0 && d < p.maxShift) d++;
      return (rand() < 0.5 ? -1 : 1) * d;
    };
    let tracks = toTracks(this.session.inputs).map(l => l.map(iv => iv.slice()));
    const notes = [];
    if (p.swing && rand() < SWING_RATE) {
      const d1 = int(SWING_MIN, SWING_MAX), d2 = int(SWING_MIN, SWING_MAX), side = rand() < 0.5 ? 0 : 1;
      if (p.to - p.from > d1 + d2) {
        const s = int(p.from, p.to - d1 - d2 - 1), e = s + d1 + d2;
        const clip = list => list.flatMap(([a, b]) => b <= s || a >= e ? [[a, b]] : [...(a < s ? [[a, s]] : []), ...(b > e ? [[e, b]] : [])]);
        for (const k of [0, 1, 3]) tracks[k] = clip(tracks[k]);
        tracks[side].push([s, s + d1]); tracks[1 - side].push([s + d1, e]); tracks[3].push([s, e]);
        const up = tracks[2], touching = up.filter(([a, b]) => a <= e && b >= s); // throttle: one hold over [s, e)
        tracks[2] = [...up.filter(iv => !touching.includes(iv)), [Math.min(s, ...touching.map(iv => iv[0])), Math.max(e, ...touching.map(iv => iv[1]))]];
        for (const k of [0, 1, 2, 3]) tracks[k].sort((a, b) => a[0] - b[0]);
        notes.push(`甩 ${side ? '右' : '左'}${d1}+${d2} @${s}`);
      }
    }
    if (p.corner && !notes.length && rand() < CORNER_RATE) {
      const frames = this.session.inputs.map(a => a.slice());
      if (rand() < 0.5) { // turn in earlier / later: steer and drift on [s, e) move by d
        const span = int(...SHIFT_SPAN), d = (rand() < 0.5 ? -1 : 1) * int(1, SHIFT_MAX);
        const lo = p.from + Math.max(0, -d), hi = p.to - span - Math.max(0, d) - 1;
        if (hi >= lo) {
          const s = int(lo, hi), e = s + span, src = this.session.inputs;
          for (let f = Math.min(s, s + d); f < Math.max(e, e + d); f++) {
            const from = src[Math.min(e - 1, Math.max(s, f - d))];
            frames[f][0] = from[0]; frames[f][2] = from[2];
          }
          notes.push(`彎 ${d > 0 ? '延後' : '提早'}${Math.abs(d)} @${s}+${span}`);
        }
      } else { // grip instead of drift on [s, e)
        const span = int(...GRIP_SPAN);
        if (p.to - p.from > span) {
          const s = int(p.from, p.to - span - 1);
          for (let f = s; f < s + span; f++) frames[f][2] = 0;
          notes.push(`不漂 @${s}+${span}`);
        }
      }
      if (notes.length) tracks = toTracks(frames);
    }
    if (p.link && !notes.length && rand() < (p.linkRate ?? LINK_RATE)) {
      const frames = this.session.inputs.map(a => a.slice()), note = this.linkEdit(frames, int);
      if (note) { notes.push(note); tracks = toTracks(frames); }
    }
    for (let n = notes.length ? p.modifyCount : 0; n < p.modifyCount; n++) {
      for (let tries = 0; tries < 30; tries++) {
        const k = keys[Math.floor(rand() * keys.length)], list = tracks[k];
        const roll = rand();
        if (roll < 0.12) { // add a short tap
          const s = int(p.from, p.to - 2), e = Math.min(len, s + int(1, 4));
          if (list.some(([a, b]) => a < e + 1 && b > s - 1)) continue;
          list.push([s, e]); list.sort((a, b) => a[0] - b[0]);
          notes.push(`${KEYS[k]} +tap ${s}`); break;
        }
        if (roll < 0.2) { // remove a short tap
          const taps = list.map((iv, i) => i).filter(i => list[i][1] - list[i][0] <= 6 && list[i][0] >= p.from && list[i][0] < p.to);
          if (!taps.length) continue;
          const i = taps[Math.floor(rand() * taps.length)];
          notes.push(`${KEYS[k]} -tap ${list[i][0]}`); list.splice(i, 1); break;
        }
        const edges = []; // every press / release edge inside the window
        list.forEach((iv, i) => { for (const end of [0, 1]) if (iv[end] >= p.from && iv[end] < p.to) edges.push([i, end]); });
        if (!edges.length) continue;
        const [i, end] = edges[Math.floor(rand() * edges.length)], d = shift(), at = list[i][end], to = at + d;
        const iv = list[i], prev = list[i - 1], next = list[i + 1];
        const lo = end === 0 ? (prev ? prev[1] : 0) : iv[0] + 1, hi = end === 0 ? iv[1] - 1 : (next ? next[0] : len);
        if (to < lo || to > hi || to < 0 || to > len) continue;
        iv[end] = to; notes.push(`${KEYS[k]} ${end ? '放開' : '按下'} ${d > 0 ? '+' : ''}${d} @${at}`); break;
      }
    }
    for (const k of [0, 1]) { // steer: touching intervals are one hold
      const list = tracks[k];
      for (let i = list.length - 1; i > 0; i--) if (list[i - 1][1] === list[i][0]) { list[i - 1][1] = list[i][1]; list.splice(i, 1); }
    }
    return { seq: toSeq(tracks, len), notes };
  }

  /**
   * A link candidate written into `frames` (a copy of the inputs): a re-press of up in an exit window, or templates replayed
   * at a drift exit. Returns the note, or null when nothing fits (no window / drift exit in the range, throttle released there).
   */
  linkEdit(frames, int) {
    const { rand } = this, p = this.params, src = this.session.inputs, window = this.session.cols.exitWin, A = LINKS.anchor;
    const upHeld = f => f >= 1 && src[f - 1][1] >= 1 && src[f][1] >= 1; // a re-press keeps the throttle: held before and at f
    const wins = [], ends = [];
    for (let f = p.from; f < Math.min(p.to, this.session.simulated); f++) if (window[f] === 1 && upHeld(f)) wins.push(f);
    for (let f = Math.max(p.from + A, 1); f < p.to - LINK_TAIL; f++) if (src[f - 1][2] >= 1 && !(src[f][2] >= 1)) ends.push(f);
    if (rand() < LINK_SINGLE && wins.length) { // one re-press inside a window; half of them at its first frame
      let f = wins[int(0, wins.length - 1)];
      if (rand() < 0.5) { let g = f; while (g > p.from && window[g - 1] === 1) g--; if (upHeld(g)) f = g; }
      frames[f][1] = 2;
      return `link 重按 @${f}`;
    }
    if (!ends.length) return null;
    const e = ends[int(0, ends.length - 1)], side = driftSide(k => src[e - A + k][0] & 3, A);
    let base = e - A, count = 0, presses = 0;
    const log = [];
    do {
      const t = LINKS.templates[int(0, LINKS.templates.length - 1)], jitter = int(-1, 1), len = t.steer.length;
      if (base + len > p.to) break;
      const mirror = t.dir !== 0 && side !== 0 && t.dir !== side;
      for (let i = 0; i < len; i++) {
        const s = +t.steer[i];
        frames[base + i][0] = mirror && s !== 3 && s !== 0 ? 3 - s : s;
        frames[base + i][2] = +t.shift[i];
      }
      let n = 0;
      for (const r of t.rep) { const f = base + r + jitter; if (f >= p.from && f < p.to && upHeld(f)) { frames[f][1] = 2; n++; } }
      presses += n; log.push(`${len}f/${t.rep.length}↑${jitter ? (jitter > 0 ? '+' : '') + jitter : ''}`);
      base += len;
    } while (++count < LINK_MAX && rand() < LINK_MORE);
    return presses ? `link ${log.join(' ')}${side === 1 ? ' 左' : side === 2 ? ' 右' : ''} @${e}` : null;
  }

  /** The score point's state: what the exit conditions compare. */
  stateNow() {
    const v = this.session.race.base.vehicle, rt = v.runtime;
    return { slots: v.timeAttackSpeedSlots().filter(s => s >= 0).length, gauge: rt.committedGauge / v.tuning.driftMaxGauge, kmh: v.displaySpeedKmh() };
  }

  /**
   * Race `cand` from the newest snapshot at or before `t0` to the score point. Returns
   * { cost, frames, collisions, state, check } or { reject }; the race stays at the score point, and `check` is its
   * legality check, for raceTail(). `bound` is the cost to beat (null: no bound, the baseline).
   */
  evaluate(cand, t0, bound = this.best) {
    const { session, params: p, score } = this, { base, world, restore, step, legality, pastLine } = session.race;
    let snapFrame = 0;
    for (const f of session.snaps.keys()) if (f <= t0 && f > snapFrame) snapFrame = f;
    restore(session.snaps.get(snapFrame));
    const check = legality(), v = base.vehicle, ref = session.cols.progress, pos = v.body.position;
    const gate = score.at === 'gate';
    const end = !bound ? cand.length : score.at === 'finish' ? Math.min(cand.length, bound.frames) : score.at === 'frame' ? score.frame
      : Math.min(cand.length, Math.ceil(bound.cost[0] + this.nitroFrames * MAX_SLOTS) + 2); // a crossing later than this cannot beat the bound
    const lag = Math.ceil(this.nitroFrames * MAX_SLOTS); // a line that trades time for nitro may fall this much further behind
    let crossed = gate ? gateCrossings(session.cols.section, score.gate, this.next, snapFrame).length : 0, section = world.getRouteState(v).section, crashes = v.runtime.resultCrashCount;
    for (let f = snapFrame; f < end; f++) {
      const before = gate ? [pos.x, pos.y, pos.z] : null;
      step(cand[f]);
      const frame = f + 1, progress = base.courseProgress(), collisions = v.runtime.resultCrashCount;
      if (check()) return { reject: 'illegal' };
      if (bound && collisions > crashes) { // a wall contact: forbidden inside the wallFree sections (the kart's section is the one it is in now)
        crashes = collisions;
        const at = world.getRouteState(v).section;
        if (this.wallFree.some(([a, b]) => at >= a && at <= b)) return { reject: 'wall' };
      }
      if (score.at === 'frame') { if (frame === score.frame) return { cost: [-progress], frames: frame, collisions, state: this.stateNow(), check }; continue; }
      if (bound && frame > LAG + lag && progress < ref[frame - LAG - lag]) return { reject: 'behind' };
      if (gate) {
        const now = world.getRouteState(v).section;
        if (now !== section) {
          if (gatesCrossed(this.next, section, now).includes(score.gate) && crossed++ === score.occurrence) {
            const t = f + this.gatePlane()(before, [pos.x, pos.y, pos.z]), state = this.stateNow();
            return { cost: [t - this.nitroFrames * (state.slots + state.gauge)], crossing: t, frames: frame, collisions, state, check };
          }
          section = now;
        }
      } else if (base.done) return { cost: [frame, -pastLine(pos)], frames: frame, collisions };
    }
    return { reject: 'slower' };
  }

  /**
   * Race on from evaluate()'s score point to the finish: the frame it finishes at, or null when it does not
   * finish legally by the starting keys' finish frame (or falls LAG frames behind their progress first).
   */
  raceTail(cand, r) {
    const { base, step } = this.session.race, { finish, progress: ref } = this.tail;
    for (let f = r.frames; f < Math.min(cand.length, finish); f++) {
      step(cand[f]);
      const frame = f + 1;
      if (r.check()) return null;
      if (base.done) return frame;
      if (frame > LAG && base.courseProgress() < ref[frame - LAG]) return null;
    }
    return null;
  }

  /**
   * The verdict on a candidate: { reject: 'illegal' | 'behind' | 'wall' | 'slower' | 'nitro' | 'speed' | 'tail' } or the
   * evaluation ({ cost, frames, collisions, state, finishFrame? }) of one that beats the current best, passes the
   * exit conditions and (with a tail veto) still finishes. `t0` is its first frame that differs from the current inputs.
   */
  judge(cand, t0) {
    const { check, ...r } = this.evaluate(cand, t0);
    if (r.reject) return r;
    if (!better(r.cost, this.best.cost)) return { reject: 'slower' };
    const why = this.conditionReject(r.state, this.start.state);
    if (why) return { reject: why };
    if (!this.tail) return r;
    const finishFrame = this.raceTail(cand, { ...r, check });
    return finishFrame === null ? { reject: 'tail' } : { ...r, finishFrame };
  }

  /**
   * Search until the budget ends or stop() is true. emit gets 'improvement' (with the full inputs),
   * 'progress' (every ~2 s) and finally 'done' (with the best inputs and the search's totals).
   */
  async run(emit, stop = () => false) {
    const { session, params: p, score } = this, started = Date.now(), baseline = this.best;
    emit({ type: 'ready', baseline: { text: this.describe(), cost: baseline.cost, frames: baseline.frames, state: baseline.state, collisions: baseline.collisions }, scoreFrame: this.scoreFrame, params: p, score });
    const rejects = {}; let evals = 0, accepted = 0, lastProgress = started, lastYield = started, id = 0;
    const reject = why => { rejects[why] = (rejects[why] ?? 0) + 1; };
    while ((p.maxEvals ? evals < p.maxEvals : Date.now() - started < p.seconds * 1000) && !stop()) {
      if (Date.now() - lastYield > 100) { await new Promise(r => setImmediate(r)); lastYield = Date.now(); } // lets 'stop' arrive
      const { seq, notes } = this.candidate();
      const old = session.inputs;
      let t0 = 0; while (t0 < old.length && same(old[t0], seq[t0])) t0++;
      if (t0 >= old.length) continue;
      evals++;
      const r = this.judge(seq, t0);
      if (r.reject) reject(r.reject);
      else {
        const previous = this.best, from = session.setInputs(seq); // new best: telemetry and snapshots follow it
        const gained = score.at !== 'finish' || r.cost[0] !== previous.cost[0]; // a finish tie-break keeps the best moving but is not reported
        if (score.at === 'finish' && gained) { // the env.step path from GO must agree
          const check = session.raceFromGo();
          if (!check.finished || check.frames !== r.frames || check.collisions !== r.collisions) {
            session.setInputs(old); reject('unverified'); continue;
          }
        }
        this.best = { ...r };
        if (score.at !== 'finish') this.scoreFrame = r.frames;
        if (!gained) continue;
        accepted++;
        emit({ type: 'improvement', id: ++id, text: this.describe(), previous: this.describe(previous), cost: r.cost, gain: this.gain(previous, r),
          frames: r.frames, collisions: r.collisions, finishFrame: session.finishFrame, changedFrom: from, notes, inputs: session.inputs, evals,
          elapsed: (Date.now() - started) / 1000 });
      }
      if (Date.now() - lastProgress > 2000) {
        lastProgress = Date.now();
        emit({ type: 'progress', evals, accepted, rejects, elapsed: (Date.now() - started) / 1000, best: this.describe() });
      }
    }
    const summary = { evals, accepted, rejects, elapsed: (Date.now() - started) / 1000, best: this.describe() };
    emit({ type: 'progress', ...summary });
    emit({ type: 'done', reason: stop() ? 'stopped' : 'budget', ...summary, baselineCost: baseline.cost, cost: this.best.cost, gain: this.gain(baseline, this.best),
      crossingBefore: baseline.crossing ?? null, crossing: this.best.crossing ?? null, // gate score: crossing frame (fractional)
      collisionsBefore: baseline.collisions, collisions: this.best.collisions, finishBefore: this.tail?.finish ?? null, finishFrame: session.finishFrame, inputs: session.inputs });
  }
}

const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && (a[5] ?? 0) === (b[5] ?? 0);

/**
 * One worker thread with its own race, kept alive for any number of requests. Each request gets its
 * own handler: search(inputs, params, onMessage) resolves with the search's 'done' (or 'error') message,
 * analyze(inputs) with the telemetry columns a planner needs, verify(inputs) with the env.step race from GO.
 * `job`: { track, vehicle, laps, inputs }; the inputs are the race the session discovers its mutable state from, so pass the race you will search.
 */
export function openSearchWorker(job) {
  const worker = new Worker(fileURLToPath(new URL('./tas-bruteforce-worker.mjs', import.meta.url)), { workerData: job });
  const handlers = new Map();
  let nextId = 0, dead = null;
  const fail = message => { dead ??= message; for (const [id, h] of handlers) { handlers.delete(id); h({ type: 'error', message: dead }); } };
  const opened = new Promise((resolve, reject) => handlers.set(0, m => (m.type === 'error' ? reject(new Error(m.message)) : resolve())));
  opened.catch(() => {});
  worker.on('message', m => {
    const h = handlers.get(m.id ?? 0);
    if (!h) return;
    if (m.type !== 'ready' && m.type !== 'improvement' && m.type !== 'progress') handlers.delete(m.id ?? 0);
    h(m);
  });
  worker.on('error', e => fail(String(e?.message ?? e)));
  worker.on('exit', () => fail('worker exited'));
  const request = (message, onMessage) => new Promise(resolve => {
    if (dead) return resolve({ type: 'error', message: dead });
    const id = ++nextId;
    handlers.set(id, m => { onMessage?.(m); if (m.type === 'error' || m.type === message.type + '-done') resolve(m); });
    worker.postMessage({ ...message, id });
  });
  return {
    opened,
    search: (inputs, params, onMessage) => request({ type: 'search', inputs, params }, onMessage),
    analyze: inputs => request({ type: 'analyze', inputs }),
    verify: inputs => request({ type: 'verify', inputs }),
    drive: (inputs, from, policy, sample = null) => request({ type: 'drive', inputs, from, policy, sample }), // tas-ai-driver.mjs from frame `from` (sample: a seed)
    stop: () => worker.postMessage({ type: 'stop' }),
    close: () => worker.terminate(),
  };
}

/** Start one search in its own worker. Returns { stop(), done: Promise }. `job`: { track, vehicle, laps, inputs, params }. */
export function startBruteforce({ params, ...race }, onMessage) {
  const worker = openSearchWorker(race), inputs = race.inputs;
  const done = worker.opened.then(
    () => worker.search(inputs, params, m => onMessage(m.type === 'search-done' ? { ...m, type: 'done' } : m)),
    e => { const m = { type: 'error', message: e.message }; onMessage(m); return m; }).then(m => { worker.close(); return m; });
  return { stop: () => worker.stop(), done };
}
