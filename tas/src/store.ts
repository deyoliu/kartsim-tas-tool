// 狀態與動作。按鍵（inputs）是唯一的真相：遙測、3D 畫面、時間軸都由伺服器照它重算。
// 編輯先改本機的 inputs，再把改動的那一段送給伺服器；伺服器從最近的快照往後重算，
// 回傳從第一個改動格起的遙測，這裡接上去。分支與存檔記在 localStorage。
import { api } from './api';
import { encodeFrames, decodeFrames } from './frames';
import { setPrefs } from './prefs';
import { parseStored } from '@tools/tas-checkpoint-edit.mjs';

export type Frame = number[];
export type Tel = Record<string, number[]>;

export interface Info {
  track: string; vehicle: number; laps: number; frames: number; simulated: number;
  finishFrame: number | null; finishSeconds: number | null; snapshots: number;
  illegal: { frame: number; reason: string } | null;
  lastSim: { from: number; frames: number; ms: number }; collisions: number; exportDir: string;
}
export interface Branch { name: string; inputs: Frame[]; finishFrame: number | null; collisions: number }
export interface SaveState { id: number; frame: number; branch: string; note: string }
export interface Edit { from: number; before: Frame[]; after: Frame[] }

export const FRAME_MS = 16;
export const KEYS = ['left', 'right', 'up', 'shift', 'ctrl', 'charger', 'down'] as const; // 鍵 k ≥ 2 是一格的第 k - 1 個值
export const KEY_LABELS = ['←', '→', '↑', '漂移', '氮氣', '充電', '↓'];
export const EMPTY_FRAME = () => [0, 0, 0, 0, 0, 0];
export const seconds = (f: number) => (f * FRAME_MS / 1000).toFixed(3);

type Topic = 'inputs' | 'tel' | 'cursor' | 'branches' | 'status' | 'play' | 'map' | 'best' | 'train';
const listeners = new Map<Topic, Set<() => void>>();
export const on = (topic: Topic, fn: () => void) => { (listeners.get(topic) ?? listeners.set(topic, new Set()).get(topic)!).add(fn); };
export const emit = (...topics: Topic[]) => { for (const t of topics) for (const fn of listeners.get(t) ?? []) fn(); };

export const state = {
  info: null as Info | null,
  inputs: [] as Frame[],
  tel: {} as Tel,
  cursor: 0, // 顯示第 cursor 格之後的狀態；下一步按的是 inputs[cursor]
  playing: false,
  rate: 1,
  busy: 0, // 正在等伺服器的請求數
  message: '',
  branches: [] as Branch[],
  active: 'main',
  saves: [] as SaveState[],
  nextSave: 1,
  undo: [] as Edit[],
  redo: [] as Edit[],
  /** 俯瞰圖選的區段：從檢查點 a（-1 = 起跑）通過的那格到之後第一次通過檢查點 b 的那格（a、b 是檢查點的門）。 */
  segment: null as { a: number; b: number; from: number; to: number } | null,
  /** 每個路段的下一個路段（GET /api/map 的 sections[i].next），算過門用（tools/tas-gates.mjs）。 */
  routeNext: [] as number[][],
  /** 檢查點的門（路段編號，路線順序）：預設是 tools/tas-checkpoints.mjs 由賽道幾何算出的（GET /api/map 的 checkpoints.gates），俯瞰圖可以手動調整（tools/tas-checkpoint-edit.mjs，存在 localStorage）。區段、暴力搜尋的門評分都以它為單位。 */
  checkpoints: [] as number[],
  /** 起終點線那道門（GET /api/map 的 last）：俯瞰圖可以點它當區段起訖，暴力搜尋可以拿它當評分點（#18）。 */
  lapGate: -1,
  /**
   * 最佳紀錄（#17）：這條賽道＋這台車在工具裡合法完賽過的最快時間（ms，localStorage）。previous = 這份按鍵的完賽時間
   * 第一次出現時的最佳，給遊戲的成績面板：比它快才是 NEW RECORD。
   */
  best: { stored: null as number | null, previous: null as number | null },
};

export const last = () => Math.max(0, (state.tel.x?.length ?? 1) - 1); // 最後一個有遙測的格
export const finishFrame = () => state.info?.finishFrame ?? null;
/** 完賽後的 outro（#17）：KartSim 計時賽在完賽 +8000 ms 之後回準備畫面，最後一格是完賽格 + 500。 */
export const OUTRO_FRAMES = 8000 / FRAME_MS;
/** 時間軸的最後一格：完賽了是 outro 的最後一格，否則是最後一個有遙測的格。 */
export const end = () => { const f = finishFrame(); return f === null ? last() : f + OUTRO_FRAMES; };
/** 第 f 格的遙測列：outro 裡車子定住，用完賽那格。 */
export const telAt = (f: number) => Math.min(f, last());
/** 第 f 格的按鍵在完賽之後（outro）：不顯示、不能改。 */
export const locked = (f: number) => { const fin = finishFrame(); return fin !== null && f >= fin; };

export function setMessage(text: string): void { state.message = text; emit('status'); }

export function setCursor(frame: number): void {
  const f = Math.max(0, Math.min(end(), Math.round(frame)));
  if (f === state.cursor) return;
  state.cursor = f;
  emit('cursor');
}

// ---------------------------------------------------------------- server sync
interface Changed { summary: Info; from: number; telemetry: Tel & { from: number; to: number } }
let chain: Promise<unknown> = Promise.resolve();
/** 一個一個送，順序不亂；回傳的遙測接到本機的欄位上。 */
function send<T>(job: () => Promise<T>): Promise<T> {
  state.busy++; emit('status');
  const run = chain.then(job, job);
  chain = run.catch(() => undefined);
  return run.finally(() => { state.busy--; emit('status'); });
}

function mergeTelemetry(res: Changed): void {
  const { telemetry: t } = res;
  for (const name of Object.keys(t)) {
    if (name === 'from' || name === 'to') continue;
    const col = (state.tel[name] ??= []);
    col.length = t.from;
    const rows = (t as unknown as Record<string, number[]>)[name];
    for (let i = 0; i < rows.length; i++) col.push(rows[i]);
  }
  state.info = res.summary;
  // before anything is told: a listener of 'best' shows the cursor's frame, and one past the new end runs the game past
  // its own return to Ready (#27)
  if (state.cursor > end()) state.cursor = end();
  noteFinish();
  const b = state.branches.find(x => x.name === state.active);
  if (b) { b.finishFrame = res.summary.finishFrame; b.collisions = res.summary.collisions; }
  emit('tel', 'cursor', 'branches');
}

const copy = (frames: Frame[]) => frames.map(f => f.slice());

/** 取代 [from, from + removed) 為 frames。本機先改，再送伺服器。 */
export function editFrames(from: number, frames: Frame[], removed = frames.length, record = true): Promise<void> {
  forkFromAi();
  const before = copy(state.inputs.slice(from, from + removed));
  while (state.inputs.length < from) state.inputs.push(EMPTY_FRAME());
  state.inputs.splice(from, removed, ...copy(frames));
  if (record) { state.undo.push({ from, before, after: copy(frames) }); state.redo.length = 0; if (state.undo.length > 200) state.undo.shift(); }
  emit('inputs');
  persist();
  return send(async () => mergeTelemetry(await api<Changed>('/api/edit', { from, frames, removed })))
    .catch(e => setMessage(`重算失敗：${(e as Error).message}`));
}

export function undo(): void {
  const e = state.undo.pop();
  if (!e) return;
  state.redo.push(e);
  void editFrames(e.from, e.before, e.after.length, false);
}
export function redo(): void {
  const e = state.redo.pop();
  if (!e) return;
  state.undo.push(e);
  void editFrames(e.from, e.after, e.before.length, false);
}

/** 使用者整份換掉按鍵（匯入）：在「AI 最佳」上時先複製出新分支，不改到它。 */
export function replaceInputs(inputs: Frame[]): Promise<void> {
  forkFromAi();
  return loadInputs(inputs);
}

/** 整份換掉，不管在哪個分支（切換分支、載入 AI 最佳、開檔）。 */
function loadInputs(inputs: Frame[]): Promise<void> {
  state.inputs = copy(inputs);
  state.undo.length = 0; state.redo.length = 0;
  emit('inputs');
  return send(async () => mergeTelemetry(await api<Changed>('/api/inputs', { inputs })))
    .then(() => persist())
    .catch(e => setMessage(`重算失敗：${(e as Error).message}`));
}

// ---------------------------------------------------------------- branches and save states
const storeKey = () => `tas:${state.info?.track}:${state.info?.vehicle}`;

export function persist(): void {
  const active = state.branches.find(b => b.name === state.active);
  if (active) active.inputs = copy(state.inputs);
  try {
    localStorage.setItem(storeKey(), JSON.stringify({
      active: state.active, saves: state.saves, nextSave: state.nextSave,
      branches: state.branches.map(b => ({ name: b.name, frames: encodeFrames(b.inputs), finishFrame: b.finishFrame, collisions: b.collisions })),
    }));
  } catch { /* 容量不夠就算了：分支只在這個分頁裡 */ }
}

/** 輕量開或關：先存分支，再存偏好並重新載入頁面（各頁掛起來時讀偏好，沒有做活的拆除）。狀態列與設定頁共用。 */
export function switchLite(on: boolean): void { persist(); setPrefs({ lite: on }); location.reload(); }

// 最佳紀錄：依賽道＋車存（ms）。只記合法完賽的
const bestKey = () => `tas:best:${state.info?.track}:${state.info?.vehicle}`;
const readBest = (): number | null => { const v = Number(localStorage.getItem(bestKey())); return v > 0 ? v : null; };
let bestFor: number | null | undefined; // best.previous 是為哪個完賽時間取的（undefined = 還沒取）
/** 完賽時間變了：記下那時的最佳當 previous，比它快就更新最佳。完賽時間沒變（只改到完賽後或不影響完賽的格）就不動。 */
function noteFinish(): void {
  const i = state.info, ms = i?.finishFrame != null && !i.illegal ? i.finishFrame * FRAME_MS : null;
  if (ms === bestFor) return;
  bestFor = ms;
  const previous = readBest();
  state.best = { previous, stored: ms !== null && (previous === null || ms < previous) ? ms : previous };
  if (state.best.stored !== previous) try { localStorage.setItem(bestKey(), String(state.best.stored)); } catch { /* 存不進去就只在這個分頁裡 */ }
  emit('best');
}
/**
 * 起跑換成 AI 榜的那一個（#11）之前存的最佳，現在的物理可能跑不出來，NEW RECORD 就沒有東西可比。每個賽道＋車第一次打開時查一次（`tas:start:<賽道>:<車>`，
 * 沒有它就是還沒查）：最佳原本是哪幾條存下來的按鍵跑出來的（那條分支存的完賽時間一樣），用現在的物理重跑，沒有一條在同一格合法完賽就清掉；
 * 沒有存下來的按鍵也清掉。要等伺服器的比賽換了別的起跑再查時，把 START_REV 改掉。
 */
export const START_REV = 'board';
const startKey = (track: string, vehicle: number | string) => `tas:start:${track}:${vehicle}`;
/** 這個賽道＋車的最佳查過了（沒查過的編輯器最佳可能是舊起跑的，賽道紀錄頁先不列）。 */
export const bestChecked = (track: string, vehicle: number | string): boolean => localStorage.getItem(startKey(track, vehicle)) === START_REV;
async function settleBest(inputs: Frame[]): Promise<void> {
  const i = state.info!;
  if (bestChecked(i.track, i.vehicle)) return;
  const ms = readBest();
  if (ms !== null && !(await replaysTo(ms, inputs))) localStorage.removeItem(bestKey());
  try { localStorage.setItem(startKey(i.track, i.vehicle), START_REV); } catch { /* 存不進去：下次再查 */ }
}
/** `inputs` 是伺服器現在的比賽；重跑別的按鍵會換掉它，最後換回來。 */
async function replaysTo(ms: number, inputs: Frame[]): Promise<boolean> {
  let saved: { branches?: Array<{ frames: string; finishFrame: number | null }> } | null;
  try { saved = JSON.parse(localStorage.getItem(storeKey()) ?? 'null'); } catch { return false; }
  const came = (saved?.branches ?? []).filter(b => b.finishFrame !== null && b.finishFrame * FRAME_MS === ms);
  const mine = JSON.stringify(inputs);
  let touched = false;
  try {
    for (const b of came) {
      const keys = decodeFrames(b.frames);
      let info = state.info!;
      if (JSON.stringify(keys) !== mine) { info = (await api<Changed>('/api/inputs', { inputs: keys })).summary; touched = true; }
      if (info.finishFrame !== null && !info.illegal && info.finishFrame * FRAME_MS === ms) return true;
    }
    return false;
  } finally {
    if (touched) await api<Changed>('/api/inputs', { inputs });
  }
}
/** 清除最佳紀錄：目前這份按鍵（合法完賽的話）成為新的最佳，成績面板出 NEW RECORD。 */
export function clearBest(): void {
  localStorage.removeItem(bestKey());
  bestFor = undefined;
  noteFinish();
}

// 手動調整的檢查點：依賽道存（不分車），整組路段編號；null = 用自動算的那一組（把鍵刪掉）
const checkpointKey = (track: string) => `tas:checkpoints:${track}`;
export const loadCheckpoints = (track: string, sectionCount: number): number[] | null => {
  try { return parseStored(localStorage.getItem(checkpointKey(track)), sectionCount); } catch { return null; }
};
export function saveCheckpoints(track: string, gates: number[] | null): void {
  try {
    if (gates) localStorage.setItem(checkpointKey(track), JSON.stringify(gates));
    else localStorage.removeItem(checkpointKey(track));
  } catch { /* 存不進去就只在這個分頁裡有效 */ }
}

export function newBranch(name: string): void {
  name = name.trim() || `分支 ${state.branches.length + 1}`;
  const base = name;
  for (let n = 2; state.branches.some(b => b.name === name); n++) name = `${base} ${n}`; // 畫面上的字不放括號
  persist();
  state.branches.push({ name, inputs: copy(state.inputs), finishFrame: finishFrame(), collisions: state.info?.collisions ?? 0 });
  state.active = name;
  persist(); emit('branches');
}

export function switchBranch(name: string): Promise<void> {
  const target = state.branches.find(b => b.name === name);
  if (!target || name === state.active) return Promise.resolve();
  persist();
  state.active = name;
  emit('branches');
  return loadInputs(target.inputs);
}

/**
 * 「AI 最佳」：訓練目前最佳的那場，自動更新的按鍵分支（開工具時載入，訓練出新紀錄時自己換成它，沒有按鈕）。
 * 使用者的修改不會悄悄改到它：在它上面改按鍵時，先把它複製成新分支（名字「AI 最佳 修改」），改的是複本。
 */
export const AI_BRANCH = 'AI 最佳';
function forkFromAi(): void {
  if (state.active !== AI_BRANCH) return;
  newBranch(`${AI_BRANCH} 修改`);
  setMessage(`在「${AI_BRANCH}」上改按鍵：已先複製成新分支「${state.active}」，改的是複本`);
}

/** 把訓練的最佳那場放進「AI 最佳」分支並切過去（沒有這個分支就建立）。frames 是 6 值一格的按鍵，不足 6 值補 0。 */
export async function loadAiBest(frames: Frame[]): Promise<void> {
  const inputs = frames.map(f => { const v = f.slice(0, 6); while (v.length < 6) v.push(0); return v; });
  persist();
  let branch = state.branches.find(b => b.name === AI_BRANCH);
  if (!branch) { branch = { name: AI_BRANCH, inputs: [], finishFrame: null, collisions: 0 }; state.branches.unshift(branch); }
  branch.inputs = copy(inputs);
  state.active = AI_BRANCH;
  emit('branches');
  await loadInputs(inputs);
  persist();
}

/** 一次刪掉幾個按鍵分支（存在它們上面的存檔一起刪）。至少要留一個；正在編輯的被刪掉時換到第一個留下的。 */
export function deleteBranches(names: string[]): void {
  const gone = new Set(names);
  const left = state.branches.filter(b => !gone.has(b.name));
  if (!left.length || left.length === state.branches.length) return;
  state.branches = left;
  state.saves = state.saves.filter(s => !gone.has(s.branch));
  if (gone.has(state.active)) { state.active = left[0].name; void loadInputs(left[0].inputs); }
  persist(); emit('branches');
}

export function saveState(): void {
  state.saves.push({ id: state.nextSave++, frame: state.cursor, branch: state.active,
    note: `${seconds(state.cursor)} s · ${state.active}` });
  persist(); emit('branches');
}

export async function loadSave(id: number): Promise<void> {
  const s = state.saves.find(x => x.id === id);
  if (!s) return;
  if (s.branch !== state.active) await switchBranch(s.branch);
  setCursor(s.frame);
}

export function deleteSave(id: number): void {
  state.saves = state.saves.filter(s => s.id !== id);
  persist(); emit('branches');
}

// ---------------------------------------------------------------- start
export async function init(): Promise<void> {
  const [info, { inputs }, tel] = await Promise.all([api<Info>('/api/info'), api<{ inputs: Frame[] }>('/api/inputs'), api<Tel>('/api/telemetry?from=0')]);
  state.info = info;
  state.inputs = inputs;
  for (const [k, v] of Object.entries(tel)) if (k !== 'from' && k !== 'to') state.tel[k] = v as unknown as number[];
  state.branches = [{ name: 'main', inputs: copy(inputs), finishFrame: info.finishFrame, collisions: info.collisions }];
  state.active = 'main';
  await settleBest(inputs).catch(e => console.warn('查不了最佳紀錄', e)); // 在第一次 noteFinish 之前：它會拿最佳來比
  try { // 上次的分支與存檔
    const saved = JSON.parse(localStorage.getItem(storeKey()) ?? 'null');
    if (saved?.branches?.length) {
      state.branches = saved.branches.map((b: { name: string; frames: string; finishFrame: number | null; collisions: number }) =>
        ({ name: b.name, inputs: decodeFrames(b.frames), finishFrame: b.finishFrame, collisions: b.collisions }));
      state.active = state.branches.some(b => b.name === saved.active) ? saved.active : state.branches[0].name;
      state.saves = saved.saves ?? [];
      state.nextSave = saved.nextSave ?? 1;
      const active = state.branches.find(b => b.name === state.active)!;
      if (JSON.stringify(active.inputs) !== JSON.stringify(inputs)) await loadInputs(active.inputs);
    }
  } catch (e) { console.warn('讀不回上次的分支', e); }
  noteFinish();
  emit('inputs', 'tel', 'cursor', 'branches', 'status');
}
