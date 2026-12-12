// Skid marks in the game view (tas/game.html), before and after tas/vite.config.mjs's persistentSkidMarks: plays a
// .frames.json from GO to a frame in the game's own code (one full tick per 16 ms), reports what the drift effect holds
// (finished skids, longest skid, quads) and screenshots the view. With --seek it also checks that seeking to the same
// frame through the snapshots (seek twice, once after a jump back to the start) leaves the same skid state and the
// same vertex buffer as playing to it.
// Needs playwright-core (PLAYWRIGHT_CORE=<package dir>) and a TAS page (tas/launch.ps1, a Vite dev server, or the panel's).
//   node tools/tas-skid-shot.mjs <frames.json> <out.png> [--web http://127.0.0.1:8790] [--at <frame>] [--after-run <n>] [--seek]
// --at: the frame to show; default is 40 frames after the end of the longest drift run. --after-run n: after the n-th longest.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt, positionals: [framesFile, out] } = parseArgs({ allowPositionals: true, options: {
  web: { type: 'string', default: 'http://127.0.0.1:8790' }, at: { type: 'string' }, 'after-run': { type: 'string', default: '1' },
  seek: { type: 'boolean', default: false }, track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' },
  angle: { type: 'string', default: 'd3d11' },
} });
if (!framesFile || !out) { console.error('usage: tas-skid-shot.mjs <frames.json> <out.png> [--at N] [--seek] [--web url]'); process.exit(2); }
const frames = JSON.parse(fs.readFileSync(framesFile, 'utf8'));

// drift runs: stretches where the drift key (action[2]) is held, longest first
const runs = [];
for (let f = 0, from = -1; f <= frames.length; f++) {
  const on = f < frames.length && frames[f][2] >= 1;
  if (on && from < 0) from = f;
  if (!on && from >= 0) { runs.push({ from, to: f }); from = -1; }
}
const longest = [...runs].sort((a, b) => (b.to - b.from) - (a.to - a.from));
const at = opt.at !== undefined ? Number(opt.at) : Math.min(frames.length - 1, longest[Number(opt['after-run']) - 1].to + 40);
process.stdout.write(`${frames.length} frames, ${runs.length} drift runs, longest ${longest[0].to - longest[0].from} frames; showing frame ${at}\n`);

const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: [`--use-angle=${opt.angle}`, '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('pageerror', e => process.stdout.write(`pageerror: ${e}\n`));
  await page.goto(`${opt.web}/game.html?track=${opt.track}&vehicle=${opt.vehicle}`);
  await page.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000 });
  const error = await page.evaluate(() => window.__gameError);
  if (error) throw new Error(error);
  const report = await page.evaluate(async ({ frames, at, seek }) => {
    const g = window.__game;
    // the DriftEffect: the object that holds activeSkids and finishedSkids
    const find = () => {
      const seen = new Set(), queue = [[g.app, 0]];
      while (queue.length) {
        const [o, d] = queue.shift();
        if (seen.has(o)) continue;
        seen.add(o);
        if (o.activeSkids && o.finishedSkids) return o;
        if (d > 8) continue;
        for (const k of Object.keys(o)) {
          if (k === 'renderer' || k === 'audio') continue;
          let v; try { v = o[k]; } catch { continue; }
          if (v && typeof v === 'object' && !(v instanceof Node) && !(v instanceof Window) && !ArrayBuffer.isView(v) && !(v instanceof WebGL2RenderingContext)) queue.push([v, d + 1]);
        }
      }
    };
    const sig = () => {
      const e = find(), pos = e.skidMesh.geometry.getAttribute('position').array, n = e.skidMesh.geometry.drawRange.count * 3;
      let h = 2166136261;
      for (let i = 0; i < n; i++) h = Math.imul(h ^ new Uint32Array(new Float32Array([pos[i]]).buffer)[0], 16777619) >>> 0;
      const pairs = [...e.finishedSkids, ...e.activeSkids.filter(Boolean)].map(s => s.pairs.length);
      return { finished: e.finishedSkids.length, active: e.activeSkids.filter(Boolean).length, longest: Math.max(0, ...pairs),
        quads: pairs.reduce((a, p) => a + p - 1, 0), vertices: n / 3, hash: h, frozen: e.finishedSkids.filter(Object.isFrozen).length };
    };
    g.setInputs(frames, frames.length + 400);
    g.restart();
    for (let left = at; left > 0;) { const n = Math.min(left, 400); g.advance(n, left === n, n, false); left -= n; }
    g.render();
    const played = sig(), out = { played, cursor: g.cursor };
    if (seek) {
      g.seek(0);
      const t0 = performance.now();
      while (g.work(40) && performance.now() - t0 < 900000) await new Promise(r => setTimeout(r, 0));
      g.seek(at);
      out.seekedOnce = sig();
      g.seek(Math.max(0, at - 700));
      g.seek(at);
      out.seekedBack = sig();
      out.keyframes = g.stats().keyframes.length;
    }
    return out;
  }, { frames, at, seek: opt.seek });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  await page.screenshot({ path: out });
  process.stdout.write(JSON.stringify(report) + '\n');
  if (opt.seek) {
    const same = ['finished', 'active', 'longest', 'quads', 'vertices', 'hash'].every(k => report.played[k] === report.seekedOnce[k] && report.played[k] === report.seekedBack[k]);
    process.stdout.write(`seek vs play: ${same ? 'SAME' : 'DIFFERENT'}\n`);
    if (!same) process.exitCode = 1;
  }
} finally { await browser.close(); }
