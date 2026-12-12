// Check of KT_FINISH_LEFTOVER in the patched trainer (tools/kt-repress-setup.py): practice episodes that start in the last section of the lap with a flying start
// (a gauge and up to two boosters in hand), drive straight ahead, and either finish or not. The same seeds are run with the cost off and on. What must show:
// an episode that finishes pays (slots + gauge) x leftover x REWARD_PER_M less on its last step, an episode that does not finish pays exactly the same.
//   cd <trainer copy>/KartSim-src/client   (a training start has copied the sources there)
//   copy this file here; node esbuild-bench.mjs kt-leftover-check.ts kt-leftover-check.mjs
//   node kt-leftover-check.mjs forest_I04-track.1s practiceV1-param.xml 1587 3 [leftover=60] [episodes=60]
import { KartEnv } from "./kartenv";
import { RlEnv, buildTrackInfo } from "./kartrl";
import { loadRailRegistry } from "./rail-config";
import { encodeAction } from "./action-space";

const [track, param, kart, laps, leftoverArg, episodesArg] = process.argv.slice(2);
const leftover = Number(leftoverArg ?? 60), episodes = Number(episodesArg ?? 60);
const trackId = track!.replace(/^.*[\\/]/, "").replace(/-track\.1s$/i, "");
const shared = new KartEnv({ track: track!, trackId, param: param!, laps: Number(laps ?? 3), kartItemId: Number(kart ?? 0), booster: false, speedGrade: 7, version: "国服",
  allowRouteSurfaces: [], railConfig: await loadRailRegistry(track!) } as any);
const info = buildTrackInfo(shared);
const lastSection = info.starts[info.starts.length - 1]!.section;
const forward = encodeAction([0, 1, 0, 0, 0]);

function seeded(seed: number): () => number {
  return () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** One episode from a seed: [reward of the last step, outcome (1 = finished), slots + gauge left at its end, steps]. */
function episode(seed: number, finishLeftover: number): [number, number, number, number] {
  const rl = new RlEnv(shared, info, { repeat: 2, maxSteps: 1000, officialProb: 0, rng: seeded(seed), finishAware: true, flyingStart: true, startSection: lastSection, finishLeftover } as any);
  rl.reset(false);
  let reward = 0, done = 0, steps = 0;
  while (!done && steps < 600) { [reward, done] = rl.step(forward); steps++; }
  const st = rl.env.v.state;
  return [reward, rl.outcome, st.nitro + Math.min(st.boostGauge, 1), steps];
}

let finished = 0, other = 0, worst = 0, perMetre = NaN;
for (let seed = 1; seed <= episodes; seed++) {
  const [offReward, offOutcome, stock] = episode(seed, 0);
  const [onReward, onOutcome] = episode(seed, leftover);
  if (offOutcome !== onOutcome) throw new Error(`seed ${seed}: the outcome changed with the cost (${offOutcome} -> ${onOutcome})`);
  const paid = offReward - onReward;
  if (offOutcome === 1) {
    finished++;
    perMetre = stock > 1e-9 ? paid / (stock * leftover) : perMetre;
    if (stock > 1e-9 && Math.abs(paid / (stock * leftover) - perMetre) > 1e-6 * Math.abs(perMetre)) throw new Error(`seed ${seed}: paid ${paid} for stock ${stock}`);
    if (stock <= 1e-9 && Math.abs(paid) > 1e-9) throw new Error(`seed ${seed}: nothing left but ${paid} was charged`);
    console.log(`seed ${seed}: finished, left ${stock.toFixed(3)}, charged ${paid.toFixed(4)}`);
  } else {
    other++;
    worst = Math.max(worst, Math.abs(paid));
  }
}
console.log(`RESULT ${finished} finished, ${other} not; charge per slot-metre ${perMetre}; the largest difference in an episode that did not finish: ${worst}`);
process.exit(finished > 0 && worst === 0 ? 0 : 1);
