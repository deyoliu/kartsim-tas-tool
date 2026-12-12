// Keyboard-faithful controls on top of kart-ai-lab's KartEnvironment.
//
// kart-ai-lab drives with 12 fixed key combos held 64 ms and synthesizes driving
// commands itself, so it never fires 瞬间加速 (the 迅 charger key), rarely fires the
// drift-exit boost (needs forward re-pressed within 0.5 s of a drift) and has no
// start booster. Here the agent holds real keys; the game's own
// DrivingInputAccumulator turns key edges into driving commands, routed the way
// timeattack/driving-input-bridge.ts routes them in a time-attack race.
//
// Action: [steer 0=none 1=left 2=right 3=both, up, shift(drift), ctrl(nitro), charger],
// held for `frames` 16 ms physics frames. An optional 6th value is the down (reverse) key, 0-2 like
// the others: the TAS tool sends it, training's action space leaves it out (it reads as released). With both steer keys held the
// one pressed last steers (driving-input.ts): 1 -> 3 counter-steers right, 2 -> 3 left, and the
// drift keeps going, while releasing a steer key ends it. This is how a player counter-steers
// inside a drift.
// The other four keys take 0 released, 1 held, 2 re-pressed: a key already held is released and
// pressed again at the decision's start (otherwise 2 is a plain press). The reference 1:32.320
// keys do this 37 times with up (release and press in the same ms: the drift-exit boost without
// losing a frame of throttle) and tap the charger on consecutive frames.
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const client = path.resolve(fileURLToPath(import.meta.url), '../../external/KartSim/client/src');
const { DrivingInputAccumulator, DrivingAction: A } =
  await import(pathToFileURL(path.join(client, 'input/driving-input.ts')).href);
const { WarpNextController } = await import(pathToFileURL(path.join(client, 'vehicle/warp-next-controller.ts')).href);
const { VEHICLES } = await import(pathToFileURL(path.resolve(client, '../../kart-ai-lab/src/config.mjs')).href);
const { WarpNext } = await import('./warp-next.mjs');
const { MovingObstacles, START_OBSTACLE_PHASE_MS } = await import('./moving-obstacles.mjs');
const { TransformAnimation } = await import('./transform-animation.mjs');
const { kartVisual, kartCollision } = await import('./kart-visual.mjs');
await import('./fast-track-query.mjs'); // swaps in the faster, bit-identical StaticTrackSurface.queryBest

export const KEY_NVEC = [4, 3, 3, 3, 3];
const START_WINDOW_MS = 100; // lifecycle.ts isStartBoosterWindow: start ± 100 ms
const clamp = (v, min = -1, max = 1) => Math.max(min, Math.min(max, v));
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** 0 driving, 1 drifting, 2 drift-exit boost, 3 nitro (incl. dual/team); +4 while instant acceleration runs. */
function stateCode(rt) {
  const s = rt.physicsState;
  const kind = s === 3 || s === 4 || s === 10 ? 3 : s === 2 ? 2 : rt.activeDrift ? 1 : 0;
  return kind + (rt.instantAccelerationActive ? 4 : 0);
}

// Key slots: [action id, value read from the action vector].
const KEYS = [
  [A.SteerLeft, a => a[0] === 1 || a[0] === 3], [A.SteerRight, a => a[0] === 2 || a[0] === 3],
  [A.Forward, a => a[1] >= 1], [A.Drift, a => a[2] >= 1],
  [A.UseItemOrBooster, a => a[3] >= 1], [A.GaugeState, a => a[4] >= 1],
  [A.Reverse, a => a[5] >= 1],
];
const REPRESS = 2;

export class KeyboardKartEnvironment {
  /** base: a kart-ai-lab KartEnvironment (owns track, vehicle, world, progress, records). */
  /**
   * gaugeBonus: reward per drift-gauge bar earned (see earnedBars); 0 = progress reward only.
   * midStart: share of episodes that start mid-course (see placeMidCourse) and last midSeconds.
   * demo, demoStart: a demonstration (one action vector per 16 ms frame from GO) and the share of
   *   episodes that first replay a random-length prefix of it, then hand over for midSeconds.
   */
  constructor(base, frames, { gaugeBonus = 0, timeCost = 0.09375, holdThrottle = false, guardRepress = false, startNudge = 0, midStart = 0, midSeconds = 30, demo = null, demoStart = 0, draws = null } = {}) {
    this.draws = draws && [...draws]; // test hook: the random draws, consumed in order instead of Math.random (the Rust env server's `fixedDraws`)
    this.demo = demo;
    this.demoStart = demo ? demoStart : 0;
    this.base = base;
    this.frames = frames;
    this.gaugeBonus = gaugeBonus;
    // Releasing forward ends any boost (vehicle-commands.ts forward-up: physicsState = 0), so a nitro
    // dies with its ~2.5 s left on a one-step lift (a re-press lifts too). holdThrottle keeps forward held
    // while a nitro runs, except a re-press in the nitro's last 1.5 s: the small-boost link the 1:32 run
    // fires as a nitro ends (14 of its 19 small boosts, all with <= 1.4 s of nitro left).
    this.holdThrottle = holdThrottle;
    // A re-press is forward-up then forward-down: the up ends any boost, and only a down inside the
    // drift-exit window (driftLifecycleB50 > 0) starts a small boost (vehicle-commands.ts). guardRepress
    // turns a re-press outside that window into a hold while any boost runs: v10c's 135.456 s race lost
    // 20.5 s of nitro to 21 such re-presses (tools/nitro-audit.mjs).
    this.guardRepress = guardRepress;
    // Evaluation only: move the kart this many metres in a random horizontal direction at GO. The real
    // game's countdown settles the kart ~1e-4 m away from this start (tools/tas-robustness.mjs).
    this.startNudge = startNudge;
    this.timeCost = timeCost; // reward per second of race clock (0.09375 = kart-ai-lab's 0.006 per 64 ms step)
    this.midStart = midStart;
    this.midSeconds = midSeconds;
    // Rebuild the kart as the game does: real visual settings and collision box instead of
    // kart-ai-lab's placeholders, and the transform animation written back every frame below.
    const r = base.r, id = base.config.vehicleId, visual = kartVisual(id);
    const spec = r.bundledVehicleSpecCatalog().lookup(id, 7).spec;
    base.vehicle = new r.AL(r.vehiclePhysicsParameters(spec, visual, VEHICLES.find(v => v.id === id).grade), kartCollision(spec, visual.box));
    base.reset();
    this.obstacles = MovingObstacles.of(base.track.movables ?? []); // null without moving obstacles
    this.warp = new WarpNext(WarpNextController, {
      vehicle: () => base.vehicle, world: () => base.world, coordinator: () => base.coordinator, now: () => base.now,
    });
    this.animation = new TransformAnimation(visual, base.vehicle.tuning.useTransformBooster === true);
    this.obsSize = base.observe().length + 21 + 33 + 11 + 3; // 96 with kart-ai-lab's 28
  }

  random() {
    if (!this.draws) return Math.random();
    if (!this.draws.length) throw new Error('fixedDraws ran out');
    return this.draws.shift();
  }

  reset(offset = 0) {
    this.obstacles?.stop();
    this.base.reset(offset);
    this.warp.reset();
    this.placeAtStart(offset);
    if (this.startNudge) {
      const p = this.base.vehicle.body.position, a = this.random() * 2 * Math.PI;
      p.x += this.startNudge * Math.cos(a); p.z += this.startNudge * Math.sin(a);
    }
    const roll = this.random(), fromDemo = roll < this.demoStart;
    this.mid = roll < this.demoStart + this.midStart;
    if (this.mid && !fromDemo) this.placeMidCourse();
    this.animation.reset(this.base.now);
    this.base.vehicle.setAnimationSlot(0);
    if (!this.mid || fromDemo) this.countdown();
    this.input = new DrivingInputAccumulator();
    this.held = KEYS.map(() => false);
    this.startNow = this.mid && !fromDemo ? -Infinity : this.base.now; // the race starts at reset: elapsed 0 == GO
    // Technique use this episode: nitros, drift-exit boosts (小噴), instant accelerations,
    // and frames spent in any boost (physics state 2/3/4/10 or instant acceleration).
    this.stats = { nitros: 0, smallBoosts: 0, instants: 0, boostFrames: 0, slideFrames: 0, frames: 0 };
    this.barsSpent = 0;
    this.accel = {}; this.prevKmh = null;
    this.prevState = 0; this.prevInstant = false;
    // Per decision, one character each: held keys (panel HUD replay), keys re-pressed (B64 of the
    // low four key bits) and what the kart was doing.
    this.keyLog = []; this.repressLog = []; this.stateLog = [];
    this.practiceFrom = this.base.elapsed;
    if (fromDemo) this.followDemo(Math.floor(this.random() * this.demo.length * 0.97));
    return this.observe();
  }

  /**
   * The 7 s countdown before GO, the AI board's (issue #11: a result must be valid on upstream's board as it is, so the board's start is the
   * tool's only start; it was the game's own countdown until 2026-12-12, which settles the locked kart differently and sent 127 of 299 ok
   * tracks elsewhere within 300 frames). It is how upstream's own AI clock drives a race (ai-input-file.ts AIFrameClock, ai-race.test.ts
   * 'now += now === 7992 ? 8 : 16'): the kart is locked (setRaceMotionLocked), the first step at GO - 7000 only sets the race clock, then 437
   * steps of 16 ms, GO - 6984 ... GO - 8, so the last one falls 8 ms before GO. GO's step only releases the lock and synchronizes the vehicle
   * clock (driving-loop.ts: "GO establishes the physics anchor; input tick zero advances the following 16 ms"), it does not step the physics.
   * Physics runs through the whole countdown, so the locked kart settles; moving obstacles run all through it, anchored at GO - 464 ms
   * (resetSceneClock, tools/moving-obstacles.mjs).
   */
  countdown() {
    const b = this.base, v = b.vehicle, input = b.previousInput, go = b.now, o = this.obstacles;
    v.setRaceMotionLocked(true);
    v.clock.lastMs = 0; // restartRace resets the clock: the first tick only sets it
    o?.start(b.world, go - START_OBSTACLE_PHASE_MS);
    b.coordinator.run(go - 7000, input);
    o?.render(go - 7000);
    for (let t = go - 7000 + 16; t < go; t += 16) {
      b.coordinator.run(t, input);
      o?.render(t);
    }
    v.setRaceMotionLocked(false);
    v.synchronizeClock(go);
    o?.render(go);
    b.frames.length = 0; b.poses.length = 0; b.recordPose(); b.record(); // GO's pose is the settled one
  }

  /**
   * Put the kart where the game's time attack does (timeattack/start-grid.ts placeAtStart): on the
   * start frame with its full basis (resetFromRouteFrame), `offset` m along body.right (the grid
   * slot offset), snapped to the ground by a ray from 10 m above. kart-ai-lab's reset drops it
   * from 0.3 m above instead; that landing alone puts the reference 1:32.320 keys into a wall 4.7 s
   * after GO. Then the rest of kart-ai-lab's reset at the new place.
   */
  placeAtStart(offset) {
    const b = this.base, v = b.vehicle, w = b.world, f = Math.fround;
    v.resetFromRouteFrame(b.track.data.start);
    const p = v.body.position, r = v.body.right;
    const slot = { x: f(f(r.x * offset) + p.x), y: f(f(r.y * offset) + p.y), z: f(f(r.z * offset) + p.z) };
    const ground = w.rayQuery({ x: slot.x, y: f(slot.y + 10), z: slot.z }, { x: 0, y: -100, z: 0 }, false);
    v.body.position = ground ? { ...ground.point } : slot;
    w.resetRouteState(v, v.body.position);
    b.coordinator = new b.r.NormalRaceCoordinator('training', w, v, this.warp.tag,
      { isSoloMode: t => t === 'training', isMultiplayerMode: () => false });
    b.coordinator.run(b.now, b.previousInput);
    b.previousDistance = b.farthest = b.courseProgress();
    b.reference?.reset(); b.reference?.locate(v.body.position);
    b.frames.length = 0; b.poses.length = 0; b.recordPose(); b.record();
  }

  /** Drive the demonstration's first `frames` frames, then start the practice run there. */
  followDemo(frames) {
    const b = this.base;
    for (let i = 0; i < frames && !b.done; i++) {
      this.pressKeys(this.demo[i]);
      this.frame();
    }
    b.previousDistance = b.farthest = this.startDistance = b.courseProgress();
    b.lastProgressAt = this.practiceFrom = b.elapsed;
  }

  /** One 16 ms physics frame with the keys held now. */
  frame() {
    const b = this.base, v = b.vehicle;
    b.now += 16; b.elapsed += 16;
    const slotsBefore = this.filledSlots();
    b.coordinator.run(b.now, this.input.snapshot());
    this.obstacles?.render(b.now);
    this.barsSpent += Math.max(0, slotsBefore - this.filledSlots()); // nitro used this frame
    v.updateModeInventory();
    this.warp.tick(); // driving-loop.ts: the warp controller runs after the physics step, before the animation
    v.setAnimationSlot(this.animation.update(b.now, v.consumeKartAnimationInput()));
    b.recordPose();
    this.count(v.runtime);
    if (process.env.KART_ACCEL_PROBE) this.probeAccel(v);
    const route = b.world.getRouteState(v);
    if (route.lap > b.config.laps && b.courseProgress() > this.finishProgress() * 0.98) {
      b.done = true; b.reason = 'finished';
    }
  }

  /** Feed key edges through the game's accumulator and route its effects. */
  pressKeys(action) {
    const v = this.base.vehicle, now = this.base.now;
    const want = KEYS.map(([, read]) => read(action));
    const repress = KEYS.map((_, i) => i >= 2 && action[i - 1] === REPRESS && this.held[i]);
    // Releases first, then presses, in slot order (left/right, up, shift, ctrl, charger).
    const events = [];
    KEYS.forEach(([id], i) => { if ((this.held[i] && !want[i]) || repress[i]) events.push({ action: id, down: false }); });
    KEYS.forEach(([id], i) => { if ((!this.held[i] && want[i]) || repress[i]) events.push({ action: id, down: true }); });
    this.held = want;
    this.represses = repress.reduce((mask, on, i) => mask | (on && i <= 5 ? 1 << (5 - i) : 0), 0); // the log keeps up..charger
    const inStartWindow = Math.abs(now - this.startNow) <= START_WINDOW_MS;
    this.input.dispatch(events, effect => {
      const snapshot = this.input.snapshot();
      switch (effect.kind) {
        case 'forward-down': case 'forward-up':
          v.handleDrivingCommand(effect, snapshot);
          if (inStartWindow) v.startRaceBooster();
          return;
        case 'drift-start': case 'drift-stop': case 'reverse-down': case 'reverse-up':
        case 'instant-acceleration': case 'use-item-or-booster':
          v.handleDrivingCommand(effect, snapshot);
          return;
      }
    });
  }

  step(action) {
    const b = this.base;
    if (b.done) throw new Error('回合结束后必须 reset');
    if (!Array.isArray(action) || (action.length !== KEY_NVEC.length && action.length !== KEY_NVEC.length + 1) ||
        !action.every((x, i) => Number.isInteger(x) && x >= 0 && x < (KEY_NVEC[i] ?? 3)))
      throw new Error(`invalid keyboard action ${JSON.stringify(action)}`);
    const v = b.vehicle, beforeCrashes = v.runtime.resultCrashCount, earnedBefore = this.earnedBars();
    const slotsBeforeKeys = this.filledSlots(), ps = v.runtime.physicsState;
    const nitro = ps === 3 || ps === 4 || ps === 10, wasted = action[1] === REPRESS && v.runtime.driftLifecycleB50 <= 0;
    if (this.holdThrottle && nitro && (action[1] === 0 || action[1] === REPRESS && v.runtime.stateRemainingMs > 1500) ||
        this.guardRepress && (nitro || ps === 2) && wasted) action = [action[0], 1, ...action.slice(2)];
    this.pressKeys(action); // Ctrl spends a slot here, not in the physics frame
    this.barsSpent += Math.max(0, slotsBeforeKeys - this.filledSlots());
    this.keyLog.push(B64[action[0] << 4 | this.held.slice(2, 6).reduce((bits, on) => bits << 1 | on, 0)]);
    this.repressLog.push(B64[this.represses]);
    b.lastAction = action.reduce((code, x, i) => code * KEY_NVEC[i] + x, 0);
    for (let i = 0; i < this.frames && !b.done; i++) this.frame();
    b.steps++;
    this.stateLog.push(String(stateCode(v.runtime)));
    // Same progress, termination and reward rules as kart-ai-lab's step, with the
    // per-step time cost scaled from its 4-frame step.
    const p = v.body.position, distance = b.courseProgress();
    const delta = clamp(distance - b.previousDistance, -15, 15);
    b.previousDistance = distance;
    if (distance > b.farthest + 1) { b.farthest = distance; b.lastProgressAt = b.elapsed; }
    const corridor = b.corridorDistance();
    const limitMs = this.mid ? this.midSeconds * 1000 + this.practiceFrom : b.config.maxEpisodeSeconds * 1000;
    if (!b.done) {
      if (![p.x, p.y, p.z, v.displaySpeedKmh()].every(Number.isFinite)) b.reason = 'invalid-state';
      else if (this.offTrack(corridor)) b.reason = 'off-track';
      else if (b.elapsed - b.lastProgressAt > 8000) b.reason = 'stuck';
      else if (b.elapsed >= limitMs) b.reason = 'timeout';
      b.done = !!b.reason;
    }
    const crashes = v.runtime.resultCrashCount - beforeCrashes;
    let reward = delta * b.config.progressReward - this.timeCost * this.frames * 0.016 - crashes * b.config.collisionPenalty
      + this.gaugeBonus * (this.earnedBars() - earnedBefore);
    // A mid-course practice run always ends on its clock: that is not a failure.
    if (b.done) reward += b.reason === 'finished' ? 20 : this.mid && b.reason === 'timeout' ? 0 : -5;
    // A failed run pays the time cost up to its clock limit, as if it had crawled there: with a heavy
    // time cost, quitting early must never beat driving on.
    if (b.done && b.reason !== 'finished' && b.reason !== 'timeout') reward -= this.timeCost * Math.max(0, limitMs - b.elapsed) / 1000;
    b.rewardSum += reward; if (b.steps % 4 === 0 || b.done) b.record();
    return { observation: this.observe(), reward, done: b.done, truncated: b.reason === 'timeout',
      result: b.done ? this.result() : undefined };
  }

  observe() {
    const v = this.base.vehicle, rt = v.runtime, t = v.tuning;
    const obs = this.base.observe();
    obs[0] = clamp(Math.hypot(v.body.linearVelocity.x, v.body.linearVelocity.z) / 150); // kart-ai-lab caps at 100 m/s
    const steer = this.input.rawSteer; // +1 left, -1 right: the key pressed last when both are held
    obs.push(
      t.instAccelGaugeLength > 0 ? clamp(rt.instantGauge / t.instAccelGaugeLength, 0, 1) : 0,
      rt.instantAccelerationActive ? 1 : 0,
      clamp(v.state.boostTime / 3, 0, 1),
      clamp(rt.driftLifecycleB50 / 0.5, 0, 1), // drift-exit boost window still open
      steer, this.held[2] ? 1 : 0, this.held[3] ? 1 : 0, this.held[4] ? 1 : 0, this.held[5] ? 1 : 0,
      // The charger (every Nth nitro: drift charge x2 for a few seconds): active, progress to the next, time left.
      rt.chargerActive ? 1 : 0,
      t.chargerSystemBoosterUseCount > 0 ? clamp(rt.chargerPendingUses / t.chargerSystemBoosterUseCount, 0, 1) : 0,
      rt.chargerActive ? clamp((rt.chargerExpiryMs - rt.currentUpdateMs) / Math.max(1, v.chargerDurationMs()), 0, 1) : 0,
      // Gauge economy: a drift's charge is committed as min(committed + pending, one bar), so the
      // overflow past one bar is lost; the base observation clips committed + pending at 1 and hides it.
      clamp(rt.committedGauge / t.driftMaxGauge, 0, 2), clamp(rt.pendingGauge / t.driftMaxGauge, 0, 2),
      clamp(rt.driftGaugeElapsed / 1.5, 0, 1), // charge weight is 3x in a drift's first 0.2 s, 1.5x to 0.5 s
      // Slide: true slip angle (the base lateral speed saturates at 30 m/s) and the drag-slide state,
      // where drive force becomes driftEscapeForce (sideways > 1.2x forward, drift released).
      clamp(Math.atan2(rt.localRightSpeed, Math.max(0.1, Math.abs(rt.localForwardSpeed))) / (Math.PI / 2)),
      rt.oneSubstepDrift ? 1 : 0, clamp(rt.localForwardSpeed / 100),
      this.animation.transformed ? 1 : 0, // boosts use transAccelFactor (x1.86 vs x1.534) while transformed
      this.held[0] && this.held[1] ? 1 : 0,
      clamp(rt.driftDecay / 0.4, 0, 1), // a new drift cannot start until this runs out
      ...this.farView(v),
      // keyboard-v9: margin to the drag-slide threshold (50.2 deg slip), scaled so 42-58 deg spans -1..1.
      // tools/slip-lab.mjs: 52-56 deg drag-slides gain speed while turning; below 50.2 the kart sheds 60-125 km/h/s.
      clamp((Math.abs(Math.atan2(rt.localRightSpeed, Math.max(0.1, Math.abs(rt.localForwardSpeed)))) * 180 / Math.PI - 50.2) / 8),
      // keyboard-v10: which boost is running. A drift-exit small boost (state 2, re-pressing forward in the
      // window) overwrites the boost state, so firing one during a nitro (state 3/4, dual 10) throws the nitro's rest away.
      rt.physicsState === 10 ? 1 : rt.physicsState === 3 || rt.physicsState === 4 ? 0.5 : 0, // dual nitro 1, nitro 0.5
      rt.physicsState === 2 ? clamp(rt.driftLifecycleB44 / 0.5, 0, 1) : 0, // small-boost time left (B44 starts at 33 at the grid)
    );
    if (obs.length !== this.obsSize || obs.some(x => !Number.isFinite(x))) throw new Error('观测包含非有限值');
    return obs;
  }

  /**
   * kart-ai-lab ends a run when the kart is 20 m off the straight line between the route frames.
   * Where the route drops off a ledge (desert_R01 section 149: a 198 m section from y 65.8 to 37.4,
   * the broken bridge the kart must jump down) a kart still climbing the ramp lip is 31 m "off"
   * that line. Judge height against the height band of the section's frames and the next
   * section's start instead; lateral stays as kart-ai-lab judges it.
   */
  offTrack(corridor) {
    const b = this.base, w = b.world, y = b.vehicle.body.position.y, section = w.sections[w.getRouteState(b.vehicle).section];
    const heights = [...section.frames, w.sections[section.outgoing[0].section].frames[0]].map(f => f.position.y);
    return corridor.lateral > 70 || y > Math.max(...heights) + 20 || y < Math.min(...heights) - 20;
  }

  /**
   * Far view (keyboard-v7, 82 observations as KartSim-Train: kart and boost state, the next 5
   * gates, 11 probes, finish). At 300 km/h the kart covers 83 m/s; kart-ai-lab's 45 m rays see
   * 0.5 s ahead. Gates: the next 5 route sections' first frames, position in the kart's frame
   * (/200 m) and heading relative to the kart (sin, cos). Probes: eleven 120 m wall rays from -90
   * to +90 degrees. Finish: course left (share of the race) and "on the last lap".
   */
  farView(v) {
    const b = this.base, w = b.world, body = v.body, f = body.forward, r = body.right, out = [];
    let k = w.getRouteState(v).section;
    for (let g = 0; g < 5; g++) {
      k = w.sections[k].outgoing[0].section;
      const { position: p, forward: gf } = w.sections[k].frames[0];
      const dx = p.x - body.position.x, dz = p.z - body.position.z;
      out.push(clamp((dx * r.x + dz * r.z) / 200), clamp((dx * f.x + dz * f.z) / 200),
        clamp(gf.x * r.x + gf.z * r.z), clamp(gf.x * f.x + gf.z * f.z));
    }
    for (let i = 0; i < 11; i++) {
      const angle = (i / 10 - 0.5) * Math.PI;
      const dx = (f.x * Math.cos(angle) + r.x * Math.sin(angle)) * 120, dz = (f.z * Math.cos(angle) + r.z * Math.sin(angle)) * 120;
      const hit = w.rayQuery({ x: body.position.x, y: body.position.y + 0.5, z: body.position.z }, { x: dx, y: 0, z: dz }, true);
      out.push(hit ? clamp(Math.hypot(hit.point.x - body.position.x, hit.point.z - body.position.z) / 120, 0, 1) : 1);
    }
    const race = b.track.length * b.config.laps;
    out.push(clamp((race - b.courseProgress()) / race, 0, 1), w.getRouteState(v).lap >= b.config.laps ? 1 : 0);
    // keyboard-v8: what the road does ahead. Route height at 20-180 m relative to the kart (/30 m),
    // and how far down the ground is 20 and 40 m ahead, left/centre/right (/30 m; 1 = nothing):
    // jumps and drops such as desert_R01's broken bridge.
    for (const ahead of [20, 40, 80, 120, 180]) {
      const sample = w.sampleRoute(v, ahead);
      out.push(sample.sampled ? clamp((sample.point.y - body.position.y) / 30) : 0);
    }
    for (const ahead of [20, 40]) for (const side of [-4, 0, 4]) {
      const from = { x: body.position.x + f.x * ahead + r.x * side, y: body.position.y + 6, z: body.position.z + f.z * ahead + r.z * side };
      const hit = w.rayQuery(from, { x: 0, y: -36, z: 0 }, false);
      out.push(hit ? clamp((from.y - 6 - hit.point.y) / 30, -1, 1) : 1);
    }
    return out;
  }

  /**
   * Practice start (as ryan910707/kartai and KartSim-Train train 75% of episodes): put the kart on a
   * random route section other than the start's, facing along the route, at 0-250 km/h with 0-2
   * nitro slots filled. The race clock still starts at 0; there is no start booster.
   */
  placeMidCourse() {
    const b = this.base, v = b.vehicle, w = b.world;
    // Route order and distance at each section's start, walking lap 1 from the first section.
    this.lap1 ??= (() => {
      const order = []; let k = w.data.firstSection, at = 0;
      do { order.push([k, at]); at += w.sections[k].length; k = w.sections[k].outgoing[0].section; } while (k !== w.data.firstSection);
      return order.filter(([k]) => k !== w.data.lastSection); // the start's own section stays official
    })();
    const [k, completed] = this.lap1[Math.floor(this.random() * this.lap1.length)];
    const { position: p, forward: f } = w.sections[k].frames[0];
    // Same steps as kart-ai-lab's reset, at the new place. resetRouteState always puts the kart on
    // the last section in lap 0 (world/route-state.ts), so set the lap-1 route state directly.
    v.reset(p.x, p.y + 0.3, p.z, Math.atan2(f.x, f.z));
    w.routeStates.set(v, { section: k, lap: 1, localDistance: 0, completedDistance: completed, distance: completed,
      resetAux68: 0, resetAux74: 0, resetAux80: 0, resetAux8C: 0 });
    b.coordinator = new b.r.NormalRaceCoordinator('training', w, v, this.warp.tag,
      { isSoloMode: t => t === 'training', isMultiplayerMode: () => false });
    const speed = this.random() * 250 / 3.6;
    v.body.linearVelocity.x = f.x * speed; v.body.linearVelocity.y = 0; v.body.linearVelocity.z = f.z * speed;
    const slots = Math.floor(this.random() * 3);
    for (let i = 0; i < slots; i++) v.runtime.speedSlots[i] = 6;
    b.coordinator.run(b.now, b.previousInput);
    this.obstacles?.start(w, b.now + 16); // the trainer's mid-course start (kartenv.ts resetAt)
    b.previousDistance = b.farthest = this.startDistance = b.courseProgress(); b.lastProgressAt = 0;
  }

  finishProgress() {
    const b = this.base, { sections, firstSection } = b.track.data, laps = b.config.laps;
    let travelled = 0;
    for (let i = firstSection; ;) {
      const edge = sections[i].outgoing[0];
      travelled += sections[i].length;
      if (edge.section === firstSection) return b.track.length * laps;
      if (edge.gate.final) return (b.track.length - b.track.totalGap) * (laps - 1) + travelled + b.track.totalGap * laps + b.track.gapBefore[edge.section];
      i = edge.section;
    }
  }

  filledSlots() { return this.base.vehicle.timeAttackSpeedSlots().filter(x => x >= 0).length; }

  /**
   * Drift-gauge bars earned so far: bars in the slots, the committed gauge and bars already spent
   * on nitro. A drift's pending gauge is left out: the physics' pendingGauge sometimes spikes to
   * 1e20 or Infinity for a few frames (seen 2026-12-03), while committing caps the drift at one bar.
   * So this rises when a drift ends (or by speed charging), falls when a wall hit costs committed
   * gauge, and a bar that fills with both slots full nets to zero. Unlike a potential on
   * slots + gauge, using a nitro does not lower it.
   */
  earnedBars() {
    const rt = this.base.vehicle.runtime, committed = rt.committedGauge;
    return this.filledSlots() + (Number.isFinite(committed) ? committed / this.base.vehicle.tuning.driftMaxGauge : 0) + this.barsSpent;
  }

  // Delegated to the base env so recording / replay export keep working.
  get done() { return this.base.done; }
  get track() { return this.base.track; }
  get signature() { return { ...this.base.signature, controls: 'keyboard-v10', frameMs: 16, actionFrames: this.frames }; }
  result() {
    const s = this.stats;
    return { ...this.base.result(), midStart: this.mid,
      ...(this.mid ? { practiceMetres: Math.round(this.base.courseProgress() - this.startDistance) } : {}), gaugeBars: Math.round(this.earnedBars() * 100) / 100, nitros: s.nitros, smallBoosts: s.smallBoosts, instants: s.instants,
      boostShare: s.frames ? Math.round(s.boostFrames / s.frames * 1000) / 1000 : 0,
      slideShare: s.frames ? Math.round(s.slideFrames / s.frames * 1000) / 1000 : 0,
      ...(process.env.KART_ACCEL_PROBE ? { accel: this.accel } : {}),
      keys: this.keyLog.join(''), represses: this.repressLog.join(''), states: this.stateLog.join(''), stepMs: this.frames * 16 };
  }

  /** Analysis only (KART_ACCEL_PROBE=1): speed change per frame by (boost, drag slide), in 20 km/h speed bands. */
  probeAccel(v) {
    const rt = v.runtime, kmh = v.displaySpeedKmh();
    if (this.prevKmh !== null && kmh > 150) {
      const boost = rt.physicsState === 3 || rt.physicsState === 10 ? 'nitro' : rt.physicsState === 0 ? 'none' : 'other';
      const key = `${boost}|${rt.oneSubstepDrift ? 'slide' : rt.activeDrift ? 'drift' : 'grip'}|${Math.floor(kmh / 20) * 20}`;
      const a = this.accel[key] ??= [0, 0];
      a[0] += (kmh - this.prevKmh) / 0.016; a[1]++;
    }
    this.prevKmh = kmh;
    const slots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
    const g = this.accel.gauge ??= { slots0: 0, slots1: 0, slots2: 0, full: 0, frames: 0, gained: 0, prev: null };
    g['slots' + Math.min(2, slots)]++; g.frames++;
    if (slots >= 2) g.full++;
    const total = slots * v.tuning.driftMaxGauge + rt.committedGauge + rt.pendingGauge;
    if (g.prev !== null && total > g.prev) g.gained += total - g.prev;
    g.prev = total;
  }

  count(rt) {
    const s = this.stats, state = rt.physicsState;
    if (state !== this.prevState) { if (state === 3 || state === 4) s.nitros++; else if (state === 2) s.smallBoosts++; }
    if (rt.instantAccelerationActive && !this.prevInstant) s.instants++;
    if (state === 2 || state === 3 || state === 4 || state === 10 || rt.instantAccelerationActive) s.boostFrames++;
    // Drag slide (拖漂): sliding sideways faster than 1.2x forward with drift released; the
    // drive force becomes driftEscapeForce (~2x forwardAccel) for that substep.
    if (rt.oneSubstepDrift) s.slideFrames++;
    s.frames++;
    this.prevState = state; this.prevInstant = rt.instantAccelerationActive;
  }
}
