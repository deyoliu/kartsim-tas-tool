# Moving obstacles in kart-core and the editor (#34)

Design sketch of 2026-12-12 (read-only survey of the code as of `ec42b00`). The Node side (`tools/moving-obstacles.mjs`) is the reference: Rust must be bit-identical with it, kart and obstacle triangles, every frame. Line numbers are from that commit.

## What the Node path runs

| Code | When | State | Port |
|---|---|---|---|
| `tools/moving-obstacles.mjs` (167 lines) | Load: node tree, each root posed by its ToMovableObject (fallback uses `Math.hypot`). Each render: `composeMatrix` (basis × scale, f64), then parent × local, 4×4 f64 column-major | one 16-number f64 world matrix per node, one PRS runtime per animated node, `touching`/`touched` | plain math; it replaces the three.js scene |
| `client/src/resources/track-prs-animation.ts` (555) | `applyTrackPrs`: `mapPrsTime` three times on one shared runtime (position, rotation, scale), `sampleVec3` (linear/step), `sampleScalar` (Hermite), `approximateQuaternion` (approximate nlerp, not slerp), `axisQuaternion`, Z·Y·X multiply, `quaternionBasis` | `PrsRuntime { anchor, previousCycle, reverseHalf, rangeStart, rangeStop }` | plain math |
| `client/src/resources/moving-obstacle.ts` (371) | Load: `admitMovingObstacle` (`ob`/`press`/`press100` markers, cull 3 swaps b and c, strip winding, `velFactor` via `parseFloat`). Step: `update` → `shouldThrottle` (every 333 ms when farther than 4r+10 from the kart) → `updateTriangles` (y-up to z, normal, centre, motion = Δcentre·1e3/elapsed) → radius | `lastUpdateMs`, `center`, `radius`, `currentTriangles`; per binding `normal`, `motion`, `previousCenter` | plain math |
| `client/src/world/obstacle-lifecycle.ts` (70) | Step: update animators, register pairs (at most 8 within 4r), commit | pairs, `pendingObstacleTriangles`, `obstacleSurface` | plain math |
| `client/src/world/obstacle-surface.ts` (157) | Substep: `queryBest` (linear scan; wall if \|n.y\| < 0.65; the FIRST equal fraction wins, unlike the static surface), `buildHit` (surfaceVelocity = motion, no road descriptor), `queryObb` | none | plain math |
| `client/src/world/collision-routing.ts` (51) | Every wheel and recovery ray: an obstacle hit wins if the road gives Infinity or the obstacle is strictly nearer | none | plain math |
| `driving/track-collision.ts` 208–290, `automatic-reset.ts` 74–103, `visual-scale.ts` `setVehicleVisualScaleMode` | Kart response to obstacles, hard and directional press | fields the Rust `Vehicle` already has | plain math |
| `vehicle/normal-race-coordinator.ts`, `normal-coordinator.ts` | Order: kart update → obstacle update (kart position) → route pass → register → commits | none | ordering |

Float hazards: matrices are f64 with no f32 rounding and the JS multiply order (do not reuse the f32 helpers in `route.rs`); `approximateQuaternion` mixes rounded and unrounded steps (`f32(f32(b0-a0)*weight + a0)`), port it token by token; use `math::{sin,cos,hypot3}` (V8's bits); `>>>0` is u32 wrapping, `|0` is i32, key times are signed i32; the f32 product order is x, z, y in the distance and throttle sums; `velFactor` needs JS `parseFloat` (longest numeric prefix); `pointDistanceSquared` stays f64.

## Track data

`kart-core/src/resources/track_file.rs` drops three things the port needs: the ToMovableObject pose (`jG`, the `skip(5*12)` at line 220) and its nested node tree (221); each node's additional-property XML (249, holds the `ob`/`press` markers); the PRS controller, stamp 575341866 (185–191: its `L4` base with cycleMode, frequency, phaseWord, start/stop, its key tracks, the six-word `firstLastCache`). Key layouts: Vec3 keys type 0 is 40 B, types 1 and 3 are 16 B, type 5 makes the game refuse the obstacle; rotation type 1 is 20 B, type 4 has a 5-word header and three float-key tracks (16 B for type 0, 8 B for type 3). Already parsed: Backface (slot 4), `vertex_data` positions and indices, property XML. `route.rs` turns the count `moving_obstacles: usize` into `movables: Vec<Movable>`.

## Rust shapes

One module per KartSim file. `resources/` gets the parsing; `physics/` gets `track_prs_animation.rs`, `moving_obstacle.rs`, `obstacle_lifecycle.rs`, `obstacle_surface.rs`, `collision_routing.rs`, and `moving_obstacles.rs` (the tool file's posing code).

```rust
// read-only, in Track (shared by job threads)
pub struct ObstacleSet { nodes: Vec<SceneNode>, roots: Vec<u32>, animators: Vec<AnimatorDef> }
pub struct SceneNode { parent: Option<u32>, base: Transform, fallback: Transform, prs: Option<Prs> }
pub struct Prs { base: PrsBase, position: Option<Vec3Channel>, rotation: Option<Rotation>, scale: Option<Vec3Channel>, ranges: [(i32, i32); 3] }
pub struct AnimatorDef { bindings: Vec<Binding /* node, local [[f64;3];3] */>, root: u32, vel_factor: f64, press: Option<Press> }
// mutable, a new Sim field `obstacles`, snapshotted with the vehicle
pub struct ObstacleWorld { started: bool, matrices: Vec<[f64; 16]>, runtimes: Vec<PrsRuntime>,
  animators: Vec<AnimatorState /* last_update_ms u32, center, radius, triangles, bindings { normal, motion, previous_center } */>,
  paired: bool, kart_paired: bool, surface: Option<Vec<u8>> /* indices of registered animators */, touching: bool, touched: bool }
```

- The scene clock is `RaceState.now`. The mutable state lives in `Sim` (wheel probe, wheel recovery and obstacle response query it from inside `Sim` methods). Add `Sim::new` and move the 11 places that build a `Sim` onto it. In `tas/session.rs` snapshots go from `(Vehicle, RaceState)` to also carry `ObstacleWorld`.
- `surface` is stored as animator indices: exact, because the kart's update runs before the animators update within a step.
- Hooks: `countdown` starts obstacles at GO − 464 ms before the 3000 ms step and renders after every coordinator run; `frame` renders right after `run_coordinator`, before the warp tick; `run_coordinator` updates after `advance_vehicle_frame`, registers after the route tags, commits last; `place_mid_course` starts at now + 16 (`keyboard-env.mjs:408`); `place_at_start` gives `ObstacleWorld::default()`.
- Serialization: leave `ObstacleWorld` out while `!started`, so tracks without obstacles dump and hash exactly as today (the `WarpNext::idle` rule).
- `RayHit.descriptor` becomes `Option<usize>` plus an `obstacle` flag (touches `wheel_probe`, `special_road`, `wheel_recovery`). `Track::ray` stays static-only for legality, `ai.rs` and `kt.rs` (race-core's `walls`); physics uses `Sim::world_ray`.
- `Legality::check` reads `sim.obstacles.touched`. `env-server.rs` gets it through `Race`. In `app/src/race.rs` delete the refusal (line 36); panics from other unported paths are already caught at `race.rs:9`.

## The parity lever

- `kart-core/tools/race-state.mjs` (not a stamp file): add `obstacles` to `raceSnapshotter`, built from `env.obstacles` in Rust's serde shape (surface triangles mapped back to animator indices by identity); `race-dump.mjs` also writes `obstacleHash` per line.
- `race-check` deserializes `obstacles` from the GO state, computes the same hash, reports kart and triangles separately. `--control phase` shifts the anchor by 16 ms and must fail.
- `tools/obstacle-dump.mjs` + `kart-core/src/bin/obstacle-check.rs`: pose the scene with no kart (nothing throttles) for every obstacle track, compare matrices and triangle hashes.
- Obstacle tracks the exe can read (mirror containers): `forest_R06` (hit at frame 767), `beach_R03` (second track), `beach_R04`, `brodi_R02`, `castle_I05`, `china_R02`. In DataPack, not readable: `village_R14`, `abyss_R03`, `camelot_I01`, `camelot_I02`.

## Phases

| # | Work | Size | Check | Parallel |
|---|---|---|---|---|
| 0 | The type definitions above, one commit | ~80 lines | compiles | first |
| 1 | Parser and `route.rs` `movables` | ~150 lines, 2 files | `track-structure --obstacles` equals `tas-obstacles.mjs list` on forest_R06 and beach_R03 | with 2, 5 |
| 2 | PRS, animator and posing math | ~550 lines, 3 new files | `obstacle-check` on every mirror obstacle track | with 1, 5 |
| 3 | Surface, lifecycle, routing, response, presses, hooks, `Sim::new` | ~350 lines, ~12 files | `race-check` on forest_R06 and beach_R03 plus the 8 old dumps | after 1, 2 |
| 4 | Remove the exe refusal; `tas-check` on forest_R06 | ~20 lines | `tas-exe-open-check` opens forest_R06; snapshot seek exact | after 3 |
| 5 | Game page (below) | ~40 lines in `tas/src/game` | `tas-keyframe-check`, `tas-seek-ab` on forest_R06 | yes |
| 6 | Legality gaps, JS and Rust together | ~40 lines | `tas-obstacles.mjs legal` (frame 1416, the 180 m/s case, controls) | after 3 |

## Phases 0 to 2 as built (2026-12-12)

Checked on the secondary (staging copy, `kart-core` release build). What differs from the sketch above:

- **Which tracks.** The six are not the whole set: the exe reads a track from the mirror first and then the trainer's own `site/p3553` (`Track::load_from(..., more)`), which holds 517 containers, and 146 of them have obstacles in Node's admission (`track-structure --obstacles --prs` over all of them). `forest_R06`, `brodi_R02`, `castle_I05` and `china_R02` are in the list as written; `beach_R03` (16 movables) and `beach_R04` (3) have **no obstacle the trainer simulates**: their movables are `type=obstacle` without collision triangles, so Node and Rust both open them with no animators. Use other tracks wherever the table above says `beach_R03` (phase 3's `race-check`: `brodi_R02` has presses, `castle_I05` is small). The mirror itself holds the six containers only as Git LFS pointers on this machine; `rho::real_file` is `load_from`'s "first folder that holds it for real" rule (since #39 through `GameFiles::folder_file`, which also reads DataPacks), shared with `track-structure --more <dir>` and `obstacle-check --more <dir>`.
- **Parser** (`resources/track_file.rs`): `Obj::Movable(Movable { name, property, pose, object })` replaces the `TrackObject` of kind `ToMovableObject` (`Pose` is the file's `jG`; `object` is `None` when the nested object is not a node, which the game refuses); `Obj::Prs(PrsController)` holds the raw key tracks (`KeyTrack { kind, record_size, bytes }`, as the JS keeps `Uint8Array` records) and `Node.additional_property` the marker XML. `TrackRoute.movables: Vec<Movable>` is every ToMovableObject (the JS `track.movables`); `moving_obstacles: usize` stays until phase 4 deletes it with the exe's refusal. `Track.obstacles: Option<ObstacleSet>` is built in `Track::new`.
- **Phase 1 needed `validatePrs`.** The admission refuses an obstacle whose PRS fails validation, so `compile` (validate plus `compileTrack`) is in phase 1's commit with the rest of `track_prs_animation.rs`, `moving_obstacle.rs` and `moving_obstacles.rs`; phase 2's commit is the check pair.
- **Shapes.** `AnimatorDef` also holds the obstacle's `name` (the render root's, `list` prints it). `PrsRuntime` has no `rangeStart`/`rangeStop`: this path only writes them. `ObstacleTriangle` has no `velFactor`/`pressMode`; they are the animator's (`AnimatorDef`). `SceneNode` order is depth first, roots in animator order, so rendering is one loop over the nodes (a parent's matrix is already posed). A parsed node met twice (shared by two parents or movables) maps to the later scene node, as the JS `Map`. API phase 3 calls: `ObstacleSet::of(&[Movable]) -> Option<ObstacleSet>`, `ObstacleWorld::new(&set)`, `start(&set, time_ms)`, `stop()`, `render(&set, time_ms)`, `update_animators(&set, time_ms, camera: impl Fn(usize) -> Option<V3>)` (`camera(i)` is `pairedPosition` for an animator in the kart's pairs, else None), `triangles()`, `triangle_hash(&set)`, `moving_obstacles::obstacle_hash`.
- **`unported()`.** Across the 146 tracks' PRS nodes: cycle mode 0 (139 tracks) and 2 (`mine_I04`, `mine_S02`, `mine_S01`, `tw_mine_I04_old`); Vec3 position key type 1, scale key type 0; rotation as quaternion keys (type 1) or a composite of three Hermite scalar axes (type 4, axis type 0); no phase word, no frequency other than 1; ranges starting below 0 on three tracks. The check covers every one of those. Not ported, so they panic: cycle mode 1 and modes above 2, a phase word, a frequency other than 1, Vec3 and scalar step keys (type 3). Refused by admission as in the game: Vec3 key types 2 and 5, rotation key types 0, 2 and 3, scalar axis types 1 and 2, empty key tracks.
- **Checks** (`kart-core/src/bin/obstacle-check.rs` against `tools/obstacle-dump.mjs`, which drives `MovingObstacles` and the game's `updateWorldObstacles` over a stub world): GO is 10000, the scene is anchored at GO - 464, the times are GO - 7000, GO - 6992 ... GO - 16, GO, then 3000 frames of 16 ms (3439 times). `--control phase` anchors Rust 16 ms late and fails on every track (the first line after the anchor). `track-structure --obstacles` prints `list`'s lines up to `, gap to route`; `--prs` adds the PRS census and why the other movables are not obstacles.

## Game page (the editor's 3D view on an obstacle track)

Obstacle poses are NOT a pure function of the clock: node matrices depend on the PRS runtime (`reverseHalf` toggles with history in cycle mode 1), triangles on `lastUpdateMs` (the throttle follows the kart's distance history) and on `previousCenter`. Three causes of the failed attempt:

- `external()` in `tas/src/game/snapshot.ts` treats everything under `s.track.data` as static, including `obstacleAnimators` and their bindings.
- `store.clientWorld` is not snapshotted; `tasClosure` exposes `prsRuntime` but not the matrices.
- The matrices are updated in `stage-update.ts:355` `updateRender`, part of the update stage. `tickFast` skips it, and `start(false)` runs most of the countdown with `tickFast`, so even keyframe 0 differs from `verify`.

Smallest correct fix: cut `obstacleAnimators` out of the data walk and add animators, binding arrays and binding objects as roots and to `volatile` (as `mutable()` does in Node); add each obstacle node's 16-number view (`world.obstacleClientWorldElements(node)`) as a volatile root; on obstacle tracks use `tick` instead of `tickFast`. Check: `tas-keyframe-check`, `tas-seek-ab --at 700-800` on forest_R06, and the obstacle hash after a seek equals `verify()` at that frame. `tas/src/game` counts toward the game stamp: merging needs `tas-catalog.mjs accept --game` with one run showing a track without obstacles is unchanged.

## Risks

- Rails, MR/HW roads and events on obstacle tracks hit other unported paths and panic; the exe catches the panic and answers with an error.
- Node never exercised cycle modes 1 and 2 or composite rotation on the 29 verified tracks: `obstacle-check` coverage matters.
- Press obstacles: the game asks for an automatic reset the tools do not model; Node and Rust still agree with each other.
- `keyboard-env` `observe` sees obstacles, `ai.rs` does not (only v10c policies are affected).
- Estimate: about 3 days of agent work, 2 for the Rust port and its bit-parity tail, the page work alongside.

## Phases 3 and 4 as built (2026-12-12)

Checked on the secondary (staging copy, release build, below-normal priority, two cargo jobs). `--more` is the trainer's `site/p3553` folder.

- **Where things are.** `physics/obstacle_lifecycle.rs` (the coordinator's update, pairing and commit as `Sim` methods and `ObstacleWorld::{register_pair, commit}`), `obstacle_surface.rs` (`ray_triangle_fraction`, `ObstacleWorld::{query_best, build_hit, query_obb}`: the first equal fraction wins), `collision_routing.rs` (`Sim::world_ray`, with a fast path when no surface is committed), `track_collision.rs` (`resolve_vehicle_obstacle_collisions`), `automatic_reset.rs` (the two presses), `visual_scale.rs` (`set_vehicle_visual_scale_mode`). `RayHit.descriptor` is an `Option` and has an `obstacle` flag; `wheel_probe`, `special_road` and `wheel_recovery` ask `world_ray`. `Sim::new` replaces the seven struct literals. `ObstacleWorld.surface` holds animator indices as `u32` (not `u8`).
- **The order.** `Race::run_coordinator`: kart update, `update_obstacles` (kart's new position, paired animators only), route pass, `register_obstacle_pair`, previous position, `commit_obstacle_snapshot`; `render_obstacles` after every run (countdown and `frame`), `start_obstacles(GO - obstacle_phase_ms)` before the countdown, `now + 16` in `place_mid_course`, `stop_obstacles` first in `place_at_start`. Stopping leaves the animators' normals, centres and radii as they were (as `MovingObstacles.stop`); `Race::idle` is a race that has not run (a new env), for practice-start dumps.
- **The parity lever.** `race-state.mjs` `obstacleSnapshotter` writes `obstacles` in `ObstacleWorld`'s serde shape (surface mapped back to animator indices by triangle identity); `race-dump.mjs` puts it in the state while the obstacles run, with `kartHash`, `obstacleHash`, `touched`, `surface`, `press` per line; `--mid <section> --speed <m/s> --idle|--forward <frames>` dumps a practice start. A practice start's `startNow` is -Infinity: `raceSnapshotter` writes it as null, as serde does. `race-check` reports kart, obstacle state and triangles separately, counts the frames that touched an obstacle, had a surface, were pressed.
- **Results** (`race-check`, frames compared, all identical; `touching` = frames the kart's box overlapped an obstacle):

  | track and keys | frames | touching (first) | frames with a surface |
  |---|---|---|---|
  | forest_R06, the aim keys (`runs/p34/forest_R06-aim.frames.json`) | 2400 | 350 (766) | 1043 |
  | castle_I05, `runs/verify-all/keys/castle_I05.frames.json` (3 obstacles, two with velFactor 0.3) | 5790, to the finish | 8 (1023) | 270 |
  | china_R02, `runs/verify-all/keys/china_R02.frames.json` (4 doors) | 14804, to the finish | 2 (5022) | 1407 |
  | brodi_R02, the verify-all keys | 1071, then `road-consumers` BH/MZ/BS/JM/DJ is unported | 0 | 784 |
  | brodi_R02 practice starts, section 25 speed 0 / 12 / 25, 23 speed 60, 24 speed 60, 26 speed 25 (only up held) | 1000 / 1000 / 1200, 1500, 1500, 1200 | 2 (252) / 1 (113) / 1 (87), 0, 0, 0 | 626 / 494 / 485, 693, 0, 363 |
  | china_R08, the route follower's keys (9000 frames; it never gets to the obstacle) | 9000 | 0 | 0 |

  Control: `race-check --control phase` on forest_R06 differs at frame 0 (own start state and the replay). The five older dumps (desert 120208, desert/forest_R02/ice_R01 random 7, village ref) are identical. `tas-check --more` on forest_R06 (the aim keys held forward to 4600 frames, the script of `tas-dump.mjs`: edits at 200, 1000, 4000 and the end, sets, so every step restores a snapshot after the hit at 766 and re-simulates): 9 of 9 steps identical.
- **Not covered.** No press ever fired (practice starts on `beach_I02` sections 17 and 18 and `china_R08` section 27, 900 frames each, are identical too, and never touched the press obstacle): `brodi_R02` (19 directional presses), `beach_I02` and `china_R08` are the only readable tracks with a `press` marker, and no keys reached a crusher while it came down. `press100` (hard stop) is in no readable track. Both are ported token by token and unchecked.
- **`unported()`** reachable on obstacle tracks: PRS phase word, frequency other than 1, cycle mode 1 or above 2, step keys (`Prs::unported()` says it statically; none of the 517 readable tracks has one), rails, MR/HW roads, full 3D rail (the road commands `BH`/`MZ`/`BS`/`JM`/`DJ` were ported in #37, below). `race-check --until-unported` stops a replay there.
- **The exe.** `app/src/race.rs` no longer refuses a track for having obstacles (`TrackRoute.moving_obstacles` is deleted); `load` refuses with the same sentence only when `ObstacleSet::unported()` says a race would panic. `tools/tas-exe-open-check.mjs` now expects `--open` tracks to open and simulate 900 frames, and `--session` replays a `tas-dump.mjs` script over HTTP and compares every step with Node's.
  Checked on the exe built from the staging copy (hidden, port 8793, `tas-exe-run.mjs`): `forest_R06` and `castle_I05` open and simulate 900 frames; the 9-step `tas-dump` script of `forest_R06` replayed over `/api/open`, `/api/edit` and `/api/inputs` equals Node's `TasSession` in first changed frame, summary and telemetry; `village_R14` (a DataPack track) answers its old load error and the exe still answers afterwards; `desert_R01` opens again.

## Still roads (#36, 2026-12-12)

Roads tagged `movable=true` that never move run as the game's `MovingTrackSurface`, in Rust as in Node (`tools/kart-tracks.mjs` `settleStillRoads`, `sceneWorldMatrix`, `trackWorld`). `resources/route.rs` keeps their triangles in `TrackRoute.still_roads` (`StillRoadTriangle`: the extraction's triangle, its indices into the mesh node's own vertices, the mesh's lineage from the scene root); the rule is Node's (`movable=true`, descriptor otherwise supported, every node up the lineage a plain `Relement`/`ReTriList`/`ReTriStrip` with slots 0 to 2 empty). Any other deferred road makes `extract` fail, as Node's world constructor throws (before, Rust dropped such roads silently). `physics/moving_track_surface.rs` builds `Track.moving` once: scene matrix in f64 (the `moving_obstacles.rs` helpers, JS multiply order, a node met by two meshes keeps the later one's matrix), vertices through `transformClientVertex` into float32, normals recomputed, zero velocity, never updated. Queries: `Track::query_road` in `collision_routing.rs` (nearer wins, the moving surface on a tie, the later triangle on a tie inside it; `Track::ray` and `Sim::world_ray` both use it, `Track::fraction` stays static as the trainer driver's `surface.queryBest`), and `Track::query_obb` lists the moving overlaps before the static ones. Descriptors number after the static ones in `Track.descriptors` and in `race-state.mjs`. `ray_triangle_fraction` now takes the three vertices.

Checked on the secondary (staging copy, `race-check --until-unported`, `--more` the trainer's `site/p3553`, all frames identical, dump from `race-dump.mjs`):

| track and keys | frames | notes |
|---|---|---|
| fairy_R02, `kt33-work/runs/k24-fairy` keys | 11518 | 4 still triangles, a wheel on one in 43 frames from 1449 |
| desert_I01, desert_I01_rvs, mine_C04, mine_R04 (`runs/verify-all/keys`) | 4543, 5816, 7946, 7871 | to the finish; the kart never touches the still road |
| ice_I03_rvs (`track_xmas_rvs.1s`) | 6141 | to the finish |
| village_I12, nemo_C02, nemo_R02, china_I08, factory_I08 | 116, 2719, 2719, 72, 146 | then the `road-consumers` command was unported (ported in #37, results below); before it identical, still road not reached |
| desert_R01 120208, forest_R06 aim, castle_I05, china_R02 | 7513, 2400, 5790, 14804 | unchanged (forest_R06: 350 touching frames from 766, 1043 with a surface) |

Not covered: the kart's box overlapping a still road (`MovingTrackSurface::query_obb`; the race-check coverage line counts it, no race had one), obstacles together with a touched still road (`village_I12` stops at frame 116), `ice_I11` (the obstacle-reset normals, #24; in a DataPack, so Rust cannot read it; the readable obstacle tracks forest_R06, castle_I05 and china_R02 above are identical as before).

## Road surface commands (#37, 2026-12-12)

`driving/road-consumers.ts` is `physics/road_consumers.rs` (`Vehicle::apply_road_commands`; `Sim::apply_road_surface_consumers` passes the wheels' surface tag). BH, MZ and BS change the velocity each substep, JM and DJ are one-shot jumps behind the 0.3 s road cooldown; all five start a road action (`Vehicle::begin_road_action`, states 13 BS, 14 JM, 15 DJ, 16 MZ, which `motion_state.rs` already ran down). JM and DJ then ask for motion mode 6 (`Vehicle::request_vehicle_motion_mode`, `rail.rs`), which does nothing while the mode is 0 (every track without a rail). The tag is read as UTF-16 code units and `parseFloat` is `moving_obstacle::parse_float`. No new state: the commands write the velocity, the scratch vectors, the force and runtime fields the dump already holds, so nothing in `race-state.mjs` changed.

Which tracks (`kart-core/tools/road-commands-census.mjs` over the 248 `ok` rows of `training/catalog.json`): 64 have any. BS 48, DJ 30, JM 16, BH 1 (`forest_R07`), MZ 1 (`abyss_I01`). 24 of the 64 are in a DataPack, which Rust cannot read, among them both the BH and the MZ track; about 40 open in the exe (33 by `track-structure`, plus the `_rvs` variants of readable tracks, inferred).

Checked on the secondary (`race-check --until-unported`, `--more` the trainer's `site/p3553`, Node dumps of `race-dump.mjs`; "action" = frames in road action state 13/14/15/16):

| track and keys | frames | commands exercised |
|---|---|---|
| village_I12 (`runs/verify-all/keys`) | 6191, all | BS 12 frames on, 188 in action; DJ 23 on, 1124 in action |
| factory_I08 | 5467, to the finish | BS 20 on / 374 action; DJ 24 on / 1249 action |
| china_I08 | 1989, then `enter_vehicle_rail_mode` (the whole lap, 5660 frames, after #38) | BS 20 / 314; DJ 25 / 311; the kart's box overlaps a still road on 3 frames (first 72) |
| nemo_C02, nemo_R02 | 7847, all | BS 83 on / 377 action; 25 frames with a wheel on a still road, 1138 with an obstacle surface, none touching |
| brodi_R02 (stopped at 1071 before) | 5486, to the finish | BS 42 / 250; 3 frames touching an obstacle |
| china_I05 | 7101, to the finish | JM 124 frames in action (the kart is airborne when the frame ends, so no wheel is counted on it); BS 17 / 124 |

BH and MZ run in no race. `gen-road-command-cases.mjs` runs KartSim's own `applyRoadSurfaceConsumers` (with `beginRoadAction` and `requestVehicleMotionMode`) on 60,000 made-up kart states and tags (the game's shapes and mutations of them) and `road-command-check` replays them through Rust: 0 differ, BH 9422, MZ 9337, BS 8100, JM 12238, DJ 9039 cases, 23,500 changed the velocity, 11,631 started a road action. Unchanged: desert_R01 120208 (7513 frames), fairy_R02 (11518).

Still not covered: a kart touching an obstacle while on a still road, and any race over BH or MZ. Still `unported()`: MR/HW roads (rails: the next section).

## Rails (#38, 2026-12-12)

`driving/rail-transitions.ts`, `rail-capture.ts`, `rail-frame.ts` and `rail-dynamics.ts` are `physics/rail.rs`; the rail orientation integration and its matrix helpers are in `orientation.rs`; the route functions the kart calls (`sampleRoute` with direction and up, `refreshRouteProjection`, `associateRoute`) and the coordinator's `completeRailContactLanding` and `completeWarpNextRailLanding` are in `route_state.rs`. The registry (`track_common`'s `rail.bml`, read by `resources/bml.rs` and `resources/rail.rs`) and the capture distance (the track's `track.bml`) are `Track.rail`, loaded for a track whose collision roads have a `rail` attribute, as `tools/kart-tracks.mjs` does. The kart moves the route state while it updates, so `Race::run_coordinator` lends `RaceState.route` to `Sim.route` around `advance_vehicle_frame`. The full list and the numbers are in the `kart-core/` paragraph of `AGENTS.md`.

Which tracks (`kart-core/tools/rail-census.mjs` over the 248 `ok` rows): 18 have a rail road or a rail section; 13 open in Rust, 5 are in a DataPack. Checked (`race-check --until-unported`, 41 dumps of the 13: whole laps, and `race-dump.mjs --mid` practice starts with random keys): all frames identical, with the kart seen in motion modes 1, 2, 3, 5 and 6, a road drift boost waiting on a captured rail, and refused rail frames. Not covered: a rail reset request (bad geometry over 0.5 s, mode 5 finding no route), motion mode 4, a ski lift that ends on a rail (`complete_warp_next_rail_landing`: no `ok` track), item and speed races (`unported()`).
