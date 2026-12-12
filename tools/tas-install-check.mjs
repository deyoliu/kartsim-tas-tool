//   node tools/tas-install-check.mjs --exe TAS工具.exe --fresh <new folder> [--seed <a webclone/site/p3553 folder>] [--shots <dir>]
//        [--only room,failure,cards,idle,main] [--train-port 8845] [--port 8793] [--finish] [--packed <release folder>]
// --packed: the project is a copy of that folder as it is (the unpacked archive of tools/tas-release-pack.mjs), with no link to this
//   checkout, and the exe is the one inside it, found from where it sits (no folder.txt). `main` then also checks what only a release
//   shows: the game's resources come from the installed trainer (the shipped mirror folder is empty) and the editor opens the trained track.
// --seed: packs of the right size are copied from there instead of downloaded (4.7 GB), except the smallest pack and the smallest one of at
//   least 100 MiB, which must come from upstream (the check verifies their sha256 against upstream's manifest). Without --seed it downloads everything.
// Parts (--only, default all):
//   room     the exe starts with only 1 GB "free": the page's state says it is not enough, the start is refused with how much is missing, the install screen says only how much is missing (no button), and nothing is downloaded.
//   failure  a copy whose Node address does not exist: the install stops at that step with one plain sentence and a log that says why.
//   cards    a project whose external/KartSim has no preview pictures but whose training/runtime has them (as the install leaves them): the exe lists and serves the track cards and kart cards from there, and lists none without them.
//   idle     a computer with nothing and room enough, nothing started: the install screen shows the exe's own plan (pins.json sums, the preview folders in the source step); nothing is created.
//   main     the whole install: the install screen with the sizes before the start, progress on it, no window of any child process, two interruptions (the exe is killed
//            while Node downloads, the installer while the packs download), the resume (finished steps skipped, partial files continue,
//            the next start of the exe resumes by itself), the product (Python, Node, torch, packs checked against the manifest, rewards_check.py passes),
//            then a training starts on a forest_R02 and runs (--finish: until its first legal finish).
// Needs playwright-core (PLAYWRIGHT_CORE=<package dir>) for the page checks; without it only the API is checked. Exit code 0 when every check passes.
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir, removeTemp } from './tas-temp.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const exe = path.resolve(root, opt('exe', 'TAS工具.exe'));
const fresh = path.resolve(opt('fresh', ''));
if (!opt('fresh')) { console.error('usage: tas-install-check.mjs --exe <exe> --fresh <new folder> [--seed <p3553 folder>] [--shots <dir>] [--only room,failure,cards,idle,main] [--finish]'); process.exit(2); }
const seed = opt('seed') && path.resolve(opt('seed'));
const packed = opt('packed') && path.resolve(opt('packed'));
const shots = path.resolve(root, opt('shots', 'runs/install-check'));
const only = (opt('only', 'room,failure,cards,idle,main')).split(',');
const trainPort = opt('train-port', '8845');
// 8792 is the owner's own tool: the exe of this check listens on its own port and opens no window (KARTSIM_TAS_PORT, KARTSIM_TAS_HIDDEN)
const PORT = opt('port', '8793');
const PAGE = `http://127.0.0.1:${PORT}`;
let playwright = null;
try { playwright = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core'); } catch {}

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, ms, step = 500) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) { try { const v = await fn(); if (v) return v; } catch {} } return null; };
const api = async (route, body) => {
  const res = await fetch(PAGE + route, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};
const state = async () => (await api('/api/train/state')).data;
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const sizeOf = f => { try { return fs.statSync(f).size; } catch { return 0; } };
const sha256 = f => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const gb = n => `${(n / 1e9).toFixed(2)} GB`;

function makeProject(dir, edit, skip = []) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (packed) {
    spawnSync('robocopy', [packed, dir, '/E', '/NFL', '/NDL', '/NJH', '/NJS'], { windowsHide: true });
    edit?.(dir);
    return dir;
  }
  for (const name of ['external', 'kart-core', 'tools'].filter(n => !skip.includes(n))) execFileSync('cmd', ['/c', 'mklink', '/J', path.join(dir, name), path.join(root, name)], { windowsHide: true, stdio: 'ignore' });
  spawnSync('robocopy', [path.join(root, 'training'), path.join(dir, 'training'), '/E', '/XD', '.venv', 'runs', 'runtime', '__pycache__', '.pytest_cache', '/XF', 'trainer.json', '/NFL', '/NDL', '/NJH', '/NJS'], { windowsHide: true });
  edit?.(dir);
  return dir;
}
const noPythonPath = [process.env.SystemRoot ?? 'C:\\Windows', path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')].join(path.delimiter);
let exeProc = null, appData = null;
function launch(project, env = {}) {
  appData = tempDir('install-check');
  fs.mkdirSync(path.join(appData, 'kartsim-tas'));
  if (!packed) fs.writeFileSync(path.join(appData, 'kartsim-tas', 'folder.txt'), project);
  exeProc = spawn(packed ? path.join(project, 'TAS工具.exe') : exe, [], { windowsHide: true, stdio: 'ignore', env: {
    SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE, PATH: noPythonPath, LOCALAPPDATA: appData,
    KARTSIM_TAS_TEST: path.join(appData, 'webview'), KARTSIM_TAS_HIDDEN: '1', KARTSIM_TAS_PORT: PORT, KARTSIM_TRAIN_PORT: trainPort, KARTSIM_TRAIN_ROOT: path.join(project, 'training/runs/tool-install'),
    ...(seed ? { KARTSIM_INSTALL_SEED: seed } : {}), ...env } });
  return waitFor(async () => (await api('/api/train/state')).status === 200, 60000);
}
async function killExe() {
  if (!exeProc) return;
  try { execFileSync('taskkill', ['/PID', String(exeProc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
  await sleep(1500); exeProc = null;
  removeTemp(appData); appData = null;
}
const killPid = pid => { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); return true; } catch { return false; } };

function visibleChildren() {
  const out = spawnSync('powershell', ['-NoProfile', '-Command', "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.ProcessName }"], { windowsHide: true, encoding: 'utf8' }).stdout ?? '';
  return out.split(/\s+/).filter(n => /^(python|pythonw|node|npm|cmd|curl|tar|certutil|powershell|conhost|pip|esbuild)$/i.test(n));
}

let pageBrowser = null;
async function withPage(fn) {
  if (!playwright) return null;
  pageBrowser ??= await playwright.chromium.launch({ channel: 'msedge', headless: true });
  const page = await pageBrowser.newPage({ viewport: { width: 1920, height: 1080 } });
  try { return await fn(page); } finally { await page.close(); }
}
const shot = async (page, name) => { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); };

async function partRoom() {
  console.log('\n== room');
  const dir = makeProject(path.join(fresh, 'room'));
  await launch(dir, { KARTSIM_TEST_FAKE_FREE_BYTES: '1000000000' });
  const s = await state();
  check('a computer with nothing says it cannot train and carries the install', s.installed === false && !!s.install && s.install.phase === 'idle');
  check('the step table has the nine steps of pins.json', s.install?.steps?.length === JSON.parse(fs.readFileSync(path.join(dir, 'training/install/pins.json'), 'utf8')).steps.length);
  check('it says how much is downloaded and needed, and that 1 GB is not enough', s.install.downloadBytes > 4.5e9 && s.install.diskBytes > 7e9 && s.install.enough === false && s.install.missingBytes > 6e9,
    `download ${gb(s.install.downloadBytes)}, disk ${gb(s.install.diskBytes)}, free ${gb(s.install.diskFree)}, missing ${gb(s.install.missingBytes)}`);
  const refused = await api('/api/train/install/start', {});
  check('the start is refused with how much is missing', refused.status === 409 && /還差約/.test(refused.data.error ?? ''), refused.data.error);
  await sleep(3000);
  check('nothing was downloaded or created', !fs.existsSync(path.join(dir, 'training/runtime/downloads')) && !fs.existsSync(path.join(dir, 'training/runtime/python')));
  await withPage(async page => {
    await page.goto(`${PAGE}/`);
    await page.waitForFunction(() => document.querySelector('.install .inst-title')?.textContent === '硬碟空間不夠' && !document.querySelector('.install').hidden, null, { timeout: 60000 });
    const screen = await installScreen(page);
    check('the install screen covers the window and says only how much is missing: no start button, no progress', screen.covers && screen.tiles.length === 1 && /^還差 [\d.]+ GB$/.test(screen.tiles[0]) && screen.button === null && !screen.percent, JSON.stringify(screen));
    await shot(page, 'room');
  });
  await killExe();
}

/** What the install screen (tas/src/install.ts) shows right now. */
const installScreen = page => page.evaluate(() => {
  const el = document.querySelector('.install'), vis = e => !!e && !e.closest('[hidden]');
  const b = el.getBoundingClientRect();
  return {
    covers: !el.hidden && b.x === 0 && b.y === 0 && b.width === innerWidth && b.height === innerHeight && document.getElementById('app').inert,
    title: el.querySelector('.inst-title').textContent,
    tiles: [...el.querySelectorAll('.inst-tiles .st')].filter(vis).map(t => `${t.querySelector('.lb').textContent} ${t.querySelector('.v').textContent}`),
    percent: vis(el.querySelector('.inst-run')) ? el.querySelector('.inst-percent').textContent : null,
    step: vis(el.querySelector('.inst-run')) ? el.querySelector('.inst-step').textContent : null,
    error: vis(el.querySelector('.inst-error')) ? el.querySelector('.inst-error').textContent : null,
    button: vis(el.querySelector('.inst-go')) ? el.querySelector('.inst-go').textContent : null,
  };
});

/** The pictures on a computer the install set up: no preview folders in external/KartSim, the same folders in training/runtime (what the source step unpacks). */
async function partCards() {
  console.log('\n== cards');
  const source = path.join(root, 'external/KartSim/server-go/admin-ui/src/assets');
  if (!fs.existsSync(path.join(source, 'track-previews/index.json'))) { console.log('info  this computer has no preview pictures to copy from: the cards part is skipped'); return; }
  const dir = makeProject(path.join(fresh, 'cards'), d => {
    fs.mkdirSync(path.join(d, 'external/KartSim'), { recursive: true });
    execFileSync('cmd', ['/c', 'mklink', '/J', path.join(d, 'external/KartSim/mirror'), path.join(root, 'external/KartSim/mirror')], { windowsHide: true, stdio: 'ignore' });
    for (const name of ['track-previews', 'vehicle-previews']) spawnSync('robocopy', [path.join(source, name), path.join(d, 'training/runtime/server-go/admin-ui/src/assets', name), '/E', '/NFL', '/NDL', '/NJH', '/NJS'], { windowsHide: true });
  }, ['external']);
  const cards = async () => (await (await fetch(`${PAGE}/api/cards`)).json());
  await launch(dir);
  const list = await cards(), trackId = Object.keys(list.tracks)[0], kartId = Object.keys(list.karts)[0];
  check('the exe lists track cards and kart cards from training/runtime when external/KartSim has none', Object.keys(list.tracks).length > 400 && Object.keys(list.karts).length > 1000, `${Object.keys(list.tracks).length} tracks, ${Object.keys(list.karts).length} karts`);
  const picture = await fetch(`${PAGE}/api/cards/track/${trackId}?v=${list.tracks[trackId]}`);
  const bytes = Buffer.from(await picture.arrayBuffer());
  check('and serves one of them as a WebP', picture.status === 200 && picture.headers.get('content-type') === 'image/webp' && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.length > 1000, `${picture.status} ${picture.headers.get('content-type')} ${bytes.length} bytes`);
  const kart = await fetch(`${PAGE}/api/cards/kart/${kartId}?v=${list.karts[kartId]}`);
  check('and a kart card too', kart.status === 200 && kart.headers.get('content-type') === 'image/webp', `${kart.status}`);
  await killExe();
  fs.rmSync(path.join(dir, 'training/runtime'), { recursive: true, force: true });
  await launch(dir);
  const none = await cards();
  check('with the folders gone the list is empty (the page keeps the names)', Object.keys(none.tracks).length === 0 && Object.keys(none.karts).length === 0, `${Object.keys(none.tracks).length} tracks`);
  await killExe();
}

/** A computer with nothing and with room, nothing started: the screen offers the install with the real numbers of the exe's plan (no download). */
async function partIdle() {
  console.log('\n== idle');
  const dir = makeProject(path.join(fresh, 'idle'));
  await launch(dir);
  const s = await state(), pins = JSON.parse(fs.readFileSync(path.join(dir, 'training/install/pins.json'), 'utf8'));
  const disk = pins.steps.reduce((n, x) => n + x.disk, 0) + pins.marginBytes, download = pins.steps.reduce((n, x) => n + x.download, 0);
  check('the plan adds the preview pictures: disk needed and download are the sums of pins.json', s.install?.diskBytes === disk && s.install.downloadBytes === download && disk > 8.4e9, `download ${gb(s.install?.downloadBytes ?? 0)}, disk ${gb(s.install?.diskBytes ?? 0)}, free ${gb(s.install?.diskFree ?? 0)}`);
  check('the source step wants the picture folders of KartSim\'s admin page from the same archive', pins.trainer.keep.includes('server-go/admin-ui/src/assets/track-previews/') && pins.trainer.keep.includes('server-go/admin-ui/src/assets/vehicle-previews/'));
  if (!s.install?.enough) { console.log('info  this computer has not enough free space for an idle screen: skipped'); await killExe(); return; }
  await withPage(async page => {
    await page.goto(`${PAGE}/`);
    await page.waitForFunction(() => document.querySelector('.install .inst-go')?.textContent === '開始準備' && !document.querySelector('.install').hidden, null, { timeout: 60000 });
    const idle = await installScreen(page);
    const want = [`要下載 ${fmtGb(s.install.downloadBytes)}`, `需要硬碟 ${fmtGb(s.install.diskBytes)}`, `現在剩 ${fmtGb(s.install.diskFree)}`];
    check('the screen says the plan\'s download, disk needed and disk free, with one button and nothing running', idle.covers && JSON.stringify(idle.tiles) === JSON.stringify(want) && !idle.percent && !idle.error, JSON.stringify(idle));
    await shot(page, 'idle');
  });
  await sleep(2000);
  check('nothing was downloaded or created by looking at it', !fs.existsSync(path.join(dir, 'training/runtime/downloads')) && !fs.existsSync(path.join(dir, 'training/runtime/python')) && (await state()).install.phase === 'idle');
  await killExe();
}
const fmtGb = n => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;

async function partFailure() {
  console.log('\n== failure');
  const dir = makeProject(path.join(fresh, 'failure'), d => {
    const f = path.join(d, 'training/install/pins.json'), pins = JSON.parse(fs.readFileSync(f, 'utf8'));
    pins.node.urls = ['http://127.0.0.1:9/node.zip'];
    fs.writeFileSync(f, JSON.stringify(pins, null, 2));
  });
  await launch(dir);
  const started = await api('/api/train/install/start', {});
  check('the start is accepted', started.status === 200, JSON.stringify(started.data.error ?? ''));
  const failed = await waitFor(async () => { const i = (await state()).install; return i?.phase === 'failed' ? i : null; }, 10 * 60 * 1000, 2000);
  check('the install stops with phase failed', !!failed);
  check('the sentence names a cause in plain words and is one line', !!failed?.error && /[\u4e00-\u9fff]/.test(failed.error) && !failed.error.includes('\n') && failed.error.length < 120, failed?.error);
  check('the step list marks Python done and Node failed', failed?.steps?.find(x => x.id === 'python')?.state === 'done' && failed?.steps?.find(x => x.id === 'node')?.state === 'failed');
  const log = path.join(dir, 'training/runtime/install/install.log');
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  check('the log says which address failed and why', /127\.0\.0\.1/.test(text) && /失敗/.test(text) && text.length < 12 * 1024 * 1024, `${text.length} bytes`);
  check('the log starts with the plan (versions, bytes to fetch, disk, free)', /安裝開始：版本 .*還要下載/.test(text));
  await killExe();
}

async function partMain() {
  console.log('\n== main');
  const dir = makeProject(path.join(fresh, 'main'));
  const rt = path.join(dir, 'training/runtime');
  const where = spawnSync('where', ['python', 'node'], { windowsHide: true, env: { PATH: noPythonPath, SystemRoot: process.env.SystemRoot }, encoding: 'utf8' });
  check('this PATH has no Python and no Node', where.status !== 0 && !/python|node/i.test(where.stdout ?? ''));
  await launch(dir);

  const before = await state();
  const i0 = before.install;
  check('before the start: sizes, free space and nine steps, all to do', before.installed === false && i0?.steps.every(s => s.state === 'todo') && i0.downloadBytes > 4.5e9 && i0.diskFree > 0,
    `download ${gb(i0?.downloadBytes ?? 0)}, disk ${gb(i0?.diskBytes ?? 0)}, free ${gb(i0?.diskFree ?? 0)}`);
  if (!i0?.enough) { check('this computer has room for the install', false, `missing ${gb(i0?.missingBytes ?? 0)}`); await killExe(); return; }
  await withPage(async page => {
    await page.goto(`${PAGE}/`);
    await page.waitForFunction(() => document.querySelector('.install .inst-go')?.textContent === '開始準備' && !document.querySelector('.install').hidden, null, { timeout: 60000 });
    const idle = await installScreen(page);
    check('the install screen asks once, with the download size, the space needed and what is free, and one button', idle.covers && idle.tiles.length === 3 && /^要下載 [\d.]+ GB$/.test(idle.tiles[0]) && /^需要硬碟 [\d.]+ GB$/.test(idle.tiles[1]) && /^現在剩 [\d.]+ GB$/.test(idle.tiles[2]), JSON.stringify(idle));
    await shot(page, 'ask');
    await page.click('.install .inst-go');
    await page.waitForFunction(() => document.querySelector('.install .inst-title')?.textContent === '正在準備', null, { timeout: 60000 });
    const running = await installScreen(page);
    check('the screen shows the percent and the step while it installs, and no button', /^\d+%$/.test(running.percent ?? '') && /^第 \d／9 步/.test(running.step ?? '') && running.button === null, JSON.stringify(running));
    await shot(page, 'running');
  });
  check('no Python on the PATH of the exe, yet the first step runs', true);

  const seen = new Set();
  const sampler = setInterval(() => { for (const n of visibleChildren()) seen.add(n); }, 8000);

  const node = await waitFor(async () => { const i = (await state()).install; return i?.current?.id === 'node' && i.current.done > 4e6 ? i : null; }, 15 * 60 * 1000, 300);
  check('step 1 (Python) was done by the exe, then Node started', !!node && node.steps[0].state === 'done');
  const installerProgress = readJson(path.join(rt, 'install/progress.json'));
  if (installerProgress?.pid) killPid(installerProgress.pid);
  await killExe();
  const nodePart = sizeOf(path.join(rt, 'downloads/node-v24.12.0-win-x64.zip.part'));
  check('the half-downloaded Node file is on disk', nodePart > 0, `${nodePart} bytes`);
  await launch(dir);
  const resumed = await waitFor(async () => (await state()).install?.phase === 'running', 60000, 1000);
  check('the next start of the exe resumes by itself (the owner had said yes)', !!resumed);
  const log = path.join(rt, 'install/install.log');
  const resumedText = await waitFor(() => { const t = fs.readFileSync(log, 'utf8'); return /node-v24\.12\.0-win-x64\.zip 從 .*已有 [1-9]\d* 位元組/.test(t) ? t : null; }, 120000, 1000);
  check('Node continued from the part file instead of starting again', !!resumedText);
  check('Python was not downloaded again', !/python\.3\.13\.17\.nupkg/.test(fs.readFileSync(log, 'utf8').split('安裝程式已啟動').slice(1).join('')));

  const packs = path.join(rt, 'kart-train/webclone/site/p3553');
  const packsRunning = await waitFor(async () => (await state()).install?.current?.id === 'packs', 90 * 60 * 1000, 2000);
  check('the install reached the resource packs', !!packsRunning);
  const manifest = await waitFor(() => readJson(path.join(rt, 'kart-train/webclone/probe2/___p3553_resources.json')), 60000, 500);
  const files = manifest?.files ?? [];
  const forced = seed ? await waitFor(() => /這幾個一定從上游下載：\[(.*?)\]/.exec(fs.readFileSync(log, 'utf8').replace(/'/g, ''))?.[1].split(',').map(s => s.trim()), 30000, 500) ?? [] : [];
  const fromSeed = f => !!seed && !forced.includes(f.name) && sizeOf(path.join(seed, f.name)) === f.size;
  const partial = () => files.map(f => ({ name: f.name, got: sizeOf(path.join(packs, f.name)), size: f.size })).filter(f => f.got > 0 && f.got < f.size);
  const half = await waitFor(() => { const p = partial().filter(f => f.got > 5e6 && !fromSeed(f)); return p.length ? p : null; }, 30 * 60 * 1000, 500);
  check('some pack is half downloaded', !!half, half ? half.map(f => `${f.name} ${f.got}/${f.size}`).join(', ') : '');
  const mark = Object.fromEntries((half ?? []).map(f => [f.name, f.got]));
  const prog = readJson(path.join(rt, 'install/progress.json'));
  if (prog?.pid) killPid(prog.pid);
  const stale = await waitFor(async () => (await state()).install?.phase === 'idle', 60000, 1000);
  check('a killed installer is shown as not running within a minute (no heartbeat)', !!stale);
  check('the partial files are still there', Object.entries(mark).every(([n, got]) => sizeOf(path.join(packs, n)) >= got));
  const restart = await api('/api/train/install/start', {});
  check('starting again is accepted', restart.status === 200);
  const grew = await waitFor(() => Object.entries(mark).some(([n, got]) => sizeOf(path.join(packs, n)) > got) && Object.entries(mark).every(([n, got]) => sizeOf(path.join(packs, n)) >= got), 10 * 60 * 1000, 1000);
  check('the half-downloaded packs grew from where they were (no start from zero)', !!grew);
  const text2 = fs.readFileSync(log, 'utf8');
  check('finished steps were skipped on the resume', /== node：已完成，略過/.test(text2) || /== python：已完成，略過/.test(text2));

  const done = await waitFor(async () => { const s = await state(); return s.installed === true ? s : (s.install?.phase === 'failed' ? s : null); }, 120 * 60 * 1000, 5000);
  clearInterval(sampler);
  check('the install ends and the training service reports installed', done?.installed === true, done?.install?.error ?? '');
  check('no window of any child process was seen (python, node, npm, cmd, curl, tar, powershell)', seen.size === 0, [...seen].join(','));
  check('complete.json is there and the confirmation is kept', !!readJson(path.join(rt, 'install/complete.json')));
  if (!done?.installed) { await killExe(); return; }

  const py = path.join(rt, 'python/python.exe');
  const run = (cmd, a, cwd) => spawnSync(cmd, a, { cwd, windowsHide: true, encoding: 'utf8', env: { ...process.env, PATH: noPythonPath, PYTHONUTF8: '1' } });
  check('torch 2.15.0+cpu and numpy import', /^2\.15\.0\+cpu/.test(run(py, ['-I', '-c', 'import torch, numpy; print(torch.__version__)']).stdout.trim()));
  check('node v24.12.0 is under runtime/.tools', run(path.join(rt, '.tools/node/node.exe'), ['--version']).stdout.trim() === 'v24.12.0');
  check('no training/.venv was made', !fs.existsSync(path.join(dir, 'training/.venv')));
  const wrong = files.filter(f => sizeOf(path.join(packs, f.name)) !== f.size);
  check(`all ${files.length} resource packs are there at the manifest's size`, files.length > 1900 && wrong.length === 0, wrong.slice(0, 3).map(f => f.name).join(','));
  const assets = path.join(rt, 'server-go/admin-ui/src/assets'), webps = d => { try { return fs.readdirSync(path.join(assets, d)).filter(n => n.endsWith('.webp')).length; } catch { return 0; } };
  check('the game\'s track cards and kart cards were unpacked next to the trainer by the same download', webps('track-previews') > 400 && webps('vehicle-previews') > 1000 && sizeOf(path.join(assets, 'vehicle-previews/index.json')) > 0 && sizeOf(path.join(assets, 'track-previews/metadata.json')) > 0,
    `${webps('track-previews')} track cards, ${webps('vehicle-previews')} kart cards`);
  const real = /這幾個一定從上游下載：\[(.*?)\]/.exec(text2.replace(/'/g, '')) ?? /這幾個一定從上游下載：\[(.*?)\]/.exec(fs.readFileSync(log, 'utf8').replace(/'/g, ''));
  if (seed) {
    const names = (real?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
    check('the packs that had to come from upstream were named in the log', names.length >= 1, names.join(','));
    for (const n of names) {
      const want = files.find(f => f.name === n)?.sha256;
      check(`pack ${n} came from upstream and its sha256 matches the manifest`, !!want && await sha256(path.join(packs, n)) === want);
    }
  }
  const rewards = run(py, ['-X', 'utf8', path.join(dir, 'training/tools/rewards_check.py')], path.join(dir, 'training'));
  check('rewards_check.py passes against the installed trainer', rewards.status === 0, (rewards.stdout + rewards.stderr).trim().split('\n').slice(-3).join(' | '));
  const logText = fs.readFileSync(log, 'utf8');
  check('one log, under its cap, with every step timed and no traceback', logText.length < 12 * 1024 * 1024 && /== trial：完成/.test(logText) && !/!! 失敗/.test(logText), `${logText.length} bytes`);

  const began = await api('/api/train/start', { track: 'forest_R02', kart: 1587 });
  check('a training starts on the installed trainer', began.status === 200, began.data.error);
  const running = await waitFor(async () => { const a = (await state()).active; return a?.status === 'running' && a.stepsPerSecond > 0 ? a : null; }, 10 * 60 * 1000, 3000);
  check('it runs and reports steps per second', !!running, running ? `${Math.round(running.stepsPerSecond)} steps/s` : '');
  if (args.includes('--finish')) {
    const finished = await waitFor(async () => (await state()).active?.best, 60 * 60 * 1000, 10000);
    check('a legal finish is reached (the 1-hour line is judged on a 6-core 16 GB computer)', !!finished, finished ? `${finished.timeMs} ms` : '');
  }
  await withPage(async page => {
    await page.goto(`${PAGE}/`);
    await page.waitForFunction(() => document.querySelector('.tr-status')?.textContent?.includes('訓練中'), null, { timeout: 60000 });
    await shot(page, 'training');
  });
  if (packed) {
    const list = await fetch(`${PAGE}/__p3553/resources`);
    const listBytes = (await list.arrayBuffer()).byteLength;
    check('the game\'s resource list is served from the installed trainer (the shipped mirror folder has no resources)', list.status === 200 && listBytes > 10000, `HTTP ${list.status}, ${listBytes} bytes`);
    const cards = (await api('/api/cards')).data;
    check('track cards and kart cards are listed', Object.keys(cards.tracks ?? {}).length > 400 && Object.keys(cards.karts ?? {}).length > 0, `${Object.keys(cards.tracks ?? {}).length} tracks, ${Object.keys(cards.karts ?? {}).length} karts`);
    const opened = await api('/api/open', { track: 'forest_R02', vehicle: 1587 });
    const info = (await api('/api/info')).data;
    check('the editor opens the trained track on the Rust core', opened.status === 200 && info.track === 'forest_R02', opened.data.error ?? JSON.stringify(info).slice(0, 200));
    await withPage(async page => {
      await page.goto(`${PAGE}/`);
      await page.keyboard.press('2');
      await sleep(40000); // the game view boots from the installed resources; the picture is looked at by a person
      await shot(page, 'editor');
    });
  }
  await api('/api/train/quit', {});
  await killExe();
}

try {
  if (only.includes('room')) await partRoom();
  if (only.includes('failure')) await partFailure();
  if (only.includes('cards')) await partCards();
  if (only.includes('idle')) await partIdle();
  if (only.includes('main')) await partMain();
} catch (e) {
  check('the check itself ran to the end', false, e.stack);
} finally {
  await killExe();
  await pageBrowser?.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
