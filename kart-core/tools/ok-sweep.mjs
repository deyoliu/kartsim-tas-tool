// Sweep of every `status: ok` track of the catalog through the exe's Rust physics (kart-core ok-sweep-run), compared with the Node numbers the verifier stored.
// Runs on the secondary, one process at a time, Idle priority, hidden, waits while free memory is under 4 GB.
//   D:\side-project\kartrider-tas-tool\bin\node.exe kart-core\tools\ok-sweep.mjs [--stage D:\side-project\kt26-stage] [--owner D:\side-project\kartrider-tas-tool]
//       [--more <trainer site\p3553>] [--out <dir>] [--only a,b] [--timeout 300] [--no-confirm]
// Needs <stage>\kart-core\target\release\ok-sweep-run.exe (cargo build --release --bin ok-sweep-run) and, for the confirmation, kart-core\tools\ok-sweep-node.mjs in <stage>.
// Keys: the verifier's runs\verify-all\keys\<track>.frames.json, then found\<track>.frames.json, in the owner's checkout, then in the stage (read only).
// A track with keys is replayed with the table's laps and compared with the table (finish frame; collisions when the table has them). A track without keys is replayed
// with --random 7 (3000 frames) and only has to load and run without an unported path. A `differs` is re-run in today's Node (ok-sweep-node.mjs) to tell Rust-vs-Node from Node-then-vs-now.
// Output: <out>\ok-sweep.tsv, <out>\ok-sweep-summary.txt (also printed), one JSON line per track in <out>\ok-sweep.jsonl.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
  stage: { type: 'string', default: 'D:\\side-project\\kt26-stage' }, owner: { type: 'string', default: 'D:\\side-project\\kartrider-tas-tool' },
  more: { type: 'string', default: 'D:\\side-project\\kt26-tb\\kart-train\\webclone\\site\\p3553' }, out: { type: 'string' },
  only: { type: 'string' }, timeout: { type: 'string', default: '300' }, 'no-confirm': { type: 'boolean', default: false },
} });
const OUT = opt.out ?? path.join(opt.stage, 'runs', 'ksweep');
const RUN = path.join(opt.stage, 'kart-core', 'target', 'release', 'ok-sweep-run.exe');
const NODE = path.join(opt.owner, 'bin', 'node.exe');
const TIMEOUT_MS = Number(opt.timeout) * 1000;
fs.mkdirSync(OUT, { recursive: true });
try { os.setPriority(0, os.constants.priority.PRIORITY_LOW); } catch { /* best effort */ }

const rows = JSON.parse(fs.readFileSync(path.join(opt.owner, 'training', 'catalog.json'), 'utf8')).tracks.filter(r => r.status === 'ok');
const only = opt.only ? new Set(opt.only.split(',')) : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freeGb = () => os.freemem() / 2 ** 30;

async function waitMemory() {
  for (let i = 0; freeGb() < 4; i++) { if (i > 120) throw new Error('free memory stayed under 4 GB for 10 minutes'); await sleep(5000); }
}

/** Runs a child hidden at Idle priority; resolves {code, out, timedOut}. */
function runChild(exe, args, cwd) {
  return new Promise(resolve => {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* exited already */ }
    let out = '', timedOut = false;
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => { timedOut = true; spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); }, TIMEOUT_MS);
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, timedOut }); });
  });
}

function findKeys(id) {
  for (const root of [opt.owner, opt.stage]) for (const dir of ['keys', 'found']) {
    const f = path.join(root, 'runs', 'verify-all', dir, `${id}.frames.json`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** The Node numbers the table keeps for this row. */
function tableNode(row) {
  const c = row.checks ?? {};
  return { finishFrame: c.finish?.pass ? c.finish.frames : (c.parity?.toolFinish ?? null), collisions: c.finish?.pass ? c.finish.collisions : null,
    reason: c.finish?.reason ?? null, parityFrames: c.parity?.frames ?? null };
}

function judge(tn, summary) {
  const finished = summary.finishFrame !== null && summary.finishFrame !== undefined;
  if (finished !== (tn.finishFrame !== null)) return 'differs';
  if (finished && summary.finishFrame !== tn.finishFrame) return 'differs';
  if (finished && tn.collisions !== null && summary.collisions !== tn.collisions) return 'differs';
  return 'same';
}

const results = [];
fs.writeFileSync(path.join(OUT, 'ok-sweep.jsonl'), '');
for (const row of rows) {
  if (only && !only.has(row.id)) continue;
  await waitMemory();
  const keys = findKeys(row.id), laps = row.laps ?? row.checks?.load?.laps ?? 2;
  const base = [opt.stage + '\\external\\KartSim', '--more', opt.more, '--track', row.id, '--laps', String(laps)];
  const started = Date.now();
  const r = await runChild(RUN, [...base, ...(keys ? ['--keys', keys] : ['--random', '7'])], path.join(opt.stage, 'kart-core'));
  const res = { track: row.id, laps, keys: keys ? path.basename(path.dirname(keys)) + '/' : 'none', seconds: Math.round((Date.now() - started) / 100) / 10, node: tableNode(row) };
  let parsed = null;
  if (!r.timedOut) { const line = r.out.trim().split('\n').reverse().find(l => l.startsWith('{')); try { parsed = JSON.parse(line); } catch { /* crashed without a line */ } }
  if (r.timedOut) Object.assign(res, { kind: 'timeout', rust: `timeout after ${opt.timeout} s`, verdict: 'n/a' });
  else if (!parsed) Object.assign(res, { kind: 'crash', rust: `no result, exit ${r.code}: ${r.out.trim().split('\n').slice(-2).join(' | ').slice(0, 200)}`, verdict: 'n/a' });
  else if (parsed.status === 'load-error' || parsed.status === 'bad-keys') Object.assign(res, { kind: parsed.status, rust: `${parsed.status}: ${parsed.msg}`.slice(0, 220), verdict: 'n/a' });
  else if (parsed.status === 'unported') {
    const what = (/not ported \(issue #8 P2c\): (.*?)( at [^ ]+:\d+)?$/.exec(parsed.msg) ?? [])[1] ?? parsed.msg;
    Object.assign(res, { kind: `unported: ${what}`, rust: `unported: ${what} at frame ${parsed.frame}`, rustFrame: parsed.frame, verdict: keys ? 'n/a' : 'unported' });
  } else {
    const s = parsed.summary;
    res.summary = s;
    const ill = s.illegal ? ` illegal ${s.illegal.reason} at ${s.illegal.frame}` : '';
    if (keys) {
      res.verdict = judge(res.node, s);
      res.kind = s.finishFrame != null ? `finished-${res.verdict}` : `no-finish-${res.verdict}`;
      res.rust = s.finishFrame != null ? `finished at frame ${s.finishFrame}, ${s.collisions} collisions${ill}` : `stopped at frame ${s.simulated}${ill}`;
    } else {
      res.verdict = s.simulated >= 3000 || s.finishFrame != null || s.illegal ? 'ran' : 'short';
      res.kind = 'random-ran';
      res.rust = `ran ${s.simulated} frames${ill}${s.finishFrame != null ? `, finished at ${s.finishFrame}` : ''}`;
    }
  }
  if (res.verdict === 'differs' && !opt['no-confirm']) {
    const n = await runChild(NODE, ['--import', './src/bootstrap.mjs', '../../../kart-core/tools/ok-sweep-node.mjs', row.id, keys, String(laps)], path.join(opt.stage, 'external', 'KartSim', 'kart-ai-lab'));
    const line = n.out.trim().split('\n').reverse().find(l => l.startsWith('{'));
    try { res.nodeNow = JSON.parse(line); } catch { res.nodeNow = { error: n.timedOut ? 'timeout' : n.out.trim().slice(-200) }; }
  }
  results.push(res);
  fs.appendFileSync(path.join(OUT, 'ok-sweep.jsonl'), JSON.stringify(res) + '\n');
  process.stdout.write(`${row.id}\t${res.verdict}\t${res.rust}\n`);
}

const tn = r => r.node.finishFrame === null ? `no finish (parity ${r.node.parityFrames} frames)` : `finish ${r.node.finishFrame}${r.node.collisions !== null ? `, ${r.node.collisions} collisions` : ''}`;
const nn = r => !r.nodeNow ? '' : r.nodeNow.error ? `error ${r.nodeNow.error}` : `${r.nodeNow.done ? r.nodeNow.reason : 'not done'} after ${r.nodeNow.frames} steps`;
const tsv = ['track\tlaps\tkeys\trust\tnode_table\tverdict\tnode_today\tseconds', ...results.map(r =>
  [r.track, r.laps, r.keys, r.rust, tn(r), r.verdict, nn(r), r.seconds].join('\t'))];
fs.writeFileSync(path.join(OUT, 'ok-sweep.tsv'), tsv.join('\n') + '\n');

const groups = new Map();
for (const r of results) { if (!groups.has(r.kind)) groups.set(r.kind, []); groups.get(r.kind).push(r); }
const withKeys = results.filter(r => r.keys !== 'none').length;
const lines = [`ok tracks swept: ${results.length}; with stored keys: ${withKeys}; without (random 7): ${results.length - withKeys}`];
for (const [kind, list] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
  lines.push(`${list.length}\t${kind}`);
  if (!/^(finished-same|no-finish-same|random-ran)$/.test(kind)) for (const r of list) lines.push(`    ${r.track}: ${r.rust}${r.verdict === 'differs' ? ` | table: ${tn(r)} | Node today: ${nn(r)}` : ''}`);
}
fs.writeFileSync(path.join(OUT, 'ok-sweep-summary.txt'), lines.join('\n') + '\n');
process.stdout.write('\n' + lines.join('\n') + '\n');
