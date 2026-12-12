// Segment search (issue #1): find a faster line through one section of a full race and splice it in.
//
// The reference race R (--seed, a per-frame key sequence that finishes legally with 0 collisions)
// is raced once. A candidate changes R's keys only inside the window [--from, --gate) (seconds of
// R) and races from R's state at --from. Two planes across the track, through R's position and
// along its velocity at the gate frame and at gate + --horizon seconds, measure it:
//   - when the candidate crosses the gate plane at frame ta, its keys switch to R's keys from the
//     gate on (R[gate + f - ta]): the rest of R comes earlier by however much the window gained;
//   - it must then reach the horizon plane without a wall hit; the frames it crosses that plane
//     before R did (fractional) are its gain. A changed line that does not rejoin R's state at the
//     gate loses that time or hits a wall in the horizon, so the gain rewards rejoining as well.
// Search: hill climbing on the gain with race-opt's time-local mutations, kept inside the window
// (ties accepted, so the window keys drift), from snapshots of the current best inside the window.
// Each new best gain is raced on to the finish (window keys, then all of R's keys warped to the
// gate crossing); a finish with 0 collisions that beats the best full race is re-raced through
// env.step from GO and written, in race-opt's format, so race-opt and race_opt_panel.py continue
// from it.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/segment-search.mjs \
//     --seed runs/demo/ref.frames.json --from 36.0 --gate 41.5 --out runs/race-opt/seg --worker 0 --minutes 10
//
// Files in --out (one writer each): w<N>.json (best verified full race: score + frames, race-opt's
// worker format), w<N>.tsv (one row per verified full-race improvement, race-opt's columns),
// w<N>.seg.json (best window gain and its full-race outcome), w<N>.log.
// tools/run_segment_search.py starts the workers and merges w*.json like tools/run_race_opt.py.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openRace, toTracks, toSeq, makeMutator, firstDiff, lastDiff } from '../../tools/race-core.mjs';

const { values: opt } = parseArgs({ options: {
  seed: { type: 'string' }, out: { type: 'string' }, worker: { type: 'string', default: '0' },
  from: { type: 'string' }, gate: { type: 'string' }, horizon: { type: 'string', default: '4' },
  minutes: { type: 'string', default: '10' }, rng: { type: 'string' },
  slack: { type: 'string', default: '30' }, // frames a candidate may run behind R before it is dropped
  'restart-after': { type: 'string', default: '4000' }, // evaluations without a better gain: back to the best
  'self-test': { type: 'string', default: '6' },
  track: { type: 'string', default: 'village_R01' }, vehicle: { type: 'string', default: '1587' },
  laps: { type: 'string', default: '2' },
} });
if (!opt.seed || !opt.out || !opt.from || !opt.gate) throw new Error('usage: segment-search.mjs --seed <frames.json> --from <s> --gate <s> --out <dir>');
const WORKER = Number(opt.worker), SNAP = 16, SLACK = Number(opt.slack);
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
function writeAtomic(file, text) { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }

const { base, env, take, restore, raceStep, discover, step, legality, pastLine } =
  await openRace({ track: opt.track, vehicle: opt.vehicle, laps: opt.laps });
let rng = Number(opt.rng ?? WORKER + 1) >>> 0 || 1;
const { mutate, int } = makeMutator(() => ((rng = Math.imul(rng ^ rng >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 >>> 0) / 2 ** 32));

// ---------------------------------------------------------------- reference
const R = JSON.parse(fs.readFileSync(path.resolve(opt.seed), 'utf8'));
if (JSON.stringify(toSeq(toTracks(R), R.length)) !== JSON.stringify(R)) throw new Error('seed does not round-trip through key tracks');
const found = discover(R, int);
const RFRAMES = found.reference.frames;
if (!found.reference.finished || found.reference.collisions) throw new Error(`seed must finish with 0 collisions: ${JSON.stringify(found.reference)}`);
const FROM = Math.round(Number(opt.from) / 0.016), GATE = Math.round(Number(opt.gate) / 0.016);
const HORIZON = GATE + Math.round(Number(opt.horizon) / 0.016);
if (!(FROM > 0 && FROM < GATE && HORIZON < RFRAMES)) throw new Error(`need 0 < from < gate < gate + horizon < finish (${RFRAMES} f)`);

const v = base.vehicle;
/** A vertical plane through the kart's position, facing along its horizontal velocity. */
function planeHere(frame) {
  const vel = v.body.linearVelocity, n = Math.hypot(vel.x, vel.z);
  return { frame, x: v.body.position.x, z: v.body.position.z, nx: vel.x / n, nz: vel.z / n, progress: base.courseProgress() };
}
const past = pl => (v.body.position.x - pl.x) * pl.nx + (v.body.position.z - pl.z) * pl.nz;
// Race R once, the fast way: its state at FROM and the two planes.
env.reset(0);
let startSnap, gatePlane, horizonPlane;
for (let f = 0; f < HORIZON; f++) {
  if (f === FROM) startSnap = take();
  step(R[f]);
  if (f + 1 === GATE) gatePlane = planeHere(GATE);
}
horizonPlane = planeHere(HORIZON);
const NEAR = 40; // a plane counts only within this many metres of route progress (the other lap crosses it too)

// ---------------------------------------------------------------- evaluation
/**
 * Race candidate keys `seq` (R's length; only [FROM, GATE + SLACK) is read before the gate) from
 * snapshot `snap` at frame `s`. Returns { ta, tb, gain } or { reject, frame }. With `full`, races
 * on to the finish instead of stopping at the horizon plane: { finish, collisions, tie }.
 * Snapshots every SNAP frames before the gate go into `snaps` (Map frame -> snapshot); `converge`
 * ({ snaps, after, best }) ends the race at a snapshot after the last changed key that hashes like
 * the best's: from there it is the best's race.
 */
function race(seq, s, snap, { full = false, snaps = null, converge = null } = {}) {
  restore(snap);
  const check = legality();
  let ta = null, prevPast = null;
  for (let f = s; ; f++) {
    if (ta === null && snaps && f % SNAP === 0 && f > s) {
      const here = take(); snaps.set(f, here);
      if (converge && f > converge.after && f <= converge.best.ta && converge.snaps.get(f)?.hash === here.hash)
        return { ...converge.best.result, converged: true };
    }
    const keys = ta === null ? seq[f] : R[GATE + f - ta];
    if (!keys) return { reject: 'no-finish', frame: f };
    step(keys);
    const frame = f + 1;
    const illegal = check();
    if (illegal) return { reject: illegal, frame };
    if (v.runtime.resultCrashCount > 0) return { reject: 'collision', frame };
    if (ta === null) {
      if (Math.abs(base.courseProgress() - gatePlane.progress) < NEAR && past(gatePlane) >= 0) ta = frame;
      else if (frame > GATE + SLACK) return { reject: 'slower', frame };
      continue;
    }
    if (full) {
      if (base.done) return { ta, finish: frame, collisions: v.runtime.resultCrashCount, tie: pastLine(v.body.position) };
      continue;
    }
    const d = Math.abs(base.courseProgress() - horizonPlane.progress) < NEAR ? past(horizonPlane) : null;
    if (d !== null && d >= 0) {
      const tb = prevPast === null || prevPast >= 0 ? frame : frame - 1 + -prevPast / (d - prevPast);
      return { ta, tb, gain: HORIZON - tb };
    }
    prevPast = d;
    if (frame - ta > HORIZON - GATE + SLACK) return { reject: 'behind', frame };
  }
}
/** The keys a candidate races: its own before the gate crossing, then R's from the gate on. */
const splice = (seq, ta) => [...seq.slice(0, ta), ...R.slice(GATE)];

/** Best window: keys, tracks, result, snapshots inside the window. */
function build(seq) {
  const snaps = new Map([[FROM, startSnap]]);
  const result = race(seq, FROM, startSnap, { snaps });
  if (result.reject) return null;
  return { seq, tracks: toTracks(seq), result, ta: result.ta, snaps };
}
function evaluate(best, cand) {
  const t0 = firstDiff(best.seq, cand);
  let s = FROM;
  for (const f of best.snaps.keys()) if (f <= t0 && f <= best.ta && f > s) s = f;
  const snaps = new Map([...best.snaps].filter(([f]) => f <= s));
  const result = race(cand, s, best.snaps.get(s), { snaps, converge: { snaps: best.snaps, after: lastDiff(best.seq, cand), best } });
  return { result, snaps, simulated: (result.reject ? result.frame : result.converged ? best.ta : result.tb) - s };
}

let best = build(R.slice());
if (!best || best.ta !== GATE || best.result.gain !== 0) throw new Error(`R through its own planes: ${JSON.stringify(best?.result)} (want ta ${GATE}, gain 0)`);
const fullOf = b => race(b.seq, FROM, startSnap, { full: true });
const rFull = fullOf(best);
if (rFull.finish !== RFRAMES || rFull.collisions) throw new Error(`R raced on from FROM: ${JSON.stringify(rFull)} vs env.step ${RFRAMES} f`);

// Self-test: a candidate's spliced keys raced through env.step from GO give the fast path's result.
for (let i = 0, tries = 0; i < Number(opt['self-test']) && tries < 2000; tries++) {
  const { tracks } = mutate(best.tracks, R.length, FROM, GATE), cand = toSeq(tracks, R.length);
  const quick = evaluate(best, cand).result;
  if (quick.reject && i % 2 === 0) continue; // mostly finishers
  const full = race(cand, FROM, startSnap, { full: true });
  const ta = full.ta ?? quick.ta;
  if (!ta) { i++; continue; }
  const real = raceStep(splice(cand, ta));
  const ok = full.finish ? real.finished && real.frames === full.finish && real.collisions === 0 : !real.finished || real.collisions > 0;
  if (!ok) throw new Error(`self-test: env.step ${JSON.stringify(real)} vs fast ${JSON.stringify(full)}`);
  log(`self-test ${i}: window ${quick.reject ? quick.reject + ' @' + quick.frame : 'gain ' + quick.gain.toFixed(2)}; spliced race ${full.finish ? full.finish + ' f' : full.reject + ' @' + full.frame} matches env.step`);
  i++;
}

// ---------------------------------------------------------------- search
const score = (frames, tie) => ({ frames, collisions: 0, tie });
let bestFull = { score: score(RFRAMES, rFull.tie), frames: R };
function saveFull(extra) { writeAtomic(own('json'), JSON.stringify({ worker: WORKER, score: bestFull.score, seconds: seconds(), ...extra, frames: bestFull.frames })); }
if (!fs.existsSync(own('tsv')) || !fs.statSync(own('tsv')).size)
  fs.writeFileSync(own('tsv'), 'wall_time\tworker\telapsed_s\tevals\trace_s\tframes\tcollisions\ttie_m\tmutation\tfirst_changed_frame\n');
saveFull({ evals: 0 });
log(`worker ${WORKER} window ${FROM}..${GATE} f (${(FROM * 0.016).toFixed(2)}-${(GATE * 0.016).toFixed(2)} s), horizon ${HORIZON} f; R ${RFRAMES} f`);

let top = best, evals = 0, sinceBetter = 0, simulated = 0, fullChecks = 0;
const rejects = {}, gains = { better: 0, tie: 0, worse: 0 }, segLog = [];
function checkFull(b, desc) {
  fullChecks++;
  const full = race(b.seq, FROM, startSnap, { full: true });
  const row = { gain: +b.result.gain.toFixed(3), gateGain: GATE - b.ta, full: full.finish ?? null, fullReject: full.reject ?? null, at: full.frame ?? null, desc };
  segLog.push(row);
  if (full.finish && (full.finish < bestFull.score.frames || (full.finish === bestFull.score.frames && full.tie > bestFull.score.tie))) {
    const frames = splice(b.seq, b.ta).slice(0, full.finish), real = raceStep(frames);
    if (!real.finished || real.frames !== full.finish || real.collisions) { log(`VERIFY FAILED: env.step ${JSON.stringify(real)} vs fast ${full.finish} f`); return; }
    bestFull = { score: score(full.finish, full.tie), frames };
    saveFull({ evals, segment: row });
    fs.appendFileSync(own('tsv'), [new Date().toISOString(), WORKER, seconds().toFixed(0), evals, (full.finish * 0.016).toFixed(3),
      full.finish, 0, full.tie.toFixed(3), `segment ${FROM}..${GATE} ${desc}`, firstDiff(R, frames)].join('\t') + '\n');
    log(`FULL RACE ${(full.finish * 0.016).toFixed(3)} s (${full.finish} f, ${RFRAMES - full.finish} f faster) by window gain ${row.gain}`);
  }
}

const deadline = started + Number(opt.minutes) * 60e3;
let nextStatus = Date.now() + 60e3;
while (Date.now() < deadline) {
  const { tracks, desc } = mutate(best.tracks, R.length, FROM, GATE);
  const cand = toSeq(tracks, R.length);
  if (firstDiff(best.seq, cand) >= R.length) continue;
  const { result, snaps, simulated: n } = evaluate(best, cand);
  evals++; sinceBetter++; simulated += n;
  if (result.reject) { rejects[result.reject] = (rejects[result.reject] ?? 0) + 1; }
  else if (result.gain >= best.result.gain) {
    gains[result.gain > best.result.gain ? 'better' : 'tie']++;
    const next = { seq: cand, tracks, result, ta: result.ta, snaps };
    if (result.converged) next.ta = best.ta, next.result = best.result;
    if (next.result.gain > top.result.gain) {
      top = next; sinceBetter = 0;
      log(`gain ${next.result.gain.toFixed(3)} f (gate ${GATE - next.ta} f) by ${desc} after ${evals} evals`);
      checkFull(next, desc);
    }
    best = next;
  } else gains.worse++;
  if (sinceBetter >= Number(opt['restart-after'])) { best = top; sinceBetter = 0; }
  if (Date.now() >= nextStatus) {
    log(`status ${evals} evals ${(evals / seconds()).toFixed(1)}/s ${(simulated / Math.max(1, evals)).toFixed(0)} f/eval ` +
      `${(simulated / seconds()).toFixed(0)} f/s finished ${JSON.stringify(gains)} rejects ${JSON.stringify(rejects)} ` +
      `top gain ${top.result.gain.toFixed(3)} full best ${bestFull.score.frames} f (${fullChecks} full checks)`);
    writeAtomic(own('seg.json'), JSON.stringify({ worker: WORKER, from: FROM, gate: GATE, horizon: HORIZON, top: { gain: top.result.gain, ta: top.ta }, checks: segLog.slice(-50) }));
    nextStatus = Date.now() + 60e3;
  }
}
const summary = { worker: WORKER, evals, seconds: Math.round(seconds()), evalsPerSecond: +(evals / seconds()).toFixed(1),
  framesPerEval: Math.round(simulated / Math.max(1, evals)), gains, rejects, topGain: top.result.gain, topGateGain: GATE - top.ta,
  fullChecks, bestFull: bestFull.score };
writeAtomic(own('seg.json'), JSON.stringify({ worker: WORKER, from: FROM, gate: GATE, horizon: HORIZON, summary, checks: segLog.slice(-50), topFrames: top.seq.slice(FROM, GATE + SLACK) }));
saveFull({ evals, summary });
log(`done ${JSON.stringify(summary)}`);
process.exit(0);
