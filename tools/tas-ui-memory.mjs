// What the TAS exe costs the computer it runs on, page state by page state: memory, processor time and how smoothly the 訓練 page's
// replay plays. One exe at a time, window off screen (KARTSIM_TAS_TEST), its own WebView2 data, port 8794 (never 8792).
//   node tools/tas-ui-memory.mjs --exe <exe> [--label name] [--json out.json] [--states train-prep:60,editor-prep,editor:60,train:180,records:60,minimized:60]
//        [--prep-limit 900] [--dump] [--profile <state> [--profile-seconds 10]] [--cdp-port 8797] [--layout ed=wide,tr=replay,rec=cards]
// Each state is <name>[:seconds]; editor-prep has no length: it runs until the editor's background preparation (its keyframes) is done.
//   train-prep  the 訓練 page with the replay playing, before the editor's preparation is done (right after start)
//   editor-prep the 編輯器 page until its preparation is done (seconds it took, processor time per minute)
//   editor      the 編輯器 page, idle
//   train       the 訓練 page with the replay playing
//   records     the 賽道紀錄 page
//   minimized   the window minimized (ShowWindow SW_SHOWMINNOACTIVE: no focus taken) with the 訓練 page shown
//   picker      the 選賽道與車 dialog open over the 訓練 page, after its pictures loaded (tas/src/cards.ts); picker-closed: closed again
//               (state order train, picker, picker-closed shows what opening it once costs and what stays held)
// A build from before the #29 rework has no tabs: its states are editor-prep, editor and minimized only.
// For every state:
//   cpu        processor seconds per minute used by the exe and its WebView2 processes, by kind (exe, browser, gpu, renderer, utility),
//              from the processes' own CPU-time counters (a training competing for the cores does not change what the tool used);
//              `others` is every other process on the machine, so the load the tool shared the machine with is on record
//   memory     working set and private bytes by kind at the end of the state, after a full garbage collection of the page (memoryNoGc:
//              before it), and the total every 20 s
//   heap       the page renderer's JS heap (one V8 heap: the game views are same-origin iframes of the page, so they share it)
//   snapshots  the editor's keyframes: how many, and the bytes of typed arrays they hold (driver.memory())
//   replay     (訓練 states) game frames advanced per second of wall time (real time = 62.5), pictures drawn per second, the longest
//              gap between two pictures and the 95th percentile gap: sampled on every animation frame of the page
// --dump: at the end, the renderer's and GPU process's memory by allocator (Chromium memory-infra, after a full GC).
// --profile <state>: a CPU profile (10 s, --profile-seconds) of the page's thread at the start of that state, self time by script file (not a reported number:
// the profiler slows the page down).
// --lite on|off: before anything else sets the page's 輕量 preference (localStorage tas:prefs) and reloads the page, so both values start from a
//   page loaded once the same way. With `on` no game view is loaded: the states that need the editor's preparation (train-prep, editor-prep) are
//   dropped, the replay is not waited for or measured, and the label gets " lite". Run the two interleaved and join them with --table.
// --layout ed=wide,tr=replay,rec=cards: like --lite, before anything else sets the page's layouts (localStorage tas:prefs, ed = editor: wide three lanes, tr = training: replay tiles,
//   rec = records: cards list) and reloads the page; the label gets the layouts. Compare with a run of the default layout the same way.
// --table <run.json...>: no exe; prints the median [range] of each number per label and state over the given runs (a Markdown table).
// The exe starts with KARTSIM_TRAIN_PORT / KARTSIM_TRAIN_ROOT of the smoke service (so the same track opens).
// Needs playwright-core (PLAYWRIGHT_CORE=<package dir>).
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchExe, exited } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const flag = name => args.includes(`--${name}`);
const exe = path.resolve(root, opt('exe', 'app/target/release/kartsim-tas.exe'));
const liteOpt = opt('lite', null), lite = liteOpt === 'on';
if (liteOpt !== null && !['on', 'off'].includes(liteOpt)) throw new Error('--lite takes on or off');
const layoutOpt = opt('layout', null), layouts = Object.fromEntries((layoutOpt ?? '').split(',').filter(Boolean).map(p => p.split('=')));
const LAYOUT_KEYS = { ed: 'editor', tr: 'train', rec: 'records' };
if (Object.keys(layouts).some(k => !LAYOUT_KEYS[k])) throw new Error('--layout takes ed=, tr= and rec=');
const label = opt('label', path.basename(exe) + (lite ? ' lite' : '') + (layoutOpt ? ` ${layoutOpt}` : '')), prepLimit = Number(opt('prep-limit', '900')), profileState = opt('profile', null), profileSeconds = Number(opt('profile-seconds', '10'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MB = b => Math.round(b / 1048576);

// --layout ed=wide,tr=replay,rec=cards: like --lite, before anything else sets the page's layouts (localStorage tas:prefs, ed = editor: wide three lanes, tr = training: replay tiles,
//   rec = records: cards list) and reloads the page; the label gets the layouts. Compare with a run of the default layout the same way.
// --table <run.json...>: no exe; the median and range of each number per label and state over the given runs.
if (flag('table')) {
  const runs = args.slice(args.indexOf('--table') + 1).filter(a => !a.startsWith('--')).map(f => JSON.parse(fs.readFileSync(path.resolve(root, f), 'utf8')));
  const cols = [['tool cpu-s/min', r => r.cpu.tool], ['renderer', r => r.cpu.renderer ?? 0], ['gpu', r => r.cpu.gpu ?? 0], ['private MB', r => r.memory.priv],
    ['ws MB', r => r.memory.ws], ['heap MB', r => r.heapMB?.used], ['seconds', r => r.seconds], ['frames/s', r => r.replay?.framesPerSecond],
    ['pictures/s', r => r.replay?.picturesPerSecond], ['longest gap ms', r => r.replay?.longestGapMs], ['others cpu-s/min', r => r.cpu.others]];
  const groups = new Map();
  for (const run of runs) for (const row of run.states) { const k = `${run.label}|${row.state}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(row); }
  const cell = v => { const s = v.filter(x => x != null).sort((a, b) => a - b); if (!s.length) return '—'; const m = s[Math.floor((s.length - 1) / 2)]; return s.length > 1 ? `${m} [${s[0]}–${s.at(-1)}]` : String(m); };
  process.stdout.write(`| label | state | n | ${cols.map(c => c[0]).join(' | ')} |\n|${'---|'.repeat(cols.length + 3)}\n`);
  for (const [k, rows] of groups) process.stdout.write(`| ${k.replace('|', ' | ')} | ${rows.length} | ${cols.map(([, f]) => cell(rows.map(f))).join(' | ')} |\n`);
  process.exit(0);
}

const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const profile = tempDir('tas-mem');
process.env.KARTSIM_TAS_PORT ??= '8794';

// ---------------------------------------------------------------- processes
/** Every process on the machine with its CPU time (s) and memory; `mine` marks the exe and its WebView2 processes (by data folder). */
function processes(pid) {
  const list = JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine,WorkingSetSize,PrivatePageCount,KernelModeTime,UserModeTime | ConvertTo-Json -Compress'],
  { windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 26 }));
  const key = profile.toLowerCase();
  return list.map(p => {
    const cmd = p.CommandLine ?? '', mine = p.ProcessId === pid || cmd.toLowerCase().includes(key);
    const type = /--type=([\w-]+)/.exec(cmd)?.[1], sub = /--utility-sub-type=([\w.]+)/.exec(cmd)?.[1];
    const kind = !mine ? 'others' : p.ProcessId === pid ? 'exe' : !type ? 'browser' : type === 'gpu-process' ? 'gpu' : type === 'utility' ? `utility ${sub?.split('.')[0] ?? ''}`.trim() : type;
    return { pid: p.ProcessId, name: p.Name, kind, mine, cpu: (Number(p.KernelModeTime ?? 0) + Number(p.UserModeTime ?? 0)) / 1e7, ws: Number(p.WorkingSetSize ?? 0), priv: Number(p.PrivatePageCount ?? 0) };
  }).filter(p => p.pid !== 0 && p.name !== 'System Idle Process');
}
/** CPU seconds per minute by kind between two samples (a process that started meanwhile counts from 0). */
function cpuBetween(a, b, seconds) {
  const before = new Map(a.map(p => [p.pid, p.cpu])), out = {};
  for (const p of b) { const d = p.cpu - (before.get(p.pid) ?? 0); if (d > 0) out[p.kind] = (out[p.kind] ?? 0) + d; }
  const perMin = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Math.round(v / seconds * 60 * 10) / 10]));
  perMin.tool = Math.round(Object.entries(out).filter(([k]) => k !== 'others').reduce((s, [, v]) => s + v, 0) / seconds * 60 * 10) / 10;
  return perMin;
}
function memoryOf(list) {
  const out = { ws: 0, priv: 0, byKind: {} };
  for (const p of list.filter(x => x.mine)) {
    out.ws += p.ws; out.priv += p.priv;
    const k = out.byKind[p.kind] ??= { n: 0, ws: 0, priv: 0 };
    k.n++; k.ws += p.ws; k.priv += p.priv;
  }
  return { ws: MB(out.ws), priv: MB(out.priv), byKind: Object.fromEntries(Object.entries(out.byKind).map(([k, v]) => [k, { n: v.n, ws: MB(v.ws), priv: MB(v.priv) }])) };
}

/** Minimizes (7 = SW_SHOWMINNOACTIVE) or restores (4 = SW_SHOWNOACTIVATE) the exe's window without taking the focus. */
function showWindow(pid, cmd) {
  execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -Name W -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);'; $h = (Get-Process -Id ${pid}).MainWindowHandle; if ($h -eq 0) { throw 'no window' }; [void][U.W]::ShowWindow($h, ${cmd})`], { windowsHide: true, stdio: 'ignore' });
}

// ---------------------------------------------------------------- in the page
/** The editor's background preparation: keyframes made of how many it wants, and whether discovery still runs. */
const prepOf = page => page.evaluate(() => {
  const t = window.__tas, g = t.world.game;
  if (!g) return null;
  const st = g.stats(), finish = t.state.info?.finishFrame;
  const end = t.store?.end ? t.store.end() : finish != null ? finish + 500 : t.state.inputs.length;
  const want = Math.floor(end / st.every) + 1;
  return { ready: st.ready, discovering: st.discovering, keyframes: st.keyframes.length, want, done: st.ready && !st.discovering && st.keyframes.length >= want };
});
const snapshotsOf = page => page.evaluate(() => { const m = window.__tas.world.game?.memory?.(); return m ? { snapshots: m.snapshots, typedArrayMB: Math.round(m.bytes / 1048576) } : null; });
const visibilityOf = page => page.evaluate(() => [document.visibilityState, ...[...document.querySelectorAll('iframe.game-frame')].map(f => f.contentDocument?.visibilityState ?? '?')].join(' '));

/** Starts recording the replay on every animation frame of the page; replayStop() returns the numbers. */
const replayStart = page => page.evaluate(() => {
  const frame = (document.querySelector('.page[data-page="train"] iframe.game-frame') ?? document.querySelector('.ed-view iframe.game-frame'));
  // loops: the picture after the race went back to GO (the game's own 7 s countdown is simulated again first) and the gap before it
  const r = window.__replayProbe = { t0: performance.now(), frames: 0, pictures: [], loops: [], last: null, on: true };
  const step = () => {
    if (!r.on) return;
    const c = frame?.contentWindow?.__game?.cursor;
    if (typeof c === 'number' && c >= 0) {
      if (r.last !== null && c !== r.last) {
        const now = performance.now();
        if (c < r.last) r.loops.push([r.pictures.length, Math.round(now - (r.pictures.at(-1) ?? now))]);
        r.frames += c > r.last ? c - r.last : c; r.pictures.push(now);
      }
      r.last = c;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
});
const replayStop = page => page.evaluate(() => {
  const r = window.__replayProbe; r.on = false;
  // gaps between pictures within one run of the race; the gap at a loop back to GO is reported apart (loopGapsMs)
  const loopAt = new Set(r.loops.map(([i]) => i));
  const within = r.pictures.slice(1).map((t, i) => [t - r.pictures[i], t, i + 1]).filter(([, , i]) => !loopAt.has(i));
  const seconds = (performance.now() - r.t0) / 1000, gaps = within.map(([g]) => g).sort((a, b) => a - b);
  const long = within.filter(([g]) => g >= 100).map(([g, t]) => `${Math.round(g)}@${Math.round((t - r.t0) / 100) / 10}s`);
  return { seconds: Math.round(seconds), framesPerSecond: Math.round(r.frames / seconds * 10) / 10, picturesPerSecond: Math.round(r.pictures.length / seconds * 10) / 10,
    longestGapMs: Math.round(gaps.at(-1) ?? 0), p95GapMs: Math.round(gaps[Math.floor(gaps.length * 0.95)] ?? 0), over100: long.length, long: long.slice(0, 40), loopGapsMs: r.loops.map(([, g]) => g) };
});

async function cpuProfile(page, ms) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }); await cdp.send('Profiler.start');
  await sleep(ms);
  const { profile: p } = await cdp.send('Profiler.stop'); await cdp.detach().catch(() => undefined);
  const dt = new Map(), files = new Map(), fns = new Map();
  for (let i = 0; i < p.samples.length; i++) dt.set(p.samples[i], (dt.get(p.samples[i]) ?? 0) + (p.timeDeltas[i] ?? 0) / 1000);
  let busy = 0;
  for (const node of p.nodes) {
    const t = dt.get(node.id) ?? 0, cf = node.callFrame;
    if (!t || cf.functionName === '(idle)') continue;
    const file = cf.url ? cf.url.replace(/^https?:\/\/[^/]+/, '') : `(${cf.functionName || 'native'})`;
    busy += t; files.set(file, (files.get(file) ?? 0) + t);
    const fn = `${cf.functionName || '(anonymous)'} ${file}:${cf.lineNumber + 1}`; fns.set(fn, (fns.get(fn) ?? 0) + t);
  }
  const top = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([name, t]) => [name, Math.round(t)]);
  return { wallMs: ms, busyMs: Math.round(busy), files: top(files, 10), functions: top(fns, 15) };
}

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
    const ad = d.args.dumps.allocators ?? {};
    out[`${name} ${d.pid} footprint ${mb(d.args.dumps.process_totals?.private_footprint_bytes)}`] = Object.entries(ad)
      .filter(([k]) => k.split('/').length <= 2 && !/\/(buckets|thread_caches)$/.test(k))
      .map(([k, v]) => [k, mb(v.attrs?.size?.value)]).filter(x => x[1] >= 5).sort((a, b) => b[1] - a[1]).slice(0, 20);
  }
  return out;
}

// ---------------------------------------------------------------- run
const { proc, browser, page } = await launchExe({ exe, chromium, cdpPort: opt('cdp-port', '8797'), profile, browserArgs: flag('dump') ? '--enable-memory-infra' : '' });
const result = { label, exe: path.relative(root, exe), started: new Date().toISOString(), states: [] };
const heap = await page.context().newCDPSession(page);
try {
  if (liteOpt !== null || layoutOpt !== null) {
    await page.evaluate(([on, set, keys, setLite]) => {
      const p = JSON.parse(localStorage.getItem('tas:prefs') ?? '{}');
      const layout = { ...(p.layout ?? {}), ...Object.fromEntries(Object.entries(set).map(([k, v]) => [keys[k], v])) };
      localStorage.setItem('tas:prefs', JSON.stringify({ ...p, layout, ...(setLite ? { lite: on } : {}) }));
    }, [lite, layouts, LAYOUT_KEYS, liteOpt !== null]);
    await page.reload();
  }
  await page.waitForFunction(() => window.__tasReady === true, null, { timeout: 300000, polling: 300 });
  await page.waitForFunction(() => window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 120000, polling: 300 });
  const ready = Date.now();
  const tabbed = await page.locator('.tab[data-page="train"]').count() > 0;
  result.page = tabbed ? 'four tabs' : 'before the rework';
  if (lite) {
    const framed = await page.evaluate(() => [...document.querySelectorAll('iframe.game-frame')].length);
    if (framed) throw new Error(`輕量 is on but ${framed} game view iframe(s) exist`);
    result.lite = true;
  }
  result.track = await page.evaluate(() => `${window.__tas.state.info.track} ${window.__tas.state.info.vehicle}, ${window.__tas.state.info.finishFrame} frames`);
  const wanted = opt('states', tabbed ? 'train-prep:60,editor-prep,editor:60,train:180,records:60,minimized:60' : 'editor-prep,editor:180,minimized:60').split(',')
    .map(s => { const [name, sec] = s.split(':'); return { name, seconds: sec ? Number(sec) : null }; })
    .filter(s => tabbed || !['train-prep', 'train', 'records'].includes(s.name))
    .filter(s => !lite || !['train-prep', 'editor-prep'].includes(s.name)); // 輕量 prepares no keyframes and plays no replay
  const show = async id => { if (tabbed) { await page.locator(`.tab[data-page="${id}"]`).click(); await sleep(300); } };
  const replayPlaying = () => page.evaluate(() => { const g = (document.querySelector('.page[data-page="train"] iframe.game-frame') ?? document.querySelector('.ed-view iframe.game-frame'))?.contentWindow?.__game; return !!g && g.cursor > 0 && !!document.querySelector('.tr-replay')?.dataset.best; });
  let minimized = false;

  for (const st of wanted) {
    const row = { state: st.name };
    if (st.name === 'train-prep' || st.name === 'train') {
      await show('train');
      const t = Date.now();
      for (const end = Date.now() + 240000; !lite && Date.now() < end && !await replayPlaying(); await sleep(250));
      row.replayWaitS = Math.round((Date.now() - t) / 100) / 10;
    } else if (st.name === 'editor-prep' || st.name === 'editor') await show('editor');
    else if (st.name === 'records') await show('records');
    else if (st.name === 'picker') { // the picker open over the 訓練 page, its pictures loaded (cards.ts), then held
      await show('train');
      await page.locator('.status .sb-kart').click();
      await page.locator('.picker-grid').waitFor({ timeout: 10000 });
      await sleep(4000);
      row.pictures = await page.evaluate(() => { const imgs = [...document.querySelectorAll('.pick-item img.pick-img')]; return { rows: imgs.length, loaded: imgs.filter(i => i.complete && i.naturalWidth > 0).length, widest: Math.max(0, ...imgs.map(i => i.naturalWidth)) }; });
    } else if (st.name === 'picker-closed') { await page.keyboard.press('Escape'); await show('train'); }
    else if (st.name === 'minimized') { await show('train'); showWindow(proc.pid, 7); minimized = true; await sleep(1000); row.visibility = await visibilityOf(page); }
    if (profileState === st.name) row.profile = await cpuProfile(page, profileSeconds * 1000);
    row.prepBefore = await prepOf(page);
    row.atS = Math.round((Date.now() - ready) / 1000);
    const replay = st.name.startsWith('train') && !lite;
    if (replay) await replayStart(page);
    const first = processes(proc.pid), t0 = Date.now(), memory = [];
    const until = st.seconds !== null ? t0 + st.seconds * 1000 : t0 + prepLimit * 1000;
    for (let next = t0 + 20000; Date.now() < until;) {
      if (st.seconds === null && (await prepOf(page))?.done) break;
      await sleep(Math.min(2000, Math.max(0, until - Date.now())));
      if (Date.now() >= next) { memory.push([Math.round((Date.now() - ready) / 1000), memoryOf(processes(proc.pid)).priv]); next += 20000; }
    }
    if (replay) row.replay = await replayStop(page);
    const end = processes(proc.pid), seconds = (Date.now() - t0) / 1000;
    row.seconds = Math.round(seconds);
    row.cpu = cpuBetween(first, end, seconds);
    row.memoryNoGc = memoryOf(end);
    // a full collection first, so two runs compare what is held rather than when the collector last ran
    for (let i = 0; i < 2; i++) await heap.send('HeapProfiler.collectGarbage').catch(() => undefined);
    await sleep(1000);
    row.memory = memoryOf(processes(proc.pid));
    row.privTimeline = memory; // [seconds since ready, private MB of the tool]
    const h = await heap.send('Runtime.getHeapUsage').catch(() => null);
    row.heapMB = h ? { used: MB(h.usedSize), total: MB(h.totalSize), backing: h.backingStorageSize != null ? MB(h.backingStorageSize) : undefined } : null;
    row.snapshots = await snapshotsOf(page);
    row.prep = await prepOf(page);
    if (st.name === 'editor-prep') row.prepDone = !!row.prep?.done;
    if (minimized) { showWindow(proc.pid, 4); minimized = false; await sleep(500); }
    result.states.push(row);
    process.stdout.write(`${st.name.padEnd(12)} ${String(row.seconds).padStart(4)} s  tool ${String(row.cpu.tool).padStart(5)} cpu-s/min (renderer ${row.cpu.renderer ?? 0}, gpu ${row.cpu.gpu ?? 0}, browser ${row.cpu.browser ?? 0}, exe ${row.cpu.exe ?? 0}; others ${row.cpu.others ?? 0})  `
      + `private ${row.memory.priv} MB, ws ${row.memory.ws} MB, heap ${row.heapMB?.used ?? '?'} MB, keyframes ${row.prep?.keyframes ?? '?'}/${row.prep?.want ?? '?'}`
      + (row.replay ? `  replay ${row.replay.framesPerSecond} frames/s, ${row.replay.picturesPerSecond} pictures/s, longest gap ${row.replay.longestGapMs} ms, ${row.replay.over100} gaps ≥ 100 ms${row.replay.loopGapsMs.length ? `, back to GO ${row.replay.loopGapsMs.join('/')} ms` : ''}` : '')
      + (row.visibility ? `  visibility ${row.visibility}` : '') + (row.pictures ? `  pictures ${row.pictures.loaded}/${row.pictures.rows} loaded, widest ${row.pictures.widest} px` : '') + '\n');
  }
  if (flag('dump')) result.dump = await memoryDump(browser, page);
} finally {
  await heap.detach().catch(() => undefined);
  await browser.close().catch(() => undefined);
  try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  await exited(proc, 15000);
  removeTemp(profile);
}
process.stdout.write(JSON.stringify(result, null, 1) + '\n');
if (opt('json', null)) fs.writeFileSync(path.resolve(root, opt('json', '')), JSON.stringify(result, null, 1));
