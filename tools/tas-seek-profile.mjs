// Where a browser-side seek spends its time and where the snapshots' memory goes (issue #8, P4a).
// Needs the dev TAS tool (tas/launch.ps1: Vite 8790 + tas-server 8791; unminified, so the profile has names) and
// playwright-core (PLAYWRIGHT_CORE=<dir of the package>). Opens its own headless Edge, waits for full snapshots, then:
//   1. seeks backwards to keyframe + k for k in KS (always a restore, then k full game ticks, then one present);
//      a least-squares fit splits the time into restore+present (intercept) and per-frame tick (slope)
//   2. a CPU profile of SAMPLES seeks at k ~ 30, self time by function and by file
//   3. the driver's memory(): typed-array bytes held by snapshots, largest owners first
//   node tools/tas-seek-profile.mjs [--web http://127.0.0.1:8790] [--per-k 12] [--samples 40] [--out runs/bench/seek-profile.json]
// tools/tas-seek-ab.mjs compares seek variants (time, snapshot memory, pixels).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const { values: opt } = parseArgs({ options: {
  web: { type: 'string', default: 'http://127.0.0.1:8790' }, 'per-k': { type: 'string', default: '12' },
  samples: { type: 'string', default: '40' }, out: { type: 'string', default: 'runs/bench/seek-profile.json' },
} });
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const KS = [0, 1, 4, 8, 15, 30, 45, 59];

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.goto(`${opt.web}/`);
  await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000 });
  if (await page.locator('.tab[data-page=editor]').count()) await page.locator('.tab[data-page=editor]').click(); // the editor prepares its snapshots only while shown
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 600000, polling: 500 });

  // 1. restore + present vs per-frame tick
  const fit = await page.evaluate(([KS, perK]) => {
    const game = window.__tas.world.game, last = window.__tas.state.inputs.length - 1;
    let s = 7; const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 4294967296;
    const bases = []; for (let b = 600; b + 60 < last; b += 60) bases.push(b);
    const targets = [];
    for (const k of KS) for (let i = 0; i < perK; i++) targets.push({ k, f: bases[Math.floor(rnd() * bases.length)] + k });
    targets.sort((a, b) => b.f - a.f); // backwards: every seek restores a keyframe
    game.seek(last);
    const rows = targets.map(({ k, f }) => { game.seek(f); const l = game.lastSeek; return { k, f, ms: l.ms, from: l.from }; });
    return rows;
  }, [KS, Number(opt['per-k'])]);
  const restored = fit.filter(r => r.from === r.f - r.k);
  const n = restored.length, mx = restored.reduce((a, r) => a + r.k, 0) / n, my = restored.reduce((a, r) => a + r.ms, 0) / n;
  const slope = restored.reduce((a, r) => a + (r.k - mx) * (r.ms - my), 0) / restored.reduce((a, r) => a + (r.k - mx) ** 2, 0);
  const intercept = my - slope * mx;
  const byK = KS.map(k => { const v = restored.filter(r => r.k === k).map(r => r.ms).sort((a, b) => a - b); return { k, n: v.length, median: v[v.length >> 1] }; });

  // 2. CPU profile
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
  await cdp.send('Profiler.start');
  await page.evaluate(samples => {
    const game = window.__tas.world.game, last = window.__tas.state.inputs.length - 1;
    game.seek(last);
    for (let i = 0; i < samples; i++) game.seek(last - 200 - i * 180 + 30 - ((last - 200 - i * 180) % 60));
  }, Number(opt.samples));
  const { profile } = await cdp.send('Profiler.stop');
  const self = new Map(), files = new Map();
  const dt = new Map(); // node id -> sampled ms
  for (let i = 0; i < profile.samples.length; i++) dt.set(profile.samples[i], (dt.get(profile.samples[i]) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1000);
  let total = 0;
  for (const node of profile.nodes) {
    const ms = dt.get(node.id) ?? 0; if (!ms) continue;
    const cf = node.callFrame, file = cf.url ? cf.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '') : `(${cf.functionName || 'native'})`;
    if (cf.functionName === '(idle)' || cf.functionName === '(program)') continue;
    total += ms;
    const key = `${cf.functionName || '(anonymous)'}  ${file}:${cf.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + ms); files.set(file, (files.get(file) ?? 0) + ms);
  }
  const top = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([name, ms]) => ({ name, ms: Math.round(ms), share: Math.round(ms / total * 1000) / 10 }));

  // 3. snapshot memory
  const memory = await page.evaluate(() => window.__tas.world.game.memory());

  const report = { fit: { intercept: Math.round(intercept * 10) / 10, perFrame: Math.round(slope * 100) / 100, n, byK },
    profile: { totalMs: Math.round(total), samples: Number(opt.samples), functions: top(self, 25), files: top(files, 15) }, memory };
  fs.mkdirSync(path.dirname(path.resolve(root, opt.out)), { recursive: true });
  fs.writeFileSync(path.resolve(root, opt.out), JSON.stringify(report, null, 1));
  console.log(`seek = ${report.fit.intercept} ms (restore + present) + ${report.fit.perFrame} ms per frame  (${n} restored seeks)`);
  console.log('median by k:', byK.map(b => `${b.k}:${Math.round(b.median)}`).join('  '));
  console.log(`\nCPU, ${report.profile.totalMs} ms over ${opt.samples} seeks, by file:`);
  for (const f of report.profile.files) console.log(`  ${String(f.share).padStart(5)}%  ${f.name}`);
  console.log('by function:');
  for (const f of report.profile.functions) console.log(`  ${String(f.share).padStart(5)}%  ${f.name}`);
  console.log(`\nsnapshots ${memory.snapshots}, entries ${memory.entries}, typed arrays ${Math.round(memory.bytes / 1048576)} MB; largest owners:`);
  for (const [k, b] of memory.top) console.log(`  ${Math.round(b / 1048576).toString().padStart(5)} MB  ${k}`);
} finally {
  await browser.close();
}
