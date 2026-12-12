// #17: the outro after the finish, checked in the page.
//   1. The timeline runs 500 frames (8 s) past the finish and stops there.
//   2. The key table is blank and read-only from the finish frame on; insert and delete are off there.
//   3. The game shows the result at finish + 188 frames (+3000 ms) and has not returned to Ready at the last frame.
//   4. A seek to an outro frame shows the same pixels as playing there frame by frame from 300 frames before the finish
//      (the game's own code on the 16 ms grid, as in the game), but for at most 4 lone pixels: the scattered points #13
//      leaves (the renderer's, one pixel with no differing neighbour).
//   5. Best record (localStorage per track and kart): a run faster than the stored best shows NEW RECORD and becomes the
//      best; the same time or slower does not; "清除紀錄" makes the current run the best with NEW RECORD; it survives a reload.
//   5b. (#11) A stored best made under the old start is checked once per track and kart (`tas:start:<track>:<kart>`) against
//      the saved keys that finished at that time: kept when one still finishes there (no replay when it is the open race, a replay
//      with the open race put back otherwise), cleared when none does; a second load leaves it alone.
//   6. Nothing in the outro talks to anything but the tool's own server.
// Needs the dev TAS tool (tas/launch.ps1) or the exe (tools/tas-exe-run.mjs) and playwright-core (PLAYWRIGHT_CORE=<dir>).
//   node tools/tas-outro-check.mjs [--web http://127.0.0.1:8790]
// Screenshots go to runs/outro-check/ (replaced on every run). Exit 0 when every check passes.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790');
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const shots = path.join(root, 'runs/outro-check');
fs.rmSync(shots, { recursive: true, force: true });
fs.mkdirSync(shots, { recursive: true });

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [], foreign = [];
page.on('pageerror', e => errors.push(e.message));
page.on('request', r => { const u = new URL(r.url()); if (!/^(127\.0\.0\.1|localhost)$/.test(u.hostname) && u.protocol !== 'data:' && u.protocol !== 'blob:') foreign.push(r.url()); });
const view = page.locator('.ed-view .game-frame');
const frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

async function load() {
  await page.goto(`${web}/`);
  await page.locator(".tab[data-page=editor]").click();
  await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000, polling: 200 });
}
/** No background work: it moves the game state off the shown frame between our seeks and reads. */
const quiet = () => page.evaluate(() => { window.__tas.world.game.work = () => false; });
/** Moves the cursor as the UI does and waits until the 3D view shows that frame. */
async function goTo(f) {
  await page.evaluate(f => window.__tas.store.setCursor(f), f);
  await page.waitForFunction(f => window.__tas.world.game.cursor === f, f, { timeout: 120000, polling: 100 });
  await page.evaluate(frames);
}
/** NEW RECORD scheduled or showing in the game's 2D effects. */
const newRecord = () => page.evaluate(() => {
  const stage = window.__tas.world.game.app.presenter.currentRaceStage, a = stage.action2D, r = a.release ?? a;
  return (r.active?.panel ?? r.pending?.panel) === r.definition.newRecord;
});
const best = () => page.evaluate(() => ({ ...window.__tas.state.best, finish: window.__tas.state.info.finishFrame * 16 }));
const bestKey = () => page.evaluate(() => `tas:best:${window.__tas.state.info.track}:${window.__tas.state.info.vehicle}`);

try {
  await load();
  const F = await page.evaluate(() => window.__tas.state.info.finishFrame);
  if (F === null) throw new Error('the race does not finish: no outro');

  // 4. seek vs play, once the snapshots cover the outro
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.store.end() + 1) === '', null, { timeout: 900000, polling: 500 });
  await quiet();
  const targets = [F, F + 60, F + 188, F + 250, F + 400, F + 500];
  await page.evaluate(async ([from, targets]) => {
    const g = window.__tas.world.game;
    g.seek(0); g.seek(from);
    window.__playShots = targets;
  }, [F - 300, targets]);
  for (let x = F - 299, i = 0; i < targets.length; x++) {
    await page.evaluate(x => window.__tas.world.game.seek(x), x);
    if (x === targets[i]) { await page.evaluate(frames); await view.screenshot({ path: path.join(shots, `play-${x - F}.png`) }); i++; }
  }
  for (const t of targets) {
    await page.evaluate(async t => { const g = window.__tas.world.game; g.seek(0); g.seek(t); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); }, t);
    await view.screenshot({ path: path.join(shots, `seek-${t - F}.png`) });
  }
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
  const diffs = [];
  for (const t of targets) diffs.push([t - F, await diff(path.join(shots, `seek-${t - F}.png`), path.join(shots, `play-${t - F}.png`))]);
  await cmp.close();
  check('a seek into the outro shows what playing there shows', diffs.every(([, n]) => n <= 4), diffs.map(([k, n]) => `+${k}: ${n} px`).join(', '));

  // 1. timeline length
  await page.evaluate(() => window.__tas.store.setCursor(1e9));
  const endInfo = await page.evaluate(() => ({ end: window.__tas.store.end(), cursor: window.__tas.state.cursor }));
  check('the timeline ends 500 frames after the finish', endInfo.end === F + 500 && endInfo.cursor === F + 500, `finish ${F}, end ${endInfo.end}, cursor after End ${endInfo.cursor}`);

  // 2. key table
  await goTo(F + 3);
  const table = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.kt-body .kt-row')];
    const outro = rows.filter(r => r.classList.contains('outro'));
    return { outro: outro.length, lit: outro.some(r => r.querySelector('.on1,.on2,[data-k]')), first: Number(outro[0]?.dataset.f),
      insert: document.querySelector('.kt-tools button:nth-child(1)').disabled, remove: document.querySelector('.kt-tools button:nth-child(2)').disabled };
  });
  const before = await page.evaluate(() => JSON.stringify(window.__tas.state.inputs));
  await page.locator('.kt-body .kt-row.outro .kt-c').first().click();
  await page.locator('.kt-tools button').first().click({ force: true });
  const after = await page.evaluate(() => JSON.stringify(window.__tas.state.inputs));
  check('the key table is blank and read-only from the finish frame', table.outro > 0 && !table.lit && table.first <= F && table.insert && table.remove && before === after,
    `${table.outro} outro rows from frame ${table.first}, keys shown ${table.lit}, insert/delete off ${table.insert}/${table.remove}, inputs unchanged ${before === after}`);

  // 3. result at +3000 ms, no return to Ready
  const phase = async f => { await goTo(f); return page.evaluate(() => { const l = window.__tas.world.game.app.session.lifecycle; return { phase: l.phase, back: l.returnedToReady }; }); };
  const p187 = await phase(F + 187), p188 = await phase(F + 188), pEnd = await phase(F + 500);
  check('the result shows at finish + 3000 ms and the game stays until the last frame', p187.phase === 3 && p188.phase === 4 && !pEnd.back && pEnd.phase === 4,
    `phase at +187 ${p187.phase}, +188 ${p188.phase}, +500 ${pEnd.phase}, returned to Ready ${pEnd.back}`);

  // 5. best record
  const key = await bestKey();
  const mark = key.replace('tas:best:', 'tas:start:'); // store.ts settleBest: the best of this track and kart was checked against today's start
  const finishMs = F * 16;
  const scene = async (stored, label) => {
    await page.evaluate(([k, m, v]) => { localStorage.setItem(m, 'board'); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, String(v)); }, [key, mark, stored]);
    await load(); await quiet();
    await goTo(F + 300);
    const b = await best(), nr = await newRecord();
    await view.screenshot({ path: path.join(shots, `best-${label}.png`) });
    return { ...b, nr, saved: await page.evaluate(k => localStorage.getItem(k), key) };
  };
  let s = await scene(finishMs + 1000, 'slower-stored');
  check('faster than the stored best: NEW RECORD, and it becomes the best', s.nr && s.previous === finishMs + 1000 && s.stored === finishMs && s.saved === String(finishMs), JSON.stringify(s));
  s = await scene(finishMs, 'same');
  check('the same time as the best: no NEW RECORD, the best stays (it survived the reload)', !s.nr && s.previous === finishMs && s.saved === String(finishMs), JSON.stringify(s));
  s = await scene(finishMs - 1000, 'faster-stored');
  check('slower than the best: no NEW RECORD, the best stays', !s.nr && s.previous === finishMs - 1000 && s.stored === finishMs - 1000 && s.saved === String(finishMs - 1000), JSON.stringify(s));
  await page.getByRole('button', { name: '匯入匯出' }).click();
  await page.getByRole('button', { name: '清除紀錄' }).click();
  await page.waitForFunction(() => window.__tas.state.best.previous === null, null, { timeout: 10000 });
  await goTo(F + 299); await goTo(F + 300);
  const cleared = { ...(await best()), nr: await newRecord(), saved: await page.evaluate(k => localStorage.getItem(k), key) };
  check('清除紀錄: the current run is the best, with NEW RECORD', cleared.nr && cleared.previous === null && cleared.stored === finishMs && cleared.saved === String(finishMs), JSON.stringify(cleared));

  // 5b. #11: a best saved under the old start. Checked once per track and kart against the keys it came from (the saved branches that finished at that time);
  // none of them finishes there today (or none is saved): cleared. A load after that leaves the best alone.
  const inputsPosts = [];
  page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/inputs') inputsPosts.push(Date.now()); });
  /** Saves the branches as the editor does: main (the real keys, claiming `main` as its finish frame) and, when asked, branch x with changed keys that claim a finish. */
  const craft = ({ best, marker, main, other }) => page.evaluate(([k, m, best, marker, main, other]) => {
    const { state, store } = window.__tas;
    state.active = 'main';
    state.branches = state.branches.filter(b => b.name === 'main');
    state.branches[0].finishFrame = main;
    if (other) {
      const keys = state.inputs.map(f => f.slice());
      state.branches.push({ name: 'x', inputs: other.mode === 'extra' ? keys.concat([[0, 0, 0, 0, 0, 0]]) : keys.slice(0, 300), finishFrame: other.finish, collisions: 0 });
    }
    store.persist();
    if (best === null) localStorage.removeItem(k); else localStorage.setItem(k, String(best));
    if (marker) localStorage.setItem(m, 'board'); else localStorage.removeItem(m);
  }, [key, mark, best, marker, main, other ?? null]);
  const settled = async label => {
    const n = inputsPosts.length;
    await load();
    const b = await best();
    await page.evaluate(frames);
    return { ...b, posts: inputsPosts.length - n, saved: await page.evaluate(k => localStorage.getItem(k), key), marked: await page.evaluate(m => localStorage.getItem(m), mark), raceFinish: b.finish / 16, label };
  };
  await craft({ best: (F + 100) * 16, marker: false, main: F });
  let o = await settled('old best nobody can reproduce');
  const base = o.posts; // the page's own load of the saved branch (the keys it stored differ in form from the server's); a replay for the check is two more
  check('a best no saved keys finish at is cleared once; the race now open becomes the best', o.previous === null && o.stored === finishMs && o.saved === String(finishMs) && o.marked === 'board', JSON.stringify(o));
  await page.evaluate(([k, v]) => localStorage.setItem(k, String(v)), [key, finishMs - 1000]);
  o = await settled('second load');
  check('a second load leaves the best alone, even one nothing reproduces', o.previous === finishMs - 1000 && o.saved === String(finishMs - 1000) && o.posts === base, JSON.stringify(o));
  await craft({ best: finishMs, marker: false, main: F });
  o = await settled('same keys');
  check('a best the open race still finishes at is kept, with no replay', o.previous === finishMs && o.saved === String(finishMs) && o.marked === 'board' && o.posts === base, JSON.stringify(o));
  await craft({ best: finishMs, marker: false, main: null, other: { finish: F, mode: 'extra' } });
  o = await settled('replayed keys finish');
  check('a best a saved branch\'s other keys still finish at is kept (replayed, the open race put back)', o.previous === finishMs && o.saved === String(finishMs) && o.posts >= base + 2 && o.raceFinish === F, JSON.stringify(o));
  await craft({ best: (F + 7) * 16, marker: false, main: F, other: { finish: F + 7, mode: 'short' } });
  o = await settled('replayed keys do not finish');
  check('a best a saved branch\'s keys no longer finish at is cleared, and the open race is the one that was open', o.previous === null && o.saved === String(finishMs) && o.posts >= base + 2 && o.raceFinish === F, JSON.stringify(o));
  await craft({ best: finishMs, marker: true, main: F }); // leave the saved keys without the crafted branch

  // 6. offline
  check('nothing but the tool\'s own server is contacted', foreign.length === 0, foreign.slice(0, 3).join(' | '));
  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
