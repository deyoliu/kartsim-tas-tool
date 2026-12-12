// What one keyframe snapshot costs in the browser's 3D view (issue #8 P4b): compares two neighbouring keyframes and
// groups the records the second one does not share with the first (records of unchanged objects are shared) by the
// recorded object's class, with an estimate of their bytes. Estimates: an object's record is a {keys, vals} pair, a
// boxed number (not a small integer) 16 bytes, an array 16 bytes plus 8 per element.
// Needs playwright-core (PLAYWRIGHT_CORE=<dir of the package>) and a TAS page: the exe through tools/tas-exe-run.mjs.
//   node tools/tas-snapshot-breakdown.mjs [--web http://127.0.0.1:8790] [--every 16] [--at 0.5] [--top 25]
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
  web: { type: 'string', default: 'http://127.0.0.1:8790' }, every: { type: 'string', default: '16' },
  at: { type: 'string', default: '0.5' }, top: { type: 'string', default: '25' },
} });
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.addInitScript(every => { window.__tasSnapEvery = every; }, Number(opt.every));
  await page.goto(`${opt.web}/`);
  await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000 });
  if (await page.locator('.tab[data-page=editor]').count()) await page.locator('.tab[data-page=editor]').click(); // the editor prepares its snapshots only while shown
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 900000, polling: 500 });
  const report = await page.evaluate(([at, top]) => {
    const g = window.__tas.world.game, keys = g.stats().keyframes;
    const k1 = keys[Math.floor(keys.length * at)], k2 = keys[keys.indexOf(k1) + 1];
    const a = g.debugSnapshot(k1).snap, b = g.debugSnapshot(k2).snap;
    const before = new Map(a.objs.map((o, i) => [o, a.saved[i]]));
    const num = v => (typeof v === 'number' && !(Number.isInteger(v) && Math.abs(v) < 2 ** 30) ? 16 : 0);
    const bytes = (o, s) => {
      if (ArrayBuffer.isView(s)) return 64 + s.byteLength;
      if (s.weak) return 16 + s.weak.length * 40;
      if (Array.isArray(s)) return 16 + s.length * 8 + s.reduce((t, v) => t + (Array.isArray(v) ? 32 + num(v[0]) + num(v[1]) : num(v)), 0);
      return 32 + 16 + s.vals.length * 8 + s.vals.reduce((t, v) => t + num(v), 0) + (before.get(o)?.keys === s.keys ? 0 : 16 + s.keys.length * 8);
    };
    const groups = new Map();
    let shared = 0, fresh = 0, total = 0;
    b.objs.forEach((o, i) => {
      const s = b.saved[i];
      if (before.get(o) === s) { shared++; return; }
      fresh++;
      const n = bytes(o, s); total += n;
      const name = `${o.constructor?.name ?? 'null-proto'}${ArrayBuffer.isView(o) || Array.isArray(o) ? `[${o.length}]` : o instanceof Map ? ' Map' : ''}`;
      const e = groups.get(name) ?? { count: 0, bytes: 0 }; e.count++; e.bytes += n; groups.set(name, e);
    });
    return { k1, k2, every: g.stats().every, entries: b.objs.length, shared, fresh, total,
      top: [...groups].sort((x, y) => y[1].bytes - x[1].bytes).slice(0, top) };
  }, [Number(opt.at), Number(opt.top)]);
  const kb = n => `${(n / 1024).toFixed(0)} KB`;
  console.log(`keyframes ${report.k1} -> ${report.k2} (every ${report.every}): ${report.entries} records, ${report.shared} shared, ${report.fresh} new, ~${kb(report.total)}`);
  for (const [name, e] of report.top) console.log(`${kb(e.bytes).padStart(9)}  ${String(e.count).padStart(6)}  ${name}`);
} finally {
  await browser.close();
}
