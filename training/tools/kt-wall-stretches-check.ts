// Check of KT_WALL_STRETCHES in the patched trainer (tools/kt-repress-setup.py, TAS repo #32): a wall hit costs extra only inside a circled stretch, by exactly that stretch's cost.
// Practice episodes from random sections, steering at random, so the kart hits walls all over the lap. The same seeds run without stretches and with them
// (the reward is the only thing that changes: the kart drives the same). What must show, step by step:
//   - one stretch over all sections of cost 1: every step that hits a wall pays the same extra (k), and no other step pays anything;
//   - two stretches of different cost, the second across the start line, one meeting the other: a hit pays k x the cost of the dearer stretch it is in (a section before or after the
//     decision inside it, said by an independent test written with modular arithmetic), a hit in none pays nothing extra, and hits fall in each of the cases.
//   cd <trainer copy>/KartSim-src/client   (a training start has copied the sources there)
//   copy this file here; node esbuild-bench.mjs kt-wall-stretches-check.ts kt-wall-stretches-check.mjs
//   node kt-wall-stretches-check.mjs forest_I04-track.1s practiceV1-param.xml 1587 3 [episodes=40] [steps=400]
import { KartEnv } from "./kartenv";
import { RlEnv, buildTrackInfo, stretchCost, type WallStretch } from "./kartrl";
import { loadRailRegistry } from "./rail-config";
import { encodeAction } from "./action-space";

const [track, param, kart, laps, episodesArg, stepsArg] = process.argv.slice(2);
const episodes = Number(episodesArg ?? 40), maxSteps = Number(stepsArg ?? 400);
const trackId = track!.replace(/^.*[\\/]/, "").replace(/-track\.1s$/i, "");
const shared = new KartEnv({ track: track!, trackId, param: param!, laps: Number(laps ?? 3), kartItemId: Number(kart ?? 0), booster: false, speedGrade: 7, version: "国服",
  allowRouteSurfaces: [], railConfig: await loadRailRegistry(track!) } as any);
const info = buildTrackInfo(shared);

function seeded(seed: number): () => number {
  return () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const fail = (message: string): never => { console.log(`FAIL ${message}`); process.exit(1); };

// the rule, on its own: a stretch across the start line
const wrap: WallStretch[] = [{ from: 90, to: 3, cost: 4 }];
for (const [before, after, want] of [[95, 95, 4], [2, 2, 4], [3, 50, 4], [50, 90, 4], [50, 60, 0], [4, 89, 0]] as const)
  if (stretchCost(wrap, before, after) !== want) fail(`stretchCost across the start line: sections ${before} -> ${after} cost ${stretchCost(wrap, before, after)}, wanted ${want}`);
if (stretchCost([{ from: 5, to: 9, cost: 2 }, { from: 9, to: 12, cost: 7 }], 9, 9) !== 7) fail("where stretches meet the dearer one should count");
if (stretchCost(undefined, 1, 1) !== 0 || stretchCost([], 1, 1) !== 0) fail("no stretches should cost nothing");

interface Step { reward: number; before: number; after: number; wall: boolean }
function episode(seed: number, wallStretches: WallStretch[] | undefined): Step[] {
  const rl = new RlEnv(shared, info, { repeat: 2, maxSteps, officialProb: 0, rng: seeded(seed), finishAware: true, flyingStart: true, wallStretches } as any);
  const pick = seeded(seed * 7919 + 1);
  rl.reset(false);
  const out: Step[] = [];
  let steer = 0, done = 0;
  for (let i = 0; !done && i < maxSteps; i++) {
    if (i % 6 === 0) steer = Math.floor(pick() * 3);
    const before = (rl as any).section as number, [reward, over] = rl.step(encodeAction([steer, 1, 0, 0, 0]));
    done = over;
    out.push({ reward, before, after: (rl as any).section, wall: (rl as any).wall });
  }
  return out;
}
const runAll = (stretches: WallStretch[] | undefined) => Array.from({ length: episodes }, (_, k) => episode(k + 1, stretches));

const modular = 100000;
const inside = (n: number, s: WallStretch) => ((n - s.from) % modular + modular) % modular <= ((s.to - s.from) % modular + modular) % modular;
const independent = (stretches: WallStretch[], before: number, after: number) =>
  Math.max(0, ...stretches.filter(s => inside(before, s) || inside(after, s)).map(s => s.cost));

const base = runAll(undefined);
let walls = 0;
const wallSections: number[] = [];
for (const e of base) for (const s of e) if (s.wall) { walls++; wallSections.push(s.before, s.after); }
if (walls === 0) fail("no wall hit in these episodes: nothing is checked");

// one stretch over everything: k is what one metre of extra cost is worth on one touching decision
const everything: WallStretch[] = [{ from: 0, to: 9999, cost: 1 }];
const all = runAll(everything);
let k = NaN;
all.forEach((e, ep) => e.forEach((s, i) => {
  const b = base[ep]![i]!;
  if (b === undefined || b.before !== s.before || b.after !== s.after) fail(`episode ${ep + 1} step ${i}: the kart drove differently with the stretch`);
  const paid = b.reward - s.reward;
  if (s.wall) { if (Number.isNaN(k)) k = paid; if (!(paid > 0) || Math.abs(paid - k) > 1e-9) fail(`episode ${ep + 1} step ${i}: a hit paid ${paid}, the first paid ${k}`); }
  else if (Math.abs(paid) > 1e-12) fail(`episode ${ep + 1} step ${i}: no hit but ${paid} was charged`);
}));
if (all.length !== base.length || all.some((e, ep) => e.length !== base[ep]!.length)) fail("the episodes have different lengths with the stretch");
console.log(`RESULT ${walls} wall steps in ${episodes} episodes; one extra metre costs ${k} of reward per touching decision`);

// two stretches: the first over the lower third of the hit sections, the second from the upper third across the start line to the lowest, so the two meet there
const known = [...new Set(wallSections)].sort((a, b) => a - b);
if (known.length < 6) fail(`only ${known.length} different sections have a hit: too few to place two stretches`);
const third = Math.floor(known.length / 3);
const two: WallStretch[] = [{ from: known[0]!, to: known[third]!, cost: 3 }, { from: known[2 * third]!, to: known[0]!, cost: 8 }];
const checked = runAll(two);
const counts = { first: 0, second: 0, both: 0, none: 0 };
checked.forEach((e, ep) => e.forEach((s, i) => {
  const b = base[ep]![i]!, paid = b.reward - s.reward;
  const want = s.wall ? k * independent(two, s.before, s.after) : 0;
  if (Math.abs(paid - want) > 1e-9) fail(`episode ${ep + 1} step ${i}: sections ${s.before} -> ${s.after} paid ${paid}, wanted ${want}`);
  if (!s.wall) return;
  const in1 = inside(s.before, two[0]!) || inside(s.after, two[0]!), in2 = inside(s.before, two[1]!) || inside(s.after, two[1]!);
  counts[in1 && in2 ? "both" : in1 ? "first" : in2 ? "second" : "none"]++;
}));
console.log(`RESULT stretches ${JSON.stringify(two)}: hits only in the first ${counts.first}, only in the second ${counts.second}, in both ${counts.both}, in neither ${counts.none}`);
if (!counts.first || !counts.second || !counts.none) fail("every case needs hits: the first, the second, neither");
console.log("RESULT OK: every hit paid exactly the cost of the dearer stretch it is in, hits outside paid nothing extra");
