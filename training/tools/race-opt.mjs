// Open-loop key-sequence optimizer for a full race (issue #1: 1587, village_R01, 2 laps).
//
// Starts from a per-frame key sequence (tools/ref_keys.py output: one [steer, up, shift, ctrl,
// charger] vector per 16 ms frame) and hill-climbs it with small, time-local mutations shaped
// like the reference driver's play: shift a key edge by 1-6 frames, shift every edge in a short
// window, add or remove a drift tap or a steer tap, add/remove/move a same-frame up re-press
// (drift-exit boost), move a nitro or charger press, and warp: cut or insert 1-3 frames so the
// rest of the race comes earlier or later (a kart that gains time needs its later keys earlier).
// A candidate is accepted when it is not worse: finish frame first, then collisions (never more
// than the current best), then metres past the finish line at the finish frame. Non-finishes
// and illegal runs are rejected.
//
// Speed: the physics state can be snapshotted and restored in place (see Snapshots). Every
// SNAP frames of the current best are kept, so a mutation at frame t re-simulates from the
// snapshot at or before t instead of from GO, and a candidate whose state hashes like the best's
// at a later snapshot (a key change with no effect) stops there. Frames run through
// KeyboardKartEnvironment's own pressKeys/frame (the physics of env.step without its observation
// rays). These shortcuts are
// checked bit-exact at startup against straight env.step replays (self-test), and every new
// best is re-raced through env.step from GO before it is kept, so a result on disk is always
// what tools/demo.py record --frames 1 reproduces.
//
// Legal (race-core legality): no teleport (moving further in a frame than the speed allows), the kart
// centre never crosses a wall between frames, and finite numbers. Route progress is the game's own, so a
// one-gate skip is legal when the race still finishes. The tie-break is metres past the finish line at the finish frame.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/race-opt.mjs \
//     --seed runs/demo/ref.frames.json --out runs/race-opt/x --worker 0 --minutes 10
//
// Files in --out (one writer each): w<N>.json (this worker's verified best: score + frames),
// w<N>.tsv (one row per verified improvement), w<N>.log (status, rotated at 2 MB). Workers
// adopt a better w*.json from the others every --sync-seconds. tools/run_race_opt.py starts the
// workers and merges these into best.frames.json, best.json and improvements.tsv.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openRace, toTracks, toSeq, makeMutator, firstDiff, lastDiff } from '../../tools/race-core.mjs';

const { values: opt } = parseArgs({ options: {
  seed: { type: 'string' }, out: { type: 'string' }, worker: { type: 'string', default: '0' },
  minutes: { type: 'string', default: '10' }, rng: { type: 'string' },
  'snap-every': { type: 'string', default: '16' }, // 0 = no snapshots: every candidate races from GO
  'lag-frames': { type: 'string', default: '30' }, // abort a candidate this many frames behind the best
  'sync-seconds': { type: 'string', default: '20' },
  'restart-after': { type: 'string', default: '3000' }, // evaluations without a verified improvement
  'self-test': { type: 'string', default: '6' }, // mutated candidates checked bit-exact at startup
  track: { type: 'string', default: 'village_R01' }, vehicle: { type: 'string', default: '1587' },
  laps: { type: 'string', default: '2' },
} });
if (!opt.seed || !opt.out) throw new Error('usage: race-opt.mjs --seed <frames.json> --out <dir> [--worker N] [--minutes M]');
const WORKER = Number(opt.worker), SNAP = Number(opt['snap-every']), LAG = Number(opt['lag-frames']);
const OUT = path.resolve(opt.out);
fs.mkdirSync(OUT, { recursive: true });
const own = name => path.join(OUT, `w${WORKER}.${name}`);
const started = Date.now(), seconds = () => (Date.now() - started) / 1000;
function log(line) {
  const file = own('log');
  try { if (fs.statSync(file).size > 2e6) fs.renameSync(file, file + '.1'); } catch {}
  const text = `${new Date().toISOString()}\t${line}\n`;
  fs.appendFileSync(file, text); process.stdout.write(text);
}

// ---------------------------------------------------------------- environment
const { base, env, take: takeSnap, restore, raceStep, discover, step, legality, pastLine } =
  await openRace({ track: opt.track, vehicle: opt.vehicle, laps: opt.laps });

// ---------------------------------------------------------------- race
const NONE = { frames: Infinity, collisions: Infinity, tie: -Infinity };
/** a better than b (strictly), comparing finish frame, collisions, then progress at the finish. */
const better = (a, b) => a.frames !== b.frames ? a.frames < b.frames
  : a.collisions !== b.collisions ? a.collisions < b.collisions : a.tie > b.tie;
const same = (a, b) => a.frames === b.frames && a.collisions === b.collisions && a.tie === b.tie;
const fmt = s => `${(s.frames * 0.016).toFixed(3)} s (${s.frames} f) coll ${s.collisions} tie ${s.tie.toFixed(3)}`;

/**
 * Race `seq` from frame `from` (state already there), the fast way: the env's own key handling
 * and physics frame, plus legality checks. Stops early when it cannot beat `limit` (finish frame
 * and collisions of the best) or falls more than LAG frames behind `ref` (progress per frame).
 * Snapshots every SNAP frames from `snapFrom` on go into `snaps`; progress per frame into `prog`.
 * With `converge` ({ snaps, after }), a snapshot after frame `after` (the last changed key) that
 * hashes like the best's at the same frame ends the race: from there it is the best's race.
 */
function race(seq, from, { limit = NONE, ref = null, snaps = null, snapFrom = 0, prog = null, converge = null } = {}) {
  const v = base.vehicle, check = legality();
  const maxFrames = Math.min(seq.length, limit.frames);
  for (let f = from; f < maxFrames; f++) {
    if (snaps && SNAP > 0 && f % SNAP === 0 && f >= snapFrom) {
      const snap = snaps[f / SNAP] = takeSnap();
      if (converge && f > converge.after && converge.snaps[f / SNAP]?.hash === snap.hash) return { converged: true, frame: f };
    }
    step(seq[f]);
    const frame = f + 1, progress = base.courseProgress();
    if (prog) prog[frame] = progress;
    const illegal = check();
    if (illegal) return { reject: illegal, frame };
    const collisions = v.runtime.resultCrashCount;
    if (collisions > limit.collisions) return { reject: 'collision', frame };
    if (base.done) return { score: { frames: frame, collisions, tie: pastLine(v.body.position) } };
    if (ref && frame > LAG && progress < ref[frame - LAG]) return { reject: 'behind', frame };
  }
  return { reject: maxFrames < seq.length ? 'slower' : 'no-finish', frame: maxFrames };
}

// ---------------------------------------------------------------- mutations
let rng = Number(opt.rng ?? WORKER + 1) >>> 0 || 1;
const { mutate, int } = makeMutator(() => ((rng = Math.imul(rng ^ rng >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 >>> 0) / 2 ** 32));

// ---------------------------------------------------------------- startup
const seed = JSON.parse(fs.readFileSync(path.resolve(opt.seed), 'utf8'));
if (JSON.stringify(toSeq(toTracks(seed), seed.length)) !== JSON.stringify(seed))
  throw new Error('seed does not round-trip through key tracks');
const found = discover(seed, int), reference = found.reference;
log(`worker ${WORKER} discovery: ${found.objects} objects after reset (${found.weakMaps} weak maps), ${found.mutated} change in a race; seed ${reference.reason} ${reference.frames} f coll ${reference.collisions}`);

/** Best: sequence, tracks, score, per-frame progress and snapshots (state after f*SNAP frames). */
function build(seq) {
  env.reset(0);
  const prog = new Float64Array(seq.length + 1), snaps = [];
  prog[0] = base.courseProgress();
  const r = race(seq, 0, { prog, snaps: SNAP > 0 ? snaps : null });
  if (!r.score) { log(`seed or adopted sequence rejected: ${JSON.stringify(r)}`); return null; }
  return { seq: seq.slice(0, r.score.frames), tracks: toTracks(seq.slice(0, r.score.frames)), score: r.score, prog, snaps };
}
function evaluate(best, cand, t0, keep) {
  let from = 0;
  if (SNAP > 0) { const k = Math.floor(t0 / SNAP); restore(best.snaps[k]); from = k * SNAP; }
  else env.reset(0);
  const prog = keep ? best.prog.slice() : null, snaps = keep && SNAP > 0 ? best.snaps.slice(0, Math.floor(t0 / SNAP) + 1) : null;
  const converge = keep && SNAP > 0 ? { snaps: best.snaps, after: lastDiff(best.seq, cand) } : null;
  const r = race(cand, from, { limit: best.score, ref: best.prog, prog, snaps, snapFrom: from + 1, converge });
  const simulated = (r.score?.frames ?? r.frame) - from;
  if (r.converged) return { score: best.score, converged: true, prog, snaps: [...snaps, ...best.snaps.slice(snaps.length)], simulated };
  return { ...r, prog, snaps, simulated };
}

// Self-test: the fast path equals env.step, and snapshot restores equal races from GO, bit-exact
// in score and per-frame progress, also after the env raced a different sequence in between.
let best = build(seed);
if (!best || best.score.frames !== reference.frames || best.score.collisions !== reference.collisions)
  throw new Error(`fast race ${best && fmt(best.score)} differs from env.step ${JSON.stringify(reference)}; or the seed is illegal`);
for (let i = 0; i < Number(opt['self-test']); i++) {
  const { tracks } = mutate(best.tracks, best.seq.length), cand = toSeq(tracks, best.seq.length), t0 = firstDiff(best.seq, cand);
  if (t0 >= cand.length) { i--; continue; }
  env.reset(0);
  const straightProg = new Float64Array(cand.length + 1);
  const straight = race(cand, 0, { limit: best.score, ref: best.prog, prog: straightProg });
  const fromSnap = evaluate(best, cand, t0, true);
  const end = straight.score?.frames ?? straight.frame;
  let ok = straight.score ? !!fromSnap.score && same(straight.score, fromSnap.score)
    : straight.reject === fromSnap.reject && straight.frame === fromSnap.frame;
  for (let f = t0 + 1; ok && f <= end; f++) ok = Object.is(straightProg[f], fromSnap.prog[f]);
  if (!ok) throw new Error(`self-test ${i}: snapshot race differs from GO race (first change ${t0}): ` +
    `${JSON.stringify(straight)} vs ${JSON.stringify({ score: fromSnap.score, reject: fromSnap.reject, frame: fromSnap.frame })}`);
  if (fromSnap.score) {
    const step = raceStep(cand);
    if (!step.finished || step.frames !== fromSnap.score.frames || step.collisions !== fromSnap.score.collisions)
      throw new Error(`self-test ${i}: env.step gives ${JSON.stringify(step)} vs fast ${fmt(fromSnap.score)}`);
  }
  log(`self-test ${i}: ${straight.score ? fmt(straight.score) : straight.reject + ' @' + straight.frame} from frame ${t0}` +
    `${fromSnap.converged ? ' (converged after ' + fromSnap.simulated + ' f)' : ''} matches`);
}
log(`worker ${WORKER} self-test passed (${opt['self-test']} mutations, snapshots every ${SNAP} f); best ${fmt(best.score)}`);

// ---------------------------------------------------------------- search
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function writeAtomic(file, text) { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }
function saveOwn(b, extra) {
  writeAtomic(own('json'), JSON.stringify({ worker: WORKER, score: b.score, seconds: seconds(), ...extra, frames: b.seq }));
}
if (!fs.existsSync(own('tsv')) || !fs.statSync(own('tsv')).size)
  fs.writeFileSync(own('tsv'), 'wall_time\tworker\telapsed_s\tevals\trace_s\tframes\tcollisions\ttie_m\tmutation\tfirst_changed_frame\n');
const opStats = {};
let verified = best, evals = 0, sinceImprovement = 0, framesSimulated = 0, ties = 0, converged = 0;
const rejects = {};
saveOwn(best, { evals });

/** Adopt the best sequence any worker has saved, when it beats ours. */
function sync() {
  let adopted = null;
  for (const name of fs.readdirSync(OUT)) {
    if (!/^w\d+\.json$/.test(name) || name === `w${WORKER}.json`) continue;
    const other = readJson(path.join(OUT, name));
    if (other?.score && better(other.score, (adopted ?? verified).score)) {
      const b = build(other.frames);
      if (b && same(b.score, other.score)) adopted = b;
      else log(`ignored ${name}: rebuilt ${b ? fmt(b.score) : 'no finish'} vs saved ${fmt(other.score)}`);
    }
  }
  if (adopted) { verified = best = adopted; saveOwn(best, { evals, adopted: true }); log(`adopted ${fmt(best.score)}`); }
  return adopted;
}

const deadline = started + Number(opt.minutes) * 60e3;
let nextSync = Date.now() + Number(opt['sync-seconds']) * 1e3, nextStatus = Date.now() + 60e3;
while (Date.now() < deadline) {
  const len = best.seq.length;
  const { tracks, desc, op } = mutate(best.tracks, len);
  const cand = toSeq(tracks, len), t0 = firstDiff(best.seq, cand);
  if (t0 >= len) continue;
  const r = evaluate(best, cand, t0, true);
  evals++; sinceImprovement++; framesSimulated += r.simulated;
  if (r.converged) converged++;
  // Outcome per mutation kind: n, crashed, crashed while ahead of the best, finished but changed, better.
  const st = opStats[op] ??= [0, 0, 0, 0, 0];
  st[0]++;
  if (r.reject === 'collision') { st[1]++; if (r.prog[r.frame] > best.prog[r.frame]) st[2]++; }
  if (r.score && !r.converged) st[3]++;
  if (r.score && better(r.score, best.score)) st[4]++;
  if (r.reject) rejects[r.reject] = (rejects[r.reject] ?? 0) + 1;
  else if (better(r.score, best.score) || same(r.score, best.score)) {
    const next = { seq: cand.slice(0, r.score.frames), tracks, score: r.score, prog: r.prog, snaps: r.snaps };
    next.tracks = toTracks(next.seq);
    if (better(r.score, verified.score)) {
      const step = raceStep(next.seq); // the real env path, from GO
      if (!step.finished || step.frames !== r.score.frames || step.collisions !== r.score.collisions) {
        log(`VERIFY FAILED ${desc}: env.step ${JSON.stringify(step)} vs fast ${fmt(r.score)}`);
        rejects['verify-failed'] = (rejects['verify-failed'] ?? 0) + 1;
        continue;
      }
      verified = best = next; sinceImprovement = 0;
      saveOwn(best, { evals });
      fs.appendFileSync(own('tsv'), [new Date().toISOString(), WORKER, seconds().toFixed(0), evals, (r.score.frames * 0.016).toFixed(3),
        r.score.frames, r.score.collisions, r.score.tie.toFixed(3), desc, t0].join('\t') + '\n');
      log(`better ${fmt(r.score)} by ${desc} (first change at frame ${t0}, ${(t0 * 0.016).toFixed(2)} s) after ${evals} evals`);
    } else { best = next; ties++; }
  } else rejects.worse = (rejects.worse ?? 0) + 1;
  if (sinceImprovement >= Number(opt['restart-after'])) { best = verified; sinceImprovement = 0; }
  if (Date.now() >= nextSync) { sync(); nextSync = Date.now() + Number(opt['sync-seconds']) * 1e3; }
  if (Date.now() >= nextStatus) {
    log(`status ${evals} evals ${(evals / seconds() * 3600).toFixed(0)}/h ${(framesSimulated / Math.max(1, evals)).toFixed(0)} f/eval ` +
      `${(framesSimulated / seconds()).toFixed(0)} f/s ties ${ties} (converged ${converged}) rejects ${JSON.stringify(rejects)} best ${fmt(verified.score)}`);
    log(`mutations [n, crashed, crashed ahead, finished changed, better] ${JSON.stringify(opStats)}`);
    nextStatus = Date.now() + 60e3;
  }
}
const summary = { worker: WORKER, evals, seconds: Math.round(seconds()), evalsPerHour: Math.round(evals / seconds() * 3600),
  framesPerEval: Math.round(framesSimulated / Math.max(1, evals)), framesPerSecond: Math.round(framesSimulated / seconds()),
  snapEvery: SNAP, lagFrames: LAG, ties, converged, rejects, mutations: opStats, best: verified.score };
saveOwn(verified, { evals, summary });
log(`done ${JSON.stringify(summary)}`);
process.exit(0);
