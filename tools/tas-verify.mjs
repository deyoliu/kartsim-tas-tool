// #19 validator: rerun a key file in KartSim's own game code, from restart through the 7 s countdown, one full game
// tick every 16 ms (tas/game.html, driver.verify), and compare it with the TAS tool's physics (TasSession, the same
// keyboard-env the server runs). Reports the finish frame of both and the largest position difference over the race.
// Needs the TAS Vite (tas/launch.ps1, http://127.0.0.1:8790) and playwright-core (PLAYWRIGHT_CORE=<package dir>).
// Run from external/KartSim/kart-ai-lab, as the tests are:
//   node --import ./src/bootstrap.mjs ../../../tools/tas-verify.mjs <keys.frames.json|keys.txt> [more…] [--track desert_R01] [--vehicle 1587] [--web <origin>]
// The track comes from the file (frames.json `track`) or --track. Exit 1 unless every file finishes in both at the same
// frame with every position within 1e-4 m.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { TasSession, validateInputs } from './tas-session.mjs';
import { parseInputs } from './tas-text.mjs';

const say = line => process.stdout.write(`${line}\n`); // race-core (through tas-session) silences console.log
const TOLERANCE = 1e-4;
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790'), trackArg = opt('track'), vehicleArg = opt('vehicle');
const files = args;
if (!files.length) { console.error('usage: tas-verify.mjs <keys.frames.json|keys.txt> [more…] [--track t] [--vehicle id] [--web origin]'); process.exit(2); }

/** A key file -> { inputs, track, vehicle }: a .frames.json (array, or { frames|inputs, track, vehicle }) or TAS text. */
function load(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (/\.json$/i.test(file)) {
    const j = JSON.parse(text);
    return { inputs: validateInputs(Array.isArray(j) ? j : j.frames ?? j.inputs), track: j.track, vehicle: j.vehicle };
  }
  const { inputs, meta } = parseInputs(text);
  return { inputs, track: meta.track, vehicle: meta.vehicle };
}

const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
let failures = 0;
try {
  for (const file of files) {
    const keys = load(file);
    const track = trackArg ?? keys.track ?? 'desert_R01', vehicle = Number(vehicleArg ?? keys.vehicle ?? 1587);
    const t0 = Date.now();
    const session = await TasSession.create({ track, vehicle, inputs: keys.inputs });
    const tool = { finishFrame: session.finishFrame, x: session.cols.x, y: session.cols.y, z: session.cols.z };
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.goto(`${web}/game.html?track=${track}&vehicle=${vehicle}`);
    await page.waitForFunction(() => window.__gameReady || window.__gameError, null, { timeout: 300000 });
    const error = await page.evaluate(() => window.__gameError);
    if (error) throw new Error(error);
    const game = await page.evaluate(inputs => {
      const g = window.__game; g.setInputs(inputs);
      const r = g.verify(inputs.length);
      return { finishFrame: r.finishFrame, finishElapsedMs: r.finishElapsedMs, positions: r.positions.map(p => [p.x, p.y, p.z]) };
    }, keys.inputs);
    await page.close();
    // positions are float32 in the tool's telemetry: compare them as the tool stores them
    let max = 0, at = 0;
    const n = Math.min(game.positions.length, (tool.finishFrame ?? keys.inputs.length) + 1);
    for (let k = 0; k < n; k++) {
      const [x, y, z] = game.positions[k];
      const d = Math.hypot(Math.fround(x) - tool.x[k], Math.fround(y) - tool.y[k], Math.fround(z) - tool.z[k]);
      if (d > max) { max = d; at = k; }
    }
    const ok = tool.finishFrame !== null && tool.finishFrame === game.finishFrame && max <= TOLERANCE;
    if (!ok) failures++;
    const sec = f => (f === null ? 'not finished' : `frame ${f} (${(f * 0.016).toFixed(3)} s)`);
    say(`${ok ? 'ok  ' : 'FAIL'} ${path.basename(file)} ${track}: tool ${sec(tool.finishFrame)}, game ${sec(game.finishFrame)}; `
      + `largest position difference ${max.toExponential(2)} m at frame ${at} of ${n - 1}; ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
} finally {
  await browser.close();
}
say(failures ? `${failures} of ${files.length} failed` : `all ${files.length} reproduce`);
process.exitCode = failures ? 1 : 0;
