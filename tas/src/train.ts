// 訓練：這台電腦的訓練服務（training/service.py，經 /api/train/*）在頁面裡的唯一狀態。
// 一個輪詢器讀它（開始或停止中每秒一次，平常每幾秒一次），狀態列、訓練頁與「存檔與分支」只照這份狀態畫。
// 指令（選賽道與車、停止、接著練、設定）與新最佳的自動載入也都在這裡，畫面不自己打 API。
import { plain, typing } from './dom';
import { api } from './api';
import { emit, loadAiBest, newBranch, persist, setMessage, state, type Frame } from './store';
import { askStopTraining, confirmBox, dialogOpen } from './dialog';
import { getPrefs } from './prefs';

export type RowStatus = 'ok' | 'unverified' | 'excluded';
export interface Catalog {
  themes: Record<string, string>;
  tracks: Array<{ id: string; name: string; laps: number; theme: string; type: 'speed' | 'item'; status: RowStatus; note: string | null }>;
  karts: Array<{ id: number; name: string; status: RowStatus; note: string | null }>;
}
export const pickable = (row: { status: string }): boolean => row.status === 'ok';
/** boostShare: the share of the race with any boost burning (nitro, dual booster, start boost, mini-boost). firstNitroS: seconds until the first nitro (null: none), gaugePerS: gauge gained a second, leftAtFinish: slots + gauge unspent at the finish. Older services do not send these. */
export interface Best { timeMs: number; collisions: number; nitroShare: number; boostShare?: number; firstNitroS?: number | null; gaugePerS?: number | null; leftAtFinish?: number | null; links: number; exceeds: number; updated: number | string | null; id: string }
export type RunStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
export interface Active {
  track: string; kart: number; branch: string; branchName: string; status: RunStatus; phase: string; error: string | null; exportNote: string | null;
  trainedSeconds: number; stepsPerSecond: number | null;
  /** Practice races this branch has run in all (an estimate for what was trained before the service counted). null or absent: the service does not say. */
  episodes?: number | null;
  /** Training steps this branch has run in all, what came before its fork included (the sum of what 每秒步數 counts). null or absent: the service does not say. */
  steps?: number | null; best: Best | null; curves: Curve[];
  /** The last 20 test races: average finish time, average speed, share of races that fell or got stuck. The service does not send it yet. */
  recent?: { finishMs: number | null; speedKmh: number | null; lostShare: number | null };
  /** The circled stretches of this branch (the service sends them since #32). */
  wallStretches?: Stretch[];
}
/** 一條訓練分支的進步曲線，時間軸用累計訓練秒數：從原分支分出來的，曲線從分出去的那一秒開始。points = [訓練秒數, 最佳秒數]。 */
export interface Curve { branch: string; name: string; parent: string | null; forkedAtSeconds: number; points: Array<[number, number]>; races?: Array<[number, number]> /* 每場完賽的考試賽（含破紀錄的那場）：[累計訓練秒數, 秒]（#40） */; stale?: boolean /* 最後一點是已經跑不出來的舊最佳，現在沒有最佳（#11） */ }
/** 圈選的一段路（服務的 kt_service/rewards.py 說明它的形狀）：from 到 to 段路（含），from 比 to 大是跨過起點；cost 是碰牆每一拍再多扣幾公尺。 */
export interface Stretch { from: number; to: number; cost: number }
interface RewardBase { key: string; label: string; text: string; group: string; low: number; high: number; locked: string | null }
/** 獎勵調整的一個項目（表在服務的 kt_service/rewards.py，頁面不留第二份）。value 是這條分支現在實際用的值；圈選路段是一份清單，在俯瞰圖上改。 */
export type RewardItem = ScalarItem | (RewardBase & { kind: 'stretches'; default: Stretch[]; value: Stretch[] });
export type ScalarItem = RewardBase & { kind: 'number' | 'whole' | 'switch'; default: number | boolean; value: number | boolean };
export interface RewardList { branch: string; name: string; items: RewardItem[]; groups: string[] }
export interface Combo { track: string; kart: number; bestMs: number | null; trainedSeconds: number; branches: number }
export interface Settings { cpu: 'half' | 'full'; onClose: 'ask' | 'continue' | 'stop' }
export interface InstallStep { id: string; label: string; download: number; state: 'done' | 'running' | 'failed' | 'todo' }
export interface InstallState {
  phase: 'idle' | 'running' | 'failed'; steps: InstallStep[];
  current: { id: string; label: string; note: string | null; done: number; total: number } | null;
  doneBytes: number; totalBytes: number; downloadBytes: number; diskBytes: number; diskFree: number; enough: boolean; missingBytes: number;
  error: string | null; log: string; confirmed: boolean;
}
export interface ServiceState {
  installed: boolean; missing: string[]; offline?: boolean; install?: InstallState | null;
  settings: Settings; catalog: Catalog; combos: Combo[]; active: Active | null;
  machine: { cpuPercent: number; memoryUsedMb: number; memoryTotalMb: number; logicalCores: number };
}
export interface TrainBranch { id: string; name: string; parent: string | null; forkedAtSeconds: number; trainedSeconds: number; bestMs: number | null; running: boolean }
export interface BestRace { info: (Partial<Best> & { offset?: number }) | null; frames: Frame[] }

/** 連線狀況：還沒問過、訓練服務有回、或連不上（頁面照常，只是說這台電腦還不能訓練）。 */
export type Link = 'connecting' | 'up' | 'down';

export const train = {
  link: 'connecting' as Link,
  service: null as ServiceState | null,
  /** 編輯器顯示的賽道與車所屬的訓練分支清單（GET /api/train/branches） */
  branches: [] as TrainBranch[],
  /** 現在顯示的訓練分支的獎勵項目與目前值（GET /api/train/rewards）；只在「獎勵調整」開著時問 */
  rewards: null as RewardList | null,
  watchRewards: false,
  /** 每個練過的組合（`${賽道}~${車}`）的訓練分支（GET /api/train/branches）；只在賽道紀錄頁顯示時才問（watchRecords） */
  records: new Map<string, TrainBranch[]>(),
  /** 正在等的事，一句話（開始、停止、換賽道、載入最佳成績）；沒在等是 null */
  pending: null as string | null,
  /** 上一個指令失敗的原因（一句白話）；下一個指令或 10 秒後清掉 */
  error: null as string | null,
  /** 編輯器現在顯示的賽道與車 */
  combo: null as { track: string; kart: number } | null,
  /** 「AI 最佳」分支現在放的是哪一場（訓練分支＋最佳成績的 id） */
  loaded: null as { track: string; kart: number; branch: string; id: string } | null,
  wanted: readWanted(),
};

function readWanted(): { track: string; kart: number } | null {
  try { return JSON.parse(localStorage.getItem('tas:install-wanted') ?? 'null'); } catch { return null; }
}
function setWanted(w: { track: string; kart: number } | null): void {
  train.wanted = w;
  if (w) localStorage.setItem('tas:install-wanted', JSON.stringify(w)); else localStorage.removeItem('tas:install-wanted');
}

export const fmtBytes = (n: number): string => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;

const LAST_COMBO = 'tas:last-combo';
export const isLive = (a: Active | null | undefined): a is Active => !!a && (a.status === 'starting' || a.status === 'running' || a.status === 'stopping');
/** 這台電腦能不能訓練：訓練服務有回、而且裝好了。 */
export const canTrain = (): boolean => !!train.service?.installed && train.link === 'up';
/** 一個賽道與車的代號（`賽道~車`），分支清單、已試過的組合都用它。 */
export const comboKey = (track: string, kart: number): string => `${track}~${kart}`;
/** 工具現在的賽道與車：訓練正在練的，沒有訓練就是編輯器顯示的。 */
export const currentCombo = (): { track: string; kart: number } | null => {
  const a = train.service?.active;
  return a ? { track: a.track, kart: a.kart } : train.combo;
};
/** 訓練的分支，當它練的就是編輯器現在的賽道與車；不是就 null。 */
export const activeHere = (): Active | null => {
  const a = train.service?.active, c = train.combo;
  return a && c && a.track === c.track && a.kart === c.kart ? a : null;
};

/** 進步曲線和分支清單用同一組顏色分辨訓練分支（照分支編號輪流用）。 */
// 中間的亮度：白底和深色底上的線都看得見（以前的淡黃在白底上幾乎看不到）
export const BRANCH_COLORS = ['#2f80ed', '#f2994a', '#27ae60', '#d6459f', '#d4a000', '#16a6a6', '#e5534b', '#8a63d2'];
export const branchColor = (id: string): string => BRANCH_COLORS[((parseInt(id.slice(1), 10) || 1) - 1) % BRANCH_COLORS.length];

// ---------------------------------------------------------------- formatting
/** A race time as the game shows it: m:ss.xx, the third decimal dropped, never rounded (owner 2026-12-08). */
export function fmtTime(ms: number | null | undefined): string {
  if (ms == null) return '—';
  const cs = Math.floor(ms / 10);
  return `${Math.floor(cs / 6000)}:${String(Math.floor(cs % 6000 / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}
export function fmtTrained(seconds: number | null | undefined): string {
  if (!seconds) return '還沒練過';
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return '不到 1 分';
  return minutes < 60 ? `${minutes} 分` : `${Math.floor(minutes / 60)} 小時 ${minutes % 60} 分`;
}
export const trackName = (c: Catalog | undefined, id: string): string => plain(c?.tracks.find(t => t.id === id)?.name ?? id);
export const kartName = (c: Catalog | undefined, id: number): string => plain(c?.karts.find(k => k.id === id)?.name ?? `車 ${id}`);
export const comboName = (track: string, kart: number): string => `${trackName(train.service?.catalog, track)} · ${kartName(train.service?.catalog, kart)}`;

// ---------------------------------------------------------------- polling
let timer: ReturnType<typeof setTimeout> | undefined;
const apply = (s: ServiceState): void => { train.service = s; train.link = 'up'; };

export async function refresh(): Promise<void> {
  try {
    apply(await api<ServiceState>('/api/train/state'));
    const c = train.combo, s = train.service;
    if (s?.installed && train.wanted && !train.pending && c) { // c: the tool's own combination is known (startCombo is past its first look)
      const w = train.wanted;
      setWanted(null);
      void chooseCombo(w.track, w.kart);
    }
    askIfSlow();
    // 編輯器這個組合有練過的分支才問分支清單
    if (c && s?.installed && s.combos.some(x => x.track === c.track && x.kart === c.kart))
      train.branches = await api<TrainBranch[]>(`/api/train/branches?track=${encodeURIComponent(c.track)}&kart=${c.kart}`).catch(() => train.branches);
    else train.branches = [];
    const a = s?.active;
    if (train.watchRewards && a && s.installed)
      train.rewards = await api<RewardList>(`/api/train/rewards?track=${encodeURIComponent(a.track)}&kart=${a.kart}&branch=${encodeURIComponent(a.branch)}`).catch(() => train.rewards);
    else if (!a) train.rewards = null;
    void syncRecords();
  } catch { train.link = 'down'; }
  emit('train');
  void autoLoadBest();
  void followTraining();
}

/** 「獎勵調整」開著時才問獎勵項目（開著就立刻問一次，之後跟著輪詢）。 */
export function watchRewards(on: boolean): void {
  train.watchRewards = on;
  if (on) void refresh();
}

/**
 * 賽道紀錄頁開著時才問每個練過的組合的分支清單（開著就立刻問一次，之後跟著輪詢）。一個組合只在它的成績、分支數或
 * 已練分鐘變了才再問；一個接一個問，不一次打出幾十個請求。頁面關起來就不再問。
 */
let recordsWatched = false, syncingRecords = false;
const recordSigs = new Map<string, string>();
export function watchRecords(on: boolean): void {
  recordsWatched = on;
  if (on) void refresh();
}
async function syncRecords(): Promise<void> {
  const s = train.service;
  if (!recordsWatched || syncingRecords || !s?.installed || train.link !== 'up') return;
  syncingRecords = true;
  let changed = false;
  try {
    const combos = new Map(s.combos.map(c => [comboKey(c.track, c.kart), c]));
    for (const key of [...train.records.keys()]) if (!combos.has(key)) { train.records.delete(key); recordSigs.delete(key); changed = true; }
    for (const [key, c] of combos) {
      const sig = `${c.bestMs}|${c.branches}|${Math.floor(c.trainedSeconds / 60)}`;
      if (recordSigs.get(key) === sig) continue;
      if (!recordsWatched) break;
      try {
        train.records.set(key, await api<TrainBranch[]>(`/api/train/branches?track=${encodeURIComponent(c.track)}&kart=${c.kart}`));
        recordSigs.set(key, sig);
        emit('train'); // 一個問好就畫一個，不等全部
      } catch { /* 下一次輪詢再問 */ }
    }
  } finally { syncingRecords = false; }
  if (changed) emit('train');
}

function schedule(): void {
  clearTimeout(timer);
  const a = train.service?.active;
  const fast = train.pending !== null || a?.status === 'starting' || a?.status === 'stopping' || train.service?.install?.phase === 'running';
  // 輕量：一直是每 5 秒一次（指令的結果本來就直接換狀態，不靠輪詢）
  timer = setTimeout(() => { void refresh().finally(schedule); }, getPrefs().lite ? LITE_POLL_MS : fast ? 1000 : 3000);
}
const LITE_POLL_MS = 5000;
export function startPolling(): void { schedule(); }

/** 指令的底層：先顯示「正在做什麼」，做完拿回新狀態立刻更新（不等下一次輪詢）。成功回 null，失敗回原因（呼叫的人決定怎麼說）。 */
async function run(pending: string, job: () => Promise<unknown>): Promise<string | null> {
  train.pending = pending; train.error = null; emit('train'); schedule();
  try { await job(); return null; }
  catch (e) { return (e as Error).message; }
  finally { train.pending = null; emit('train'); schedule(); }
}
/** 指令：失敗時用提示說出原因，回 undefined。 */
async function command<T>(pending: string, job: () => Promise<T>): Promise<T | undefined> {
  let result: T | undefined;
  const problem = await run(pending, async () => { result = await job(); });
  if (problem !== null) fail(problem);
  return result;
}
let errorTimer: ReturnType<typeof setTimeout> | undefined;
function fail(message: string): void {
  train.error = message; emit('train');
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => { train.error = null; emit('train'); }, 10000);
}

// ---------------------------------------------------------------- start of the page
interface Boot { track: string; vehicle: number; laps?: number }

/**
 * 開頁面時：問訓練服務，編輯器要從哪個賽道與車開始（正在練的，沒有就上次看的，再沒有就伺服器預設的），
 * 不是現在伺服器上的就打開它。回傳實際打開的。打不開時留在原本的並顯示一句原因。
 */
export async function startCombo(boot: Boot, say: (text: string) => void): Promise<Boot> {
  say('連到訓練服務');
  await refresh();
  const s = train.service;
  let want: { track: string; kart: number } | null = s?.active ? { track: s.active.track, kart: s.active.kart } : null;
  if (!want) try { want = JSON.parse(localStorage.getItem(LAST_COMBO) ?? 'null'); } catch { want = null; }
  let result = boot;
  if (want && s && (want.track !== boot.track || want.kart !== boot.vehicle) && s.catalog.tracks.some(t => t.id === want!.track && pickable(t)) && s.catalog.karts.some(k => k.id === want!.kart && pickable(k))) {
    say(`打開 ${comboName(want.track, want.kart)}`);
    tried.add(comboKey(want.track, want.kart));
    try { await openOnServer(want.track, want.kart); result = { track: want.track, vehicle: want.kart }; }
    catch (e) { fail((e as Error).message); }
  }
  train.combo = { track: result.track, kart: result.vehicle };
  emit('train');
  void refresh(); // now with the combination, so its training branches are listed
  startPolling();
  return result;
}

async function openOnServer(track: string, kart: number): Promise<void> {
  const laps = train.service?.catalog.tracks.find(t => t.id === track)?.laps ?? 2;
  try { await api('/api/open', { track, vehicle: kart, laps }); }
  catch (e) { throw new Error(`這台電腦打不開 ${comboName(track, kart)}：${(e as Error).message.replace(/^這台電腦打不開賽道 [^：]*：/, '')}`); }
  localStorage.setItem(LAST_COMBO, JSON.stringify({ track, kart }));
}

// ---------------------------------------------------------------- the page follows the training
/**
 * 別的程式（例如夜裡的腳本）讓訓練服務改練另一個賽道與車、不是這個頁面要的：頁面自己打開那個組合（和開頁面時一樣，
 * POST /api/open 之後重新載入），訓練頁的重播才有東西看。每個組合只試一次：打不開就說一句原因，不再試，也就不會一直重新載入。
 * 使用者自己選的（chooseCombo 在做）和開頁面時試過的不算。重新載入前和選賽道一樣先存分支與存檔（persist），
 * 使用者正在打字或有對話框開著就等下一次輪詢再說。
 */
const tried = new Set<string>();
let choosing = 0;
async function followTraining(): Promise<void> {
  const a = train.service?.active;
  if (!a || !train.combo || choosing || train.pending || (a.status !== 'running' && a.status !== 'starting')) return;
  if (activeHere() || tried.has(comboKey(a.track, a.kart))) return;
  if (typing(document.activeElement) || dialogOpen()) return;
  tried.add(comboKey(a.track, a.kart));
  const opened = await command(`正在打開 ${comboName(a.track, a.kart)}…`, async () => { persist(); await openOnServer(a.track, a.kart); return true; });
  if (opened) location.reload();
}

/** 開工具時，「AI 最佳」放這個組合的最佳那場（正在練的分支，沒有就預設分支）；還沒有最佳就不動。 */
export async function loadStartBest(): Promise<void> {
  const c = train.combo, s = train.service;
  if (!c || !s?.installed) return;
  await loadBestOf(c.track, c.kart, activeHere()?.branch);
}

/** The best race of a training branch (the default branch when none is given); null while it has none. */
export async function fetchBestRace(track: string, kart: number, branch?: string): Promise<BestRace | null> {
  const query = `track=${encodeURIComponent(track)}&kart=${kart}${branch ? `&branch=${encodeURIComponent(branch)}` : ''}`;
  try {
    const race = await api<BestRace>(`/api/train/best?${query}`);
    return race.frames?.length ? race : null;
  } catch { return null; } // 這個分支還沒有最佳成績
}

async function loadBestOf(track: string, kart: number, branch?: string): Promise<boolean> {
  const race = await fetchBestRace(track, kart, branch);
  if (!race) return false;
  const id = race.info?.id ?? '';
  const active = train.service?.active;
  await loadAiBest(race.frames);
  train.loaded = { track, kart, branch: branch ?? (active && active.track === track && active.kart === kart ? active.branch : ''), id };
  emit('train');
  return true;
}

// ---------------------------------------------------------------- the newest best race
/** 訓練有比編輯器「AI 最佳」裡更新的最佳成績時，那個最佳成績；沒有就 null。 */
export function newBest(): Best | null {
  const a = activeHere(), l = train.loaded;
  if (!a?.best) return null;
  if (l &&l.track === a.track && l.kart === a.kart && l.branch === a.branch && l.id === a.best.id) return null;
  return a.best;
}

/**
 * 訓練跑出更快的最佳成績時，「AI 最佳」自己換成它（沒有按鈕）。開工具時的載入做完（enableAutoLoad）才開始；
 * 有指令在做時不動。使用者改到一半的按鍵本來就在自己的分支裡（loadAiBest 先把畫面上的按鍵存回它的分支）；
 * 萬一畫面上的按鍵不在任何分支，先存成一條分支，換掉之前和換掉之後那條分支的按鍵逐格相同。
 */
let autoLoad = false, autoLoading = false, autoFailedId = '';
export function enableAutoLoad(): void { autoLoad = true; void autoLoadBest(); }
async function autoLoadBest(): Promise<void> {
  const fresh = newBest(), a = train.service?.active;
  if (!autoLoad || autoLoading || train.pending || !fresh || !a || fresh.id === autoFailedId) return;
  autoLoading = true;
  try {
    if (!state.branches.some(b => b.name === state.active)) newBranch(`自動存檔 ${new Date().toLocaleTimeString('zh-TW', { hour12: false })}`);
    const loaded = await loadBestOf(a.track, a.kart, a.branch);
    if (!loaded || newBest()?.id === fresh.id) autoFailedId = fresh.id; // 讀不到、或讀到的不是這一場：同一場不重複試
  } finally { autoLoading = false; }
}

/**
 * 選了賽道與車（branch：指定的訓練分支，沒有就是它的預設分支）。能訓練的電腦：沒有訓練在跑就開始練；
 * 正在練別的先問一句「正在練 X，改練這個？」，取消什麼都不變。不能訓練的電腦只換編輯器。
 */
export async function chooseCombo(track: string, kart: number, branch?: string): Promise<void> {
  choosing++; // the page does not follow the training meanwhile: this choice is the one that opens
  try { await choose(track, kart, branch); } finally { choosing--; }
}
async function choose(track: string, kart: number, branch?: string): Promise<void> {
  if (train.pending) return;
  const s = train.service, running = isLive(s?.active) ? s!.active : null;
  const row = s?.catalog.tracks.find(t => t.id === track), car = s?.catalog.karts.find(k => k.id === kart);
  const unchecked = [row, car].find(r => r && !pickable(r));
  if (unchecked) return fail(`「${unchecked.name}」還沒有通過驗證，現在還不能選`);
  const trains = canTrain();
  const alreadyThis = !!running && running.track === track && running.kart === kart && (branch === undefined || branch === running.branch) && running.status !== 'stopping';
  if (trains && running && !alreadyThis) {
    if (!await confirmBox(`正在練 ${comboName(running.track, running.kart)}，改練這個？`, '改練這個', '取消')) return;
  }
  if (trains && !alreadyThis) {
    const started = await command('正在開始訓練…', async () => { apply(await api<ServiceState>('/api/train/start', { track, kart, ...(branch ? { branch } : {}) })); return true; });
    if (!started) return;
  }
  const c = train.combo;
  if (!c || c.track !== track || c.kart !== kart) {
    tried.add(comboKey(track, kart));
    const opened = await command(`正在打開 ${comboName(track, kart)}…`, async () => { persist(); await openOnServer(track, kart); return true; });
    if (opened) location.reload(); // 編輯器、遊戲畫面、地圖都換成這個組合：重新載入頁面，開頭會載入它的 AI 最佳
    return;
  }
  if (trains) await command('正在載入這條分支的最佳成績…', async () => { await loadBestOf(track, kart, branch ?? train.service?.active?.branch); });
}

/**
 * 安裝畫面（install.ts）的按鈕：同意一次就開始（或接著）準備訓練環境；準備好之後自己開始練這個工具現在的賽道與車
 * （refresh 看到 installed 就照 wanted 選它）。做不到（空間不夠、服務不收）時服務回一句話，由提示說出來。
 */
export async function startInstall(): Promise<void> {
  if (train.combo) setWanted(train.combo);
  await command('正在開始準備訓練環境…', async () => { apply(await api<ServiceState>('/api/train/install/start', {})); });
  if (train.error) setWanted(null);
}

let slowOpen = false;
function askIfSlow(): void {
  const a = train.service?.active;
  if (slowOpen || !a || !isLive(a) || a.best) return;
  // a branch forked from another starts at its parent's hours with no race of its own yet: only its own time counts
  const mine = a.curves.find(c => c.branch === a.branch);
  const own = a.trainedSeconds - (mine?.forkedAtSeconds ?? 0);
  if (own < 3600 || mine?.stale) return; // a branch whose old best was set aside (#11) did finish once: not 「還沒跑完」
  const key = `tas:slow-asked:${a.track}:${a.kart}:${a.branch}`;
  if (localStorage.getItem(key)) return;
  localStorage.setItem(key, '1');
  slowOpen = true;
  void askStopTraining(`${comboName(a.track, a.kart)} 練了 ${Math.floor(own / 3600)} 小時還沒跑完，要接著練嗎？`)
    .then(stop => { slowOpen = false; if (stop) void stopTraining(); });
}

export async function stopTraining(): Promise<void> {
  await command('正在存檔並停止…', async () => { apply(await api<ServiceState>('/api/train/stop', {})); });
}

/** 「接著練」：從上次的模型繼續練現在顯示的這條分支。 */
export async function resumeTraining(): Promise<void> {
  const a = train.service?.active;
  if (a) await command('正在開始訓練…', async () => { apply(await api<ServiceState>('/api/train/start', { track: a.track, kart: a.kart, branch: a.branch })); });
}

/**
 * 「套用」：以現在顯示的分支為原分支，開一條名叫 name、獎勵值改成 values 的新分支；原分支存檔並停止，新分支從它的模型接著練。
 * 回 null = 開始了；回一句話 = 服務不接受的原因（名稱沒填、重名、數值超出範圍…），畫面照字顯示。
 */
export async function applyRewards(name: string, values: Record<string, number | boolean | string | Stretch[]>): Promise<string | null> {
  const a = train.service?.active;
  if (!a) return '這個賽道與車還沒有可以接著練的分支';
  const problem = await run('正在存檔原分支，準備開新分支…', async () => { apply(await api<ServiceState>('/api/train/rewards/apply', { track: a.track, kart: a.kart, branch: a.branch, name, values })); });
  if (!problem) train.rewards = null; // 新分支接著練：獎勵項目換成新分支的
  void refresh();
  return problem;
}

/** 刪掉幾條訓練分支（服務一次全刪或全不刪；正在練的不能刪）。回 null = 刪了；回一句話 = 原因。 */
export async function deleteTrainBranches(ids: string[]): Promise<string | null> {
  const c = train.combo;
  if (!c) return '還不知道是哪個賽道與車';
  const problem = await run('正在刪除分支…', async () => { apply(await api<ServiceState>('/api/train/branches/delete', { track: c.track, kart: c.kart, branches: ids })); });
  void refresh();
  return problem;
}

export async function saveSettings(patch: Partial<Settings>): Promise<void> {
  await command('正在存設定…', async () => { apply(await api<ServiceState>('/api/train/settings', patch)); });
  if (train.error === null) setMessage('設定已存');
}

