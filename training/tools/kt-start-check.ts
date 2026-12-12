// Check of KT_START_SHAPE in the patched trainer (tools/kt-repress-setup.py, TAS repo #33): the start rewards pay over the right stretch of an official start.
// The same scripted drive (the start swing of the 1:32.320 reference, the nitro key as it presses it and whenever a slot is in hand) is run twice through RlEnv from the official
// start (GO), with the start rewards off and on, one decision per RlEnv step. The check keeps its own model of the window and compares it with the reward, decision by decision:
//   while the window is open the reward with it on minus the reward with it off is exactly REWARD_PER_M x gaugeM x (gauge gained + booster slots gained)
//   plus REWARD_PER_M x nitroM once, in the decision a nitro first burns (physicsState 3, 4 or 10), and 0 on every decision after it closed.
//   The wait cost (waitM, 7th argument, metres per second, default 20, 0 = off) adds -REWARD_PER_M x waitM x 0.016 to every decision of an open window that ends with no nitro
//   burned yet: not the firing decision, none after the first nitro, none after the close. The RESULT line says in how many decisions it was charged.
//   The start slide pay (slide, 10th argument, default 10, 0 = off; the ordinary slide pay setting KT_SLIP_REWARD is the 11th, default 0, given to both runs): the reference swing slides inside the
//   window, so in every decision of a window that was open at its START the difference also holds (max(ordinary, slide) - ordinary) x REWARD_PER_M x the paid sideways speed x 0.016 s, on the
//   decision's paid tick (kt-slip-check.ts's conditions: a drift in its trigger time or the first 0.5 s of its gauge window, no booster slot in hand, no nitro burning; one tick per
//   decision), and nothing extra after the close. The RESULT line says in how many decisions the extra was paid and its total. The wall drive below runs without it.
//   The wall scale (wallScale, KT_START_SHAPE) is checked by a second drive, the wall drive (second half of the file, own RESULT line): the same drive, but from decision 235 (3.7 s after
//   GO, after the reference's swing: breaking the swing off earlier throws the kart into a wall for good and the window never closes) the kart steers
//   into a wall with the throttle held for BURST decisions (8th and 9th arguments: wallSteer 1 left or 2 right, default 2; burst, default 30) and then the other way for as long, and by the
//   route in between; after the window closed that cycle (wall, other way, route, BURST decisions each) repeats for 450 decisions, so there are hits after the close too. Four runs in lockstep on the same keys: the start rewards off with every wall cost zeroed (the trainer's own wall settings set to 0),
//   off with the wall costs set, on with wallScale 1, on with wallScale 0.25. The wall cost of a decision is what the zeroed run minus the run with the costs shows, so upstream's formulas
//   are not re-derived here, and it is done for each term alone (per-decision penalty, speed-loss penalty, local section penalty, wall stretch) and for all four together. What must show:
//   on(1) minus off is exactly the formula above (the wall costs are unchanged), and on(0.25) minus off is that plus 0.75 x the decision's wall cost when the window was open at the START
//   of the decision (the decision that closes it counts as open: the closing block runs late in the step), and plus 0 after. The RESULT line says how many decisions touched a wall
//   inside the window, in the decision that closed it and after it, per term.
//   The window opens at GO, where the kart waits behind the line in the lap's LAST section (so at or past the end section on every track), stays open while it is there,
//   and closes in the first decision whose section reaches the end section after the kart was in a section below it (that decision still pays).
// The control, without editing the patch: until 2026-12-11 the window closed in the first decision on a track with fewer than 100 sections (forest_I04), so at most one decision per
// episode could pay. The check therefore fails unless every window stays open at least MIN_WINDOW decisions, the kart is seen behind the line while it is open, and at least
// MIN_PAID decisions paid gauge after the first one. The model and the trainer's own `startWindow` flag must also agree on every decision, so a window that closes early or never
// fails too. (Run once against a scratch copy with the old condition, the check failed on forest_I04 at decision 1: "the trainer's window is false, the model's true".)
// Not vacuous: it prints how many decisions paid gauge, how often the nitro bonus was paid, and how many decisions after the close gained gauge (all of those must pay nothing).
//   cd <trainer copy>/KartSim-src/client   (a training start has copied the sources there)
//   copy this file here; node esbuild-bench.mjs kt-start-check.ts kt-start-check.mjs
//   node kt-start-check.mjs forest_I04-track.1s practiceV1-param.xml 1587 3 [endSection=auto|N] [episodes=2] [waitM=20] [wallSteer=2] [burst=30] [slide=10] [slip=0]
//   (auto end: 6 on forest_I04, 12 on desert_R01, checked against buildTrackInfo's firstCornerEnd)
import { KartEnv } from "./kartenv";
import { RlEnv, buildTrackInfo, SLIP_PAID_S, SLIP_TICK_S, SLIP_TRIGGER_FLOOR } from "./kartrl";
import { loadRailRegistry } from "./rail-config";
import { encodeAction } from "./action-space";

const [track, param, kart, laps, endArg, episodesArg, waitArg, wallSteerArg, burstArg, slideArg, slipArg] = process.argv.slice(2);
const episodes = Number(episodesArg ?? 2), repeat = 1;  // one tick per decision, so the reference's frames replay exactly
const REWARD_PER_M = 0.05, GAUGE_M = 100, NITRO_M = 200, TICK_S = 0.016, WAIT_M = Number(waitArg ?? 20);  // WAIT_M: metres per second until the first nitro burns, 0 = off
const SLIDE = Number(slideArg ?? 10), SLIP_G = Number(slipArg ?? 0);  // SLIDE: shape.slide, the window's own slide pay setting, 0 = off; SLIP_G: the ordinary slide pay setting (KT_SLIP_REWARD) of both runs, 0 = off
const MIN_WINDOW = 20, MIN_PAID = 20, AFTER_CLOSE = 150, AUTO_END: Record<string, number> = { forest_I04: 6, desert_R01: 12 };
const trackId = track!.replace(/^.*[\\/]/, "").replace(/-track\.1s$/i, "");
const shared = new KartEnv({ track: track!, trackId, param: param!, laps: Number(laps ?? 3), kartItemId: Number(kart ?? 0), booster: false, speedGrade: 7, version: "国服",
  allowRouteSurfaces: [], railConfig: await loadRailRegistry(track!) } as any);
const info = buildTrackInfo(shared);
const fail = (message: string): never => { console.log(`FAIL ${message}`); process.exit(1); };

const explicitEnd = endArg && endArg !== "auto" ? Number(endArg) : undefined;
if (explicitEnd === undefined && AUTO_END[trackId] !== undefined && info.firstCornerEnd !== AUTO_END[trackId])
  fail(`${trackId}: the automatic end section is ${info.firstCornerEnd}, expected ${AUTO_END[trackId]}`);
const end = explicitEnd ?? info.firstCornerEnd!;
const sections = shared.road.sections.length;

function seeded(seed: number): () => number {
  return () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const sectionOf = (rl: RlEnv): number => rl.env.world.getRouteState(rl.env.v).section;

/** The first 400 frames of the 1:32.320 reference (runs/demo/ref.frames.json) as runs of `start+length:keys`, the keys as the digits steer (1 left, 2 right, 3 both), throttle
 *  (2 = the repress), drift, nitro, exceed. Its start swing (frames 46 to 126: steer, steer and drift, both keys and drift) reaches the first nitro at frame 188 on forest_I04
 *  without a wall (measured 2026-12-11, start-probe2.mjs on the secondary). */
const REFERENCE = "0+4:01000 4+1:00000 5+1:11000 6+1:21000 7+2:11000 9+1:21000 10+1:01000 11+1:11000 12+1:21000 13+2:11000 15+2:21000 17+1:01000 18+1:11000 19+1:21000 20+1:11000 21+2:21000 " +
  "23+14:11000 37+1:01000 38+1:11000 39+1:21000 40+6:01000 46+12:21000 58+21:21100 79+17:31100 96+6:11000 102+1:12000 103+23:11100 126+8:11000 134+1:01000 135+1:11000 136+5:01000 " +
  "141+1:21100 142+1:21000 143+1:01000 144+3:21000 147+9:21100 156+1:22100 157+1:01100 158+10:21100 168+3:21000 171+1:01000 172+2:21000 174+1:01000 175+4:21000 179+2:21100 " +
  "181+2:21000 183+5:21100 188+1:21110 189+3:21100 192+2:11000 194+2:11100 196+1:01100 197+3:11100 200+1:01100 201+5:11100 206+1:01100 207+1:11100 208+2:11000 210+1:01000 " +
  "211+3:11000 214+1:01000 215+8:11000 223+1:01000 224+4:11000 228+1:21000 229+1:01000 230+9:21000 239+1:01100 240+1:21100 241+3:21000 244+4:21100 248+4:21000 252+1:01000 " +
  "253+2:11000 255+1:01000 256+4:11000 260+1:01000 261+2:11000 263+2:01000 265+4:11000 269+1:01100 270+2:11100 272+2:01100 274+4:11100 278+1:01100 279+1:11100 280+4:01100 " +
  "284+1:11100 285+2:01100 287+1:21100 288+1:01100 289+3:21100 292+1:01100 293+3:21100 296+1:01100 297+2:21100 299+15:21000 314+2:01000 316+1:21000 317+1:01000 318+4:21000 " +
  "322+4:01000 326+6:21000 332+1:01000 333+4:21000 337+6:01000 343+9:21000 352+1:01000 353+6:11000 359+24:11100 383+1:12110 384+5:11100 389+1:01100 390+1:21100 391+1:11000 " +
  "392+2:21000 394+1:01000 395+2:21000 397+2:11000 399+1:01100";
const FRAMES: string[] = REFERENCE.split(" ").flatMap(run => { const [n, keys] = run.split("+")[1]!.split(":"); return Array<string>(Number(n)).fill(keys!); });
const STEER_BY_ROUTE_AT = 230;

/** How far the route point three sections ahead is to the kart's left (the sine of the angle; the left key, steer value 1, lowers it). */
function lateral(rl: RlEnv): number {
  const v = rl.env.v, ahead = info.next[info.next[info.next[sectionOf(rl)]!]!]!, t = info.gateOut[ahead]!.c, p = v.body.position, r = v.body.right;
  const dx = t.x - p.x, dy = t.y - p.y, dz = t.z - p.z;
  return (dx * r.x + dy * r.y + dz * r.z) / (Math.hypot(dx, dy, dz) || 1);
}

/** The scripted driver: the reference's frames up to frame STEER_BY_ROUTE_AT (they were made for another track from there on); then the throttle held and the kart steered
 *  back to the route (no drift), which takes it through the first corner on both tracks. The nitro key also every other decision while a slot is in hand (a held key does not
 *  fire it again). The drive and the start are deterministic, so every episode is the same race (a second one shows that it is). */
function driver(): (rl: RlEnv, slots: number) => number {
  let decision = 0;
  return (rl, slots) => {
    const f = decision++, toward = lateral(rl);
    const keys = f < STEER_BY_ROUTE_AT ? FRAMES[f]! : `${Math.abs(toward) > 0.03 ? (toward > 0 ? 1 : 2) : 0}1000`;
    const [steer, up, drift, boost, exceed] = keys.split("").map(Number) as [number, number, number, number, number];
    return encodeAction([steer, up === 2 ? 3 : up, drift, boost || (slots > 0 && decision % 2 === 0) ? 1 : 0, exceed]);
  };
}

let waitCharged = 0, slideDecisions = 0, slideTotal = 0, slideAfterClose = 0;
let decisions = 0, worst = 0, closed = 0, paidGauge = 0, paidAfterFirst = 0, nitroBonus = 0, gainAfterClose = 0, behindLine = 0, firstProblem = "";
let minWindow = Infinity, minBehind = Infinity;
const goSections = new Set<number>(), closeSections = new Set<number>(), closeSteps: number[] = [];
const problem = (text: string) => { firstProblem ||= text; };

for (let seed = 1; seed <= episodes; seed++) {
  const make = (startShape: object | undefined) => new RlEnv(shared, info, { repeat, maxSteps: 4000, officialProb: 1, rng: seeded(seed), finishAware: true, startShape,
    slipReward: SLIP_G > 0 ? SLIP_G : undefined } as any);
  const shape = { gaugeM: GAUGE_M, nitroM: NITRO_M, ...(WAIT_M > 0 ? { waitM: WAIT_M } : {}), ...(SLIDE > 0 ? { slide: SLIDE } : {}), ...(explicitEnd === undefined ? {} : { endSection: explicitEnd }) };
  const off = make(undefined), on = make(shape);
  off.reset(true); on.reset(true);
  if (typeof (on as any).startWindow !== "boolean") fail("the RlEnv has no startWindow flag (the patch changed?)");
  const next = driver();
  let gauge = Math.min(on.env.v.state.boostGauge, 1), boosters = on.env.v.state.nitro;
  const go = sectionOf(on);
  goSections.add(go);
  if (go < end) problem(`seed ${seed}: at GO the kart is in section ${go}, below the end section ${end}; the start is not behind the line`);
  let open = true, seenBelow = false, nitroPaid = false, windowLen = 0, behind = 0, closeStep = -1, afterClose = 0;
  for (let step = 1; step <= 2500; step++) {
    const action = next(off, off.env.v.state.nitro);
    const [rOff, dOff] = off.step(action), [rOn, dOn] = on.step(action);
    decisions++;
    if (dOff !== dOn) throw new Error(`seed ${seed} step ${step}: the episode end changed with the start rewards (${dOff} -> ${dOn})`);
    const st = on.env.v.state, g = Math.min(st.boostGauge, 1), b = st.nitro, phys = on.env.v.runtime.physicsState, section = sectionOf(on);
    const gain = (g - gauge) + Math.max(0, b - boosters);
    let expected = 0;
    // The slide pay the window adds (shape.slide): the setting of the decision is max(SLIP_G, SLIDE) if the window was open at its START, else SLIP_G (the same in both runs, so it cancels);
    // the pay conditions are kt-slip-check.ts's, read after the tick (one tick per decision): a drift in its trigger time or the first SLIP_PAID_S s of its gauge window, no booster
    // slot in hand, no nitro or dual booster burning, paying the sideways speed (in the trigger time at least SLIP_TRIGGER_FLOOR) x one tick.
    const rt = on.env.v.runtime, burning = phys === 3 || phys === 4 || phys === 10;
    if (SLIDE > 0 && rt.activeDrift && (rt.triggerPhase || rt.driftGaugeElapsed < SLIP_PAID_S) && b === 0 && !burning) {
      const paidSpeed = Math.max(Math.abs(rt.localRightSpeed), rt.triggerPhase ? SLIP_TRIGGER_FLOOR : 0);
      if (open) { const extra = REWARD_PER_M * (Math.max(SLIP_G, SLIDE) - SLIP_G) * paidSpeed * SLIP_TICK_S; expected += extra; slideDecisions++; slideTotal += extra; }
      else slideAfterClose++;  // paid at the ordinary setting only: the difference must show nothing
    }
    if (open) {
      windowLen++;
      if (!seenBelow && section >= end) behind++;
      expected += REWARD_PER_M * GAUGE_M * gain;
      if (gain !== 0) { paidGauge++; if (step >= 2) paidAfterFirst++; }
      if ((phys === 3 || phys === 4 || phys === 10) && !nitroPaid) { nitroPaid = true; nitroBonus++; expected += REWARD_PER_M * NITRO_M; }
      else if (!nitroPaid) { if (WAIT_M > 0) waitCharged++; expected -= REWARD_PER_M * WAIT_M * TICK_S; }  // the wait cost: open window, no nitro burned yet, not the firing decision
      if (section < end) seenBelow = true;
      else if (seenBelow) { open = false; closeStep = step; closeSections.add(section); closeSteps.push(step); closed++; if (section !== end) problem(`seed ${seed} step ${step}: closed in section ${section}, not ${end}`); }
    } else {
      afterClose++;
      if (gain !== 0) gainAfterClose++;
    }
    gauge = g; boosters = b;
    const got = rOn - rOff, diff = Math.abs(got - expected);
    worst = Math.max(worst, diff);
    if (diff > 1e-9) problem(`seed ${seed} step ${step} (section ${section}, ${open ? "window open" : closeStep > 0 ? "window closed" : "window open at this decision"}): the reward changed by ${got}, the formula says ${expected}`);
    if ((on as any).startWindow !== open) problem(`seed ${seed} step ${step} (section ${section}): the trainer's window is ${(on as any).startWindow}, the model's ${open}`);
    if ((off as any).startWindow) problem(`seed ${seed} step ${step}: the run with it off has a window`);
    if (dOn || afterClose >= AFTER_CLOSE) break;
  }
  minWindow = Math.min(minWindow, windowLen); minBehind = Math.min(minBehind, behind); behindLine += behind;
  console.log(`seed ${seed}: GO in section ${go}, ${closeStep > 0 ? `window closed at decision ${closeStep} (${(closeStep * TICK_S).toFixed(2)} s after GO)` : "window still open at the episode end"}; ` +
    `open ${windowLen} decisions, ${behind} of them behind the line; ${afterClose} decisions after the close; nitro bonus ${nitroPaid ? "paid" : "not reached"}`);
}

const secs = closeSteps.map(s => s * TICK_S);
const control = minWindow >= MIN_WINDOW && minBehind > 0 && paidAfterFirst >= MIN_PAID;
console.log(`RESULT ${trackId} (${sections} sections, end section ${end}${explicitEnd === undefined ? " auto" : " as set"}): ${decisions} decisions in ${episodes} episodes; GO in section ${[...goSections].join("/")}, ` +
  `window closed in ${closed} of ${episodes} (section ${[...closeSections].join("/") || "-"}, at decision ${closeSteps.length ? Math.min(...closeSteps) + "-" + Math.max(...closeSteps) : "-"}, ` +
  `${secs.length ? Math.min(...secs).toFixed(2) + "-" + Math.max(...secs).toFixed(2) : "-"} s after GO); shortest window ${minWindow} decisions, ${behindLine} decisions open while behind the line; ` +
  `paid gauge ${paidGauge} decisions (${paidAfterFirst} after the first), nitro bonus paid ${nitroBonus} times; wait cost ${WAIT_M} m/s charged in ${waitCharged} decisions; start slide pay ${SLIDE} (ordinary ${SLIP_G}) paid the extra in ${slideDecisions} decisions, ${slideTotal.toFixed(3)} reward in all, ${slideAfterClose} paid drift decisions after the close with no extra; ${gainAfterClose} decisions after the close gained gauge and paid nothing; ` +
  `the largest difference from the formula: ${worst.toExponential(2)}${firstProblem ? "; FIRST PROBLEM " + firstProblem : ""}`);
const startOk = !firstProblem && worst <= 1e-9 && closed * 2 >= episodes && control && nitroBonus > 0 && gainAfterClose > 0 && (WAIT_M === 0 ? waitCharged === 0 : waitCharged > 0) && (SLIDE === 0 ? slideDecisions === 0 : slideDecisions > 0);

// ---- the wall drive: wallScale (see the header). The model of the window and of the formula below is the one above, written out again for four runs in lockstep.
const WALL_STEER = Number(wallSteerArg ?? 2), BURST = Number(burstArg ?? 30), WALL_FROM = STEER_BY_ROUTE_AT + 5, WALL_AFTER = 450, SCALE = 0.25, MIN_WALL = 3;  // WALL_AFTER: decisions watched after the close
const ZERO = { wallPenalty: 0, wallSpeedPenalty: 0, localWallPenalty: 0, localSectionStart: 0, localSectionEnd: 9999, wallStretches: [] as object[] };
const TERMS: [string, object][] = [
  ["per-decision", { ...ZERO, wallPenalty: 10 }],
  ["speed-loss", { ...ZERO, wallSpeedPenalty: 2 }],
  ["local-section", { ...ZERO, localWallPenalty: 3 }],
  ["stretch", { ...ZERO, wallStretches: [{ from: 0, to: 9999, cost: 5 }] }],
  ["all four", { wallPenalty: 10, wallSpeedPenalty: 2, localWallPenalty: 3, localSectionStart: 0, localSectionEnd: 9999, wallStretches: [{ from: 0, to: 9999, cost: 5 }] }],
];

/** The existing drive up to WALL_FROM (the reference's start swing, then the route; breaking the swing off earlier spins the kart into a wall for good, measured, which never lets the
 *  window close), then the wall: WALL_STEER with the throttle held for BURST decisions, the other way for BURST decisions, the route steering until the window has closed
 *  (the kart is in a section at or past the end section after having been below it), then those two bursts and BURST decisions by the route, over and over. */
function wallDriver(): (rl: RlEnv, slots: number) => number {
  let decision = 0, seenBelow = false, closedAt = -1;
  return (rl, slots) => {
    const f = decision++, section = sectionOf(rl);
    if (section < end) seenBelow = true; else if (seenBelow && closedAt < 0) closedAt = f;
    // Before the close one wall burst and one burst the other way, from WALL_FROM; after it the same two and a burst by the route, over and over (the corner after the window is
    // where a wall is, and which side of the road it is on is not known beforehand).
    const phase = closedAt >= 0 ? (f - closedAt) % (3 * BURST) : f - WALL_FROM;
    const wall = phase >= 0 && phase < BURST, away = phase >= BURST && phase < 2 * BURST;  // the wall, then the other way for as long (a kart pressed against a wall does not come off by itself)
    const toward = lateral(rl);
    const routeKeys = `${Math.abs(toward) > (f < WALL_FROM ? 0.03 : 0.01) ? (toward > 0 ? 1 : 2) : 0}1000`;
    const keys = f < STEER_BY_ROUTE_AT ? FRAMES[f]! : f < WALL_FROM ? routeKeys : wall ? `${WALL_STEER}1000` : away ? `${3 - WALL_STEER}1000` : routeKeys;
    const [steer, up, drift, boost, exceed] = keys.split("").map(Number) as [number, number, number, number, number];
    return encodeAction([steer, up === 2 ? 3 : up, drift, boost || (slots > 0 && decision % 2 === 0) ? 1 : 0, exceed]);
  };
}

interface WallTally { inside: number; closing: number; after: number; steps: number; worst: number; problem: string }
const wallTallies = TERMS.map(([name]) => ({ name, inside: 0, closing: 0, after: 0, steps: 0, worst: 0, problem: "" } as WallTally & { name: string }));
TERMS.forEach(([name, costs], t) => {
  const tally = wallTallies[t]!;
  for (let seed = 1; seed <= episodes; seed++) {
    const make = (startShape: object | undefined, options: object) => new RlEnv(shared, info, { repeat, maxSteps: 4000, officialProb: 1, rng: seeded(seed), finishAware: true, startShape, ...options } as any);
    const shapeWith = (wallScale: number) => ({ gaugeM: GAUGE_M, nitroM: NITRO_M, ...(WAIT_M > 0 ? { waitM: WAIT_M } : {}), wallScale, ...(explicitEnd === undefined ? {} : { endSection: explicitEnd }) });
    const zero = make(undefined, ZERO), off = make(undefined, costs), on1 = make(shapeWith(1), costs), onS = make(shapeWith(SCALE), costs);
    for (const rl of [zero, off, on1, onS]) rl.reset(true);
    const next = wallDriver();
    let gauge = Math.min(on1.env.v.state.boostGauge, 1), boosters = on1.env.v.state.nitro;
    let open = true, seenBelow = false, nitroPaid = false, afterClose = 0, closeStep = -1;
    const wallRuns: number[] = [];
    for (let step = 1; step <= 2500; step++) {
      const action = next(off, off.env.v.state.nitro);
      const [rZero, dZero] = zero.step(action), [rOff, dOff] = off.step(action), [r1, d1] = on1.step(action), [rS, dS] = onS.step(action);
      if (dZero !== dOff || dOff !== d1 || d1 !== dS) throw new Error(`${name} seed ${seed} step ${step}: the episode end changed with the wall costs or the scale`);
      const wasOpen = open;  // the window's state at the START of this decision: it decides the scale
      const st = on1.env.v.state, g = Math.min(st.boostGauge, 1), b = st.nitro, phys = on1.env.v.runtime.physicsState, section = sectionOf(on1);
      let expected = 0;
      if (open) {
        expected += REWARD_PER_M * GAUGE_M * ((g - gauge) + Math.max(0, b - boosters));
        if ((phys === 3 || phys === 4 || phys === 10) && !nitroPaid) { nitroPaid = true; expected += REWARD_PER_M * NITRO_M; }
        else if (!nitroPaid) expected -= REWARD_PER_M * WAIT_M * TICK_S;
        if (section < end) seenBelow = true;
        else if (seenBelow) open = false;
      } else afterClose++;
      gauge = g; boosters = b;
      const wallCost = rZero - rOff;  // metres x REWARD_PER_M of this decision's wall costs, taken from the zeroed run
      if (wallCost < -1e-12) tally.problem ||= `${name} seed ${seed} step ${step}: a negative wall cost ${wallCost}`;
      const hit = wallCost > 1e-12;
      if (hit) { tally.steps++; if (!wasOpen) tally.after++; else if (!open) tally.closing++; else tally.inside++; }
      const d1Err = Math.abs((r1 - rOff) - expected), dSErr = Math.abs((rS - rOff) - (expected + (wasOpen ? (1 - SCALE) * wallCost : 0)));
      tally.worst = Math.max(tally.worst, d1Err, dSErr);
      if (d1Err > 1e-9) tally.problem ||= `${name} seed ${seed} step ${step}: with wallScale 1 the reward changed by ${r1 - rOff}, the formula says ${expected}`;
      if (dSErr > 1e-9) tally.problem ||= `${name} seed ${seed} step ${step} (window ${wasOpen ? "open" : "closed"} at its start, wall cost ${wallCost}): with wallScale ${SCALE} the reward changed by ${rS - rOff}, wanted ${expected + (wasOpen ? (1 - SCALE) * wallCost : 0)}`;
      if ((onS as any).startWindow !== open) tally.problem ||= `${name} seed ${seed} step ${step}: the trainer's window is ${(onS as any).startWindow}, the model's ${open}`;
      if (hit) { wallRuns.push(step); }
      if (!open && closeStep < 0) closeStep = step;
      if (dOff || afterClose >= WALL_AFTER) break;
    }
    if (t === TERMS.length - 1) console.log(`wall seed ${seed}: window closed at decision ${closeStep}, wall decisions ${wallRuns.length}${wallRuns.length ? ` from ${wallRuns[0]} to ${wallRuns[wallRuns.length - 1]}` : ""}, ${afterClose} decisions after the close`);
  }
});
const wallProblem = wallTallies.map(t => t.problem).find(Boolean) ?? "";
const wallVacuous = wallTallies.filter(t => t.inside < MIN_WALL || t.after < MIN_WALL).map(t => t.name);
console.log(`RESULT wall drive (wallScale ${SCALE} vs 1, steer ${WALL_STEER}, bursts of ${BURST}, ${episodes} episodes per term): ` +
  wallTallies.map(t => `${t.name}: wall decisions ${t.steps} (inside the window ${t.inside}, closing it ${t.closing}, after it ${t.after}, largest difference ${t.worst.toExponential(2)})`).join("; ") +
  `${wallProblem ? "; FIRST PROBLEM " + wallProblem : ""}${wallVacuous.length ? "; TOO FEW WALL DECISIONS inside or after the window (need " + MIN_WALL + ") in: " + wallVacuous.join(", ") : ""}`);
process.exit(startOk && !wallProblem && wallVacuous.length === 0 ? 0 : 1);
