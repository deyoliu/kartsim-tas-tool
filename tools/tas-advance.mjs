// TAS auto-advance: walk the race corner by corner and bruteforce each one, fixing the best result
// before moving on (TMInterface practice: windows overlap, the score point lies after the corner).
//
// planWindow() reads telemetry (column `slide` > 0 is a drift) and returns the next window after a cursor:
//   corners   drift runs of at least `minDrift` frames (flicker of up to `flicker` frames inside a run is
//             bridged); corners less than `mergeGap` frames apart (S-bends) are one window
//   from      `lead` frames before the entry (the straight before it), and at least `overlap` frames before the
//             previous window's exit: windows overlap
//   score     scoring 'exit': { at: 'frame' } on the first stable frame after the exit: slide 0, no drift-exit
//             small-boost window (column exitWin), a nitro running (state 3/4/10) with more than `linkMs` left
//             (so not in the nitro link window), for `stableFrames` frames in a row. Without one before the
//             next corner the next corner joins the window (up to twice maxSpan, then any calm frame: slide 0, no
//             exit window, flagged `relaxed`); after the last corner, or when the score frame is less than `finishNear` frames before the finish, the score is the finish.
//             scoring 'gate' (for comparisons): the first route gate crossed after `to`.
//   to        end of the modify range: 10 frames after the nitro starts again (at most the score point), so the
//             score point usually lies after the range
// plan 'checkpoints' (#9, the owner's TrackMania way, 2026-12-06): one window per checkpoint segment, from GO on. A window
//   modifies the keys from `overlap` frames before the segment's start to its end gate, and is scored on the time it
//   crosses that gate (`lookahead` = n: the gate n segments later; the last segment: the finish), minus `nitroValue`
//   seconds per nitro slot held there (gauge counts as a part slot), with keepNitro. There is no tail veto: the next
//   window starts from the new state. The old keys after the gate are moved as many frames earlier as the gate was
//   crossed earlier (or, with `policy`, an AI drives on from the segment's end: old desert keys go off the road within
//   seconds after any edit, tools/tas-ai-driver.mjs); when the next window's starting keys cannot reach its own
//   score point, the last kept result is undone and that window is searched on the keys before it. After each window
//   the race is compared with the starting race at the segment's end gate: behind there, the pass goes back to the
//   starting keys (the AI driving on loses seconds now and then; v10c averages ~123 s from nearby states, its keys here
//   are its 120.2 s race), so a pass never ends slower than its input. Each step is a whole race, so the pass ends on the
//   fastest legal finish it has seen (an AI tail that happened to be faster counts too).
// startAdvance() needs keys that finish legally. It runs one bruteforce per window on `workers` search workers
// (same inputs, different seeds, per-window budget `seconds`), keeps the best result and re-plans from the new
// telemetry. Every result a window keeps still finishes legally, no later than the window's starting keys (the
// bruteforce's tail veto), so the stitched race finishes and is never slower than the input. At the end it
// re-races the stitched inputs from GO through env.step; `verify.match` is true only when that race finishes
// at the reported frame with the reported collisions.
import { openSearchWorker } from './tas-bruteforce.mjs';
import { gateCrossings, gatesCrossed } from './tas-gates.mjs';
import { validateInputs } from './tas-session.mjs';

export const ADVANCE_DEFAULTS = {
  seconds: 60, workers: 2, scoring: 'exit',
  lead: 75, overlap: 45, mergeGap: 90, finishNear: 240, maxSpan: 360, minDrift: 25, flicker: 3, linkMs: 1500, stableFrames: 3,
  modifyCount: 2, maxShift: 6, seed: 1, maxWindows: Infinity,
  plan: 'corners', nitroValue: 0, lookahead: 0, swing: true, corner: true, link: true, wallFree: [], aiSamples: 6, // swing, corner, link: plan 'checkpoints' searches add swings and corner reworks (tas-bruteforce.mjs) // plan 'checkpoints' also needs checkpoints: the checkpoint gates (GET /api/map)
  // policy: an exported AI (tas-ai-driver.mjs) that drives on after each kept segment; without one the old keys are moved in time.
  // aiSamples: with a policy, that many more drives draw the AI's actions (tas-handoff-probe.mjs: the fastest of the argmax and 6
  // draws reaches the next checkpoint 1-5 s sooner, summed over the desert's checkpoints, than the argmax alone)
};

/** ADVANCE_DEFAULTS overlaid with `params` (undefined / null keep the default), checked: throws on a bad value. */
export function advanceOptions(params = {}) {
  const o = { ...ADVANCE_DEFAULTS };
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null) o[k] = v;
  const check = (k, ok, what) => { if (o[k] !== undefined && !ok(o[k])) throw new Error(`自動推進參數 ${k} 要是${what}：${typeof o[k] === 'number' ? o[k] : JSON.stringify(o[k])}`); };
  const int = min => v => Number.isInteger(v) && v >= min, num = min => v => typeof v === 'number' && Number.isFinite(v) && v >= min;
  for (const k of ['lead', 'overlap', 'mergeGap', 'finishNear', 'maxSpan', 'minDrift', 'flicker', 'linkMs', 'from']) check(k, int(0), '>= 0 的整數');
  for (const k of ['stableFrames', 'modifyCount', 'maxShift']) check(k, int(1), '>= 1 的整數');
  check('workers', v => Number.isInteger(v) && v >= 1 && v <= 16, '1 到 16 的整數');
  check('seed', int(0), '>= 0 的整數');
  check('seconds', v => num(0)(v) && v > 0, '正數');
  check('maxWindows', v => v === Infinity || int(1)(v), '>= 1 的整數');
  check('to', v => v === Infinity || int(1)(v), '>= 1 的整數');
  check('totalSeconds', num(0), '>= 0 的數');
  check('speedTolerance', num(0), '>= 0 的數');
  check('scoring', v => v === 'exit' || v === 'gate', "'exit' 或 'gate'");
  check('keys', v => Array.isArray(v) && v.every(k => typeof k === 'string'), '鍵名的陣列');
  check('plan', v => v === 'corners' || v === 'checkpoints', "'corners' 或 'checkpoints'");
  check('nitroValue', num(0), '>= 0 的數');
  check('lookahead', int(0), '>= 0 的整數');
  check('swing', v => typeof v === 'boolean', 'true 或 false');
  check('corner', v => typeof v === 'boolean', 'true 或 false');
  check('link', v => typeof v === 'boolean', 'true 或 false');
  check('aiSamples', int(0), '>= 0 的整數');
  check('wallFree', v => Array.isArray(v) && v.every(r => Array.isArray(r) && r.length === 2 && int(0)(r[0]) && int(r[0])(r[1])), '[[第一個路段, 最後一個路段], ...]');
  if (o.segmentSeconds !== undefined) check('segmentSeconds', v => Array.isArray(v) && v.every(x => num(0)(x) && x > 0), '正數陣列（每個檢查點段的秒數）');
  check('policy', v => typeof v === 'string', 'AI 策略檔的路徑');
  check('checkpoints', v => Array.isArray(v) && v.length > 0 && v.every(g => Number.isInteger(g) && g >= 0), '路段門編號的陣列');
  if (o.plan === 'checkpoints' && !o.checkpoints) throw new Error('自動推進 plan checkpoints 要給 checkpoints');
  return o;
}
const NITRO = new Set([3, 4, 10]);
const FRAME_S = 0.016;

/** Drift runs [entry, exit] (frames, inclusive) of at least minDrift frames. */
export function driftRuns(cols, last, o = ADVANCE_DEFAULTS) {
  const runs = []; let start = -1, gap = 0;
  for (let f = 0; f <= last + 1; f++) {
    const on = f <= last && cols.slide[f] > 0;
    if (on) { if (start < 0) start = f; gap = 0; continue; }
    if (start < 0) continue;
    if (f <= last && ++gap <= o.flicker) continue;
    const exit = f - gap; // last drifting frame
    if (exit - start + 1 >= o.minDrift) runs.push({ entry: start, exit });
    start = -1; gap = 0;
  }
  return runs;
}

/** Corners: drift runs closer than mergeGap frames are one corner, as long as it spans at most maxSpan frames. */
export function corners(cols, last, o = ADVANCE_DEFAULTS) {
  const out = [];
  for (const run of driftRuns(cols, last, o)) {
    const prev = out.at(-1);
    if (prev && run.entry - prev.exit < o.mergeGap && run.exit - prev.entry < o.maxSpan) { prev.exit = run.exit; prev.runs++; } else out.push({ ...run, runs: 1 });
  }
  return out;
}

const stable = (c, f, o) => c.slide[f] === 0 && c.exitWin[f] === 0 && NITRO.has(c.state[f]) && c.boostMs[f] > o.linkMs;

/** First frame in [from, limit) that is stable for stableFrames frames in a row, or -1. */
function stableFrame(c, from, limit, o) {
  for (let f = from, run = 0; f < limit; f++) {
    run = stable(c, f, o) ? run + 1 : 0;
    if (run >= o.stableFrames) return f - o.stableFrames + 1;
  }
  return -1;
}

/**
 * The next window whose corner enters after `cursor` = { progress, exit } (course progress of the previous
 * window's exit, and its exit frame), or null. `an` is an analysis: { cols, next, simulated, finishFrame }.
 */
export function planWindow(an, o = ADVANCE_DEFAULTS, cursor = { progress: -Infinity, exit: -Infinity }, range = { from: 0, to: Infinity }) {
  const c = an.cols, last = an.simulated, all = corners(c, last, o);
  let i = all.findIndex(k => k.entry >= range.from && k.entry < range.to && c.progress[k.entry] > cursor.progress);
  if (i < 0) return null;
  let { entry, exit } = all[i], runs = all[i].runs;
  let scoreFrame = -1, relaxed = false;
  for (;;) { // the next corner joins the window while there is no stable frame before it (up to twice maxSpan)
    const limit = all[i + 1]?.entry ?? last + 1;
    scoreFrame = stableFrame(c, exit + 1, limit, o);
    if (scoreFrame >= 0 || !all[i + 1] || all[i + 1].exit - entry > 2 * o.maxSpan) break;
    i++; exit = all[i].exit; runs += all[i].runs;
  }
  if (scoreFrame < 0 && (all[i + 1] || an.finishFrame === null)) { // no nitro running between the corners: any calm frame
    const limit = all[i + 1]?.entry ?? last + 1;
    for (let f = exit + 1, n = 0; f < limit; f++) {
      n = c.slide[f] === 0 && c.exitWin[f] === 0 ? n + 1 : 0;
      if (n >= o.stableFrames) { scoreFrame = f - o.stableFrames + 1; relaxed = true; break; }
    }
  }
  let score;
  if (scoreFrame >= 0) score = { at: 'frame', frame: scoreFrame };
  else if (an.finishFrame !== null) { scoreFrame = an.finishFrame; score = { at: 'finish' }; }
  else return { skipped: 'no stable score point', entry, exit, cursor: { progress: c.progress[exit], exit } };
  let nitroStart = exit; while (nitroStart < scoreFrame && !NITRO.has(c.state[nitroStart])) nitroStart++;
  const to = Math.max(exit + 1, Math.min(scoreFrame, nitroStart + 10));
  const from = Math.max(0, Number.isFinite(cursor.exit) ? Math.min(entry - o.lead, cursor.exit - o.overlap) : entry - o.lead); // overlap: starts before the previous window's exit
  if (o.scoring === 'gate') { // the segment-end gate: the first gate crossed after the modify range
    let f = to + 1; while (f <= last && c.section[f] === c.section[f - 1]) f++;
    if (f > last) return { skipped: 'no gate after the window', entry, exit, cursor: { progress: c.progress[exit], exit } };
    const gate = c.section[f - 1]; // the first gate of the change (a one-gate skip crosses two)
    score = { at: 'gate', gate, occurrence: gateCrossings(c.section, gate, an.next, f).length - 1 };
    scoreFrame = f;
  }
  if (score.at !== 'finish' && an.finishFrame !== null && an.finishFrame - scoreFrame < o.finishNear) { score = { at: 'finish' }; scoreFrame = an.finishFrame; } // the last corner: what matters is the finish (both scorings)
  return { entry, exit, corners: runs, from, to, score, scoreFrame, relaxed, cursor: { progress: c.progress[exit], exit } };
}

/** Checkpoint crossings of a run, in order: { frame, gate } (a one-gate skip counts, see tas-gates.mjs). */
export function checkpointCuts(an, gates) {
  const set = new Set(gates), sec = an.cols.section, last = an.finishFrame ?? an.simulated, cuts = [];
  for (let f = 1; f <= last; f++) if (sec[f] !== sec[f - 1]) for (const g of gatesCrossed(an.next, sec[f - 1], sec[f])) if (set.has(g)) cuts.push({ frame: f, gate: g });
  return cuts;
}

/** plan 'checkpoints': the window of checkpoint segment `cursor` (or the first one after it inside `range`), or null. */
export function planCheckpoint(an, o, cursor = 0, range = { from: 0, to: Infinity }) {
  const cuts = checkpointCuts(an, o.checkpoints), finish = an.finishFrame ?? an.simulated;
  const bounds = [0, ...cuts.map(c => c.frame), finish]; // segment k runs from bounds[k] to bounds[k + 1]
  for (let k = cursor; k < bounds.length - 1; k++) {
    if (bounds[k + 1] <= range.from) continue;
    if (bounds[k] >= range.to) return null;
    const end = k + o.lookahead; // index into cuts of the score gate
    const score = end < cuts.length ? { at: 'gate', gate: cuts[end].gate } : { at: 'finish' };
    return { segment: k, from: Math.max(0, bounds[k] - o.overlap), to: bounds[k + 1], score, scoreFrame: end < cuts.length ? cuts[end].frame : finish, cursor: k + 1 };
  }
  return null;
}

/** Keys moved `shift` frames earlier (later when negative) from frame `at` on: the old keys after a faster gate crossing. */
export function retime(keys, at, shift) {
  if (!shift || at >= keys.length) return keys;
  return shift > 0 ? [...keys.slice(0, at), ...keys.slice(at + shift)]
    : [...keys.slice(0, at), ...Array.from({ length: -shift }, () => keys[at].slice()), ...keys.slice(at)];
}

/** Seconds a frame-scored window saved: how much earlier the new run reaches the progress the old run had at `frame`. */
export function secondsEarlier(before, after, frame) {
  const target = before.cols.progress[frame], p = after.cols.progress;
  let f = Math.max(1, frame - 600);
  while (f <= after.simulated && p[f] < target) f++;
  if (f > after.simulated) return null;
  const t = p[f] === p[f - 1] ? f : f - 1 + (target - p[f - 1]) / (p[f] - p[f - 1]);
  return (frame - t) * FRAME_S;
}

const sumInto = (into, from) => { for (const [k, v] of Object.entries(from ?? {})) into[k] = (into[k] ?? 0) + v; return into; };

/**
 * Advance through the race. `job`: { track, vehicle, laps, inputs, params } with params: ADVANCE_DEFAULTS plus
 *   maxEvals (an evaluation budget per search instead of `seconds`, for tests), from, to (only corners entering in [from, to)), totalSeconds (stop starting windows after it), speedTolerance (set conditions.minKmh to the
 *   speed at the score point minus this), keys, workers.
 * `emit` gets { type: 'opened' | 'plan' | 'progress' | 'improvement' | 'window' | 'done', ... }; 'done' carries the report.
 * Returns { stop(), done: Promise<report> }; throws at once on bad params (advanceOptions).
 */
export function startAdvance(job, emit) {
  const o = advanceOptions(job.params), start = validateInputs(job.inputs.map(f => f.slice())); // 6-value frames
  let stopped = false, pool = [];
  const stop = () => { stopped = true; for (const w of pool) w.stop(); };
  const done = (async () => {
    const started = Date.now(), elapsed = () => (Date.now() - started) / 1000;
    const race = { track: job.track, vehicle: job.vehicle, laps: job.laps, inputs: start };
    pool = Array.from({ length: o.workers }, () => openSearchWorker(race));
    try {
      await Promise.all(pool.map(w => w.opened));
      let inputs = start;
      let an = await pool[0].analyze(inputs);
      if (an.type === 'error') throw new Error(an.message);
      if (an.finishFrame === null || an.illegal) throw new Error(`自動推進要從一份合法完賽的按鍵開始（${an.illegal ? `第 ${an.illegal.frame} 格 ${an.illegal.reason}` : '沒有完賽'}）`);
      const initial = { finishFrame: an.finishFrame, collisions: an.collisions };
      emit({ type: 'opened', workers: o.workers, initial });
      const windows = []; let cursor, index = 0;
      const range = { from: o.from ?? 0, to: o.to ?? Infinity }, segments = o.plan === 'checkpoints';
      const startAn = an, startCuts = segments ? checkpointCuts(an, o.checkpoints) : [];
      let fastest = { inputs, an }; // segments: every step is a whole race (the AI drives to the finish): keep the fastest legal one
      let undo = null; // segments: { inputs, an, record } before the last kept window, while the next one has not run
      // the AI drives on from the segment's end (the old keys cannot follow): its argmax and aiSamples draws, on the pool's workers
      const driveOn = (keys, from, index) => Promise.all([null, ...Array.from({ length: o.aiSamples }, (_, i) => (o.seed * 7919 + index * 101 + i + 1) >>> 0)]
        .map(async (sample, i) => {
          const r = await pool[i % pool.length].drive(keys, from, o.policy, sample);
          if (r.type === 'error') throw new Error(`AI 接手失敗：${r.message}`);
          return { keys: r.inputs, seed: sample === null ? 'AI' : `AI ${sample}`, worker: pool[i % pool.length] };
        }));
      while (!stopped && windows.length < o.maxWindows && !(o.totalSeconds && elapsed() > o.totalSeconds)) {
        const plan = segments ? planCheckpoint(an, o, cursor, range) : planWindow(an, o, cursor, range);
        if (!plan) break;
        cursor = plan.cursor;
        if (plan.skipped) { windows.push({ index: index++, ...plan, evals: 0, accepted: 0, rejects: {} }); emit({ type: 'window', ...windows.at(-1) }); continue; }
        const conditions = { keepNitro: true };
        if (o.speedTolerance !== undefined && plan.score.at !== 'finish') conditions.minKmh = an.cols.kmh[plan.scoreFrame] - o.speedTolerance;
        emit({ type: 'plan', index, ...plan });
        const seeds = pool.map((w, k) => (o.seed + k * 7919 + index * 104729) >>> 0);
        const latest = pool.map(() => null);
        const results = await Promise.all(pool.map((w, k) => w.search(inputs, {
          from: plan.from, to: plan.to, score: plan.score, conditions, seconds: (segments && o.segmentSeconds?.[plan.segment]) || o.seconds, modifyCount: o.modifyCount, maxShift: o.maxShift,
          keys: o.keys, seed: seeds[k], maxEvals: o.maxEvals, ...(segments ? { tailVeto: false, nitroValue: o.nitroValue, swing: o.swing, corner: o.corner, link: o.link, wallFree: o.wallFree } : {}),
        }, m => {
          if (m.type === 'progress') {
            latest[k] = m;
            emit({ type: 'progress', window: index, evals: latest.reduce((n, p) => n + (p?.evals ?? 0), 0), accepted: latest.reduce((n, p) => n + (p?.accepted ?? 0), 0), elapsed: m.elapsed, best: m.best });
          }
        })));
        const failed = results.find(r => r.type === 'error');
        const good = results.filter(r => r.type === 'search-done');
        const record = { index: index++, segment: plan.segment, entry: plan.entry, exit: plan.exit, corners: plan.corners, from: plan.from, to: plan.to, score: plan.score,
          scoreFrame: plan.scoreFrame, evals: good.reduce((n, r) => n + r.evals, 0), accepted: good.reduce((n, r) => n + r.accepted, 0),
          rejects: good.reduce((r, x) => sumInto(r, x.rejects), {}) };
        if (!good.length && segments && undo) { // the kept window before left keys that cannot reach this score point
          undo.record.undone = failed?.message ?? true;
          ({ inputs, an } = undo); cursor = plan.segment; undo = null; // the record stays in the report, marked undone
          continue;
        }
        if (!good.length) { windows.push({ ...record, error: failed?.message }); emit({ type: 'window', ...windows.at(-1) }); continue; }
        const win = good.reduce((a, b) => (b.gain > a.gain ? b : a));
        record.collisionsBefore = win.collisionsBefore;
        record.collisionsAt = win.collisions; // at the score point
        undo = null;
        if (win.gain > 0 && segments) { // no veto: the old keys after the crossing are moved to its new time
          undo = { inputs, an, record };
          const gate = plan.score.at === 'gate', shift = gate ? Math.round(win.crossingBefore - win.crossing) : 0;
          // the next window starts on whichever reaches the next checkpoint first: the AI driving on, or the old keys moved in time
          const seeds = !gate ? [{ keys: win.inputs, seed: 'AI', worker: pool[0] }]
            : [{ keys: retime(win.inputs, Math.ceil(win.crossing) + 1, shift), seed: 'old keys', worker: pool[0] }, ...(o.policy ? await driveOn(win.inputs, plan.to, record.index) : [])];
          const analyzed = await Promise.all(seeds.map(async x => {
            const a = await x.worker.analyze(x.keys);
            return { ...x, an: a, next: checkpointCuts(a, o.checkpoints)[plan.segment + 1]?.frame ?? (a.finishFrame ?? Infinity) };
          }));
          const pick = analyzed.reduce((p, x) => (x.next < p.next ? x : p));
          for (const x of analyzed) if (x.an.finishFrame !== null && !x.an.illegal && x.an.finishFrame < fastest.an.finishFrame) fastest = { inputs: x.keys, an: x.an };
          inputs = pick.keys; an = pick.an; record.seed = pick.seed;
          record.gainSeconds = gate ? (win.crossingBefore - win.crossing) * FRAME_S : win.gain; // at the gate (the score also counts nitro)
          record.scoreGain = win.gain; record.shift = shift;
        } else if (win.gain > 0) { // the search's tail veto: these keys still finish legally, no later than `inputs`
          const before = an;
          inputs = win.inputs; an = await pool[0].analyze(inputs);
          record.gainSeconds = plan.score.at === 'frame' ? secondsEarlier(before, an, plan.scoreFrame) : win.gain; // null: not measurable
        } else record.gainSeconds = 0;
        if (segments) { // TrackMania's rule: behind the starting race at this segment's end gate -> back to the starting race
          const now = checkpointCuts(an, o.checkpoints)[plan.segment]?.frame ?? Infinity, then = startCuts[plan.segment]?.frame ?? Infinity;
          record.lead = Number.isFinite(now) && Number.isFinite(then) ? (then - now) * FRAME_S : null;
          if (now > then && inputs !== start) { inputs = start; an = startAn; undo = null; record.back = true; }
        }
        record.finishFrame = an.finishFrame; record.collisionsTotal = an.collisions;
        windows.push(record);
        emit({ type: 'window', ...record, inputs }); // the stitched best so far
      }
      if (segments && fastest.an.finishFrame < (an.illegal ? Infinity : an.finishFrame ?? Infinity)) ({ inputs, an } = fastest);
      const verify = await pool[0].verify(inputs);
      const finished = an.finishFrame !== null;
      const match = verify.finished && finished && verify.frames === an.finishFrame && verify.collisions === an.collisions;
      const report = { initial, final: { finishFrame: an.finishFrame, collisions: an.collisions, illegal: an.illegal },
        secondsSaved: finished ? (initial.finishFrame - an.finishFrame) * FRAME_S : null,
        windows, verify: { finished: verify.finished, frames: verify.frames, collisions: verify.collisions, match },
        stopped, elapsed: elapsed(), inputs: finished ? inputs.slice(0, an.finishFrame) : inputs };
      emit({ type: 'done', report });
      return report;
    } catch (error) {
      const report = { error: String(error?.message ?? error), stopped };
      emit({ type: 'error', message: report.error });
      return report;
    } finally { for (const w of pool) w.close(); }
  })();
  return { stop, done };
}
