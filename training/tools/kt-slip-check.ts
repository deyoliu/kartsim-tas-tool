// Check of KT_SLIP_REWARD in the patched trainer (tools/kt-repress-setup.py): the same seeded scripted drive (the throttle held, steering and the drift key switched at random,
// the nitro key now and then) is run twice through RlEnv, with the slide pay off and on, one tick per decision. What must show, on every decision:
//   the reward with it on minus the reward with it off is exactly REWARD_PER_M x setting x the paid sideways speed (|localRightSpeed|, in the trigger time at least SLIP_TRIGGER_FLOOR) x one tick where the drift is paid
//   (activeDrift, and in its trigger time or in the first SLIP_PAID_S seconds of its gauge window, no booster slot in hand, no nitro or dual booster burning), and 0 everywhere else.
// Odd seeds start at the official start (from GO), even seeds are practice episodes with a flying start (a gauge and up to two boosters in hand).
//   cd <trainer copy>/KartSim-src/client   (a training start has copied the sources there)
//   copy this file here; node esbuild-bench.mjs kt-slip-check.ts kt-slip-check.mjs
//   node kt-slip-check.mjs forest_I04-track.1s practiceV1-param.xml 1587 3 [slip=0.3] [episodes=24]
import { KartEnv } from "./kartenv";
import { RlEnv, buildTrackInfo, SLIP_PAID_S, SLIP_TICK_S, SLIP_TRIGGER_FLOOR } from "./kartrl";
import { loadRailRegistry } from "./rail-config";
import { encodeAction } from "./action-space";

const [track, param, kart, laps, slipArg, episodesArg] = process.argv.slice(2);
const slip = Number(slipArg ?? 0.3), episodes = Number(episodesArg ?? 24);
const REWARD_PER_M = 0.05;
const trackId = track!.replace(/^.*[\\/]/, "").replace(/-track\.1s$/i, "");
const shared = new KartEnv({ track: track!, trackId, param: param!, laps: Number(laps ?? 3), kartItemId: Number(kart ?? 0), booster: false, speedGrade: 7, version: "国服",
  allowRouteSurfaces: [], railConfig: await loadRailRegistry(track!) } as any);
const info = buildTrackInfo(shared);

function seeded(seed: number): () => number {
  return () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** The scripted driver: its own seeded stream, so the two runs of a seed get the same keys whatever the environment does with its own. */
function driver(seed: number): () => number {
  const rng = seeded(seed * 7919 + 13);
  let steer = 0, drift = 0, left = 0;
  return () => {
    if (left-- <= 0) {
      left = 4 + Math.floor(rng() * 90);                 // 0.06 s to 1.5 s: drifts both shorter and longer than the paid 0.7 s
      drift = rng() < 0.55 ? 1 : 0;
      steer = [0, 1, 2, 3][Math.floor(rng() * 4)]!;
    }
    return encodeAction([steer, 1, drift, rng() < 0.03 ? 1 : 0, 0]);
  };
}

type Kind = "paid" | "slot" | "burning" | "past" | "none";
const count: Record<Kind, number> = { paid: 0, slot: 0, burning: 0, past: 0, none: 0 };
let paidInTrigger = 0, decisions = 0, worst = 0, metres = 0, firstProblem = "";

for (let seed = 1; seed <= episodes; seed++) {
  const make = (slipReward: number | undefined) => new RlEnv(shared, info, { repeat: 1, maxSteps: 4000, officialProb: 0, rng: seeded(seed), finishAware: true,
    flyingStart: true, slipReward } as any);
  const off = make(undefined), on = make(slip);
  const official = seed % 2 === 1;
  off.reset(official); on.reset(official);
  const next = driver(seed);
  for (let step = 0; step < 2500; step++) {
    const action = next();
    const [rOff, dOff] = off.step(action), [rOn, dOn] = on.step(action);
    decisions++;
    if (dOff !== dOn) throw new Error(`seed ${seed} step ${step}: the episode end changed with the slide pay (${dOff} -> ${dOn})`);
    const rt = on.env.v.runtime, st = on.env.v.state, ps = rt.physicsState;
    const live = rt.activeDrift && (rt.triggerPhase || rt.driftGaugeElapsed < SLIP_PAID_S);
    const burning = ps === 3 || ps === 4 || ps === 10;
    const kind: Kind = !rt.activeDrift ? "none" : !live ? "past" : st.nitro > 0 ? "slot" : burning ? "burning" : "paid";
    count[kind]++;
    const paidSpeed = Math.max(Math.abs(rt.localRightSpeed), rt.triggerPhase ? SLIP_TRIGGER_FLOOR : 0);  // the trigger time pays as a slide of at least the floor
    const expected = kind === "paid" ? REWARD_PER_M * slip * paidSpeed * SLIP_TICK_S : 0;
    if (kind === "paid") { metres += paidSpeed * SLIP_TICK_S; if (rt.triggerPhase) paidInTrigger++; }
    const got = rOn - rOff, diff = Math.abs(got - expected);
    worst = Math.max(worst, diff);
    if (diff > 1e-9 && !firstProblem) firstProblem = `seed ${seed} step ${step}: ${kind}, the reward changed by ${got}, the formula says ${expected}`;
    const offCounters = [(off as any).slipM, (off as any).slipSlotTicks, (off as any).slipBurnTicks];
    if (offCounters.some(n => n !== 0) && !firstProblem) firstProblem = `seed ${seed} step ${step}: the run with it off counted something`;
    if (dOn) break;
  }
  console.log(`seed ${seed}: ${official ? "official" : "practice"} start, so far paid ${count.paid}, slot ${count.slot}, burning ${count.burning}, past ${count.past}`);
}

console.log(`RESULT ${decisions} decisions at setting ${slip}: paid ${count.paid} (${paidInTrigger} of them in the trigger time, ${metres.toFixed(1)} sideways m, ${(REWARD_PER_M * slip * metres).toFixed(3)} reward), ` +
  `not paid with a booster slot in hand ${count.slot}, with a nitro burning ${count.burning}, drift past ${SLIP_PAID_S} s of its gauge window ${count.past}, no drift ${count.none}; ` +
  `the largest difference from the formula: ${worst.toExponential(2)}${firstProblem ? "; FIRST PROBLEM " + firstProblem : ""}`);
process.exit(!firstProblem && worst <= 1e-9 && count.paid > 0 && count.slot > 0 && count.burning > 0 && paidInTrigger > 0 && count.past > 0 ? 0 : 1);
