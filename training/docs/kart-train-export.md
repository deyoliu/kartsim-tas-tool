# Official trainer (kart-train) race as TAS keys

How a `best.pt` of KartSim's official trainer (`D:\side-project\kart-train-baseline`, secondary) becomes a key file the TAS tool reproduces bit for bit.

## Pipeline

1. `tools/kt-export-keys.py <pt> <out.json> --tas-exact` (secondary): the upstream exporter (what its panel's 指法 export does: `live/export_policy.py` then `bench/race_probe.py --faithful --trajectory`) on a patched copy of `webclone/bench`. Output: `kart-ai-live-trajectory-v1`, per 16 ms tick the ordered key events (actions 0 left, 1 right, 2 up, 3 down, 4 drift, 5 boost = our ctrl, 8 exceed = our charger), the keys held after it and the kart state.
2. `tools/kt-keys-to-frames.mjs <keys.json> <out.frames.json>`: TAS frames `[steer, up, shift, ctrl, charger, down]`. Tick i is TAS frame i (the upstream tick 0 follows GO like TAS frame 0; the state row before it equals TAS row 0 exactly). The dual-booster taps upstream writes in (a down+up pair in one tick) become one held frame, or a re-press when the driver holds the key.
3. `tools/kt-keys-compare.mjs <keys.json>` (from `external/KartSim/kart-ai-lab`, `--import ./src/bootstrap.mjs`): replays in race-core and compares position and velocity per tick against the export. Exit 0 means identical.
4. Rust `race-run` finish frame, `tas-verify.mjs` (game from the countdown), `tools/kt-publish-best.py` (panel replay, `runs/kt-desert/best.frames.json` + `best.json`; `kt-feed.py` then shows it as the run's best).

`tools/kt-export-sweep.py` snapshots best/last/eval/farthest of the running `kt-s3` every 10 minutes, exports each with `--tas-exact` and keeps the fastest in `runs/kt-export/sweep/` (`best.keys.json`, `best.pt`, `sweep.csv`).

## Why `--tas-exact` (2026-12-07, desert, kart 1587)

The upstream best (118.064 s, `kt-s3/best.pt`) does not reproduce in TAS physics: finish `null`, 47 wall hits. Two differences, both found by comparing state per tick:

- **Start.** Upstream `KartEnv.reset` settles the locked kart 30 ticks; the AI board and the tool (TAS since #19, the board's own countdown since issue #11) run the 7 s countdown; the patched copy runs the tool's (`tools/keyboard-env.mjs countdown()`). Positions equal, velocities differ ~1e-4 m/s at tick 0, and desert amplifies it (position 1e-3 m after 5 s, then a different race). The exported keys are a closed-loop AI's decisions for that start.
- **Key order inside a tick.** Upstream dispatches each key's change in key order (up, down, left, right, drift, boost, exceed), releases and presses mixed. TAS releases first, then presses, in slot order. "right down, drift up" in one tick reaches the kart in opposite orders (first seen at tick 804 of the last.pt race), and a TAS frame cannot express upstream's order.

`--tas-exact` races the same model in a copy (`webclone/bench-tasexact`, upstream files untouched) whose `KartEnv.reset` runs the game's countdown and whose `applyKeys` uses the TAS order. Then the export is bit-identical in TAS physics, the Rust core and the game. The race is a different one: same `best.pt` gave 118.064 s (upstream start), 119.440 s (game start only) and 119.216 s (TAS-exact, sweep). Spread between checkpoints and starts is about ±2 s, so export several checkpoints and keep the fastest (the sweep does this).

Upstream is not modified. If upstream changes `kartenv.ts`, `kt-export-keys.py` stops with a message (its two patches match exact text).

## The model as the brute force's hand-off AI (2026-12-07)

The TAS tool's brute force lets an AI drive on after each edited segment ("AI 接手"). That used our old SB3 policy (v10c, 96 observations); the owner decided it uses the kart-train model. `tools/kt-export-policy.py <best.pt> <out.policy.json>` writes the actor (`actor.0/2/4`, 82-256-256-13, Tanh), `obs_mean`, `obs_var.sqrt() + 1e-6` (float32, like `Policy.norm()`) and the heads `[4, 3, 2, 2, 2]` as JSON, `"format": "kart-train-v1"`; run it on the secondary (torch is there). The TAS repo picks the driver by that format: `tools/tas-kt-driver.mjs` (reference) and `kart-core/src/tas/kt.rs`. Driving from GO they press the keys of the `--tas-exact` export frame for frame (`tools/tas-kt-check.mjs`, Rust `ai-check`): the checkpoint behind the 117.312 s keys is `runs/kt-export/sweep/pt/1207-0931-last-83b2ce0290b7.pt` (= the sweep's `best.pt`); its policy file is `runs/kt-export/sweep/kt-117312.policy.json`. Under the AI board's start (issue #11) the same checkpoint's `--tas-exact` export is `runs/demo/desert-117344.frames.json` (117.344 s, 7334 frames, `tools/kt-export-keys.py --tas-exact` on the trainer copy whose `KartEnv.reset` runs the board's countdown); the driver reproduces it frame for frame, and the 117.312 s keys of the old start no longer finish.

A kt-link model (webclone-repress: 84 inputs, accel head of 4 with "re-press up", `repeat` 1 or 2) exports the same way; the file says its sizes and the driver follows them. Inputs 82 and 83 are the drift-exit window (`driftLifecycleB50 > 0 ? min(1, B50 / 0.5) : 0`) and the running mini-boost (`B44`, same form). A re-press decision is the TAS value 2 in its first frame only when the window is open at the decision and the throttle was held; anywhere else it is the plain held throttle (1), and the previous-action observation says accel held either way.

What the driver reproduces: `kartrl.ts` `observe()` (82 values), a decision every 2 ticks (32 ms), `live/live-policy.ts` arithmetic (obs normalised in float32, double accumulation over float32 weights, each layer's output rounded to float32, argmax per head; not torch's float32 matmul), the TAS key order, and the "assist" dual-booster taps as `kt-keys-to-frames.mjs` writes them. The TAS physics runs the game's automatic dual booster, which arms on the tick the export taps, so the tap is recognised as "the dual-booster state turned 6 during the last tick while a booster burns".


## When an export does not replay (2026-12-07)

`kt-keys-compare.mjs` names the first tick and field where the TAS replay leaves the export: position/velocity, or a hidden field the export records (`boostGauge`, `nitro`, `physicsState`, `animationSlot`). Seen so far:

- **Transform animation clip length (fixed).** The TAS physics ended the kart's animation clips after a guessed 300 ms; the game and the trainer use the kart's own (1587: 666 ms). After a dual booster the TAS kart fell back to untransformed 366 ms early, and a nitro fired in that gap was ~18% weaker: the LS/L2 exports forked at a nitro press around 44 s (first differing tick 2780-2800 with `animationSlot` 3 against 6 before it, then 30+ wall hits). Fixed in the TAS repo's `tools/transform-animation.mjs` (clips from `tools/kart-clips.json`, synced here); `tools/kt-sweep-rescan.py` re-checked the sweep's `replay_ok 0` rows and appended corrected rows.
- **Dual booster one tick early (open).** The TAS physics arms the game's automatic dual booster one tick before the export's tap when the tap shares its tick with other key changes (14:19 L1 export: `physicsState` 10 against 3 at tick 6441).
- **Trainer rescue (not replayable).** The trainer's env moves a stuck kart (a jump of 100+ m in one tick, 15:01 L1 export at tick 2658); keys cannot express it.
