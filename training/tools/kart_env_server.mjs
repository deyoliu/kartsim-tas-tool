// JSON-lines bridge around KartSim's headless KartEnvironment.
// One Node process hosts `count` envs that share the loaded physics runtime and
// track data (~850 MB per process, so batching envs per process saves memory).
// Launch (cwd does not matter):
//   node --import <kart-ai-lab>/src/bootstrap.mjs tools/kart_env_server.mjs
// Requests, one JSON object per line on stdin; every reply is one line:
//   {"cmd":"make","config":{...},"count":4,"controls":"legacy"|"keyboard","frames":2}
//       -> {"obs_size","action_space","actions","signature","track_length"}
//       legacy: kart-ai-lab's 12 discrete actions (action = int), 4 frames each.
//       keyboard: held keys [steer,up,shift,ctrl,charger] (action = int[5]) for
//       `frames` 16 ms frames; see keyboard-env.mjs.
//       "trace":true adds route ([[x,z],...] track centre line) to this reply and
//       trace[i] ([[x,z,t_s,kmh],...] every ~0.25 s) to step replies when env i finishes.
//   {"cmd":"reset","offsets":[o0,o1,...]}   -> {"obs":[[...],...]}
//   {"cmd":"step","actions":[a0,a1,...],"reset_offsets":[...]?}
//       -> {"obs","reward","done","truncated","result","terminal_obs"?,"trace"?}
//       With reset_offsets, a finished env is reset at once: obs holds the new
//       episode's first observation and terminal_obs[i] the final one.
//       With config.segmentFile (segment practice, see segmentEnv: segmentFrom/segmentTo, or segmentStarts [[from, to], ...]
//       and segmentPerturb) every episode starts mid-race from a snapshot;
//       with config.segmentTail step replies also carry reached[i]: env i has passed the segment's end.
//   {"cmd":"poses","index":0}               -> {"poses","timeMs"}: env i's pose every 16 ms frame since reset,
//       [elapsed_ms, x, z, y, qw, qx, qy, qz, status] (KartEnvironment.recordPose); input of tools/ksv-export.mjs.
//   {"cmd":"close"}                         -> process exits
// Failures reply {"error": "..."}.
import fs from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

// stdout carries the protocol only; route any library logging to stderr.
for (const level of ['log', 'info', 'debug', 'warn']) console[level] = (...args) => console.error(...args);

const lab = path.resolve(fileURLToPath(import.meta.url), '../../../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const { validateConfig, VEHICLES } = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import('../../tools/kart-vehicles.mjs');
const { KeyboardKartEnvironment, KEY_NVEC } = await import('../../tools/keyboard-env.mjs');
const { openRace } = await import('../../tools/race-core.mjs');
registerGameVehicles(VEHICLES);

/**
 * Segment practice (TAS repo #12). Every episode starts where a key file (TAS .frames.json, one [steer, up, shift, ctrl,
 * charger, down] per 16 ms frame from GO) has driven the kart at the start of one of `starts` ([from, to] frames, picked
 * at random per episode): each start is reached once and then restored from a race-core snapshot, so a reset costs
 * little re-driving. The episode ends when the kart reaches the route progress those keys have at that start's `to`
 * (reason 'segment', +20 like a finish), or after `seconds`. With `perturb` = n, three episodes in four drive the last n
 * frames before the start with one frame's steer or drift flipped, as the TAS bruteforce does before the AI drives on
 * (TAS repo tools/tas-handoff-probe.mjs). Reward and result are the race's; the result's timeMs counts from GO. With
 * `tail` the episode does not end at `to`: step replies carry `reached` instead, and the race goes on to the finish
 * (tools/segment_eval.py hands the rest of the race to another model).
 */
async function segmentEnv(c, frames, options, seg) {
  const race = await openRace({ track: c.trackId, vehicle: c.vehicleId, laps: c.laps });
  const { env, base } = race;
  const keys = JSON.parse(fs.readFileSync(seg.file, 'utf8'));
  const perturb = seg.perturb ?? 0;
  const starts = [...seg.starts].sort((x, y) => x[0] - y[0]);
  if (!starts.every(([from, to]) => Number.isInteger(from) && Number.isInteger(to) && from >= perturb && from < to && to <= keys.length))
    throw new Error(`segment frames must satisfy ${perturb} <= from < to <= ${keys.length}`);
  let n = 1; // fixed-seed discovery, as TasSession does
  const rand = () => (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648;
  race.discover(keys, (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1)));
  base.config = c; // openRace validated only track, vehicle and laps: the reward settings come from here
  Object.assign(env, options, { frames });
  env.reset(0);
  env.demo = keys; env.mid = true; env.midSeconds = seg.seconds;
  const drive = (a, b, flip = -1, col = 0) => {
    for (let f = a; f < b && !base.done; f++) {
      const k = keys[f];
      env.pressKeys(f !== flip ? k : col === 0 ? [k[0] ? 0 : 1, ...k.slice(1)] : [k[0], k[1], k[2] ? 0 : 1, ...k.slice(3)]);
      env.frame();
    }
  };
  const points = [];
  let at = 0;
  for (const [from, to] of starts) {
    const same = points.at(-1);
    if (same?.from === from && same.to === to) { points.push(same); continue; } // a repeated start weighs more, one snapshot
    drive(at, from - perturb); at = from - perturb;
    const snap = race.take();
    drive(at, to);
    points.push({ from, to, snap, end: base.courseProgress() });
    race.restore(snap);
  }
  /** Restore a random start, drive the last frames before it (one flipped, maybe) and start the practice clock. */
  const start = () => {
    const p = points[Math.floor(Math.random() * points.length)];
    race.restore(p.snap);
    const flip = perturb && Math.random() < 0.75 ? p.from - 1 - Math.floor(Math.random() * perturb) : -1;
    drive(p.from - perturb, p.from, flip, Math.random() < 0.5 ? 0 : 2);
    base.previousDistance = base.farthest = env.startDistance = base.courseProgress();
    base.lastProgressAt = env.practiceFrom = base.elapsed;
    return p.end;
  };
  return { env, start, end: start(), race, tail: seg.tail, reached: false };
}

let envs = [], segments = []; // segments[i]: env i's segment practice (segmentEnv), when configured
let keyboard = false;
let tracing = false;
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const round1 = v => Math.round(v * 10) / 10;
/** The finished episode's path [x, z, seconds], from the base env's frames [t_ms, x, z, ...]. */
function episodePath(env) {
  const points = []; let last = -Infinity;
  for (const f of (env.base ?? env).frames) {
    if (f[0] - last < 200) continue;
    points.push([round1(f[1]), round1(f[2]), Math.round(f[0] / 10) / 100, Math.round(f[4])]); last = f[0];
  }
  return points;
}
const isOffset = o => typeof o === 'number' && Number.isFinite(o) && Math.abs(o) <= 2;
function perEnv(list, name, valid) {
  if (!envs.length) throw new Error('make must come first');
  if (!Array.isArray(list) || list.length !== envs.length || !list.every(valid))
    throw new Error(`${name} must be an array of ${envs.length} valid values`);
  return list;
}

/** Env i's next episode: the segment start restored, or the env's own reset. */
function reset(i, offset) {
  const seg = segments[i];
  if (!seg) return envs[i].reset(offset);
  seg.end = seg.start(); seg.reached = false;
  return seg.env.observe();
}

const handlers = {
  async make({ config = {}, count = 1, controls = 'legacy', frames = 2, trace = false }) {
    if (!Number.isInteger(count) || count < 1 || count > 64) throw new Error('count must be 1–64');
    if (controls !== 'legacy' && controls !== 'keyboard') throw new Error(`unknown controls ${controls}`);
    if (!Number.isInteger(frames) || frames < 1 || frames > 8) throw new Error('frames must be 1–8');
    const c = validateConfig(config);
    // A demonstration: JSON list of action vectors, one per 16 ms frame from GO.
    const demo = config.demoFile ? JSON.parse(fs.readFileSync(config.demoFile, 'utf8')) : null;
    envs = []; segments = [];
    // Keyboard-only options are not kart-ai-lab config keys (validateConfig drops them).
    const options = { gaugeBonus: config.gaugeBonus ?? 0, timeCost: config.timeCost ?? 0.09375, holdThrottle: config.holdThrottle ?? false, guardRepress: config.guardRepress ?? false };
    if (config.segmentFile && controls !== 'keyboard') throw new Error('segment practice needs keyboard controls');
    for (let i = 0; i < count; i++) {
      if (config.segmentFile) {
        segments.push(await segmentEnv(c, frames, options, { file: config.segmentFile, starts: config.segmentStarts ?? [[config.segmentFrom, config.segmentTo]],
          perturb: config.segmentPerturb, seconds: config.segmentSeconds ?? 30, tail: config.segmentTail === true }));
        envs.push(segments.at(-1).env);
        continue;
      }
      const base = await sim.KartEnvironment.create(c);
      envs.push(controls === 'keyboard' ? new KeyboardKartEnvironment(base, frames, { ...options, startNudge: config.startNudge ?? 0, midStart: config.midStart ?? 0,
        midSeconds: config.midSeconds ?? 30, demo, demoStart: config.demoStart ?? 0, draws: Array.isArray(config.fixedDraws?.[0]) ? config.fixedDraws[i % config.fixedDraws.length] : config.fixedDraws }) : base);
    }
    keyboard = controls === 'keyboard';
    tracing = trace === true;
    const reply = keyboard
      ? { obs_size: envs[0].obsSize, action_space: { type: 'multidiscrete', nvec: KEY_NVEC },
          actions: ['steer', 'up', 'shift', 'ctrl', 'charger'], signature: envs[0].signature, track_length: envs[0].track.length }
      : { obs_size: sim.OBS_SIZE, action_space: { type: 'discrete', n: sim.ACTIONS.length },
          actions: sim.ACTIONS.map(a => a.name), signature: envs[0].signature, track_length: envs[0].track.length };
    if (tracing) reply.route = envs[0].track.route.map(([x, z]) => [round1(x), round1(z)]);
    return reply;
  },
  reset({ offsets }) {
    perEnv(offsets, 'offsets', isOffset);
    return { obs: envs.map((env, i) => reset(i, offsets[i])) };
  },
  step({ actions, reset_offsets }) {
    // Keyboard actions are validated by KeyboardKartEnvironment.step.
    perEnv(actions, 'actions', keyboard ? Array.isArray : a => Number.isInteger(a) && a >= 0 && a < sim.ACTIONS.length);
    if (reset_offsets !== undefined) perEnv(reset_offsets, 'reset_offsets', isOffset);
    const out = { obs: [], reward: [], done: [], truncated: [], result: [] };
    if (reset_offsets) out.terminal_obs = [];
    if (tracing) out.trace = [];
    if (segments.length) out.reached = [];
    envs.forEach((env, i) => {
      const t = env.step(actions[i]), seg = segments[i];
      if (seg && !t.done && !seg.reached && env.base.courseProgress() >= seg.end) {
        seg.reached = true;
        if (!seg.tail) {
          env.base.done = t.done = true; env.base.reason = 'segment'; t.reward += 20;
          t.result = { ...env.result(), midStart: false, completed: true };
        }
      }
      if (seg) out.reached.push(seg.reached);
      out.reward.push(t.reward); out.done.push(t.done); out.truncated.push(t.truncated);
      out.result.push(t.result ?? null);
      if (tracing) out.trace.push(t.done ? episodePath(env) : null);
      if (!reset_offsets) { out.obs.push(t.observation); return; }
      out.terminal_obs.push(t.done ? t.observation : null);
      out.obs.push(t.done ? reset(i, reset_offsets[i]) : t.observation);
    });
    return out;
  },
  poses({ index = 0 }) {
    const base = envs[index]?.base ?? envs[index];
    if (!base) throw new Error('make must come first');
    return { poses: base.poses, timeMs: base.elapsed };
  },
  close() { process.exit(0); },
};

const rl = readline.createInterface({ input: process.stdin });
// Requests are handled strictly in order: the client waits for each reply.
let queue = Promise.resolve();
rl.on('line', line => {
  queue = queue.then(async () => {
    try {
      const req = JSON.parse(line);
      const handler = handlers[req.cmd];
      if (!handler) throw new Error(`unknown cmd ${req.cmd}`);
      send(await handler(req));
    } catch (e) { send({ error: e?.message || String(e) }); }
  });
});
rl.on('close', () => process.exit(0));
