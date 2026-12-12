// 驅動遊戲自己的比賽：用虛擬時鐘逐格推進，按鍵走遊戲自己的 DOM 鍵盤輸入路徑（window 的 keydown/keyup，
// 經 GameplayInputQueue → DrivingInputAccumulator → driving-input-bridge），每格呼叫遊戲的
// TimeAttackStage.update / render（和 app/frame-loop.ts renderPresentationFrame 同一個順序）。
// 一格 16 ms，從 GO 開始：第 k 格的按鍵在狀態 = GO + 16k ms 時按下，然後時間推到 GO + 16(k+1)，
// 和 tools/keyboard-env.mjs 的 pressKeys → frame 順序一致。GO 之前是 7 秒倒數，物理照跑（車子鎖住、沉降）。
// 起跑是 AI 榜的（#11）：倒數的格線在 GO－6984 … GO－8，GO 那一格只放開鎖、對齊車子的時鐘、不推進物理
// （vite.config.mjs 的 boardStartGo 讓上游的 driving-loop.ts 在這裡走它給 AI 賽跑的那條路），第 0 格的按鍵推進接下來的 16 ms；
// keyboard-env 的 countdown() 照同一條時間軸，GO 時兩邊的物理狀態逐位元相同。
import { clock } from './clock';
import { Iw, Qc, Sw } from '@client/generated/library.js';
import { Jo0 } from '@client/generated/world.js';
import { ToonOutlineController } from '@client/resources/toon-outline-controller';
import { CharacterSkinGeometry } from '@client/resources/character-skin-geometry.js';
import { FloatKeyController } from '@client/resources/float-key-controller';
import { ChargerEffect } from '@client/vehicle/charger-effect';
import { DrivingInputAccumulator } from '@client/input/driving-input';
import { WarpNextController } from '@client/vehicle/warp-next-controller';
import { obstacleHash } from '@tools/tas-obstacle-hash.mjs';
import { createSnapshots, type Snapshot } from './snapshot';
import type { BootInfo } from './boot';

const CODES = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ShiftLeft', 'ControlLeft', 'Space', 'ArrowDown'];
const FRAME_MS = 16;
const COUNTDOWN_MS = 7000; // 倒數的長度：第一格在 GO－7000
const CATCH_UP = 300; // 目標前這麼多格用完整的 tick（特效、軌跡、粒子回到穩定）
// 快照（見 snapshot.ts）：每 SNAP_EVERY 格一個關鍵格，背景慢慢補滿整場；游標後面 BACK 格逐格存，往回一格是瞬間的。
// 跳到第 f 格 = 還原 ≤ f 最近的快照，再完整推進不到 SNAP_EVERY 格。
// 快照要先「探索」哪些物件會變：載入後在閒置時分段跑完整場（前 DISCOVER 格完整 tick，之後快速），
// 每段推進 STEP 格、其餘時間拿來比對（一輪比完約 60–80 格）。
// SNAP_EVERY 12 (#8 P4b): a seek is ~11 ms (restore + present) + ~2.3 ms per frame on the secondary machine, so at most
// 11 frames keeps it under 50 ms; a keyframe costs ~0.4 MB since WeakMap records are shared (snapshot.ts).
const SNAP_EVERY: number = parentFlag('__tasSnapEvery') ?? 12, BACK = 8, RECENT = 24, DISCOVER = 600, STEP = 16, RETRY_MS = 3000;
const SEEK_CHECK_MS = 3; // discovery's comparison per seek while it runs; the rest waits for the next seek or idle time
const PLAY_STEP = 8; // seek 往後最多這麼多格算連續播放（音效照常）；main.ts 的 dt 上限 100 ms，1× 時一個動畫格最多 7 格
/** A switch the embedding TAS page may set on its window; a page embedded from another origin (the PPO panel's replay) has none. */
function parentFlag(name: string): any { try { return (window.parent as any)[name]; } catch { return undefined; } }
/** Animation playback record (PRS, visibility, motion clip channel): when its animation (re)started. */
const isPlayback = (o: any): boolean => 'anchor' in o && 'previousCycle' in o && 'reverseHalf' in o;

/**
 * 不放進快照的東西：DOM／WebGL／音訊、renderer、資源庫（Sw、Jo0）、靜態碰撞面，以及解析好的靜態資源資料
 * （賽道資料、特效與動畫的來源、儀表定義…，比賽中只讀不寫）。靜態資料底下的每個物件都要排除：
 * 例如輪子的 roadDescriptor 每格指向不同的路面三角形，從那裡會接到整棵賽道節點樹。
 * 例外是靜態資料裡的播放紀錄（車子動畫片段每個通道一份）：回傳成 playback，當快照的起點（#13：沒還原的話，
 * 跳格後車翼是前一個顯示格的姿勢）。
 */
function external(app: any, live: Set<object>): { external: (o: any) => boolean; playback: object[] } {
  const s = app.raceSession ?? app.session;
  // Character outlines (ToonOutlineController with its mesh's geometry, attributes and arrays) are rebuilt from the pose and
  // camera on every shown frame, caches included: about 80% of a snapshot's array bytes. Left out, the controller and its
  // buffers stay together on the last frame computed, and the next shown frame recomputes them.
  const outline = new WeakSet<object>();
  const markGeometry = (g: any) => {
    if (!g?.attributes || outline.has(g)) return;
    outline.add(g); outline.add(g.attributes);
    for (const a of [...Object.values(g.attributes), g.index]) if (a) { outline.add(a as object); outline.add((a as any).array); }
  };
  const isOutline = (o: any): boolean => {
    if (outline.has(o)) return true;
    if (o instanceof ToonOutlineController) {
      outline.add(o); markGeometry(o.geometry);
      for (const a of [o.positionAttribute, o.colorAttribute, o.indexAttribute, o.bodyIndex]) if (a) { outline.add(a); outline.add(a.array); }
      return true;
    }
    if (o.isBufferGeometry && o.attributes?.positionD3D) { markGeometry(o); return true; }
    return false;
  };
  // app.audio：車子音效執行器記著正在播的 AudioBufferSourceNode（甩尾循環音、氮氣…），還原成別格的參照的話，
  // 真正在響的音就沒人停（issue #6）。哪些格出聲由 createDriver 的 audible／silence 管。
  const base = (o: any) => o instanceof EventTarget || o === app.renderer || o === app.audio || o instanceof Sw || o instanceof Jo0
    || o instanceof WebGL2RenderingContext || o.constructor?.name === 'StaticTrackSurface';
  const data = new Set<object>(), queue: any[] = [s?.admission?.parsed, s?.kartEffects?.sharedSources, s?.track?.data, s?.readyCamera?.path,
    app.kartView?.animation?.clips, s?.tachometer?.definition].filter(Boolean);
  const playback: object[] = [];
  while (queue.length) {
    const o = queue.pop();
    if (data.has(o) || base(o)) continue;
    if (isPlayback(o)) { playback.push(o); continue; }
    data.add(o);
    if (ArrayBuffer.isView(o)) continue;
    for (const v of o instanceof Map ? [...o.keys(), ...o.values()] : o instanceof Set ? [...o] : Array.isArray(o) ? o : Object.values(o))
      if (v !== null && typeof v === 'object') queue.push(v);
  }
  for (const o of live) data.delete(o); // the obstacles' own state is race state, found under track.data but not static (see movingObstacles)
  const keepOutlines = parentFlag('__tasSnapshotOutlines') === true; // compare only (tools/tas-seek-ab.mjs)
  return { external: o => data.has(o) || base(o) || (!keepOutlines && isOutline(o)), playback };
}
type Action = number[];

/**
 * Moving obstacles (#34). A track with them keeps race state in places the snapshot walk did not reach: the animators
 * (resources/moving-obstacle.ts: lastUpdateMs, centre, radius, the triangles, and per binding the previous centre and motion) hang
 * under track.data, which `external` takes for static; and the 16-number world matrix of every node of an obstacle
 * (track.obstacleClientWorldElements, a view into the scene store's Float64Array, which no snapshot walks) is what the next update
 * reads, as the previous frame's render left it. This lists them as snapshot roots, volatile (an obstacle can stand still through a
 * whole discovery race, a slow PRS cycle): the animators, each one's bindings array and bindings, and the matrix views of the
 * nodes under its render root. The third place is the code path: updateRender writes the matrices and tickFast skips it (see
 * `fastTicks`). Empty on a track without moving obstacles, which then runs the code it always did.
 */
function movingObstacles(app: any): Set<object> {
  const track = (app.raceSession ?? app.session)?.track, live = new Set<object>();
  const nodes = (node: any): any[] => [node, ...(node.children ?? []).flatMap(nodes)];
  for (const animator of (track?.data?.obstacleAnimators ?? []) as any[]) {
    live.add(animator); live.add(animator.bindings);
    for (const binding of animator.bindings) live.add(binding);
    for (const node of nodes(animator.renderRoot)) { const world = track.obstacleClientWorldElements?.(node); if (world) live.add(world); }
  }
  return live;
}

/**
 * Game state that changes for only a few frames at a time, so discovery's sampled checks can miss it and freeze it as static.
 * Drift effects (vehicle/drift-effect.ts): a skid being drawn lives in activeSkids until it ends; frozen, a restored frame
 * kept the skid length of the frame before the restore, and seeking to one frame twice drew different skid marks.
 * Animation playback records hold the time an effect or motion (re)started, set only on that frame (#13): a PRS or motion
 * clip channel's { anchor, previousCycle, reverseHalf }, a texture UV or alpha controller's epoch, a material's alpha
 * state. A charger effect's `active`: charging is brief, so restored as not charging, the first frame after a seek
 * restarted the charger animation there.
 */
const volatile = (o: any): boolean => !!(o.activeSkids && o.finishedSkids && o.skidMarkSetup) // a DriftEffect
  || o instanceof WarpNextController
  || isPlayback(o)
  || o instanceof FloatKeyController
  || ('currentAlpha' in o && 'baseAlpha' in o)
  || o instanceof ChargerEffect
  || o instanceof DrivingInputAccumulator;

/**
 * Road dust (vehicle/road-dust-effect.ts) keeps its models in `slots`, loaded asynchronously: a cache, not race state.
 * Snapshotted, discovery froze the effect (playing) but restored slots to GO's empty map, and its stop() then threw on
 * every frame ("reading 'scene'"): the 3D view stopped after a seek to the start. So the effect object stays out of
 * snapshots and each snapshot keeps just its `wanted` and `playing` (Saved.dust), put back after a restore (see restoring).
 * The models' controllers are in the scene graph and restored with it. Resetting the effect instead restarted its
 * controllers on the first frame after every restore: the dust behind the kart looked different after a seek (#13).
 */
const isRoadDust = (o: any): boolean => o.slots instanceof Map && 'wanted' in o && 'playing' in o && 'stageBinding' in o && typeof o.reset === 'function';

/**
 * Lean seek: the frames a seek passes through but does not show skip work derived from that frame's pose alone and
 * redone on the shown frame: the characters' screen-space outlines and skinned vertices. The shown frame is pixel-identical
 * (tools/tas-seek-ab.mjs). The quiet render must still run on every passed frame: the HUD advances in it.
 */
const DERIVED: Array<[any, string]> = [[ToonOutlineController.prototype, 'update'], [CharacterSkinGeometry.prototype, 'updateVertices']];
function withoutDerived(run: () => void): void {
  const saved = DERIVED.map(([o, k]) => o[k]);
  for (const [o, k] of DERIVED) o[k] = () => undefined;
  try { run(); } finally { DERIVED.forEach(([o, k], i) => { o[k] = saved[i]; }); }
}

/** keyboard-env.mjs pressKeys 的邊緣：先放開、後按下，各自照鍵位順序；重按 = 放開再按。 */
function edges(held: boolean[], action: Action): Array<{ code: string; down: boolean }> {
  const want = [action[0] === 1 || action[0] === 3, action[0] === 2 || action[0] === 3,
    action[1] >= 1, action[2] >= 1, action[3] >= 1, action[4] >= 1, (action[5] ?? 0) >= 1];
  const repress = want.map((_, i) => i >= 2 && action[i - 1] === 2 && held[i]);
  const out: Array<{ code: string; down: boolean }> = [];
  want.forEach((_, i) => { if ((held[i] && !want[i]) || repress[i]) out.push({ code: CODES[i], down: false }); });
  want.forEach((_, i) => { if ((!held[i] && want[i]) || repress[i]) out.push({ code: CODES[i], down: true }); });
  for (let i = 0; i < want.length; i++) held[i] = want[i];
  return out;
}

export interface Pose { x: number; y: number; z: number }

export function createDriver(app: any, info: BootInfo) {
  // 開 AI 榜的起跑（vite.config.mjs 的 boardStartGo）：上游的 driving-loop.ts 在 GO 那一格只對齊時鐘、不推進物理。
  // 只有這個驅動器開它；?native=1（遊戲自己的比賽）與 airun.ts（上游自己的 AI 賽跑）不經過這裡。
  (globalThis as any).__tasBoardStart = true;
  const presenter = app.presenter;
  // 停掉遊戲自己的 requestAnimationFrame 迴圈，之後的每一格由 tick() 推進。
  presenter.presentationDisposed = true;
  presenter.presentationScheduler?.dispose();
  // The game leaves the race for Ready once its clock passes the finish by more than 8000 ms (timeattack/lifecycle.ts
  // updateResult), and nothing brings the race back. Here the timeline owns the clock: discovery runs one frame past
  // that point on every start, and a seek can too (#27). On the prototype: snapshots restore an object's own properties.
  Object.getPrototypeOf(app).returnToReady = async () => undefined;
  let inputs: Action[] = [];
  let startAt = 0;      // GO 的原始時間（ms）
  let cursor = -1;      // 遊戲狀態目前在第幾格；-1 = 尚未重置
  let shown = 0;        // 畫面上顯示的格（最後一次 seek 的目標）。背景工作會把狀態帶走，做完要回到這格
  const held = CODES.map(() => false);
  let positions: Pose[] = [];
  let lastTickAt = 0;
  let lastSeek = { frames: 0, ms: 0, from: 0 };
  let settled = 0;      // 連續完整 tick 的格數（tickFast 歸零）：≥ CATCH_UP 的狀態特效才完整，才能當快照
  let phase = 0;        // 格線相對 GO 的偏移 ms（真實遊戲的 GO 落在 16 ms 格線的任意位置；Node 的是 0）
  let length = 0;       // 時間軸的格數（含完賽後的 outro，#17）：背景工作補關鍵格補到這裡；按鍵之後的格都是空白按鍵
  let previousBest: number | null = null; // 頁面給的之前最佳（ms）：決定完賽時歡呼或沮喪、成績面板的最佳與 NEW RECORD（#17）

  type DustState = Map<any, { wanted: string | undefined; playing: string | undefined }>;
  interface Saved { snap: Snapshot; held: boolean[]; lastTickAt: number; settled: number; dust: DustState }
  const keyframes = new Map<number, Saved>(); // 每 SNAP_EVERY 格
  const recent = new Map<number, Saved>();    // 游標附近逐格（插入順序 = 新舊）
  const obstacles = movingObstacles(app);
  const { external: ext, playback } = external(app, obstacles);
  const dusts = new Set<any>(); // every RoadDustEffect the walks met
  const snapshots = createSnapshots([app, playback, ...obstacles], o => isRoadDust(o) ? (dusts.add(o), true) : ext(o), o => volatile(o) || obstacles.has(o));
  // The obstacles read the previous frame's node matrices, which updateRender (the update stage's last step) writes: on such a track
  // every frame is a full tick, never tickFast (#34).
  const fastTicks = obstacles.size === 0;
  const animators = () => (stage().host.getTrack().data.obstacleAnimators ?? []) as any[];
  const dustState = (): DustState => new Map([...dusts].map(d => [d, { wanted: d.wanted, playing: d.playing }]));
  /**
   * Restores game state, then the road dust's wanted and playing as saved (none: not playing, as at GO); its models back in
   * the scene graph. The charger effect is shown exactly while active (vehicle/charger-effect.ts), and its model's
   * visibility is not in the snapshot.
   */
  function restoring(run: () => void, dust: DustState = new Map()): void {
    run();
    const charger = (app.raceSession ?? app.session)?.chargerEffect;
    if (charger) charger.scene.object.visible = charger.active;
    for (const d of dusts) {
      const saved = dust.get(d);
      d.wanted = saved?.wanted;
      d.playing = saved?.playing !== undefined && d.slots.get(saved.playing)?.scene ? saved.playing : undefined;
      for (const [name, slot] of d.slots) {
        const model = slot.scene?.object;
        if (!model) continue;
        if (!d.parent.object.children.includes(model)) d.parent.object.add(model); // the restored children array may predate the model
        model.visible = name === d.playing;
      }
    }
  }
  let ready = false;    // 探索完成，快照可用
  let discovery: { run: ReturnType<typeof snapshots.beginDiscovery>; synthetic: boolean; t0: number } | null = null;
  let abandonedAt = -Infinity; // 上次放棄探索的時間：閒置 RETRY_MS 後才重來（重來要從 GO 重置，約 1–2 秒）
  let distrust = false;        // 快照還原後位置和 Node 對不上：之後不再用快照（見 gameview.ts 的檢查）
  let discovered: Record<string, number> = {};
  /**
   * 背景工作：從第 frame 格往後推，存下 wanted 的格。saved = 第 frame 格的快照；閒置期間遊戲狀態就停在 frame
   * （lost），不用每段都存、還原，saved 為 null。
   */
  let job: { frame: number; saved: Saved | null; wanted: number[] } | null = null;
  let lost = false;     // 遊戲狀態不是畫面那格（背景工作或探索把它帶走了）；跳格、重畫或工作做完時再回來

  /**
   * 車子音效（引擎、甩尾、氮氣…，kart-audio-runtime.ts）只跟著「播放中照順序推進的格」走：其他的 tick（跳格、
   * 背景補快照、倒帶推進）在遊戲更新時把它換成什麼都不做的 noAudio。遊戲照樣算出並取走每格的音效參數
   * （例如 consumeCollisionAudioStrength 會歸零），比賽狀態和有聲時一樣，之後播放也不會補放跳過的碰撞聲。
   * 狀態這樣跳開以後，先停掉它手上的音效（silence），下一個播放的格再照當下的狀態重新開始。
   */
  const noAudio = new Proxy({}, { get: () => () => undefined });
  let live = false;     // 現在的 seek 是播放中的連續推進（audible）
  let quiet = true;     // 車子音效手上沒有在響的音（引擎聲除外）
  function silence(): void { if (!quiet) { app.audio.kartAudio?.stopEffectSources(); quiet = true; } }
  function audible(run: () => void): void {
    live = true; quiet = false;
    try { run(); } finally { live = false; }
  }

  const stage = () => presenter.currentRaceStage;
  const physics = () => app.session.physics;
  const lifecycle = () => app.session.lifecycle;

  /**
   * 成績面板（#17）：遊戲的 showTimeAttackResult（action-dispatch.ts）還會上傳成績、寫遊戲自己的紀錄，TAS 只畫面板。
   * NEW RECORD 只在比之前的最佳快時出現（遊戲在一樣快時也出）。換在比賽舞台的原型上（快照只還原物件自己的屬性）。
   */
  function showResult(this: any, action: any, nowMs: number): void {
    this.ui.result.show({ elapsedMs: action.elapsedMs, bestMs: action.bestMs, ...this.host.getPhysics().timeAttackResultCounts() });
    if (action.previousBestMs === null || action.elapsedMs < action.previousBestMs) this.action2D.showNewRecord(this.host.session.lifecycle.effectiveTime(nowMs));
  }

  /** 遊戲自己的 renderPresentationFrame，但時間由我們給、不排下一格。 */
  function tick(now: number, present: boolean): void {
    clock.set(now);
    const nowMs = Math.trunc(now) >>> 0;
    presenter.redrawOnly = false;
    const seconds = nowMs / 1000;
    presenter.frameTimeSeconds = Math.max(0, seconds - presenter.previousRenderTime);
    presenter.previousRenderTime = seconds;
    if (present) app.renderer.info.reset();
    presenter.stages.enter();
    const kartAudio = app.audio.kartAudio;
    if (!(live && present)) app.audio.kartAudio = noAudio; // 一次推進好幾格時只在顯示的那格出聲，音效才不會比畫面早
    try { presenter.stages.update({ nowMs, rawMs: nowMs }); } finally { app.audio.kartAudio = kartAudio; }
    if (present) {
      presenter.stages.render();
      for (const callback of presenter.nextFrameCallbacks.splice(0)) callback.run();
    }
    lastTickAt = now;
    settled++;
  }

  /**
   * 只推進「會回寫物理」的那一段（stage-update.ts 開頭到 kartView.update、updateKartBoosterState）：
   * 移動路面、氮氣銜接、物理步進、變形動畫回寫動畫槽。粒子、軌跡、角色、HUD、繪製都略過。
   * 用來快速倒帶；到目標前 CATCH_UP 格才改回完整的 tick，讓特效回到穩定。
   */
  function tickFast(now: number): void {
    clock.set(now);
    const nowMs = Math.trunc(now) >>> 0;
    const seconds = nowMs / 1000;
    presenter.frameTimeSeconds = Math.max(0, seconds - presenter.previousRenderTime);
    presenter.previousRenderTime = seconds;
    const st = stage(), host = st.host, vehicle = host.getPhysics();
    st.milliseconds = nowMs;
    const effective = host.session.lifecycle.effectiveTime(nowMs);
    st.effectiveNowMs = effective;
    host.presentationClockMs += host.frameTimeSeconds * 1000;
    host.getTrack().updateMovingRoads(effective);
    host.nitroSeamless.update(vehicle, effective);
    st.updateDriving(nowMs);
    let animation = host.kartView.update(vehicle.state, Math.trunc(host.presentationClockMs) >>> 0, vehicle.consumeKartAnimationInput());
    if (animation !== undefined) vehicle.setAnimationSlot(animation);
    const camera = vehicle.driveCameraRuntime();
    host.updateKartBoosterState(effective, camera.action8, animation);
    vehicle.consumeTrackEventEffectRequests();
    host.getTrack().consumeExpiredEventEffects();
    // The coating clock (resources/coating-stage.ts, the rider's and kart's animated coatings) counts its steps: a step
    // skipped here would shift its phase for the rest of the race, so a seek showed another coating frame than playing.
    if (host.session.toonEnvironment) host.toonStageBinding.beginFrame(nowMs);
    lastTickAt = now;
    settled = 0;
  }

  /**
   * Draws the frame the game is on again without updating it. An update at the same time is not a redraw: the effects
   * run once more (the drift effect spawns particles and draws from the shared random generator), so the frame would
   * differ from playing through it (issue #13).
   */
  function redraw(): void {
    app.renderer.info.reset();
    presenter.stages.render();
    for (const callback of presenter.nextFrameCallbacks.splice(0)) callback.run();
  }

  /**
   * 不畫面的「繪製」：stages.render() 裡有靠呼叫時間推進的狀態（開始／圈數橫幅的淡入淡出、儀表的氮氣量），
   * 只在最後一格才繪製的話，這些狀態會停在「剛開始」。把 renderer.render 換成空函式，其餘照走。
   */
  function renderQuiet(): void {
    const renderer = app.renderer, names = ['render', 'clear', 'clearColor', 'clearDepth', 'clearStencil'] as const;
    const saved = names.map(n => renderer[n]); // clear 也要擋：背景工作推進時畫布會被清成黑的
    for (const n of names) renderer[n] = () => undefined;
    try { presenter.stages.render(); } finally { names.forEach((n, i) => { renderer[n] = saved[i]; }); }
  }

  const key = (code: string, down: boolean) =>
    window.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, bubbles: true, cancelable: true }));

  function pose(): Pose {
    const p = physics().body.position;
    return { x: p.x, y: p.y, z: p.z };
  }

  function forget(): void { keyframes.clear(); recent.clear(); job = null; }

  /**
   * 起跑槽位偏移（m，沿車身右方；0 = 遊戲自己的槽位）。PPO 訓練的回合從隨機的偏移起跑（keyboard-env placeAtStart(offset)），
   * 重播它要在同一個位置開始。照遊戲 timeattack/start-grid.ts 的 placeAtStart 做，只有偏移換成給定的值。
   */
  let startOffset = 0;
  function useStartOffset(): void {
    const st = stage();
    if (startOffset === 0) { delete st.placeAtStart; return; }
    st.placeAtStart = () => {
      const host = st.host, physics = host.getPhysics(), track = host.getTrack(), begin = track.getStart(), f = Math.fround;
      physics.resetFromRouteFrame(begin);
      const body = physics.body, right = body.right, p = body.position;
      body.position = { x: f(f(right.x * startOffset) + p.x), y: f(f(right.y * startOffset) + p.y), z: f(f(right.z * startOffset) + p.z) };
      body.position = st.snapStartToGround(body.position) ?? body.position;
      track.resetRouteState(physics, body.position);
      host.session.coordinator?.synchronizePositionAnchor();
      physics.state.trackProgress = track.getRouteState(physics).distance;
      st.seedGhostStart(begin);
    };
  }

  /** 回到 GO：遊戲自己的「重新開始」和 7 秒倒數。full = 倒數每一格都走完整的 tick（驗證用），否則前段只推進物理那一段。 */
  function start(full: boolean): void {
    presenter.stages.enter();
    for (const code of CODES) key(code, false);
    held.fill(false);
    useStartOffset();
    stage().restartRace(); // 遊戲自己的「重新開始」（生命週期、特效、鏡頭、車子回到起點）
    Object.getPrototypeOf(stage()).showTimeAttackResult = showResult;
    // TAS 畫面從 GO 直接開跑，沒有進場與倒數，所以不畫 3、2、1、开始（HUD 的 action2D 開場特效）。
    const action2D = stage().action2D;
    if (action2D) action2D.scheduleStart = () => undefined;
    const base = 3000;     // 虛擬時間從 3000 ms 開始，GO 在 10000 ms（keyboard-env 的 base.now 也是 10000）
    tick(base, false);     // phase 0 -> 1：定下 startAt = 現在 + 7000
    const lc = lifecycle();
    startAt = lc.startAtMs;
    lc.previousBestMs = previousBest;
    // 倒數的 tick 對齊 AI 榜的格線：第一格在 GO－7000（上面的 base），之後每 16 ms 一格到 GO－8（437 格，最後一個落在 GO 前 8 ms，
    // 因為 7000 不是 16 的倍數）。倒數期間物理照跑、車子鎖住（沙漠的起點對 1e-4 m 的差很敏感，見 docs/tas-design.md）。
    for (let t = startAt - COUNTDOWN_MS + FRAME_MS; t < startAt; t += FRAME_MS) {
      if (!full && fastTicks && t < startAt - CATCH_UP * FRAME_MS) tickFast(t); else tick(t, false);
    }
    tick(startAt + phase, false);  // GO：release-race，對齊車子的時鐘，不推進物理（phase ≠ 0 的實驗才多一步，見 setPhase）
    if (lc.phase !== 2) throw new Error(`GO 時的階段是 ${lc.phase}，不是 2`);
    cursor = 0;
    positions = [pose()];
    settled = Infinity; // GO：還沒有任何特效要補
    forget();
  }

  function reset(): void {
    start(false);
    if (ready) keyframes.set(0, save());
    else if (!discovery) startDiscovery();
  }

  /** 探索的開頭（就在 GO）：走一遍整個遊戲。之後由 work() 分段推進。按鍵還不夠長時用一段有漂移、氮氣的假按鍵。 */
  function startDiscovery(): void {
    if (distrust) return;
    const synthetic = inputs.length < DISCOVER;
    discovery = { run: snapshots.beginDiscovery(), synthetic, t0: clock.real() };
  }
  const discoveryInputs = (): Action[] => discovery!.synthetic
    ? Array.from({ length: DISCOVER }, (_, f) => [f % 90 < 40 ? 1 : f % 90 < 60 ? 3 : 2, 1, f % 90 === 30 ? 1 : 0, f % 200 === 100 ? 1 : 0, 0, 0])
    : inputs;
  /**
   * 跳到第 f 格時探索還沒完：往後跳就讓探索直接跑到 f（本來就要跑），往回跳只好放棄
   * （遊戲狀態仍是真的比賽狀態，除非用的是假按鍵），閒置 RETRY_MS 後從頭再來。回傳 true = 已經在第 f 格。
   */
  function seekDuringDiscovery(f: number, validFrom: number): boolean {
    const d = discovery!;
    if (!d.synthetic && f >= cursor && validFrom >= cursor) {
      if (f > cursor) advance(f - cursor, true, CATCH_UP, false); else redraw();
      d.run.check(clock.real() + SEEK_CHECK_MS); // a whole pass takes ~60 ms: playback would drop to ~10 fps
      return true;
    }
    if (d.synthetic) cursor = -1;
    discovery = null;
    abandonedAt = clock.real();
    return false;
  }
  /** 探索的一段：推進 STEP 格，剩下的時間比對；跑完整場、最後一輪也比完就收尾（回到 GO，狀態不是畫面那格了）。 */
  function stepDiscovery(deadline: number): void {
    // the whole timeline: state that first changes in the outro after the finish (#17) must be seen too
    const d = discovery!, seq = discoveryInputs(), real = inputs, total = d.synthetic ? seq.length : Math.max(length, seq.length);
    if (cursor < total) {
      inputs = seq;
      // full ticks at the start and from the finish on (the finish, result and rider's motion run in the stage update)
      try { const n = Math.min(STEP, total - cursor); advance(n, false, cursor < DISCOVER || cursor >= seq.length - n ? n : 0, false); }
      finally { inputs = real; }
      lost = true;
    }
    if (!d.run.check(deadline) || cursor < total) return;
    restoring(() => d.run.finish()); // 回到 GO
    for (const code of CODES) key(code, false);
    held.fill(false);
    cursor = 0; settled = Infinity; positions.length = Math.min(positions.length, 1);
    discovered = { ...d.run.stats, wallMs: Math.round(clock.real() - d.t0) };
    discovery = null;
    ready = true;
    keyframes.set(0, save());
  }

  /** 回到畫面那格（有快照才行；沒有的話 lost 留著，由背景工作先補畫面那格）。不重畫：畫布上本來就是這一格。 */
  function home(): void {
    const s = recent.get(shown) ?? keyframes.get(shown);
    if (!s) return;
    if (job && !job.saved) job = null; // 背景工作的進度沒存：之後從最近的快照重新規劃
    load(shown, s); lost = false;
  }

  const save = (): Saved => ({ snap: snapshots.take(), held: held.slice(), lastTickAt, settled, dust: dustState() });
  function load(frame: number, s: Saved): void {
    restoring(() => snapshots.restore(s.snap), s.dust);
    lifecycle().previousBestMs = previousBest; // 快照裡是存下那時的值
    // 儀表的 Play1S 動畫（滿格閃光等）的播放進度在場景的閉包裡，快照走不到；執行器只在播放狀態改變時才套用到場景。
    // 照還原後的播放狀態重新套用一次，否則場景停在還原前那格的動畫（issue #7）。
    for (const o of s.snap.objs) if (o instanceof Iw) o.apply();
    s.held.forEach((v, i) => { held[i] = v; });
    lastTickAt = s.lastTickAt; settled = s.settled; cursor = frame;
  }
  /** ≤ f 最近的快照。 */
  function nearest(f: number): [number, Saved] | undefined {
    let best: [number, Saved] | undefined;
    for (const map of [keyframes, recent]) for (const [frame, s] of map) if (frame <= f && (!best || frame > best[0])) best = [frame, s];
    return best;
  }
  /** around = 畫面上的格：離它遠的逐格快照先丟。 */
  function remember(frame: number, s: Saved): void {
    if (frame % SNAP_EVERY === 0) { keyframes.set(frame, s); return; }
    recent.delete(frame); recent.set(frame, s);
    for (const k of recent.keys()) { if (recent.size <= RECENT) break; if (k < shown - BACK || k > shown) recent.delete(k); }
  }

  /** 推進 n 格；最後一格才繪製（present）。前 n - catchUp 格只走物理（tickFast）。keep = 路過的關鍵格存成快照。 */
  function advance(n: number, present = true, catchUp = n, keep = true): void {
    const leanNow = lean && present; // only seeks: background work stores snapshots and needs every frame complete
    for (let i = 0; i < n; i++) {
      const f = cursor;
      const action = inputs[f] ?? [0, 0, 0, 0, 0, 0];
      for (const e of edges(held, action)) key(e.code, e.down);
      const at = startAt + phase + (f + 1) * FRAME_MS;
      const shownFrame = present && i === n - 1;
      if (i < n - catchUp && fastTicks) tickFast(at);
      else if (leanNow && !shownFrame) withoutDerived(() => tick(at, false));
      else tick(at, shownFrame);
      if (!shownFrame && (i >= n - catchUp || i % 4 === 0)) renderQuiet(); // 快速段每 4 格推進一次橫幅與儀表的狀態
      cursor = f + 1;
      positions[cursor] = pose();
      if (keep && !leanNow && ready && cursor % SNAP_EVERY === 0 && settled >= CATCH_UP && !keyframes.has(cursor)) keyframes.set(cursor, save());
    }
  }

  /** 編輯點 validFrom 之後的快照都作廢（第 s 格的狀態只用到第 0..s-1 格的按鍵）。 */
  function invalidate(validFrom: number): void {
    if (!Number.isFinite(validFrom)) return;
    for (const map of [keyframes, recent]) for (const k of [...map.keys()]) if (k > validFrom) map.delete(k);
    if (job && job.frame > validFrom) job = null;
    positions.length = Math.min(positions.length, validFrom + 1);
  }

  /** 下一件背景工作：畫面這格（沒有快照時）、游標後面 BACK 格、再來是關鍵格。 */
  function plan(): typeof job {
    const wanted: number[] = [];
    for (let k = Math.max(0, shown - BACK); k <= shown; k++) if (!recent.has(k) && !keyframes.has(k)) wanted.push(k);
    if (!wanted.length) for (let k = SNAP_EVERY; k < length; k += SNAP_EVERY) if (!keyframes.has(k)) { wanted.push(k); break; }
    if (!wanted.length) return null;
    const from = nearest(wanted[0]);
    return from ? { frame: from[0], saved: from[1], wanted } : null;
  }

  let lean = true;
  let audio = { volume: 0.5, muted: true, running: false };
  function applyAudio(volume: number): void {
    const context = app.audio.context;
    if (context) Qc(context, { bgmEnabled: false, bgmVolume: 0, fxEnabled: volume > 0, fxVolume: volume, enableRoadSound: true });
  }

  return {
    info,
    app,
    get startAt() { return startAt; },
    get cursor() { return cursor; },
    get positions() { return positions; },
    /** 按鍵和時間軸的格數（frames，預設 = 按鍵格數）。之後的格是空白按鍵：完賽後的 outro（#17）。 */
    setInputs(next: Action[], frames = next.length): void { inputs = next; length = frames; },
    /** 重播用：下一次回到 GO 的起跑槽位偏移（m）。 */
    setStartOffset(m: number): void { startOffset = m; },
    /** 之前最佳（ms，null = 沒有）。改了要讓完賽格之後的快照作廢：呼叫端在下一次 seek 的 validFrom 處理。 */
    setPreviousBest(ms: number | null): void { previousBest = ms; },
    /** 實驗用：格線偏移（ms）。下一次 reset 起生效。≠ 0 時 GO 那一格不在 startAt 上，遊戲照一般的一格推進物理（tools/tas-outro-native.mjs 用）。 */
    setPhase(ms: number): void { phase = ms; cursor = -1; forget(); },
    /**
     * 驗證器（#19，tools/tas-verify.mjs）：用遊戲自己的程式從重新開始、7 秒倒數到跑完 frames 格，每格都是完整的 tick，
     * 不用快照、不探索。回傳每格位置、遊戲判定的完賽格（沒完賽是 null）和遊戲第一次把車放回路線的那一格（resetFrame，
     * timeattack/automatic-reset.ts；沒有是 null）。之後畫面要重新跳格（cursor 已不是畫面那格）。
     */
    verify(frames: number, trace?: { detail?: [number, number] }): {
      positions: Pose[]; finishFrame: number | null; resetFrame: number | null; finishElapsedMs: number;
      obstacles: string[]; obstacleCounts: number[]; obstacleDetail: Record<number, unknown>;
    } {
      start(true);
      // Moving obstacles (#26): after every tick the hash of the collision triangles the animators hold (tools/tas-obstacle-hash.mjs, the same
      // bytes the tool's physics hashes), index k = after k ticks from GO. detail = [from, to]: each animator's clock, centre, radius and
      // first triangle in those frames (tools/tas-obstacles.mjs OBST_FULL).
      const hashes: string[] = [], obstacleCounts: number[] = [], obstacleDetail: Record<number, unknown> = {};
      const note = () => {
        const triangles = animators().flatMap(a => a.updateSnapshot());
        hashes.push(obstacleHash(triangles)); obstacleCounts.push(triangles.length);
        const [from, to] = trace?.detail ?? [1, 0];
        if (cursor >= from && cursor <= to) {
          const world = stage().host.getTrack(), matrices = (node: any): unknown[] => [Array.from(world.obstacleClientWorldElements(node) ?? []), ...(node.children ?? []).flatMap(matrices)];
          obstacleDetail[cursor] = animators().map(a => [a.lastUpdateMs, a.center, a.radius, a.currentTriangles.length, a.currentTriangles[0]?.a, a.currentTriangles[0]?.motion, matrices(a.renderRoot)]);
        }
      };
      note();
      let finishFrame: number | null = null, resetFrame: number | null = null;
      for (let f = 0; f < frames && finishFrame === null; f++) {
        advance(1, false, 1, false);
        note();
        if (resetFrame === null && (app.session.speedResetState?.phase ?? 0) !== 0) resetFrame = cursor;
        if (lifecycle().finishAtMs !== 0) finishFrame = cursor;
      }
      lost = true;
      return { positions, finishFrame, resetFrame, finishElapsedMs: lifecycle().finishElapsedMs, obstacles: hashes, obstacleCounts, obstacleDetail };
    },
    /** The hash and count of the collision triangles the animators hold now (what verify records per frame): tools/tas-obstacle-seek-check.mjs. */
    obstacleTriangles(): { hash: string; count: number } {
      const triangles = animators().flatMap(a => a.updateSnapshot());
      return { hash: obstacleHash(triangles), count: triangles.length };
    },
    reset,
    /** 重播模式（replay.ts）：回到 GO，不探索、不存快照。之後用 advance(n, true, n, false) 逐格推進。 */
    restart(): void { start(false); },
    advance,
    /** Lean seek on or off (see withoutDerived); off only to compare. */
    setLeanSeek(on: boolean): void { lean = on; },
    /** 音量 0–1 走遊戲自己的音效設定（背景音樂關閉）；running = false 時暫停整個 AudioContext。 */
    setAudio(next: { volume: number; muted: boolean; running: boolean }): void {
      audio = next;
      applyAudio(audio.muted ? 0 : audio.volume);
      const context = app.audio.context as AudioContext | undefined;
      if (context) void (audio.running && !audio.muted ? context.resume() : context.suspend());
    },
    /** 讓畫面顯示第 f 格之後的狀態；編輯點 validFrom 之前的格不用重算。從 ≤ f 最近的快照或目前狀態往後推，都沒有就從 GO 重來。 */
    seek(f: number, validFrom = Infinity): void {
      const t0 = clock.real();
      if (discovery) silence();
      if (discovery && seekDuringDiscovery(f, validFrom)) { shown = f; lost = false; return void (lastSeek = { frames: f, ms: clock.real() - t0, from: -2 }); }
      if (lost) { lost = false; job = null; } // 狀態在背景工作的進度上：那也是第 cursor 格的真實狀態，可以從它往後推
      // 往後走幾格（播放時一個動畫格走的格數；dt 上限 100 ms）算連續播放，其餘是跳格。和畫面上一格比，不是和遊戲狀態
      // 所在的格比：暫停時背景工作把狀態帶到別處（例如補 outro 的關鍵格），按播放後第一格也照常出聲（#6）
      const jump = cursor < 0 || f < shown || validFrom < shown || f - shown > PLAY_STEP;
      if (jump) applyAudio(0); // 快轉幾百格時不要一次放出所有音效
      const playing = audio.running && !jump;
      if (!playing) silence();
      invalidate(validFrom);
      // a snapshot before f, so the shown frame comes from a real tick as when playing; only frame 0 shows its snapshot
      const here = cursor >= 0 && cursor <= f && cursor <= validFrom, from = ready && !distrust ? nearest(Math.max(0, f - 1)) : undefined;
      let start = here ? cursor : -1, loaded = false;
      if (from && (!here || from[0] > cursor)) { load(from[0], from[1]); start = from[0]; loaded = true; }
      else if (!here) { reset(); start = 0; }
      const show = () => {
        if (f > cursor) advance(f - cursor, true, CATCH_UP);
        else if (loaded) tick(startAt + phase + cursor * FRAME_MS, true); // frame 0 from its snapshot: derived visuals are not in it
        else redraw(); // 同一格：只重畫
      };
      if (playing) audible(show); else show();
      shown = f;
      if (jump) applyAudio(audio.muted ? 0 : audio.volume);
      return void (lastSeek = { frames: f, ms: clock.real() - t0, from: start });
    },
    get lastSeek() { return lastSeek; },
    /**
     * 閒置時做一點背景工作（約 budgetMs）：探索、存下畫面這格、補游標後面幾格與關鍵格。
     * 會動到遊戲狀態，做完還原回畫面這格（不重畫：畫面本來就是這一格）。回傳還有沒有工作。
     */
    work(budgetMs: number): boolean {
      if (cursor < 0 || distrust) return false;
      silence();
      const t0 = clock.real();
      if (discovery) { stepDiscovery(t0 + budgetMs); return true; }
      if (!ready) { // 探索被放棄過：閒置夠久再從 GO 重來
        if (inputs.length < DISCOVER || clock.real() - abandonedAt < RETRY_MS) return false;
        reset(); lost = shown !== 0; return true;
      }
      if (!lost && cursor === shown && !recent.has(shown) && !keyframes.has(shown)) { remember(shown, save()); return true; }
      job ??= plan();
      if (!job) { if (lost) home(); return lost; }
      if (!(lost && cursor === job.frame)) { // 狀態不在工作進度上：從工作的起點快照開始
        if (!job.saved) { job = null; return true; }
        load(job.frame, job.saved);
      }
      lost = true;
      while (job.wanted.length && clock.real() - t0 < budgetMs) {
        advance(1, false);
        while (job.wanted.length && cursor >= job.wanted[0]) { if (cursor === job.wanted.shift()) remember(cursor, save()); }
      }
      if (job.wanted.length) job = { ...job, frame: cursor, saved: null }; else job = null;
      return true;
    },
    /** 快照還原後的位置和 Node 的遙測對不上：不再用快照（之後跳格都從目前狀態或 GO 重算，慢但正確）。 */
    distrustSnapshots(): void { distrust = true; ready = false; discovery = null; forget(); cursor = -1; lost = false; },
    /** 除錯用：所有快照裡不重複的型別陣列拷貝共佔多少位元組，以及最大的幾個（依擁有物件分）。 */
    memory() {
      const seen = new Set<object>(), by = new Map<string, number>();
      let bytes = 0, entries = 0;
      for (const map of [keyframes, recent]) for (const sv of map.values()) {
        entries += sv.snap.objs.length;
        sv.snap.saved.forEach((c: any, i) => {
          const o: any = sv.snap.objs[i], key = `${o.constructor?.name} ${o.length}`;
          for (; c && !seen.has(c) && (ArrayBuffer.isView(c) || c.delta); c = c.base) { // a delta record: its range, then its base
            seen.add(c);
            const n = ArrayBuffer.isView(c) ? c.byteLength : c.data.byteLength;
            bytes += n; by.set(key, (by.get(key) ?? 0) + n);
          }
        });
      }
      return { snapshots: keyframes.size + recent.size, entries, bytes, top: [...by].sort((a, b) => b[1] - a[1]).slice(0, 10) };
    },
    /** 除錯用（tools/tas-state-diff.mjs、tas-snapshot-breakdown.mjs）：第 k 格（預設最後一個）關鍵格的快照與 external 判斷。 */
    debugSnapshot(k = Math.max(...keyframes.keys())) { return { snap: keyframes.get(k)?.snap, external: ext }; },
    stats() { return { every: SNAP_EVERY, ready, distrust, discovering: !!discovery, keyframes: [...keyframes.keys()].sort((a, b) => a - b), recent: [...recent.keys()], job: job?.wanted.length ?? 0, discovered, lost }; },
    /** 重畫目前這格（視窗大小改變時）。狀態被背景工作帶走了就先回到畫面那格。 */
    render(): void { if (lost) home(); presenter.stages.render(); },
    lifecycle() { const l = lifecycle(); return { phase: l.phase, startAt: l.startAtMs, finishAt: l.finishAtMs, finishElapsedMs: l.finishElapsedMs }; },
    trackInfo(): { laps: number | null } { const laps = app.track.data.lapTarget; return { laps: Number.isInteger(laps) ? laps : null }; },
  };
}
