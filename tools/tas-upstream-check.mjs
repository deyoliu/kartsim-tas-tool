// The one check of issue #11's exporter: does UPSTREAM's own code take the exported file and race it to the same finish time?
//
//   node --import ./src/bootstrap.mjs ../../../tools/tas-upstream-check.mjs <exported.ai.json> --frames <keys.frames.json>
//        [--track t] [--kart id] [--laps n] [--web http://127.0.0.1:8790] [--hz 60] [--vs-model] [--no-obstacles] [--detail A-B]
//   --detail A-B: print both karts' position and velocity (and upstream's first automatic reset) for frames A..B
//   Run from external/KartSim/kart-ai-lab like tas-verify.mjs. Needs the TAS Vite (--web; the game page tas/game.html) and
//   playwright-core (PLAYWRIGHT_CORE=<package dir>). Exit 0 only when upstream finishes the race at our finish time.
//   --vs-model: the exit code follows the MODEL verdict instead: upstream's kart is bit for bit the exporter's model of the board's rules
//   (the tool's start, automatic dual booster off, the exported tapped frames) on every compared frame, and equals the tool's own session
//   frame by frame (the TOOL line: the tool and the board share one start and differ only by the dual-booster taps), the moving obstacles' collision
//   triangles are identical on every compared frame (a track with moving obstacles; --no-obstacles skips it), and upstream's status and
//   elapsedMs are what the model predicts (finished at the model's finish frame, or not finished). The key file need not finish in the tool.
//   For the obstacle hashes use --hz 62.5 (one 16 ms step per page frame; a page frame with two steps leaves a gap, which is reported).
//
// What runs is upstream's: parseAIInput (client/src/timeattack/ai-input-file.ts) reads the bytes, the game page starts the race the way the
// AI board does (a selection with an `aiRace` request: asset builder, applyRaceOptions with the automatic dual booster off, the AI input
// bridge in driving-input-bridge.ts, the lifecycle, captureAIResult in ai-race.ts) and the result is what captureAIResult hands to
// onResult: { status, elapsedMs = cursor * 16 } and the .ksv replay it encodes. What the page does instead of the browser: the virtual
// clock (tas/src/game/clock.ts) gives the frames, at --hz, and the stage is updated without drawing (the way tas/src/game/driver.ts
// ticks); the game's own AIFrameClock turns those frames into 16 ms steps. The server half (upload, `/api/ai-runs`) is not in the
// KartSim copy and is not run: the board's server stores the result the client computes.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TasSession } from './tas-session.mjs';
import { loadFrames, raceFrames } from './tas-export-upstream.mjs';

const say = line => process.stdout.write(`${line}\n`);
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790'), hz = Number(opt('hz', 60));
const framesFile = opt('frames');
const flag = name => { const i = args.indexOf(`--${name}`); if (i >= 0) args.splice(i, 1); return i >= 0; };
const vsModel = flag('vs-model'), noObstacles = flag('no-obstacles'), detail = opt('detail');
const [file] = args;
if (!file || !framesFile) { process.stderr.write('usage: tas-upstream-check.mjs <exported.ai.json> --frames <keys.frames.json> [--track t] [--kart id] [--laps n] [--web origin] [--hz 60]\n'); process.exit(2); }

const repo = path.resolve(fileURLToPath(import.meta.url), '../..');
const upstream = path.join(repo, 'external/KartSim/client/src/timeattack/ai-input-file.ts');

// 1. upstream's parser
const { parseAIInput } = await import(pathToFileURL(upstream).href);
const bytes = new Uint8Array(fs.readFileSync(file));
const input = parseAIInput(bytes);
say(`upstream parseAIInput accepts it: ${input.trackId} kart ${input.kartId} laps ${input.laps} speed ${input.speed} booster ${input.booster} slot ${input.startSlot}, ${input.ticks.length} ticks (${input.durationMs} ms), ${input.ticks.flat().length} edges`);

// 2. our finish time, from the key file itself (the tool's physics, not from the exported file's own claims)
const ours = loadFrames(framesFile);
const track = opt('track', ours.track ?? input.trackId), kart = Number(opt('kart', ours.kart ?? input.kartId)), laps = Number(opt('laps', ours.laps ?? input.laps));
const session = await TasSession.create({ track, vehicle: kart, laps, inputs: ours.frames });
const ourMs = session.finishFrame === null ? null : session.finishFrame * 16;
say(ourMs === null ? `our run (tool physics, ${framesFile}): does not finish in the tool` : `our run (tool physics, ${framesFile}): finish frame ${session.finishFrame} = ${ourMs} ms`);
if (ourMs === null && !vsModel) throw new Error('our key file does not finish in the tool (--vs-model compares with the model instead)');

// 3. upstream's race: the game page, with the AI request
const aiModule = '/@fs/' + fs.realpathSync(upstream).replaceAll('\\', '/');
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
let result;
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  page.on('pageerror', e => say(`page error: ${String(e).slice(0, 300)}`));
  await page.addInitScript(({ module, parsed }) => {
    window.__ai = { parsed, request: null, result: null };
    // The game page boots through app.startRace(app.session.selection) (tas/src/game/boot.ts). The board starts the same call with an
    // `aiRace` request in the selection (ready-ai-ranking.ts start()), so the request goes in right there.
    const define = Object.defineProperty;
    Object.defineProperty = function (target, key, descriptor) {
      if (target === window && key === '__kartRenderQaApp' && descriptor?.set) {
        const set = descriptor.set;
        descriptor = { ...descriptor, set(app) {
          const startRace = app.startRace;
          app.startRace = async function (selection) {
            const { AIFrameClock } = await import(module);
            const request = { id: 1, input: window.__ai.parsed, cursor: 0, clock: new AIFrameClock(), restore() {}, onReturn() {},
              onResult(res, replay) { window.__ai.result = { ...res, replayBytes: replay ? replay.length : 0 }; } };
            window.__ai.request = request;
            selection.aiRace = request;
            return startRace.call(this, selection);
          };
          return set.call(this, app);
        } };
      }
      return define.call(this, target, key, descriptor);
    };
  }, { module: aiModule, parsed: input });
  await page.goto(`${web}/game.html?track=${track}&vehicle=${kart}`, { timeout: 180000 });
  await page.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000 });
  const error = await page.evaluate(() => window.__gameError);
  if (error) throw new Error(error);
  result = await page.evaluate(async ({ hz, maxMs, hashModule }) => {
    const { clock } = await import('/src/game/clock.ts');
    const { obstacleHash } = hashModule ? await import(hashModule) : {};
    const app = window.__kartRenderQaApp, presenter = app.presenter, request = window.__ai.request;
    if (!request) throw new Error('the AI request never reached startRace');
    Object.getPrototypeOf(app).returnToReady = async () => undefined; // as driver.ts: the game would leave the race for Ready on its own
    const noAudio = new Proxy({}, { get: () => () => undefined });
    let t = 100000;
    clock.set(t);
    presenter.stages.enter();
    const stage = presenter.currentRaceStage;
    stage.restartRace(); // the game's own restart: lifecycle, the AI request (resetAIRace), the countdown
    if (stage.action2D) stage.action2D.scheduleStart = () => undefined; // no 3-2-1 banner, as driver.ts
    const physics = app.session.physics;
    const rules = { dualBoostAuto: physics.dualBoostAuto, dualBoostAutoArm: physics.dualBoostAutoArm, lapTarget: app.track.data.lapTarget };
    const step = 1000 / hz;
    let frames = 0;
    // positions[k] = the kart after the k-th AI step (what tas-verify.mjs compares). The game increments the cursor right after a step's
    // physics, so the position is read when it does (the game's own clock can take two steps in one page frame).
    const positions = [], velocities = [];
    let firstReset = null;
    // the times of the game's own AI clock steps (the countdown included): what the physics is stepped with
    const steps = [], advance = request.clock.advance.bind(request.clock);
    request.clock.advance = (wall, paused, run, boundary) => advance(wall, paused, now => { steps.push(now); return run(now); }, boundary);
    let cursor = request.cursor;
    Object.defineProperty(request, 'cursor', { configurable: true, get: () => cursor,
      set(value) {
        cursor = value; const p = physics.body.position, v = physics.body.linearVelocity; positions[value] = [p.x, p.y, p.z]; velocities[value] = [v.x, v.y, v.z];
        if (firstReset === null && (app.session.speedResetState?.phase ?? 0) !== 0) firstReset = value; // the game's automatic reset (timeattack/automatic-reset.ts)
      } });
    // The moving obstacles' collision triangles the animators hold after each page frame, by the input cursor then (driver.ts verify() reads
    // the same thing after a tick). Index 0 is the last frame that still had cursor 0 (GO's). A page frame with two steps leaves a gap.
    const animators = () => presenter.currentRaceStage.host.getTrack().data.obstacleAnimators ?? [];
    const obstacleHashes = [], obstacleCounts = [];
    const noteObstacles = () => {
      if (!obstacleHash) return;
      const triangles = animators().flatMap(a => a.updateSnapshot());
      obstacleHashes[request.cursor] = obstacleHash(triangles); obstacleCounts[request.cursor] = triangles.length;
    };
    for (; !request.result && frames * step < maxMs; frames++) {
      clock.set(t);
      const nowMs = Math.trunc(t) >>> 0;
      presenter.redrawOnly = false;
      presenter.frameTimeSeconds = Math.max(0, nowMs / 1000 - presenter.previousRenderTime);
      presenter.previousRenderTime = nowMs / 1000;
      presenter.stages.enter();
      const kartAudio = app.audio.kartAudio;
      app.audio.kartAudio = noAudio;
      try { presenter.stages.update({ nowMs, rawMs: nowMs }); } finally { app.audio.kartAudio = kartAudio; }
      noteObstacles();
      t += step;
    }
    const route = app.track.getRouteState(physics), lifecycle = app.session.lifecycle;
    const end = { phase: lifecycle.phase, lap: route.lap, lapTarget: app.track.data.lapTarget, distance: route.distance, finishElapsedMs: lifecycle.finishElapsedMs };
    const go = lifecycle.startAtMs, countdown = steps.filter(n => n <= go), deltas = {};
    countdown.forEach((n, i) => { if (i) deltas[n - countdown[i - 1]] = (deltas[n - countdown[i - 1]] ?? 0) + 1; });
    const first = steps.filter(n => n > go).slice(0, 3).map(n => n - go);
    return { rules, end, countdown: { steps: countdown.length, deltas, startAtMs: go, firstRaceStepsAfterGo: first }, frames, positions, velocities, firstReset, cursor: request.cursor, result: request.result ?? null, error: request.error ?? null, onResult: window.__ai.result,
      animatorCount: animators().length, obstacleHashes, obstacleCounts };
  }, { hz, maxMs: 7000 + input.durationMs + 20000, hashModule: noObstacles ? null : '/@fs/' + fs.realpathSync(path.join(repo, 'tools/tas-obstacle-hash.mjs')).replaceAll('\\', '/') });
  await page.close();
} finally {
  await browser.close();
}

say(`upstream's race rules in the page: automatic dual booster ${result.rules.dualBoostAuto ? 'ON' : 'off'} (arm ${result.rules.dualBoostAutoArm}), laps ${result.rules.lapTarget}; ${result.frames} page frames at ${hz} Hz, input cursor ${result.cursor}`);
say(`upstream's countdown: ${JSON.stringify(result.countdown)}`);
say(`upstream's state when the input ended: ${JSON.stringify(result.end)}`);
if (result.error) say(`upstream reported an error: ${result.error}`);
let toolIdentical = false;
{
  // where upstream's kart leaves the tool's: the same comparison tas-verify.mjs makes (float32 telemetry), frame k = after k steps
  const diffs = [];
  for (let k = 1; k < result.positions.length && k < session.cols.x.length; k++) {
    const [x, y, z] = result.positions[k] ?? [NaN, NaN, NaN];
    diffs.push(Math.hypot(Math.fround(x) - session.cols.x[k], Math.fround(y) - session.cols.y[k], Math.fround(z) - session.cols.z[k]));
  }
  const first = diffs.findIndex(d => !(d <= 1e-4)) + 1, max = Math.max(...diffs);
  // The tool and the board share one start; the tool's rules differ from the board's only by the automatic dual booster (the exported taps
  // replace it), so the two karts are expected identical in the tool's float32 telemetry, frame for frame.
  toolIdentical = diffs.length > 1 && diffs.every(d => d === 0);
  say(`positions against the tool: ${diffs.length} frames compared, ${diffs.filter(d => d === 0).length} identical in float32 telemetry, largest difference ${max.toExponential(2)} m, ${first ? `first above 1e-4 m at frame ${first} (${diffs[first - 1].toExponential(2)} m; frames ${first + 1}, ${first + 10}, ${first + 100}: ${[1, 10, 100].map(n => (diffs[first - 1 + n] ?? NaN).toExponential(2)).join(', ')})` : 'none above 1e-4 m'}`);
}
{
  // the exporter's model of the board's rules (the tool's start, automatic dual booster off) on the frames the file was made from:
  // exact equality with upstream's kart says the model is the board's physics, and the exporter's prediction can be believed
  const written = JSON.parse(Buffer.from(bytes).toString('utf8')).tas?.frames;
  if (written) {
    const model = await raceFrames({ rc: session.race, kart, frames: written, dualAuto: false });
    let exact = 0, max = 0, maxAt = 0, firstDiff = null;
    const n = Math.min(result.positions.length, model.xs.length);
    for (let k = 1; k < n; k++) {
      const [x, y, z] = result.positions[k] ?? [NaN, NaN, NaN];
      const d = Math.hypot(x - model.xs[k], y - model.ys[k], z - model.zs[k]);
      if (d === 0) exact++; else if (firstDiff === null) firstDiff = k;
      if (!(d <= max)) { max = d; maxAt = k; }
    }
    say(`positions against the exporter's model of the board's rules: ${n - 1} frames compared, ${exact} identical, largest difference ${max.toExponential(2)} m${max ? ` (frame ${maxAt})` : ''}, first difference ${firstDiff ?? 'none'}; `
      + `upstream stepped ${result.positions.length - 1} frames, the model ${model.xs.length - 1} (${model.xs.length === result.positions.length ? 'the same' : 'different'})`);
    // the outcome the model predicts: upstream's lifecycle sees the finish after the finishing step (the file has one tick more than the finish frame)
    say(`upstream's first automatic reset (speedResetState): ${result.firstReset ?? 'none'}`);
    if (detail) {
      const [from, to] = detail.split('-').map(Number), f = n => n.toPrecision(10), vec = a => (a ? a.map(f).join(' ') : 'none');
      for (let k = from; k <= to; k++) say(`frame ${k}: upstream pos ${vec(result.positions[k])} vel ${vec(result.velocities[k])} | model pos ${vec([model.xs[k], model.ys[k], model.zs[k]])} vel ${vec(model.vs[k])}`);
    }
    const predicted = model.finishFrame === null ? { status: 'not finished', elapsedMs: null } : { status: 'finished', elapsedMs: model.finishFrame * 16 };
    say(`the model's predicted outcome: ${predicted.status}${predicted.elapsedMs === null ? ` (model race ended: ${model.reason})` : `, finish frame ${model.finishFrame}, elapsedMs ${predicted.elapsedMs}`}`);
    const r = result.onResult;
    const outcomeSame = !!r && (predicted.status === 'finished' ? r.status === 'finished' && r.elapsedMs === predicted.elapsedMs : r.status !== 'finished');
    // the obstacles' collision triangles, frame by frame (only when upstream's track has animators)
    let obstacles = null;
    if (result.animatorCount > 0 && !noObstacles) {
      const modelObs = await raceFrames({ rc: session.race, kart, frames: written, dualAuto: false, obstacles: true });
      let compared = 0, gaps = 0, first = null;
      const m = Math.min(result.obstacleHashes.length, modelObs.obstacles.hash.length);
      for (let k = 0; k < m; k++) {
        if (result.obstacleHashes[k] == null) { gaps++; continue; }
        if (result.obstacleHashes[k] !== modelObs.obstacles.hash[k] || result.obstacleCounts[k] !== modelObs.obstacles.count[k]) { first ??= k; break; }
        compared++;
      }
      obstacles = { animators: result.animatorCount, compared, gaps, first, triangles: modelObs.obstacles.count[0], moved: new Set(modelObs.obstacles.hash).size };
      say(`obstacle triangles against the model: ${result.animatorCount} animators, ${obstacles.triangles} triangles at GO, ${compared} frames compared identical, ${gaps} gaps (page frames with two steps), first difference ${first ?? 'none'}; ${obstacles.moved} distinct states in the model's race`);
    } else say(`obstacle triangles: ${noObstacles ? 'skipped (--no-obstacles)' : 'the track has no moving obstacle animators'}`);
    const modelPass = firstDiff === null && max === 0 && n > 1 && outcomeSame && (!obstacles || (obstacles.first === null && obstacles.compared > 0));
    say(`${modelPass ? 'MODEL PASS' : 'MODEL DIFFERENT'}: ${n - 1} positions ${firstDiff === null ? 'identical' : 'differ from frame ' + firstDiff}, outcome upstream ${r ? `${r.status} ${r.elapsedMs} ms` : 'none'} vs model ${predicted.status}${predicted.elapsedMs === null ? '' : ` ${predicted.elapsedMs} ms`}${obstacles ? `, obstacles ${obstacles.first === null ? 'identical' : 'differ from frame ' + obstacles.first}` : ''}`);
    say(`${toolIdentical ? 'TOOL SAME' : 'TOOL DIFFERENT'}: upstream's AI path ${toolIdentical ? 'equals' : 'does not equal'} the tool's own session frame by frame (the tool's rules and the board's differ only by the dual-booster taps)`);
    if (vsModel) process.exitCode = modelPass && toolIdentical ? 0 : 1;
  }
}
const r = result.onResult;
say(r ? `upstream's result: status ${r.status}, elapsedMs ${r.elapsedMs}, runMs ${r.runMs}, replay ${r.replayBytes} bytes` : 'upstream gave no result');
const same = !!r && r.status === 'finished' && r.elapsedMs === ourMs && result.rules.dualBoostAuto === false;
say(`${same ? 'SAME' : 'DIFFERENT'}: ours ${ourMs ?? 'no finish'} ms, upstream ${r ? r.elapsedMs : 'none'} ms${r && ourMs !== null ? ` (${r.elapsedMs - ourMs >= 0 ? '+' : ''}${(r.elapsedMs - ourMs) / 16} frames)` : ''}`);
if (!vsModel) process.exitCode = same ? 0 : 1;
