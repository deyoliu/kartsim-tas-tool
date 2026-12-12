// #18: the overhead map's start/finish line works like a checkpoint. Drives the map window of the editor with the mouse:
//   1. the line is drawn and its tooltip names it and lists GO, each lap's end and the finish; clicks step through GO (frame 0) -> lap 1 end -> finish -> GO;
//   2. "start -> checkpoint 1", "last checkpoint -> finish" and "across the lap line" each become the selected section (the map's own range, `state.segment`);
//   3. the same with hand-edited checkpoints (one removed, stored in localStorage as the editor does).
// The brute-force screens this check used to run on the section were removed in #22; what is left is what the map still offers: the section it selects.
// The line is found by its colour (pure white), checkpoints by hovering coloured pixels until the tooltip names them.
//   node tools/tas-lapline-check.mjs [--web http://127.0.0.1:8790]
//   bash tools/remote_exe_test.sh tools/tas-exe-run.mjs tools/tas-lapline-check.mjs
// The map used to pan when the mouse moved after a click on a busy machine (the pan ended in a timer that ran after the next move), so the gate under a
// click point changed between two clicks and "last checkpoint -> finish" and "across the lap line" failed on some runs; the last step checks that directly.
// Exit 0 when every check passes.
import { createRequire } from 'node:module';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790');
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push(e.message));

/** Load the page, go to the editor and open the map window (the canvas draws only while it is open). */
async function load() {
  await page.goto(`${web}/`);
  await page.waitForFunction(() => window.__tas?.state.tel.section && window.__tas.state.lapGate >= 0 && window.__tas.state.checkpoints.length && window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 300000, polling: 200 });
  await page.locator('.tab[data-page="editor"]').click();
  await page.locator('.ed-br button[data-open="map"]').click();
  await page.locator('.ov[data-overlay="map"].on .map-canvas').waitFor();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(500);
}

/** Canvas pixels (page CSS coordinates) whose colour passes `test` (a function source over r, g, b). */
async function pixels(test) {
  return page.evaluate(src => {
    const c = document.querySelector('.map-canvas'), r = c.getBoundingClientRect(), sx = r.width / c.width, sy = r.height / c.height;
    const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height), f = new Function('r', 'g', 'b', `return ${src}`), out = [];
    for (let y = 0; y < c.height; y += 2) for (let x = 0; x < c.width; x += 2) {
      const i = (y * c.width + x) * 4;
      if (f(data[i], data[i + 1], data[i + 2])) out.push([r.left + x * sx, r.top + y * sy]);
    }
    return out;
  }, test);
}
const tip = async (x, y) => { await page.mouse.move(x, y); await page.waitForTimeout(30); return page.$eval('.map-tip', e => (e.style.display === 'none' ? '' : e.textContent)); };
const cursor = () => page.evaluate(() => window.__tas.state.cursor);
const segment = () => page.evaluate(() => window.__tas.state.segment);

/** Does a tooltip's first line name `w`? The line may also be a checkpoint: "檢查點 12（起終點線）". */
const names = (line, w) => w === '起終點線' ? line.includes(w) : new RegExp(`^${w.trim()}(?![0-9])`).test(line);
/** Hover points on coloured lines until each wanted tooltip names them -> { name: [x, y] }. */
async function locate(wanted) {
  const found = {}, all = {};
  const white = await pixels('r > 245 && g > 245 && b > 245');
  const coloured = await pixels('(r > 200 && g > 150 && b < 120) || (g > 180 && r < 140 && b < 160) || (g > 140 && b > 130 && r < 80)');
  const seen = new Set();
  let spare = 0;
  for (const [x, y] of [...white, ...coloured]) {
    const key = `${Math.round(x / 6)},${Math.round(y / 6)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t = await tip(x, y);
    for (const w of wanted) if (names(t.split('\n')[0], w)) { if ((all[w] ??= []).length < 8) all[w].push([x, y]); found[w] ??= [x, y]; }
    if (wanted.every(w => all[w]?.length >= 8) || (wanted.every(w => found[w]) && ++spare > 400)) break;
  }
  await page.mouse.move(0, 0);
  Object.defineProperty(found, 'all', { value: all });
  return found;
}

/** Click the gate at p until the cursor lands on `frame` (at most `max` clicks). */
let clicked = [];
async function clickTo(p, frame, max = 4) {
  clicked = [];
  for (let i = 0; i < max; i++) {
    await page.mouse.click(...p);
    let c = await cursor();
    for (let w = 0; w < 10 && c !== frame; w++) { await page.waitForTimeout(80); c = await cursor(); } // the jump takes a moment on a busy machine
    clicked.push(c);
    if (c === frame) return true;
  }
  return false;
}
const passFrames = text => [...text.matchAll(/第 (\d+) 格/g)].map(m => Number(m[1]));

async function segments(label, cps) {
  const last = cps.length, names = ['起終點線', '檢查點 1 ', `檢查點 ${last} `];
  const at = await locate(names);
  check(`${label}: the start/finish line and checkpoints 1 and ${last} are found on the map`, names.every(n => at[n]), Object.keys(at).join(', '));
  if (!names.every(n => at[n])) return;
  const lapTip = await tip(...at['起終點線']);
  const lapPasses = passFrames(lapTip), finish = await page.evaluate(() => window.__tas.state.info.finishFrame);
  check(`${label}: the line's tooltip lists GO, each lap and the finish`, lapPasses[0] === 0 && lapPasses.at(-1) === finish && /起跑 GO/.test(lapTip), lapTip.replace(/\n/g, ' | '));
  const firstTip = passFrames(await tip(...at['檢查點 1 '])), lastTip = passFrames(await tip(...at[`檢查點 ${last} `]));
  // The last checkpoint sits next to checkpoint 1 across the lap line, and a click goes to the next pass (after the cursor) of the gates under it.
  // Use the hover points where one click from frame 0 lands on this gate's own first pass: only that gate is under them.
  const alone = async (name, firstPass) => {
    for (const p of at.all[name]) {
      await page.evaluate(() => window.__tas.store.setCursor(0));
      await page.waitForFunction(() => window.__tas.state.cursor === 0, null, { timeout: 10000 });
      await page.mouse.click(...p);
      for (let w = 0; w < 10 && (await cursor()) === 0; w++) await page.waitForTimeout(80);
      if ((await cursor()) === firstPass) return p;
    }
    return at[name];
  };
  const firstAt = await alone('檢查點 1 ', firstTip[0]), lastAt = await alone(`檢查點 ${last} `, lastTip[0]);

  // start -> checkpoint 1
  await page.evaluate(() => window.__tas.store.setCursor(window.__tas.state.info.finishFrame));
  let ok = await clickTo(at['起終點線'], 0);
  await page.keyboard.down('Shift'); await page.mouse.click(...firstAt); await page.keyboard.up('Shift');
  let s = await segment();
  check(`${label}: start -> checkpoint 1`, ok && s?.from === 0 && s.to === firstTip[0], JSON.stringify(s));

  // last checkpoint (final lap) -> finish
  ok = await clickTo(lastAt, lastTip.at(-1));
  await page.keyboard.down('Shift'); await page.mouse.click(...at['起終點線']); await page.keyboard.up('Shift');
  s = await segment();
  check(`${label}: last checkpoint -> finish`, ok && s?.from === lastTip.at(-1) && s.to === finish, `${JSON.stringify(s)}, clicks went to ${clicked.join(",")}, wanted ${lastTip.at(-1)}`);

  // across the lap line: last checkpoint (lap 1) -> checkpoint 1 (lap 2)
  ok = await clickTo(lastAt, lastTip[0]);
  await page.keyboard.down('Shift'); await page.mouse.click(...firstAt); await page.keyboard.up('Shift');
  s = await segment();
  check(`${label}: across the lap line`, ok && s?.from === lastTip[0] && s.to === firstTip[1], `${JSON.stringify(s)}, clicks went to ${clicked.join(",")}, last checkpoint passes ${lastTip.join(",")}, checkpoint 1 passes ${firstTip.join(",")}`);
}

try {
  await load();
  const track = await page.evaluate(() => window.__tas.state.info.track);
  const auto = await page.evaluate(() => window.__tas.state.checkpoints.slice());

  // clicks step through GO -> lap ends -> finish -> GO
  const { 起終點線: line } = await locate(['起終點線']);
  check('the start/finish line is drawn and named by its tooltip', Boolean(line));
  if (line) {
    const passes = passFrames(await tip(...line));
    await page.evaluate(() => window.__tas.store.setCursor(0));
    const seen = [];
    for (let i = 0; i < passes.length; i++) { await page.mouse.click(...line); await page.waitForTimeout(80); seen.push(await cursor()); }
    const want = [...passes.slice(1), passes[0]];
    check('clicking the line steps GO -> lap 1 end -> ... -> finish -> GO', JSON.stringify(seen) === JSON.stringify(want), `passes ${passes.join(', ')}; clicks went to ${seen.join(', ')}`);
    // GO -> Shift+click the line: one whole lap (not the crossing just after GO on a grid behind the line)
    await page.keyboard.down('Shift'); await page.mouse.click(...line); await page.keyboard.up('Shift');
    const lap = await segment();
    check('start -> the line is lap 1', lap?.from === 0 && lap.to === passes[1], JSON.stringify(lap));
  }
  await segments('auto checkpoints', auto);

  // hand-edited checkpoints: drop checkpoint 2, as the editor stores it
  const edited = auto.filter((_, k) => k !== 1);
  await page.evaluate(([t, g]) => localStorage.setItem(`tas:checkpoints:${t}`, JSON.stringify(g)), [track, edited]);
  await load();
  const loaded = await page.evaluate(() => window.__tas.state.checkpoints.slice());
  check('the hand-edited checkpoints are in use', JSON.stringify(loaded) === JSON.stringify(edited), `${loaded.length} checkpoints`);
  await segments('edited checkpoints', edited);
  await page.evaluate(t => localStorage.removeItem(`tas:checkpoints:${t}`), track);

  // A click, then a move with no button held, in one task: on a busy machine the page's timers run after the next input, and the map must not pan then
  // (it did: the gate under a click point changed between two clicks, and the two steps above failed on every other run under load).
  const pan = await page.evaluate(() => {
    const c = document.querySelector('.map-canvas'), b = c.getBoundingClientRect(), origin = () => window.__tasMap.client(0, 0).map(v => +v.toFixed(1));
    const at = (x, y, buttons) => ({ clientX: b.left + x, clientY: b.top + y, bubbles: true, button: 0, buttons });
    const before = origin();
    for (const [type, x, y, buttons] of [['mousedown', 300, 300, 1], ['mouseup', 300, 300, 0], ['click', 300, 300, 0], ['mousemove', 400, 380, 0]]) c.dispatchEvent(new MouseEvent(type, at(x, y, buttons)));
    return { before, after: origin() };
  });
  check('a move after a click, with no button held, does not pan the map', JSON.stringify(pan.before) === JSON.stringify(pan.after), `map origin ${pan.before} -> ${pan.after}`);
  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
