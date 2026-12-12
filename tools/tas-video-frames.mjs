// Frames of an online race video (a human record on B站) at a fixed step, and contact sheets of chosen crops, for reading a run off its
// HUD: speedometer, gauge bar, nitro slots, race timer, minimap, the kart's attitude. Headless Edge seeks the page's <video> and screenshots
// it (the B站 download is blocked, so this is the way in; runs/ref-video/ holds the readings). Secondary only.
//   PLAYWRIGHT_CORE=<TAS repo>/bin/playwright-core node tools/tas-video-frames.mjs --url https://www.bilibili.com/video/BV1tZJVzSE3C
//       --from 6.9 --to 15 --step 0.1 --out runs/ref-video/xun-start [--crops "full:0,0,1,1;hud:0.38,0.82,0.25,0.18"] [--per-sheet 40] [--cols 8] [--width 240]
// Writes <out>/<video seconds>.png per frame, <out>/frames.json ({ t asked, t shown } per frame) and <out>/sheet-<crop>-<n>.png:
// a grid of the crop (x, y, w, h as fractions of the frame), each tile labelled with its video second.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({ options: {
  url: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, step: { type: 'string', default: '0.1' }, out: { type: 'string' },
  crops: { type: 'string', default: 'full:0,0,1,1' }, 'per-sheet': { type: 'string', default: '40' }, cols: { type: 'string', default: '8' }, width: { type: 'string', default: '240' },
  'sheets-only': { type: 'boolean', default: false },
} });
const say = line => process.stdout.write(`${line}\n`);
const { chromium } = createRequire(path.join(process.env.PLAYWRIGHT_CORE, 'x.js'))('playwright-core');
fs.mkdirSync(a.out, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const name = t => `${t.toFixed(2).padStart(7, '0')}.png`;

if (!a['sheets-only']) {
  // The B站 page can navigate once more after loading (player or quality switch), which kills the page's context: (re)load until the video
  // plays, and redo a frame whose seek died that way.
  const ready = async () => {
    await page.waitForLoadState('load', { timeout: 60000 }).catch(() => {});
    // danmaku, controls and overlays off: only the picture
    await page.addStyleTag({ content: '.bpx-player-row-dm-wrap,.bpx-player-control-wrap,.bpx-player-top-wrap,.bpx-player-toast-wrap,.bpx-player-state-wrap,.bpx-player-ending-wrap,.bpx-player-cmd-dm-wrap{display:none!important}' });
    await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 1; }, null, { timeout: 60000 });
    // no play(): the page may pause it again (or never start it); a seek on the paused video loads the frame
    await page.waitForFunction(() => { const v = document.querySelector('video'); return v.duration > 0 && v.videoWidth > 0; }, null, { timeout: 60000 });
    return page.evaluate(() => { const v = document.querySelector('video'); v.muted = true; v.pause(); return { url: location.href, w: v.videoWidth, h: v.videoHeight, duration: v.duration }; });
  };
  await page.goto(a.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(8000);
  const info = await ready();
  say(`${info.url}: video ${info.w}x${info.h}, ${info.duration.toFixed(1)} s`);
  const shown = [];
  for (let t = Number(a.from); t <= Number(a.to) + 1e-9; t += Number(a.step)) for (let tries = 0; ; tries++) try {
    const at = await page.evaluate(t => new Promise(resolve => {
      const v = document.querySelector('video');
      // a paused headless video may never call requestVideoFrameCallback: fall back to currentTime after 500 ms
      const done = () => { setTimeout(() => resolve(v.currentTime), 500); v.requestVideoFrameCallback?.((_, m) => resolve(m.mediaTime)); };
      const timer = setTimeout(() => resolve(v.currentTime), 5000);
      v.addEventListener('seeked', () => { clearTimeout(timer); done(); }, { once: true });
      v.currentTime = t;
    }), t);
    await page.waitForTimeout(80);
    await page.locator('video').screenshot({ path: path.join(a.out, name(t)) });
    shown.push({ t: Number(t.toFixed(3)), shown: at });
    say(`${t.toFixed(2)} -> ${at.toFixed(3)}`);
    break;
  } catch (e) {
    if (tries >= 3) throw e;
    say(`frame ${t.toFixed(2)}: ${e.message.split('\n')[0]}; waiting for the video again`);
    await ready();
  }
  fs.writeFileSync(path.join(a.out, 'frames.json'), JSON.stringify(shown));
  say(`${shown.length} frames in ${a.out}`);
}

// contact sheets: one page of <div> tiles, each clipping the crop out of a frame
const files = fs.readdirSync(a.out).filter(f => /^\d+\.\d+\.png$/.test(f)).sort();
const per = Number(a['per-sheet']), cols = Number(a.cols), W = Number(a.width);
for (const spec of a.crops.split(';')) {
  const [label, box] = spec.split(':'), [x, y, w, h] = box.split(',').map(Number);
  const tileH = Math.round(W * (9 / 16) * h / w);
  for (let i = 0; i < files.length; i += per) {
    const tiles = files.slice(i, i + per).map(f => `<div style="position:relative;width:${W}px;height:${tileH}px;overflow:hidden;border:1px solid #000">`
      + `<img src="data:image/png;base64,${fs.readFileSync(path.join(a.out, f)).toString('base64')}" style="position:absolute;width:${W / w}px;left:${-x * W / w}px;top:${-y * (W / w) * 9 / 16}px">`
      + `<span style="position:absolute;left:2px;top:0;color:#f00;font:bold 13px sans-serif;background:#fff8">${f.replace('.png', '')}</span></div>`).join('');
    const sheet = await browser.newPage({ viewport: { width: cols * (W + 2), height: 400 } });
    await sheet.setContent(`<body style="margin:0;display:grid;grid-template-columns:repeat(${cols},${W + 2}px)">${tiles}</body>`);
    await sheet.waitForLoadState('load');
    const out = path.join(a.out, `sheet-${label}-${String(i / per).padStart(2, '0')}.png`);
    await sheet.screenshot({ path: out, fullPage: true });
    await sheet.close();
    say(`sheet ${out}`);
  }
}
await browser.close();
