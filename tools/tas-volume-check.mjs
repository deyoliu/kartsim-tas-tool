// #14: in the exe, the volume slider's thumb sits flush left when muted or at 0, flush right at 100 and in the
// middle at 50, at 1280/1600/1920 wide and 100/125/150% scale; the slider is centred on the mute button.
// Starts the exe, emulates each width and scale over DevTools, screenshots the slider and finds the thumb and the
// track in the pixels. Writes the screenshots and a report to --out. Exit 1 if any case is off by more than 2 px.
//   bash tools/remote_exe_test.sh --fetch runs/bench/volume tools/tas-volume-check.mjs
//   node tools/tas-volume-check.mjs [--exe TAS工具.exe] [--out runs/bench/volume] [--web <origin>]
// --web checks a page that is already served (dev mode) in headless Edge instead of starting the exe.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchExe, exited } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';
import { execFileSync } from 'node:child_process';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const argv = process.argv.slice(2);
const opt = (flag, fallback) => { const i = argv.indexOf(flag); return i < 0 ? fallback : argv[i + 1]; };
const out = path.resolve(root, opt('--out', 'runs/bench/volume'));
const web = opt('--web', null);
const TOLERANCE = 2;
const WIDTHS = [1280, 1600, 1920], SCALES = [1, 1.25, 1.5];
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

fs.mkdirSync(out, { recursive: true });
let proc = null, browser, page, profile;
if (web) {
  browser = await chromium.launch({ channel: 'msedge' });
  page = await browser.newPage();
  await page.goto(web);
} else {
  profile = tempDir('tas-volume');
  ({ proc, browser, page } = await launchExe({ exe: path.resolve(root, opt('--exe', 'TAS工具.exe')), chromium, cdpPort: opt('--cdp-port', '8797'), profile }));
}

/** Thumb and track columns, in device pixels of the slider's own screenshot (border excluded). */
async function measure(png) {
  return page.evaluate(async b64 => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const { data, width, height } = g.getImageData(0, 0, img.width, img.height);
    const px = (x, y) => data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3);
    // Background: the most common colour of the left and right columns' corners.
    const bg = px(0, 0);
    const fg = (x, y) => { const p = px(x, y); return Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]) > 60; };
    const counts = [], rows = [];
    for (let x = 0; x < width; x++) {
      let n = 0, top = -1, bottom = -1;
      for (let y = 0; y < height; y++) if (fg(x, y)) { n++; if (top < 0) top = y; bottom = y; }
      counts.push(n); rows.push([top, bottom]);
    }
    const max = Math.max(...counts);
    const thumb = counts.map((n, x) => (n >= max * 0.6 ? x : -1)).filter(x => x >= 0);
    const track = counts.map((n, x) => (n > 0 ? x : -1)).filter(x => x >= 0);
    // Track centre row: middle of the foreground in the column furthest from the thumb.
    const tl = thumb[0], tr = thumb.at(-1);
    const far = (tl - track[0]) > (track.at(-1) - tr) ? track[0] + 2 : track.at(-1) - 2;
    const thumbPixels = [];
    for (let x = tl; x <= tr; x++) for (let y = 0; y < height; y++) if (fg(x, y)) thumbPixels.push(px(x, y));
    const mean = [0, 1, 2].map(i => Math.round(thumbPixels.reduce((s, p) => s + p[i], 0) / thumbPixels.length));
    return { thumbLeft: tl, thumbRight: tr, trackLeft: track[0], trackRight: track.at(-1), trackRow: (rows[far][0] + rows[far][1]) / 2, thumbColour: mean, height };
  }, png.toString('base64'));
}

const cdp = await page.context().newCDPSession(page);
await page.locator('.tab[data-page=settings]').click();
await page.waitForSelector('.volume-box .volume', { timeout: 120000 });
const setVolume = v => page.evaluate(v => {
  const s = document.querySelector('.volume-box .volume');
  s.value = String(v); s.dispatchEvent(new Event('input', { bubbles: true }));
}, v);
const cases = [['muted', async () => { await setVolume(50); await page.click('.volume-box .mute'); }], ['0', () => setVolume(0)], ['50', () => setVolume(50)], ['100', () => setVolume(100)]];

const report = [];
let failures = 0;
for (const scale of SCALES) for (const width of WIDTHS) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: scale, mobile: false });
  await page.waitForTimeout(300);
  for (const [name, set] of cases) {
    await set();
    await page.waitForTimeout(100);
    const box = await page.evaluate(() => {
      const r = e => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
      const s = document.querySelector('.volume-box .volume');
      const cs = getComputedStyle(s);
      return { slider: r(s), mute: r(document.querySelector('.volume-box .mute')), value: s.value, border: parseFloat(cs.borderLeftWidth) || 0 };
    });
    const b = box.border; // a border is not part of the slider
    const clip = { x: box.slider.x + b, y: box.slider.y + b, width: box.slider.w - 2 * b, height: box.slider.h - 2 * b };
    // DevTools' own capture: device pixels at the emulated scale (Playwright's would use its own scale).
    const shot = Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } })).data, 'base64');
    const file = `s${scale * 100}-w${width}-${name}.png`;
    fs.writeFileSync(path.join(out, file), shot);
    const m = await measure(shot);
    const want = name === 'muted' || name === '0' ? 'left' : name === '100' ? 'right' : 'middle';
    const err = want === 'left' ? m.thumbLeft - m.trackLeft
      : want === 'right' ? m.trackRight - m.thumbRight
      : (m.thumbLeft + m.thumbRight) / 2 - (m.trackLeft + m.trackRight) / 2;
    // Vertical: slider track centre vs the mute button centre, in device pixels.
    const muteCentre = (box.mute.y + box.mute.h / 2 - clip.y) * scale;
    const vErr = m.trackRow - muteCentre;
    const ok = Math.abs(err) <= TOLERANCE && Math.abs(vErr) <= TOLERANCE;
    if (!ok) failures++;
    report.push({ scale, width, case: name, value: box.value, want, err, vErr: Number(vErr.toFixed(1)), ...m, file, ok });
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${scale * 100}% ${width} ${name.padEnd(5)} thumb ${want} off by ${err} px, centre off by ${vErr.toFixed(1)} px, thumb rgb(${m.thumbColour})`);
  }
}
// #5 must not regress: unmuting returns to the volume before the mute
await setVolume(70);
await page.click('.volume-box .mute');
const mutedAt = await page.$eval('.volume-box .volume', e => e.value);
await page.click('.volume-box .mute');
const unmutedAt = await page.$eval('.volume-box .volume', e => e.value);
const restores = mutedAt === '0' && unmutedAt === '70';
if (!restores) failures++;
console.log(`${restores ? 'ok  ' : 'FAIL'} unmute restores the volume: 70 -> muted ${mutedAt} -> unmuted ${unmutedAt}`);
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
await cdp.send('Emulation.clearDeviceMetricsOverride');
await browser.close();
if (proc) {
  try { execFileSync('taskkill', ['/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  if (!await exited(proc, 15000)) try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  removeTemp(profile);
}
console.log(`${failures} of ${report.length + 1} checks failed (slider cases: off by more than ${TOLERANCE} px); screenshots in ${path.relative(root, out)}`);
process.exitCode = failures ? 1 : 0;
