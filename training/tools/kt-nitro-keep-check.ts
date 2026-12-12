// Check of KT_GAUGE_WHEN_EMPTY and KT_NITRO_BREAK in the patched trainer (tools/kt-repress-setup.py): the same seeded scripted drive (the throttle held but released now and then or re-pressed,
// steering and the drift key switched at random, the nitro key now and then) is run through RlEnv several times: with both items off, with each alone and with both, then with the trainer's
// link reward (miniBoostReward) on, with the nitro break off and on. The scripted drive is the same for every run, so the physics is too; the check records every tick of the off run
// (the state before and after it, the keys) and computes from that, independently of RlEnv, what each item must change in each decision's reward:
//   gauge only when empty: REWARD_PER_M x gauge setting x (the gain of the decision's ticks that began with no booster slot in hand and no nitro or dual boost burning, physicsState 3, 4, 10,
//     the slide pay's condition, minus the decision's whole gauge gain), so 0 on every decision whose gain was all paid;
//   nitro break: minus REWARD_PER_M x setting x (the burning boost's remaining milliseconds / its full length, at most 1) for every tick on which a burning nitro or dual boost is ended by a
//     mini-boost (physicsState becomes 2) or by a released throttle (becomes 0, the throttle not held in the tick, more than a tick left), and 0 for every other tick: a boost that ran out, the
//     finish, a fall, a rescue. With the link reward on, the trainer's own charge for a mini-boost over a nitro (OVER_NITRO_M, per such tick) is what the nitro break replaces: the on run must
//     differ from the off run by the nitro break minus that charge, so an event is charged once.
// Odd seeds start at the official start (from GO), even seeds are practice episodes with a flying start (a gauge and up to two boosters in hand).
//   cd <trainer copy>/KartSim-src/client   (a training start has copied the sources there)
//   copy this file here; node esbuild-bench.mjs kt-nitro-keep-check.ts kt-nitro-keep-check.mjs
//   node kt-nitro-keep-check.mjs forest_I04-track.1s practiceV1-param.xml 1587 3 [gauge=100] [break=100] [episodes=240] [repeat=2]
import { KartEnv } from "./kartenv";
import { RlEnv, buildTrackInfo, NITRO_TICK_MS, OVER_NITRO_M } from "./kartrl";
import { loadRailRegistry } from "./rail-config";
import { encodeAction } from "./action-space";

const [track, param, kart, laps, gaugeArg, breakArg, episodesArg, repeatArg] = process.argv.slice(2);
const GAUGE = Number(gaugeArg ?? 100), BREAK = Number(breakArg ?? 100), episodes = Number(episodesArg ?? 240), repeat = Number(repeatArg ?? 2);
const REWARD_PER_M = 0.05;
const trackId = track!.replace(/^.*[\\/]/, "").replace(/-track\.1s$/i, "");
const shared = new KartEnv({ track: track!, trackId, param: param!, laps: Number(laps ?? 3), kartItemId: Number(kart ?? 0), booster: false, speedGrade: 7, version: "国服",
  allowRouteSurfaces: [], railConfig: await loadRailRegistry(track!) } as any);
const info = buildTrackInfo(shared);

function seeded(seed: number): () => number {
  return () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** The scripted driver: its own seeded stream, so every run of a seed gets the same keys whatever the environment does with its own. Accel 1 held, 0 released, 3 re-press (it only
 *  works in a drift-exit window). */
function driver(seed: number): () => number {
  const rng = seeded(seed * 7919 + 13);
  let steer = 0, drift = 0, left = 0;
  return () => {
    if (left-- <= 0) {
      left = 4 + Math.floor(rng() * 90);
      drift = rng() < 0.55 ? 1 : 0;
      steer = [0, 1, 2, 3][Math.floor(rng() * 4)]!;
    }
    const pick = rng();
    const accel = pick < 0.04 ? 0 : pick < 0.24 ? 3 : 1;
    return encodeAction([steer, accel, drift, rng() < 0.06 ? 1 : 0, 0]);
  };
}

interface Tick {
  pre: { ps: number; ms: number; slots: number; gauge: number; rescues: number; fullMs: number };
  post: { ps: number; slots: number; gauge: number; rescues: number };
  up: boolean; done: string;
}

/** Records every tick RlEnv gives the game (its state before and after, the keys, whether the race ended in it). */
function record(rl: any): Tick[] {
  const log: Tick[] = [], env = rl.env, original = env.step.bind(env);
  env.step = (keys: any) => {
    const rt = env.v.runtime, st = env.v.state, tuning = env.v.tuning, ps = rt.physicsState;
    const team = ps === 4 || (ps === 10 && rt.dualBoosterTeam);
    const pre = { ps, ms: rt.stateRemainingMs, slots: st.nitro, gauge: Math.min(st.boostGauge, 1), rescues: env.rescues, fullMs: team ? tuning.teamBoosterTime : tuning.normalBoosterTime };
    const o = original(keys);
    const rt2 = env.v.runtime, st2 = env.v.state;
    log.push({ pre, post: { ps: rt2.physicsState, slots: st2.nitro, gauge: Math.min(st2.boostGauge, 1), rescues: env.rescues }, up: !!keys.up, done: o.done ? String(o.done) : "" });
    return o;
  };
  return log;
}

const burning = (ps: number) => ps === 3 || ps === 4 || ps === 10;
const gainOf = (t: Tick) => t.post.gauge - t.pre.gauge + Math.max(0, t.post.slots - t.pre.slots);

type Charge = "mini" | "release" | "ranOut" | "tooLate" | "excluded" | "continues" | "";
function chargeOf(t: Tick): Charge {
  if (!burning(t.pre.ps)) return "";
  if (t.done || t.post.rescues !== t.pre.rescues) return t.post.ps === 2 || t.post.ps === 0 ? "excluded" : "continues";
  if (t.post.ps === 2) return "mini";
  if (t.post.ps === 0) return t.up ? "ranOut" : t.pre.ms > NITRO_TICK_MS ? "release" : "tooLate";
  return "continues";
}

const count = { gaugeTicksPaid: 0, gaugeTicksSlot: 0, gaugeTicksBurning: 0, mini: 0, release: 0, ranOut: 0, tooLate: 0, excluded: 0, continues: 0, overNitro: 0 };
const decisions = { all: 0, gaugeChanged: 0, breakCharged: 0, bothChanged: 0 };
let worst = 0, firstProblem = "", metresGauge = 0, metresBreak = 0;
const problem = (text: string) => { if (!firstProblem) firstProblem = text; };

for (const mini of [0, 1]) {
  for (let seed = 1; seed <= episodes; seed++) {
    const make = (gaugeWhenEmpty: boolean, nitroBreak: number) => new RlEnv(shared, info, { repeat, maxSteps: 4000, officialProb: 0, rng: seeded(seed), finishAware: true,
      flyingStart: true, gaugeReward: GAUGE, miniBoostReward: mini || undefined, gaugeWhenEmpty: gaugeWhenEmpty || undefined, nitroBreak: nitroBreak || undefined } as any);
    // with the link reward on only the nitro break is compared; otherwise off / gauge only / break only / both
    const runs = mini ? { off: make(false, 0), brk: make(false, BREAK) } : { off: make(false, 0), gauge: make(true, 0), brk: make(false, BREAK), both: make(true, BREAK) };
    const official = seed % 2 === 1;
    for (const rl of Object.values(runs)) rl.reset(official);
    const log = record(runs.off);
    const next = driver(seed);
    for (let step = 0; step < 2500; step++) {
      const action = next();
      log.length = 0;
      const result: Record<string, [number, number]> = {};
      for (const [name, rl] of Object.entries(runs)) result[name] = rl.step(action);
      const off = result.off!;
      for (const [name, r] of Object.entries(result)) if (r[1] !== off[1]) throw new Error(`mini ${mini} seed ${seed} step ${step}: the episode end changed (${name}: ${off[1]} -> ${r[1]})`);
      decisions.all += mini ? 0 : 1;

      // what the ticks of this decision say
      const decisionGain = Math.min(log[log.length - 1]!.post.gauge, 1) - log[0]!.pre.gauge + Math.max(0, log[log.length - 1]!.post.slots - log[0]!.pre.slots);
      let paidGain = 0, breakFraction = 0, overNitroTicks = 0;
      for (const t of log) {
        const free = !(t.pre.slots > 0) && !burning(t.pre.ps), gain = gainOf(t);
        if (free) paidGain += gain;
        if (!mini && gain > 1e-12) { if (free) count.gaugeTicksPaid++; else if (t.pre.slots > 0) count.gaugeTicksSlot++; else count.gaugeTicksBurning++; }
        const charge = chargeOf(t);
        if (!mini && charge) count[charge]++;
        if (burning(t.pre.ps) && t.post.ps === 2) overNitroTicks++;
        if (charge === "mini" || charge === "release") breakFraction += t.pre.fullMs > 0 ? Math.min(1, t.pre.ms / t.pre.fullMs) : 0;
      }
      if (mini) count.overNitro += overNitroTicks;
      const expectedGauge = REWARD_PER_M * GAUGE * (paidGain - decisionGain);
      const expectedBreak = -REWARD_PER_M * BREAK * breakFraction + (mini ? REWARD_PER_M * OVER_NITRO_M * overNitroTicks : 0);
      if (!mini) {
        if (Math.abs(expectedGauge) > 1e-12) { decisions.gaugeChanged++; metresGauge += (decisionGain - paidGain) * GAUGE; }
        if (breakFraction > 0) { decisions.breakCharged++; metresBreak += breakFraction * BREAK; }
        if (Math.abs(expectedGauge) > 1e-12 && breakFraction > 0) decisions.bothChanged++;
      }
      const expected: Record<string, number> = mini ? { brk: expectedBreak } : { gauge: expectedGauge, brk: expectedBreak, both: expectedGauge + expectedBreak };
      for (const [name, want] of Object.entries(expected)) {
        const got = result[name]![0] - off[0], diff = Math.abs(got - want);
        worst = Math.max(worst, diff);
        if (diff > 1e-9) problem(`mini ${mini} seed ${seed} step ${step} (${name}): the reward changed by ${got}, the formula says ${want}`);
      }
      if (off[1]) break;
    }
    console.log(`mini ${mini} seed ${seed}: ${official ? "official" : "practice"} start, so far ${decisions.all} decisions, gauge changed ${decisions.gaugeChanged}, break charged ${decisions.breakCharged} (mini ${count.mini}, released ${count.release})`);
  }
}

console.log(`RESULT ${decisions.all} decisions (repeat ${repeat}) at gauge reward ${GAUGE}, break ${BREAK}: ` +
  `gauge only when empty changed ${decisions.gaugeChanged} decisions (${metresGauge.toFixed(1)} m of gauge reward not paid); gauge-gaining ticks paid ${count.gaugeTicksPaid}, not paid with a slot in hand ${count.gaugeTicksSlot}, with a nitro burning ${count.gaugeTicksBurning}; ` +
  `nitro break charged ${decisions.breakCharged} decisions (${metresBreak.toFixed(1)} m): ${count.mini} cut by a mini-boost, ${count.release} by a released throttle; not charged: ${count.ranOut} ran out, ${count.tooLate} released in the tick it ran out, ` +
  `${count.excluded} ended with a finish, fall or reset; ${count.continues} ticks of a boost that went on; ${decisions.bothChanged} decisions changed by both items; ` +
  `with the link reward on (OVER_NITRO_M ${OVER_NITRO_M}), ${count.overNitro} mini-boosts over a nitro were charged by the nitro break only; ` +
  `the largest difference from the formula: ${worst.toExponential(2)}${firstProblem ? "; FIRST PROBLEM " + firstProblem : ""}`);
process.exit(!firstProblem && worst <= 1e-9 && count.gaugeTicksPaid > 0 && count.gaugeTicksSlot > 0 && count.gaugeTicksBurning > 0 && count.mini > 0 && count.release > 0 && count.ranOut > 0 && count.overNitro > 0 ? 0 : 1);
