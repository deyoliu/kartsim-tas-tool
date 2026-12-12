// What the owner does in the exe, checked end to end (issue #8): the race loads, playback runs, an edit goes
// through /api, a bruteforce and an auto-advance run, an export can be downloaded, no Node runs, and closing the
// window leaves no process behind.
// Needs playwright-core (PLAYWRIGHT_CORE=<dir of the package>). Exits 1 on any failed check.
//   node tools/tas-exe-smoke.mjs [--exe TAS工具.exe] [--cdp-port 8797] [--no-system-node] [--parity] [--pages]
// --parity also runs tools/tas-game-parity.mjs on the exe (its own headless Edge, ~1 min): the game's own race in the
// browser against the exe's telemetry, which the Rust core computes (P2d).
// --pages also runs the page checks tools/tas-edit-seek.mjs (#2), tas-hud-check.mjs (#7, ~5 min) and tas-audio-sync.mjs (#6) on the exe.
// --no-system-node removes every folder with a node.exe from the exe's PATH: it must not need Node.
// Last, the exe opens again on the same WebView2 data: the page keeps its origin (port 8792), so what it stored in
// localStorage (best records, branches, edited checkpoints) is still there (#17).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { launchExe, exited } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { values: opt } = parseArgs({ options: { exe: { type: 'string', default: 'TAS工具.exe' }, 'cdp-port': { type: 'string', default: '8797' }, 'no-system-node': { type: 'boolean', default: false }, parity: { type: 'boolean', default: false }, pages: { type: 'boolean', default: false } } });
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const processes = () => JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 }));

const profile = tempDir('tas-exe-smoke');
const exportName = `exe-smoke-測試-${Date.now()}`; // a CJK name: the download's %-decoding and filename* encoding
const { proc, browser, page } = await launchExe({ exe: path.resolve(root, opt.exe), chromium, cdpPort: opt['cdp-port'], profile, noSystemNode: opt['no-system-node'] });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
try {
  await page.waitForFunction(() => window.__tasUiReady || /載入失敗/.test(document.body.innerText), null, { timeout: 300000, polling: 50 });
  const early = await page.evaluate(() => !window.__tasReady);
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
  const cursor = await page.evaluate(() => window.__tas.state.cursor);
  check('the editor works while the 3D view loads', early && cursor === 3, `3D still loading: ${early}, cursor ${cursor} after three →`);
  await page.waitForFunction(() => window.__tasReady || /載入失敗/.test(document.body.innerText), null, { timeout: 300000, polling: 100 });
  const shown = await page.evaluate(() => window.__tas.world.lastSeek?.frames);
  check('the 3D view then shows that frame', shown === 3, `3D view at frame ${shown}`);
  const info = await page.evaluate(() => ({ ready: window.__tasReady === true, finish: window.__tas.state.info?.finishFrame, frames: window.__tas.state.inputs.length }));
  check('race loads', info.ready && info.finish > 0, `finish frame ${info.finish}, ${info.frames} input frames`);
  const kids = processes().filter(p => p.ParentProcessId === proc.pid);
  check('no Node runs', !kids.some(p => p.Name === 'node.exe'), kids.map(p => p.Name).join(', '));

  // Once discovery is done, go back to the start while the wheels raise dust (frame ~20), then play 2 s: the 3D view must
  // keep up. Restoring GO under live road dust once froze it; discovery's comparison once held playback at ~10 fps.
  await page.waitForFunction(() => window.__tas.world.game?.stats().discovering === false, null, { timeout: 300000, polling: 500 });
  const follow = await page.evaluate(async () => {
    const key = k => window.dispatchEvent(new KeyboardEvent('keydown', { key: k })), wait = ms => new Promise(r => setTimeout(r, ms));
    key(' '); await wait(300); key(' '); key('Home'); await wait(200);
    let paints = 0, on = true;
    const paint = () => { paints++; if (on) requestAnimationFrame(paint); };
    requestAnimationFrame(paint);
    key(' '); await wait(2000); key(' '); on = false;
    return { cursor: window.__tas.state.cursor, shown: window.__tas.world.lastSeek.frames, fps: paints / 2 };
  });
  check('the 3D view follows playback from the start', follow.cursor > 60 && follow.shown >= follow.cursor - 8 && follow.fps >= 30,
    `cursor ${follow.cursor}, 3D at ${follow.shown}, ${follow.fps} paints/s`);

  await page.keyboard.press(' ');
  await sleep(2000);
  const played = await page.evaluate(() => ({ playing: window.__tas.state.playing, cursor: window.__tas.state.cursor }));
  await page.keyboard.press(' ');
  check('Space plays', played.playing && played.cursor > 30, `cursor ${played.cursor} after 2 s`);

  const edit = await page.evaluate(async () => {
    const at = 120, frame = window.__tas.state.inputs[at];
    const r = await fetch('/api/edit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: at, frames: [frame], removed: 1 }) });
    const body = await r.json();
    return { status: r.status, finish: body.summary?.finishFrame, telemetry: Object.keys(body.telemetry ?? {}).length, core: r.headers.get('x-kartsim-core') };
  });
  check('an edit goes through /api', edit.status === 200 && edit.finish === info.finish && edit.telemetry > 0, `HTTP ${edit.status}, finish ${edit.finish}`);
  check('the Rust core answers the race routes', edit.core === 'rust', `X-Kartsim-Core: ${edit.core}`);
  if (opt.parity) {
    const origin = new URL(page.url()).origin;
    let out = '', code = 0;
    try { out = execFileSync(process.execPath, [path.join(root, 'tools/tas-game-parity.mjs'), '--api', origin, '--web', origin], { encoding: 'utf8', env: process.env, windowsHide: true, timeout: 600000 }); }
    catch (e) { out = `${e.stdout ?? ''}${e.stderr ?? ''}`; code = e.status ?? 1; }
    const worst = Number(/誤差 (\S+) m/.exec(out)?.[1]);
    check('the game in the browser matches the Rust telemetry (<= 1e-4 m)', code === 0 && worst <= 1e-4, out.trim().split('\n').slice(-2).join(' | '));
  }
  if (opt.pages) { // the page checks of #2, #7 and #6, each in its own headless Edge on the exe's server
    const origin = new URL(page.url()).origin;
    for (const tool of ['tas-edit-seek.mjs', 'tas-hud-check.mjs', 'tas-audio-sync.mjs']) {
      let out = '', code = 0;
      try { out = execFileSync(process.execPath, [path.join(root, 'tools', tool), '--web', origin], { encoding: 'utf8', env: process.env, windowsHide: true, timeout: 900000 }); }
      catch (e) { out = `${e.stdout ?? ''}${e.stderr ?? ''}`; code = e.status ?? 1; }
      check(`${tool} passes on the exe`, code === 0, out.trim().split('\n').slice(-2).join(' | ').slice(0, 300));
    }
  }

  // A short bruteforce and a one-window auto-advance through the page's routes (2 s budgets).
  const jobs = await page.evaluate(async () => {
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    const until = async url => { for (;;) { const v = await fetch(url).then(r => r.json()); if (v.status !== 'running') return v; await new Promise(r => setTimeout(r, 200)); } };
    const finish = window.__tas.state.info.finishFrame;
    const bf = await post('/api/bf/start', { params: { from: finish - 300, to: finish - 100, seconds: 2 }, workers: 2 });
    const bfView = await until(`/api/bf?job=${bf.job}`);
    const adv = await post('/api/advance/start', { params: { seconds: 2, maxWindows: 1, from: 1000 }, workers: 2 });
    const advView = await until(`/api/advance?job=${adv.job}`);
    return { bf: { status: bfView.status, evals: bfView.evals, accepted: bfView.accepted, error: bfView.error ?? bf.error },
      advance: { status: advView.status, windows: advView.report?.windows?.length, verify: advView.report?.verify?.match, error: advView.error ?? adv.error } };
  });
  check('a bruteforce runs', jobs.bf.status === 'done' && jobs.bf.evals > 10, JSON.stringify(jobs.bf));
  check('an auto-advance runs and verifies', jobs.advance.status === 'done' && jobs.advance.windows === 1 && jobs.advance.verify === true, JSON.stringify(jobs.advance));

  const exported = await page.evaluate(async name => {
    const r = await fetch('/api/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    const body = await r.json();
    const d = await fetch(`/api/download?name=${encodeURIComponent(body.files.ksv)}`);
    return { status: r.status, core: r.headers.get('x-kartsim-core'), files: body.files, verify: body.verify, download: d.status, bytes: (await d.arrayBuffer()).byteLength, disposition: d.headers.get('content-disposition') };
  }, exportName);
  check('export is verified and downloadable', exported.status === 200 && exported.verify?.match === true && exported.download === 200 && exported.bytes > 1000
    && exported.disposition === `attachment; filename*=UTF-8''${encodeURIComponent(exported.files.ksv)}`,
    `verify ${JSON.stringify(exported.verify)}, ${exported.files?.ksv} ${exported.bytes} bytes, ${exported.disposition}`);
  check('the Rust core exports', exported.core === 'rust', `X-Kartsim-Core: ${exported.core}`);

  // Guards: another Host (DNS rebinding) is refused, a drive path cannot leave the mirror, an edit past the end is refused.
  const port = Number(new URL(page.url()).port);
  const raw = (urlPath, host) => new Promise(resolve => {
    http.get({ host: '127.0.0.1', port, path: urlPath, headers: { host } }, r => { r.resume(); resolve(r.statusCode); }).on('error', () => resolve(0));
  });
  const foreign = await raw('/api/info', `evil.example:${port}`), drive = await raw('/C:/Windows/win.ini', `127.0.0.1:${port}`);
  check('a foreign Host is refused, a drive path is not served', foreign === 403 && drive === 400, `Host evil.example: ${foreign}, /C:/Windows/win.ini: ${drive}`);
  const far = await page.evaluate(async () => {
    const r = await fetch('/api/edit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: 1e9, frames: [[0, 1, 0, 0, 0, 0]], removed: 0 }) });
    const info = await fetch('/api/info').then(x => x.json());
    return { status: r.status, frames: info.frames, finish: info.finishFrame };
  });
  check('an edit past the end is refused and the race is unchanged', far.status === 400 && far.frames === info.frames && far.finish === info.finish, JSON.stringify(far));
  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.evaluate(v => localStorage.setItem('tas:smoke:persist', v), profile);
} finally {
  await browser.close().catch(() => {});
  // Close the window as the owner does (WM_CLOSE, no /F): the exe must end and take WebView2 with it.
  try { execFileSync('taskkill', ['/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
  const closed = await exited(proc, 15000);
  await sleep(1500);
  const left = processes().filter(p => (p.CommandLine ?? '').includes(profile) || p.ParentProcessId === proc.pid);
  check('closing the window ends everything', closed && left.length === 0, left.map(p => `${p.Name} ${p.ProcessId}`).join(', '));
  if (!closed) try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  else {
    const again = await launchExe({ exe: path.resolve(root, opt.exe), chromium, cdpPort: opt['cdp-port'], profile });
    try {
      const kept = await again.page.evaluate(() => ({ port: location.port, value: localStorage.getItem('tas:smoke:persist') }));
      check('reopened, the page keeps its origin and localStorage', kept.port === '8792' && kept.value === profile, `port ${kept.port}, stored value kept: ${kept.value === profile}`);
    } finally {
      await again.browser.close().catch(() => {});
      try { execFileSync('taskkill', ['/PID', String(again.proc.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
      if (!await exited(again.proc, 15000)) try { execFileSync('taskkill', ['/PID', String(again.proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
    }
  }
  // unlinkSync, not rmSync: Node 24.12's rmSync silently leaves a file with a CJK name on Windows.
  for (const f of fs.readdirSync(path.join(root, 'runs/tas')).filter(f => f.startsWith(exportName))) fs.unlinkSync(path.join(root, 'runs/tas', f));
  removeTemp(profile);
}
const failed = results.filter(r => !r.ok).length;
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
