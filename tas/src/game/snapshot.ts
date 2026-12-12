// 遊戲狀態的快照：原地還原（和 tools/race-core.mjs 同一個做法）。
// 快照記下每個「會變的」物件自己的欄位（陣列元素、Map／Set 的內容），還原時寫回同一批物件；
// 快照之後才建立的物件，還原後自然又接不到了。哪些物件會變由 discover 找：GO 時走一遍整個遊戲，
// 跑一段比賽後比對，沒變的當成靜態（賽道幾何、材質、資源）以後不再走。
// 不走的東西：DOM、WebGL／音訊物件、renderer（GPU 端的快取）。BufferAttribute 還原後把 version 設成還原前的值 + 1，
// three.js 才會重新上傳（見 restore）。
import { clock } from './clock';

/**
 * A WeakMap or WeakSet cannot list its keys. Its record keeps the keys present (with their values) out of its candidates:
 * the first n objects of the same walk, plus `extra`, the keys discovery saw that the walk did not reach. Restoring
 * deletes the other candidates. Keeping only the present keys (not a has-flag per candidate, ~13k per snapshot) is what
 * lets a record be shared between snapshots: the per-candidate form cost ~2 MB per keyframe.
 */
interface WeakRecord { weak: [object, unknown][]; n: number; extra: object[] }
type Saved = unknown[] | [unknown, unknown][] | { keys: string[]; vals: unknown[] } | WeakRecord | ArrayBufferView | Delta;

/**
 * A large typed array recorded as the range that changed since its previous record, which `base` is (#8). The skid
 * marks' ring buffers (500 KB) change a few segments between keyframes, so a whole copy per keyframe was about 190 MB.
 * A chain ends in a whole copy after DELTA_DEPTH links, so a restore applies at most that many ranges.
 */
export interface Delta { delta: true; base: ArrayBufferView | Delta; lo: number; data: ArrayBufferView; depth: number }
const DELTA_MIN = 16384, DELTA_DEPTH = 16;
const isDelta = (s: any): s is Delta => s?.delta === true;
/** The contents a typed-array record stands for, written into `into`. */
function writeTyped(into: any, s: ArrayBufferView | Delta): void {
  const chain: Delta[] = [];
  let at: ArrayBufferView | Delta = s;
  while (isDelta(at)) { chain.push(at); at = at.base; }
  into.set(at);
  for (let i = chain.length - 1; i >= 0; i--) into.set(chain[i].data, chain[i].lo);
}

const isObj = (v: unknown): v is object => v !== null && typeof v === 'object';

export interface Snapshot { objs: object[]; saved: Saved[]; attrs: any[] }

/**
 * volatile: objects discovery must never call static, with everything they hold directly (their arrays), because they
 * change too briefly for its sampled checks to see.
 */
export function createSnapshots(roots: object[], external: (o: object) => boolean, volatile: (o: any) => boolean = () => false) {
  let ROOTS = roots, STOP = new Set<object>();
  const weakKeys = new Map<object, object[]>();

  const skip = (o: object): boolean => external(o) || Object.isFrozen(o) || o instanceof Promise;

  // 沒變的物件共用上一份紀錄：快照之間多半只有少數東西在變，關鍵格一多記憶體就靠這個
  const lastCopy = new WeakMap<object, any>();
  const sameList = (a: ArrayLike<unknown>, b: ArrayLike<unknown>) => { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false; return true; };
  // a large typed array's contents at its last record (= what lastCopy's record stands for), to find the changed range
  const lastState = new WeakMap<object, any>();
  function recordLarge(o: any): Saved {
    const prev = lastCopy.get(o), state = lastState.get(o);
    if (!prev || !state || state.length !== o.length) { const rec = o.slice(); lastCopy.set(o, rec); lastState.set(o, o.slice()); return rec; }
    let lo = 0, hi = o.length;
    while (lo < hi && Object.is(o[lo], state[lo])) lo++;
    if (lo === hi) return prev;
    while (hi > lo && Object.is(o[hi - 1], state[hi - 1])) hi--;
    const depth = isDelta(prev) ? prev.depth + 1 : 1;
    const rec: Saved = depth > DELTA_DEPTH || (hi - lo) * 4 > o.length ? o.slice() : { delta: true, base: prev, lo, data: o.slice(lo, hi), depth };
    state.set(o.subarray(lo, hi), lo);
    lastCopy.set(o, rec);
    return rec;
  }
  function record(o: any): Saved {
    if (ArrayBuffer.isView(o) && (o as any).length >= DELTA_MIN) return recordLarge(o);
    const prev = lastCopy.get(o);
    let rec: any;
    if (ArrayBuffer.isView(o) || Array.isArray(o)) {
      if (prev && sameList(prev, o as any)) return prev;
      rec = (o as any).slice();
    } else if (o instanceof Map) {
      if (prev && prev.length === o.size) { let i = 0, same = true; for (const [k, v] of o) { const e = prev[i++]; if (e[0] !== k || !Object.is(e[1], v)) { same = false; break; } } if (same) return prev; }
      rec = [...o];
    } else if (o instanceof Set) {
      if (prev && sameList(prev, [...o])) return prev;
      rec = [...o];
    } else {
      const keys = Object.keys(o), vals = new Array(keys.length);
      for (let i = 0; i < keys.length; i++) vals[i] = o[keys[i]];
      if (prev && sameList(prev.vals, vals) && sameList(prev.keys, keys)) return prev;
      rec = { keys: prev && sameList(prev.keys, keys) ? prev.keys : keys, vals };
    }
    lastCopy.set(o, rec);
    return rec;
  }
  /** Calls each(k) for every candidate key of a WeakMap's record (see WeakRecord). */
  function candidates(s: WeakRecord, objs: object[], each: (k: object) => void): void {
    for (let i = 0; i < s.n; i++) each(objs[i]);
    for (const k of s.extra) each(k);
  }
  function recordWeak(o: any, objs: object[], n: number, extra: object[]): WeakRecord {
    const rec: WeakRecord = { weak: [], n, extra };
    candidates(rec, objs, k => { if (o.has(k)) rec.weak.push([k, o instanceof WeakMap ? o.get(k) : undefined]); });
    const prev: WeakRecord | undefined = lastCopy.get(o);
    if (prev && prev.n === rec.n && sameList(prev.extra, extra) && prev.weak.length === rec.weak.length
      && prev.weak.every(([k, v], i) => k === rec.weak[i][0] && Object.is(v, rec.weak[i][1]))) return prev;
    lastCopy.set(o, rec);
    return rec;
  }
  function children(o: any, s: any, push: (c: object) => void): void {
    if (s.weak) { for (const [, v] of s.weak) if (isObj(v)) push(v); return; }
    if (ArrayBuffer.isView(o)) return;
    if (o instanceof Map) { for (const [k, v] of s) { if (isObj(k)) push(k); if (isObj(v)) push(v); } return; }
    if (Array.isArray(o) || o instanceof Set) { for (const v of s) if (isObj(v)) push(v); return; }
    for (const v of s.vals) if (isObj(v)) push(v);
  }
  /** objs: the walk the record came from (a WeakMap's candidates are its first n objects). */
  function changed(o: any, s: any, objs: object[]): boolean {
    if (s.weak) {
      const present = new Map<object, unknown>(s.weak);
      let differs = false;
      candidates(s, objs, k => { if (o.has(k) !== present.has(k)) differs = true; });
      return differs || o instanceof WeakMap && s.weak.some(([k, v]: [object, unknown]) => !Object.is(o.get(k), v));
    }
    if (isDelta(s)) { const full = new (o.constructor as any)((o as any).length); writeTyped(full, s); return changed(o, full, objs); }
    if (ArrayBuffer.isView(o) || Array.isArray(o)) { const a = o as any; return a.length !== s.length || s.some((v: unknown, i: number) => !Object.is(v, a[i])); }
    if (o instanceof Map) return o.size !== s.length || s.some(([k, v]: [unknown, unknown]) => !Object.is(o.get(k), v));
    if (o instanceof Set) return o.size !== s.length || s.some((v: unknown) => !o.has(v));
    const now = Object.keys(o);
    return now.length !== s.keys.length || s.keys.some((k: string, i: number) => !Object.is(o[k], s.vals[i]));
  }
  function writeBack(o: any, s: any, objs: object[]): void {
    if (s.weak) {
      const present = new Map<object, unknown>(s.weak);
      candidates(s, objs, k => { if (!present.has(k)) o.delete(k); });
      for (const [k, v] of s.weak) o instanceof WeakMap ? o.set(k, v) : o.add(k);
      return;
    }
    if (ArrayBuffer.isView(o)) { writeTyped(o, s); return; }
    if (Array.isArray(o)) { o.length = s.length; for (let i = 0; i < s.length; i++) o[i] = s[i]; return; }
    if (o instanceof Map) { o.clear(); for (const [k, v] of s) o.set(k, v); return; }
    if (o instanceof Set) { o.clear(); for (const v of s) o.add(v); return; }
    const { keys, vals } = s, now = Object.keys(o);
    if (now.length !== keys.length || now.some((k, i) => k !== keys[i])) for (const k of now) if (!keys.includes(k)) delete o[k];
    for (let i = 0; i < keys.length; i++) if (!Object.is(o[keys[i]], vals[i])) o[keys[i]] = vals[i]; // 唯讀欄位（three.js 的 position 等）從不換值
  }

  function walk(roots: object[], stop: Set<object>): Snapshot {
    const seen = new Set<object>(), objs: object[] = [], saved: Saved[] = [], weak: object[] = [], attrs: any[] = [];
    const queue = roots.filter(o => !stop.has(o));
    const push = (c: object) => { if (!seen.has(c) && !stop.has(c)) queue.push(c); };
    for (let i = 0; i < queue.length || weak.length; i++) {
      if (i >= queue.length) { // WeakMap 列不出鍵：用 discover 記下的鍵加上這次走到的所有物件去查
        const n = objs.length, walked = new Set(objs);
        for (const o of weak.splice(0) as any[]) {
          const s = recordWeak(o, objs, n, (weakKeys.get(o) ?? []).filter(k => !walked.has(k)));
          objs.push(o); saved.push(s); children(o, s, push);
        }
        i--; continue;
      }
      const o = queue[i];
      if (seen.has(o)) continue;
      seen.add(o);
      if (skip(o)) continue;
      if (o instanceof WeakMap || o instanceof WeakSet) { weak.push(o); continue; }
      const s = record(o);
      objs.push(o); saved.push(s);
      if ((o as any).isBufferAttribute || (o as any).isInterleavedBuffer) attrs.push(o);
      children(o, s, push);
    }
    return { objs, saved, attrs };
  }

  return {
    /**
     * 探索（GO 時開始）：先記下全部；之後呼叫端推進比賽，每隔幾格 check()，跑完 finish()。
     * 中途和結束時都比對：會變但結束時剛好變回原值的東西（氮氣格、事件陣列、旗標）也要算會變。
     * 沒變過的物件當靜態，以後的快照不再走。中途不比材質、幾何、向量矩陣：每格都由遊戲自己重算（繪製範圍、方向盤矩陣），
     * 沒還原到也會在下一個完整 tick 對回來；長陣列只在最後比。場景節點（Object3D）要比：特效只在開始和結束時設定
     * visible 和掛載位置，沒還原的話跳格後特效停在畫面那格的樣子（issue #13）。
     * finish() 把遊戲還原回 GO。
     */
    beginDiscovery() {
      const full = walk(ROOTS, new Set());
      full.objs.forEach((o, i) => { const s = full.saved[i] as any; if (s.weak) weakKeys.set(o, s.weak.map(([k]: [object]) => k)); });
      const mutated = new Set<object>();
      const visual = (o: any) => o.isMaterial || o.isBufferGeometry || o.isBufferAttribute || o.isTexture || o.isVector2 || o.isVector3
        || o.isVector4 || o.isMatrix3 || o.isMatrix4 || o.isEuler || o.isQuaternion || o.isColor || o.isBox3 || o.isSphere || o.constructor?.name === 'Layers'
        || ((ArrayBuffer.isView(o) || Array.isArray(o)) && (o as any).length > 512);
      let pending = full.objs.map((_, i) => i).filter(i => !visual(full.objs[i]));
      const stats = { objects: full.objs.length, candidates: pending.length, mutated: 0, checks: 0, checkMs: 0 };
      let pass: number[] | null = null, at = 0, keep: number[] = [];
      return {
        stats,
        /** 比對一部分，最晚到 deadline（真實時間）；一整輪比完回傳 true。比對中間遊戲可以往前走：只是取樣時間不同。 */
        check(deadline = Infinity): boolean {
          const t = clock.real();
          if (!pass) { pass = pending; at = 0; keep = []; }
          while (at < pass.length) {
            // a WeakMap or WeakSet checks every object the walk met as a key (~150k, 3-5 ms): look at the clock before each
            if (((at & 31) === 0 || (full.saved[pass[at]] as any).weak) && clock.real() > deadline) { stats.checkMs += clock.real() - t; return false; }
            const i = pass[at++];
            if (changed(full.objs[i], full.saved[i], full.objs)) mutated.add(full.objs[i]); else keep.push(i);
          }
          pending = keep; pass = null;
          stats.checks++; stats.checkMs += clock.real() - t;
          return true;
        },
        finish(): void {
          full.objs.forEach((o, i) => { if (!mutated.has(o) && changed(o, full.saved[i], full.objs)) mutated.add(o); });
          const keep = new Set<object>(), held: object[] = [];
          full.objs.forEach((o, i) => { if (volatile(o)) { held.push(o); keep.add(o); children(o, full.saved[i], c => keep.add(c)); } });
          STOP = new Set(full.objs.filter(o => !mutated.has(o) && !keep.has(o)));
          ROOTS = [...ROOTS, ...mutated, ...held]; // a volatile object's holder may be static: the walk must still reach it
          stats.mutated = mutated.size; stats.checkMs = Math.round(stats.checkMs);
          restore(full); // 回到 GO
        },
      };
    },
    take: (): Snapshot => walk(ROOTS, STOP),
    restore,
  };

  /**
   * 內容換了要讓 three.js 重新上傳：它只在 version 比上次上傳時大才傳（WebGLAttributes 的 data.version < attribute.version）。
   * version 只會往上加，還原前的值就是到過的最大值，設成它 + 1 一定會重傳。不能用固定起點的計數：HUD 的疊加層
   * 每畫一塊就加一，幾千格後就超過，還原後 GPU 上留著別格的四邊形，儀表盤、圈數、名次畫壞（issue #7）。
   * 部分上傳的範圍（updateRanges）也要清掉：有範圍時 three.js 只傳那幾段。甩尾痕每格只標新寫的那段，
   * 還原後只重傳那段的話，GPU 上留著別格的甩尾痕，同一格跳兩次畫面不同。
   */
  function restore(snap: Snapshot): void {
    const { objs, saved, attrs } = snap;
    const live = attrs.map(a => a.version);
    for (let i = 0; i < objs.length; i++) writeBack(objs[i], saved[i], objs);
    attrs.forEach((a, i) => { a.clearUpdateRanges?.(); a.version = live[i] + 1; });
  }
}
