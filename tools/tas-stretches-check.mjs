// The circled stretches of issue #32, end to end in the built exe against a smoke service (not the live one): the editor's overhead map marks every wall hit of
// the 「AI 最佳」 race, a drag along the track (or a click on a mark) circles a stretch, each stretch has its own cost, 套用 forks the training branch with the list,
// the list is stored on the branch, drawn on the map and listed in the 獎勵調整 tab where the three number boxes used to be, and the workers' log names every stretch.
//   node tools/tas-exe-run.mjs --exe app/target/release/kartsim-tas.exe tools/tas-stretches-check.mjs [--service-port 8815] [--service-root training/runs/tool-smoke] [--shots runs/u32]
// The exe must start with KARTSIM_TRAIN_PORT=<the smoke service's port>. The smoke service holds a branch that has a best race (training/tools/service_smoke.py up, then start a
// combination and wait for its first legal finish; forest_R02 takes minutes). The check stops the training it forked at the end.
// Needs playwright-core (PLAYWRIGHT_CORE=<package dir>) and Edge. Exit code 0 when every check passes.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const servicePort = opt('service-port', process.env.KARTSIM_TRAIN_PORT ?? '8815');
const smokeRoot = path.resolve(root, opt('service-root', process.env.KARTSIM_TRAIN_ROOT ?? 'training/runs/tool-smoke'));
const shots = path.resolve(root, opt('shots', 'runs/u32'));
const web = opt('web', 'http://127.0.0.1:8790');
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, ms, step = 500) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) { try { const v = await fn(); if (v) return v; } catch { /* not yet */ } } return null; };
const svc = async (route, body) => {
  const res = await fetch(`http://127.0.0.1:${servicePort}${route}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
};
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// What a person must not see: text under 15 px, titles, parentheses, engineering words and flag or variable names, in the part of the page that is shown.
const AUDIT = () => {
  const WORDS = /評分點|路段門|快照|outro|frames\.json|checkpoint|inputs|snapshot|keyframe|section|--[a-z]+-[a-z]+|KT_[A-Z]+/i;
  const bad = { small: [], titles: [], parens: [], words: [] };
  const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const text = node.textContent.trim(), el = node.parentElement;
    if (!text || !el || ['SCRIPT', 'STYLE', 'OPTION'].includes(el.tagName) || !shown(el)) continue;
    if (parseFloat(getComputedStyle(el).fontSize) < 15) bad.small.push(`「${text.slice(0, 24)}」`);
    if (/[()（）]/.test(text)) bad.parens.push(`「${text.slice(0, 30)}」`);
    if (WORDS.test(text)) bad.words.push(`「${text.slice(0, 30)}」`);
  }
  for (const el of document.querySelectorAll('[title]')) bad.titles.push(el.getAttribute('title'));
  for (const el of document.querySelectorAll('[placeholder]')) if (shown(el) && /[()（）]/.test(el.placeholder)) bad.parens.push(el.placeholder);
  return bad;
};

fs.mkdirSync(shots, { recursive: true });
const T = (await svc('/api/train/state')).active;
if (!T?.best) throw new Error('the smoke service needs a branch that has a best race (start a combination and wait for its first legal finish)');
if (T.status === 'running') { await svc('/api/train/stop', {}); await waitFor(async () => (await svc('/api/train/state')).active.status === 'stopped', 300000, 2000); }
const parent = (await svc('/api/train/state')).active;
const branchDir = id => path.join(smokeRoot, `${parent.track}~${parent.kart}`, id);

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${web}/`);
  check('the page is ready', !!await waitFor(() => page.evaluate(() => window.__tasReady === true && window.__tas.state.active === 'AI 最佳' && window.__tas.state.tel.section?.length > 0), 300000, 500));
  const tab = name => page.locator('.tabs .tab', { hasText: name }).click();
  await tab('編輯器');

  // ---- the marks: one per wall hit of the AI 最佳 race, counted here by another piece of code (a hit = the crash counter going up, hits less than 0.5 s apart are one)
  const expected = await page.evaluate(() => {
    const c = window.__tas.state.tel.collisions; let last = -1e9, n = 0;
    for (let f = 1; f < c.length; f++) if (c[f] > c[f - 1]) { if (f - last > 31) n++; last = f; }
    return n;
  });
  await page.locator('button[data-open="map"]').click();
  await page.locator('.ov[data-overlay="map"].on .map-canvas').waitFor();
  await sleep(600);
  const hits = await page.evaluate(() => window.__tasMap.hits());
  check('the map has one mark for every wall hit of the race', hits.length === expected && expected > 0, `${hits.length} marks, ${expected} hits in the telemetry`);
  const map = await page.evaluate(async () => (await fetch('/api/map')).json());
  const n = map.sections.length;
  // a point the page itself maps back to that section (the track folds over itself); the middle one of them:
  // a short section is picked by its middle point (map.ts trackPts): its start is the end of the section before it, the same distance, and that one wins
  const spot = async section => page.evaluate(s => {
    const pts = window.__tasMap.pointsOf(s).map(p => p.map(Math.round)); // the points the page picks this section by, whole pixels as the mouse events carry
    const own = pts.filter(([x, y]) => window.__tasMap.sectionAt(x, y) === s);
    return own[Math.floor(own.length / 2)] ?? pts[Math.floor(pts.length / 2)];
  }, section);
  const toast = () => page.locator('.toast').innerText();
  const chips = () => page.locator('.st-chip').count();
  const drag = async (a, b) => {
    const [ax, ay] = await spot(a), [bx, by] = await spot(b);
    await page.mouse.move(ax, ay); await page.mouse.down();
    for (let k = 1; k <= 8; k++) { await page.mouse.move(ax + (bx - ax) * k / 8, ay + (by - ay) * k / 8); await sleep(30); }
    await page.mouse.up(); await sleep(250);
  };

  // ---- circle: drag along the track, a second one across the start line, a refused overlap, a click on a mark
  await page.locator('.map-circle').click();
  check('the saved stretches of the branch are the list to start from', await chips() === (parent.wallStretches ?? []).length, `${await chips()} chips, ${(parent.wallStretches ?? []).length} saved`);
  for (let k = await chips(); k > 0; k--) await page.locator('.st-x').first().click(); // start from none whatever the branch had
  const cyc = (a, b) => { const d = Math.abs(a - b) % n; return Math.min(d, n - d); };
  const home = hits.find(h => h.section >= 8 && h.section < n - 8) ?? hits[0];
  console.log(`info: ${n} sections, hit sections ${hits.map(h => h.section).join(',')}, home ${home.section}`);
  await drag(home.section - 4, home.section + 4);
  check('dragging along the track circles one stretch, cost 10', await chips() === 1 && await page.locator('.st-cost').first().inputValue() === '10', `${await chips()} chips`);
  await drag(home.section - 2, home.section + 2);
  check('a drag over a stretch already circled is refused with one short sentence', await chips() === 1 && (await toast()) === '和圈好的重疊', `${await chips()} chips, "${await toast()}"`);
  await drag(n - 3, 2);
  check('a drag across the start line circles one stretch', await chips() === 2, `${await chips()} chips, "${await toast().catch(() => '')}", from ${n - 3} to 2`);
  const lonely = hits.find(h => cyc(h.section, home.section) > 8 && h.section >= 8 && h.section < n - 8);
  if (lonely) {
    const [mx, my] = await page.evaluate(([x, z]) => window.__tasMap.client(x, z), [lonely.x, lonely.z]);
    await page.mouse.click(mx, my); await sleep(250);
    check('a click on a wall hit mark circles the stretch around it', await chips() === 3, `${await chips()} chips`);
    const own = (lonely.section - 1 + n) % n, order = [home.section - 4, n - 3, own].sort((a, b) => a - b);
    await page.locator('.st-x').nth(order.indexOf(own)).click(); await sleep(150); // the chips are in order of place: take the one just circled away
    check('× takes a stretch away', await chips() === 2, `${await chips()} chips`);
  } else check('a click on a wall hit mark circles the stretch around it', false, 'no second hit far from the first on this race');
  const costs = ['25', '8'];
  for (let k = 0; k < 2; k++) await page.locator('.st-cost').nth(k).fill(costs[k]);
  const circled = await page.locator('.st-chip').evaluateAll(els => els.map(e => ({ n: e.querySelector('b').textContent, cost: e.querySelector('input').value })));
  check('every stretch has its own cost', circled.length === 2 && circled[0].cost === '25' && circled[1].cost === '8', JSON.stringify(circled));
  const bad = await page.evaluate(AUDIT);
  check('the map screen: text 15 px or more, no titles, no parentheses, no engineering words', Object.values(bad).every(v => v.length === 0), JSON.stringify(bad));
  await page.screenshot({ path: path.join(shots, 'map-circling.png') });

  // ---- apply: a new branch that continues from the model, with the list
  await page.locator('.st-name').fill(`兩段加扣 ${Date.now() % 100000}`); // a name the combination has not used yet
  await page.locator('.st-apply').click();
  const child = await waitFor(async () => { const a = (await svc('/api/train/state')).active; return a && a.branch !== parent.branch && (a.status === 'running' || a.status === 'starting') ? a : null; }, 300000, 2000);
  check('套用 starts a new branch', !!child, child ? `${child.branch} ${child.branchName}` : (await page.locator('.st-reason').innerText()));
  if (child) {
    const list = (child.wallStretches ?? []).map(s => [s.from, s.to, s.cost]);
    const want = [[home.section - 4, home.section + 4, 25], [n - 3, 2, 8]].sort((a, b) => a[0] - b[0]);
    check('the service holds the circled stretches of the new branch, each with its cost', JSON.stringify(list) === JSON.stringify(want), `${JSON.stringify(list)} want ${JSON.stringify(want)}`);
    const stored = readJson(path.join(branchDir(child.branch), 'branch.json'));
    check('they are stored on the branch with its rewards', JSON.stringify(stored.rewards.KT_WALL_STRETCHES?.map(s => [s.from, s.to, s.cost])) === JSON.stringify(want) && stored.parent === parent.branch, JSON.stringify(stored.rewards));
    check('the three old number boxes are not stored', !('--local-wall-penalty' in stored.rewards));
    const worked = await waitFor(async () => {
      const log = path.join(branchDir(child.branch), 'train.log');
      if (!fs.existsSync(log)) return null;
      const lines = fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(l => l.includes('RESULT wall stretch'));
      return lines.length >= 2 ? lines : null;
    }, 300000, 3000);
    check('the workers log every stretch with its cost', !!worked && want.every(([from, to, cost]) => worked.some(l => l.includes(`sections ${from} to ${to}, ${cost} m`))), worked ? worked[0] : 'no line in the train log');
  }

  // ---- afterwards: the map draws the branch's stretches, the reward list names them, the old rows are gone
  await sleep(1500); // the page takes the new branch's list as the one to start from
  await page.locator('.map-circle').click(); // leave circling: nothing unsaved
  await page.screenshot({ path: path.join(shots, 'map-saved.png') });
  await page.keyboard.press('Escape');
  await tab('訓練');
  const rows = await waitFor(async () => { const r = await page.locator('.rw-stretches .rw-stretch-list div').allInnerTexts(); return r.length === 2 ? r : null; }, 30000, 500);
  check('the reward list names the stretches and their cost where the three number boxes were', !!rows && rows[0].includes('加扣') && rows.some(r => r.endsWith('加扣 25')) && rows.some(r => r.endsWith('加扣 8')), JSON.stringify(rows));
  check('the three number boxes are gone', await page.locator('.rw-row[data-key^="--local-"]').count() === 0);
  await page.screenshot({ path: path.join(shots, 'rewards-stretches.png') });
  const words = await page.evaluate(AUDIT);
  check('the training tab: no small text, titles, parentheses or engineering words', Object.values(words).every(v => v.length === 0), JSON.stringify(words));
  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  try { await svc('/api/train/stop', {}); } catch { /* not running */ }
  await browser.close();
}
process.exit(failures ? 1 : 0);
