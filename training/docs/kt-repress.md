# kt-repress: the official trainer with a throttle re-press (2026-12-07)

Owner decision: keep kart-train's fast pipeline (KartSim's own trainer, `D:\side-project\kart-train-baseline` on the secondary) and add
the one thing its held/released actions cannot do: **re-press the throttle inside a drift-exit window** (link-boost, 連噴). The best
kt-s4 race (117.312 s) has 0 re-presses and lets 34 of 54 windows expire. The reference human/ACRL race (village 1:32.320) has 37
re-presses in 37 windows, 27 of them used, 14 mini-boosts over a running nitro and 8 links (a mini-boost restarted while the previous one still runs;
the owner's definition, `docs/driving-techniques.md`).

## What the copy changes

`tools/kt-repress-setup.py` builds `kart-train/webclone-repress` beside `webclone` on the secondary: it copies upstream `rl/ bench/
live/ race/ KartSim-src/`, links `site/` (4 GB mirror, read only) and applies exact-text patches. If upstream changes a patched line, the
patch fails loudly (`--refresh` rebuilds; `rl/runs` is kept). Upstream files are never edited.

| Part | Change |
|---|---|
| Accel head | 4 choices: none, up, down, **re-press up**. Heads `[4,4,2,2,2]`, 128 action ids (accel 3 = `96 + steer + 4*drift + 8*boost + 16*exceed`, still one byte on the wire). Nitro, exceed and drift stay 2 choices: nitro/exceed act on the press edge only, so "off then on over two decisions" is already a press; a drift re-press only meets the 0.4 s cooldown. |
| Re-press in the env | First tick of the decision: release and press the throttle in one millisecond (TAS value 2). Only while `driftLifecycleB50 > 0` (window open); anywhere else accel 3 is the plain held throttle, because a release clears the nitro the kart is on (`forward-up`). |
| Observation | 82 + 2: `o[82] = min(1, B50/0.5)` (window), `o[83] = min(1, B44/0.5)` (running mini-boost). Without them the policy cannot see a window. "Previous action" stores a re-press as held (accel 1). |
| Start and key order | The AI board's 7 s countdown (the tool's only start, issue #11) and the TAS key order (releases first, then presses, slot order) are in the training env itself (the two `--tas-exact` patches of `kt-export-keys.py`). Training == export == our TAS physics. |
| Link reward | `--mini-boost-reward M` = metres per **link**: the running timer (`driftLifecycleB44`) jumps back up while at most `LINK_END_S` = 0.08 s of the old boost is left. A first start (isolated) and an early restart pay nothing. (Revised 2026-12-07; the first version paid every timer rise, see below.) |
| Logging | Each round line: `repress_in_window / outside / windows` (share of rollout decisions). Each timed race: `represses=asked/fired windows boost_starts links link_end slip45_60 drag` (`links` = timer back up while it was running, `link_end` = those with <= 0.08 s left). |
| Warm start | `train.py --init <82-input kart-train checkpoint>` expands: new input columns zero, new accel logit = "up" logit - 3 (5% of up when sampling). The deterministic race is the checkpoint's own. |

## History: the first link reward (0.7 m per restart with <= 0.08 s left) and the drag shaping, 2026-12-07 (replaced, see the next section)

The second and third L1 paid 0.7 m for a restart with at most 0.08 s of the boost left (and the third added a drag shaping of 0.03 m per decision). In 34 minutes of the second L1 and 10 minutes of the third, `link_end` stayed 0 and the re-press share fell; both rewards were built on definitions that missed what the AI does (next section). Their logs are `kt-l1-linkonly` and `kt-l1-drag1`; the numbers are in git history of this file.

## Link reward, exceed reward, and why the drag shaping is gone (2026-12-07, after the owner watched 116.480)

The owner saw "a lot of drag-drift and link" in 116.480 while our metrics said drag 2% and link_end 0. The metrics were wrong, not the owner:
- The drag test (side-slip 45-60 degrees and not `state.drifting`) excluded real drag-slides: `state.drifting` is true while `oneSubstepDrift` is. The game's flag
  says 27.5% of 116.480 (29.3% of 116.656, the kt-s4 smoke) is drag-slide, so the AI drags enough and the L1 drag shaping (0.03 m per decision) paid for
  the wrong thing. It is removed (the env variables `KT_DRAG_REWARD`, `KT_DRAG_CAP` and `-DragReward` are gone). `drag=` in the timed-race line is now
  side-slip >= 0.876 rad (50.2 degrees, the flag's threshold; it also counts a few key-drift frames, 35.7% for 116.480 against 27.5% exact).
- The link gate "at most 0.08 s of the old boost left" was wrong for how the AI links: 116.480 has 11 bursts of taps (106 of its 108 links) that hold the boost on while
  the kart drag-slides (68.64-68.90 s: 9 starts, speed 272 to 309 km/h), each tap with 0.47 s left. A burst adds up to 0.4 s of boost and, against only the first
  tap, is worth +1.4 m per burst after 1 s (+2.6 m per second of boost added, +10 m per second at the 2 s horizon, noisy). A tap over a running nitro ends the
  nitro: -0.48 m after 1 s, -9.2 m after 2 s (n = 48). Details: `docs/driving-techniques.md`, "校準".

Link reward now (`miniBoostReward`, metres per second of boost a restart adds): `reward += 0.05 * (R * seconds the boost timer B44 was put back up while it ran - 4 * mini-boosts started over a nitro)`. R = 10 (the 2 s horizon value). A burst
of taps pays what it adds, a late single tap pays 0.48 s x R, and 12 taps do not pay 12 times: no incentive to spam. First starts pay nothing (measured 0 m in a slide). On the 116.480
checkpoint (`--race` eval, same keys): `link_s=6.34` s added by 108 links, 14.3 starts over nitro, so the race pays 63 m - 57 m = +6.2 m (reward 406.61 to 406.92). The timed-race line prints `link_s=`.

Exceed (超越, instant acceleration): upstream `--low-speed-exceed-reward V` pays V metres per km/h of speed gained above 8 in the 0.4 s after an exceed, at most 80 km/h, at most once per second.
Measured (`drag-link-scan.mjs --exceed-probe`): an exceed adds +17.5 km/h in 0.4 s and +14.2 m after 2 s on average; below 210 km/h (U-turn exits) +24..41 km/h and +25..36 m, above 250 km/h +9..15 km/h and +3 m. V = 0.5 m per km/h: pays about 10 m for the average exceed
(0.7 of its 2 s value, on top of the progress reward that already pays the real metres) and up to 17 m for the U-turn ones; 116.480 gets +154.8 m for its 16 exceeds (+7.74 reward, checked: V = 0.5 gives 414.35, V = 1 gives 422.08, V = 0 gives 406.61). L1 only, 0 in L2 and L3. The count of exceeds is
limited by the instant gauge's charge, not by pressing (`collision-gauges.ts`), so the reward mostly moves the exceeds to where speed is low.

## Training finishes log (`runs/<step>/train-finishes.csv`)

`kartrl.ts` (the copy's patch, `KT_FINISH_LOG`, set by `kt-repress-chain.ps1` per step; training workers only, not the eval env) appends one row for every training race that starts at the official start (GO) and finishes with the sampled policy:
`wall_epoch,decisions,race_s,collisions,drag_share,links,link_s`. `wall_epoch`: seconds since 1970 when the race finished; `decisions`: the trainer's total at the last round written to `progress.csv` beside the file (up to one round, 49k, behind); `collisions`: wall contacts (a contact counts once when it starts, like the timed-race line);
`drag_share`: share of decisions that ended in the drag-slide flag; `links`: restarts of a running boost; `link_s`: seconds of boost they added. The header is written by the first race (exclusive create, so 12 workers cannot write it twice).

## Walls (owner priority 2026-12-07: first, link and drag second)

Diagnosis (`tools/wall-scan.mjs`, run on the secondary through the TAS repo's physics; full output `runs/kt-repress/wall-scan.txt`, `.json`). 116.480 and 116.656 both hit a wall 6 times, at the same three corners, once per lap each:

| Corner (section) | Hit | Speed before -> lowest (drop) | Time cost* |
|---|---|---|---|
| A, section 91 (checkpoint segment 7 lap 1, 19 lap 2) | head-on, 16 ms contact | 238-247 -> 115-120 km/h (-122..-128) | 0.27-0.53 s |
| A, section 97-98, 2.3 s after the first | second hit of the same Z | 183-189 -> 77-84 km/h (-104..-107) | 0.22-0.29 s |
| B, section 122 (segment 9 lap 1, 21 lap 2) | head-on | 213-250 -> 94-108 km/h (-119..-142) | 0.54-0.71 s |

*Metres behind a kart that kept its speed until the speed is back to 97%, as seconds; not counted twice when the next hit comes first. Total 2.56 s (116.480) and 2.59 s (116.656): 161 m over 723 km/h of speed lost, so 0.22 m per km/h. Against the human record (`xun-speed.json`), the four checkpoint segments with hits lose 2.16 s (116.480) and 2.27 s (116.656) of the 7.3-7.4 s lost in all segments that lose time; the other 21 segments have no hit but lowest speeds 20-55 km/h under the human's (corner speed, not walls). So clean walls alone are worth about 2.2-2.6 s here, which puts 116.48 at about 114; the rest of the way to 1:52 needs corner speed.

Settings (`kt-repress-chain.ps1`). First try (14:23-14:54, `kt-l1-wall2`): L1 `--wall-speed-penalty 2`, a typical 120 km/h hit costs 240 m = 12 reward units against a physical cost of 0.22 m/km/h (about 27 m, 0.4 s), 9 times it. In its first 22 minutes (rounds 20-160, 8 timed races) the race got slower, 119.6, 118.7, 119.2, 120.3, 121.3, 122.7, 121.3, 122.9 s (the kt-s4 source ran 117.5-117.7 in the same rounds), and collisions stayed 6-10 (6, 8, 7, 10, 8, 9, 8, 6). Too strong: the policy slows down, it does not find the clean line. Second try (14:54 on, from the 116.480 checkpoint):
- L1 `--wall-speed-penalty 1` (4.5 times the physical value). The penalty is metres per km/h lost in a decision that touches a wall.
(2026-12-11 起工具不再傳這三個旗標：#32 換成圈選路段清單 `KT_WALL_STRETCHES`，見 training/AGENTS.md。以下是當時的做法。)
- L1 `--local-wall-penalty 50 --local-section-start 88 --local-section-end 125`: upstream applies one range only (`kartrl.ts`: `localWall` is true when a touching decision starts or ends in `[start, end]`), so one range covers A (91-98) and B (122) with a margin; it costs 50 m per touching decision there, which mainly stops grinding along the wall in the U/Z.
- L2 and L3: `--wall-speed-penalty 1` as well, no local penalty. The speed loss is real (it is physical time lost) so it stays; the local penalty is pure shaping and goes with the other shaping. The flat `--wall-penalty 0.4` is the trainer's default everywhere.
- The wall-hit count in the timed-race line (`collisions=`) is the first number to watch; `watch.txt` columns: `round hours race_s | drag link_end links collisions | windows represses boost_starts`; `sweep.csv` has a `collisions` column (TAS replay count).
- Gauge side effect: the instant gauge is charged by a wall hit that loses speed (`settleInstantWallCharge`), a small push toward hitting walls that the penalty has to beat.

## Where the second L1 starts (2026-12-07 14:54)

From the 116.480 checkpoint (`runs/kt-repress/sweep/pt/1207-1326-best-b8c0923f207a.pt`, the policy that drove that export, from the first L1), not the kt-s4 source: it is the fastest policy so far (117.312 s for kt-s4, 116.656 s for its smoke), it already drags (27.5%) and links (11 bursts), and the owner likes its replay. The new link reward asks for the same bursts but pays for what they add and charges the ones over a nitro, so it refines the habit instead of rediscovering it. The cost: its walls (6) and its 14 starts over nitro come with it, which the wall penalty and the over-nitro charge go after.
Its reward stack, from the first line of the L1 step in `chain.log`: link 10 m per second of boost added, 4 m per start over nitro, exceed 0.5 m per km/h, walls 1 + local 50 m. L2 and L3 start from L1's checkpoints as before.

## Start of the race (owner 2026-12-07; the brute force searches it first, LS pays the start in training)

The owner's optimum for the start: no left-right swing to charge the gauge, nitro ready before the first corner. When the brute force resumes, search the first segment (GO to the first corner) first, with the swing option on (`swing` of the overnight run, `tools/tas-swing-probe.mjs`) and without it, and keep the faster. Community notes (`runs/qq/transcript.md` of the TAS repo; the searches for 起跑, 左甩, 集气 find only the start line having moved) have one hint: line 2013, "SSS says the AI at the start drifts right to left first, then left to right; the first corner then goes fast" (line 2015: "can also use the fire boost, all let go"), and line 984 mentions a "双甩" (double swing) in the Great Wall AI replay. No numbers or frames there.

Measured on 116.480's start (2026-12-07, secondary, TAS physics; `tools/start-scan.mjs`, `tools/start-gain.mjs`, `tas-segment-pass.mjs --to-gate 2 --lookahead 1`):

- What the AI's own start does (`start-scan.mjs` on 116.480): 810 of the first 16 s of frames steer (it drifts and swings from the start), slot 1 is ready at 5.26 s (section 9, the first corner of the lap is sections 9-11), slot 2 at 6.53 s, the **first nitro starts at 6.74 s** (section 14, 256 km/h). Checkpoint gates (`tas-checkpoints`, 12 a lap): #1 at 3.040 s (section 5, 224 km/h), #2 at 10.416 s (section 31, 271 km/h).
- Template swings (`tas-swing-probe.mjs` style, left-then-right or right-then-left, 6-36 frames each, old keys after) do not beat it: scored at gate 1, 53 of 1252 templates score better but only by 0.066 s (gauge 0.30 instead of 0.15, no slot yet); scored at gate 2, 3 of 496 are legal and wall-free and none scores better (the old keys after a swing steer into walls).
- The brute force alone (GO to gate 2 as one window, 40 s on one thread, scored as crossing time minus 0.5 s x (slots + gauge), `start-gain.mjs --polish 40`, `runs/kt-repress/start-gain-polish.txt`): the **first nitro comes 0.48 s earlier (6.74 s to 6.26 s)**, with `swing` on and with it off; gate 1 unchanged (3.040 s); gate 2 **0.000 s** with swing on and **0.048 s later** with it off. So the swing is worth about 0.05 s of crossing time at gate 2 and does not move the first nitro; the earlier nitro comes from plain key edits. These prefixes are not kept: the old keys after gate 2 no longer fit the changed state (gate #3 at 30 s, 2 wall hits in the first 16 s), so the gain only counts once the segments after it are searched too.
- Whole race: the two-segment JS pass (`start-step-swing-{true,false}.txt`, 60 s a segment, 3 threads, `--to-gate 2 --lookahead 1`) leaves the finish at 7280 frames (116.480 s) both times (`secondsSaved 0`, swing off undid one segment). The start alone cannot pay yet; the resume script runs the same start step before the corner steps and the Rust passes, and keeps whichever setting is faster.

### The ACRL start transplanted onto desert (owner 2026-12-07: "two swings fill a gauge, nitro at once, clearly faster, at least 1 s")

Tools (this repo, run on the secondary from `<TAS repo>/external/KartSim/kart-ai-lab` with `--import ./src/bootstrap.mjs`): `tools/start-dissect.mjs` (frame by frame from GO to the end of the first nitro), `tools/start-transplant.mjs` (splice a donor opening, then the AI, the re-timed old keys, or the AI to gate k and then the old keys), `tools/start-search.mjs` (the ACRL opening cut into key segments, each stretched by up to 8 frames, the pre-roll by up to 30, mirrored or not, nitro on the first ready frame, scored at gate 3 as crossing minus 0.5 s x (slots + gauge), mean of the AI argmax and 2 draws). Outputs are in `runs/kt-repress/start-*.txt`.

**Same driver.** The hand-off AI is the model that drove 116.480 (`1207-1326-best-b8c0923f207a.pt`, exported with `kt-export-policy.py` to `<TAS repo>/runs/ai/desert_R01.kt-116480.policy.json`). `tas-kt-check.mjs` drives it from GO and reproduces 116.480 frame for frame (7280 of 7280). So a spliced start followed by this AI differs from 116.480 only in the start. The default hand-off policy (`desert_R01.policy.json`, the 117.312 model) is unchanged.

ACRL (village 1:32.320, `ref.frames.json`, `start-acrl-frames.tsv`):

- GO: up held, released for one frame at 64 ms and pressed again at 80 ms (start boost to 1.37 s), then 1-2 frame left/right taps without drift until 0.93 s (180 km/h).
- Swing 1, **right**: drift + right 0.93-1.26 s, then both arrows (counter-steer, drift held) to 1.53 s: 38 frames, slip 53 degrees, gauge 0 to 0.44, 220-226 km/h. Up re-pressed at 1.63 s, in the exit window (small boost).
- Swing 2, **left**: drift + left 1.65-2.02 s, 23 frames, slip 48 degrees, 224-248 km/h; gauge 0.55 after it.
- A third short drift right, 2.35-2.69 s (up re-pressed at 2.50 s), commits the rest: **slot 1 at 2.86 s**.
- **Nitro pressed at 3.008 s, runs 3.024-6.128 s** (240 to 291 km/h). The first corners are driven under nitro (right drift 4.3-5.7 s at 255-312 km/h). Slot 2 is ready at 5.65 s. Gates: #1 3.760 s 258 km/h, #2 6.352 s 293 km/h, #3 9.776 s 281 km/h.

116.480 (desert, `start-116480-frames.tsv`) never swings. It drives the start straight with the boost (249 km/h at 1.38 s) and 1-2 frame steer, nitro and charger taps. The gauge creeps up from small slips (0.20 at 3.6 s). Its first real drift is the first corner itself (sections 9-11, 5.1-6.5 s, slowest 190 km/h): slot 1 at 5.26 s, slot 2 at 6.53 s, **first nitro at 6.74 s** and a second right after it. Gates #1 3.040 s 224 km/h, #2 10.416 s 271 km/h, #3 13.264 s 280 km/h.

Transplant results (TAS physics; gate times in seconds; "control" = 116.480's own first 182 frames, then the same AI, same draws):

| Start | First nitro | Gate 2, mean of 21 AI drives | Gate 3, mean | Finish: best / median of 21 |
|---|---|---|---|---|
| 116.480 itself | 6.736 | 10.416 | 13.264 | 116.480 |
| control | 6.7 | 10.430 | 13.390 | 117.600 / 119.072 |
| ACRL frames 0-188, mirrored (left first) | 3.024 | 10.649 | 13.896 | 117.328 / 118.960 |
| searched shape, nitro 2.896 s (`d=[0,0,1,2,-1,-2,2]`) | 2.896 | 10.264 | 13.459 | 116.976 / 118.864 |
| searched shape, nitro 2.896 s (`d=[0,0,2,-2,-4,-4,-3]`) | 2.896 | 10.327 | 13.511 | 117.088 / 118.896 |
| searched shape, nitro 3.120 s (`d=[0,0,1,-2,-4,-4,-3]`) | 3.120 | 10.338 | 13.533 | 117.392 / 118.464 |

(The AI draws are seeds 101-120, which the search never used. The unmirrored splice is worse: argmax gate 2 11.712 s, finish 119.648 s.)

- **The ACRL shape does not gain 1 s on desert, and nothing here beats 116.480.** Nitro comes 3.6-3.8 s earlier. The shaped starts are 0.10-0.17 s ahead of the control at gate 2, but 0.07-0.14 s behind it at gate 3. Their median finishes are within 0.6 s of the control's, and the spread between draws is about 2 s.
- The old keys never follow a changed start: every re-timed variant (shift -6 to +6 frames, and the AI to gate 1-4 then the old keys) hits 42-52 walls and does not finish. So a new start can only be paid for by re-driving the whole race: AI draws, then the segment passes. 116.480 is itself the best of many such races, so one new start must also be lucky later in the race to beat it.
- Why (inferred from the tables): on desert the swings are driven on the start straight at 180-240 km/h. By the nitro the splice is 3.4-5 m behind the straight start (0.05-0.08 s). 116.480 fills both slots in the first corner, which it has to drift anyway, then fires two nitros back to back (6.74 s, and the second before gate 2, where it holds 0.04). At gate 3 both starts hold about one slot again (slots + gauge 1.0-1.2), so the early nitro changes when the boost comes, not how much of it there is. Village's first corners come during ACRL's nitro, so there the early nitro carries through them.
- The free search (no `--must-fire`, 600 candidates) drifts away from the shape: its best four keep the slot unfired (they shorten swing 2) and score like the control (12.62-12.73 against 12.79).
- (Later the same day these four were saved as templates `village-acrl-1..4`, see "The desert human start" below.) No template was saved for `bruteforce-resume-kt.mjs` at first, because the start gained no time. The best shaped prefixes are in `runs/kt-repress/start-search-fire-prefixes.json` (secondary) if the owner wants the brute force to try them anyway. A test that could still change this: polish a shaped start's gates 1-3 with the brute force (`tas-segment-pass --to-gate 3`), then draw 20+ AI races from it and compare with the same done on the control.
- Training: kart-train has no demo start. To start episodes from this opening, a `kt-repress-setup.py` patch (like `KT_START_SHAPE`) would make a share of official-start resets play the key list from GO after the countdown, in the TAS key order of `bench-tasexact` (the upstream order diverges, see `kart-train-export.md`), before the first observation. Not done, and not recommended on this evidence. LS's start reward (gauge and nitro before section 12) pays for this behaviour, and on desert it measured no faster than the AI's own start.

### The desert human start (owner 2026-12-07: "desert with desert, village with village")

The owner's objection to the transplant above: ACRL is a village record, so it is no reference for desert, and the AI that drove on after a swing was never trained from that state. This section reads the start off the desert human record itself and searches the route after it.

**What the human does** (李宰赫 1:49.84, 先驅者 迅, B站 BV1tZJVzSE3C; TAS repo `tools/tas-video-frames.mjs` grabs the video every 0.1 s with headless Edge, contact sheets in `runs/ref-video/xun-start/` of the TAS repo; race second = video second - 6.96, from the HUD race timer; the 0.1 s speeds are the `fine` block of `runs/ref-video/xun-speed.json`):

| Race s | What the frames show |
|---|---|
| 0-1.3 | straight, 185 km/h at 1.04 s (116.480: 195 at 1.0 s) |
| 1.34-1.9 | **swing 1, left**: the minimap arrow yaws left, the gauge bar runs from 0 to about 0.62, speed 237 to 202 km/h |
| 2.1 | orange flame behind the kart and 202 to 233 km/h: an up re-press in the exit window (small boost) |
| 2.15-2.9 | **swing 2, right**: the arrow yaws right, the gauge from 0.62 to full at about 2.94 s, speed 235 to 210 km/h |
| 2.94-3.04 | **nitro**: the HUD boost counter (minimap, 加速) goes 0 to 1 between video 9.90 and 10.00, the bolt lights, 214 to 261 km/h by 3.9 s |
| 4.4-5.0 | first corner drifted, the gauge fills again, a second nitro about 5.5 s (246 to 282 km/h) |

Against 116.480 per checkpoint gate (`tools/tas-human-compare.mjs` of the TAS repo: both speed traces integrated to distance, the human's scaled by 1.029 to the same race distance; so a gate time is where the human has covered our distance to that gate, accurate to a few hundredths here and an estimate, not a measurement of the human's line):

| Gate | 116.480 | Human | Human ahead by |
|---|---|---|---|
| 1 | 3.040 | 3.12 | -0.08 (the swings cost speed on the straight) |
| 2 | 10.416 | 9.69 | 0.73 |
| 3 | 13.264 | 12.30 | 0.96 |
| 4 | 21.296 | 19.82 | 1.48 |

So the human is about 1 s ahead by gate 3 and 1.5 s by gate 4, as the owner said. How much of that is the swing start is not separable from these numbers: segment 1 (gate 1 to 2) also holds the first corner, where the human's slowest is 220 km/h against our 190, and the human's nitro runs through the corner (fired at 3.0 s), while 116.480 fires at 6.74 s after the corner.

**The human's start in the TAS physics** (`tools/start-shape-desert-human.json`: the phases read off the video, keys per swing as the physics needs them; `start-search.mjs --shape`, `runs/kt-repress/start-search-desert-human.txt` on the secondary). As read (left first, drift from 1.10 s), the kart over-rotates or hits the left side of the start straight at about 1.8 s, every time: the TAS race starts from the time-trial slot, while the human starts from the right slot of a two-kart grid, so the room to the left differs. The search over phase lengths (+-12 frames, both directions, 300 candidates, must fire) ends **right first**, nitro at 2.640 s, scored at gate 3 13.804 against the control's 12.822 (+1.0 s, 1 wall); its seed race (the template, then the 116.480 model) crosses gate 1 at 4.40 s (116.480: 3.04). Saved anyway as `desert-human-1` in the TAS repo's `tools/tas-start-templates.json`, with the 4 village-derived starts of the search above as `village-acrl-1..4` (`derived` says which map each comes from).

**Trial of the resume's start step** (2026-12-07, secondary, one search thread, 30 s per checkpoint segment, GO to gate 4 with lookahead 1; `runs/start-trial*/chain-kt.log` and `kt-step-start-*.log` of the TAS repo). Gate 4 = crossing time; score = crossing - 0.5 s x (slots + gauge):

| Seed (template, then the 116.480 model, best of 7 drives that replays from GO) | Gate 4 seed | Gate 4 after the pass | Score after |
|---|---|---|---|
| 116.480's own keys | 21.296 s, 1 slot | about 21.264 s (window leads; the pass itself fell back to its input, see below) | about 20.76 |
| 115.856's own keys (the newest best, an LS race, trial 2) | 20.896 s, 2 slots | 20.896 s, 2 slots | 19.896 |
| `village-acrl-4` (village-derived) | 21.024 s, 2 slots | **20.832 s, 2 slots** (whole race 116.672 s with the AI after gate 4) | **19.831** |
| `village-acrl-1` | 21.584 s, 1 slot | about 21.488 s (window leads; the pass fell back) | about 20.99 |
| `village-acrl-2` | 21.136 s, 1 slot | 21.136 s (no window gained at gate 4) | 20.636 |
| `desert-human-1` (desert-derived; trial 4, after the owner allowed it at BELOW_NORMAL) | 22.368 s, 2 slots (21.94 s under the physics before the 19:00 clip-length fix) | 22.272 s, 1.67 (whole race 117.984 s with the AI after gate 4) | 21.436 |

- The village-derived start with its route searched is ahead of both own starts at gate 4: 0.464 s ahead of 116.480 and 0.064 s ahead of 115.856, with as many slots. Its whole race is still slower (116.672 s): only the AI drove after gate 4. The desert-derived shape, on the TAS start slot, is the slowest: 1.44 s behind `village-acrl-4` at gate 4 after the same pass.
- Two faults the trial found, fixed: (1) with `--to`, the checkpoint pass ends on its fastest whole race, which is its input when the keys after the stretch no longer finish, so its stretch gains were thrown away (`tas-segment-pass.mjs` now also writes `stretchInputs`, the stitched keys after the last window, and the resume scores those); (2) a seed drive measured from a restored snapshot can finish where the same keys from GO do not (3 of 7 seeds in trial 1); `start-seed.mjs` now keeps only races a fresh session replays from GO to the same finish.
- The rest runs automatically: the chain's end calls `bruteforce-pause.ps1 -Restart`, which starts `bruteforce-resume-kt.mjs`; its start step now seeds from the best keys and every desert template, 90 s per segment on 8 workers through gate 4, keeps the best score at gate 4, finishes that stretch with the AI and hands the race to the corner steps and the Rust passes.

**What LS learned at the start** (`ls-status.ps1`, `train-starts.csv` of `kt-ls`, 7012 official starts in 1.5 h, 15-minute buckets): the share of starts that fire a nitro before section 12 went 0.4, 1.1, 2.3, 2.2, 8.4, 46.5, **82.6 %**, but the time at section 12 stayed 6.55-6.59 s in every bucket and slots + gauge there fell from 1.96 to 1.09. So the policy fires one of the two slots it fills in the first corner a little sooner (before section 12 instead of at section 14); it did not learn a swing (a swing start fires at about 3 s and would reach section 12 sooner). Its official-start finishes improved (mean 119.01 to 117.67 s, best 115.82 s in training), which is the corners and the links, not the start.

**Training from a swing start** (smoke-run 2026-12-07 20:23, see "Two-swing start templates" below for whether L3 uses it). `kt-repress-setup.py` has an opt-in patch: env `KT_START_KEYS={"share":0.3,"file":"<TAS repo>/tools/tas-start-templates.json","names":["village-acrl-4"]}` makes that share of the official-start resets (training workers only; evals and timed races untouched) replay a template from GO tick by tick through `applyKeys` (the TAS key order, so the template plays exactly as in the TAS physics) before the first observation. The replayed ticks earn no reward and the race clock runs, so finishes stay honest; the LS start reward is off in those episodes. Each replay writes a row to `runs/<step>/train-startkeys.csv` (template index, frames, position, physics state at the hand-off); `tools/start-keys-check.mjs` compares the rows with the TAS physics at the template's last frame. Smoke (`kt-repress-chain.ps1 -Smoke -Copy webclone-repress-next -Procs 2 -Envs 2 -HoursLs 0.05 -StartKeysFile <share 1.0, village-acrl-4> -TrainOpts "--repeat 1"`, 3 min, exit 0): 12 replays, all at the TAS position to the last digit (distance 0) and in nitro (state 3), as TAS col 182. The running chain does not see it: L2 and L3 run on the copy rebuilt before LS (the chain rebuilds only for LS), and the patch does nothing without the env variable. To use it: `kt-chain-swap.ps1 -Stage l2 -From l3 -StartKeysFile <json>` (or `kt-repress-chain.ps1 -StartKeysFile`): the new chain rebuilds the live copy with `--refresh` once the adopted trainer has ended (no trainer uses it then; if the build fails, L3 runs without the start keys and the log says so) and sets the env variable for L3 only. Cost: about 190 extra physics ticks per affected reset (2.6 % of a 7300-tick race, so under 1 % of throughput at share 0.3 of the official half), and those episodes never practise the first 3 s themselves; the real cost is a handover (stop the chain at a stage boundary, rebuild, restart from the stage's `last.pt`).


### Two-swing start templates with the mid-swing re-press, the comparison, and L3 (2026-12-07 20:20-)

The owner (2026-12-07): the two-swing start (swing, swing, gauge full, nitro) is a general technique, most maps leave a stretch after GO for it, and desert does too. Templates are named by the technique (`desert-two-swing-N`); where each shape came from is only in its `source`. Only desert numbers are compared here.

**The re-press between the swings** (`tools/start-repress.mjs`, secondary, `<TAS repo>/runs/start-compare/repress.log`). The human fires a small boost between swing 1 and swing 2 (about 2.1 s, 202 to 233 km/h). For each template: swing 1 and 2 are the first two drift-key runs of 10+ frames; the template's own re-presses before swing 2 are removed and one is tried on every frame from 6 before the end of swing 1 to 12 after the start of swing 2, and none as a reference. A candidate counts only if the small boost fires (state 2) and the nitro still fires; the 116.480 model drives on (argmax and 2 draws), scored at gate 2 as crossing - 0.5 s x (slots + gauge).

| Name now (TAS repo `tools/tas-start-templates.json`) | Was | Swings (frames) | Re-press: old frame -> searched | Score at gate 2, 116.480 model: no re-press / old / searched |
|---|---|---|---|---|
| desert-two-swing-1 | village-acrl-4 | 58-96 right, 104-129 left | 103 -> 109 (116.480 model), **108** (1.728 s, 114.752 model; kept) | 10.954 / 10.290 / 10.201 |
| desert-two-swing-2 | village-acrl-3 | 58-96, 104-125 | 103 -> 103 (1.648 s) | 10.323 / 9.923 / 9.923 |
| desert-two-swing-3 | village-acrl-1 | 58-96, 105-126 | 104 -> 102 (1.632 s) | 10.634 / 9.949 / 9.934 |
| desert-two-swing-4 | village-acrl-2 | 58-96, 104-125 | 103 -> 103 | 10.331 / 10.026 / 10.026 |
| desert-two-swing-5 | desert-human-1 | 66-103 right, 134-166 left | 133 -> 133 (2.128 s) | 11.636 / 11.222 / 11.222 |

Every template already had a re-press that fires, and dropping it costs 0.30-0.75 s of score at gate 2 (0.50-0.87 s with the 114.752 model), so the re-press is worth keeping. All five swing right first: on the TAS start slot (the time-trial slot) a left first swing runs into the left side of the start straight (see above).

**Keeping it in the search.** A checkpoint pass from GO may overwrite the throttle of the start (the swing and link edits set it). So a template seed's pass starts at gate 1 (`--from <gate 1 frame>`; its first window opens 45 frames before gate 1, after the re-press), in `tools/start-compare.mjs` and in the resume's start step (`bruteforce-resume-kt.mjs`). The re-press timing is searched by `start-repress.mjs` instead. Every pass result below still has its re-press (checked on the stitched keys).

**The comparison** (`tools/start-compare.mjs`, secondary, 2 search workers at below-normal priority, 60 s per checkpoint segment, lookahead 1; logs in `runs/start-compare/` of this repo). Own starts: the key file, pass from GO to gate 4 (swing on). Templates: the template, then the hand-off model (best of argmax + 6 draws that replays from GO), pass from gate 1 to gate 4. Gate times in seconds, slots + gauge after the slash.

Run 1 (20:21-21:07), hand-off model = the 116.480 model:

| Start | Gate 1 | Gate 2 | Gate 3 | Gate 4 |
|---|---|---|---|---|
| 115.856's own | 3.040 / 0.15 | 10.336 / 0.05 | 13.104 / 0.16 | 20.896 / 2 |
| **114.752's own** | 3.024 / 0.15 | 10.336 / 0.01 | 13.088 / 0.19 | **20.784 / 2** |
| desert-two-swing-2 (re-press 103) | 3.120 / 1 | 10.080 / 0.58 | 13.200 / 1 | **20.992 / 2** |
| desert-two-swing-3 (102) | 3.120 / 0 | 10.144 / 0.27 | 13.328 / 1.13 | 21.312 / 2 |
| desert-two-swing-4 (103) | 3.120 / 1 | 10.064 / 0.50 | 13.296 / 1.20 | 21.136 / 1 |
| desert-two-swing-1 (109) | 3.104 / 0 | **9.792** / 0.03 | 13.200 / 0.75 | 21.328 / 2 |
| desert-two-swing-5 (133) | 4.400 / 0 | 11.312 / 0.99 | 14.336 / 0.17 | 22.048 / 2.58 |

Run 2 (21:08-21:28), hand-off model = the model of 114.752 (L2 sweep `1207-2007-best-01ed6d4b4526.pt`, exported to `<TAS repo>/runs/ai/desert_R01.kt-114752.policy.json`; `tas-kt-check` drives 114.752 from GO, 7172 of 7172 frames the same), so that the route after a swing is driven by the same model as the own start:

| Start | Gate 1 | Gate 2 | Gate 3 | Gate 4 |
|---|---|---|---|---|
| **114.752's own** | 3.024 / 0.15 | 10.288 / 0 | 13.072 / 0.19 | **20.704 / 2** |
| desert-two-swing-1 (re-press 108) | 3.104 / 0 | **9.968** / 0.13 | 13.168 / 1 | **21.040 / 1** |
| desert-two-swing-2 (103) | 3.120 / 1 | 10.112 / 0.35 | 13.408 / 1.01 | 21.232 / 1.02 |

- **Decision (21:30): L3 does not get the start keys.** The rule was: install if the best swing start leads the best own start at gate 4 by 0.05 s or more, or ties with more slots + gauge. It trails by 0.208 s (run 1) and 0.336 s with a slot less (run 2).
- Where it goes wrong: swing starts 1-4 lead at gate 2 (by 0.19-0.54 s in run 1, 0.18-0.32 s in run 2; the nitro fires at 2.9-3.2 s instead of after the first corner). By gate 3 they are 0.10-0.34 s behind. So the swings do gain time, and the gain is lost on gates 2 to 4. Inferred, not measured: the hand-off models were never trained from a swing-start state, and 60 s per segment does not find a route that keeps the lead. This is the same pattern as the ACRL transplant above.
- Whole races, verified from GO (`start-seed.mjs` replays every race in a fresh session): desert-two-swing-1 with the 114.752 model, no pass, 114.880 s (seed); its stretch to gate 4, then the model, 115.280 s (3 walls), saved as `<TAS repo>/runs/demo/desert-two-swing-1-115280.frames.json` (its first 182 frames are the template, re-press kept). Neither beats 114.752.
- What would change this: training from the swing state (`KT_START_KEYS` is built and smoke-run, see above), or a longer pass after the swing. Training is the one that addresses the cause.

## Stage LS: start-only shaping, corner practice, harder walls (owner 2026-12-07, between L1 and L2)

What the owner and coordinator asked for, and what was built (`kt-repress-setup.py` patch, `kt-repress-chain.ps1` stage `ls`, tried out in `webclone-repress-next` with `-Smoke` before it ran):

| Part | Setting | Why |
|---|---|---|
| Length, start | 1.5 h (`-HoursLs`) from L1's `last.pt`; `--official 0.5` | the owner wants it judged after at least 1.5 h, not 22 minutes; half the episodes from the real start so the start reward and the whole-race link of the corners get used |
| Kept from L1 | link 10 m per second added (-4 m over a nitro), exceed 0.5 m per km/h, `--wall-speed-penalty 1`, `--local-wall-penalty 50` on sections 88-125 | LS is L1 plus two things. Dropping link and exceed would let the bursts the owner likes fade for 1.5 h, only for L2 (all shaping 0) to decide by speed anyway; walls come first for the owner, so the wall shaping stays. L2 decides whether any of it survives |
| Start-only shaping | env `KT_START_SHAPE={"endSection":12,"gaugeM":100,"nitroM":50}` (official starts only) | from GO until the route enters section 12: 100 m per full gauge gained (upstream's `--gauge-reward` formula: a full slot is worth 100 m) and 50 m once for firing a nitro. Nothing after section 12, so there is nothing to farm later in the race |
| Corner practice | env `KT_CORNER={"share":0.5,"ranges":[[86,88,102],[94,94,102],[116,117,127]],"speed":[140,240],"failKmh":60}` (practice episodes only) | half of the practice resets start on a section of A or B already moving at 140-240 km/h, on the line (+-0.75 m, +-2.6 degrees), with a random gauge and up to two boosters (upstream's flying start); the episode ends (truncated, bootstrapped) when the route reaches the third number (102 after A, 127 after B) |
| Failure | a decision that touches a wall, or one of the next 3, after which the kart is more than `failKmh` = 60 km/h slower than before the first touching decision, ends the episode with the fall penalty (5) | all six hits of 116.480 and 116.656 lost 105-141 km/h (`wall-scan.txt`); a brush loses a few. Practice episodes only: official starts and the timed races are never cut short |

**Section choice** (`tools/section-geometry.mjs`, desert has 153 sections, 4089 m a lap, mostly 13-20 m long near the corners): A is `91-93` (right 90, right 90, 41 m) and `97-99` (right, right, 44 m) with the hits at sections 91 and 98; B is `120` (right 90), `122` (left 90), `124` (right 90) with the hit at 122; the first corner of the lap is `9-11` (57 degrees right, 278-370 m, entered at about 4.7 s). The coordinator wrote "1-2 sections before A or B"; a section there is 13-20 m, so 1-2 sections is 15-40 m, 0.25-0.6 s at 240 km/h, which cannot be driven (the first LS smoke ended every such episode in a hit within 0.2-0.5 s). The pool starts 55-115 m before the first turn instead: sections 86-88 and 94 (A), 116-117 (B), 1-2 s of run-up. Window end 12 of the start reward: the first corner is 9-11; 116.480 holds 2 slots at section 12 (6.56 s) and fires its first nitro at 6.74 s (section 14), so the bonus pays for firing on the exit of the corner, not for filling slots it already fills.

A corner hit is reported as outcome `fell`, so the `fell=` share in the round lines of LS includes the corner episodes that ended in a hit (and is not comparable with L1's).

New logs beside `train-finishes.csv` (`runs/kt-ls/` of the patched copy): `train-corners.csv` (`wall_epoch,decisions,start_section,result,seconds,reward,walls`; result `clean` = passed the corner, `hit` = a head-on hit ended it, `other`) and `train-starts.csv` (`wall_epoch,decisions,seconds,slots_plus_gauge,nitro_fired,walls`: one row per official-start episode when the route reaches section 12). The first number to watch in LS is the share of `clean` among the corner episodes over the rounds; the smoke (2 workers, 3 minutes, the 116.480 policy) started at 8 of 8 `hit`.

How LS was put in without restarting L1: `tools/kt-handover.ps1` (run 16:34 secondary time) wrote `STOP-CHAIN` (the old chain, already parsed in memory, ends after L1), put the brute force on hold (`bruteforce-pause.ps1 -Hold`: `-Restart` and `-Resume` do nothing until `-Release`, which the new chain's end calls), and started the new chain `-From ls -AdoptL1` with its watchdog and a watcher that follows the newest stage log. The new chain waits for the L1 trainer, waits for the old feed to stop, stops the old sweeper, rebuilds the live patched copy with the LS patch (`kt-repress-setup.py --refresh`, `rl/runs` kept) and starts LS, then L2 from LS's `last.pt` (all shaping 0, wall speed penalty 1) and L3.

## Stage LB: corner B without the wall (owner 2026-12-08, after L3)

Why: every model so far bounces off the wall in route section 122 on both laps (169 -> 79 km/h in the 113.536 s race). `tools/wall-fix.mjs` found wall-free keys for the
corner by beam search, but the policy does not drive on from them: fixing one corner moved the hit to a later section, and the wall-free race is 119.776 s against 113.536 s.
The policy has to learn the corner itself. LS's corner practice left B at 0% clean in 1.5 h; in LS the bounce still paid in every race from the real start.

What the stage is (`kt-repress-chain.ps1 -From lb`, run `kt-lb`, 16 ms decisions, no shaping, from L3's `best.pt`, `-HoursLb` 4, no stall rule):

- `KT_WALL_END {"from":118,"to":126}`: a wall hit the game counts (`runtime.resultCrashCount`, the number the panel shows) in those sections ends ANY training episode with
  the fall penalty. The timed eval races and the exports are not touched, so they still show the whole race.
- `KT_DEMO {"share":0.4,"file":".../demo-b-lap1.frames.json","from":2560,"to":2740}`: that share of the official starts replays a whole race's TAS frames from GO to a random
  frame in the range, then the policy drives on. The file is `runs/wall-fix3/round1-c.frames.json` (114.832 s; its first pass of B is wall-free: lifts at frame 2655, 130 km/h
  through sections 121-124). Frames 2560-2740 are sections 116-123. `KartEnv.stepFrame` plays a frame as the TAS physics does (any slot's value 2 is a release and a press,
  no dual-booster assist). A replay of 2650 frames takes about 0.25 s of one worker.
- `KT_CORNER` as in LS but B only (`[[116,117,127]]`, half the practice episodes), `--official 0.5`, L3's start keys.

Logs in `runs/kt-lb/`: `train-zone.csv` (`kind` demo / official / corner / practice, `result` hit / clean / back, `entered` = the kart drove into the zone in this episode,
seconds in the zone, speed in and out) and `train-demo.csv` (frames replayed, position at the hand-off, replay milliseconds). `tools/lb-status.ps1` prints the clean share
per kind per 15 minutes (kt-watch.ps1 adds it to `watch.txt`); `tools/demo-keys-check.mjs` compares the hand-off positions with a TAS session of the same keys.

Smoke (2026-12-08 09:26, `webclone-repress-next`, 2 workers x 4 envs, 4 min, from L3's `last.pt`): 48 replays end exactly at the TAS physics' position (largest distance 0 m);
0 of 66 passes that drove into the zone are clean (the baseline), 7 of 21 demo hand-overs inside the zone are.

What to watch: the clean share of `official` and `corner` passes. If it is still 0% after an hour, the demo hand-overs are the lever (more share, or a range that ends later).
Expect the timed race to get slower first (the wall-free line found by search is about 0.5 s a lap slower at the exit gate).

First 25 minutes (2026-12-08 09:22-09:48, `lb-status.ps1 -BucketMinutes 10`): clean share of the passes that drove into the zone, official starts 5.7% -> 40.0% -> 57.5%
(n = 689, 557, 334), demo hand-overs before the zone 1.2% -> 17.2% -> 25.2%, corner practice 3.4% -> 6.2% -> 8.0%, practice 6.2% -> 18.7% -> 24.4%. A clean pass takes 3.3 s
in the zone, in at 173-188 km/h, out at 191-200. Trainer 4,900-6,700 fps. The timed race at round 40 was 114.74 s with 4 wall hits.

### The zone was too short (2026-12-08 10:20): the hit moved to the section before it

After 50 minutes the clean share of official passes stood at 74-82%, but the exported races still had 3-4 wall hits and got slower (114.7 -> 116.3 -> 118.5 s).
`corner-trace.mjs` on the 10:08 and 10:14 exports: all four approaches to B hit the wall in section 117 (236 -> 205 km/h, 0.7 s before the zone starts at 118), and the exit has
light hits in section 129. The 113.536 race has no hit in 112-117; its two hits are in section 122. So the policy moved the bounce to just outside the zone, and the clean share
counted those passes as clean.

Changed: zone 113-131 (`-ZoneFrom`, `-ZoneTo`), corner practice starts in 110-112 and ends at 132 (`-CornerB`), demo hand-over from frame 2400 (section 112). LB restarted at
10:21 from the 10:18 `last.pt` (copy `runs/kt-desert/lb-last-1208-1025.pt`); the first run is `kt-lb.old-<stamp>`. The clean share starts again under the new zone.
Rule for the next zone like this: check the exports with `corner-trace.mjs --sections 0-152` before believing the clean share.

`tools/lb-early-stop.ps1` (owner 2026-12-08: above 90% the stage can end early) writes the step's STOP file once the official passes of the last 10 minutes are 90% clean
(300 passes or more) and a clean pass takes 9.5 s or less; the chain then goes on to LT. Log: `runs/kt-desert/lb-early-stop.log`.

### Two shaping terms in the zone rule (2026-12-08 10:46 and 11:31)

- **Speed gate** (`-GateSection 118 -GateKmh 200 -GateM 2`): with the wider zone the clean share was 0.0% of 2,075 official passes in 24 minutes. The policy went back to the
  hit in section 122 on every pass; a hit only ends the episode, so nothing told it to arrive slower. Entering section 118 above 200 km/h now costs 2 m of reward per km/h.
  With it: gate speed 218 -> 188 -> 151 -> 142 km/h per 10 minutes, clean share 0.2% -> 12% -> 51% -> 70% -> 86%.
- **Pace** (`-PaceSeconds 9.0 -PaceM 30`, owner 11:28: "it is braking and gripping through, that loses 5 s"): the gate was overshot. `corner-trace.mjs --trace` on the 11:27
  export: throttle released on the straight in section 117 (194 -> 130 km/h, slide angle under 45 degrees), 113-171 km/h through 119-124, no wall. The zone takes 10.1 s and
  11.6 s on the two laps against 8.99 and 8.94 s for the 113.536 race that bounces off the wall, so the race is 3.8 s slower at B alone (120.464 s in all).
  A pass that drove in and left without a hit now earns 30 m per second under 9.0 s and loses 30 m per second over. LB restarted from its own `last.pt` at 11:31, 2 h at most.
- **A hit costs metres, the episode goes on** (`-HitM 200`, `-PaceM 50`, `-GateM 0`, 11:49): 15 minutes of the pace term at 30 m/s changed nothing, a clean pass stayed at
  11.1-11.2 s while the clean share went on rising (78% -> 88%). Reason (inferred, not measured): a hit that ends the episode also takes away everything after it, about 600 m
  at the trainer's discount (0.9985 per 16 ms decision), so trying a faster line was never worth 60 m of pace reward. Now a counted hit in the zone costs 200 m and pays no
  pace reward; the pace term is 50 m per second. A pass that bounces is about -287 m (with `--wall-speed-penalty`), the 11.1 s crawl -105 m, a clean 9.5 s -25 m.
  The gate is off: the human line swings in fast and would be over 200 km/h at section 118.
- L4 has none of these terms, only the zone rule, where a hit ends the episode.

`train-zone.csv` has `gate_kmh`; `lb-status.ps1` prints its mean, and the panel has a tile for the stage (clean share, seconds of a clean pass, gate speed; `kt-feed.py` `focus`).

## Stage LT: the policy does the swing start itself, and L4 (owner 2026-12-08, after LB)

Why: with `KT_START_KEYS` the template plays all 176 frames of the two-swing start and the policy only drives on, so it never decides anything inside the swing. Its own starts
stay as they were (first nitro before section 12 in 0-9% of them).

`kt-repress-chain.ps1 -From lt` (run `kt-lt`, `-HoursLt` 2, from LB's `last.pt`), then `l4` (run `kt-l4`, L3's settings with `KT_WALL_END` kept, stall rule, from LT's `last.pt`):

- `KT_DEMO` is a list now, `{name, share, file, from, to}` each; a share is of all official starts and one draw picks the demo. LT has `start` (0.5, `demo-start-two-swing-6.frames.json`
  = the template's keys, hand-over at a random frame of 0..176) and LB's B demo, named `demo` (0.15).
- `KT_START_SHAPE` (LS's start-only reward: 100 m per full gauge gained and 50 m once for the first nitro, from the hand-over until route section 12) runs for the policy's own
  starts and for the `start` hand-overs, so finishing the swing pays at once. Not for a full template replay, not for a hand-over past section 12.
- `KT_WALL_END` and B corner practice (0.3 of the practice episodes) stay on, so corner B is not unlearnt.

`train-starts.csv` has a `replayed` column (frames replayed before the policy took over, 0 = its own start); `lb-status.ps1 -Run kt-lt` prints own and handed starts side by side
(seconds at section 12, share that fired a nitro, slots plus gauge) and a `start-demo` column in the zone table.

Smoke (2026-12-08 09:44, `webclone-repress-next`, 2 workers x 4 envs, 4.5 min, from L3's `last.pt`): 34 start hand-overs and 10 B hand-overs end exactly at the TAS physics' position;
a nitro before section 12 in 40-46% of the handed starts, 0-8% of the policy's own (the baseline LT has to move).

What to watch in LT: the own starts' nitro share and seconds at section 12. What decides whether it worked: L4's exports, the first gates against 113.424's (the template start).

## Trainer speed and the L2 flags (owner 2026-12-07 18:20)

Per round of 49,152 decisions (192 envs x 256 steps), means of the rounds after the first 30, from the stage logs (`kt-desert/kt-*.log`):

| Stage | fps | round | sim wait | update | rest (action choice) | machineCpu |
|---|---|---|---|---|---|---|
| kt-s3 | 7,225 | 6.8 s | 0.7 s (10.6%) | 4.6 s (67.1%) | 1.5 s | 56% |
| kt-s4 | 6,793 | 7.2 s | 0.7 s (9.6%) | 4.9 s (67.4%) | 1.7 s | 59% |
| kt-l1 | 5,906 | 8.3 s | 1.0 s (11.9%) | 5.5 s (65.8%) | 1.9 s | 63% |
| kt-ls | 5,632 (last 150 rounds 5,465) | 8.7 s | 1.1 s (12.7%) | 5.7 s (65.1%) | 1.9 s | 64% |

- The patch's own work is on the Node side and shows in the sim wait: +0.3 s per round in L1 and +0.4 s in LS against kt-s4 (+4-5% of the round at most, and that wait also grows when the machine is busier). Its per-step code is a handful of comparisons; the CSV logs are about 3 rows a second over the whole run (`train-corners` 0.65/s, `train-starts` 1.3/s, `train-finishes` 1.3/s: one `readFileSync` of `progress.csv`, one failing `wx` write and one append each), so they cost nothing measurable.
- The rest of the gap is on the main process: update +0.6-0.8 s and action choice +0.2-0.3 s, both 12-16% slower with identical settings (`threads=4 inferenceThreads=4 pipeline=2`, same python, same `--repeat 2`) and a model that is only 2 inputs and 1 logit bigger. The patch does not touch that code (`train.py` additions are a few tensor reductions per round). So it follows what else runs: `machineCpu` is 4-5 points higher, and a CPU sample of the secondary (12 logical CPUs, not 16) in L2 shows msedge (panel and 3D view) at 1.1 logical CPUs, node 2.0 (env workers), python 6.4, Defender 0.2 on top. That the cause is load and not the patch is an inference from this decomposition; a controlled A/B (same checkpoint with the patch and with upstream) was not run because it would take the machine from the training.
- `--torch-threads 6 --async-update` (the owner's measurements: +4% and +3%) go on from L2 (`kt-repress-chain.ps1 -TorchThreads 6 -AsyncUpdate`, added to every step that chain starts). The running chain could not take them (its arguments are fixed when it starts), so `tools/kt-chain-swap.ps1` replaced it while the LS trainer kept running: it stops the old watchdog and the old chain (hard, so its tail does not run), then starts a new chain with `-From l2 -Adopt ls` and a new watchdog; the new chain waits for the LS trainer, replaces the feed and the sweeper, and starts L2 with the flags. Done at 18:25:27, LS ended 18:26:47, L2 started 18:27:18 from LS `last.pt` with `--torch-threads 6 --async-update`; the brute force stayed on hold the whole time. The same tool does the next change (`-Stage l2 -From l3`).
- Result (18:34, L2 rounds 21-45 against the same rounds of LS): **5,366 fps against 5,848 (-8%); the last 10 rounds 5,207 (-11%; LS rounds 101-125 averaged 5,910)**, with `machineCpu` 95% against 62-63%. A CPU sample of 30 s in L2 (12 logical CPUs): the python main process 6.4, the 12 Node workers together only 2.0, msedge 1.1, Defender 0.2 - the main process eats the CPUs the workers need (inferred: spinning torch threads and the update thread of `--async-update` on top of 12 workers on 12 logical CPUs). On this machine the two flags do not help; the owner's +4% and +3% were measured one at a time. With the async update the update column means only the wait for the update (23-34%). Whether one of the two flags alone helps was not tried (each try is a stage restart).
- **Reverted (coordinator decision 18:37): L2 restarted without the flags.** `kt-chain-swap.ps1 -Stage l2 -From l2` replaced the chain again (`-Adopt l2` waits for the L2 trainer), `runs/kt-l2/STOP` ended the trainer after the current round (11 s, no kill), and the new chain started L2 again at 18:37:53 from LS `last.pt` (the first run moved to `kt-l2.old-20261207-183753`). The numbers above are confounded: another agent's `tas-segment-pass` (1 worker, about 1.1 CPUs, from 18:39:48) shares the secondary. First 20 rounds without the flags: **5,073 fps against LS's 6,118** (rounds 1-15 about 4,800 at machineCpu 73-76%, rounds 16-24 5,500-5,950 at 65-67%; LS 5,900-6,800 at 59-61%), so the machine, not only the flags, was slower in these windows.
- **Stall rule (L2, L3; coordinator 18:37):** `Stage-Best` alone counted only `replay_ok=1` exports, and the replay bug (LS exports since about 17:45) left none. The loop now watches two bests: the step's `replay_ok` exports from the step's own start on (`$since`) and the trainer's own best timed race (`progress.csv` `best_s`, `Stage-Eval`); a new best in either resets the 60 min clock, otherwise `STOP` is written. The first poll after the start counts as a new best (the start checkpoint's `best_s` is carried over). The 4 h limit is the trainer's `--hours`.

## Stages (`tools/kt-repress-chain.ps1`, one chain, panel curve continues s1..s4, l1..l3)

| Stage | Decision | Reward | Start from | Ends |
|---|---|---|---|---|
| L1 | 32 ms (`--repeat 2`) | link 10 m per second of boost added (-4 m over a nitro), exceed 0.5 m per km/h, walls: speed 1 + local 50 m (sections 88-125) | the 116.480 checkpoint (sweep pt `1207-1326-best-b8c0923f207a`) | 2 h |
| LS | 32 ms | L1's shaping plus the start-only gauge/nitro reward and corner practice with the failure rule (section "Stage LS"), `--official 0.5` | L1 `last.pt` | 1.5 h |
| L2 | 32 ms | 0 (wall speed penalty 1 stays) | LS `last.pt` (best.pt would be an early near-copy of the stage's start) | its own fastest TAS-exact export has not improved for 60 min, max 4 h |
| L3 | 16 ms (`--repeat 1`) | 0 (wall speed penalty 1 stays) | L2 `best.pt` | same rule, max 6 h |

`--repeat 1` rescales gamma, lambda, rollout and episode length from `repeat_defaults` (gamma_16 = sqrt(gamma_32), same for lambda). Observation
features are in seconds or in the previous decision, so none assumes 32 ms. Beside the training: `kt-export-sweep.py --repress` (every new
checkpoint exported TAS-exact, link-scanned by `link-scan.mjs`, `runs/kt-repress/sweep/sweep.csv` has `run, represses, windows, used, boosts,
over_nitro, chained_corners`; a faster race replaces the panel's best) and `kt-feed.py` (`runs/kt-desert/panel.json`, `status.json` with the
last timed race's link numbers per step and the sweep's last and fastest export).

## For the brute-force hand-off driver (kt.rs / tas-kt-driver.mjs)

- Heads `[4,4,2,2,2]` (steer, accel, drift, boost, exceed); `repeat` 1 or 2 from the policy file; obsDim 84.
- Accel choice 3 = TAS value 2 on the decision's **first frame**, only if `driftLifecycleB50 > 0` at that frame; else value 1.
- `o[82]`, `o[83]` as above; previous-action obs treats a re-press as held.

## Gates (2026-12-07)

1. Scripted re-press (a gated checkpoint, `tools/kt-repress-gate.py`): train env 129.34 s with 93 re-presses all fired in 59 windows; exported keys
   reproduce tick for tick (`kt-keys-compare`: first differing tick none, largest state difference 0), `race-run` finish frame 8084 (same), `link-scan`
   61 windows / 61 used / 93 boosts, 36 of them over a nitro.
2. Warm start: the expanded kt-s4 checkpoint races 117.31 s in the train env and its TAS-exact export is frame for frame the published 117.312 s keys (0 of 7332 differ).
3. Smoke (5 min, 4 workers, `--mini-boost-reward 2`, `kt-repress-chain.ps1 -Smoke`): the expansion through `--init` runs, rollouts sample the re-press
   (in a window 4.3%, outside 4.7% at the start; 2.6% / 3.1% after 40 rounds, so the share did **not** rise in 5 minutes; that is why the reward is 3 m now),
   deterministic evals have 0 re-presses (they take the argmax), and its round-5 `best.pt` is already a faster TAS-exact race than kt-s4: **116.656 s**
   (7291 ticks, 6 collisions; `kt-keys-compare` identical per tick, Rust `race-run` finish frame 7291, `tas-verify` game from the countdown
   frame 7291 with position difference 0; link scan: 0 re-presses, 54 windows opened, 20 used, 20 mini-boosts, 0 over a nitro, 2 corners with a chain).
   Saved as TAS repo `runs/demo/kt-desert-116656.frames.json` and published as the panel's best.
4. Repeat 1 (L3 path): a 2-minute run at `--repeat 1` trains and evaluates (16 ms decisions), and its checkpoint exports TAS-exact:
   7306 ticks (116.896 s), identical per tick in `kt-keys-compare`, Rust finish frame 7306.

## Tools

`kt-repress-setup.py` (build), `kt-repress-expand.py` (82 to 84 as a file), `kt-repress-gate.py` (gated test policy), `kt-repress-value.mjs` (reward physics),
`kt-repress-chain.ps1` (stages; start with `SCRIPT=kt-repress-chain.ps1 bash tools/kt-start.sh`), `bruteforce-pause.ps1` / `bruteforce-resume-kt.mjs`
(pause the TAS brute force at a pass boundary, resume in place or restart from its best keys), `kt-export-keys.py --repress`, `kt-export-sweep.py --repress`.
LS stage (2026-12-07): `kt-handover.ps1` (put LS between a running L1 and L2: STOP-CHAIN, brute-force hold, new chain `-AdoptL1`), `bruteforce-pause.ps1 -Hold|-Release|-Force`,
`section-geometry.mjs` (sections along the lap: arc, length, turn, width; marks the sections of wall hits), `start-scan.mjs` (first nitro and checkpoint-gate crossing times of
key files or `tas-segment-pass --out` results, side by side), `start-gain.mjs` (swing templates at the start scored at gate 2), `key-cuts.mjs` (gate frames and wall-corner visits
of a key file, for the resume script). `bruteforce-resume-kt.mjs` now runs the start step and the four corner steps in JS before the Rust passes (below).
