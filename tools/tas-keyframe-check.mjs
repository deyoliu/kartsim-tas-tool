// Checks the browser's keyframe snapshots against playing (issue #13): for each keyframe k, restores the keyframe before
// it, plays frame by frame to k and compares the live game with what keyframe k recorded, object by object. A keyframe
// that differs was recorded from a state playing does not reach, so a seek from it shows something playing would not.
// Needs playwright-core (PLAYWRIGHT_CORE=<dir of the package>) and a TAS page: the exe through tools/tas-exe-run.mjs.
//   node tools/tas-keyframe-check.mjs [--web http://127.0.0.1:8790] [--every 12] [--count 40] [--show 6]
//     [--track village_R01 --vehicle 1587 --laps 2 --keys runs/demo/ref.frames.json] [--present] [--control]
// --track opens that race on the server first (the page then opens what the server has).
// --span A-B checks only the keyframes in A..B (default: from 30 keyframes in to the end; --count of them, evenly spread).
// Plays the frames to k as the background work recorded keyframe k (#30): keyframe k - every restored, each frame a tick and
// the stage's render with the renderer drawing nothing (driver.ts advance, renderQuiet). No keyframe has ever been drawn.
// --present plays them as playing does, each frame drawn: what the renderer writes on a drawn frame then differs too
// (geometry bounding spheres, matrixWorldNeedsUpdate, uniform values, fog, sign of zero in matrices), and a seek redoes it
// on the frame it shows.
// --control plants a lost state on every keyframe: the drive camera's smoothed orientation is put back to the one from 6
// frames earlier before playing the last frames to k, as a snapshot that missed it would. Each keyframe must then differ.
//
// Compared by structure, not identity (#30): the game assigns many fields a new object every tick (the body's
// `state.right = { ...body.right }`, `session.driveCameraState = {...}`, the camera's `smoothedOrientation`, the emptied
// `trackEventEffectRequests = []`). Playing to k builds new objects where the keyframe recorded the ones the background run
// built, so a live field holding another object matches when that object's contents match the record of the recorded one,
// recursively, and every recorded object stands for one live object only (sharing must be the same). The record an
// orphaned object left behind is compared through its holder, not against the object itself. A frozen object is never
// recorded and cannot change, so its contents are its record (the skid plugin's frozen copies of finished skids).
// Not compared, by name:
//   - `version` of a BufferAttribute or InterleavedBuffer: restore sets it to the value before the restore + 1 on purpose,
//     so three.js uploads the restored contents (snapshot.ts restore, issue #7). A counter that only grows.
//   - `updateRanges` of a BufferAttribute or InterleavedBuffer, and the { start, count } objects the drift effect, tail
//     lamps and outlines reuse for them: which part of a buffer to upload next. Restore clears every recorded attribute's
//     ranges and bumps its version, so the first draw after a seek uploads whole buffers; the effects rewrite `count`
//     before each push (vehicle/drift-effect.ts setUpdateRange). Undrawn frames never upload, so the ranges pile up in the
//     background run and differ from any replay.
//   - `lastFlushWatermark` of the toon outline batch (resources/toon-outline-batch.ts): a copy of a module-level serial
//     (`Rp` in generated/formats.js) that every outline update increments. The serial lives in a closure no snapshot reaches,
//     so no replay gives the same number. Outlines are rebuilt on every shown frame and kept out of snapshots (driver.ts
//     external); a restored, smaller watermark makes the next flush take the outlines updated on that frame, as playing
//     does (tas-seek-ab: seek and play pixel-identical, #13).
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openRace } from './tas-open-race.mjs';

const { values: opt } = parseArgs({ options: {
  web: { type: 'string', default: 'http://127.0.0.1:8790' }, every: { type: 'string', default: '12' },
  count: { type: 'string', default: '40' }, show: { type: 'string', default: '6' }, span: { type: 'string' },
  track: { type: 'string' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
  keys: { type: 'string' }, control: { type: 'boolean', default: false }, present: { type: 'boolean', default: false },
} });
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

if (opt.track) await openRace(opt.web, opt);

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
let failed = true;
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.addInitScript(every => { window.__tasSnapEvery = every; }, Number(opt.every));
  await page.goto(`${opt.web}/`);
  await page.locator(".tab[data-page=editor]").click();
  await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000 });
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 900000, polling: 500 });
  const { lines, bad, total } = await page.evaluate(([count, show, control, present, span]) => {
    const g = window.__tas.world.game, every = g.stats().every;
    g.work = () => false; // background work would move the game between restoring and comparing
    const [from, to] = span ? span.split('-').map(Number) : [every * 30, Infinity];
    const keys = g.stats().keyframes.filter(k => k >= from && k <= to);
    const picked = Array.from({ length: Math.min(count, keys.length) }, (_, i) => keys[Math.floor(i * keys.length / Math.min(count, keys.length))]);
    // the game lives in the iframe: instanceof Map is false for its maps here
    const tag = o => Object.prototype.toString.call(o), isMap = o => tag(o) === '[object Map]', isSet = o => tag(o) === '[object Set]';
    const isObj = v => v !== null && typeof v === 'object';
    // fields not compared, with the objects they apply to (the reasons are in the file's header)
    const attribute = o => !!(o.isBufferAttribute || o.isInterleavedBuffer);
    const SKIPPED = { version: attribute, updateRanges: attribute, lastFlushWatermark: () => true };
    const counter = (o, k) => Object.hasOwn(SKIPPED, k) && SKIPPED[k](o);
    // an upload range { start, count } a drift effect or outline reuses (drift-effect.ts setUpdateRange): count is written before each push
    const range = o => { const k = Object.keys(o); return k.length === 2 && k[0] === 'start' && k[1] === 'count'; };
    // a typed array's record may be a delta on an earlier record (snapshot.ts Delta): its whole contents
    const typed = (o, s) => {
      if (!s?.delta) return s;
      const chain = [];
      let at = s;
      while (at.delta) { chain.push(at); at = at.base; }
      const full = new o.constructor(o.length);
      full.set(at);
      for (let i = chain.length - 1; i >= 0; i--) full.set(chain[i].data, chain[i].lo);
      return full;
    };
    const name = o => `${o.constructor?.name ?? 'null'}${o.isObject3D ? ` "${o.name}"` : Array.isArray(o) || ArrayBuffer.isView(o) ? `(${o.length})` : ''}`;
    const show1 = v => isObj(v) ? `<${v.constructor?.name ?? 'Object'}>` : Object.is(v, -0) ? '-0' : String(v).slice(0, 40);
    // where an object sits: holder.key chains through plain objects and arrays up to the first class instance, 4 steps at most
    function holders(snap) {
      const up = new Map();
      snap.objs.forEach((h, j) => {
        const s = snap.saved[j];
        if (!s || ArrayBuffer.isView(s) || s.delta) return;
        const note = (c, key) => { if (isObj(c) && !up.has(c)) up.set(c, [h, key]); };
        if (s.weak) s.weak.forEach(([k, v]) => note(v, `<weak key ${name(k)}>`));
        else if (s.vals) s.keys.forEach((k, i) => note(s.vals[i], `.${k}`));
        else if (isMap(h)) s.forEach(([k, v], i) => { note(k, `<key ${i}>`); note(v, `<${isObj(k) ? i : String(k).slice(0, 30)}>`); });
        else s.forEach((v, i) => note(v, `[${i}]`));
      });
      return o => {
        let path = '', at = o;
        for (let n = 0; n < 4 && up.has(at); n++) {
          const [h, key] = up.get(at);
          path = key + path; at = h;
          const plain = at.constructor?.name === 'Object' || Array.isArray(at);
          if (!plain) break;
        }
        return name(at) + path;
      };
    }
    const quietly = run => { // renderQuiet in driver.ts: the stage's render runs, the renderer draws nothing
      const r = g.app.renderer, names = ['render', 'clear', 'clearColor', 'clearDepth', 'clearStencil'], saved = names.map(n => r[n]);
      for (const n of names) r[n] = () => undefined;
      try { run(); } finally { names.forEach((n, i) => { r[n] = saved[i]; }); }
    };

    /** Compares the live game with keyframe snapshot snap; returns [object, first difference] for each object that differs. */
    function compare(snap) {
      const rec = new Map(snap.objs.map((o, i) => [o, snap.saved[i]]));
      const pairs = new Map(), back = new Map(), failedPairs = new Set(); // recorded object -> live one, and back
      let why = null;
      const miss = (where, r, v) => { why ??= `${where}: ${show1(r)} -> ${show1(v)}`; return false; };
      const pair = (r, v) => { pairs.set(r, v); back.set(v, r); };
      // live value v where the record has r
      function eq(v, r, where) {
        if (Object.is(v, r)) {
          if (!isObj(v)) return true;
          if ((pairs.has(r) && pairs.get(r) !== v) || (back.has(v) && back.get(v) !== r)) return miss(`${where} (shared differently)`, r, v);
          pair(r, v);
          return true;
        }
        if (!isObj(v) || !isObj(r)) return miss(where, r, v);
        if (pairs.has(r)) return pairs.get(r) === v ? !failedPairs.has(r) || miss(where, r, v) : miss(`${where} (shared differently)`, r, v);
        if (back.has(v)) return miss(`${where} (shared differently)`, r, v);
        // a frozen object is never recorded (snapshot.ts skips it) and cannot change: its contents are its record. The skid
        // plugin swaps each finished skid for a frozen copy, and playing makes a new copy where the keyframe has the old one.
        const frozen = Object.isFrozen(r) && Object.isFrozen(v) && !ArrayBuffer.isView(r);
        const s = rec.get(r) ?? (frozen ? (Array.isArray(r) || isMap(r) || isSet(r) ? [...r] : { keys: Object.keys(r), vals: Object.values(r) }) : undefined);
        if (!s || tag(v) !== tag(r)) return miss(`${where} (another object, not one the snapshot records)`, r, v);
        pair(r, v);
        if (!same(v, s, where)) { failedPairs.add(r); return false; }
        return true;
      }
      // the live object o against record s
      function same(o, s, where) {
        if (s.weak) return true; // a WeakMap's record: its keys cannot be listed live
        if (ArrayBuffer.isView(o)) {
          const t = typed(o, s);
          if (o.length !== t.length) return miss(`${where}.length`, t.length, o.length);
          for (let i = 0; i < t.length; i++) if (!Object.is(o[i], t[i])) return miss(`${where}[${i}]`, t[i], o[i]);
          return true;
        }
        if (Array.isArray(o)) {
          if (o.length !== s.length) return miss(`${where}.length`, s.length, o.length);
          for (let i = 0; i < s.length; i++) if (!eq(o[i], s[i], `${where}[${i}]`)) return false;
          return true;
        }
        if (isMap(o) || isSet(o)) { // insertion order: the game is deterministic
          if (o.size !== s.length) return miss(`${where}.size`, s.length, o.size);
          let i = 0;
          for (const e of o) {
            const r = s[i++];
            if (isMap(o) ? !eq(e[0], r[0], `${where}<key ${i - 1}>`) || !eq(e[1], r[1], `${where}<${isObj(e[0]) ? i - 1 : String(e[0]).slice(0, 30)}>`) : !eq(e, r, `${where}<${i - 1}>`)) return false;
          }
          return true;
        }
        const now = Object.keys(o).filter(k => !counter(o, k)), recorded = s.keys.filter(k => !counter(o, k));
        if (now.length !== recorded.length) return miss(`${where} keys`, recorded.join(','), now.join(','));
        for (let i = 0; i < s.keys.length; i++) {
          const k = s.keys[i];
          if (counter(o, k)) continue;
          if (!Object.hasOwn(o, k)) return miss(`${where}.${k} (gone)`, s.vals[i], undefined);
          if (!eq(o[k], s.vals[i], `${where}.${k}`)) return false;
        }
        return true;
      }
      const out = [];
      // the walk's order: an object comes after the holder it was reached through, so a replaced object is paired first
      snap.objs.forEach((o, i) => {
        if (pairs.has(o) && pairs.get(o) !== o) return; // replaced: compared through its holder
        if (range(o)) return;
        if (back.has(o) && back.get(o) !== o) { out.push([o, `${name(o)} (shared differently)`]); return; }
        pair(o, o);
        why = null;
        if (!same(o, snap.saved[i], name(o))) out.push([o, why]);
      });
      return out;
    }

    const lines = [], families = new Map();
    let bad = 0;
    for (const k of picked) {
      g.seek(0);
      // the drive camera's smoothed orientation from 6 frames before keyframe k - every, for --control
      const cam = control && g.debugSnapshot(k).snap.objs.find(o => Object.hasOwn(o, 'smoothedOrientation'));
      if (cam) g.seek(k - every - 6);
      const old = cam?.smoothedOrientation;
      if (present) { // as playing: every frame drawn
        g.seek(k - every);
        if (cam) cam.smoothedOrientation = old;
        for (let x = k - every + 1; x <= k; x++) g.seek(x);
      } else { // as the background recorded keyframe k: keyframe k - every restored, then ticks with quiet renders
        quietly(() => g.seek(k - every + 1));
        if (cam) cam.smoothedOrientation = old;
        g.advance(every - 1, false, every - 1, false);
      }
      const { snap } = g.debugSnapshot(k);
      const diff = compare(snap), at = holders(snap);
      if (diff.length) bad++;
      const described = diff.map(([o, why]) => `${at(o)} :: ${why}`);
      for (const d of described) {
        const f = d.replace(/\[\d+\]/g, '[#]').replace(/<\d+>/g, '<#>').replace(/(:: [^:]*):.*$/, '$1');
        const e = families.get(f) ?? { n: 0, example: d };
        e.n++; families.set(f, e);
      }
      lines.push(`keyframe ${k}: ${diff.length} of ${snap.objs.length} records differ from playing there${diff.length ? `; ${described.slice(0, show).join(' | ')}` : ''}`);
    }
    for (const [, e] of [...families].sort((a, b) => b[1].n - a[1].n).slice(0, 40)) lines.push(`  ${String(e.n).padStart(5)}  ${e.example.slice(0, 260)}`);
    lines.push(`${control ? 'control: ' : ''}${bad} of ${picked.length} keyframes differ (${g.info.track}, kart ${g.info.vehicle}, ${window.__tas.state.inputs.length} frames)`);
    return { lines, bad, total: picked.length };
  }, [Number(opt.count), Number(opt.show), opt.control, opt.present, opt.span]);
  console.log(lines.join('\n'));
  failed = opt.control ? bad < total : bad > 0;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
