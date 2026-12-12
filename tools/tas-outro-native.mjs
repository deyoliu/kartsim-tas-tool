// #17: the TAS outro against KartSim's own time attack. One page runs the game without the driver (tas/game.html?native=1:
// the game's own frame loop and result handler), restarted and driven by Playwright's fake clock 16 ms at a time with
// key events; the other is the TAS driver (tas/game.html) on the same 16 ms grid (setPhase), seeking to the same frames
// once its background work has filled the keyframes. Both play the village reference keys (runs/demo/ref.frames.json),
// so the race and its finish are the same. Screenshots at the finish and after it go to runs/outro-native/ (replaced on
// every run); prints the finish frame of both and, per frame, the share of differing pixels. Speed lines and particles
// use the game's unseeded random generator, so they differ even between two runs of the same page (docs/tas-design.md).
// Needs the dev TAS tool (tas/launch.ps1) and playwright-core (PLAYWRIGHT_CORE=<dir>).
//   node tools/tas-outro-native.mjs [--web http://127.0.0.1:8790] [--keys runs/demo/ref.frames.json] [--track village_R01]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790'), track = opt('track', 'village_R01');
const keys = JSON.parse(fs.readFileSync(path.resolve(root, opt('keys', 'runs/demo/ref.frames.json')), 'utf8'));
const inputs = (Array.isArray(keys) ? keys : keys.frames).map(f => [...f, 0, 0].slice(0, 6));
const AFTER = [0, 60, 120, 188, 250, 400, 500]; // frames after the finish
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const shots = path.join(root, 'runs/outro-native');
fs.rmSync(shots, { recursive: true, force: true });
fs.mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
const viewport = { width: 1280, height: 720 };
const url = native => `${web}/game.html?track=${track}&vehicle=1587${native ? '&native=1' : ''}`;
const ready = page => page.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000, polling: 200 })
  .then(() => page.evaluate(() => window.__gameError)).then(e => { if (e) throw new Error(e); });

try {
  // --- the game itself
  const nat = await browser.newPage({ viewport });
  await nat.clock.install();
  // hidden: the game's loop then runs one fixed 16 ms step per animation frame; visible, it paces itself by the wall clock and
  // the race drifts from the keys within 30 frames
  await nat.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { get: () => true });
  });
  await nat.goto(url(true));
  await ready(nat);
  await nat.clock.pauseAt(Date.now() + 1000);
  // the race began while loading, in real time: restart it the game's way (its restart key does the same), countdown included
  await nat.evaluate(() => window.__game.app.presenter.currentRaceStage.restartRace());
  const lc = () => nat.evaluate(() => { const a = window.__game.app, l = (a.raceSession ?? a.session).lifecycle; return { phase: l.phase, finish: l.finishAtMs !== 0, elapsed: l.finishElapsedMs }; });
  let steps = 0;
  while ((await lc()).phase !== 2) { await nat.clock.runFor(16); if (++steps > 2000) throw new Error('the native race never reached GO'); }
  // GO fell this many ms after the countdown's end (7000 ms is no multiple of 16): the TAS driver runs on the same grid
  const goPhase = await nat.evaluate(() => { const a = window.__game.app; return a.presenter.currentRaceStage.milliseconds - (a.raceSession ?? a.session).lifecycle.startAtMs; });
  // GO's tick ran: frame f's keys go down before the f-th tick after it, as the driver presses them (driver.ts edges)
  await nat.evaluate(() => {
    const CODES = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ShiftLeft', 'ControlLeft', 'Space', 'ArrowDown'];
    const held = CODES.map(() => false);
    window.__press = action => {
      const want = [action[0] === 1 || action[0] === 3, action[0] === 2 || action[0] === 3, action[1] >= 1, action[2] >= 1, action[3] >= 1, action[4] >= 1, action[5] >= 1];
      const repress = want.map((_, i) => i >= 2 && action[i - 1] === 2 && held[i]);
      const key = (code, down) => window.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, bubbles: true, cancelable: true }));
      want.forEach((_, i) => { if ((held[i] && !want[i]) || repress[i]) key(CODES[i], false); });
      want.forEach((_, i) => { if ((!held[i] && want[i]) || repress[i]) key(CODES[i], true); });
      want.forEach((w, i) => { held[i] = w; });
    };
  });
  let finish = null;
  for (let f = 0; finish === null || f <= finish + AFTER.at(-1); f++) {
    await nat.evaluate(a => window.__press(a), finish === null ? inputs[f] ?? [0, 0, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0]);
    await nat.clock.runFor(16);
    if (finish === null && (await lc()).finish) finish = f + 1; // the driver's cursor after this tick
    if (finish !== null && AFTER.includes(f + 1 - finish)) await nat.screenshot({ path: path.join(shots, `game-${f + 1 - finish}.png`) });
    if (f > inputs.length + 1000) throw new Error('the native race never finished');
  }
  const nativeResult = await lc();
  await nat.close();

  // --- the TAS driver
  const tas = await browser.newPage({ viewport });
  await tas.goto(url(false));
  await ready(tas);
  const tasFinish = await tas.evaluate(([inputs, goPhase]) => {
    const g = window.__game;
    g.setPreviousBest(null);
    g.setPhase(goPhase);
    g.setInputs(inputs, inputs.length + 10);
    return g.verify(inputs.length + 10).finishFrame ?? (() => { throw new Error('the TAS race does not finish'); })();
  }, [inputs, goPhase]);
  await tas.evaluate(([used, frames]) => window.__game.setInputs(used, frames), [inputs.slice(0, tasFinish), tasFinish + 501]);
  // the background work the TAS page runs when idle: discovery, then keyframes over the whole timeline, outro included
  await tas.evaluate(() => window.__game.seek(0));
  while (await tas.evaluate(() => { const g = window.__game, t = performance.now(); while (performance.now() - t < 2000) if (!g.work(100)) return false; return true; }));
  for (const k of AFTER) {
    await tas.evaluate(f => { const g = window.__game; g.seek(0); g.seek(f); }, tasFinish + k);
    await tas.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    await tas.screenshot({ path: path.join(shots, `tas-${k}.png`) });
  }

  // --- compare
  const cmp = await browser.newPage();
  const diff = (a, b) => cmp.evaluate(async ([a, b]) => {
    const img = async s => { const i = new Image(); i.src = `data:image/png;base64,${s}`; await i.decode(); return i; };
    const [x, y] = [await img(a), await img(b)];
    const c = document.createElement('canvas'); c.width = x.width; c.height = x.height;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(x, 0, 0); const p = g.getImageData(0, 0, c.width, c.height).data;
    g.clearRect(0, 0, c.width, c.height); g.drawImage(y, 0, 0); const q = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 0; i < p.length; i += 4) if (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]) > 24) n++;
    return n / (p.length / 4);
  }, [fs.readFileSync(a).toString('base64'), fs.readFileSync(b).toString('base64')]);
  console.log(`GO ${goPhase} ms after the countdown in both; finish frame: game ${finish} (${nativeResult.elapsed} ms), TAS ${tasFinish}`);
  for (const k of AFTER) console.log(`finish +${k}: ${(100 * await diff(path.join(shots, `game-${k}.png`), path.join(shots, `tas-${k}.png`))).toFixed(2)}% of pixels differ`);
  console.log(`screenshots: ${shots}`);
} finally {
  await browser.close();
}
