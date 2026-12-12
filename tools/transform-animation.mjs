// The kart transform animation, which feeds back into the physics.
//
// In the game the kart model's animation runs every frame from the physics' animation input
// (vehicle.consumeKartAnimationInput()) and writes its state back with setAnimationSlot()
// (timeattack/stage-update.ts). While the slot is 2, 4, 5 or 6 (transformed), a
// transform-booster kart (迅 engine) boosts with transAccelFactor (1587: x1.86) instead of
// boostAccelFactor (x1.534) (driving/continuous-motion.ts:168). Headless, no model runs, the
// slot stays at its initial 50 and every boost is ~18% weaker than in the game.
//
// State machine, on the race clock (the game's kart animation, generated/library.js class vh,
// driven by world/kart-presentation-view.ts updateAnimation):
//   0 normal -> 1 transforming (transformTime ms) -> 2 transformed
//   2 -> 3 transforming back -> 0 (clip length; the physics treats 1 and 3 like 0)
//   dual booster: 2 -> 4 -> 5 (dual transformed) -> 6 -> 2
// "Charging" (transform) is on above autoChargeLowSpeed km/h when the kart auto-charges, or while
// boosting (physics state 3-11). A state without an override ends when its clip ends, and the
// clip lengths are the kart's own (visual.clipMs, per state, from the kart's animation sequences:
// tools/kart-clips.json). A state the kart has no clip for is never entered, and a state without a
// clip never ends (vh.enter / vh.advanceCurrentState). 1587's clips are 666 ms: with a guessed
// 300 ms, state 6 fell back to 2 and then 3 (untransformed) 366 ms early, and a nitro fired in that
// gap was ~18% weaker than in the game (kt exports of 2026-12-07 forked there, ~0.23 m/s in one tick).
const NEXT_STATE = { 1: 2, 6: 2, 3: 0, 4: 5 };

export class TransformAnimation {
  /** visual: { transformTime, autoChargeLowSpeed, isTransformAutoCharge, clipMs }; enabled: tuning.useTransformBooster. */
  constructor(visual, enabled) {
    if (enabled && !Array.isArray(visual.clipMs)) throw new Error('transform animation: the kart has no clip lengths (tools/kart-clips.json, see tools/kart-visual.mjs)');
    this.visual = visual;
    this.enabled = enabled;
    this.reset(0);
  }

  reset(nowMs) {
    this.state = 0;
    this.enteredAt = nowMs;
    this.duration = 0;
    this.previousPhysicsState = 0;
  }

  /** One physics frame: returns the animation slot to write back into the physics. */
  update(nowMs, input) {
    if (!this.enabled) return 0;
    if (input) {
      const charging = (this.visual.isTransformAutoCharge && input.displaySpeedKmh > this.visual.autoChargeLowSpeed) ||
        (input.physicsState > 2 && input.physicsState < 12);
      if (input.dualMode === 1 || input.dualMode === 2) {
        if (charging && this.state === 2) this.enter(4, nowMs, this.visual.transformTime);
      } else if (input.physicsState !== 10 && (this.state === 4 || this.state === 5)) this.enter(6, nowMs, 0);
      if (charging && (this.state === 0 || this.state === 3)) this.enter(1, nowMs, this.visual.transformTime);
      else if (!charging && (this.state === 1 || this.state === 2)) this.enter(3, nowMs, 0);
      if (input.physicsState === 10 && this.previousPhysicsState !== 10 && this.state < 4) this.enter(4, nowMs, 1);
      this.previousPhysicsState = input.physicsState;
    }
    const next = NEXT_STATE[this.state], clip = this.visual.clipMs[this.state];
    if (next !== undefined && clip !== undefined && nowMs - this.enteredAt >= (this.duration > 0 ? this.duration : clip)) this.enter(next, nowMs, 0);
    return this.state;
  }

  enter(state, nowMs, duration) {
    if (this.enabled && this.visual.clipMs[state] === undefined) return;
    this.state = state;
    this.enteredAt = nowMs;
    this.duration = duration > 0 ? duration : 0;
  }

  get transformed() { return [2, 4, 5, 6].includes(this.state); }
}
