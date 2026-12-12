// Check of the ski lift rules in the patched trainer (tools/kt-repress-setup.py patch_lift_carry, TAS repo #28). Writes every decision of a set of scripted
// episodes to a JSON-lines file; `compare` then holds two such files (the same episodes on a copy built before and after a patch) against each other.
//   lift   <track> <param> <kart> <laps> <frames.json> <episodes> <steps> <out.jsonl>
//          ice_R01: official starts that replay a race's keys (KT_DEMO's way) up to a few seconds before the lift, then drive by script. Kinds, by episode number:
//          0 drive (hand-off 5050..5180 frames, throttle held, steer straight or at random), 1 boost (the same with the booster key, faster into the lift),
//          2 park (hand-off 4700..4800 frames, brake to a stop well before the lift, then wait without the throttle: must end noProgress, the lift never takes it).
//   plain  <track> <param> <kart> <laps> - <episodes> <steps> <out.jsonl>
//          a track without a lift: practice starts from random sections, throttle held, steering at random (the kt-wall-stretches-check.ts episodes).
//   compare <before.jsonl> <after.jsonl>
//          a decision the lift had no part in (warp phase 0 or 4+ before and after it) must give the same reward, done and outcome, bit for bit; a decision wholly on the lift
//          (phase 1-3 before and after) must differ by exactly the wall costs and the throttle-off cost it was charged before (wallPenalty 10 m, wallSpeedPenalty 2 m per km/h lost,
//          liftPenalty 1 m: the costs the episodes run with), plus the stall penalty where the before-run ended stuck or noProgress there; the decisions that enter or leave the
//          lift may only gain. No episode of the after-run may end stuck or noProgress while the lift has the kart, and every parked kart ends noProgress at the same decision
//          in both. Prints each episode's ending before and after, then PASS, or a FAIL line.
//   cd <trainer copy>/KartSim-src/client   (a training start has copied the sources there)
//   copy this file here; node esbuild-bench.mjs kt-lift-check.ts kt-lift-check.mjs; node kt-lift-check.mjs ...
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { KartEnv } from "./kartenv";
import { RlEnv, buildTrackInfo } from "./kartrl";
import { loadRailRegistry } from "./rail-config";
import { encodeAction } from "./action-space";

const [mode, ...rest] = process.argv.slice(2);
const fail = (message: string): never => { console.log(`FAIL ${message}`); process.exit(1); };
const REWARD_PER_M = 0.05, WALL_M = 10, WALL_SPEED_M = 2, LIFT_M = 1, STALL_PENALTY = 3;
const onLift = (phase: number) => phase >= 1 && phase <= 3;

interface Row { ep: number; kind: string; i: number; reward: number; done: number; outcome: number; ph0: number; ph1: number; section: number; wall: boolean; up: boolean;
  kmh0: number; kmh1: number; envDone: string; x: number; z: number; routeM: number; bestRouteM: number; sinceBest: number }

if (mode === "compare") {
  const load = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  const [before, after] = [load(rest[0]!), load(rest[1]!)];
  const key = (r: Row) => `${r.ep}:${r.i}`;
  const byKey = new Map(after.map(r => [key(r), r]));
  let same = 0, whole = 0, edge = 0, wallsOnLift = 0, offLift = 0, gone = 0;
  const ended = new Map<number, [Row, Row | undefined]>();
  for (const b of before) {
    const a = byKey.get(key(b));
    if (b.done) ended.set(b.ep, [b, a]);
    if (!a) { gone++; continue; }
    if (a.x !== b.x || a.z !== b.z) fail(`episode ${b.ep} decision ${b.i}: the kart is elsewhere after the patch (${b.x},${b.z} -> ${a.x},${a.z}); the scripted drive must not change`);
    const touched = onLift(b.ph0) || onLift(b.ph1);
    if (!touched) {
      offLift++;
      if (a.reward !== b.reward || a.done !== b.done || a.outcome !== b.outcome)
        fail(`episode ${b.ep} decision ${b.i} (off the lift): reward ${b.reward} -> ${a.reward}, done ${b.done} -> ${a.done}, outcome ${b.outcome} -> ${a.outcome}`);
      same++;
    } else if (onLift(b.ph0) && onLift(b.ph1)) {
      const endedOnLift = b.done === 1 && (b.outcome === 3 || b.outcome === 4) && !a.done;  // a stall or reverse ending the lift no longer has: its penalty goes too
      const want = (b.wall ? REWARD_PER_M * WALL_M + REWARD_PER_M * WALL_SPEED_M * Math.max(0, b.kmh0 - b.kmh1) : 0) + (b.up ? 0 : REWARD_PER_M * LIFT_M) + (endedOnLift ? STALL_PENALTY : 0);
      if (Math.abs(a.reward - b.reward - want) > 1e-9) fail(`episode ${b.ep} decision ${b.i} (on the lift): reward ${b.reward} -> ${a.reward}, gained ${a.reward - b.reward}, wanted ${want}`);
      if (b.wall) wallsOnLift++;
      whole++;
    } else {
      if (a.reward < b.reward - 1e-12) fail(`episode ${b.ep} decision ${b.i} (entering or leaving the lift): reward fell ${b.reward} -> ${a.reward}`);
      edge++;
    }
  }
  console.log(`decisions off the lift ${offLift}, identical ${same}; wholly on the lift ${whole} (with a wall hit ${wallsOnLift}), each exactly the wall and throttle-off costs lighter; entering or leaving ${edge}, none worse; after the before-run ended ${gone}`);
  const name = ["running", "finished", "fell", "stuck", "noProgress", "truncated"];
  const end = (r: Row) => `decision ${r.i} ${name[r.outcome] ?? r.outcome} (env ${r.envDone || "-"}, section ${r.section}, warp phase ${r.ph1}, route ${r.routeM.toFixed(1)} m of best ${r.bestRouteM.toFixed(1)} m, ${r.sinceBest} decisions since the best grew)`;
  const last = new Map<number, Row>();
  for (const a of after) last.set(a.ep, a);
  let onLiftEnds = 0, parked = 0;
  for (const [ep, a] of [...last].sort((x, y) => x[0] - y[0])) {
    const b = ended.get(ep)?.[0] ?? before.filter(r => r.ep === ep).at(-1)!;
    console.log(`episode ${ep} ${a.kind}: before ${end(b)}; after ${a.done ? end(a) : `still running at ${end(a)}`}`);
    if (a.done && (a.outcome === 3 || a.outcome === 4) && onLift(a.ph1)) onLiftEnds++;
    if (a.kind === "park") { parked++; if (!(a.done && a.outcome === 4 && b.outcome === 4 && a.i === b.i)) fail(`episode ${ep}: a kart parked before the lift must end noProgress at the same decision before and after`); }
  }
  if (onLiftEnds) fail(`${onLiftEnds} episode(s) still end stuck or noProgress while the lift has the kart`);
  console.log(`parked before the lift: ${parked} episode(s), every one ends noProgress at the same decision before and after`);
  console.log("PASS");
  process.exit(0);
}

const [track, param, kart, laps, frames, episodesArg, stepsArg, out] = rest;
const episodes = Number(episodesArg ?? 30), maxSteps = Number(stepsArg ?? 400);
const trackId = track!.replace(/^.*[\\/]/, "").replace(/-track\.1s$/i, "");
const shared = new KartEnv({ track: track!, trackId, param: param!, laps: Number(laps ?? 2), kartItemId: Number(kart ?? 0), booster: false, speedGrade: 7, version: "国服",
  allowRouteSurfaces: [], railConfig: await loadRailRegistry(track!) } as any);
const info = buildTrackInfo(shared);
function seeded(seed: number): () => number {
  return () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
writeFileSync(out!, "");
const costs = { wallPenalty: WALL_M, wallSpeedPenalty: WALL_SPEED_M, liftPenalty: LIFT_M, gaugeReward: 50 };
for (let ep = 0; ep < episodes; ep++) {
  const lift = mode === "lift", kind = !lift ? "plain" : ["drive", "boost", "park"][ep % 3]!;
  const pick = seeded(ep * 7919 + 1);
  const from = kind === "park" ? 4700 : 5050, to = kind === "park" ? 4800 : 5180;
  const demo = lift ? [{ name: "lift", share: 1, file: frames!, from, to }] : undefined;
  const rl = new RlEnv(shared, info, { repeat: 2, maxSteps, officialProb: lift ? 1 : 0, rng: seeded(ep + 1), finishAware: true, flyingStart: !lift, demo, ...costs } as any);
  rl.reset(lift);
  const env = (rl as any).env, warp = env.warp.controller;
  let steer = 0, done = 0, stopped = false;
  for (let i = 0; !done && i < maxSteps; i++) {
    if (i % 6 === 0) steer = kind === "park" ? 0 : pick() < (lift ? 0.6 : 0) ? 0 : Math.floor(pick() * 3);
    const kmh0 = (rl as any).speedKmh as number;
    if (kind === "park" && kmh0 < 1) stopped = true;
    const accel = kind === "park" ? (stopped ? 0 : 2) : 1, boost = kind === "boost" && i < 30 ? 1 : 0;
    const ph0 = warp.phase as number;
    const [reward, over] = rl.step(encodeAction([steer, accel, 0, boost, 0]));
    done = over;
    const p = env.v.body.position;
    const row: Row = { ep, kind, i, reward, done, outcome: (rl as any).outcome, ph0, ph1: warp.phase, section: (rl as any).section, wall: !!(rl as any).wall, up: accel === 1,
      kmh0, kmh1: env.v.displaySpeedKmh(), envDone: env.done, x: p.x, z: p.z, routeM: env.world.getRouteState(env.v).distance, bestRouteM: (rl as any).bestDistance,
      sinceBest: (rl as any).steps - (rl as any).bestStep };
    appendFileSync(out!, `${JSON.stringify(row)}\n`);
  }
}
console.log(`wrote ${episodes} episodes to ${out}`);
