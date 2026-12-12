// The trainer's side of tools/tas-obstacles.mjs dump (issue #26): the official trainer's own KartEnv (bench/kartenv.ts, moving obstacles by
// bench/obstacle-scene.ts) driven with a TAS key file, one JSON line per tick from GO in the tool's format, so `tas-obstacles.mjs diff` compares
// the two sides: kart position and velocity, route section, the hash and count of the obstacle triangles the animators hold, the triangle
// count of the ObstacleSurface.
// Keys reach the trainer's input accumulator as the tool sends them (tools/keyboard-env.mjs pressKeys: releases then presses in slot order,
// value 2 re-presses a held key), so a frame means the same key events on both sides; the rest of each tick is the trainer's own step
// (clock + 16 ms, the keys, advance()). Where the trainer resets the kart (fall, stall, rail) the tool does not: the end line says from which
// frame on the two cannot be compared.
//   cd <a copy of the trainer's KartSim-src/client>        (never the trainer's own folder: this writes there)
//   copy this file here; node esbuild-bench.mjs kt-obstacle-dump.ts kt-obstacle-dump.mjs
//   set KART_RESOURCE_ROOT=<trainer root>\kart-train & node rho-extract.mjs <track>      -> <track>-track.1s
//   node kt-obstacle-dump.mjs <track>-track.1s practiceV1-param.xml <kart> <laps> <keys.json> <out.jsonl>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { KartEnv } from "./kartenv";
import { loadRailRegistry } from "./rail-config";
import { DrivingAction } from "./src/input/driving-input.ts";

const [track, param, kart, laps, keysFile, out] = process.argv.slice(2);
const trackId = track!.replace(/^.*[\\/]/, "").replace(/-track\.1s$/i, "");
const env: any = new KartEnv({ track: track!, trackId, param: param!, laps: Number(laps ?? 2), kartItemId: Number(kart ?? 1587), booster: false,
  speedGrade: 7, version: "国服", allowRouteSurfaces: [], railConfig: await loadRailRegistry(track!) } as any);
const keys: number[][] = JSON.parse(readFileSync(keysFile!, "utf8"));

/** tools/tas-obstacles.mjs obstacleHash: sha256 of every triangle's a, b, c, normal, motion and velFactor as float64. */
function obstacleHash(triangles: any[]): string {
  const h = createHash("sha256"), f = new Float64Array(16);
  for (const t of triangles) {
    f[0] = t.a.x; f[1] = t.a.y; f[2] = t.a.z; f[3] = t.b.x; f[4] = t.b.y; f[5] = t.b.z; f[6] = t.c.x; f[7] = t.c.y; f[8] = t.c.z;
    f[9] = t.normal.x; f[10] = t.normal.y; f[11] = t.normal.z; f[12] = t.motion.x; f[13] = t.motion.y; f[14] = t.motion.z; f[15] = t.velFactor;
    h.update(new Uint8Array(f.buffer));
  }
  return h.digest("hex").slice(0, 16);
}

// tools/keyboard-env.mjs KEYS: [steer 0-3, up, shift, ctrl, charger, down] -> held per slot.
const SLOTS: [number, (a: number[]) => boolean][] = [
  [DrivingAction.SteerLeft, a => a[0] === 1 || a[0] === 3], [DrivingAction.SteerRight, a => a[0] === 2 || a[0] === 3],
  [DrivingAction.Forward, a => a[1]! >= 1], [DrivingAction.Drift, a => a[2]! >= 1],
  [DrivingAction.UseItemOrBooster, a => a[3]! >= 1], [DrivingAction.GaugeState, a => a[4]! >= 1],
  [DrivingAction.Reverse, a => (a[5] ?? 0) >= 1],
];
let held = SLOTS.map(() => false);
function press(action: number[]): void {
  const want = SLOTS.map(([, read]) => read(action));
  const repress = SLOTS.map((_, i) => i >= 2 && action[i - 1] === 2 && held[i]);
  const events: { action: number; down: boolean }[] = [];
  SLOTS.forEach(([id], i) => { if ((held[i] && !want[i]) || repress[i]) events.push({ action: id, down: false }); });
  SLOTS.forEach(([id], i) => { if ((!held[i] && want[i]) || repress[i]) events.push({ action: id, down: true }); });
  held = want;
  env.held = { left: want[0], right: want[1], up: want[2], drift: want[3], boost: want[4], exceed: want[5], down: want[6] };
  if (events.length) env.acc.dispatch(events, (effect: any) => env.route(effect));
}

const xyz = (p: any) => [p.x, p.y, p.z];
function line(f: number, k?: number[]) {
  const v = env.v, triangles = env.obstacles?.snapshot() ?? [];
  return { f, ...(k ? { k } : {}), p: xyz(v.body.position), v: xyz(v.body.linearVelocity), sec: env.world.getRouteState(v).section,
    o: obstacleHash(triangles), n: triangles.length, s: env.world.obstacleSurface?.triangles?.length ?? 0,
    ...(f >= fullFrom && f <= fullTo ? { x: animatorDetail(env.world.data.obstacleAnimators) } : {}) };
}
// tools/tas-obstacles.mjs OBST_FULL=A-B: each animator's clock, centre, radius and first triangle in frames A..B.
const [fullFrom, fullTo] = (process.env.OBST_FULL ?? "").split(/(?<=[0-9])-/).map(Number);
const animatorDetail = (animators: any[] | undefined) => (animators ?? []).map(a => [a.lastUpdateMs, a.center, a.radius,
  a.currentTriangles.length, a.currentTriangles[0]?.a, a.currentTriangles[0]?.motion]);

env.reset();
const lines: object[] = [{ track: trackId, vehicle: Number(kart ?? 1587), laps: Number(laps ?? 2), side: "trainer", obstacles: env.obstacles?.count ?? 0, frames: keys.length }];
lines.push(line(-1));
let f = 0, firstRescue: number | null = null;
for (; f < keys.length && !env.done; f++) {
  const k = [...keys[f]!]; while (k.length < 6) k.push(0);
  const rescues = env.rescues;
  env.now += env.tickMs;  // KartEnv.step: the clock, the keys, then advance()
  press(k);
  env.advance();
  if (env.rescues !== rescues) firstRescue ??= f;
  lines.push(line(f, k));
}
lines.push({ end: { frames: f, done: env.done, rescues: env.rescues, firstRescue } });
writeFileSync(out!, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
console.log(`${trackId}: ${f} ticks, obstacles ${env.obstacles?.count ?? 0}, done '${env.done}', rescues ${env.rescues}${firstRescue === null ? "" : ` (first at ${firstRescue})`} -> ${out}`);
