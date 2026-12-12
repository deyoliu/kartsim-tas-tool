// Two-swing start templates with the up re-press between the swings searched (owner 2026-12-07: the desert human record fires a small
// boost between swing 1 and swing 2, about 2.1 s, 202 -> 233 km/h). For each template of the TAS repo's tools/tas-start-templates.json:
// swing 1 and swing 2 are the first two drift-key runs of >= 10 frames; the template's own re-presses before swing 2 are removed and one
// re-press is tried on every frame from 6 before the end of swing 1 to 12 after the start of swing 2 (and none, as a reference). A candidate
// counts only if the re-press fires a small boost (physics state 2 within 3 frames) and the template's nitro still fires. The hand-off AI
// (argmax + --drives - 1 draws) drives on to checkpoint gate --gate; score = mean of (crossing s - --nitro x (slots + gauge)) there.
// Writes the templates with the best firing re-press to --out, named --prefix-1..N in score order, the derivation in `source`.
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/start-repress.mjs
//       [--names a,b] [--policy runs/ai/desert_R01.kt-116480.policy.json] [--gate 2] [--drives 3] --out runs/start-compare/templates.json
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`);
const { values: a } = parseArgs({ options: {
  tas: { type: 'string', default: '.' }, templates: { type: 'string', default: 'tools/tas-start-templates.json' }, names: { type: 'string' },
  policy: { type: 'string', default: 'runs/ai/desert_R01.kt-116480.policy.json' }, gate: { type: 'string', default: '2' }, drives: { type: 'string', default: '3' },
  nitro: { type: 'string', default: '0.5' }, prefix: { type: 'string', default: 'desert-two-swing' }, out: { type: 'string' },
} });
const load = name => import(pathToFileURL(path.resolve(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');
const { loadPolicy, drive } = await load('tas-ai-driver.mjs');

const all = JSON.parse(fs.readFileSync(path.resolve(a.tas, a.templates), 'utf8')).templates;
const chosen = all.filter(t => t.track === 'desert_R01' && (!a.names || a.names.split(',').includes(t.name)));
const policy = loadPolicy(path.resolve(a.tas, a.policy)), G = Number(a.gate) - 1, NITRO = Number(a.nitro), DRIVES = Number(a.drives);
const nitroOn = st => st === 3 || st === 4 || st === 10;

/** Drift-key runs of >= 10 frames: [start, end) */
function swings(keys) {
  const runs = [];
  for (let f = 0, s = -1; f <= keys.length; f++) {
    const on = f < keys.length && keys[f][2] === 1;
    if (on && s < 0) s = f;
    if (!on && s >= 0) { if (f - s >= 10) runs.push([s, f]); s = -1; }
  }
  return runs;
}

const results = [];
for (const t of chosen) {
  const base = validateInputs(t.keys), L = base.length;
  const [sw1, sw2] = swings(base);
  if (!sw2) { out(`${t.name}: fewer than two swings, skipped`); continue; }
  const s = await TasSession.create({ track: t.track, vehicle: t.vehicle, laps: 2, inputs: base, snapEvery: 16 });
  const gates = trackMap(s.race.world).checkpoints.gates;
  const cuts = () => checkpointCuts({ cols: s.cols, next: routeNext(s.race.world), finishFrame: s.finishFrame, simulated: s.simulated }, gates);
  /** keys with the re-presses before swing 2 removed and one at `at` (null: none) */
  const variant = at => base.map((f, i) => { const g = f.slice(); if (i < sw2[0] + 13 && g[1] === 2) g[1] = 1; if (i === at) g[1] = 2; return g; });
  const own = base.findIndex((f, i) => f[1] === 2 && i < sw2[0] + 13);
  function evaluate(at) {
    const prefix = variant(at);
    s.setInputs([...prefix, ...Array.from({ length: 60 }, () => [0, 1, 0, 0, 0, 0])]);
    const c = s.cols;
    const fired = at === null ? null : [1, 2, 3].some(k => c.state[at + k] === 2 && c.state[at] !== 2);
    let nitroAt = -1; for (let f = L - 1; f < L + 6 && nitroAt < 0; f++) if (nitroOn(c.state[f])) nitroAt = f;
    const win = at === null ? null : c.exitWin[at];
    const runs = [null, ...Array.from({ length: DRIVES - 1 }, (_, i) => i + 101)].map(sample => {
      s.setInputs(prefix);
      let snap = 0; for (const f of s.snaps.keys()) if (f <= L && f > snap) snap = f;
      s.race.restore(s.snaps.get(snap));
      for (let f = snap; f < L; f++) s.race.step(prefix[f]);
      const r = drive(s.race, policy, 1100, sample);
      s.setInputs([...prefix, ...r.keys]);
      const all = cuts(), cut = all[G];
      const score = cut && !s.firstIllegal ? cut.frame * FRAME_S - NITRO * (s.cols.slots[cut.frame] + s.cols.gauge[cut.frame]) : Infinity;
      return { score, gate: cut?.frame ?? null, gate1: all[0]?.frame ?? null, nitro: cut ? s.cols.slots[cut.frame] + s.cols.gauge[cut.frame] : null, walls: s.cols.collisions[Math.min(s.simulated, cut?.frame ?? s.simulated)] };
    });
    return { at, fired, win, nitroAt, keys: prefix, score: runs.reduce((n, r) => n + r.score, 0) / runs.length, argmax: runs[0], walls: Math.max(...runs.map(r => r.walls)) };
  }
  const rows = [evaluate(null)];
  for (let at = sw1[1] - 6; at <= Math.min(sw2[0] + 12, L - 2); at++) rows.push(evaluate(at));
  const ref = rows[0];
  out(`${t.name}: swing 1 ${sw1[0]}-${sw1[1]}, swing 2 ${sw2[0]}-${sw2[1]}, own re-press ${own}, nitro pressed ${L - 1}; no re-press: score ${ref.score.toFixed(3)}, gate ${a.gate} ${(ref.argmax.gate * FRAME_S).toFixed(3)}`);
  for (const r of rows.slice(1)) out(`  re-press ${r.at} (${(r.at * FRAME_S).toFixed(3)} s${r.at === own ? ', own' : ''}): window ${r.win}, fired ${r.fired}, nitro ${r.nitroAt}, score ${r.score.toFixed(3)} (${(r.score - ref.score >= 0 ? '+' : '') + (r.score - ref.score).toFixed(3)}), argmax gate ${a.gate} ${r.argmax.gate === null ? 'n/a' : (r.argmax.gate * FRAME_S).toFixed(3)} n${r.argmax.nitro?.toFixed(2)}, walls ${r.walls}`);
  const ok = rows.slice(1).filter(r => r.fired && r.nitroAt >= 0 && Number.isFinite(r.score)).sort((x, y) => x.score - y.score);
  if (!ok.length) { out(`  ${t.name}: no re-press fires a small boost with the nitro still firing`); continue; }
  const b = ok[0];
  out(`  best: re-press ${b.at} (${(b.at * FRAME_S).toFixed(3)} s), score ${b.score.toFixed(3)} (no re-press ${ref.score.toFixed(3)}, own ${rows.find(r => r.at === own)?.score.toFixed(3) ?? 'n/a'})`);
  results.push({ from: t, best: b, swing1: sw1, swing2: sw2 });
}
results.sort((x, y) => x.best.score - y.best.score);
const templates = results.map((r, i) => {
  const dir = r.best.keys[r.swing1[0]][0] === 1 ? 'left then right' : 'right then left';
  return { name: `${a.prefix}-${i + 1}`, track: r.from.track, vehicle: r.from.vehicle,
    source: `${r.from.source} [was ${r.from.name}, ${r.from.search}; ${dir}; PPO tools/start-repress.mjs moved the up re-press between the swings to frame ${r.best.at} (${(r.best.at * FRAME_S).toFixed(3)} s), small boost fired, scored ${r.best.score.toFixed(3)} at gate ${a.gate} with ${path.basename(a.policy)} driving on]`,
    repress: r.best.at, frames: r.best.keys.length, keys: r.best.keys };
});
if (a.out) { fs.mkdirSync(path.dirname(a.out), { recursive: true }); fs.writeFileSync(a.out, JSON.stringify({ templates })); }
out(JSON.stringify(templates.map(t => ({ name: t.name, repress: t.repress, frames: t.frames }))));
