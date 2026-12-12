// AI driver (#9): a policy network exported by training/tools/export_policy.py (JSON: MLP layers with tanh in
// between, argmax per action head) drives a race on from its current state. Desert keys cannot be replayed after an edit
// (the kart goes off the road within seconds whether the old keys are kept, shifted in time or picked by route progress),
// so the overnight optimizer lets the AI drive on from each new segment end, and the next segment is searched on that.
// The AI drives through the race env's own step (keyboard-env.mjs), with the trained run's frames per decision and key
// rules (holdThrottle, guardRepress), and the keys it pressed come back one per 16 ms frame, as the TAS stores them.
import fs from 'node:fs';
import { KT_FORMAT, loadKtPolicy, ktDrive } from './tas-kt-driver.mjs';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** The policy file, with its layers as Float64Array rows. A "format": "kart-train-v1" file is the official trainer's (tas-kt-driver.mjs). */
export function loadPolicy(file) {
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (p.format === KT_FORMAT) return loadKtPolicy(p);
  return { ...p, layers: p.layers.map(l => ({ w: l.w.map(r => Float64Array.from(r)), b: Float64Array.from(l.b) })) };
}

/** mulberry32: the seeded draws of a sampled drive (kart-core tas/ai.rs has the same). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Action for one observation: the argmax of each head, or with `rand` a draw from each head's softmax (as PPO samples). */
export function act(policy, obs, rand) {
  let x = Float64Array.from(obs.slice(0, policy.obsSize));
  policy.layers.forEach((l, i) => {
    const y = new Float64Array(l.b.length);
    for (let o = 0; o < y.length; o++) { let s = l.b[o]; const w = l.w[o]; for (let j = 0; j < x.length; j++) s += w[j] * x[j]; y[o] = i < policy.layers.length - 1 ? Math.tanh(s) : s; }
    x = y;
  });
  const action = []; let at = 0;
  for (const n of policy.heads) {
    let best = 0; for (let k = 1; k < n; k++) if (x[at + k] > x[at + best]) best = k;
    if (rand) {
      let sum = 0; const p = [];
      for (let k = 0; k < n; k++) { p.push(Math.exp(x[at + k] - x[at + best])); sum += p[k]; }
      let r = rand() * sum; best = n - 1;
      for (let k = 0; k < n; k++) { r -= p[k]; if (r < 0) { best = k; break; } }
    }
    action.push(best); at += n;
  }
  return action;
}

/**
 * Drive `race` (race-core openRace, at the state to drive from) with the policy until the race ends (finish, or the
 * env's off-track / stuck / clock rules) or `maxFrames` frames: { keys (6 values per frame), reason }. With `sample` (a seed)
 * the actions are drawn from the policy's softmax instead of its argmax.
 */
export function drive(race, policy, maxFrames = 20000, sample = null) {
  const rand = sample === null ? null : mulberry32(sample);
  if (policy.format === KT_FORMAT) return ktDrive(race, policy, maxFrames, rand);
  const { env, base } = race, saved = { frames: env.frames, holdThrottle: env.holdThrottle, guardRepress: env.guardRepress };
  Object.assign(env, { frames: policy.frames, holdThrottle: policy.holdThrottle, guardRepress: policy.guardRepress });
  // what a practice run starting here would have (keyboard-env followDemo)
  base.previousDistance = base.farthest = base.courseProgress(); base.lastProgressAt = base.elapsed;
  const log = env.keyLog.length;
  try {
    for (let f = 0; f < maxFrames && !base.done; f += policy.frames) env.step(act(policy, env.observe(), rand));
  } finally { Object.assign(env, saved); }
  const keys = [];
  for (let i = log; i < env.keyLog.length; i++) {
    const c = B64.indexOf(env.keyLog[i]), r = B64.indexOf(env.repressLog[i] ?? 'A');
    const held = [3, 2, 1, 0].map(bit => (r >> bit & 1 ? 2 : c >> bit & 1));
    for (let f = 0; f < policy.frames; f++) keys.push([c >> 4, ...held.map(k => (f === 0 ? k : Math.min(k, 1))), 0]); // a re-press is the first frame's
  }
  return { keys, reason: base.reason || (base.done ? 'done' : 'frames') };
}
