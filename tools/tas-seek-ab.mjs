// Compares ways of seeking in the browser's 3D view (issue #8, P4a): seek time, snapshot memory and the shown frame's pixels.
// Each variant loads the page fresh with its own settings, waits for the full set of snapshots, then seeks to the same
// frames, always coming from frame 0 so every seek restores a snapshot (and never runs past the end of the timeline). Pixels are checked within each page load,
// against two references for the same frame: the same seek again (must not depend on what was shown before) and playing
// frame by frame from the keyframe before the one the seek restores (catches state a snapshot misses). Two page loads
// are not compared pixel by pixel: the game's shared random generator is drawn in a different order while loading.
// Needs the dev TAS tool (tas/launch.ps1) and playwright-core (PLAYWRIGHT_CORE=<dir of the package>).
//   node tools/tas-seek-ab.mjs [--variants before,now] [--frames 24 | --at 889,1249] [--web http://127.0.0.1:8790]
//     [--track village_R01 --vehicle 1587 --laps 2 --keys runs/demo/ref.frames.json] (opens that race on the server first)
// Screenshots go to runs/bench/seek-ab/ (replaced on every run), the numbers to runs/bench/seek-ab.json.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openRace } from './tas-open-race.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { values: opt } = parseArgs({ options: {
  web: { type: 'string', default: 'http://127.0.0.1:8790' }, variants: { type: 'string', default: 'before,now' },
  frames: { type: 'string', default: '24' }, at: { type: 'string' },
  track: { type: 'string' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' }, keys: { type: 'string' },
} });
if (opt.track) await openRace(opt.web, opt);
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

/** lean: skip derived work on passed frames; outlines: keep character outlines in snapshots; every: keyframe spacing. */
const VARIANTS = {
  before: { lean: false, outlines: true, every: 60 },
  before2: { lean: false, outlines: true, every: 60 }, // same as before: noise between page loads
  lean: { lean: true, outlines: true, every: 60 },
  now: { lean: true, outlines: false, every: 12 },
  dense30: { lean: true, outlines: false, every: 30 },
  dense24: { lean: true, outlines: false, every: 24 },
  dense20: { lean: true, outlines: false, every: 20 },
};
const names = opt.variants.split(',');
for (const n of names) if (!VARIANTS[n]) throw new Error(`unknown variant ${n}; known: ${Object.keys(VARIANTS).join(', ')}`);
const shots = path.join(root, 'runs/bench/seek-ab');
fs.rmSync(shots, { recursive: true, force: true });
fs.mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
const results = {};
let targets = null;
try {
  for (const name of names) {
    const v = VARIANTS[name];
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    await page.addInitScript(v => { window.__tasSnapshotOutlines = v.outlines; window.__tasSnapEvery = v.every; }, v);
    const t0 = performance.now();
    await page.goto(`${opt.web}/`);
    await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000 });
    if (await page.locator('.tab[data-page=editor]').count()) await page.locator('.tab[data-page=editor]').click(); // the editor prepares its snapshots only while shown
    await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 900000, polling: 500 });
    const snapshotsDone = (performance.now() - t0) / 1000;
    const info = await page.evaluate(lean => {
      const g = window.__tas.world.game;
      g.work = () => false; // background work would store a snapshot of the shown frame between the two seeks of a frame
      g.setLeanSeek(lean);
      const game = document.querySelector('.ed-view .game-frame').contentWindow;
      return { last: window.__tas.state.inputs.length - 1, memory: g.memory(), heap: game.performance.memory?.usedJSHeapSize };
    }, v.lean);
    if (!targets) {
      let s = 11; const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 4294967296;
      targets = opt.at ? opt.at.split(',').map(Number) : Array.from({ length: Number(opt.frames) }, () => 600 + Math.floor(rnd() * (info.last - 1100)));
    }
    const view = page.locator('.ed-view .game-frame');
    const seekTo = f => page.evaluate(async f => {
      const g = window.__tas.world.game;
      g.seek(0); g.seek(f);
      const ms = g.lastSeek.ms;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return ms;
    }, f);
    const rows = [];
    for (const f of targets) {
      const ms = await seekTo(f);
      const file = path.join(shots, `${name}-${f}.png`);
      await view.screenshot({ path: file });
      const row = { f, k: f % v.every, ms, file, again: path.join(shots, `${name}-${f}-again.png`), play: path.join(shots, `${name}-${f}-play.png`) };
      await seekTo(f); await view.screenshot({ path: row.again });
      await page.evaluate(async ([f, every]) => {
        const g = window.__tas.world.game, from = f - (f % every) - every;
        g.seek(0); g.seek(from);
        for (let x = from + 1; x <= f; x++) g.seek(x);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, [f, v.every]);
      await view.screenshot({ path: row.play });
      rows.push(row);
    }
    await page.close();
    results[name] = { ...v, snapshotsDone, snapshots: info.memory.snapshots, snapshotBytes: info.memory.bytes, heap: info.heap, rows };
    console.log(`${name}: snapshots ready after ${snapshotsDone.toFixed(0)} s`);
  }

  // pixels, compared in a blank page
  const cmp = await browser.newPage();
  const diff = (a, b) => cmp.evaluate(async ([a, b]) => {
    const img = async b64 => { const i = new Image(); i.src = `data:image/png;base64,${b64}`; await i.decode(); return i; };
    const [x, y] = [await img(a), await img(b)];
    const c = document.createElement('canvas'); c.width = x.width; c.height = x.height;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(x, 0, 0); const p = g.getImageData(0, 0, c.width, c.height).data;
    g.clearRect(0, 0, c.width, c.height); g.drawImage(y, 0, 0); const q = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i] || p[i + 1] !== q[i + 1] || p[i + 2] !== q[i + 2]) n++;
    return n;
  }, [fs.readFileSync(a).toString('base64'), fs.readFileSync(b).toString('base64')]);
  const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
  const list = rows => rows.length ? rows.join(' ') : 'none';
  console.log(`
${targets.length} frames`);
  console.log('variant   p50 ms  p95 ms  max ms  snapshots  snapshot MB  heap MB  ready s');
  for (const name of names) {
    const r = results[name], ms = r.rows.map(x => x.ms);
    for (const x of r.rows) { x.repeat = await diff(x.file, x.again); x.played = await diff(x.file, x.play); }
    r.p50 = pct(ms, 0.5); r.p95 = pct(ms, 0.95); r.max = Math.max(...ms);
    console.log(`${name.padEnd(9)} ${r.p50.toFixed(0).padStart(6)}  ${r.p95.toFixed(0).padStart(6)}  ${r.max.toFixed(0).padStart(6)}  ${String(r.snapshots).padStart(9)}  ${(r.snapshotBytes / 1048576).toFixed(0).padStart(11)}  ${((r.heap ?? 0) / 1048576).toFixed(0).padStart(7)}  ${r.snapshotsDone.toFixed(0).padStart(7)}`);
  }
  for (const name of names) {
    const rows = results[name].rows;
    console.log(`${name}: differs when sought again: ${list(rows.filter(x => x.repeat).map(x => `${x.f}:${x.repeat}px`))}`);
    console.log(`${' '.repeat(name.length)}  differs from playing there: ${list(rows.filter(x => x.played).map(x => `${x.f}:${x.played}px`))}`);
  }
  fs.writeFileSync(path.join(root, 'runs/bench/seek-ab.json'), JSON.stringify({ targets, results }, null, 1));
} finally {
  await browser.close();
}
