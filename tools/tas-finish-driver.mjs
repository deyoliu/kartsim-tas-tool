import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPolicy, drive, mulberry32 } from './tas-ai-driver.mjs';
import { validateInputs } from './tas-session.mjs';

const PROJECT = path.resolve(fileURLToPath(import.meta.url), '../..');
const FRAMES_PER_DECISION = 4;

export function guideVariants() {
  const out = [];
  for (const noise of [0, 0.03]) for (const seed of noise ? [1, 2, 3] : [0])
    for (const look of [0, 1, -1]) for (const brake of [true, false]) for (const nitro of [false, true])
      out.push({ look, brake, nitro, dead: 0.045, noise, seed });
  out.push({ look: 0, brake: true, nitro: false, dead: 0.12, noise: 0, seed: 0 });
  return out;
}

// kart-ai-lab's observe (external/KartSim/kart-ai-lab/src/simulator.mjs): [0] speed / 100 m/s, [4] nitro slots filled / 3, from [8] the route points ahead
// as (lateral, forward) pairs at 8, 20, 40, 75 and 120 m.
const OBS_SPEED = 0, OBS_NITRO_SLOTS = 4, OBS_ROUTE = 8, ROUTE_POINTS = 5;
const NEAR = 0, MID = 1, FAR = 2, TURN_POINT = 3; // indexes of the route points: 8, 20 and 40 m steer by speed; 75 m says how sharp the corner ahead is
const routeAngle = (obs, point) => Math.atan2(obs[OBS_ROUTE + 2 * point], obs[OBS_ROUTE + 2 * point + 1]);
const clampPoint = i => Math.max(0, Math.min(ROUTE_POINTS - 1, i));
function decide(obs, variant, rand, nitroReady) {
  const speed = obs[OBS_SPEED] * 100;
  const base = speed < 18 ? NEAR : speed < 45 ? MID : FAR;
  const angle = routeAngle(obs, clampPoint(base + variant.look));
  const turn = Math.abs(routeAngle(obs, TURN_POINT));
  let sign = Math.abs(angle) < variant.dead ? 0 : Math.sign(angle);
  if (variant.noise && rand() < variant.noise) sign = rand() < 0.5 ? -1 : 1;
  // A route point on the body's right side (positive lateral) is on the kart's left: press the left key (AGENTS.md, facts).
  const steer = sign > 0 ? 1 : sign < 0 ? 2 : 0;
  const slow = variant.brake && ((turn > 0.8 && speed > 30) || (Math.abs(angle) > 0.7 && speed > 18));
  const nitro = variant.nitro && nitroReady && obs[OBS_NITRO_SLOTS] > 0 && turn < 0.12 && !slow;
  return { keys: [steer, slow ? 0 : 1, 0, 0, 0, slow ? 1 : 0], nitro };
}

const inNitro = rt => rt.physicsState === 3 || rt.physicsState === 4 || rt.physicsState === 10;

const STUCK_FRAMES = 8000 / 16;

// Pure physics (race-core's step), not env.step: env.step's off-track rule belongs to training episodes (AGENTS.md) and ends
// desert_I03_rvs at frame 56, whose route gates sit one section off in the game too. Stops on the finish, 8 s without progress, or maxFrames.
export function guideDrive(race, variant, maxFrames) {
  const { env, base, step } = race, rand = variant.noise ? mulberry32(variant.seed) : null, keys = [];
  env.reset(0);
  let farthest = base.courseProgress(), progressAt = 0;
  const stuck = () => keys.length - progressAt > STUCK_FRAMES;
  for (let f = 0; f < maxFrames && !base.done && !stuck(); f += FRAMES_PER_DECISION) {
    const { keys: held, nitro } = decide(base.observe(), variant, rand, !inNitro(base.vehicle.runtime));
    for (let i = 0; i < FRAMES_PER_DECISION && !base.done; i++) {
      const frame = held.slice();
      if (nitro && i === 0) frame[3] = 1; // Ctrl is an edge: down on the first frame, up for the other three
      step(frame);
      keys.push(frame);
      const distance = base.courseProgress();
      if (distance > farthest + 1) { farthest = distance; progressAt = keys.length; }
    }
  }
  return { keys, finished: base.reason === 'finished', frames: keys.length, reason: base.reason || (stuck() ? 'stuck' : 'frames'),
    collisions: base.vehicle.runtime.resultCrashCount, timeMs: keys.length * 16 };
}

function summarize(race, keys) {
  const r = race.env.result();
  return { keys, finished: r.reason === 'finished', frames: keys.length, reason: r.reason || 'frames', collisions: r.collisions, timeMs: r.timeMs };
}

export function replay(race, keys) {
  const { env, base, step } = race;
  env.reset(0);
  let used = 0;
  for (; used < keys.length && !base.done; used++) step(keys[used]);
  return { keys: keys.slice(0, used), finished: base.reason === 'finished', frames: used, reason: base.reason || 'frames', collisions: base.vehicle.runtime.resultCrashCount, timeMs: used * 16 };
}

export function trainingKeys(track, kart) {
  const dir = path.join(PROJECT, 'training/runs/tool', `${track}~${kart}`);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const branch of fs.readdirSync(dir)) {
    const file = path.join(dir, branch, 'best.frames.json');
    if (!fs.existsSync(file)) continue;
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); out.push({ file, keys: validateInputs(Array.isArray(j) ? j : j.frames ?? j.inputs) }); } catch {}
  }
  return out;
}

/**
 * The finishing keys of a race (race-core openRace at the game's lap count), or the longest attempt.
 * Returns { finished, keys, frames, source, timeMs, collisions, reason, tried: [{ source, variant, finished, frames, reason }] }.
 */
export function findFinish(race, { track, kart, keysFile, budgetMs = 120000, maxFrames = 20000 } = {}) {
  const began = Date.now(), tried = [];
  let longest = null;
  const consider = (source, variant, run) => {
    tried.push({ source, variant, finished: run.finished, frames: run.frames, reason: run.reason });
    if (!run.finished && (!longest || run.frames > longest.frames)) longest = { ...run, source, variant };
    return run.finished ? { ...run, source, variant, tried } : null;
  };
  if (keysFile) {
    const j = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    const won = consider('given', path.basename(keysFile), replay(race, validateInputs(Array.isArray(j) ? j : j.frames ?? j.inputs)));
    if (won) return won;
  }
  for (const { file, keys } of trainingKeys(track, kart)) {
    const won = consider('training', path.basename(path.dirname(file)), replay(race, keys));
    if (won) return won;
  }
  const policyFile = path.join(PROJECT, 'runs/ai', `${track}.policy.json`);
  if (fs.existsSync(policyFile)) {
    race.env.reset(0);
    const policy = loadPolicy(policyFile), { keys, reason } = drive(race, policy, maxFrames);
    const won = consider('policy', path.basename(policyFile), { ...summarize(race, keys), reason });
    if (won) return won;
  }
  for (const variant of guideVariants()) {
    if (Date.now() - began > budgetMs) { tried.push({ source: 'guide', reason: 'budget' }); break; }
    const won = consider('guide', JSON.stringify(variant), guideDrive(race, variant, maxFrames));
    if (won) return won;
  }
  return { finished: false, ...(longest ?? { keys: [], frames: 0, reason: 'nothing tried' }), tried };
}
