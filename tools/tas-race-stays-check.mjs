// #27: the 3D view stays in the race. The game leaves a time attack by itself once its clock passes the finish by more
// than 8000 ms (timeattack/lifecycle.ts updateResult -> return-to-ready) and there is no way back but a page reload.
//   1. The cursor rests on the last frame of the timeline and the keys are replaced by ones that finish earlier (what
//      loading a faster record, switching to a faster branch or an undo does): the view is still the race, on the new
//      last frame.
//   2. The game is driven past the last frame of the timeline (what the background discovery does): still the race.
// The slower keys are the loaded ones with the throttle released over the last frames before the finish, then held again.
// Needs the dev TAS tool (tas/launch.ps1) or the exe (tools/tas-exe-run.mjs) and playwright-core (PLAYWRIGHT_CORE=<dir>).
//   node tools/tas-race-stays-check.mjs [--web http://127.0.0.1:8790]
// Exit 0 when every check passes.
import { createRequire } from 'node:module';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790');
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };

// autoplay allowed, as in the tool once it has been clicked: the game's way back to Ready waits for its AudioContext to resume
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push(e.message));

async function load() {
  await page.goto(`${web}/`);
  await page.locator(".tab[data-page=editor]").click();
  await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000, polling: 200 });
  // no background work: it moves the game state off the shown frame between our seeks and reads
  await page.evaluate(() => { window.__tas.world.game.work = () => false; });
}
/** What the game is showing: the stage's name, and the frame the driver and the page are on. */
const where = () => page.evaluate(() => {
  const g = window.__tas.world.game;
  return { stage: g.app.presenter.stages.currentName, leaving: g.app.racePageTransition, asked: g.app.session.lifecycle?.returnedToReady, audio: g.app.audio.context?.state,
    game: g.cursor, cursor: window.__tas.state.cursor, end: window.__tas.store.end() };
});
const idle = () => page.waitForFunction(() => window.__tas.state.busy === 0, null, { timeout: 120000, polling: 100 });
/** The game's return to Ready is asynchronous (a curtain, then the Ready stage): give it time to happen. */
const settle = () => page.waitForTimeout(3000);
const replace = async keys => { await page.evaluate(k => window.__tas.store.replaceInputs(k), keys); await idle(); };

try {
  await load();
  const F = await page.evaluate(() => window.__tas.state.info.finishFrame);
  if (F === null) throw new Error('the race does not finish: nothing to check');
  const race = (await where()).stage;
  const fast = await page.evaluate(() => window.__tas.state.inputs);

  // 1. on the last frame, then keys that finish earlier
  let slowF = null;
  const onward = Array.from({ length: 600 }, () => [0, 1, 0, 0, 0, 0]); // the keys may end on the finish frame: throttle on, straight ahead
  for (const n of [40, 20, 80, 10]) {
    const slow = [...fast.slice(0, F).map((f, i) => i >= F - n ? [f[0], 0, 0, 0, 0, 0] : f), ...onward];
    await replace(slow);
    slowF = await page.evaluate(() => window.__tas.state.info.finishFrame);
    if (slowF !== null && slowF > F) break;
    slowF = null;
  }
  if (slowF === null) throw new Error('no slower finish from releasing the throttle before the line');
  await page.evaluate(() => window.__tas.store.setCursor(1e9));
  await page.waitForFunction(f => window.__tas.world.game.cursor === f, slowF + 500, { timeout: 120000, polling: 100 });
  await replace(fast);
  await settle();
  const a = await where();
  check('faster keys with the cursor on the last frame: still the race, on the new last frame',
    a.stage === race && !a.leaving && a.cursor === F + 500 && a.game === F + 500,
    `finish ${slowF} -> ${F}; stage ${a.stage} (the race is ${race}), leaving ${a.leaving}, the game asked to leave ${a.asked}, audio ${a.audio}, cursor ${a.cursor}, game on ${a.game}, last frame ${a.end}`);

  // 2. the game driven past the last frame
  await load();
  await page.evaluate(f => window.__tas.world.game.seek(f), F + 520);
  await settle();
  const b = await where();
  check('20 frames past the last frame: still the race', b.stage === race && !b.leaving,
    `stage ${b.stage} (the race is ${race}), leaving ${b.leaving}, the game asked to leave ${b.asked}, audio ${b.audio}, game on ${b.game}`);

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
