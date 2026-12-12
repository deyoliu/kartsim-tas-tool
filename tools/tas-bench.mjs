// Issue #8 targets for the TAS tool, measured end to end (docs/rust-exe-plan.md, P0a):
//   seek     < 50 ms   200 seeded random timeline seeks + 200 ◀1/▶1 steps after the snapshots are full
//   memory   < 1 GB    working set and private bytes of every process of the tool: the physics server and the
//                      whole browser instance (main, renderer, GPU, utility). Vite is a dev server that will not
//                      ship in the exe, so it is reported on its own line, outside the total.
//   startup  < 5 s     process launch -> first interactive frame (race shown, a seek presented); snapshots full separately
// Each run starts its own tas-server + Vite on other ports (default 8795/8796, hidden, no windows) and a headless
// Edge with its own profile, so a running TAS tool on 8790/8791 is untouched; everything is killed at the end.
// --exe <path> measures the exe (app/) instead: it is started with KARTSIM_TAS_TEST (window off screen, its own
// WebView2 data folder) and WebView2's DevTools port, and the total is every process under the exe.
// Needs playwright-core: PLAYWRIGHT_CORE=<dir of the package> (as tools/tas-game-parity.mjs).
//   node tools/tas-bench.mjs [--runs 3] [--seeks 200] [--steps 200] [--seed 1] [--api-port 8795] [--web-port 8796]
//                            [--exe app/target/release/kartsim-tas.exe] [--cdp-port 8797] [--snap-every 20]
// Writes runs/bench/tas-bench-<stamp>-r<i>.json per run (and -summary.json for --runs > 1) and prints a table.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchExe } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { values: opt } = parseArgs({ options: {
  runs: { type: 'string', default: '1' }, seeks: { type: 'string', default: '200' }, steps: { type: 'string', default: '200' },
  seed: { type: 'string', default: '1' }, 'api-port': { type: 'string', default: '8795' }, 'web-port': { type: 'string', default: '8796' },
  'full-timeout': { type: 'string', default: '1200' }, exe: { type: 'string' }, 'cdp-port': { type: 'string', default: '8797' }, memdump: { type: 'boolean', default: false },
  'snap-every': { type: 'string' },
} });
const CDP = `http://127.0.0.1:${opt['cdp-port']}`;
const RUNS = Number(opt.runs), SEEKS = Number(opt.seeks), STEPS = Number(opt.steps), SEED = Number(opt.seed);
const API_PORT = Number(opt['api-port']), WEB_PORT = Number(opt['web-port']);
const API = `http://127.0.0.1:${API_PORT}`, WEB = `http://127.0.0.1:${WEB_PORT}`;
const OUT = path.join(root, 'runs/bench');
const GAP_MS = 100; // idle between two seeks: the page fills snapshots while idle, as it does between a user's clicks

const requireFrom = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url);
const { chromium } = requireFrom('playwright-core');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => performance.now();
const up = async url => { try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
async function waitUp(url, what, seconds) {
  const end = now() + seconds * 1000;
  while (now() < end) { if (await up(url)) return now(); await sleep(100); }
  throw new Error(`${what} did not answer ${url} within ${seconds} s`);
}
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function stats(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), q = p => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: s.at(-1), mean: s.reduce((a, b) => a + b, 0) / s.length };
}
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
// The secondary machine has no git (tools/remote_exe_test.sh): the commit is then unknown, the file hashes still say what ran.
const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return 'no git'; } };

// ------------------------------------------------------------------ processes
/** One PowerShell call: every process with its parent, command line and memory counters, plus total CPU. */
function snapshotProcesses() {
  const ps = `$ErrorActionPreference='SilentlyContinue'
$p = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine
$m = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Select-Object IDProcess,Name,WorkingSet,WorkingSetPrivate,PrivateBytes,PercentProcessorTime
$c = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime
@{ procs = $p; mem = $m; cpu = $c } | ConvertTo-Json -Depth 3 -Compress`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  return JSON.parse(out);
}
function tree(snap, rootPids) {
  const kids = new Map();
  for (const p of snap.procs) { if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []); kids.get(p.ParentProcessId).push(p); }
  const byPid = new Map(snap.procs.map(p => [p.ProcessId, p])), seen = new Set(), out = [];
  const walk = pid => { if (seen.has(pid) || !byPid.has(pid)) return; seen.add(pid); out.push(byPid.get(pid)); for (const k of kids.get(pid) ?? []) walk(k.ProcessId); };
  for (const pid of rootPids) walk(pid);
  return out;
}
/** pick(snap) -> { server, browser, shell?, vite? } root pids; total = server + browser + shell (the exe alone). */
/**
 * --memdump (diagnostic): after a full GC, the renderer's and GPU process's memory by allocator (Chromium memory-infra),
 * so the native part of the renderer shows apart. -> { '<process>': [[allocator, MB], ...] }
 */
async function memoryDump(browser, page) {
  const bc = await browser.newBrowserCDPSession(), events = [];
  bc.on('Tracing.dataCollected', e => events.push(...e.value));
  const done = new Promise(r => bc.once('Tracing.tracingComplete', r));
  await bc.send('Tracing.start', { traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], memoryDumpConfig: { triggers: [] } }, transferMode: 'ReportEvents' });
  const session = await page.context().newCDPSession(page);
  for (let i = 0; i < 2; i++) await session.send('HeapProfiler.collectGarbage');
  await bc.send('Tracing.requestMemoryDump', { deterministic: true, levelOfDetail: 'detailed' });
  await bc.send('Tracing.end'); await done;
  await session.detach().catch(() => {}); await bc.detach().catch(() => {});
  const names = new Map(events.filter(e => e.ph === 'M' && e.name === 'process_name').map(e => [e.pid, e.args.name]));
  const mb = h => h ? Math.round(parseInt(h, 16) / 1048576) : 0, out = {};
  for (const d of events.filter(e => e.ph === 'v' && e.args?.dumps)) {
    const name = names.get(d.pid) ?? String(d.pid);
    if (!/Renderer|GPU/i.test(name)) continue;
    const ad = d.args.dumps.allocators ?? {};
    out[`${name} ${d.pid} footprint ${mb(d.args.dumps.process_totals?.private_footprint_bytes)}`] = Object.entries(ad)
      .filter(([k]) => k.split('/').length <= 3 && !/\/(buckets|thread_caches)$/.test(k))
      .map(([k, v]) => [k, mb(v.attrs?.size?.value), mb(v.attrs?.effective_size?.value)]).filter(x => x[1] >= 5).sort((a, b) => b[1] - a[1]).slice(0, 30);
  }
  return out;
}

function measureMemory(pick) {
  const snap = snapshotProcesses(), mem = new Map(snap.mem.map(m => [m.IDProcess, m]));
  const MB = b => Math.round(b / 1048576);
  const group = (pids, deep = true) => {
    const list = (deep ? tree(snap, pids) : snap.procs.filter(p => pids.includes(p.ProcessId))).map(p => {
      const m = mem.get(p.ProcessId) ?? {};
      return { pid: p.ProcessId, name: p.Name, type: /--type=([\w-]+)/.exec(p.CommandLine ?? '')?.[1] ?? (p.Name === 'msedge.exe' ? 'browser' : p.Name),
        ws: MB(Number(m.WorkingSet ?? 0)), wsPrivate: MB(Number(m.WorkingSetPrivate ?? 0)), privateBytes: MB(Number(m.PrivateBytes ?? 0)) };
    });
    const sum = k => list.reduce((a, p) => a + p[k], 0);
    return { ws: sum('ws'), wsPrivate: sum('wsPrivate'), privateBytes: sum('privateBytes'), processes: list };
  };
  const roots = pick(snap);
  const server = group(roots.server), browser = group(roots.browser), shell = group(roots.shell ?? [], false), vite = group(roots.vite ?? []);
  const busiest = snap.mem.filter(m => !['_Total', 'Idle'].includes(m.Name)).sort((a, b) => b.PercentProcessorTime - a.PercentProcessorTime)
    .slice(0, 5).map(m => `${m.Name}(${m.IDProcess}) ${m.PercentProcessorTime}%`);
  const sum = k => server[k] + browser[k] + shell[k];
  return { total: { ws: sum('ws'), wsPrivate: sum('wsPrivate'), privateBytes: sum('privateBytes') },
    server, browser, shell, vite, cpuTotalPercent: Number(snap.cpu), busiest };
}
function killTree(pid) { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ } }

// ------------------------------------------------------------------ in-page helpers (run inside the TAS page)
// Wall time = from the input event to the start of the first animation frame after the one that ran the seek
// (double rAF: that frame has been produced and handed to the compositor). main.ts seeks in its own rAF loop.
const PAGE_HELPERS = () => {
  const w = window, tas = w.__tas, world = tas.world, state = tas.state;
  const raf = () => new Promise(r => requestAnimationFrame(r));
  // A seek that never lands used to hang the run with every process idle: give up after 20 s with what the page saw.
  // The timer races rAF because a page that stops producing frames would otherwise never reach the deadline check.
  const tick = () => Promise.race([raf(), new Promise(r => setTimeout(r, 250))]);
  const afterSeek = async before => {
    const end = performance.now() + 20000;
    let frames = 0;
    while (world.lastSeek === before) {
      if (performance.now() > end) throw new Error(`seek never landed in 20 s: cursor ${state.cursor}, visibility ${document.visibilityState}, rAF frames ${frames}`);
      if (await Promise.race([raf().then(() => true), new Promise(r => setTimeout(() => r(false), 250))])) frames++;
    }
    const placed = performance.now(); await tick(); return placed;
  };
  w.__bench = {
    last: () => tas.store.end(), // the timeline's last frame: the finish plus the outro (#17)
    cursor: () => state.cursor,
    stats() {
      const st = world.game?.stats?.(); if (!st) return null;
      const want = Math.floor(tas.store.end() / st.every) + 1;
      return { ready: st.ready, discovering: st.discovering, every: st.every, keyframes: st.keyframes.length, want, job: st.job, off: world.snapshotsOff,
        full: st.ready && !st.discovering && st.keyframes.length >= want && !world.snapshotsOff };
    },
    snapshotMemory: () => { const m = world.game?.memory?.(); return m ? { snapshots: m.snapshots, entries: m.entries, bytes: m.bytes } : null; },
    /** kind = 'seek' (mousedown on the timeline at `target`) | 'next' | 'prev' (keyboard → / ←). */
    async act(kind, target) {
      const before = world.lastSeek, from = state.cursor;
      const t0 = performance.now();
      if (kind === 'seek') {
        const c = document.querySelector('.tl-canvas'), r = c.getBoundingClientRect(), n = w.__bench.last();
        const x = r.left + (target / n) * r.width;
        c.dispatchEvent(new MouseEvent('mousedown', { clientX: x, clientY: r.top + r.height / 2, bubbles: true }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      } else document.body.dispatchEvent(new KeyboardEvent('keydown', { key: kind === 'next' ? 'ArrowRight' : 'ArrowLeft', bubbles: true }));
      if (state.cursor === from) return { skipped: true };
      const placed = await afterSeek(before);
      const wall = performance.now() - t0, toSeekFrame = placed - t0, ls = world.lastSeek, f = state.cursor;
      const p = world.position(f), t = state.tel;
      const err = p && f < (t.x?.length ?? 0) ? Math.hypot(p.x - t.x[f], p.y - t.y[f], p.z - t.z[f]) : null; // no telemetry in the outro
      return { kind, from, to: f, wall, toSeekFrame, seekMs: ls.ms, seekFrame: ls.frames, seekFrom: ls.from, posErr: err };
    },
    async rafInterval(n = 60) { const t = []; for (let i = 0; i <= n; i++) { await raf(); t.push(performance.now()); } return (t.at(-1) - t[0]) / n; },
    renderer() {
      const g = document.createElement('canvas').getContext('webgl2'), e = g?.getExtension('WEBGL_debug_renderer_info');
      return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : null;
    },
  };
};

// ------------------------------------------------------------------ one run
async function oneRun(index, stamp) {
  if (await up(`${API}/api/info`) || await up(`${WEB}/`)) throw new Error(`port ${API_PORT} or ${WEB_PORT} already answers; stop it first`);
  fs.mkdirSync(path.join(OUT, 'logs'), { recursive: true });
  // Own Vite cache dir: the owner's running Vite uses tas/node_modules/.vite and must not see it rewritten.
  const viteConfig = path.join(OUT, 'vite.config.mjs');
  fs.writeFileSync(viteConfig, `import base from ${JSON.stringify(pathToFileURL(path.join(root, 'tas/vite.config.mjs')).href)};\nexport default { ...base, cacheDir: ${JSON.stringify(path.join(OUT, 'vite-cache').replaceAll('\\', '/'))} };\n`);
  const profile = tempDir('tas-bench-edge');
  const log = name => fs.openSync(path.join(OUT, 'logs', `${stamp}-r${index}-${name}.log`), 'w');
  const node = process.execPath;
  const run = { index, stamp, started: new Date().toISOString(), host: os.hostname(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model,
    git: { head: git('rev-parse', '--short', 'HEAD'), status: git('status', '--porcelain'),
      files: Object.fromEntries(['tools/race-core.mjs', 'tools/keyboard-env.mjs', 'tools/tas-session.mjs', 'tools/tas-server.mjs'].map(f => [f, sha(path.join(root, f))])) },
    errors: [] };
  let server, vite, context, exe, cdp, pick, page, tNav;
  try {
    // ---- startup: t0 = launch of every process (server, Vite and browser start together, as the exe would)
    const t0 = now();
    const ms = t => Math.round(t - t0);
    const watch = p => {
      p.on('pageerror', e => run.errors.push(`pageerror: ${e.message}`));
      p.on('response', r => { if (r.status() >= 400) run.errors.push(`http ${r.status()} ${r.url()}`); });
      p.on('console', m => { if (m.type() === 'error' || /快照還原後/.test(m.text())) run.errors.push(`console.${m.type()}: ${m.text().slice(0, 200)}`); });
    };
    if (opt.exe) {
      ({ proc: exe, browser: cdp, context, page } = await launchExe({ exe: path.resolve(root, opt.exe), chromium, cdpPort: opt['cdp-port'], browserArgs: opt.memdump ? '--enable-memory-infra' : '', profile })
        .then(r => { run.tBrowser = ms(r.tCdp); return r; }));
      watch(page);
      tNav = t0; // the exe navigates by itself
      if (opt['snap-every']) { // the game reads it once, from the parent page, when it loads: load again with it (startup then counts the reload)
        await context.addInitScript(n => { window.__tasSnapEvery = n; }, Number(opt['snap-every']));
        await page.reload();
      }
      pick = snap => {
        const kids = snap.procs.filter(p => p.ParentProcessId === exe.pid);
        return { shell: [exe.pid], server: kids.filter(p => p.Name === 'node.exe').map(p => p.ProcessId),
          browser: kids.filter(p => p.Name === 'msedgewebview2.exe').map(p => p.ProcessId) };
      };
      run.startup = {};
    } else {
      server = spawn(node, ['--import', './src/bootstrap.mjs', '../../../tools/tas-server.mjs', '--port', String(API_PORT)],
        { cwd: path.join(root, 'external/KartSim/kart-ai-lab'), windowsHide: true, stdio: ['ignore', log('server'), log('server.err')] });
      vite = spawn(node, [path.join(root, 'external/KartSim/client/node_modules/vite/bin/vite.js'), '--config', viteConfig],
        { cwd: path.join(root, 'tas'), windowsHide: true, env: { ...process.env, TAS_PORT: String(WEB_PORT), TAS_API_PORT: String(API_PORT) }, stdio: ['ignore', log('vite'), log('vite.err')] });
      const browserUp = chromium.launchPersistentContext(profile, { channel: 'msedge', headless: true, viewport: { width: 1600, height: 900 },
        args: ['--use-angle=d3d11', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] }).then(c => { run.tBrowser = ms(now()); return c; });
      const [tServer, tVite] = await Promise.all([waitUp(`${API}/api/info`, 'tas-server', 300), waitUp(`${WEB}/`, 'vite', 120)]);
      context = await browserUp;
      page = context.pages()[0] ?? await context.newPage();
      watch(page);
      tNav = now();
      if (opt['snap-every']) await context.addInitScript(n => { window.__tasSnapEvery = n; }, Number(opt['snap-every']));
      await page.goto(`${WEB}/`);
      run.startup = { serverUp: ms(tServer), viteUp: ms(tVite) };
      pick = snap => ({ server: [server.pid], vite: [vite.pid],
        browser: snap.procs.filter(p => p.Name === 'msedge.exe' && (p.CommandLine ?? '').includes(profile) && !/--type=/.test(p.CommandLine)).map(p => p.ProcessId) });
    }
    const tUi = page.waitForFunction(() => window.__tasUiReady || /載入失敗/.test(document.body.innerText), null, { timeout: 300000, polling: 50 }).then(() => now());
    await page.waitForFunction(() => window.__tasReady || /載入失敗/.test(document.body.innerText), null, { timeout: 300000, polling: 50 });
    const tReady = now();
    run.startup.uiReady = ms(await tUi); // the editor works; the 3D view may still be loading
    if (!await page.evaluate(() => window.__tasReady)) throw new Error(await page.evaluate(() => document.body.innerText.slice(0, 300)));
    await page.evaluate(PAGE_HELPERS);
    const first = await page.evaluate(() => window.__bench.act('next'));
    const tInteractive = now();
    Object.assign(run.startup, { browserUp: run.tBrowser, navigate: ms(tNav), tasReady: ms(tReady), interactive: ms(tInteractive), firstSeek: first });
    // where the page's startup goes: the TAS page and the game frame start, then each step the game logs (game/entry.ts)
    const epoch = performance.timeOrigin + t0;
    run.startup.phases = await page.evaluate(() => {
      const g = document.querySelector('.ed-view .game-frame')?.contentWindow;
      return [['page', performance.timeOrigin], ['game frame', g?.performance.timeOrigin],
        ...(g?.__gameLog ?? []).map((m, i) => [m.slice(0, 16), g.__gameLogAt?.[i]])];
    }).then(list => list.filter(([, t]) => t).map(([m, t]) => [m, Math.round(t - epoch)]));
    run.gpu = await page.evaluate(() => window.__bench.renderer());
    run.visibility = await page.evaluate(() => document.visibilityState);
    run.memory = { load: measureMemory(pick) };
    if (opt.memdump && cdp) run.memdump = { load: await memoryDump(cdp, page) };

    // ---- snapshots full
    const fullBy = now() + Number(opt['full-timeout']) * 1000;
    let st;
    for (;;) {
      st = await page.evaluate(() => window.__bench.stats());
      if (st?.full || st?.off || now() > fullBy) break;
      await sleep(250);
    }
    if (!st?.full) throw new Error(`snapshots not full: ${JSON.stringify(st)}`);
    run.startup.snapshotsFull = ms(now());
    run.snapshots = { ...st, ...await page.evaluate(() => window.__bench.snapshotMemory()) };
    run.rafIntervalMs = await page.evaluate(() => window.__bench.rafInterval());
    run.memory.full = measureMemory(pick);

    // ---- seeks: random over the race, then ◀1/▶1 in blocks at random places
    const rand = rng(SEED), last = await page.evaluate(() => window.__bench.last());
    const results = { seek: [], next: [], prev: [] };
    let skipped = 0;
    const act = async (kind, target) => {
      const r = await page.evaluate(([k, t]) => window.__bench.act(k, t), [kind, target]);
      if (r.skipped) { skipped++; return null; }
      await sleep(GAP_MS);
      return r;
    };
    while (results.seek.length < SEEKS) { const r = await act('seek', Math.floor(rand() * (last + 1))); if (r) results.seek.push(r); }
    const BLOCK = 25;
    while (results.next.length + results.prev.length < STEPS) {
      await act('seek', Math.floor(BLOCK + rand() * (last - 2 * BLOCK)));
      for (let i = 0; i < BLOCK; i++) { const r = await act('next'); if (r) results.next.push(r); }
      for (let i = 0; i < BLOCK; i++) { const r = await act('prev'); if (r) results.prev.push(r); }
    }
    run.memory.afterSeeks = measureMemory(pick);
    // diagnostic, not a target: the same after a forced full GC, so garbage V8 has not collected yet shows apart
    const session = await page.context().newCDPSession(page);
    for (let i = 0; i < 2; i++) await session.send('HeapProfiler.collectGarbage');
    run.memory.afterGc = { ...measureMemory(pick), jsHeapMB: Math.round((await session.send('Runtime.getHeapUsage')).usedSize / 1048576) };
    await session.detach().catch(() => {});
    if (opt.memdump && cdp) run.memdump = { ...run.memdump, afterSeeks: await memoryDump(cdp, page) };
    const all = [...results.seek, ...results.next, ...results.prev];
    run.seek = Object.fromEntries(Object.entries({ random: results.seek, step: [...results.next, ...results.prev], next: results.next, prev: results.prev })
      .map(([k, rs]) => [k, { wall: stats(rs.map(r => r.wall)), toSeekFrame: stats(rs.map(r => r.toSeekFrame)), lastSeek: stats(rs.map(r => r.seekMs)) }]));
    run.seekChecks = { skipped, wrongFrame: all.filter(r => r.seekFrame !== r.to).length,
      maxPosErr: Math.max(...all.map(r => r.posErr ?? 0)), fromGo: results.seek.filter(r => r.seekFrom === 0 && r.to > 60).length,
      snapshotsOff: (await page.evaluate(() => window.__bench.stats())).off };
    run.raw = results;
  } finally {
    if (exe) {
      await cdp?.close().catch(() => {});
      // Only the exe itself, as a crash would: its job object must take the physics server with it.
      try { execFileSync('taskkill', ['/PID', String(exe.pid), '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
      await sleep(1500);
      const left = snapshotProcesses().procs.filter(p => (p.CommandLine ?? '').includes(profile) || (p.CommandLine ?? '').includes('tas-server.mjs') && p.ParentProcessId === exe.pid);
      run.portsFreed = !(await up(`${CDP}/json/version`)) && left.length === 0;
      run.leftover = left.map(p => `${p.Name} ${p.ProcessId}`);
    } else {
      await context?.close().catch(() => {});
      for (const p of [server, vite]) if (p?.pid) killTree(p.pid);
      await sleep(500);
      run.portsFreed = !(await up(`${API}/api/info`)) && !(await up(`${WEB}/`));
    }
    removeTemp(profile);
  }
  return run;
}

// ------------------------------------------------------------------ report
const f0 = x => (x == null ? '-' : Math.round(x).toString());
function table(run) {
  const m = run.memory, s = run.seek;
  return [
    `run ${run.index}  head ${run.git.head}  race-core ${run.git.files['tools/race-core.mjs']}  gpu ${run.gpu}  rAF ${run.rafIntervalMs?.toFixed(1)} ms`,
    `  startup  ${opt.exe ? 'exe' : `server ${run.startup.serverUp}  vite ${run.startup.viteUp}`}  editor ready ${run.startup.uiReady}  page ready ${run.startup.tasReady}  interactive ${run.startup.interactive}  snapshots full ${run.startup.snapshotsFull} ms`,
    `  phases   ${(run.startup.phases ?? []).map(([m, t]) => `${m} ${t}`).join(' | ')}`,
    `  seek     random   wall p50/p95/max ${f0(s.random.wall.p50)}/${f0(s.random.wall.p95)}/${f0(s.random.wall.max)}  lastSeek ${f0(s.random.lastSeek.p50)}/${f0(s.random.lastSeek.p95)}/${f0(s.random.lastSeek.max)}  input->seek frame p50 ${f0(s.random.toSeekFrame.p50)} ms`,
    `           ◀1/▶1    wall p50/p95/max ${f0(s.step.wall.p50)}/${f0(s.step.wall.p95)}/${f0(s.step.wall.max)}  lastSeek ${f0(s.step.lastSeek.p50)}/${f0(s.step.lastSeek.p95)}/${f0(s.step.lastSeek.max)}  input->seek frame p50 ${f0(s.step.toSeekFrame.p50)} ms`,
    ...['load', 'full', 'afterSeeks', 'afterGc'].filter(k => m[k]).map(k => `  memory   ${k.padEnd(10)} total ws ${m[k].total.ws} / priv ${m[k].total.privateBytes} MB  (server ${m[k].server.ws}/${m[k].server.privateBytes}, browser ${m[k].browser.ws}/${m[k].browser.privateBytes} in ${m[k].browser.processes.length} procs; exe ${m[k].shell.ws}; vite ${m[k].vite.ws}/${m[k].vite.privateBytes})  cpu ${m[k].cpuTotalPercent}%${m[k].jsHeapMB ? `  js heap ${m[k].jsHeapMB} MB` : ''}`),
    `  snaps    every ${run.snapshots.every}  keyframes ${run.snapshots.keyframes}  snapshots ${run.snapshots.snapshots}  entries ${run.snapshots.entries}  typed arrays ${f0(run.snapshots.bytes / 2 ** 20)} MB`,
    `  checks   errors ${run.errors.length}  skipped ${run.seekChecks.skipped}  wrong frame ${run.seekChecks.wrongFrame}  max pos err ${run.seekChecks.maxPosErr.toExponential(1)} m  snapshotsOff ${run.seekChecks.snapshotsOff}  ports freed ${run.portsFreed}`,
  ].join('\n');
}
function summary(runs) {
  const pick = {
    'startup.uiReady': r => r.startup.uiReady, 'startup.interactive': r => r.startup.interactive, 'startup.snapshotsFull': r => r.startup.snapshotsFull,
    'seek.random.wall.p50': r => r.seek.random.wall.p50, 'seek.random.wall.p95': r => r.seek.random.wall.p95,
    'seek.random.lastSeek.p50': r => r.seek.random.lastSeek.p50, 'seek.random.lastSeek.p95': r => r.seek.random.lastSeek.p95,
    'seek.step.wall.p50': r => r.seek.step.wall.p50, 'seek.step.wall.p95': r => r.seek.step.wall.p95,
    'seek.step.lastSeek.p50': r => r.seek.step.lastSeek.p50, 'seek.step.lastSeek.p95': r => r.seek.step.lastSeek.p95,
    'memory.load.total.ws': r => r.memory.load.total.ws, 'memory.full.total.ws': r => r.memory.full.total.ws,
    'memory.full.total.privateBytes': r => r.memory.full.total.privateBytes, 'memory.afterSeeks.total.ws': r => r.memory.afterSeeks.total.ws,
    'memory.full.server.ws': r => r.memory.full.server.ws, 'memory.full.browser.ws': r => r.memory.full.browser.ws,
  };
  return Object.fromEntries(Object.entries(pick).map(([k, f]) => {
    const v = runs.map(f), s = [...v].sort((a, b) => a - b), med = s[Math.floor(s.length / 2)];
    return [k, { values: v.map(x => Math.round(x * 10) / 10), median: med, spread: med ? (s.at(-1) - s[0]) / med : 0 }];
  }));
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
fs.mkdirSync(OUT, { recursive: true });
const runs = [];
for (let i = 1; i <= RUNS; i++) {
  const r = await oneRun(i, stamp);
  fs.writeFileSync(path.join(OUT, `tas-bench-${stamp}-r${i}.json`), JSON.stringify(r, null, 1));
  console.log(table(r));
  runs.push(r);
}
if (runs.length > 1) {
  const s = summary(runs);
  fs.writeFileSync(path.join(OUT, `tas-bench-${stamp}-summary.json`), JSON.stringify(s, null, 1));
  console.log('\nmetric                              values                 median   spread');
  for (const [k, v] of Object.entries(s)) console.log(`${k.padEnd(36)}${v.values.join(' / ').padEnd(23)}${String(Math.round(v.median)).padStart(6)}   ${(v.spread * 100).toFixed(1)}%`);
}
console.log(`\nwritten to ${path.relative(root, OUT)}/tas-bench-${stamp}-*.json`);
