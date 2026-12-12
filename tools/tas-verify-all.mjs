//   node tools/tas-verify-all.mjs --report [--theme desert]        what is missing and how big: never downloads, never runs a race
//   node tools/tas-verify-all.mjs --dry-run [--kind tracks]        which rows are due
//   node tools/tas-verify-all.mjs --batch 12 [--theme desert] [--kind tracks|karts] [--ids a,b] [--again] [--recheck-hand] [--no-trainer]
//        [--finder-minutes 30]   a track that loads but that no keys finish yet is trained for up to this
//        long in the verifier's own service (port 8846, training/runs/tool-verify, service.py --finder) until its first legal
//        finish; the row is then checked again with that race. 0 (the default) never trains.
//   node tools/tas-verify-all.mjs --control                        only the lever check: the comparison must see keys that differ
// The keys a track row raced are kept in runs/verify-all/keys/<track>.frames.json (newest 900) and tried first the next time, so a
// change to the physics re-verifies a row with the race it already had instead of searching or training again.
// Needs the TAS Vite (tas/launch.ps1, http://127.0.0.1:8790) and playwright-core (PLAYWRIGHT_CORE=<package dir>) for the game side.
//
//   - a row starts only when this computer has at least --min-free-mb of free memory (default 3500: a race process holds ~0.9 GB, a
//     page ~0.5 GB, the trainer probe ~1 GB); otherwise it waits up to 10 minutes and then ends the run (the table says where it got to);
//   - `runs/verify-all/STOP` (any content) ends the run after the row in progress; the rows done stay done.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTable, readTable, record, isDue, summary, refreshFacts, gameTracks, gameKarts, currentStamps, TABLE, KINDS } from './tas-catalog.mjs';
import { report, trackNeeds, gb } from './tas-resources-need.mjs';
import { partState, readManifest } from './archive-reader.mjs';

const PROJECT = path.resolve(fileURLToPath(import.meta.url), '../..');
const LAB = path.join(PROJECT, 'external/KartSim/kart-ai-lab');
const OUT = path.join(PROJECT, 'runs/verify-all');
const KEYS = path.join(OUT, 'keys'), LOG = path.join(OUT, 'verify.log'), STOP = path.join(OUT, 'STOP');
const KEEP_KEYS = 900, LOG_BYTES = 2_000_000;
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const flag = name => args.includes(`--${name}`);
const say = line => process.stdout.write(`${line}\n`);

fs.mkdirSync(KEYS, { recursive: true });
function log(line) {
  const text = `${new Date().toISOString()} ${line}`;
  say(text);
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > LOG_BYTES) { try { fs.unlinkSync(`${LOG}.1`); } catch {} fs.renameSync(LOG, `${LOG}.1`); }
    fs.appendFileSync(LOG, `${text}\n`);
  } catch {}
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function pruneKeys() {
  const files = fs.readdirSync(KEYS).map(f => ({ f, t: fs.statSync(path.join(KEYS, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const { f } of files.slice(KEEP_KEYS)) try { fs.unlinkSync(path.join(KEYS, f)); } catch {}
}

const killTree = pid => spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
function run(command, argv, { cwd, timeoutMs, env }) {
  return new Promise(resolve => {
    const child = spawn(command, argv, { cwd, env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch {}
    let out = '', timedOut = false;
    child.stdout.on('data', d => { out = (out + d).slice(-400000); });
    child.stderr.on('data', d => { out = (out + d).slice(-400000); });
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, timedOut }); });
  });
}
const lastJson = out => { for (const line of out.split('\n').reverse()) { const t = line.trim(); if (t.startsWith('{')) try { return JSON.parse(t); } catch {} } return null; };

const web = opt('web', 'http://127.0.0.1:8790'), rowTimeout = Number(opt('row-timeout', 20)) * 60000, minFreeMb = Number(opt('min-free-mb', 3500));
const gameUp = async () => { try { return (await fetch(web, { signal: AbortSignal.timeout(15000) })).ok; } catch { return false; } };
const worker = (extra) => run(process.execPath, ['--import', './src/bootstrap.mjs', path.join(PROJECT, 'tools/tas-verify-track.mjs'), '--web', web, ...extra], { cwd: LAB, timeoutMs: rowTimeout });

async function waitForMemory() {
  for (let waited = 0; waited < 600000; waited += 30000) {
    if (os.freemem() / 1048576 >= minFreeMb) return true;
    log(`waiting for memory: ${Math.round(os.freemem() / 1048576)} MB free, ${minFreeMb} MB needed`);
    await sleep(30000);
  }
  return false;
}

const venvPython = path.join(PROJECT, 'training/.venv/Scripts/python.exe');
async function trainerProbe(track, kart) {
  const python = fs.existsSync(venvPython) ? venvPython : 'python';
  const seconds = Number(opt('trainer-timeout', 300));
  const { out } = await run(python, ['-I', path.join(PROJECT, 'training/tools/trainer_probe.py'), '--track', track, '--kart', String(kart), '--timeout', String(seconds), '--min-free-mb', String(minFreeMb)],
    { cwd: PROJECT, timeoutMs: (seconds + 120) * 1000, env: { PYTHONIOENCODING: 'utf-8' } });
  return lastJson(out) ?? { result: 'inconclusive', reason: 'the probe printed nothing' };
}

const FINDER = { port: 8846, root: path.join(PROJECT, 'training/runs/tool-verify'), kart: 1587 };
const finderMinutes = Number(opt('finder-minutes', 0));
async function finderApi(route, body) {
  const reply = await fetch(`http://127.0.0.1:${FINDER.port}${route}`, { signal: AbortSignal.timeout(120000),
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const json = await reply.json().catch(() => null);
  if (!reply.ok) throw new Error(json?.error ?? `the finder service answered ${reply.status}`);
  return json;
}
const finderState = () => finderApi('/api/train/state').catch(() => null);
async function waitFor(check, ms, step = 2000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) { const v = await check(); if (v) return v; } return null; }

/** Trains the track until its first race that finishes in the tool's physics. -> { keysFile } | { reason }. Leaves nothing running and no branch behind. */
async function finderTraining(track) {
  const python = fs.existsSync(venvPython) ? venvPython : 'python';
  const file = path.join(OUT, 'found', `${track}.frames.json`);
  await run(python, [path.join(PROJECT, 'training/service.py'), 'start', '--port', String(FINDER.port), '--root', FINDER.root, '--finder'], { cwd: PROJECT, timeoutMs: 60000, env: { PYTHONIOENCODING: 'utf-8' } });
  if (!await waitFor(finderState, 30000)) return { reason: 'the finder service did not start' };
  let branch = null;
  try {
    await finderApi('/api/train/start', { track, kart: FINDER.kart });
    for (const end = Date.now() + finderMinutes * 60000; Date.now() < end && !fs.existsSync(STOP); await sleep(20000)) {
      const active = (await finderState())?.active;
      if (!active) continue;
      branch = active.branch;
      if (active.best) {
        const best = await finderApi(`/api/train/best?track=${track}&kart=${FINDER.kart}&branch=${branch}`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(best.frames));
        return { keysFile: file, timeMs: active.best.timeMs, trainedSeconds: active.trainedSeconds };
      }
      if (active.status === 'failed' || active.status === 'stopped') {
        const trainLog = path.join(FINDER.root, `${track}~${FINDER.kart}`, branch, 'train.log'), kept = path.join(OUT, 'found', `${track}.train.log`);
        if (fs.existsSync(trainLog)) { fs.mkdirSync(path.dirname(kept), { recursive: true }); fs.copyFileSync(trainLog, kept); }
        return { reason: `${active.error ?? active.phase ?? active.status} (${path.relative(PROJECT, kept)})` };
      }
    }
    return { reason: fs.existsSync(STOP) ? 'stopped by the STOP file' : `no finish in ${finderMinutes} minutes` };
  } catch (e) {
    return { reason: String(e.message) };
  } finally {
    await finderApi('/api/train/stop', {}).catch(() => null);
    await waitFor(async () => { const s = await finderState(); return !s || !['starting', 'running', 'stopping'].includes(s.active?.status); }, 120000);
    if (branch) await finderApi('/api/train/branches/delete', { track, kart: FINDER.kart, branches: [branch] }).catch(e => log(`  finder: the branch of ${track} stays (${e.message})`));
    await finderApi('/api/train/quit', {}).catch(() => null);
    await waitFor(async () => !await finderState(), 60000);
  }
}

const resourcesArrived = (row, kind) => row.pending?.code === 'needs-download' && (kind === 'tracks'
  ? trackNeeds(row).every(n => n.state === 'present')
  : (row.pending.files ?? []).every(name => partState(name, readManifest().get(name)) === 'present'));

function dueRows(table) {
  const theme = opt('theme'), ids = opt('ids')?.split(','), kinds = opt('kind') ? [opt('kind')] : KINDS;
  const options = { again: flag('again'), recheckHand: flag('recheck-hand') };
  const list = [];
  for (const kind of kinds) for (const row of table[kind]) {
    if (theme && row.theme !== theme) continue;
    if (ids && !ids.includes(String(row.id))) continue;
    const finderDue = kind === 'tracks' && finderMinutes > 0 && row.pending?.code === 'no-finish-yet' && !row.pending.finder;
    if (isDue(row, kind, options) || resourcesArrived(row, kind) || finderDue) list.push({ kind, row });
  }
  const hand = r => Object.values(r.row.checks ?? {}).some(c => c.by === 'hand') ? 0 : 1;
  return list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'karts' ? -1 : 1) || hand(a) - hand(b) || String(a.row.theme).localeCompare(String(b.row.theme)) || String(a.row.id).localeCompare(String(b.row.id)));
}

function keepHandPasses(row, result) {
  const hand = Object.entries(row.checks ?? {}).filter(([, c]) => c.by === 'hand');
  if (!hand.length) return result;
  const kept = Object.fromEntries(Object.entries(result.checks ?? {}).filter(([, c]) => c.pass === true));
  const failed = Object.entries(result.checks ?? {}).filter(([, c]) => c.pass !== true).map(([n, c]) => ({ check: n, ...c }));
  const stillHand = hand.some(([n]) => !(n in kept));
  return { ...result, checks: kept, exclude: stillHand ? null : result.exclude, pending: stillHand && row.status === 'ok' ? null : result.pending,
    extra: { recheck: { at: new Date().toISOString(), outcome: result.outcome, failed, pending: result.pending ?? null } } };
}

async function verifyRow(kind, row, useGame, keysFile) {
  const t0 = Date.now();
  const extra = kind === 'tracks' ? ['--track', row.id] : ['--kart', String(row.id)];
  const saved = path.join(KEYS, `${row.id}.frames.json`);
  if (keysFile ?? (kind === 'tracks' && fs.existsSync(saved))) extra.push('--keys', keysFile ?? saved);
  if (kind === 'tracks') extra.push('--keys-out', saved);
  if (!useGame) extra.push('--no-game');
  let { out, timedOut, code } = await worker(extra);
  if (!timedOut && (lastJson(out)?.outcome ?? 'crashed') === 'crashed') ({ out, timedOut, code } = await worker(extra));
  let result = lastJson(out);
  if (timedOut) result = { outcome: 'timeout', pending: { code: 'timeout', text: `這一列 ${rowTimeout / 60000} 分鐘內沒跑完，下次再試` } };
  else if (!result) result = { outcome: 'crashed', pending: { code: 'crashed', text: '驗證程式沒有回答', message: out.slice(-400), exit: code } };
  // The trainer is asked as soon as the physics agree with the game, finished or not: the table may open a track before anyone
  // has finished it (tas-catalog.mjs `require`). A row without a finish keeps its no-finish-yet note.
  const agrees = result.checks?.finish?.pass || result.checks?.parity?.pass;
  if (kind === 'tracks' && agrees && !flag('no-trainer')) {
    const probe = await trainerProbe(row.id, 1587);
    log(`  trainer probe ${row.id}: ${probe.result}${probe.reason ? ` (${String(probe.reason).slice(0, 120)})` : ''}`);
    if (probe.result === 'pass') result.checks.trainer = { pass: true, seconds: probe.seconds, rows: probe.rows };
    else if (probe.result === 'fail') {
      result.checks.trainer = { pass: false, reason: probe.reason };
      if (probe.refused) result.exclude = { code: 'trainer-refuses', reason: '官方訓練器現在不收這張賽道，練不了' };
      else result.pending ??= { code: 'trainer-failed', text: '訓練器開不起來這張賽道', message: String(probe.reason).slice(0, 300) };
    } else result.pending ??= { code: 'trainer-unchecked', text: '還沒用訓練器試過' };
  } else if (kind === 'tracks' && result.checks?.finish?.pass && flag('no-trainer')) result.pending = { code: 'trainer-unchecked', text: '還沒用訓練器試過' };
  log(`${kind === 'tracks' ? 'track' : 'kart '} ${row.id}: ${result.outcome}${result.pending ? ` — ${result.pending.text}` : ''}${result.exclude ? ` — excluded: ${result.exclude.reason}` : ''} (${Math.round((Date.now() - t0) / 1000)} s)`);
  return result;
}

async function main() {
  if (!fs.existsSync(TABLE)) throw new Error(`${TABLE} is missing: run tools/tas-catalog.mjs refresh`);
  withTable(table => refreshFacts(table, gameTracks(), gameKarts(table)));
  let table = readTable();

  if (flag('report')) {
    const r = report(table, { theme: opt('theme') });
    say(`${r.tracks} tracks: missing ${gb(r.missingBytes)} in ${r.missing.length} containers (all needed ${gb(r.totalBytes)}); nothing was downloaded`);
    for (const t of r.themes.sort((a, b) => b.missingBytes - a.missingBytes)) say(`  ${t.theme.padEnd(16)} ${String(t.tracks).padStart(4)} tracks  missing ${gb(t.missingBytes).padStart(9)}`);
    if (r.tracksWithoutAnyFile.length) say(`the archive has no file for ${r.tracksWithoutAnyFile.length} tracks: ${r.tracksWithoutAnyFile.slice(0, 20).join(' ')}${r.tracksWithoutAnyFile.length > 20 ? ' …' : ''}`);
    say(JSON.stringify({ stamps: currentStamps(), ...summary(table) }));
    return;
  }
  const due = dueRows(table);
  const batch = Number(opt('batch', due.length));
  if (flag('dry-run')) { say(`${due.length} rows due; a batch of ${batch}:`); for (const { kind, row } of due.slice(0, batch)) say(`  ${kind} ${row.id} ${row.name} [${row.status}${row.pending ? `, ${row.pending.code}` : ''}]`); return; }

  const useGame = !flag('no-game');
  if (useGame && !flag('no-control')) {
    log('lever check: the comparison must see keys that differ');
    const { out } = await worker(['--control']);
    const c = lastJson(out);
    if (!c?.control?.works) { log(`the comparison cannot be trusted (${c ? JSON.stringify(c.control ?? c).slice(0, 300) : out.slice(-300)}); nothing was recorded`); process.exitCode = 3; return; }
    log(`lever check ok: same keys differ by ${c.control.sameKeys.maxDiff.toExponential(1)} m, changed keys by ${c.control.changedKeys.maxDiff.toFixed(2)} m`);
    if (flag('control')) return;
  } else if (flag('control')) { log('--control needs the game side'); return; }

  const began = Date.now(), tally = {}, newlyOk = [];
  let done = 0;
  for (const { kind, row } of due.slice(0, batch)) {
    if (fs.existsSync(STOP)) { log('STOP file found: ending after this row'); break; }
    if (!await waitForMemory()) { log('not enough free memory for 10 minutes: ending the run'); break; }
    const needs = kind === 'tracks' ? trackNeeds(row).filter(n => n.state !== 'present') : [];
    let result;
    if (needs.length) {
      const bytes = needs.reduce((n, m) => n + m.size, 0);
      result = { outcome: 'needs-download', pending: { code: 'needs-download', text: `還缺 ${needs.length} 個遊戲資源檔（約 ${gb(bytes)}），還沒下載`, bytes, files: needs.map(m => m.name) } };
      log(`track ${row.id}: needs-download (${needs.length} files, ${gb(bytes)})`);
    } else result = await verifyRow(kind, row, useGame);
    if (useGame && result.outcome === 'crashed' && !await gameUp()) { log(`the tool at ${web} no longer answers: ending the run, ${row.id} not recorded`); break; }
    if (kind === 'tracks' && finderMinutes > 0 && result.outcome === 'no-finish-yet') {
      withTable(t => record(t, kind, row.id, keepHandPasses(row, result)));
      log(`  finder training ${row.id}: up to ${finderMinutes} minutes`);
      const found = await finderTraining(row.id);
      log(`  finder training ${row.id}: ${found.keysFile ? `finished in ${(found.timeMs / 1000).toFixed(2)} s after ${found.trainedSeconds} s of training` : found.reason}`);
      if (found.keysFile) {
        result = await verifyRow(kind, row, useGame, found.keysFile);
        if (result.checks?.finish?.pass) fs.unlinkSync(found.keysFile);
        else log(`  the race the training found did not pass (${result.outcome}): kept as ${path.relative(PROJECT, found.keysFile)}`);
      }
      else result.pending = { ...result.pending, finder: { at: new Date().toISOString(), minutes: finderMinutes, reason: String(found.reason).slice(0, 200) } };
    }
    const before = row.status;
    result = keepHandPasses(row, result);
    withTable(t => record(t, kind, row.id, result));
    const after = readTable()[kind].find(r => r.id === row.id);
    if (after.status === 'ok' && before !== 'ok') newlyOk.push(`${kind === 'tracks' ? 'track' : 'kart'} ${row.id}`);
    tally[result.outcome] = (tally[result.outcome] ?? 0) + 1;
    pruneKeys();
    done++;
  }
  table = readTable();
  const finish = { at: new Date().toISOString(), seconds: Math.round((Date.now() - began) / 1000), rows: done, tally, newlyOk, ...summary(table) };
  fs.writeFileSync(path.join(OUT, 'last-run.json'), JSON.stringify(finish, null, 1));
  log(`run done: ${done} rows in ${finish.seconds} s: ${JSON.stringify(tally)}; newly ok: ${newlyOk.length ? newlyOk.join(', ') : 'none'}`);
  log(`table now: tracks ${table.tracks.filter(r => r.status === 'ok').length} ok / ${table.tracks.length}, karts ${table.karts.filter(r => r.status === 'ok').length} ok / ${table.karts.length}`);
}

await main().catch(e => { log(`verify-all failed: ${e.stack ?? e}`); process.exitCode = 1; });
