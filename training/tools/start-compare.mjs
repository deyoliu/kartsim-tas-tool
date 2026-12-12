// Start comparison on desert (owner 2026-12-07): every two-swing template with its re-press searched (start-repress.mjs), against the own
// starts of the best races, each with the route after the start searched to checkpoint gate --gate. Runs at below-normal priority.
//   own start: the key file, then a checkpoint pass from GO to the gate (lookahead 1, --seconds per segment, swing on).
//   template: the template, then the hand-off AI (start-seed.mjs: best of argmax + 6 draws that replays from GO), then the same pass but
//   only from gate 1 on (--from: the template's keys, its re-press included, are never modified by the search; its timing was searched by
//   start-repress.mjs).
// Each pass is read on its stitched keys after the last window (stretchInputs). Writes <dir>/summary.json and a table to <dir>/compare.log;
// the best swing start's stretch to the gate, then the AI to the finish, verified from GO, is <dir>/final-<name>.frames.json.
//   cd <TAS repo> && bin/node.exe --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/start-compare.mjs
//       --own own-115856=runs/demo/kt-desert-115856.frames.json,own-114752=runs/start-compare/best-114752.frames.json [--names a,b] [--seconds 60] [--workers 2]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); // children inherit it
const { values: a } = parseArgs({ options: {
  dir: { type: 'string', default: 'runs/start-compare' }, own: { type: 'string', default: '' }, names: { type: 'string' },
  seconds: { type: 'string', default: '60' }, workers: { type: 'string', default: '2' }, gate: { type: 'string', default: '4' },
  policy: { type: 'string', default: 'runs/ai/desert_R01.kt-116480.policy.json' },
} });
const dir = a.dir, K = Number(a.gate);
fs.mkdirSync(dir, { recursive: true });
const say = line => fs.appendFileSync(`${dir}/compare.log`, `${new Date().toISOString()} ${line}\n`);
const ppo = path.dirname(fileURLToPath(import.meta.url));
const node = args => spawnSync(process.execPath, ['--import', './external/KartSim/kart-ai-lab/src/bootstrap.mjs', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
const lastLine = r => (r.stdout ?? '').trim().split('\n').pop() ?? '';
const cuts = file => JSON.parse(lastLine(node([path.join(ppo, 'key-cuts.mjs'), file, '--tas', '.'])));
const S = f => (f * 0.016).toFixed(3);
say(`start: pid ${process.pid}, seconds ${a.seconds}, workers ${a.workers}, gate ${K}`);

// 1. the templates with the re-press searched
const tfile = `${dir}/templates.json`;
const rep = node([path.join(ppo, 'start-repress.mjs'), '--policy', a.policy, '--out', tfile, ...(a.names ? ['--names', a.names] : [])]);
fs.writeFileSync(`${dir}/repress.log`, rep.stdout + rep.stderr);
say(`start-repress: ${lastLine(rep)}`);
const templates = fs.existsSync(tfile) ? JSON.parse(fs.readFileSync(tfile, 'utf8')).templates : [];

// 2. seeds
const seeds = a.own.split(',').filter(Boolean).map(x => { const [name, keys] = x.split('='); return { name, keys, kind: 'own' }; });
for (const t of templates) {
  const file = `${dir}/seed-${t.name}.frames.json`;
  const line = lastLine(node([path.join(ppo, 'start-seed.mjs'), '--templates', tfile, '--template', t.name, '--policy', a.policy, '--out', file]));
  say(`seed ${t.name}: ${line}`);
  if (fs.existsSync(file) && !line.includes('"error"')) seeds.push({ name: t.name, keys: file, kind: 'swing', repress: t.repress, templateFrames: t.frames });
}

// 3. the pass per seed
const rows = [];
for (const s of seeds) {
  const before = cuts(s.keys);
  const from = s.kind === 'swing' ? before.gates[0].frame : null;
  const out = `${dir}/pass-${s.name}`;
  const log = fs.openSync(`${out}.log`, 'w');
  spawnSync(process.execPath, ['--import', './external/KartSim/kart-ai-lab/src/bootstrap.mjs', 'tools/tas-segment-pass.mjs', '--inputs', s.keys, '--out', `${out}.json`,
    '--workers', a.workers, '--nitro', '0.5', '--to-gate', String(K), '--lookahead', '1', '--seconds', a.seconds, '--swing', 'true', '--seed', '1', '--policy', a.policy,
    ...(from !== null ? ['--from', String(from)] : [])], { stdio: ['ignore', log, log], windowsHide: true });
  fs.closeSync(log);
  let stretch = null, finish = null;
  try { const p = JSON.parse(fs.readFileSync(`${out}.json`, 'utf8')).results[0]; finish = p.finishFrame; if (p.stretchInputs) { stretch = `${dir}/stretch-${s.name}.frames.json`; fs.writeFileSync(stretch, JSON.stringify(p.stretchInputs)); } } catch (e) { say(`pass ${s.name}: ${e.message}`); }
  const after = stretch ? cuts(stretch) : before; // no window kept: the seed itself
  const keys = JSON.parse(fs.readFileSync(stretch ?? s.keys, 'utf8'));
  const g = after.gates.slice(0, K);
  const row = { name: s.name, kind: s.kind, from, passFinish: finish, seedGates: before.gates.slice(0, K), gates: g, file: stretch ?? s.keys,
    repress: s.repress ?? null, repressKept: s.repress == null ? null : keys[s.repress]?.[1] === 2,
    score: g[K - 1] ? g[K - 1].frame * 0.016 - 0.5 * g[K - 1].nitro : Infinity };
  rows.push(row);
  say(`${s.name}: gates ${g.map(x => `${S(x.frame)}/n${x.nitro}`).join(' ')} (seed gate ${K} ${before.gates[K - 1] ? S(before.gates[K - 1].frame) : '-'}), score ${row.score.toFixed(3)}${row.repress !== null ? `, re-press ${row.repress} kept ${row.repressKept}` : ''}`);
  fs.writeFileSync(`${dir}/summary.json`, JSON.stringify(rows, null, 1));
}

// 4. the best swing start (by the gate time), its stretch then the AI to the finish, verified from GO
const best = rows.filter(r => r.kind === 'swing' && r.gates[K - 1]).sort((x, y) => x.gates[K - 1].frame - y.gates[K - 1].frame || y.gates[K - 1].nitro - x.gates[K - 1].nitro)[0];
if (best) {
  const line = lastLine(node([path.join(ppo, 'start-seed.mjs'), '--keys', best.file, '--until', String(best.gates[K - 1].frame), '--policy', a.policy, '--out', `${dir}/final-${best.name}.frames.json`]));
  say(`final ${best.name}: ${line}`);
}
say('table (gate s / slots+gauge):');
for (const r of rows) say(`  ${r.name.padEnd(20)} ${r.gates.map(x => `${S(x.frame)} n${x.nitro}`).join(' | ')}  score ${r.score.toFixed(3)}`);
say('done');
