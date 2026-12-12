// Link-boost scan (link噴, 連噴). DEFINITION (owner 2026-12-07, confirmed on ACRL 1:32.320): a link is a mini-boost (state 2) restarted
// WHILE the previous one is still running (driftLifecycleB44 > 0 at the press), so the two boosts merge into one. Ordinary mini-boosts
// that follow each other 0.5 s apart (the previous one has ended) are NOT links. A boost started over a running nitro is its own count
// (over nitro); the rest are isolated boosts. Per corner it also prints how many boosts follow each other within 0.7 s (chain, not a link).
//
// Pure key-file part (always): drift episodes (shift held with a steer key), re-presses of up (value 2),
// up release->press pairs. Telemetry part (default): replays the file with tools/race-core.mjs (env.step path,
// no snapshots) and reads the game's own windows per frame: driftLifecycleB50 (drift-exit window, 0.5 s),
// driftLifecycleB44 (running small-boost timer, jumps to 0.5 s on every boost start), physicsState (2 = small boost),
// activeDrift / oneSubstepDrift (drag-slide), display speed.
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/link-scan.mjs <frames.json> [--track desert_R01] [--vehicle 1587] [--laps 2] [--no-telemetry] [--json out.json] [--gap 1.0] [--straight 3.0]
//
// A frame is [steer(left|right<<1), up, shift, ctrl, charger, down]; 0 released, 1 held, 2 re-pressed (see tools/tas-text.mjs).
// "boost" = the small boost (state 2) started or restarted. A corner = a cluster of drift / drag-slide / window frames,
// merged when closer than --gap seconds. A chain = boosts of one corner that follow each other within 0.7 s.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i < 0 ? def : argv[i + 1]; };
const flag = name => argv.includes(`--${name}`);
const file = argv[0];
if (!file) throw new Error('usage: link-scan.mjs <frames.json> [--track T] [--vehicle V] [--laps N] [--no-telemetry] [--json out] [--gap s] [--straight s]');
const say = line => process.stdout.write(`${line}\n`);
const FRAME = 0.016;
const GAP = Math.round(Number(opt('gap', 1.0)) / FRAME);
const STRAIGHT = Number(opt('straight', 3.0));

const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const frames = (Array.isArray(raw) ? raw : raw.frames).map(f => { const g = f.slice(0, 6); while (g.length < 6) g.push(0); return g; });
const n = frames.length;
const left = f => frames[f][0] & 1, right = f => (frames[f][0] >> 1) & 1;
const up = f => frames[f][1], shift = f => frames[f][2], ctrl = f => frames[f][3];

// ---- key-only part: drift episodes (shift + a steer key pressed together start a drift) and re-presses
const episodes = [];
for (let f = 0, start = -1; f <= n; f++) {
  const on = f < n && shift(f) >= 1 && frames[f][0] !== 0;
  if (on && start < 0) start = f;
  if (!on && start >= 0) { episodes.push({ start, end: f }); start = -1; }
}
const represses = [];
for (let f = 0; f < n; f++) if (up(f) === 2) represses.push(f);
const releases = []; // up released for >= 1 frame, then pressed again (a 16 ms+ throttle loss; the re-press has none)
for (let f = 1; f < n; f++) if (up(f - 1) >= 1 && up(f) === 0) { let g = f; while (g < n && up(g) === 0) g++; if (g < n) releases.push({ at: f, frames: g - f }); }
const keyStats = { frames: n, driftEpisodes: episodes.length, repressUp: represses.length, upReleaseThenPress: releases.length,
  repressWithinHalfSecondAfterDriftEnd: represses.filter(r => episodes.some(e => r >= e.end && r - e.end <= 31)).length,
  repressOutsideAnyDriftEnd: represses.filter(r => !episodes.some(e => r >= e.end && r - e.end <= 31)).length };
say(`keys: ${JSON.stringify(keyStats)}`);

if (flag('no-telemetry')) process.exit(0);

// ---- telemetry part
const here = path.dirname(fileURLToPath(import.meta.url));
const { openRace } = await import(pathToFileURL(path.join(here, '../../tools/race-core.mjs')).href);
const race = await openRace({ track: opt('track', raw.track ?? 'desert_R01'), vehicle: Number(opt('vehicle', raw.vehicle ?? 1587)), laps: Number(opt('laps', 2)) });
const { base, env, step } = race;
const rows = { kmh: new Float32Array(n + 1), state: new Uint8Array(n + 1), b50: new Float32Array(n + 1), b44: new Float32Array(n + 1),
  active: new Uint8Array(n + 1), slide: new Uint8Array(n + 1), crash: new Uint16Array(n + 1), prog: new Float32Array(n + 1), rem: new Float32Array(n + 1) };
const rec = f => {
  const v = base.vehicle, rt = v.runtime;
  rows.kmh[f] = v.displaySpeedKmh(); rows.state[f] = rt.physicsState; rows.b50[f] = rt.driftLifecycleB50; rows.b44[f] = rt.driftLifecycleB44;
  rows.active[f] = rt.activeDrift ? 1 : 0; rows.slide[f] = rt.oneSubstepDrift ? 1 : 0; rows.crash[f] = rt.resultCrashCount; rows.prog[f] = base.courseProgress(); rows.rem[f] = rt.stateRemainingMs;
};
env.reset(0); rec(0);
let end = n;
for (let f = 0; f < n; f++) { step(frames[f]); rec(f + 1); if (base.done) { end = f + 1; break; } }
// the keys replay as the race they were made in only if the replay finishes on the file's last frame
const finished = base.done && end === n;
say(`replay: ${end}/${n} frames, ${finished ? 'FINISHED on the last frame' : 'DID NOT FINISH on the last frame (the keys do not replay as the race they came from)'}, ${(end * FRAME).toFixed(3)} s, collisions ${rows.crash[end]}`);

// boost starts: b44 rises (a boost started or restarted); window opens: b50 0 -> >0
const boosts = [], opens = [];
for (let f = 1; f <= end; f++) {
  if (rows.b44[f] > rows.b44[f - 1] + 1e-6) {
    // link: B44 was still running when it was restarted; over nitro: a nitro (state 3, 4, 10) was running; else isolated ('none')
    const link = rows.b44[f - 1] > 0, nitro = !link && [3, 4, 10].includes(rows.state[f - 1]);
    boosts.push({ f, t: +(f * FRAME).toFixed(3), over: link ? 'boost' : nitro ? 'nitro' : 'none', kind: link ? 'link' : nitro ? 'over-nitro' : 'isolated',
      left44: +rows.b44[f - 1].toFixed(3), nitroLeftMs: nitro ? Math.round(rows.rem[f - 1]) : null, kmh: rows.kmh[f] });
  }
  if (rows.b50[f] > 0 && !(rows.b50[f - 1] > 0)) opens.push(f);
}
const used = opens.filter(o => { let g = o; while (g <= end && rows.b50[g] > 0) g++; return boosts.some(b => b.f === g || b.f === g - 1); });
// why did a window expire unused: up was held the whole time (no key edge, a re-press would have fired it), up was released but not pressed again in time, or the nitro was running (a boost would replace it)
const winEnd = o => { let g = o; while (g <= end && rows.b50[g] > 0) g++; return g; };
const unused = opens.filter(o => !used.includes(o)).map(o => {
  const g = winEnd(o), seg = frames.slice(Math.max(0, o - 1), Math.min(n, g));
  const edge = seg.some(fr => fr[1] !== 1);
  return { f: o, len: g - o, nitro: [3, 4, 10].includes(rows.state[o]), cause: edge ? 'released-not-repressed-in-time' : 'up-held-no-edge' };
});
const byCause = {}; for (const u of unused) byCause[u.cause] = (byCause[u.cause] ?? 0) + 1;
say(`unused windows: ${JSON.stringify(byCause)}; with nitro running at open ${unused.filter(u => u.nitro).length}; shorter than 4 frames ${unused.filter(u => u.len < 4).length}`);
const links = boosts.filter(b => b.kind === 'link'), overNitro = boosts.filter(b => b.kind === 'over-nitro'), isolated = boosts.filter(b => b.kind === 'isolated');
say(`windows opened ${opens.length}, used ${used.length}, expired unused ${opens.length - used.length}; boosts ${boosts.length}: LINKS (restart of a running boost) ${links.length}, over nitro ${overNitro.length}, isolated ${isolated.length}`);
if (links.length) say(`links at: ${links.map(b => `${b.t}s (${(b.left44 * 1000).toFixed(0)} ms left)`).join(', ')}`);
if (overNitro.length) say(`over nitro at: ${overNitro.map(b => `${b.t}s (${b.nitroLeftMs} ms left)`).join(', ')}`);

// corners: clusters of drift / slide / window / boost frames
const mark = new Uint8Array(end + 1);
for (let f = 0; f <= end; f++) mark[f] = rows.active[f] || rows.slide[f] || rows.b50[f] > 0 ? 1 : 0;
const corners = [];
for (let f = 0, cur = null; f <= end; f++) {
  if (mark[f]) { if (!cur) cur = { start: f, last: f }; else if (f - cur.last > GAP) { corners.push(cur); cur = { start: f, last: f }; } else cur.last = f; }
  if (f === end && cur) corners.push(cur);
}
const out = corners.map((c, i) => {
  const lo = c.start, hi = c.last + 1; // [lo, hi): first drift frame .. window closes
  const cb = boosts.filter(b => b.f >= lo && b.f <= hi + 40);
  let chain = 0, best = 0;
  cb.forEach((b, k) => { chain = k && b.f - cb[k - 1].f <= 44 ? chain + 1 : 1; best = Math.max(best, chain); });
  const dEp = episodes.filter(e => e.start >= lo - 2 && e.start <= hi).length;
  const next = corners[i + 1] ? (corners[i + 1].start - hi) * FRAME : null;
  const exit = Math.min(end, hi + 40);
  const vmin = Math.min(...rows.kmh.subarray(lo, hi + 1));
  const o = { n: i + 1, t: +(lo * FRAME).toFixed(2), dur: +((hi - lo) * FRAME).toFixed(2), prog: +rows.prog[lo].toFixed(0), episodes: dEp, windows: opens.filter(w => w >= lo && w <= hi).length,
    boosts: cb.length, links: cb.filter(b => b.kind === 'link').length, chain: best, overNitro: cb.filter(b => b.kind === 'over-nitro').length, vEnter: +rows.kmh[lo].toFixed(0), vMin: +vmin.toFixed(0), vExit: +rows.kmh[exit].toFixed(0),
    vPlus2s: +rows.kmh[Math.min(end, exit + 125)].toFixed(0), nextCornerIn: next === null ? null : +next.toFixed(1), crashes: rows.crash[hi] - rows.crash[lo] };
  o.miss = next !== null && next >= STRAIGHT && o.boosts <= 1 ? 'straight-after, no chain' : '';
  return o;
});
say('corner:  t(s) dur  episodes windows boosts chain(not link) overNitro links | v_in v_min v_out v_out+2s | straight_after_s crashes  flag');
for (const o of out) say(`${String(o.n).padStart(3)} ${String(o.t).padStart(7)} ${String(o.dur).padStart(5)} ${String(o.episodes).padStart(5)} ${String(o.windows).padStart(6)} ${String(o.boosts).padStart(6)} ${String(o.chain).padStart(5)} ${String(o.overNitro).padStart(5)} ${String(o.links).padStart(5)} | ${String(o.vEnter).padStart(4)} ${String(o.vMin).padStart(4)} ${String(o.vExit).padStart(4)} ${String(o.vPlus2s).padStart(4)} | ${String(o.nextCornerIn ?? '-').padStart(5)} ${o.crashes} ${o.miss}`);
const hist = {}; for (const o of out) hist[o.chain] = (hist[o.chain] ?? 0) + 1;
say(`corners ${out.length}; chain-length histogram ${JSON.stringify(hist)} (boosts <= 0.7 s apart, not links); corners with a link ${out.filter(o => o.links > 0).length}; flagged ${out.filter(o => o.miss).length}`);
if (opt('json', null)) fs.writeFileSync(opt('json'), JSON.stringify({ file, keyStats, finishFrame: end, finished, collisions: rows.crash[end], windows: opens.length, used: used.length, links: links.length, overNitro: overNitro.length, isolated: isolated.length, boosts, corners: out }, null, 1));
