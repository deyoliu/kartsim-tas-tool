// Moving obstacles in the tool's Node physics (issue #26, tools/moving-obstacles.mjs) and the evidence that they run as the official trainer
// runs them. From external/KartSim/kart-ai-lab, with its bootstrap:
//   node --import ./src/bootstrap.mjs ../../../tools/tas-obstacles.mjs <command> ...
//
// list --track a,b,...   per track: does the tool open it, its obstacles (collision triangles, velFactor, press mode), and how close each
//     comes to the route over 20 s with the kart parked at the start: the gap is the distance from the obstacle's centre to the nearest
//     route frame minus its radius, so 0 or less means it reaches the road's centre line.
// dump --track X (--keys F.frames.json | --guide | --follow | --aim F | --random S) [--frames 3000] [--no-obstacles] [--save-keys F] --out F.jsonl
//     one JSON line per frame from GO (frame -1 is GO itself): keys, kart position and velocity, route section, a hash and count of the
//     obstacle triangles the animators hold, and the triangle count of the ObstacleSurface the kart collides with; the last line also counts
//     race-core legality rejects. --guide drives the route follower of tools/tas-finish-driver.mjs (env.step, so it stops where env.step
//     ends the episode) and replays its keys; --follow is a simpler follower that never stops, --aim F the same steering into the obstacles until frame F
//     ahead (keys that hit them). OBST_FULL=A-B adds each animator's clock, centre, radius and first triangle to frames A..B.
//     --no-obstacles runs the same keys without obstacles: where it leaves the obstacle run is where an obstacle touched the kart.
//     training/tools/kt-obstacle-dump.ts writes the same lines from the trainer's own KartEnv.
// diff A.jsonl B.jsonl   the first frame where the kart position or velocity, the obstacle hash or the surface differ (exact: both sides are
//     the same float operations, so anything but bit equality is a bug), and how many frames were compared.
// legal --track X (--keys F | ...) [--frames 3000]   race-core legality over the keys (rejects by reason, frames in contact with an obstacle, which surface
//     blocks the first reject's ray; --cut F: no obstacles from frame F on) and the controls: a teleport and a pass through a static wall are still rejected.
// restore --track X --keys F --at A --to B [--detour 200]   race-core snapshot at A; run the keys to B; restore; run --detour frames of other
//     keys; restore again; run the keys to B. Every frame's kart, obstacle hash and surface, and the whole race-core state hash every 25
//     frames and at B, must equal the straight run.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { obstacleHash } from './tas-obstacle-hash.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { values: opt, positionals } = parseArgs({ allowPositionals: true, options: {
  track: { type: 'string' }, keys: { type: 'string' }, guide: { type: 'boolean' }, follow: { type: 'boolean' }, aim: { type: 'string' }, random: { type: 'string' }, frames: { type: 'string', default: '3000' },
  'no-obstacles': { type: 'boolean' }, 'save-keys': { type: 'string' }, out: { type: 'string' }, at: { type: 'string' }, to: { type: 'string' },
  detour: { type: 'string', default: '200' }, cut: { type: 'string' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
} });
const say = line => process.stdout.write(`${line}\n`);
const [command, ...rest] = positionals;

function randomKeys(seed, frames) { // kart-core/tools/race-dump.mjs randomKeys
  let s = seed >>> 0;
  const rnd = n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
  const out = [];
  while (out.length < frames) {
    const a = [rnd(4), rnd(5) ? 1 : rnd(3), rnd(3), rnd(3), rnd(3), rnd(6) ? 0 : 1];
    for (let k = 2 + rnd(16); k > 0; k--) out.push(a);
  }
  return out.slice(0, frames);
}

async function open() {
  const { openRace } = await import('./race-core.mjs');
  return openRace({ track: opt.track, vehicle: Number(opt.vehicle), laps: Number(opt.laps) });
}

async function keysFor(race, frames) {
  let keys;
  if (opt.keys) keys = (j => Array.isArray(j) ? j : j.frames ?? j.inputs)(JSON.parse(fs.readFileSync(path.resolve(root, opt.keys), 'utf8')));
  else if (opt.random !== undefined) keys = randomKeys(Number(opt.random), frames);
  else if (opt.follow || opt.aim) keys = follow(race, frames, opt.aim ? Number(opt.aim) : 0);
  else if (opt.guide) {
    const { guideDrive, guideVariants } = await import('./tas-finish-driver.mjs');
    keys = guideDrive(race, guideVariants()[0], frames).keys;
  } else throw new Error('give --keys, --guide or --random');
  keys = keys.slice(0, frames).map(k => { const a = [...k]; while (a.length < 6) a.push(0); return a; });
  if (opt['save-keys']) fs.writeFileSync(path.resolve(opt['save-keys']), JSON.stringify(keys));
  return keys;
}

/**
 * A route follower that never stops (race-core step, no env.step termination), one decision per 4 frames: steer toward the route
 * point 8, 20 or 40 m ahead by speed (kart-ai-lab observe: from [8] (lateral, forward) pairs; positive lateral is the left key), throttle,
 * brake when far off, coast above CAP m/s (slow, so it rarely leaves the road). Below 2 m/s it lets go of the keys for one decision in
 * eight, so the trainer never sees the throttle held at a standstill for 2 s (its stall rescue, which the tool does not have). With aim,
 * until frame aim, an obstacle whose centre is 5-80 m ahead and within 30 m to the side is the target instead.
 */
const CAP = 20;
function follow(race, frames, aim) {
  const { env, base } = race, keys = [];
  env.reset(0);
  for (let decision = 0; keys.length < frames; decision++) {
    const obs = base.observe(), speed = obs[0] * 100, point = speed < 18 ? 0 : speed < 45 ? 1 : 2;
    let angle = Math.atan2(obs[8 + 2 * point], obs[9 + 2 * point]);
    if (keys.length < aim && env.obstacles) {
      const body = base.vehicle.body, at = body.position;
      const ahead = env.obstacles.animators.map(a => {
        const c = a.registrationCenter(), d = { x: c.x - at.x, z: c.z - at.z };
        return { side: d.x * body.right.x + d.z * body.right.z, fwd: d.x * body.forward.x + d.z * body.forward.z };
      }).filter(t => t.fwd > 5 && t.fwd < 80 && Math.abs(t.side) < 30).sort((x, y) => x.fwd - y.fwd)[0];
      if (ahead) angle = Math.atan2(ahead.side, ahead.fwd);
    }
    const steer = Math.abs(angle) < 0.045 ? 0 : angle > 0 ? 1 : 2, slow = Math.abs(angle) > 0.7 && speed > 12;
    const idle = speed < 2 && decision % 8 === 7;
    const key = idle ? [steer, 0, 0, 0, 0, 0] : [steer, slow || speed > CAP ? 0 : 1, 0, 0, 0, slow ? 1 : 0];
    for (let i = 0; i < 4 && keys.length < frames; i++) { race.step(key); keys.push(key); }
  }
  return keys;
}

const xyz = p => [p.x, p.y, p.z];
/** One frame's line: the same fields training/tools/kt-obstacle-dump.ts writes. */
function line(race, f, keys) {
  const { env, base } = race, v = base.vehicle, triangles = env.obstacles?.triangles() ?? [];
  return { f, ...(keys ? { k: keys } : {}), p: xyz(v.body.position), v: xyz(v.body.linearVelocity), sec: base.world.getRouteState(v).section,
    o: obstacleHash(triangles), n: triangles.length, s: base.world.obstacleSurface?.triangles?.length ?? 0,
    ...(inFull(f) ? { x: animatorDetail(base.world.data.obstacleAnimators, base.world) } : {}) };
}
const [fullFrom, fullTo] = (process.env.OBST_FULL ?? '').split(/(?<=[0-9])-/).map(Number); // A may be negative: -1 is GO
const inFull = f => f >= fullFrom && f <= fullTo;
/** OBST_FULL=A-B adds each animator's clock, centre, radius and first triangle to frames A..B (both sides write the same). */
const animatorDetail = (animators, world) => (animators ?? []).map(a => {
  const matrices = node => [Array.from(world.obstacleClientWorldElements(node) ?? []), ...(node.children ?? []).flatMap(matrices)]; // as tas/src/game/driver.ts verify
  return [a.lastUpdateMs, a.center, a.radius, a.currentTriangles.length, a.currentTriangles[0]?.a, a.currentTriangles[0]?.motion, matrices(a.renderRoot)];
});

async function list() {
  for (const id of opt.track.split(',')) {
    let race;
    try { opt.track = id; race = await open(); } catch (e) { say(`${id}: does not open: ${e.message}`); continue; }
    const { env, base } = race, obstacles = env.obstacles;
    if (!obstacles) { say(`${id}: opens, no moving obstacles the trainer simulates`); continue; }
    const route = base.world.sections.flatMap((s, k) => s.frames.map(f => ({ ...f.position, k })));
    const dist = (p, c) => Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z);
    const near = c => Math.min(...route.map(p => dist(p, c)));
    const sectionAt = c => route.reduce((best, p) => dist(p, c) < dist(best, c) ? p : best).k;
    env.reset(0);
    const gap = obstacles.animators.map(() => Infinity), travel = obstacles.animators.map(() => [Infinity, -Infinity]);
    const first = obstacles.animators.map(a => ({ ...a.registrationCenter() }));
    for (let f = 0; f < 1250; f++) {
      race.step([0, 0, 0, 0, 0, 0]);
      if (f % 10) continue;
      obstacles.animators.forEach((a, i) => {
        const c = a.registrationCenter(), moved = Math.hypot(c.x - first[i].x, c.y - first[i].y, c.z - first[i].z);
        gap[i] = Math.min(gap[i], near(c) - a.modelRadius());
        travel[i] = [Math.min(travel[i][0], moved), Math.max(travel[i][1], moved)];
      });
    }
    say(`${id}: ${obstacles.animators.length} obstacles, ${obstacles.triangles().length} triangles`);
    obstacles.animators.forEach((a, i) => say(`  #${i} ${a.renderRoot.name}: ${a.bindings.length} triangles, velFactor ${a.velFactor}, press ${a.pressMode ?? '-'}, `
      + `gap to route ${gap[i].toFixed(1)} m near section ${sectionAt(a.registrationCenter())} of ${base.world.sections.length}, centre moves ${travel[i][0].toFixed(1)}..${travel[i][1].toFixed(1)} m`));
  }
}

async function dump() {
  const frames = Number(opt.frames), race = await open(), { env, base } = race;
  const keys = await keysFor(race, frames);
  if (opt['no-obstacles']) env.obstacles = null;
  env.reset(0);
  const check = race.legality(), lines = [];
  let rejects = 0, firstReject = null;
  lines.push({ track: opt.track, vehicle: Number(opt.vehicle), laps: Number(opt.laps), side: 'tool', obstacles: env.obstacles?.animators.length ?? 0, frames: keys.length });
  lines.push(line(race, -1));
  let f = 0;
  for (; f < keys.length && !base.done; f++) {
    race.step(keys[f]);
    const why = check();
    if (why) { rejects++; firstReject ??= `${why} @${f}`; }
    lines.push(line(race, f, keys[f]));
  }
  lines.push({ end: { frames: f, done: base.done, reason: base.reason, legalityRejects: rejects, firstReject } });
  fs.writeFileSync(path.resolve(opt.out), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  say(`${opt.track}: ${f} frames, obstacles ${env.obstacles ? 'on' : 'off'}, legality rejects ${rejects}${firstReject ? ` (first ${firstReject})` : ''} -> ${opt.out}`);
}

function diff() {
  const read = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.f !== undefined);
  const [a, b] = rest.map(read), n = Math.min(a.length, b.length);
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const first = { kart: null, obstacles: null, surface: null, keys: null };
  let gap = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    if (x.f !== y.f) throw new Error(`line ${i}: frame ${x.f} vs ${y.f}`);
    if (first.keys === null && x.k && y.k && !same(x.k, y.k)) first.keys = x.f;
    if (first.kart === null && !(same(x.p, y.p) && same(x.v, y.v))) first.kart = x.f;
    if (first.obstacles === null && (x.o !== y.o || x.n !== y.n)) first.obstacles = x.f;
    if (first.surface === null && x.s !== y.s) first.surface = x.f;
    if (first.kart === null) gap = Math.max(gap, Math.hypot(x.p[0] - y.p[0], x.p[1] - y.p[1], x.p[2] - y.p[2]));
  }
  const at = k => first[k] === null ? 'identical' : `differ from frame ${first[k]}`;
  say(`compared ${n} lines (frames ${a[0].f}..${a[n - 1].f}): kart ${at('kart')}, obstacles ${at('obstacles')}, surface ${at('surface')}, keys ${at('keys')}`);
  if (first.kart !== null) {
    const i = a.findIndex(l => l.f === first.kart);
    say(`  frame ${first.kart}: A p ${a[i].p.join(',')} sec ${a[i].sec} surface ${a[i].s}; B p ${b[i].p.join(',')} sec ${b[i].sec} surface ${b[i].s}`);
  }
  const triangles = a.filter(l => l.n > 0).length, touching = a.filter(l => l.s > 0).length;
  say(`  A: frames with obstacle triangles ${triangles}, with a non-empty ObstacleSurface ${touching}`);
  process.exitCode = first.kart === null && first.obstacles === null && first.surface === null ? 0 : 1;
}

async function restore() {
  const race = await open(), { env } = race, at = Number(opt.at), to = Number(opt.to), detour = Number(opt.detour);
  const keys = await keysFor(race, to + 1);
  race.discover(keys, (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1)));
  const state = f => ({ ...line(race, f), ...(f % 25 === 0 || f === to ? { hash: race.take().hash } : {}) });
  env.reset(0);
  for (let f = 0; f <= at; f++) race.step(keys[f]);
  const snap = race.take(), straight = [];
  for (let f = at + 1; f <= to; f++) { race.step(keys[f]); straight.push(state(f)); }
  race.restore(snap);
  const other = randomKeys(at, detour);
  for (const k of other) race.step(k);
  const detoured = line(race, -2);
  race.restore(snap);
  let bad = null;
  for (let f = at + 1, i = 0; f <= to; f++, i++) {
    race.step(keys[f]);
    const s = state(f);
    if (JSON.stringify(s) !== JSON.stringify(straight[i])) { bad = { f, straight: straight[i], restored: s }; break; }
  }
  const twin = straight[Math.min(detour, straight.length) - 1];
  say(`${opt.track}: snapshot at ${at}, straight to ${to}; after the ${detour}-frame detour the kart was ${Math.hypot(...detoured.p.map((x, i) => x - twin.p[i])).toFixed(2)} m `
    + `from the straight run's, obstacles ${detoured.o === twin.o ? 'alike' : 'different'}, then restored`);
  say(bad ? `MISMATCH at frame ${bad.f}: ${JSON.stringify(bad.straight)} vs ${JSON.stringify(bad.restored)}` : `restore -> continue equals straight for ${to - at} frames (kart, obstacles, surface; whole state every 25 frames)`);
  process.exitCode = bad ? 1 : 0;
}

/**
 * race-core legality over the keys: rejects by reason, how often the check waived a wall pass because an obstacle touched the kart (its collision
 * box overlapped the obstacle's triangles in a query of that frame: env.obstacles.touched), the frames whose path only an obstacle triangle crosses
 * (the check's ray ignores those), and for the first reject which surfaces its ray runs into. --cut F removes the obstacles from frame F on: a
 * reject that is gone then needed the obstacle. Then the controls on the same race after 300 frames: 40 m in a frame must be a teleport, a
 * 0.4 m pass through the nearest static wall must be a wall-cross, and the same pass with an obstacle touching the kart must be legal.
 * Exit 1 when the keys are rejected anywhere or a control gives another verdict.
 */
async function legal() {
  const race = await open(), { env, base, world } = race, body = base.vehicle.body, { wallPassVerdict } = await import('./race-core.mjs');
  const keys = await keysFor(race, Number(opt.frames));
  env.reset(0);
  const check = race.legality(), reasons = {}, contact = [];
  let first = null, f = 0, obstacleOnly = 0;
  for (; f < keys.length && !base.done; f++) {
    const before = { ...body.position };
    if (opt.cut !== undefined && f === Number(opt.cut)) { world.data.obstacleAnimators = undefined; world.obstacleSurface = world.pendingObstacleTriangles = undefined; } // --cut F: no obstacles from frame F on
    race.step(keys[f]);
    if (env.obstacles?.touched) contact.push(f);
    {
      const ro = { x: before.x, y: before.y + 0.5, z: before.z }, rd = { x: body.position.x - before.x, y: body.position.y - before.y, z: body.position.z - before.z };
      if (world.obstacleSurface && Math.hypot(rd.x, rd.y, rd.z) > 1e-3 && Number.isFinite(world.obstacleSurface.queryBest(ro, rd, true))
        && !Number.isFinite(world.surface.queryBest(ro, rd, true)) && !Number.isFinite(world.movingSurface?.queryBest(ro, rd, true) ?? Infinity)) obstacleOnly++; // rays only an obstacle triangle stops
    }
    const why = check();
    if (!why) continue;
    reasons[why] = (reasons[why] ?? 0) + 1;
    if (first) continue;
    const o = { x: before.x, y: before.y + 0.5, z: before.z }, d = { x: body.position.x - before.x, y: body.position.y - before.y, z: body.position.z - before.z };
    const hit = s => { const t = s?.queryBest(o, d, true); return Number.isFinite(t) ? Number(t.toFixed(3)) : null; };
    first = { frame: f, why, touching: env.obstacles?.touched ?? false, ray: { static: hit(world.surface), moving: hit(world.movingSurface), obstacle: hit(world.obstacleSurface) } };
    const t = world.surface.queryBest(o, d, true);
    if (Number.isFinite(t)) { // what the static ray runs into
      const h = world.surface.buildHit(o, d, t), r3 = v => [v.x, v.y, v.z].map(x => Number(x.toFixed(3)));
      const tri = world.surface.bestTriangle;
      first.staticHit = { point: r3(h.point), normal: r3(h.normal), at: r3(o), move: r3(d), triangle: [tri.a, tri.b, tri.c].map(r3) };
    }
  }
  const rejects = Object.values(reasons).reduce((a, b) => a + b, 0);
  say(`${opt.track}: ${f} frames, rejects ${rejects} ${JSON.stringify(reasons)}, wall crossings waived (obstacle touching) ${check.waived}, frames whose path only an obstacle triangle crosses ${obstacleOnly}, obstacle touching the kart in ${contact.length} frames${contact.length ? ` (first ${contact[0]})` : ''}${first ? `, first reject ${JSON.stringify(first)}` : ''}`);

  env.reset(0);
  for (let i = 0; i < Math.min(300, keys.length); i++) race.step(keys[i]);
  const at = { ...body.position };
  const probe = race.legality();
  body.position.x += 40;
  const teleported = probe();
  body.position.x = at.x;
  const pass = wallPassVerdict(race);
  const touchedBefore = env.obstacles?.touched;
  if (env.obstacles) env.obstacles.touched = true; // the same pass with an obstacle touching the kart: the game's physics, legal
  const excused = env.obstacles ? wallPassVerdict(race) : null;
  if (env.obstacles) env.obstacles.touched = touchedBefore;
  say(`controls at frame 300: 40 m in a frame -> ${teleported}; 0.4 m through the static wall ${pass ? `${pass.dist.toFixed(1)} m away` : '(none within 60 m)'} -> ${pass?.verdict}`
    + (excused ? `; the same pass with an obstacle touching the kart -> ${excused.verdict} (waived ${excused.check.waived})` : ''));
  process.exitCode = rejects === 0 && teleported === 'teleport' && pass?.verdict === 'wall-cross' && (!excused || excused.verdict === null) ? 0 : 1;
}

const commands = { list, dump, diff, restore, legal };
if (!commands[command]) { say('usage: tas-obstacles.mjs list | dump | diff | restore | legal (see the header)'); process.exit(2); }
await commands[command]();
