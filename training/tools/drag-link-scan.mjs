// Drag-slides (拖飄) and link runs (連噴) of a key file, with what a link run is worth.
//
// DEFINITIONS (owner 2026-12-07, calibrated on kt-desert-116480 at 66-72 s, see docs/driving-techniques.md):
//  - drag-slide (拖飄): the game's own flag `oneSubstepDrift`: the kart slides so far sideways (|side speed| > 1.2 x |forward speed|, slip > 50.2 degrees,
//    ground speed > 15 m/s) without a key drift (steering-tires.ts:145). Time share = frames with the flag / race frames.
//  - mini-boost start: physics state 2 (re)started: it was not state 2 before, or the running-boost timer B44 went back up.
//  - link: a start while the previous mini-boost is still running (B44 > 0 before the press). A link RUN is a series of starts at most 4 frames apart
//    (one tap per decision at 32 ms): the boost is held on for as long as the taps go on, and ends 0.484 s after the last one. Its coverage is the time
//    from the first start to the end of the boost.
//  - Worth of a run: the distance driven over the next 1, 2 and 3 s from the run's first start, as the keys are, against three variants with the
//    same keys otherwise: only the first start kept ("single"), no start at all ("none"), and the first start plus one restart each time the boost
//    is nearly over (B44 <= 0.06 s, the "late" way of the old link_end gate) while the run lasts.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/drag-link-scan.mjs <frames.json> [--track T] [--vehicle V] [--laps 2] [--json out] [--no-value]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i < 0 ? def : argv[i + 1]; };
const say = line => process.stdout.write(`${line}\n`);
const FRAME = 0.016, RUN_GAP = 4, HORIZONS = [1, 2, 3].map(s => Math.round(s / FRAME));
const file = argv[0];
if (!file) throw new Error('usage: drag-link-scan.mjs <frames.json> [--track T] [--vehicle V] [--laps N] [--json out] [--no-value]');
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const frames = (Array.isArray(raw) ? raw : raw.frames).map(f => { const g = f.slice(0, 6); while (g.length < 6) g.push(0); return g; });
const here = path.dirname(fileURLToPath(import.meta.url));
const { openRace } = await import(pathToFileURL(path.join(here, '../../tools/race-core.mjs')).href);
const race = await openRace({ track: opt('track', 'desert_R01'), vehicle: Number(opt('vehicle', 1587)), laps: Number(opt('laps', 2)) });
const { base, env, step, take, restore } = race;
let seed = 12345;
const int = (lo, hi) => { seed = (seed * 1664525 + 1013904223) >>> 0; return lo + (seed % (hi - lo + 1)); };
if (!argv.includes('--no-value')) race.discover(frames, int); // the snapshots need every field the race can touch
const rt = () => base.vehicle.runtime;
const slipDeg = r => Math.atan2(Math.abs(r.localRightSpeed), Math.abs(r.localForwardSpeed)) * 180 / Math.PI;
const pos = () => { const p = base.vehicle.body.position; return [p.x, p.y, p.z]; };

// pass 1: the race as it is
env.reset(0);
const n = frames.length;
const row = { kmh: new Float32Array(n), slide: new Uint8Array(n), key: new Uint8Array(n), slip: new Float32Array(n), state: new Uint8Array(n), b44: new Float32Array(n), left44: new Float32Array(n), up: new Uint8Array(n) };
const starts = [], exceedStarts = [];
let prevInst = false;
let end = n;
for (let f = 0; f < n; f++) {
  const r = rt(), before44 = r.driftLifecycleB44, st0 = r.physicsState;
  row.left44[f] = before44;
  step(frames[f]);
  const a = rt();
  row.kmh[f] = base.vehicle.displaySpeedKmh(); row.slide[f] = a.oneSubstepDrift ? 1 : 0; row.key[f] = a.activeDrift ? 1 : 0; row.slip[f] = slipDeg(a);
  row.state[f] = a.physicsState; row.b44[f] = a.driftLifecycleB44; row.up[f] = frames[f][1];
  if (a.instantAccelerationActive && !prevInst) exceedStarts.push({ f, kmh: row.kmh[f], slide: row.slide[f], before: f > 0 ? row.kmh[f - 1] : 0 });
  prevInst = !!a.instantAccelerationActive;
  if (a.physicsState === 2 && (st0 !== 2 || a.driftLifecycleB44 > before44 + 0.005)) starts.push({ f, link: before44 > 0, left44: before44, kmh: row.kmh[f], slide: !!(a.oneSubstepDrift), key: !!a.activeDrift });
  if (base.done) { end = f + 1; break; }
}
const finished = base.done && end === n;
const share = pred => { let c = 0; for (let f = 0; f < end; f++) if (pred(f)) c++; return c / end; };
const secs = pred => share(pred) * end * FRAME;
const oldDrag = f => !row.key[f] && !row.slide[f] && row.slip[f] >= 45 && row.slip[f] <= 60 && row.kmh[f] >= 200; // what the first L1 shaping paid (state.drifting was true in a slide)
say(`${path.basename(file)}: ${end} frames, ${finished ? 'FINISHED on the last frame' : 'DID NOT FINISH on the last frame'}, ${(end * FRAME).toFixed(3)} s`);
say(`drag-slide (oneSubstepDrift) ${secs(f => row.slide[f]).toFixed(1)} s = ${(share(f => row.slide[f]) * 100).toFixed(1)}%, of it at >= 200 km/h ${(share(f => row.slide[f] && row.kmh[f] >= 200) * 100).toFixed(1)}%; key drift ${(share(f => row.key[f]) * 100).toFixed(1)}%; slip >= 45 deg ${(share(f => row.slip[f] >= 45) * 100).toFixed(1)}%; the old drag test (slip 45-60, no drift flag, >= 200 km/h) ${(share(oldDrag) * 100).toFixed(1)}%`);
const inMini = secs(f => row.state[f] === 2), inMiniSlide = secs(f => row.state[f] === 2 && row.slide[f]);
say(`mini-boost running ${inMini.toFixed(1)} s (${inMiniSlide.toFixed(1)} s of it inside a drag-slide); starts ${starts.length}: links ${starts.filter(s => s.link).length}, plain ${starts.filter(s => !s.link).length}; starts inside a drag-slide ${starts.filter(s => s.slide).length}, inside a key drift ${starts.filter(s => s.key).length}`);

// runs of starts
const runs = [];
for (const s of starts) {
  const last = runs.at(-1);
  if (last && s.f - last.last <= RUN_GAP) { last.last = s.f; last.starts++; if (s.link) last.links++; } else runs.push({ first: s.f, last: s.f, starts: 1, links: s.link ? 1 : 0, kmh0: s.kmh, slide: s.slide });
}
for (const r of runs) {
  let e = r.last; while (e < end - 1 && row.b44[e] > 0) e++;
  r.coverage = (e - r.first + 1) * FRAME; r.slideFrames = 0; for (let f = r.first; f <= e; f++) r.slideFrames += row.slide[f];
  let peak = 0; for (let f = r.first; f <= Math.min(end - 1, e + 16); f++) peak = Math.max(peak, row.kmh[f]);
  r.peak = peak; r.endFrame = e;
}
const multi = runs.filter(r => r.starts >= 2);
say(`link runs (>= 2 starts <= ${RUN_GAP} frames apart): ${multi.length}, with ${multi.reduce((s, r) => s + r.starts, 0)} starts, boost coverage ${multi.reduce((s, r) => s + r.coverage, 0).toFixed(1)} s; single starts ${runs.length - multi.length}`);

// pass 2: what a run is worth
if (!argv.includes('--no-value')) {
  const targets = new Set(multi.map(r => r.first));
  env.reset(0);
  const maxH = HORIZONS.at(-1);
  const drive = (from, variant, run) => {
    const out = [];
    let last = pos(), total = 0, restarted = 0;
    for (let k = 0; k < maxH && from + k < n && !base.done; k++) {
      const f = from + k, keys = frames[f].slice(), inRun = f >= run.first && f <= run.last + 1;
      if (variant === 'single' && inRun && f !== run.first && keys[1] === 2) keys[1] = 1;   // the taps after the first become a held throttle
      if (variant === 'none' && inRun && keys[1] === 2) keys[1] = 1;                          // no tap at all
      if (variant === 'late') {
        if (inRun && f !== run.first && keys[1] === 2) keys[1] = 1;
        if (f > run.first && f <= run.last + 8 && rt().driftLifecycleB44 > 0 && rt().driftLifecycleB44 <= 0.06) { keys[1] = 2; restarted++; }
      }
      step(keys);
      const p = pos(); total += Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]); last = p;
      if (HORIZONS.includes(k + 1)) out.push({ m: total, kmh: base.vehicle.displaySpeedKmh() });
    }
    return { out, restarted };
  };
  for (let f = 0; f < end; f++) {
    if (targets.has(f)) {
      const snap = take(), run = multi.find(r => r.first === f), result = {};
      for (const variant of ['as-is', 'single', 'none', 'late']) { restore(snap); result[variant] = drive(f, variant, run); }
      restore(snap);
      run.value = result;
    }
    step(frames[f]);
  }
}
// pass 4 (--exceed-probe): what an exceed (超越, instant acceleration) is worth. At every frame where one starts, the keys go on as they are, once as they
// are and once with the instant gauge emptied before the frame (no exceed can start from it). Reported: km/h gained in the 0.4 s after the start, and metres
// gained at 1, 2 and 3 s, so that the trainer's --low-speed-exceed-reward (metres per km/h gained above 8 in the 0.4 s) can be set from the ratio.
if (argv.includes('--exceed-probe')) {
  env.reset(0);
  const XH = [0.4, 1, 2, 3].map(s => Math.round(s / FRAME));
  const list = new Set(exceedStarts.map(e => e.f));
  const drive = (from, empty) => {
    if (empty) rt().instantGauge = 0;
    let last = pos(), total = 0;
    const out = [];
    for (let k = 0; k < XH.at(-1) && from + k < n && !base.done; k++) {
      step(frames[from + k]);
      const p = pos(); total += Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]); last = p;
      if (XH.includes(k + 1)) out.push({ m: total, kmh: base.vehicle.displaySpeedKmh() });
    }
    return out;
  };
  const rows = [];
  for (let f = 0; f < end; f++) {
    if (list.has(f)) {
      const snap = take(), a = drive(f, false);
      restore(snap);
      const b = drive(f, true);
      restore(snap);
      if (a.length === XH.length && b.length === XH.length) rows.push({ f, kmh: exceedStarts.find(e => e.f === f).before, dk: a[0].kmh - b[0].kmh, dm: a.map((o, i) => o.m - b[i].m) });
    }
    step(frames[f]);
  }
  say(`\nexceeds in the race ${exceedStarts.length} (${exceedStarts.filter(e => e.slide).length} starting inside a drag-slide); tried ${rows.length}: km/h gained in 0.4 s and metres gained at 1 / 2 / 3 s against the same keys without the exceed`);
  say('  time_s  kmh_before  dkmh_0.4s   dm_1s   dm_2s   dm_3s');
  for (const r of rows) say(`  ${(r.f * FRAME).toFixed(2).padStart(6)} ${r.kmh.toFixed(0).padStart(10)} ${r.dk.toFixed(1).padStart(10)} ${r.dm[1].toFixed(1).padStart(7)} ${r.dm[2].toFixed(1).padStart(7)} ${r.dm[3].toFixed(1).padStart(7)}`);
  const mean = f => rows.reduce((s, r) => s + f(r), 0) / Math.max(1, rows.length);
  say(`mean: ${mean(r => r.dk).toFixed(1)} km/h in 0.4 s, ${mean(r => r.dm[1]).toFixed(1)} / ${mean(r => r.dm[2]).toFixed(1)} / ${mean(r => r.dm[3]).toFixed(1)} m at 1 / 2 / 3 s; metres per km/h gained: ${(mean(r => r.dm[2]) / Math.max(0.1, mean(r => r.dk))).toFixed(2)} (2 s), ${(mean(r => r.dm[3]) / Math.max(0.1, mean(r => r.dk))).toFixed(2)} (3 s)`);
}
// pass 3 (--probe): what one tap is worth, by situation. At frames of a drag-slide (or key drift) above 200 km/h where the drift-exit window is open
// (B50 > 0), the keys go on as they are except that every other tap in the next 2 s becomes a held throttle, and the tap at this frame is made or not.
// Classes: start (no mini-boost running, no nitro), start over nitro (it ends the nitro), late (a boost is running with <= 0.06 s left), early (>= 0.3 s left).
if (argv.includes('--probe')) {
  env.reset(0);
  const PH = [0.5, 1, 2].map(s => Math.round(s / FRAME));
  const nitro = s => s === 3 || s === 4 || s === 10;
  const classes = { 'start': [], 'start over nitro': [], 'late (<= 0.06 s left)': [], 'early (>= 0.3 s left)': [] };
  const tapDrive = (from, tap) => {
    let last = pos(), total = 0, kmh = 0;
    const out = [];
    for (let k = 0; k < PH.at(-1) && from + k < n && !base.done; k++) {
      const keys = frames[from + k].slice();
      if (keys[1] === 2) keys[1] = 1;
      if (k === 0) keys[1] = tap ? 2 : 1;
      step(keys);
      const p = pos(); total += Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]); last = p;
      if (PH.includes(k + 1)) out.push({ m: total, kmh: base.vehicle.displaySpeedKmh() });
    }
    return out;
  };
  let seen = 0;
  for (let f = 0; f < end; f++) {
    const r = rt(), kmh = base.vehicle.displaySpeedKmh();
    if ((r.oneSubstepDrift || r.activeDrift) && kmh >= 200 && r.driftLifecycleB50 > 0) {
      const s = r.physicsState, b44 = r.driftLifecycleB44;
      const cls = s === 2 ? (b44 > 0 && b44 <= 0.06 ? 'late (<= 0.06 s left)' : b44 >= 0.3 ? 'early (>= 0.3 s left)' : null) : nitro(s) ? 'start over nitro' : 'start';
      if (cls && classes[cls].length < 60 && (seen++ % 3 === 0)) {
        const snap = take(), no = tapDrive(f, false);
        restore(snap);
        const yes = tapDrive(f, true);
        restore(snap);
        if (no.length === PH.length && yes.length === PH.length) classes[cls].push({ f, d: yes.map((o, i) => o.m - no[i].m), dk: yes.map((o, i) => o.kmh - no[i].kmh) });
      }
    }
    step(frames[f]);
  }
  say(`\none tap, metres gained by the tap against none, at ${PH.map(h => (h * FRAME).toFixed(1)).join(' / ')} s (mean, min, max at 1 s; n; mean km/h difference at 1 s)`);
  for (const [name, list] of Object.entries(classes)) {
    if (!list.length) { say(`${name.padEnd(24)} n=0`); continue; }
    const mean = i => list.reduce((s, c) => s + c.d[i], 0) / list.length;
    const d1 = list.map(c => c.d[1]);
    say(`${name.padEnd(24)} n=${String(list.length).padStart(2)}  ${PH.map((_, i) => mean(i).toFixed(2).padStart(6)).join(' ')} m   1 s min ${Math.min(...d1).toFixed(1)} max ${Math.max(...d1).toFixed(1)}   dkmh ${(list.reduce((s, c) => s + c.dk[1], 0) / list.length).toFixed(1)}`);
  }
}
say('\nrun  first_s  starts  links  span_s  coverage_s  in_slide_s  kmh_start  kmh_peak   metres in 1/2/3 s: as-is | single start | no start | late restart (presses)');
runs.forEach((r, i) => {
  if (r.starts < 2) return;
  const fmt = v => v ? v.out.map(o => o.m.toFixed(1)).join('/') : '-';
  const v = r.value;
  say(`${String(i).padStart(3)} ${(r.first * FRAME).toFixed(2).padStart(7)} ${String(r.starts).padStart(7)} ${String(r.links).padStart(6)} ${((r.last - r.first + 1) * FRAME).toFixed(2).padStart(6)} ${r.coverage.toFixed(2).padStart(10)} ${(r.slideFrames * FRAME).toFixed(2).padStart(10)} ${r.kmh0.toFixed(0).padStart(9)} ${r.peak.toFixed(0).padStart(9)}   ${v ? `${fmt(v['as-is'])} | ${fmt(v.single)} | ${fmt(v.none)} | ${fmt(v.late)} (${v.late.restarted})` : ''}`);
});
const full = multi.filter(r => r.value && ['as-is', 'single', 'none', 'late'].every(v => r.value[v].out.length === HORIZONS.length)); // runs with the whole 3 s ahead of them
if (full.length) {
  const gain = (a, b, k) => full.reduce((s, r) => s + (r.value[a].out[k].m - r.value[b].out[k].m), 0);
  say(`\nsum over ${full.length} runs, metres gained by the keys as they are against: single start ${HORIZONS.map((_, k) => gain('as-is', 'single', k).toFixed(1)).join('/')}, no start ${HORIZONS.map((_, k) => gain('as-is', 'none', k).toFixed(1)).join('/')}, late restart ${HORIZONS.map((_, k) => gain('as-is', 'late', k).toFixed(1)).join('/')} (1/2/3 s)`);
  const cover = full.reduce((s, r) => s + r.coverage, 0), extra = full.reduce((s, r) => s + r.coverage - 0.484, 0);
  say(`coverage of these runs ${cover.toFixed(1)} s, of it beyond the first boost ${extra.toFixed(1)} s: per second beyond the first (1 s / 2 s horizon) vs single ${(gain('as-is', 'single', 0) / extra).toFixed(2)} / ${(gain('as-is', 'single', 1) / extra).toFixed(2)} m, vs none per second of coverage ${(gain('as-is', 'none', 0) / cover).toFixed(2)} / ${(gain('as-is', 'none', 1) / cover).toFixed(2)} m`);
}
if (opt('json', null)) fs.writeFileSync(opt('json'), JSON.stringify({ file, finished, frames: end, slideShare: share(f => row.slide[f]), keyShare: share(f => row.key[f]), oldDragShare: share(oldDrag), starts, runs, exceedStarts }, null, 1));
