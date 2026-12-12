// Restart the TAS repo's kt brute-force chain after its process is gone (tools/bruteforce-pause.ps1 -Resume resumes it in place and
// is the normal way). Same passes as runs/seg-pass/chain-kt.mjs, but the first pass starts from the fastest keys found so far:
// the shortest of runs/seg-pass/kt-*.frames.json and runs/demo/kt-desert-*.frames.json, not from the sweep's best.
// Run on the secondary from the TAS repo root:  node <ppo>/tools/bruteforce-resume-kt.mjs <seed...>   (log: runs/seg-pass/chain-kt.log)
//   [--start-gate 4] [--start-seconds 90: per checkpoint segment of the start step] [--workers 8] [--only-start: stop after the start step]
//   [--dir runs/seg-pass: where the log and the step results go; a trial elsewhere leaves the chain's folder alone] [--start-templates a,b: only these]
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const { values: opt, positionals: seeds } = parseArgs({ allowPositionals: true, options: {
  'start-gate': { type: 'string', default: '4' }, 'start-seconds': { type: 'string', default: '90' }, workers: { type: 'string', default: '8' },
  'only-start': { type: 'boolean', default: false }, dir: { type: 'string', default: 'runs/seg-pass' },
  'start-templates': { type: 'string' }, // comma list of template names (default: every template of the track)
  'skip-own': { type: 'boolean', default: false }, // a trial that already measured the best keys' own start
} });
const dir = opt.dir;
fs.mkdirSync(dir, { recursive: true });
const log = `${dir}/chain-kt.log`;
const say = line => fs.appendFileSync(log, `${new Date().toISOString()} ${line}\n`);
// A pass that finished while the chain was paused or gone has its result only in kt-<seed>.json (the chain turns it into frames after
// reading it): do the same here, with the chain's own test (shorter than its start, verified).
// (not with --only-start: a trial must not write into the parked chain's folder)
if (!opt['only-start']) for (const f of fs.readdirSync('runs/seg-pass').filter(f => /^kt-\d+\.json$/.test(f))) {
  const frames = `runs/seg-pass/${f.replace('.json', '.frames.json')}`;
  if (fs.existsSync(frames)) continue;
  try {
    const p = JSON.parse(fs.readFileSync(`runs/seg-pass/${f}`, 'utf8')), x = p.results[0];
    if (x.finishFrame && x.finishFrame < p.start && x.verify) { fs.writeFileSync(frames, JSON.stringify(x.inputs)); say(`resume: recovered ${frames} (finish ${x.finishFrame})`); }
  } catch { /* an unfinished pass has no json */ }
}
const candidates = [...fs.readdirSync('runs/seg-pass').filter(f => /^kt-(\d+|step-.*)\.frames\.json$/.test(f)).map(f => `runs/seg-pass/${f}`),
  ...fs.readdirSync('runs/demo').filter(f => /^kt-desert-\d+\.frames\.json$/.test(f)).map(f => `runs/demo/${f}`)];
const length = f => JSON.parse(fs.readFileSync(f, 'utf8')).length;
let best = candidates.map(f => [f, length(f)]).sort((a, b) => a[1] - b[1])[0][0];
say(`resume: start keys ${best}: ${length(best)} frames (${(length(best) * 0.016).toFixed(3)} s)`);

// ---- the start first, then the wall corners (owner 2026-12-07; docs/kt-repress.md, "Start of the race" and "Stage LS").
// Both steps run the JS pass (tools/tas-segment-pass.mjs: same candidates as the Rust pass for a seed, about 8x fewer per second, which is plenty for two or three segments), so they work
// with the segment-pass.exe that is there. A step's result counts when it finishes sooner than its keys and the pass's own replay verified it, as for the chain's passes.
const WALL_FREE = '90-100,119-126'; // desert corners A (hits at sections 91, 98) and B (122): route sections where a candidate may not touch a wall
const bootstrap = './external/KartSim/kart-ai-lab/src/bootstrap.mjs';
const ppoTools = path.dirname(fileURLToPath(import.meta.url));
const runNode = args => spawnSync(process.execPath, ['--import', bootstrap, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
const cutsOf = keys => JSON.parse(runNode([path.join(ppoTools, 'key-cuts.mjs'), keys, '--tas', '.', '--sections', WALL_FREE]).stdout.trim().split('\n').pop());
function step(tag, keys, args) {
  const out = `${dir}/kt-step-${tag}`;
  const log = fs.openSync(`${out}.log`, 'w');
  spawnSync(process.execPath, ['--import', bootstrap, 'tools/tas-segment-pass.mjs', '--inputs', keys, '--out', `${out}.json`, '--workers', opt.workers, '--nitro', '0.5',
    ...args], { stdio: ['ignore', log, log], windowsHide: true });
  fs.closeSync(log);
  try {
    const p = JSON.parse(fs.readFileSync(`${out}.json`, 'utf8')), x = p.results[0];
    return { start: p.start, finish: x.finishFrame, verify: x.verify, collisions: x.collisions, inputs: x.inputs, stretch: x.stretchInputs, tag };
  } catch (e) { return { error: e.message, tag }; }
}
const accept = (r, over) => r.finish && r.verify && r.finish < over;
/** Keep the faster of the step's result and the keys it started from; a better one is written as runs/seg-pass/kt-step-<tag>.frames.json (a resume candidate from now on). */
function keep(r, label) {
  const here = length(best);
  if (r.error) { say(`${label}: error ${r.error}`); return; }
  say(`${label}: finish ${r.finish} (start ${r.start}, collisions ${r.collisions}, verify ${r.verify})`);
  if (accept(r, here)) { const f = `${dir}/kt-step-${r.tag}.frames.json`; fs.writeFileSync(f, JSON.stringify(r.inputs)); best = f; }
}
// 1. The start (owner 2026-12-07: the desert human record swings twice, fills a slot and fires before the first corner; docs/kt-repress.md,
// "The desert human start"). Seeds: the best keys' own start, and every template of this track in tools/tas-start-templates.json (start-seed.mjs:
// the template, then the hand-off AI to the finish). Each seed gets the same pass from GO through checkpoint gate --start-gate (lookahead 1,
// --start-seconds per segment, swing on), so the route after a swing is searched too, not only the swing. Each pass is scored on its
// stitched keys after the last window (stretchInputs: the pass itself falls back to its input when the keys after the stretch do not
// finish, which hid every gain in the first trial). The seed whose stretch is best at that gate (crossing time - 0.5 s x (slots + gauge),
// the pass's own nitro value) is kept, even if its finish is slower: its stretch up to the gate, then the AI to the finish (start-seed.mjs
// --keys --until), and the corner steps and the Rust passes work on the rest. The driver is the model that drove 116.480 when present.
const START_POLICY = 'runs/ai/desert_R01.kt-116480.policy.json', K = Number(opt['start-gate']);
const policyArgs = fs.existsSync(START_POLICY) ? ['--policy', START_POLICY] : [];
const atGate = file => { const g = cutsOf(file).gates[K - 1]; return g ? { frame: g.frame, nitro: g.nitro, score: g.frame * 0.016 - 0.5 * g.nitro } : null; };
function startStep() {
  const seedsHere = opt['skip-own'] ? [] : [{ name: 'own', keys: best }];
  const templates = fs.existsSync('tools/tas-start-templates.json') ? JSON.parse(fs.readFileSync('tools/tas-start-templates.json', 'utf8')).templates.filter(t => t.track === 'desert_R01' && (!opt['start-templates'] || opt['start-templates'].split(',').includes(t.name))) : [];
  for (const t of templates) {
    const file = `${dir}/kt-seed-${t.name}.frames.json`;
    const r = runNode([path.join(ppoTools, 'start-seed.mjs'), '--template', t.name, '--out', file, ...policyArgs]);
    const line = r.stdout.trim().split('\n').pop() ?? '';
    say(`start seed ${t.name}: ${line}`);
    if (fs.existsSync(file) && !line.includes('"error"')) seedsHere.push({ name: t.name, keys: file });
  }
  const rows = [];
  for (const s of seedsHere) {
    const before = atGate(s.keys);
    // a template's keys (its swings and the re-press between them, whose timing start-repress.mjs searched) are kept: its pass starts at gate 1
    const from = s.name === 'own' ? [] : ['--from', String(cutsOf(s.keys).gates[0].frame)];
    const r = step(`start-${s.name}`, s.keys, ['--to-gate', String(K), '--lookahead', '1', '--seconds', opt['start-seconds'], '--swing', 'true', '--seed', '1', ...from, ...policyArgs]);
    if (r.error || !r.stretch) { say(`start ${s.name}: ${r.error ?? 'no stretch keys'}`); continue; }
    const stretch = `${dir}/kt-stretch-${s.name}.frames.json`;
    fs.writeFileSync(stretch, JSON.stringify(r.stretch));
    const after = atGate(stretch);
    if (!after) { say(`start ${s.name}: the stretch does not reach gate ${K}`); continue; }
    rows.push({ ...s, stretch, before, after });
    say(`start ${s.name}: gate ${K} ${(before.frame * 0.016).toFixed(3)} s n${before.nitro} -> ${(after.frame * 0.016).toFixed(3)} s n${after.nitro} (score ${before.score.toFixed(3)} -> ${after.score.toFixed(3)}); pass finish ${r.finish}`);
  }
  rows.sort((x, y) => x.after.score - y.after.score);
  const w = rows[0];
  if (!w) return;
  if (w.name === 'own' && w.after.score >= w.before.score) { say(`start step: the own start stays (gate ${K} score ${w.after.score.toFixed(3)})`); return; }
  const file = `${dir}/kt-step-start-${w.name}.frames.json`;
  const line = runNode([path.join(ppoTools, 'start-seed.mjs'), '--keys', w.stretch, '--until', String(w.after.frame), '--out', file, ...policyArgs]).stdout.trim().split('\n').pop() ?? '';
  say(`start step: kept ${w.name} (gate ${K} score ${w.after.score.toFixed(3)}); its stretch, then the AI: ${line}`);
  if (fs.existsSync(file) && !line.includes('"error"')) best = file;
}
try {
  startStep();
  if (opt['only-start']) { say(`done (start step only), best ${best}`); process.exit(0); }
  // 2. the wall corners, one visit at a time (lap 1 A, B, lap 2 A, B), from the checkpoint gate before to the one after, candidates that touch a wall there rejected
  for (let i = 0; i < 4; i++) {
    const c = cutsOf(best), v = c.visits[i];
    if (!v) break;
    const before = Math.max(...c.gates.map(g => g.frame).filter(f => f <= v.enter), 0), after = Math.min(...c.gates.map(g => g.frame).filter(f => f >= v.leave), c.finish);
    keep(step(`corner-${i}`, best, ['--from', String(before), '--to', String(after), '--seconds', '90', '--wall-free', WALL_FREE, '--seed', '1']), `corner step ${i} (${v.range}, frames ${before}-${after})`);
  }
} catch (e) { say(`start and corner steps: ${e.message}`); }
// the Rust pass knows --wall-free once it is built from this source (no cargo on the secondary; tools/... docs): look for the option's name in the binary
const exe = path.resolve('kart-core/segment-pass.exe');
const wallFreeArgs = fs.readFileSync(exe).includes('wall-free') ? ['--wall-free', WALL_FREE] : [];
say(`segment-pass.exe ${wallFreeArgs.length ? 'knows' : 'does not know'} --wall-free`);

for (const seed of seeds) {
  const secs = spawnSync(process.execPath, ['--import', './external/KartSim/kart-ai-lab/src/bootstrap.mjs', 'tools/tas-human-compare.mjs', '--inputs', best,
    '--human', 'runs/ref-video/xun-speed.json', '--seconds-per-segment', '60'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
  fs.copyFileSync(best, 'runs/seg-pass/kt-start.frames.json');
  const out = fs.openSync(`runs/seg-pass/kt-${seed}.log`, 'w');
  spawnSync(path.resolve('kart-core/segment-pass.exe'), ['../external/KartSim', '--inputs', '../runs/seg-pass/kt-start.frames.json', '--out', `../runs/seg-pass/kt-${seed}.json`, ...wallFreeArgs,
    '--workers', '8', '--nitro', '0.5', '--seed', seed, '--segment-seconds', secs], { cwd: 'kart-core', stdio: ['ignore', out, out], windowsHide: true });
  fs.closeSync(out);
  let line;
  try {
    const p = JSON.parse(fs.readFileSync(`runs/seg-pass/kt-${seed}.json`, 'utf8')), x = p.results[0];
    if (x.finishFrame && x.finishFrame < p.start && x.verify) {
      fs.writeFileSync(`runs/seg-pass/kt-${seed}.frames.json`, JSON.stringify(x.inputs));
      best = `runs/seg-pass/kt-${seed}.frames.json`; line = `better ${x.finishFrame}`;
    } else line = `same ${p.start}`;
    line += ` (finish ${x.finishFrame}, collisions ${x.collisions}, verify ${x.verify}, ${Math.round(x.elapsed / 1000)} s)`;
  } catch (e) { line = `error ${e.message}`; }
  say(`seed ${seed}: ${line}`);
}
say(`done, best ${best}`);
