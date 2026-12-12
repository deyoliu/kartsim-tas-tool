// The one check of the game page's AI-run mode (#11, tas/src/game/airun.ts): it races an AI board input file with upstream's own AI-race code,
// without freezing the page it sits in, and hands back the result and the .ksv the board's server accepts.
//
//   node tools/tas-airun-check.mjs --forest <forest_I04 .ai.json> [--village <village_R01 .ai.json>] [--desert <desert_R01 .ai.json, one that does not finish>]
//        [--work <folder for logs and the .ksv files>] [--port 8885] [--api-port 8886] [--no-hidden]
//   Run from the tree whose tas/ and external/ it checks (the stage tree on the secondary: node = the owner's bin\node.exe). Needs playwright-core
//   (PLAYWRIGHT_CORE=<package dir>) and Edge. Exit 0 when every check passes.
//
// What it does: starts the dev Vite of this tree (--port; its /api goes to a small receiver of this tool on --api-port, which serves the input
// and takes the result: the two URLs the tool's exe will serve), opens a host page (served by Playwright from the Vite origin, so the game page
// is a same-origin iframe, as in the tool) with a 10 ms timer and a frame loop that record every gap over 25 ms, and per input file:
//   - the page answers `done` with { status, elapsedMs, runMs, runtimeVersion } equal to what the file must give (forest_I04 1:09.040 and
//     village_R01 1:32.320 finish; a run that does not finish under the board's rules says `unfinished` with elapsedMs 0 and runMs the file's length);
//   - runtimeVersion is p3553-ai1-tas-<16 hex> and the value tools/airun-version.mjs makes of this tree (the define reached upstream's ai-race.ts);
//   - the .ksv passes upstream's server check (ValidateReplay, server-go/internal/data/airuns/ksv.go, ported below) for the file's track, kart,
//     speed and start slot, the result's time and runMs;
//   - progress messages come at most 5 in any second, the last one is the input's length; no audio node connects to the output (the page cuts those connections, also the game's own sounds while it loads);
//   - how long the boot and the race took (host page clock) and the worst gap of the host page's timer and frame loop while the race ran
//     (it must keep ticking: gap under 250 ms), and while the game loaded (reported only).
// Across runs: the same file twice gives the same .ksv bytes; the same file with the page reporting itself hidden (document.hidden and
// visibilityState; upstream's code pauses a hidden page's race, so the mode switches that off) gives the same bytes too.
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aiRuntimeVersion, TAG } from './airun-version.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const work = path.resolve(opt('work', path.join(root, 'runs/airun-check')));
const port = Number(opt('port', 8885)), apiPort = Number(opt('api-port', 8886));
const origin = `http://127.0.0.1:${port}`;
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const say = line => process.stdout.write(`${line}\n`);
let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; say(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- the server's check of a .ksv (ValidateReplay, ksv.go), ported
function adler(data) { let a = 0, b = 0; for (const v of data) { a = (a + v) % 65521; b = (b + a) % 65521; } return ((b << 16) | a) >>> 0; }
/** Returns { ok, why, frames, lastMs } for config { trackId, kartId, speed, startSlot }. */
function validateReplay(file, config, elapsedMs, runMs) {
  const bad = why => ({ ok: false, why });
  if (file.length < 18 || file.length > 32 << 20 || file.readUInt32LE(0) !== file.length - 4 || file[4] !== 83 || file[5] !== 3) return bad('envelope');
  const checksum = file.readUInt32LE(6), seed = file.readUInt32LE(10), size = file.readUInt32LE(14);
  if (size > 32 << 20) return bad('size');
  const key = Buffer.alloc(64);
  let word = (seed ^ 2222193601) >>> 0;
  for (let i = 0; i < 16; i++) { key.writeUInt32LE(word, i * 4); word = (word - 2072773695) >>> 0; }
  const compressed = Buffer.from(file.subarray(18).map((v, i) => v ^ key[i & 63]));
  let body;
  try { body = zlib.inflateSync(compressed); } catch { return bad('zlib'); }
  if (body.length !== size || adler(body) !== checksum) return bad('size or checksum of the body');
  let at = 0, broken = false;
  const take = n => { if (n < 0 || n > body.length - at) { broken = true; return null; } const b = body.subarray(at, at + n); at += n; return b; };
  const u32 = () => take(4)?.readUInt32LE(0) ?? 0, u16 = () => take(2)?.readUInt16LE(0) ?? 0, u8 = () => take(1)?.[0] ?? 0;
  const str = () => { const n = u32(); if (n > 65536) { broken = true; return ''; } const b = take(n * 2); return b ? b.toString('utf16le') : ''; };
  if (u32() !== adler(Buffer.from('KartRecord12Header'))) return bad('header tag');
  str(); take(12); str(); str(); take(9); str();
  const track = str(); take(4);
  const elapsed = (u32() | 0);
  str();
  const blob = u32();
  if (blob > 32 << 20) return bad('blob');
  take(blob); u8();
  const speed = u8(); u8();
  const records = u32();
  if (records !== 1 || track.toLowerCase() !== config.trackId.toLowerCase() || speed !== config.speed || elapsed !== elapsedMs) return bad(`track/speed/best time (${track} ${speed} ${elapsed})`);
  str(); str();
  for (let i = 0; i < 14; i++) { const v = u16(); if (i === 3 && v !== config.kartId) return bad(`kart ${v}`); }
  str();
  const slot = u8(); u8(); take(16);
  if (slot !== config.startSlot || u32() !== adler(Buffer.from('KartRecord12')) || u32() !== 1) return bad(`start slot ${slot} or record tag`);
  const frames = u32();
  if (frames < 2 || frames > 6102) return bad(`stamp count ${frames}`);
  const stride = track.toLowerCase() === 'transformer_r02' ? 20 : 18;
  let previous = -1;
  for (let i = 0; i < frames; i++) {
    const t = (u16() << 16) >> 16;
    if (t < 0 || t < previous) return bad(`stamp ${i} = ${t}`);
    previous = t; take(stride - 2);
  }
  if (broken || at !== body.length) return bad('length of the body');
  if (previous * 100 > runMs + 7200 || previous * 100 < runMs + 6800) return bad(`last stamp ${previous * 100} ms outside runMs ${runMs} + 6800..7200`);
  return { ok: true, frames, lastMs: previous * 100 };
}

// ---------------------------------------------------------------- the cases
const files = { forest: opt('forest'), village: opt('village'), desert: opt('desert') };
if (!files.forest) { process.stderr.write('usage: tas-airun-check.mjs --forest <.ai.json> [--village f] [--desert f] [--work dir] [--port n] [--api-port n] [--no-hidden]\n'); process.exit(2); }
const CASES = [
  { id: 'forest-1', file: files.forest, status: 'finished', ms: 69040 },
  { id: 'forest-2', file: files.forest, status: 'finished', ms: 69040, sameAs: 'forest-1' },
  ...(args.includes('--no-hidden') ? [] : [{ id: 'forest-hidden', file: files.forest, status: 'finished', ms: 69040, hidden: true, sameAs: 'forest-1' }]),
  ...(files.village ? [{ id: 'village', file: files.village, status: 'finished', ms: 92320 }] : []),
  ...(files.desert ? [{ id: 'desert', file: files.desert, status: 'unfinished', ms: 0 }] : []),
];
for (const c of CASES) {
  const json = JSON.parse(fs.readFileSync(c.file, 'utf8')), source = json.conversion.sourceConfiguration;
  c.config = { trackId: json.race.trackId, kartId: source.kart, speed: source.speed, startSlot: source.startSlot };
  c.ticks = json.ticks.length;
}

// ---------------------------------------------------------------- the receiver behind Vite's /api (the exe's two URLs)
fs.mkdirSync(work, { recursive: true });
const received = new Map();
const receiver = http.createServer((req, res) => {
  const m = req.url?.match(/^\/api\/upstream\/runs\/([^/]+)\/(input|result)$/);
  const c = m && CASES.find(x => x.id === m[1]);
  if (!c) { res.statusCode = 404; return res.end(); }
  if (m[2] === 'input' && req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(fs.readFileSync(c.file)); }
  if (m[2] === 'result' && req.method === 'POST') {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const replay = Buffer.from(body.replay ?? '', 'base64');
        received.set(c.id, { result: body.result, replay, at: Date.now() });
        fs.writeFileSync(path.join(work, `${c.id}.ksv`), replay);
        res.end('{}');
      } catch (error) { res.statusCode = 400; res.end(String(error)); }
    });
    return;
  }
  res.statusCode = 405; res.end();
});
await new Promise(r => receiver.listen(apiPort, '127.0.0.1', r));

// ---------------------------------------------------------------- Vite of this tree
const wrapper = path.join(work, 'vite.airun.mjs');
fs.writeFileSync(wrapper, `import base from ${JSON.stringify(pathToFileURL(path.join(root, 'tas/vite.config.mjs')).href)};\nexport default { ...base, cacheDir: ${JSON.stringify(path.join(root, 'runs/vite-cache'))} };\n`);
const viteJs = path.join(root, 'external/KartSim/client/node_modules/vite/bin/vite.js');
const vite = spawn(process.execPath, [viteJs, '--config', wrapper], {
  cwd: path.join(root, 'tas'), windowsHide: true, stdio: ['ignore', fs.openSync(path.join(work, 'vite.log'), 'w'), fs.openSync(path.join(work, 'vite.err'), 'w')],
  env: { ...process.env, TAS_PORT: String(port), TAS_API_PORT: String(apiPort) },
});
const stopVite = () => { try { execFileSync('taskkill', ['/T', '/F', '/PID', String(vite.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ } };
let browser = null;
try {
  let up = false;
  for (let i = 0; i < 120 && !up; i++) { up = await fetch(`${origin}/game.html`).then(r => r.ok, () => false); if (!up) await sleep(700); }
  if (!up) throw new Error(`Vite did not come up on ${origin} (see ${path.join(work, 'vite.err')})`);
  const expectedVersion = aiRuntimeVersion({ src: path.join(root, 'external/KartSim/client/src'), manifest: path.join(root, 'external/KartSim/mirror/__p3553/resources') });
  say(`vite up on ${origin}; the tree's runtimeVersion is ${expectedVersion}`);
  browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });

  const hostPage = c => `<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe style="visibility:hidden;width:640px;height:360px;border:0" src="/game.html?airun=${encodeURIComponent(`/api/upstream/runs/${c.id}/input`)}&airesult=${encodeURIComponent(`/api/upstream/runs/${c.id}/result`)}"></iframe><script>
    window.__msgs = []; window.__gaps = { timer: [], frame: [] };
    let a = performance.now(); setInterval(() => { const n = performance.now(); if (n - a > 25) window.__gaps.timer.push([n, n - a]); a = n; }, 10);
    let b = performance.now(); (function loop() { const n = performance.now(); if (n - b > 25) window.__gaps.frame.push([n, n - b]); b = n; requestAnimationFrame(loop); })();
    addEventListener('message', e => { if (e.data && e.data.type === 'airun') window.__msgs.push({ ...e.data, at: performance.now(), wall: Date.now() }); });
  </script>`;

  const outcomes = new Map();
  for (const c of CASES) {
    say(`--- ${c.id}: ${path.basename(c.file)} (${c.config.trackId}, kart ${c.config.kartId}, ${c.ticks} ticks)`);
    const context = await browser.newContext({ viewport: { width: 640, height: 360 } });
    if (c.hidden) await context.addInitScript(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    });
    await context.addInitScript(() => {
      // every sound source start: when (Date.now(): the game page's performance.now is the virtual clock) and from where
      // what reaches a speaker: this wrapper sits under the page's own (installed later), so only a connection to a destination the page let through is counted
      window.__audioOut = 0;
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (destination, ...rest) { if (destination instanceof AudioDestinationNode) window.__audioOut++; return connect.call(this, destination, ...rest); };
      window.__audioStarts = [];
      for (const type of [AudioBufferSourceNode, OscillatorNode]) {
        const start = type.prototype.start;
        type.prototype.start = function (...a) { window.__audioStarts.push({ wall: Date.now(), type: type.name, stack: new Error().stack.split('\n').slice(2, 4).map(s => s.trim().replace(/^at /, '')).join(' < ') }); return start.apply(this, a); };
      }
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e).slice(0, 300)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    page.on('response', r => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url().replace(origin, '')}`); });
    await page.route('**/__airun-host.html', route => route.fulfill({ contentType: 'text/html', body: hostPage(c) }));
    const began = Date.now();
    await page.goto(`${origin}/__airun-host.html`);
    await page.waitForFunction(() => window.__msgs.some(m => m.done || m.error), null, { timeout: 25 * 60000, polling: 500 });
    const data = await page.evaluate(() => ({ msgs: window.__msgs, gaps: window.__gaps }));
    const game = page.frames().find(f => f.url().includes('/game.html'));
    const audio = game ? await game.evaluate(() => ({ starts: window.__audioStarts, out: window.__audioOut, hidden: document.hidden, visibility: document.visibilityState })) : null;
    const raceStarted = data.msgs.find(m => m.frame !== undefined)?.wall ?? Infinity;
    await context.close();

    const final = data.msgs.find(m => m.done || m.error), progress = data.msgs.filter(m => m.frame !== undefined);
    const first = progress[0]?.at, last = final.at;
    check(`${c.id}: the page says done`, !!final.done, final.error ? `${final.error} | ${final.detail ?? ''} | ${errors.slice(0, 3).join(' | ')}` : `wall ${final.wallMs} ms in the page`);
    if (!final.done) continue;
    const r = final.result, posted = received.get(c.id);
    check(`${c.id}: result ${c.status} ${c.ms}`, r.status === c.status && r.elapsedMs === c.ms, JSON.stringify(r));
    check(`${c.id}: the posted result is the one the parent heard`, !!posted && JSON.stringify(posted.result) === JSON.stringify(r));
    check(`${c.id}: runtimeVersion is the tool's (${TAG}<16 hex>) and this tree's`, new RegExp(`^${TAG}[0-9a-f]{16}$`).test(r.runtimeVersion) && r.runtimeVersion === expectedVersion, r.runtimeVersion);
    if (c.status === 'finished') check(`${c.id}: runMs = elapsedMs, a multiple of 16`, r.runMs === r.elapsedMs && r.runMs % 16 === 0);
    else check(`${c.id}: nothing claims a time: elapsedMs 0, runMs = the file's ${c.ticks * 16} ms`, r.elapsedMs === 0 && r.runMs === c.ticks * 16);
    const ksv = posted?.replay ?? Buffer.alloc(0);
    check(`${c.id}: a .ksv came back`, ksv.length > 0, `${ksv.length} bytes, sha256 ${crypto.createHash('sha256').update(ksv).digest('hex').slice(0, 16)}`);
    const v = validateReplay(ksv, c.config, r.elapsedMs, r.runMs);
    check(`${c.id}: the board's server check of the .ksv (track, speed, best time, kart, start slot, ${v.ok ? v.frames : '?'} stamps, last stamp ${v.ok ? v.lastMs : '?'} ms vs runMs ${r.runMs} + 6800..7200)`, v.ok, v.ok ? '' : v.why);
    const perSecond = Math.max(...progress.map(p => progress.filter(q => q.at >= p.at && q.at < p.at + 1000).length));
    check(`${c.id}: progress messages: ${progress.length}, at most ${perSecond} in a second, the last says ${progress.at(-1)?.frame}/${progress.at(-1)?.of}`, perSecond <= 5 && progress.at(-1)?.frame === c.ticks && progress.at(-1)?.of === c.ticks);
    const loading = audio?.starts.filter(s => s.wall < raceStarted) ?? [], racing = audio?.starts.filter(s => s.wall >= raceStarted) ?? [];
    check(`${c.id}: nothing reaches the output: ${audio?.out} connections to a destination (the game started ${loading.length} sound sources while loading and ${racing.length} once the race ran, all cut off)`, audio?.out === 0);
    if (c.hidden) check(`${c.id}: the page reported itself hidden (visibilityState) and the mode kept document.hidden false`, audio?.visibility === 'hidden' && audio?.hidden === false);
    const worst = list => Math.round(Math.max(0, ...list.map(([, g]) => g)));
    const during = list => list.filter(([at]) => at >= first && at <= last);
    const timer = worst(during(data.gaps.timer)), frame = worst(during(data.gaps.frame));
    const top = during(data.gaps.timer).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([at, g]) => `${Math.round(g)} ms at ${Math.round((at - first) / 100) / 10} s`).join(', ');
    if (top) say(`     longest timer gaps in the race: ${top}`);
    check(`${c.id}: the host page kept ticking during the race: worst gap ${timer} ms (10 ms timer), ${frame} ms (frame loop)`, timer < 250);
    say(`     timing: game loaded in ${Math.round((first - 0) / 100) / 10} s after the host page opened (worst gap while loading: timer ${worst(data.gaps.timer.filter(([at]) => at < first))} ms, frames ${worst(data.gaps.frame.filter(([at]) => at < first))} ms); race ${Math.round((last - first) / 100) / 10} s wall for ${c.ticks} ticks (${Math.round(c.ticks / ((last - first) / 1000))} ticks/s, ${Math.round(((last - first) / 1000) / (c.ticks * 0.016) * 100) / 100} x of the race's own length); total ${Math.round((Date.now() - began) / 100) / 10} s`);
    if (errors.length) say(`     page errors: ${errors.slice(0, 3).join(' | ')}`);
    outcomes.set(c.id, crypto.createHash('sha256').update(ksv).digest('hex'));
  }
  for (const c of CASES.filter(x => x.sameAs)) check(`${c.id}: the .ksv bytes equal ${c.sameAs}'s`, outcomes.has(c.id) && outcomes.get(c.id) === outcomes.get(c.sameAs), outcomes.get(c.id)?.slice(0, 16));
} finally {
  await browser?.close().catch(() => undefined);
  stopVite();
  receiver.close();
}
say(failures ? `${failures} check(s) FAILED` : 'all checks passed');
process.exit(failures ? 1 : 0);
