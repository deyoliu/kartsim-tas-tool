// Export one TAS run as the file upstream KartSim's AI board takes (issue #11): format "kart-ai-live-trajectory-v1".
//
//   node --import ./src/bootstrap.mjs ../../../tools/tas-export-upstream.mjs <keys.frames.json> [--track t] [--kart id] [--laps n]
//        [--out runs/upstream/<name>.ai.json] [--no-taps] [--no-physics] [--force]
//   (run from external/KartSim/kart-ai-lab like tas-verify.mjs: the physics pass needs its bootstrap)
//
// The input is a .frames.json (an array of 5 or 6 value frames, or { frames|inputs, track, vehicle, laps }). The output is read by
// upstream's own parser (client/src/timeattack/ai-input-file.ts parseAIInput): per 16 ms tick an ordered list of key edges
// { action, down } that the game's DrivingInputAccumulator takes before that tick's physics step; tick 0 is TAS frame 0.
// Everything else in the file (keys held after the tick, race, conversion, tas) is information; the client never drives the kart from it.
//
// Translation: the edges are the ones the game page gets from tas/src/game/driver.ts `edges` (and keyboard-env.mjs pressKeys): releases
// first, then presses, each in slot order left, right, up, drift, boost, exceed, down; a re-press (value 2) on a held key is its release
// and press in one tick. Action ids: 0 left, 1 right, 2 up, 3 down, 4 drift (TAS shift), 5 boost (TAS ctrl), 8 exceed (TAS charger).
//
// The tool and the board share ONE start, the board's countdown (keyboard-env.mjs countdown(); owner 2026-12-12: every result the tool makes
// must be valid on the board as it is). One rule still differs, and the exporter models it before it writes anything: the board races with the
// automatic dual booster off (race-configuration.ts applyRaceOptions: `!aiRaceOf(selection) && gameOptions.dualBoostAuto`); the TAS physics
// keeps the game's default, on. With it off the dual booster starts only if the booster key is pressed inside the ready window. So a booster
// tap goes into the frame after each tick where the auto-armed ready state (dualBoosterState 6) appeared, the tap the official trainer's own
// export writes (kt-export-keys.py). A tap is a TAS frame value (boost held for one frame, or a re-press); positions stay identical.
// The exporter (a) races the run under the tool's rules (its finish frame is the time the file claims, its armed ready states are the taps),
// (b) races the tapped frames with the automatic dual booster off and writes the file only when that race finishes at the same frame;
// otherwise it prints what the board would do and exits 3. The board's predicted finish goes into the file (tas.boardPrediction).
// tools/tas-upstream-check.mjs runs the file in upstream's own code (the village_R01 reference finishes at 92320 ms there with every position of
// 5770 frames identical).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { obstacleHash } from './tas-obstacle-hash.mjs';

export const TICK_MS = 16;
// slot order (left right up shift ctrl charger down) -> [name in the file's `keys`, upstream action id]
const SLOTS = [['left', 0], ['right', 1], ['up', 2], ['drift', 4], ['boost', 5], ['exceed', 8], ['down', 3]];
const BOOST = 3; // index of the booster key (ctrl) in a TAS frame

/** The keys a TAS frame [steer, up, shift, ctrl, charger, down] holds, in slot order. */
const wanted = a => [a[0] === 1 || a[0] === 3, a[0] === 2 || a[0] === 3, a[1] >= 1, a[2] >= 1, a[3] >= 1, a[4] >= 1, (a[5] ?? 0) >= 1];

/** One tick: the edges (releases first, then presses, a re-press is both) and the keys held after it. `held` is updated. */
export function tickEdges(held, frame) {
  const want = wanted(frame);
  const repress = want.map((_, i) => i >= 2 && frame[i - 1] === 2 && held[i]);
  const edges = [];
  want.forEach((_, i) => { if ((held[i] && !want[i]) || repress[i]) edges.push({ action: SLOTS[i][1], down: false }); });
  want.forEach((_, i) => { if ((!held[i] && want[i]) || repress[i]) edges.push({ action: SLOTS[i][1], down: true }); });
  for (let i = 0; i < want.length; i++) held[i] = want[i];
  return { edges, keys: Object.fromEntries(SLOTS.map(([name], i) => [name, want[i]])) };
}

/** TAS frames -> upstream ticks. */
export function framesToTicks(frames) {
  const held = SLOTS.map(() => false);
  return frames.map((frame, tick) => ({ tick, timeMs: tick * TICK_MS, ...tickEdges(held, frame) }));
}

/** A frame list from a JSON body: 5 or 6 integers per frame (a 5-value frame gets down = 0). */
export function normalizeFrames(list) {
  const max = [3, 2, 2, 2, 2, 2];
  if (!Array.isArray(list)) throw new Error('frames must be an array');
  return list.map((f, i) => {
    const frame = Array.isArray(f) && f.length === 5 ? [...f, 0] : f;
    if (!Array.isArray(frame) || frame.length !== 6 || !frame.every((x, j) => Number.isInteger(x) && x >= 0 && x <= max[j]))
      throw new Error(`frame ${i} is not [steer 0-3, up, shift, ctrl, charger, down 0-2]: ${JSON.stringify(f)}`);
    return frame;
  });
}

/**
 * The frames with a booster tap at each of `taps` (frame numbers): a tap is the booster key pressed at that frame. Not held before:
 * value 1, and if the next frame presses it for its own sake that one becomes a re-press, so its own press edge survives. Held: a re-press.
 */
export function withTaps(frames, taps) {
  const out = frames.map(f => f.slice());
  for (const t of taps) {
    if (out[t][BOOST] === 0) {
      out[t][BOOST] = 1;
      if (out[t + 1]?.[BOOST] === 1) out[t + 1][BOOST] = 2;
    } else if (out[t][BOOST] === 1) out[t][BOOST] = 2;
  }
  return out;
}

/** The file. `ticks` from framesToTicks; `info` = { track, kart, laps, finished, raceMs, taps, source, frameSha256 }. */
export function buildFile(ticks, info) {
  const { track, kart, laps } = info;
  return {
    format: 'kart-ai-live-trajectory-v1',
    source: 'tas-tool',
    exportedAt: new Date().toISOString(),
    conversion: { sourceConfiguration: { track, kart, region: '国服', speed: 7, resourceVersion: 'p3553', personalNitro: true, startSlot: 0 } },
    tas: { source: info.source, frameSha256: info.frameSha256, finishFrame: info.finishFrame ?? null, boosterTaps: info.taps ?? [],
      boardPrediction: info.prediction ?? null, frames: info.frames },
    race: {
      trackId: track, trackName: track, kart: { itemId: kart, name: `车型 ${kart}` }, flyingPet: { equipped: false, itemId: null },
      laps, tickMs: TICK_MS, mode: '个人', speedVersion: '国服', speedTier: '标准', speed: 7, booster: 0,
      dualBoostAuto: false, dualBoostTaps: (info.taps ?? []).length, raceMs: info.raceMs ?? null, ticks: ticks.length,
      state: info.finished ? 'finished' : 'unfinished',
      notes: ['由 TAS 工具的按键逐格导出', '按游戏 AI 榜的规则（关闭自动双喷）核对：双喷由氮气键点按触发'],
    },
    timing: { tickMs: TICK_MS, tickHz: 62.5, actionGranularity: 'per-physics-tick' },
    ticks,
  };
}

/**
 * Race `frames` from GO in the tool's physics (`rc` from race-core openRace); `dualAuto` is the game default (on) or the board's rule (off).
 * Returns the finish frame (null if the race did not finish), the position of every frame (index 0 = GO) and the frames after which the
 * auto-armed ready state appeared while boosting.
 */
export async function raceFrames({ rc, kart, frames, dualAuto = true, obstacles = false }) {
  const { base, env, step } = rc;
  env.reset(0);
  if (!dualAuto) base.vehicle.setDualBoostAuto(false, kart);
  const rt = base.vehicle.runtime, xs = [], ys = [], zs = [], armed = [];
  // obstacles: true also records, at GO and after every frame, the hash and count of the moving obstacles' collision triangles (what
  // tas-verify-track.mjs and the game page's verify() record; tools/tas-obstacle-hash.mjs)
  const hash = [], count = [];
  const noteObstacles = () => { const t = env.obstacles?.triangles() ?? []; hash.push(obstacleHash(t)); count.push(t.length); };
  const vs = [];
  const note = () => { const p = base.vehicle.body.position, v = base.vehicle.body.linearVelocity; xs.push(p.x); ys.push(p.y); zs.push(p.z); vs.push([v.x, v.y, v.z]); if (obstacles) noteObstacles(); };
  note();
  let prev = rt.dualBoosterState, finishFrame = null;
  for (let f = 0; f < frames.length && !base.done; f++) {
    step(frames[f]);
    note();
    const burning = rt.physicsState === 3 || rt.physicsState === 4;
    if (burning && rt.dualBoosterState === 6 && prev !== 6) armed.push(f + 1);
    prev = rt.dualBoosterState;
    if (base.done) finishFrame = base.reason === 'finished' ? f + 1 : null;
  }
  return { finishFrame, reason: base.reason || (base.done ? 'done' : 'frames'), xs, ys, zs, vs, armed, obstacles: obstacles ? { hash, count } : null };
}

const firstDifference = (a, b) => {
  const n = Math.min(a.xs.length, b.xs.length);
  for (let k = 0; k < n; k++) if (a.xs[k] !== b.xs[k] || a.ys[k] !== b.ys[k] || a.zs[k] !== b.zs[k]) return k;
  return a.xs.length === b.xs.length ? null : n;
};

/**
 * The exporter's two races. Ours: the tool's own rules (automatic dual booster on); its finish frame is the time the file claims, and the frames
 * after which the ready state was armed are where the board needs a tap, in the frame after it (a frame that presses the booster key for itself
 * needs none). Then the board's: the tapped frames, one tick past the finish as the official trainer's export has, with the automatic dual
 * booster off. `finishFrame` is null (and `board` null) when our run does not finish. The run is exportable when `board.finishFrame === finishFrame`.
 */
export async function predict({ rc, kart, frames, noTaps = false }) {
  const ours = await raceFrames({ rc, kart, frames });
  const finishFrame = ours.finishFrame;
  if (finishFrame === null) return { ours, finishFrame, taps: [], frames, board: null, diff: null, max: null };
  const presses = t => frames[t][BOOST] === 2 || (frames[t][BOOST] === 1 && (t === 0 || frames[t - 1][BOOST] === 0));
  const taps = noTaps ? [] : ours.armed.filter(t => t < finishFrame && !presses(t));
  const tapped = withTaps(frames, taps);
  const keep = Math.min(tapped.length, finishFrame + 1);
  const board = await raceFrames({ rc, kart, frames: tapped.slice(0, keep), dualAuto: false });
  const diff = firstDifference(ours, board);
  let max = 0;
  for (let k = 0; k < Math.min(ours.xs.length, board.xs.length); k++) max = Math.max(max, Math.hypot(ours.xs[k] - board.xs[k], ours.ys[k] - board.ys[k], ours.zs[k] - board.zs[k]));
  return { ours, finishFrame, taps, frames: tapped.slice(0, keep), board, diff, max };
}

/** Frames (and the track, kart, laps a file may carry) from a .frames.json. */
export function loadFrames(file) {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(json) ? json : json.frames ?? json.inputs;
  return { frames: normalizeFrames(list), track: json.track, kart: json.vehicle ?? json.kart, laps: json.laps };
}

export function catalogLaps(track) {
  const table = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../training/catalog.json'), 'utf8'));
  const row = table.tracks?.find(t => t.id === track);
  return row?.laps ?? row?.checks?.load?.laps;
}

async function main() {
  const say = line => process.stdout.write(`${line}\n`); // the bootstrap silences console.log
  const args = process.argv.slice(2);
  const flag = name => { const i = args.indexOf(`--${name}`); if (i >= 0) args.splice(i, 1); return i >= 0; };
  const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const noTaps = flag('no-taps'), noPhysics = flag('no-physics'), force = flag('force');
  const outArg = opt('out'), trackArg = opt('track'), kartArg = opt('kart'), lapsArg = opt('laps');
  const file = args[0];
  if (!file || args.length !== 1) { process.stderr.write('usage: tas-export-upstream.mjs <keys.frames.json> [--track t] [--kart id] [--laps n] [--out file] [--no-taps] [--no-physics] [--force]\n'); process.exit(2); }

  const loaded = loadFrames(file);
  const track = trackArg ?? loaded.track, kart = Number(kartArg ?? loaded.kart);
  if (!track || !Number.isInteger(kart)) throw new Error('the track and the kart come from --track and --kart (or the file)');
  const laps = Number(lapsArg ?? loaded.laps ?? catalogLaps(track));
  if (!Number.isInteger(laps) || laps < 1 || laps > 9) throw new Error('the lap count comes from --laps, the file or training/catalog.json: ' + laps);

  let frames = loaded.frames, taps = [], finishFrame = null, prediction = null;
  if (!noPhysics) {
    const { openRace } = await import('./race-core.mjs');
    const rc = await openRace({ track, vehicle: kart, laps });
    // 1. our run: the tool's own rules (automatic dual booster on). Its finish frame is the time the file claims; the frames after which the
    //    ready state was armed are where the board needs a tap, in the frame after it (a frame that presses the booster key for itself needs none).
    // 2. the board's race of the tapped frames (automatic dual booster off): what upstream's code will do with the file
    const { ours, board, diff, max, ...planned } = await predict({ rc, kart, frames, noTaps });
    if (planned.finishFrame === null) throw new Error(`the run does not finish in the tool's physics (${ours.reason}); the board only ranks finished runs`);
    finishFrame = planned.finishFrame;
    taps = planned.taps;
    prediction = { finishFrame: board.finishFrame, reason: board.reason };
    say(`tool rules (automatic dual booster on): finish frame ${finishFrame} = ${(finishFrame * TICK_MS / 1000).toFixed(3)} s; ready-state starts ${ours.armed.length}, taps added ${taps.length}`);
    say(`board rules (automatic dual booster off, tapped frames): ${board.finishFrame === null ? 'does not finish (' + board.reason + ')' : 'finish frame ' + board.finishFrame}; `
      + `first position difference: ${diff === null ? 'none' : 'frame ' + diff}, largest ${max.toExponential(2)} m`);
    if (board.finishFrame !== finishFrame) {
      say('On the board this run would not finish at this time. Its keys must be found under the board rules (the AI countdown) to be ranked.');
      if (!force) { say('NOT written (--force writes it anyway).'); process.exit(3); }
      say('--force: written anyway; the file claims the tool time, the board would not reach it.');
    }
    frames = planned.frames;
  }

  const ticks = framesToTicks(frames);
  // Upstream's lifecycle sees the finish at the top of the update after the finishing step, so the input must outlast it by one tick: with
  // exactly finishFrame ticks the board's run ends "unfinished" (measured on kt-desert-113376; the official trainer's export has the same extra tick).
  while (finishFrame !== null && ticks.length < finishFrame + 1) {
    const n = ticks.length;
    ticks.push({ tick: n, timeMs: n * TICK_MS, edges: [], keys: ticks[n - 1].keys });
  }
  const sha = crypto.createHash('sha256').update(JSON.stringify(loaded.frames)).digest('hex');
  const body = buildFile(ticks, { track, kart, laps, finished: finishFrame !== null, finishFrame, raceMs: finishFrame === null ? null : finishFrame * TICK_MS,
    taps, prediction, frames, source: path.basename(file), frameSha256: sha });
  const out = path.resolve(outArg ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'runs', 'upstream', path.basename(file).replace(/\.frames\.json$|\.json$/, '') + '.ai.json'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(body));
  say(`wrote ${out}: ${ticks.length} ticks, ${ticks.reduce((n, t) => n + t.edges.length, 0)} edges, ${(fs.statSync(out).size / 1024).toFixed(0)} KiB`);
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) await main();
