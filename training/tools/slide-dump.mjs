// Frame-by-frame dump of a key file between two race times, for looking at a drag-slide (拖飄) and the boosts around it.
// Per frame (after the step): keys [steer, up, shift, ctrl, charger, down], speed, slip angle (degrees between where the kart points and where it
// moves: atan2(|right speed|, |forward speed|), the TAS telemetry's `slip`), activeDrift (D = the key-held drift, a slide-drag S = oneSubstepDrift),
// physics state (before -> after; 1 plain, 2 mini-boost, 3/4/10 nitro), the boost time left, the drift-exit window B50, the running mini-boost
// timer B44, the instant-acceleration (exceed, 超越) flag and gauge. Then a summary of the stretch: seconds in a drag-slide, the boosts and
// how each one started (a link restarts while B44 > 0).
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/slide-dump.mjs <frames.json> --from 66 --to 72 [--track desert_R01] [--vehicle 1587] [--laps 2] [--quiet]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i < 0 ? def : argv[i + 1]; };
const file = argv[0], FRAME = 0.016, say = line => process.stdout.write(`${line}\n`);
const from = Math.round(Number(opt('from', 0)) / FRAME), to = Math.round(Number(opt('to', 1e9)) / FRAME);
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const frames = (Array.isArray(raw) ? raw : raw.frames).map(f => { const g = f.slice(0, 6); while (g.length < 6) g.push(0); return g; });
const here = path.dirname(fileURLToPath(import.meta.url));
const { openRace } = await import(pathToFileURL(path.join(here, '../../tools/race-core.mjs')).href);
const race = await openRace({ track: opt('track', 'desert_R01'), vehicle: Number(opt('vehicle', 1587)), laps: Number(opt('laps', 2)) });
const { base, env, step } = race;
env.reset(0);
const rows = [];
for (let f = 0; f < frames.length && f < to && !base.done; f++) {
  const v = base.vehicle, rt = v.runtime, st0 = rt.physicsState, b44before = rt.driftLifecycleB44;
  step(frames[f]);
  rows.push({ f, keys: frames[f].join(''), st0, st1: rt.physicsState, left: rt.stateRemainingMs, b50: rt.driftLifecycleB50, b44: rt.driftLifecycleB44, b44before,
    act: rt.activeDrift ? 1 : 0, slide: rt.oneSubstepDrift ? 1 : 0, inst: rt.instantAccelerationActive ? 1 : 0, instGauge: rt.instantGauge, kmh: v.displaySpeedKmh(),
    slip: Math.atan2(Math.abs(rt.localRightSpeed), Math.abs(rt.localForwardSpeed)) * 180 / Math.PI, crash: rt.resultCrashCount });
}
const window = rows.slice(from, to);
if (!argv.includes('--quiet')) {
  say('frame  time  keys(steer up shift ctrl chg down)  kmh  slip  drift  state   left_ms  B50    B44   exceed(gauge)  crash');
  for (const r of window) say(`${String(r.f).padStart(5)} ${(r.f * FRAME).toFixed(3)}  ${r.keys}  ${r.kmh.toFixed(0).padStart(4)}  ${r.slip.toFixed(0).padStart(3)}  ${r.act ? 'D' : r.slide ? 'S' : '-'}  ${r.st0}->${r.st1}  ${r.left.toFixed(0).padStart(7)}  ${r.b50.toFixed(3)}  ${r.b44.toFixed(3)}  ${r.inst}(${r.instGauge.toFixed(0)})  ${r.crash}`);
}
// summary of the stretch
const starts = [];
for (const r of window) if (r.st1 === 2 && (r.st0 !== 2 || r.b44 > r.b44before + 0.005)) starts.push({ f: r.f, link: r.b44before > 0, left44: r.b44before, kmh: r.kmh, slide: r.act || r.slide });
const sum = predicate => window.filter(predicate).length * FRAME;
say(`\nstretch ${(from * FRAME).toFixed(2)}-${(Math.min(to, rows.length) * FRAME).toFixed(2)} s: speed ${Math.min(...window.map(r => r.kmh)).toFixed(0)}..${Math.max(...window.map(r => r.kmh)).toFixed(0)} km/h`);
say(`  key drift (activeDrift) ${sum(r => r.act).toFixed(2)} s, drag-slide (oneSubstepDrift) ${sum(r => r.slide).toFixed(2)} s, slip 45-60 deg ${sum(r => r.slip >= 45 && r.slip <= 60).toFixed(2)} s, in a mini-boost ${sum(r => r.st1 === 2).toFixed(2)} s, in nitro ${sum(r => [3, 4, 10].includes(r.st1)).toFixed(2)} s, exceed ${sum(r => r.inst).toFixed(2)} s`);
say(`  mini-boost starts ${starts.length}: ${starts.map(s => `${(s.f * FRAME).toFixed(2)}s ${s.link ? `LINK(B44 ${s.left44.toFixed(2)})` : 'plain'} ${s.kmh.toFixed(0)}km/h${s.slide ? ' in drift' : ''}`).join(', ')}`);
