// Remove the wall hits of one race (owner 2026-12-07 night: the best desert race, 113.536 s, touches the wall of corner B once a lap; this
// map and this run only; every kt model so far takes that corner off the wall: it lifts, hits at about 170 km/h and leaves at 77).
// Each round works on the race's first wall hit, in three steps:
//   A corner   a beam search for a clean line (--workers child processes, each its own block length and starting frame): from a frame
//              before the hit, keys are held in blocks of 6-10 frames (steer, throttle, drift, brake, nitro: 20 choices a block); a line ends when it
//              touches a wall or is illegal; at every depth the lines are grouped by position, direction, heading and speed, the one
//              furthest along the route kept per group, and --beam groups go on (half the furthest, half spread over the rest, so slow
//              lines that can still make the corner survive). A line that crosses the checkpoint gate after the corner is a candidate;
//              the best is the earliest at the gate, less --nitro seconds per nitro slot in stock there.
//   B drive on the AI that drove the race (--policy) drives on from the gate, its argmax and --drives drawn drives, each a whole race; the
//              pick is the legal finisher with the smallest finish frame + 20 frames per wall hit it still has.
//   C polish   the TAS repo's checkpoint pass (tas-advance.mjs) with the picked race as its starting race and the corner's sections (--pad each
//              side of the hit) wall-free: first --corner-rounds passes over the corner's own segment (the beam's line is clean but coarse and
//              about 1.4 s late at the gate; the first 8 minutes of search took 0.86 s of that back), then one pass over the segments up to
//              the next hit's corner (or the finish).
// Rounds end when no hit is left or --rounds is used up. Every kept race replays from GO.
// Result: fixed-<ms>.frames.json when the race has fewer hits and finishes at most --slack frames (0.5 s) after the starting race,
// alt-<ms>.frames.json when it has fewer hits but is slower. <dir>/DONE holds the summary.
// What did not work (2026-12-08): tas-segment-pass --wall-free, 12 steps, nothing kept (the starting keys are exempt from wallFree, and the pass
// returns to them when the changed race is behind at a later gate); the AI driving on from 2-8 s before the hit, 120 drawn drives, all hit;
// the TAS search's edge moves from the wall line with the wall line's score set back 2 s, 2000 candidates, 85% hit and the rest fell behind;
// three random blocks of held keys and then the AI, 2000 lines, all hit (the AI steers back to the wall).
// Runs at below-normal priority (the training keeps the cores).
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/wall-fix.mjs
//       --inputs runs/demo/kt-desert-113536.frames.json --policy <kart-train-v1 policy of the model that drove it> --dir runs/wall-fix
//       [--seconds 900: step A's limit] [--beam 300] [--corner-rounds 3] [--corner-polish 300: seconds a corner pass] [--polish 90: seconds per later segment; 0 skips step C]
//       [--drives 24] [--workers 3] [--rounds 4]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
const { values: a } = parseArgs({ options: {
  inputs: { type: 'string' }, policy: { type: 'string' }, dir: { type: 'string', default: 'runs/wall-fix' }, seconds: { type: 'string', default: '900' },
  beam: { type: 'string', default: '300' }, polish: { type: 'string', default: '90' }, 'corner-polish': { type: 'string', default: '300' }, 'corner-rounds': { type: 'string', default: '3' }, drives: { type: 'string', default: '24' }, workers: { type: 'string', default: '3' },
  rounds: { type: 'string', default: '4' }, pad: { type: 'string', default: '4' }, nitro: { type: 'string', default: '0.5' },
  late: { type: 'string', default: '150' },  // frames (2.4 s) a clean line may reach the gate after the wall line
  slack: { type: 'string', default: '31' },  // frames a kept race may finish after the starting race
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, child: { type: 'string' },
} });
const load = name => import(pathToFileURL(path.resolve('tools', name)).href);
const race = { track: a.track, vehicle: Number(a.vehicle), laps: 2 };

if (a.child) {  // step A, one beam search: { inputs, from, block, beam, gate, limit, nitro, seconds, out }
  const job = JSON.parse(fs.readFileSync(a.child, 'utf8'));
  const { TasSession } = await load('tas-session.mjs');
  const { gatesCrossed, routeNext } = await load('tas-gates.mjs');
  const keys = JSON.parse(fs.readFileSync(job.inputs, 'utf8'));
  const session = await TasSession.create({ ...race, inputs: keys, snapEvery: 120 });
  const { take, restore, step, legality, world, base } = session.race, next = routeNext(world);
  const ACTIONS = [];  // [steer, up, drift, nitro, exceed, down] held for one block; both steer keys only with drift (the counter-steer of a drift)
  for (const up of [1, 0]) for (const drift of [0, 1]) for (const steer of drift ? [0, 1, 2, 3] : [0, 1, 2]) ACTIONS.push([steer, up, drift, 0, 0, 0]);
  for (const steer of [0, 1, 2]) ACTIONS.push([steer, 0, 0, 0, 0, 1], [steer, 1, 0, 1, 0, 0]);  // brake; nitro
  let snap = 0;
  for (const f of session.snaps.keys()) if (f <= job.from && f > snap) snap = f;
  restore(session.snaps.get(snap));
  for (let f = snap; f < job.from; f++) step(keys[f]);
  const crashes = base.vehicle.runtime.resultCrashCount, started = Date.now(), finished = [];
  let beam = [{ snap: take(), parent: null, action: null, section: world.getRouteState(base.vehicle).section }], depth = 0, steps = 0;
  /** `node`'s state after one block of `action`: null (wall or illegal), { cross } (it crossed the gate) or { group, progress, section, kmh }. */
  const advance = (node, action) => {
    restore(node.snap);
    const check = legality(), v = base.vehicle, pos = v.body.position;
    let section = node.section, px = pos.x, pz = pos.z;
    for (let i = 0; i < job.block; i++) {
      px = pos.x; pz = pos.z;
      step(action); steps++;
      if (check() || v.runtime.resultCrashCount > crashes) return null;
      const now = world.getRouteState(v).section;
      if (now === section) continue;
      if (gatesCrossed(next, section, now).includes(job.gate)) {
        const nitro = v.timeAttackSpeedSlots().filter(s => s >= 0).length + v.runtime.committedGauge / v.tuning.driftMaxGauge;
        return { cross: job.from + depth * job.block + i + 1, frames: i + 1, kmh: v.displaySpeedKmh(), nitro };
      }
      section = now;
    }
    const kmh = v.displaySpeedKmh(), right = v.body.right;
    return { section, kmh, progress: base.courseProgress(), group: [Math.round(pos.x / 2), Math.round(pos.z / 2), Math.round(Math.atan2(pos.z - pz, pos.x - px) / 0.3),
      Math.round(Math.atan2(right.z, right.x) / 0.35), Math.round(kmh / 20)].join() };
  };
  const line = (node, action, frames) => {  // the keys from job.from to this block
    const blocks = [Array.from({ length: frames }, () => action)];
    for (let n = node; n.parent; n = n.parent) blocks.push(Array.from({ length: job.block }, () => n.action));
    return blocks.reverse().flat();
  };
  for (; beam.length && job.from + depth * job.block < job.limit && Date.now() - started < job.seconds * 1000; depth++) {
    if (finished.length && job.from + depth * job.block > Math.min(...finished.map(x => x.cross)) + 32) break;  // later crossings cannot win
    const groups = new Map();
    for (const node of beam) for (const action of ACTIONS) {
      const r = advance(node, action);
      if (!r) continue;
      if (r.cross) { finished.push({ ...r, cost: r.cross - job.nitro / 0.016 * r.nitro, keys: [...keys.slice(0, job.from), ...line(node, action, r.frames)] }); continue; }
      const old = groups.get(r.group);
      if (!old || r.progress > old.progress) groups.set(r.group, { ...r, parent: node, action });
    }
    const all = [...groups.values()].sort((p, q) => q.progress - p.progress), half = job.beam >> 1;
    const keep = all.length <= job.beam ? all : [...all.slice(0, half), ...Array.from({ length: half }, (_, i) => all[half + Math.floor(i * (all.length - half) / half)])];
    const nextBeam = keep.map(c => { advance(c.parent, c.action); return { snap: take(), parent: c.parent, action: c.action, section: c.section }; });
    for (const node of beam) node.snap = null;  // the parents stay only as the chain of actions
    beam = nextBeam;
    const speeds = keep.map(c => c.kmh);
    process.stdout.write(`depth ${depth} frame ${job.from + (depth + 1) * job.block}: ${groups.size} groups, kept ${keep.length}, ${Math.round(Math.min(...speeds, Infinity))}-${Math.round(Math.max(...speeds, -Infinity))} km/h, section ${keep[0]?.section ?? '-'}-${keep.at(-1)?.section ?? '-'}, crossed ${finished.length}, ${steps} steps, ${Math.round((Date.now() - started) / 1000)} s, ${Math.round(process.memoryUsage().rss / 1e6)} MB\n`);
  }
  finished.sort((p, q) => p.cost - q.cost);
  fs.writeFileSync(job.out, JSON.stringify({ found: finished.length > 0, ...finished[0], crossed: finished.length, depth, lastFrame: job.from + depth * job.block, steps, seconds: Math.round((Date.now() - started) / 1000) }));
  process.exit(0);
}

const { TasSession, trackMap } = await load('tas-session.mjs');
const { startAdvance, checkpointCuts } = await load('tas-advance.mjs');
const { openSearchWorker } = await load('tas-bruteforce.mjs');
fs.mkdirSync(a.dir, { recursive: true });
const logFile = path.join(a.dir, 'wall-fix.log');
const say = line => { const s = `${new Date().toTimeString().slice(0, 8)} ${line}`; fs.appendFileSync(logFile, `${s}\n`); process.stdout.write(`${s}\n`); };
const seconds = f => (f * 0.016).toFixed(3);
const HIT_COST = 20;  // frames one remaining wall hit counts for when ranking the AI's drives
const SEARCHES = [{ block: 8, lead: 110 }, { block: 6, lead: 80 }, { block: 10, lead: 140 }, { block: 8, lead: 60 }];  // step A's children: block length, frames before the hit
const policy = path.resolve(a.policy), pad = Number(a.pad), workers = Number(a.workers), nitroValue = Number(a.nitro);

const start = JSON.parse(fs.readFileSync(a.inputs, 'utf8'));
const checkpoints = trackMap((await TasSession.create({ ...race, inputs: start, snapEvery: 600 })).race.world).checkpoints.gates;

/** Search workers (analyze, drive, verify) opened on `inputs` for the time of `use`: each holds a race of about 0.9 GB. */
async function withPool(inputs, use) {
  const pool = Array.from({ length: workers }, () => openSearchWorker({ ...race, inputs }));
  try { await Promise.all(pool.map(w => w.opened)); return await use(pool); } finally { for (const w of pool) w.close(); }
}
const hitsOf = an => {
  const c = an.cols, hits = [];
  for (let f = 1; f <= an.finishFrame; f++) if (c.collisions[f] > c.collisions[f - 1]) hits.push({ frame: f, section: c.section[f], kmh: Math.round(c.kmh[f - 1]) });
  return hits;
};
/** [first frame, last frame] of every visit of sections lo..hi (two frames in the range less than 120 frames apart are one visit). */
const visitsOf = (an, lo, hi) => {
  const sec = an.cols.section, visits = [];
  for (let f = 0; f <= an.finishFrame; f++) {
    if (sec[f] < lo || sec[f] > hi) continue;
    if (visits.length && f - visits.at(-1)[1] < 120) visits.at(-1)[1] = f; else visits.push([f, f]);
  }
  return visits;
};
/** A race as this tool handles it, or null when the keys do not finish legally. */
async function read(worker, inputs) {
  const an = await worker.analyze(inputs);
  if (an.type === 'error' || an.finishFrame === null || an.illegal) return null;
  return { inputs: inputs.slice(0, an.finishFrame), an, finish: an.finishFrame, hits: hitsOf(an), cuts: checkpointCuts(an, checkpoints) };
}
const describe = r => `${seconds(r.finish)} s, ${r.hits.length} wall hits${r.hits.map(h => ` [${seconds(h.frame)} s section ${h.section} ${h.kmh} km/h]`).join('')}`;
/** The corner of hit `h` of race `r`: its sections, which visit of them the hit is, the checkpoint cuts around it. */
const cornerOf = (r, h) => {
  const lo = Math.max(0, h.section - pad), hi = h.section + pad;
  return { lo, hi, hit: h.frame, visit: visitsOf(r.an, lo, hi).findIndex(([b, e]) => h.frame >= b && h.frame <= e),
    before: r.cuts.filter(c => c.frame <= h.frame - 120).at(-1) ?? { frame: 0 }, after: r.cuts.find(c => c.frame >= h.frame + 30) };
};
const fixed = [];  // the corners of the rounds so far: later rounds keep them wall-free too
const clean = (r, corner) => [...fixed, corner].every(c => { const v = visitsOf(r.an, c.lo, c.hi)[c.visit]; return !!v && !r.hits.some(x => x.frame >= v[0] && x.frame <= v[1]); });

/** Step A: every search's best clean line to the gate after the corner ({ cross, keys, ... }), the best first. */
async function searchCorner(now, corner, tag) {
  const inputs = path.join(a.dir, `${tag}.in.frames.json`), keys = JSON.stringify(now.inputs);
  const sameRace = fs.existsSync(inputs) && fs.readFileSync(inputs, 'utf8') === keys;  // a run in the same folder again: a search of the same race with the same job is not repeated
  fs.writeFileSync(inputs, keys);
  const results = await Promise.all(SEARCHES.slice(0, workers).map((s, i) => new Promise(resolve => {
    const file = path.join(a.dir, `${tag}-search${i}`);
    const job = JSON.stringify({ inputs, out: `${file}.out.json`, from: Math.max(0, corner.hit - s.lead), block: s.block, beam: Number(a.beam),
      gate: corner.after.gate, limit: corner.after.frame + Number(a.late), nitro: nitroValue, seconds: Number(a.seconds) });
    if (sameRace && fs.existsSync(`${file}.out.json`) && fs.readFileSync(`${file}.job.json`, 'utf8') === job) return resolve(JSON.parse(fs.readFileSync(`${file}.out.json`, 'utf8')));
    fs.writeFileSync(`${file}.job.json`, job);
    const log = fs.openSync(`${file}.log`, 'w');
    spawn(process.execPath, ['--import', './external/KartSim/kart-ai-lab/src/bootstrap.mjs', fileURLToPath(import.meta.url), '--child', `${file}.job.json`],
      { stdio: ['ignore', log, log], windowsHide: true }).on('exit', () => {
      fs.closeSync(log);
      try { resolve(JSON.parse(fs.readFileSync(`${file}.out.json`, 'utf8'))); } catch { resolve(null); }
    });
  })));
  results.forEach((r, i) => say(`  A search ${i} (blocks of ${SEARCHES[i].block} from ${SEARCHES[i].lead} frames before the hit): ${!r ? 'failed' : `${r.steps} steps in ${r.seconds} s, ${r.found
    ? `${r.crossed} clean lines, the best at the gate ${seconds(r.cross - corner.after.frame)} s after the wall line, ${Math.round(r.kmh)} km/h, nitro ${r.nitro.toFixed(2)}` : `no clean line (the last ones ended by frame ${r.lastFrame})`}`}`));
  return results.filter(r => r?.found).sort((p, q) => p.cost - q.cost);
}

/**
 * Step B: the AI drives on from the gate of each clean line; the best whole race that keeps the corner wall-free, or null.
 * The workers open on the whole race `now` (a worker finds what a race can change from the keys it opens on, and keys that end at the gate never finish).
 */
const driveOn = (now, lines, corner, round) => withPool(now.inputs, async pool => {
  const seeds = [null, ...Array.from({ length: Number(a.drives) }, (_, i) => (round * 100003 + i + 1) >>> 0)], races = [], ends = {};
  const jobs = lines.flatMap(line => seeds.map(seed => ({ line, seed })));
  let next = 0;
  await Promise.all(pool.map(async w => {
    while (next < jobs.length) {
      const { line, seed } = jobs[next++];
      const d = await w.drive(line.keys, line.cross, policy, seed);
      if (d.type === 'error') throw new Error(d.message);
      const r = await read(w, d.inputs), end = !r ? `no legal finish (${d.reason})` : clean(r, corner) ? 'clean' : 'wall in the corner';
      ends[end] = (ends[end] ?? 0) + 1;
      if (end === 'clean') races.push(r);
    }
  }));
  say(`  B ${jobs.length} drives from the gate of ${lines.length} clean lines: ${JSON.stringify(ends)}${races.length ? `, finish ${seconds(Math.min(...races.map(r => r.finish)))}-${seconds(Math.max(...races.map(r => r.finish)))} s` : ''}`);
  if (!races.length) return null;
  const pick = races.reduce((p, r) => (r.finish + HIT_COST * r.hits.length < p.finish + HIT_COST * p.hits.length ? r : p));
  const check = await pool[0].verify(pick.inputs);
  return check.finished && check.frames === pick.finish && check.collisions === pick.hits.length ? pick : null;
});

/** One checkpoint pass (tas-advance.mjs) on race `r` with the corner's sections wall-free: { report, stitched (the keys after the last segment) }. */
async function pass(r, corner, label, params) {
  let stitched = null;
  const report = await startAdvance({ ...race, inputs: r.inputs, params: { plan: 'checkpoints', checkpoints, workers, nitroValue, wallFree: [...fixed, corner].map(c => [c.lo, c.hi]), policy, aiSamples: 12, ...params } }, m => {
    if (m.type !== 'window') return;
    stitched = m.inputs && !m.back && m.gainSeconds > 0 ? m.inputs : null;
    say(`  ${label} segment ${m.segment} ${m.from}-${m.to}: gate ${m.gainSeconds?.toFixed(3) ?? '-'} s, lead ${m.lead?.toFixed(3) ?? '-'}${m.back ? ' back' : ''}, finish ${m.finishFrame ?? '-'}${m.error ? `, ${m.error}` : ''}`);
  }).done;
  return { report, stitched };
}
/** `keys` as a race when it finishes legally, replays from GO and keeps the corner wall-free; else null. The workers open on the whole race `r`. */
const accept = async (keys, r, corner) => {
  const p = await withPool(r.inputs, async pool => {
    const p = await read(pool[0], keys), check = p && await pool[0].verify(p.inputs);
    return check?.finished && check.frames === p.finish && check.collisions === p.hits.length ? p : null;
  });
  return p && clean(p, corner) ? p : null;
};
const worth = r => r.finish + HIT_COST * r.hits.length;  // how the AI's whole races are ranked

/**
 * Step C on race `r`. C1: --corner-rounds passes over the corner's own checkpoint segments, each from the last one's keys: what counts is the time
 * at the gate after the corner, so a pass's keys are kept when it gains there (the AI drives the rest again, the finish may move either way).
 * C2: one pass over the segments from that gate to the next hit's corner (or the finish); it returns its fastest whole race, never later than its start.
 */
async function polish(r, corner, round) {
  const first = r.cuts.findIndex(c => c.frame === corner.before.frame) + 1;  // the checkpoint segment that starts at the gate before the corner
  const span = r.cuts.findIndex(c => c.frame > corner.hit && c.gate === corner.after.gate) + 1 - first;  // segments up to the gate after it
  for (let k = 1; k <= Number(a['corner-rounds']); k++) {
    const { stitched } = await pass(r, corner, `C1.${k}`, { seconds: Number(a['corner-polish']), seed: round * 10 + k, from: corner.before.frame, maxWindows: Math.max(1, span) });
    const p = stitched && await accept(stitched, r, corner);
    if (!p) { say(`  C1.${k}: ${stitched ? 'the pass leaves the corner unclean or does not replay' : 'no gain at the gate'}`); continue; }
    r = p;
    say(`  C1.${k}: ${describe(r)}`);
  }
  const gate = () => r.cuts[first + Math.max(1, span) - 1]?.frame;  // where race `r` crosses the gate after the corner
  if (gate() === undefined) return r;
  const again = await driveOn(r, [{ keys: r.inputs, cross: gate() }], corner, round + 50);  // the passes took the first drive to the next gate: draw the rest of the race again
  if (again && worth(again) < worth(r)) r = again;
  say(`  C1 with the rest drawn again: ${describe(r)}`);
  // stop before the corner of the next hit that has a gate of its own after this one: a later round works on it. A hit the AI makes right after this
  // corner (from the clean line's exit it hit section 129 in every drive) is inside the pass, whose search may drive past it.
  const next = r.hits.map(h => cornerOf(r, h).before.frame).find(f => f > gate());
  const { report } = await pass(r, corner, 'C2', { seconds: Number(a.polish), seed: round, from: gate(), ...(next !== undefined ? { to: next } : {}) });
  if (report.error || !report.verify?.match) { say(`  C2 failed: ${report.error ?? 'the race does not replay from GO'}`); return r; }
  const p = await accept(report.inputs, r, corner);
  if (!p || worth(p) > worth(r)) { say(`  C2 not kept${p ? `: ${describe(p)}` : ''}`); return r; }
  return p;
}

let now = await withPool(start, pool => read(pool[0], start));
if (!now) throw new Error('the starting race does not finish legally');
const first = now;
say(`start ${a.inputs}: ${describe(now)}; policy ${policy}`);
let rounds = 0;
for (let round = 1; round <= Number(a.rounds) && now.hits.length; round++, rounds++) {
  const h = now.hits[0], corner = cornerOf(now, h), tag = `round${round}`;
  if (!corner.after) { say(`round ${round}: the hit at ${seconds(h.frame)} s has no checkpoint gate after it`); break; }
  say(`round ${round}: hit at ${seconds(h.frame)} s section ${h.section}; gates at ${corner.before.frame} and ${corner.after.frame}, wall-free sections ${corner.lo}-${corner.hi}`);
  const lines = await searchCorner(now, corner, tag);
  if (!lines.length) break;  // the search has no random part: another round would find the same
  const driven = await driveOn(now, lines, corner, round);
  if (!driven) { say(`round ${round}: no drive finishes from the clean corner`); break; }
  say(`round ${round} B: ${describe(driven)}`);
  fs.writeFileSync(path.join(a.dir, `${tag}-b.frames.json`), JSON.stringify(driven.inputs));
  now = Number(a.polish) > 0 ? await polish(driven, corner, round) : driven;
  fixed.push(corner);
  say(`round ${round} C: ${describe(now)}`);
  fs.writeFileSync(path.join(a.dir, `${tag}-c.frames.json`), JSON.stringify(now.inputs));
}
const improved = now.hits.length < first.hits.length, kept = improved && now.finish <= first.finish + Number(a.slack);
if (improved) fs.writeFileSync(path.join(a.dir, `${kept ? 'fixed' : 'alt'}-${now.finish * 16}.frames.json`), JSON.stringify(now.inputs));
const summary = [`start: ${describe(first)}`, `result: ${kept ? describe(now) : 'no race with fewer wall hits that is not slower'}`,
  `alternative (fewer hits, slower): ${improved && !kept ? describe(now) : 'none'}`, `rounds ${rounds}`].join('\n');
say(summary.replace(/\n/g, ' | '));
fs.writeFileSync(path.join(a.dir, 'DONE'), `${summary}\n`);
process.exit(0);
