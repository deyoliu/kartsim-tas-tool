// The tool's page after the #29 rework: four tabs under a thin status bar, checked at 1920x1080 and 1366x768.
// For every tab: no page error, nothing outside the viewport, no horizontal scrollbar, no text under 15 px, no `title`
// attribute, no parenthesis and no engineering word in visible text, a tab switch under 300 ms (slowest of 20). In the editor
// the six blocks (game view, timeline, transport, key table, values panel, saves and branches) keep their boxes to 0 px
// while every control is clicked, and the two overlays (俯瞰圖, 匯入匯出) are checked open. Screenshots go to --out.
// The 訓練 page: the replay (the best race in the game's own view) moves within 2 s of switching to the tab, keeps real time (at least 56 game
// frames a second, no gap over 150 ms between pictures) and stops while another tab is shown; its race ends at the best's time and its positions equal the editor's game view; every reward description is folded until its
// label is clicked and 預設 N puts the default back; and a new best: a faster race is put into the smoke service's branch, then within 15 s
// 「AI 最佳」 and the replay are that race and the keys edited before are still in their own branch, frame for frame.
// That part runs against a smoke service (not the live one): the exe must start with KARTSIM_TRAIN_PORT and KARTSIM_TRAIN_ROOT of it
// (training/runs/tool-smoke: a branch that has a best race, stopped). The branch's best is made a slower race first and the original is put
// back at the end (a copy waits in runs/ui-check/smoke-orig while the check runs; a check that died is undone by the next one).
// 輕量 (after the sizes above, runLite): with it on at the first load every tab passes the same page checks and no iframe exists at all (the replay box
// and the editor's view are gone, the curve takes the replay's place); the key table still edits a key, the timeline moves the cursor, play runs it;
// an idle tab asks for no more animation frames than the records tab; the state is polled every 5 s or slower. At the first size only: the button turns it off, the
// replay plays again within 240 s and moves within 2 s of switching to the tab; then a training of another combination of the smoke root is started
// straight through the service (KARTSIM_TRAIN_PORT, never 8805) and the page must open it by itself within 60 s with its replay moving, one /api/open and
// no reload loop; then the way back is started with /api/open refused by the check: one sentence on the toast, one attempt, no reload. The training is
// stopped at the end. Needs a second combination with a best race in the service root, else that part is reported and skipped.
//   node tools/tas-exe-run.mjs --exe app/target/release/kartsim-tas.exe tools/tas-ui-check.mjs [--out runs/ui-check] [--sizes 1920x1080,1366x768]
//        [--service-root training/runs/tool-smoke] [--no-lite | --lite-only] [--no-cards | --cards-only] [--no-records | --records-only]
//        [--no-settings | --settings-only] [--no-install | --install-only] [--no-curve | --curve-only] [--no-themes | --themes-only] [--themes sky,race,mint,night,neon | all]
//        [--no-layouts | --layouts-only] [--layouts wide,three,lanes,replay,tiles,cards,list | all]
//        [--editor-only [--map-only]]  (the editor and its map window alone, on the track the server has open: see runEditor)
// The pictures (runCards, in 輕量): the picker's kart rows and the track rows in view show images that loaded, no container or archive index is read, a
// reload fetches no picture again, a kart missing from the server's list keeps its name and has no image. At both sizes the picker open in the
// full page passes the same checks (pictureChecks) besides the page checks above.
// The 賽道紀錄 tab (runRecords, in 輕量, at both sizes, against the smoke service): one row per ok track under its theme; the time, label and kart of a track against the
// service's answers and the editor bests planted in localStorage; the opened row lists the service's branches; 接著練 trains exactly that branch (the test service is
// started and stopped again, its selection stays on that branch); a kart no longer ok keeps its records and has no button; pictures only for rows near the view and
// none while the tab is hidden; no branch list asked for while hidden except the editor's own; the tab switch with the list drawn. Needs KARTSIM_TRAIN_PORT for 接著練.
// The colour schemes (runThemes, #29 stage 2; the first --sizes entry only, `--themes-only` is the one command for the five schemes): the 配色 row switches the page at once
// without a reload, and in each of 晴空 賽車 薄荷 夜幕 霓虹 every tab, the map and 匯入匯出 windows, the picker, the confirm dialog, the toast and the install screen
// pass the page checks above and a contrast check (every text 3:1 against what is behind it, every filled control 1.08:1 against its surroundings; thresholds
// argued where MIN_TEXT is defined); the scheme survives a reload; screenshots `<size>-theme-<id>-train|settings|records|editor-map|install.png` go to --out.
// The layouts (runLayouts and runLayoutsLite, #29 stage 3; both sizes, the one command: `--layouts a,b` narrows the ids, `--layouts-only` runs only them): each button of 設定 → 編輯器版面 (大畫面 三欄 橫軌), 訓練版面
// (大重播 數字磚), 賽道紀錄版面 (卡片 清單) changes its page at once (no reload: a marker on `window` survives), stores it and the button follows; in every layout of every page the page checks of the
// tab and what the layout must still show or do pass (layoutFacts: the replay larger in 大重播 and moving, one lane per key in 橫軌, the three groups side by side in 大畫面, the same
// tracks and buttons in 卡片 and 清單, a circled stretch is one whole line), the editor's six blocks keep their boxes through every click, the page is photographed
// (`<size>-layout-<page>-<id>.png`); in 夜幕 every layout is checked again with the contrast checks (`<size>-layout-night-<page>-<id>.png`); 橫軌 + 大重播 + 卡片 survive a reload and an unknown
// stored layout falls back to the default; then the same in 輕量 (`<size>-layout-lite-…`), where a click on a lane cell edits a key. Other schemes are not multiplied with the layouts.
// The 設定 tab (runSettings, in 輕量, at both sizes): nine rows (關閉視窗時, CPU 用量, 音量, 配色, the three layouts, 輕量, 上游帳號 [#11: its answers come from fakeUpstream, so no run
// reads or writes the account the exe keeps]); each control changes what it should (the service's setting,
// the volume this browser keeps, the 輕量 preference) and the choice survives a reload; every value is put back (cpu is left alone while the service trains).
// The install screen (runInstall, in 輕量, at both sizes): the page's state answer is rewritten (no real install starts; the start request is answered by the check):
// idle with room, too little room, running, failed, a reload while it runs, an answer without `install`, and the answer "installed" (the page reloads by itself and
// starts the combination it remembered, the request answered by the check so the smoke service trains nothing). Each state is checked to cover the whole window
// and to pass the page checks.
// The dots of the progress curve (runCurve, #40, in 輕量, the first size, the state answer rewritten): the finished test races of each branch painted behind the best line, in every scheme.
// Needs playwright-core (PLAYWRIGHT_CORE=<package dir>) and Edge. Exit code 0 when every check passes.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const web = opt('web', 'http://127.0.0.1:8790');
const out = path.resolve(root, opt('out', 'runs/ui-check'));
const sizes = opt('sizes', '1920x1080,1366x768').split(',').map(s => s.split('x').map(Number));
const SWITCHES = 20, SWITCH_MS = 300;
const themeIds = opt('themes', 'all') === 'all' ? ['sky', 'race', 'mint', 'night', 'neon'] : opt('themes', 'all').split(',');
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, ms, step = 300) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) { try { const v = await fn(); if (v) return v; } catch { /* not yet */ } } return null; };
const TABS = [['train', '訓練'], ['editor', '編輯器'], ['records', '賽道紀錄'], ['settings', '設定']];
const BLOCKS = ['.ed-view', '.ed-view .view16', '.ed-tl', '.ed-ctrl', '.ed-keys', '.ed-num', '.ed-br'];

// ---------------------------------------------------------------- the smoke service's branch: a slower best first, the original back at the end
const smokeRoot = path.resolve(root, opt('service-root', process.env.KARTSIM_TRAIN_ROOT ?? 'training/runs/tool-smoke'));
const keep = path.resolve(root, 'runs/ui-check/smoke-orig'), slowDir = path.resolve(root, 'runs/ui-check/smoke-slow');
const FILES = ['best.frames.json', 'best.json']; // the frames first, best.json last: it says the keys are ready
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeAtomic = (file, text) => { fs.writeFileSync(`${file}.tmp`, text); fs.renameSync(`${file}.tmp`, file); };
const pad6 = f => { const g = f.slice(0, 6); while (g.length < 6) g.push(0); return g; };
const smokeDir = () => { const sel = readJson(path.join(smokeRoot, 'service.json')).selection; return path.join(smokeRoot, `${sel.track}~${sel.kart}`, sel.branch); };

/** A race that finishes legally and is slower than `orig`: the same keys after a few idle frames (the car waits at the start), and when those do not finish (a
 *  desert race is sensitive: the smoke branch's own best, an AI's, hits walls after any delay) the demo race of the exe (runs/demo, 120.2 s, desert and kart 1587). */
function slowRace(info, orig) {
  const cached = path.join(slowDir, 'slow.json');
  if (fs.existsSync(cached) && readJson(cached).from === info.id) return readJson(cached);
  fs.mkdirSync(slowDir, { recursive: true });
  const lab = path.join(root, 'external/KartSim/kart-ai-lab'), file = path.join(slowDir, 'try.frames.json'), stats = path.join(slowDir, 'try.stats.json');
  const replay = frames => {
    fs.writeFileSync(file, JSON.stringify(frames));
    execFileSync(process.execPath, ['--import', './src/bootstrap.mjs', '../../../training/tools/race-stats.mjs', file, '--track', info.track, '--vehicle', String(info.vehicle), '--laps', String(info.laps ?? 2), '--json', stats],
      { cwd: lab, windowsHide: true, stdio: 'ignore' });
    return readJson(stats);
  };
  const slower = (frames, idle) => {
    let s = replay(frames);
    // race-stats counts a race only when it ends on the file's last frame; keys after the finish (the demo has one) are cut off and the rest replayed again
    if (!s.finished && s.finishFrame < frames.length) s = replay(frames = frames.slice(0, s.finishFrame));
    if (!(s.finished && s.timeMs > info.timeMs)) return null;
    const slow = { from: info.id, idle, frames, stats: s };
    fs.writeFileSync(cached, JSON.stringify(slow));
    return slow;
  };
  for (const k of [8, 4, 16, 2, 24, 1, 32]) {
    const slow = slower([...Array.from({ length: k }, () => [0, 0, 0, 0, 0, 0]), ...orig.map(pad6)], k);
    if (slow) return slow;
  }
  const demo = path.join(root, 'runs/demo/desert-117344.frames.json');
  if (info.track === 'desert_R01' && Number(info.vehicle) === 1587 && fs.existsSync(demo)) {
    const raw = readJson(demo), slow = slower((Array.isArray(raw) ? raw : raw.frames).map(pad6), 'demo');
    if (slow) return slow;
  }
  throw new Error('no slower legal race could be made from the smoke branch\'s best');
}
// The copy says which branch folder it came from (where.txt): a check that died is undone in that folder, whatever service root this run uses.
function restoreSmoke() {
  if (!fs.existsSync(path.join(keep, 'best.json')) || !fs.existsSync(path.join(keep, 'where.txt'))) return;
  const where = fs.readFileSync(path.join(keep, 'where.txt'), 'utf8').trim();
  if (fs.existsSync(where)) for (const f of FILES) { fs.copyFileSync(path.join(keep, f), path.join(where, `${f}.tmp`)); fs.renameSync(path.join(where, `${f}.tmp`), path.join(where, f)); }
  for (const f of FILES) fs.unlinkSync(path.join(keep, f));
}
/** Backs the branch's best up, makes it the slower race; returns what the check needs to publish the original later. */
function prepareSmoke() {
  fs.mkdirSync(keep, { recursive: true });
  restoreSmoke(); // an earlier check that died
  for (const f of FILES) fs.copyFileSync(path.join(smokeDir(), f), path.join(keep, f));
  fs.writeFileSync(path.join(keep, 'where.txt'), smokeDir());
  const info = readJson(path.join(keep, 'best.json')), raw = readJson(path.join(keep, 'best.frames.json')), orig = Array.isArray(raw) ? raw : raw.frames;
  const slow = slowRace(info, orig), now = Date.now(), id = `${now}-${slow.stats.timeMs}`;
  writeAtomic(path.join(smokeDir(), 'best.frames.json'), JSON.stringify(slow.frames));
  const { timeMs, collisions, nitroShare, links, exceeds } = slow.stats;
  writeAtomic(path.join(smokeDir(), 'best.json'), JSON.stringify({ ...info, timeMs, collisions, nitroShare, links, exceeds, frames: slow.frames.length, updated: now, id }));
  return { slow: { id, timeMs }, fast: { info, frames: orig } };
}
/** The original race becomes the branch's best again, with a new id: a faster race has arrived. */
function publishFaster({ info, frames }) {
  const now = Date.now(), id = `${now}-${info.timeMs}`;
  writeAtomic(path.join(smokeDir(), 'best.frames.json'), JSON.stringify(frames));
  writeAtomic(path.join(smokeDir(), 'best.json'), JSON.stringify({ ...info, updated: now, id }));
  return id;
}

/** Runs in the page: what is wrong with the visible part of the document right now. */
const AUDIT = () => {
  const WORDS = /評分點|路段門|快照|outro|frames\.json|checkpoint|inputs|snapshot|keyframe/i;
  const r = { small: [], titles: [], parens: [], words: [], outside: [], scroll: [], cut: [], seen: 0 };
  const shown = el => { const b = el.getBoundingClientRect(), s = getComputedStyle(el); return b.width > 0 && b.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const text = node.textContent.trim(), el = node.parentElement;
    if (!text || !el || ['SCRIPT', 'STYLE', 'OPTION'].includes(el.tagName) || el.closest('[hidden]') || !shown(el)) continue;
    r.seen++;
    const px = parseFloat(getComputedStyle(el).fontSize);
    if (px < 15) r.small.push(`${px}px 「${text.slice(0, 24)}」`);
    if (/[()（）]/.test(text)) r.parens.push(`「${text.slice(0, 30)}」`);
    if (WORDS.test(text)) r.words.push(`「${text.slice(0, 30)}」`);
  }
  for (const el of document.querySelectorAll('[title]')) r.titles.push(`${el.tagName.toLowerCase()} 「${el.getAttribute('title').slice(0, 30)}」`);
  for (const el of document.querySelectorAll('[placeholder]')) if (shown(el) && /[()（）]/.test(el.placeholder)) r.parens.push(`placeholder 「${el.placeholder}」`);
  const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
  if (document.documentElement.scrollWidth > vw || document.body.scrollWidth > vw) r.scroll.push(`page ${document.documentElement.scrollWidth} > ${vw}`);
  // The nearest ancestor that clips or scrolls its content (the body and the root do not count).
  const clipper = el => { for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) { const o = getComputedStyle(p); if (o.overflowX !== 'visible' || o.overflowY !== 'visible') return p; } return null; };
  const scrolls = p => ['auto', 'scroll'].includes(getComputedStyle(p).overflowX) || ['auto', 'scroll'].includes(getComputedStyle(p).overflowY);
  const where = el => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 24)}`;
  for (const el of document.querySelectorAll('body *')) {
    if (!shown(el) || el.closest('svg') && el.tagName !== 'svg') continue;
    const s = getComputedStyle(el);
    if ((s.overflowX === 'auto' || s.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1) r.scroll.push(`${where(el)} ${el.scrollWidth} > ${el.clientWidth}`);
    // content cut off sideways by its own box (ellipsis text is meant to be cut)
    if ((s.overflowX === 'hidden' || s.overflowX === 'clip') && s.textOverflow !== 'ellipsis' && el.scrollWidth > el.clientWidth + 1) r.cut.push(`${where(el)} ${el.scrollWidth} > ${el.clientWidth}`);
    // a block must be inside the box that clips it (or inside the viewport when nothing clips it); a scrolling box holds anything
    const b = el.getBoundingClientRect(), box = s.position === 'fixed' ? null : clipper(el);
    if (box && scrolls(box)) continue;
    const limit = box ? box.getBoundingClientRect() : { left: 0, top: 0, right: vw, bottom: vh };
    if (b.left < limit.left - 1 || b.top < limit.top - 1 || b.right > limit.right + 1 || b.bottom > limit.bottom + 1) r.outside.push(`${where(el)} ${Math.round(b.left)},${Math.round(b.top)} ${Math.round(b.right)},${Math.round(b.bottom)} in ${box ? where(box) : 'the window'}`);
  }
  return r;
};

/** The page checks every tab goes through: what AUDIT finds in the visible document, one check per kind. */
const auditOf = (page, tag) => async name => {
  const r = await page.evaluate(AUDIT);
  check(`${tag} ${name}: nothing outside the viewport`, r.outside.length === 0, `${r.seen} text nodes${r.outside.length ? `; ${r.outside.slice(0, 5).join(' | ')}` : ''}`);
  check(`${tag} ${name}: no horizontal scrollbar, no sideways cut-off`, r.scroll.length === 0 && r.cut.length === 0, [...r.scroll, ...r.cut].slice(0, 5).join(' | '));
  check(`${tag} ${name}: no text under 15 px`, r.small.length === 0, r.small.slice(0, 6).join(', '));
  check(`${tag} ${name}: no title attribute`, r.titles.length === 0, r.titles.slice(0, 5).join(', '));
  check(`${tag} ${name}: no parenthesis in visible text`, r.parens.length === 0, r.parens.slice(0, 5).join(', '));
  check(`${tag} ${name}: no engineering words`, r.words.length === 0, r.words.slice(0, 5).join(', '));
};

/**
 * With the picker open (the pictures come from cards.ts through /api/cards): what the server has a picture for, and what each row shows.
 * A kart row, and a track row in view of its list, whose id is in the server's list must show an image that really loaded (naturalWidth > 0)
 * no wider than a thumbnail; a row with no picture keeps its name and has no image element at all.
 */
const pictureRows = page => page.evaluate(async () => {
  const list = await fetch('/api/cards').then(r => (r.ok ? r.json() : null)).catch(() => null);
  const rows = kind => [...document.querySelectorAll(`.pick-${kind}`)].map(r => {
    const img = r.querySelector('img.pick-img'), b = r.getBoundingClientRect(), box = r.parentElement.getBoundingClientRect();
    return { id: r.dataset.id, inView: b.bottom > box.top && b.top < box.bottom, name: r.querySelector('.pick-name')?.textContent.trim() ?? '',
      img: img ? { ok: img.complete && img.naturalWidth > 0, w: img.naturalWidth, h: img.naturalHeight } : null };
  });
  return { list, tracks: rows('track'), karts: rows('kart') };
});
const wantPicture = r => ({ tracks: r.tracks.filter(x => x.inView && r.list?.tracks[x.id]), karts: r.karts.filter(x => x.inView && r.list?.karts[x.id]) });
const lackPicture = r => [...r.tracks.filter(x => x.inView && !r.list?.tracks[x.id]), ...r.karts.filter(x => x.inView && !r.list?.karts[x.id])];
async function pictureChecks(page, tag, name) {
  let seen = await pictureRows(page);
  if (seen.list && Object.keys(seen.list.karts).length) await waitFor(async () => { seen = await pictureRows(page); const w = wantPicture(seen); return w.karts.length + w.tracks.length > 0 && [...w.karts, ...w.tracks].every(x => x.img?.ok) && lackPicture(seen).every(x => !x.img); }, 15000, 300);
  const w = wantPicture(seen), thumbs = [...w.karts, ...w.tracks];
  if (!seen.list || thumbs.length === 0) { info(`${tag} ${name}: this computer has no picture for a listed row (the list has ${Object.keys(seen.list?.karts ?? {}).length} karts, ${Object.keys(seen.list?.tracks ?? {}).length} tracks); only the names are checked`); }
  else {
    check(`${tag} ${name}: every kart row with a picture shows an image that loaded`, w.karts.length > 0 && w.karts.every(x => x.img?.ok), `${w.karts.filter(x => x.img?.ok).length}/${w.karts.length} karts`);
    check(`${tag} ${name}: every track row in view with a picture shows an image that loaded`, w.tracks.length === 0 || w.tracks.every(x => x.img?.ok), `${w.tracks.filter(x => x.img?.ok).length}/${w.tracks.length} track rows in view`);
    check(`${tag} ${name}: the pictures are thumbnails, at most 128x88 px decoded`, thumbs.every(x => x.img.w <= 128 && x.img.h <= 88), `largest ${Math.max(...thumbs.map(x => x.img.w))}x${Math.max(...thumbs.map(x => x.img.h))}`);
  }
  const bare = [...seen.karts, ...seen.tracks].filter(x => !x.name).concat(lackPicture(seen).filter(x => x.img));
  check(`${tag} ${name}: every row shows its name, and a row without a picture has no image`, bare.length === 0 && seen.karts.length > 0, `${seen.karts.length} kart rows, ${seen.tracks.length} track rows${bare.length ? `; wrong: ${bare.slice(0, 3).map(x => x.id).join(', ')}` : ''}`);
  return seen;
}

const boxes = page => page.evaluate(sels => Object.fromEntries(sels.map(s => { const b = document.querySelector(s).getBoundingClientRect(); return [s, [b.x, b.y, b.width, b.height].map(v => Math.round(v * 100) / 100)]; })), BLOCKS);

/**
 * The editor: the six blocks (game view, timeline, transport, key table, values panel, saves and branches) keep their boxes to 0 px while every control is clicked,
 * whichever layout the page is in; the two overlays are checked open; the picker too unless `picker` is false (it does not depend on the layout).
 */
async function clickThroughEditor(page, { tag, audit, shot, settle, tab, picker = true }) {
  await tab('editor').click();
  await sleep(500);
  const before = await boxes(page);
  const click = async (sel, opts) => { await page.locator(sel).first().click(opts); await sleep(120); };
  const log = [];
  const step = async (name, fn) => { try { await fn(); await settle(); } catch (e) { log.push(`${name}: ${e.message.split('\n')[0]}`); } };

  await step('transport', async () => {
    for (const act of ['next', 'next', 'prev', 'last', 'first', 'finish']) await click(`button[data-act="${act}"]`);
    for (const r of ['0.1', '0.5', '4', '1']) await page.locator('select[data-act="rate"]').selectOption(r);
    await click('button.play'); await sleep(500); await click('button.play');
  });
  await step('timeline', async () => {
    const b = await page.locator('canvas.tl-canvas').boundingBox();
    for (const f of [0.2, 0.6, 0.9, 0.05]) { await page.mouse.click(b.x + b.width * f, b.y + b.height / 2); await sleep(150); }
  });
  await step('key table', async () => {
    const f = await page.evaluate(() => window.__tas.state.cursor);
    await page.locator('.kt-body .kt-c[data-k="2"]').nth(2).click(); await settle();
    await page.locator('.kt-body .kt-c[data-k="0"]').nth(3).click({ button: 'right' }); await settle();
    await click('.kt-tools button:nth-child(1)'); await settle(); await click('.kt-tools button:nth-child(2)'); await settle();
    await click('.kt-tools button:nth-child(3)'); await settle(); await click('.kt-tools button:nth-child(4)'); await settle();
    for (let i = 0; i < 4; i++) { await click('.kt-tools button:nth-child(3)'); await settle(); }
    await page.locator('.kt-body .kt-f').nth(5).click();
    await page.locator('.kt-body').hover(); await page.mouse.wheel(0, 120); await sleep(150); await page.mouse.wheel(0, -120);
    void f;
  });
  await step('keys', async () => {
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    for (const k of ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'Shift+ArrowRight', 'Home', 'End', 'Home', ' ', ' ']) { await page.keyboard.press(k); await sleep(80); }
  });
  await step('saves and branches', async () => {
    await click('.ed-br button:text-is("存檔")');
    await page.locator('.ed-br input[type=text]').fill('ui-check'); await click('.ed-br button:text-is("新分支")');
    await click('.item[data-key-branch] .grow'); await click('.ed-br .item .grow >> nth=-1');
    await page.locator('.ed-br .pick').first().check(); await click('.del-picked');
    await page.locator('.confirm').waitFor({ timeout: 5000 });
    // a question is open: the editor's keys and the mute key act on nothing behind it
    const behind = () => page.evaluate(() => ({ cursor: window.__tas.state.cursor, playing: window.__tas.state.playing, volume: localStorage.getItem('tas.volume') }));
    await page.evaluate(() => document.activeElement?.blur());
    const k0 = await behind();
    for (const k of [' ', 'm', 'ArrowRight', 'End']) { await page.keyboard.press(k); await sleep(80); }
    const k1 = await behind();
    check(`${tag} with a dialog open, space, the frame keys and M do nothing behind it`, JSON.stringify(k0) === JSON.stringify(k1), `${JSON.stringify(k0)} -> ${JSON.stringify(k1)}`);
    await page.locator('.confirm .no').click(); await sleep(150);
    await click('.ed-br button:text-is("全不選")'); await click('.ed-br button:text-is("讀最後一個")');
    if (await page.locator('.ed-br .item button:text-is("×")').count()) await click('.ed-br .item button:text-is("×")');
  });
  await step('overlays', async () => {
    await click('.ed-br button[data-open="map"]'); await sleep(500);
    await audit('map overlay'); await shot('editor-map');
    const m = await page.locator('canvas.map-canvas').boundingBox();
    await page.mouse.move(m.x + m.width / 2, m.y + m.height / 2); await page.mouse.wheel(0, -200); await sleep(200);
    await page.mouse.dblclick(m.x + m.width / 2, m.y + m.height / 2); await sleep(200);
    await click('.map-edit'); await click('.map-edit');
    await page.keyboard.press('Escape'); await sleep(200);
    check(`${tag} Esc closes the map`, !(await page.locator('.ov[data-overlay="map"].on').count()));
    await click('.ed-br button[data-open="io"]'); await sleep(300);
    await click('.io-pane button:text-is("顯示目前按鍵")');
    // the upload button (#11): the page answers with a saved account (fakeUpstream), so it is enabled; plain text, no title, no parentheses (audit)
    const up = page.locator('.io-pane button.io-up');
    check(`${tag} the 匯入匯出 window has the button 「上傳到 AI 榜」, enabled with a saved account`, (await up.count()) === 1 && (await up.textContent()) === '上傳到 AI 榜' && await up.isEnabled());
    await audit('io overlay'); await shot('editor-io');
    await click('.ov[data-overlay="io"] .ov-close');
    check(`${tag} the 關閉 button closes 匯入匯出`, !(await page.locator('.ov[data-overlay="io"].on').count()));
  });
  if (picker) await step('picker', async () => {
    await click('.status .sb-kart'); await page.locator('.picker-grid').waitFor({ timeout: 5000 });
    await pictureChecks(page, tag, 'picker'); // the pictures are in before the audit, so the audit sees the rows as they are
    await audit('picker'); await shot('picker');
    await page.keyboard.press('Escape'); await sleep(200);
  });
  await tab('editor').click(); await sleep(300);
  for (const l of log) check(`${tag} click-through step`, false, l);
  const after = await boxes(page);
  const moved = BLOCKS.filter(s => before[s].some((v, i) => Math.abs(v - after[s][i]) > 0.001));
  check(`${tag} the six blocks keep their position and size through every click`, moved.length === 0, moved.length ? moved.map(s => `${s} ${before[s]} -> ${after[s]}`).join(' | ') : `${BLOCKS.length} boxes, difference 0 px`);
  await audit('editor after the click-through');
  await shot('editor-after');
}

async function runPage(browser, [w, h], smoke) {
  const tag = `${w}x${h}`;
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await fakeUpstream(page, { account: 'test-user', password: 'test-pass-123' }); // the 設定 tab is checked with a saved account (#11)
  await page.goto(`${web}/`);
  await page.waitForFunction(() => window.__tasReady === true, null, { timeout: 300000, polling: 300 });
  await page.waitForFunction(() => window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 120000, polling: 300 });
  const tab = id => page.locator(`.tab[data-page="${id}"]`);
  const settle = () => page.waitForFunction(() => window.__tas.state.busy === 0, null, { timeout: 60000, polling: 100 }).then(() => sleep(150));
  const audit = auditOf(page, tag);
  const shot = (name) => page.screenshot({ path: path.join(out, `${tag}-${name}.png`) });

  // ---- tab switch time: click until that page is visible and painted, slowest of SWITCHES
  const switches = async () => {
    const slowest = {};
    for (const [id] of TABS) slowest[id] = 0;
    for (let i = 0; i < SWITCHES; i++) {
      const [id] = TABS[i % TABS.length];
      const ms = await page.evaluate(id => new Promise(done => {
        const t0 = performance.now();
        document.querySelector(`.tab[data-page="${id}"]`).click();
        const page = document.querySelector(`.page[data-page="${id}"]`);
        requestAnimationFrame(() => requestAnimationFrame(() => done(getComputedStyle(page).visibility === 'visible' ? performance.now() - t0 : Infinity)));
      }), id);
      slowest[id] = Math.max(slowest[id], ms);
    }
    return slowest;
  };
  const describe = slowest => `slowest of ${SWITCHES}: ${Object.entries(slowest).map(([k, v]) => `${k} ${v.toFixed(0)} ms`).join(', ')}`;
  // The replay is a second game view that loads in the background after the editor's (about a minute of work on the page's one thread):
  // switches made meanwhile are reported, the check is made once it is loaded.
  const replayReady = () => page.evaluate(() => { const g = document.querySelector('.page[data-page="train"] iframe.game-frame')?.contentWindow?.__game; return !!g && g.cursor > 0; });
  if (!await replayReady()) console.log(`info ${tag} tab switches while the replay view still loads: ${describe(await switches())}`);
  await tab('train').click();
  if (smoke) { // the tile 已練步數 shows the service's active.steps: ≥ 1e8 as `x.xx 億`, ≥ 1e4 as `n 萬`, else the number
    const read = () => page.evaluate(async () => {
      const steps = (await fetch('/api/train/state').then(r => r.json())).active?.steps ?? null;
      const tile = [...document.querySelectorAll('.tr-stats .st')].find(t => t.querySelector('.lb')?.textContent === '已練步數');
      return { steps, text: tile?.querySelector('.tr-total')?.textContent.replace(/\s+/g, ' ').trim() ?? null, labels: [...document.querySelectorAll('.tr-stats .st .lb')].map(l => l.textContent) };
    });
    const want = n => n == null ? '—' : n >= 1e8 ? `${(n / 1e8).toFixed(2)}億` : n >= 1e4 ? `${Math.round(n / 1e4).toLocaleString('en-US')}萬` : String(n);
    const got = await waitFor(async () => { const r = await read(); return r.text === want(r.steps) ? r : null; }, 20000, 500) ?? await read();
    check(`${tag} the tile 已練步數 shows the service's active.steps`, got.text === want(got.steps) && got.steps != null && /萬|億/.test(got.text ?? ''), `steps ${got.steps} -> tile "${got.text}"`);
    check(`${tag} 已練場數 is gone from the tiles`, !got.labels.includes('已練場數'), got.labels.join(' '));
  }
  await waitFor(replayReady, 240000, 500);
  // The replay's first frames compile shaders (seconds on a slow graphics card): measure once 20 animation frames in a row take under 300 ms.
  await waitFor(() => page.evaluate(() => new Promise(done => {
    let n = 0, t = performance.now();
    const step = now => { if (now - t > 300) return done(false); t = now; if (++n >= 20) return done(true); requestAnimationFrame(step); };
    requestAnimationFrame(step);
  })), 60000, 200);
  // One lap through every tab first: the first visit of a page after the replay started pays one-off costs (the graphics card draws the page's canvas for the first time), reported but not judged.
  console.log(`info ${tag} first lap of tab switches: ${describe(await switches())}`);
  await page.evaluate(() => {
    window.__longTasks = [];
    new PerformanceObserver(list => { for (const e of list.getEntries()) window.__longTasks.push(`${Math.round(e.duration)} ms at ${Math.round(e.startTime)}, ${e.attribution?.[0]?.containerSrc || 'page'}`); }).observe({ type: 'longtask' });
  });
  const slowest = await switches();
  const slow = Math.max(...Object.values(slowest)) > SWITCH_MS;
  check(`${tag} a tab switch shows the page within ${SWITCH_MS} ms`, !slow, describe(slowest) + (slow ? `; long tasks: ${(await page.evaluate(() => window.__longTasks.filter(t => parseInt(t) >= 200))).join(' | ')}` : ''));

  // ---- each tab
  for (const [id, label] of TABS) {
    await tab(id).click();
    await sleep(600);
    await audit(`tab ${label}`);
    await shot(id);
  }

  // ---- the progress curve: a faster time is higher on the chart (smaller y)
  await tab('train').click();
  await sleep(500);
  const curveCheck = await page.evaluate(() => {
    const a = window.__tas.train.service?.active;
    for (const c of a?.curves ?? []) {
      const times = new Set(c.points.map(p => p[1]));
      if (times.size < 2) continue;
      const path = document.querySelector(`.tr-line-path[data-branch="${c.branch}"]`);
      if (!path) continue; // the curve starts on the branch being shown and draws only that one; the dropdown check below covers which lines exist
      const ys = path.getAttribute('points').trim().split(/\s+/).map(p => Number(p.split(',')[1]));
      if (ys.length !== c.points.length) return { found: true, ok: false, why: `${ys.length} drawn points for ${c.points.length}` };
      let fast = 0, slow = 0;
      c.points.forEach((p, i) => { if (p[1] < c.points[fast][1]) fast = i; if (p[1] > c.points[slow][1]) slow = i; });
      return { found: true, ok: ys[fast] < ys[slow], why: `faster ${c.points[fast][1].toFixed(2)} s at y ${ys[fast]}, slower ${c.points[slow][1].toFixed(2)} s at y ${ys[slow]}` };
    }
    return { found: false };
  });
  check(`${tag} the progress curve puts the faster time higher (smaller y)`, !curveCheck.found || curveCheck.ok, curveCheck.found ? curveCheck.why : 'no curve with two different times in this data, nothing to compare');

  // the dropdown above the curve (no legend): 全部 first, then one option a branch (name and latest time), the shown branch chosen; 全部 draws every line, one branch only its own
  const pickInfo = await page.evaluate(() => {
    const pick = document.querySelector('.curve-pick'), active = window.__tas.train.service?.active;
    return { found: !!pick, options: pick ? [...pick.options].map(o => [o.value, o.textContent.trim()]) : [], value: pick?.value, active: active?.branch,
      curves: (active?.curves ?? []).map(c => [c.branch, c.name, c.points.length]), legend: !!document.querySelector('.curve-legend, .curve-key') };
  });
  check(`${tag} the curve has a branch dropdown and no legend`, pickInfo.found && !pickInfo.legend, `dropdown ${pickInfo.found}, legend ${pickInfo.legend}`);
  check(`${tag} the dropdown lists 全部 and every branch with its time, and the shown branch is chosen`,
    pickInfo.options[0]?.[1] === '全部' && pickInfo.options.length === pickInfo.curves.length + 1 && pickInfo.curves.every(([id, name], i) => pickInfo.options[i + 1][0] === id && pickInfo.options[i + 1][1].startsWith(name))
      && pickInfo.value === pickInfo.active, `${pickInfo.options.map(o => o[1]).join(' | ')}; chosen ${pickInfo.value}, shown ${pickInfo.active}`);
  if (pickInfo.found && pickInfo.curves.length) {
    const lines = () => page.locator('.tr-line-path').count();
    const drawn = pickInfo.curves.filter(c => c[2] > 0).length;
    await page.locator('.curve-pick').selectOption('all'); await sleep(150);
    const all = await lines();
    await page.locator('.curve-pick').selectOption(pickInfo.curves[0][0]); await sleep(150);
    const one = await lines();
    await sleep(3500); // the page asks the service again: the pick stays
    const kept = await page.locator('.curve-pick').inputValue();
    check(`${tag} 全部 draws every line, one branch only its own, and the pick stays through the next answer of the service`,
      all === drawn && one === (pickInfo.curves[0][2] > 0 ? 1 : 0) && kept === pickInfo.curves[0][0], `全部 ${all} of ${drawn} lines, one branch ${one}, still ${kept}`);
    await page.locator('.curve-pick').selectOption(pickInfo.active); await sleep(150);
  }
  // a branch whose old best was set aside (#11, the service marks the curve `stale`): the history stays, the dropdown says 「—」 and the line ends in no dot
  if (pickInfo.found && pickInfo.curves.some(c => c[0] === pickInfo.active && c[2] > 0)) {
    await page.route('**/api/train/state', async route => {
      const r = await route.fetch(), j = await r.json(), c = j.active?.curves.find(x => x.branch === j.active.branch);
      if (c) c.stale = true;
      await route.fulfill({ response: r, json: j });
    });
    const dots = () => page.locator('.tr-dot').count();
    const gone = await waitFor(async () => (await dots()) === 0 ? true : null, 15000, 300);
    const label = await page.evaluate(a => [...document.querySelector('.curve-pick').options].find(o => o.value === a)?.textContent.trim() ?? '', pickInfo.active);
    const lines = await page.locator('.tr-line-path').count();
    await page.unroute('**/api/train/state');
    const back = await waitFor(async () => (await dots()) > 0 ? true : null, 15000, 300);
    check(`${tag} a curve marked stale keeps its line, shows 「—」 in the dropdown and no dot; the dot comes back with the next answer`, !!gone && label.endsWith('—') && lines === 1 && !!back, `no dot ${!!gone}, label 「${label}」, ${lines} lines, dot back ${!!back}`);
  }

  // ---- the 訓練 page: the replay is the game's own view, driven by the page
  const replayOf = () => page.evaluate(() => {
    const frame = document.querySelector('.page[data-page="train"] iframe.game-frame'), g = frame?.contentWindow?.__game;
    return { ready: !!g, cursor: g?.cursor ?? null, best: document.querySelector('.tr-replay')?.dataset.best ?? null };
  });
  const playing = await waitFor(async () => { const r = await replayOf(); return r.ready && r.best && r.cursor > 0 ? r : null; }, 180000, 500);
  check(`${tag} the replay plays the best race the service has`, !!playing && playing.best === smoke.slow.id, playing ? `race ${playing.best}, frame ${playing.cursor}` : 'it never started');
  await sleep(1500);
  await shot('train-replay');

  await tab('editor').click(); await sleep(700);
  const parked = (await replayOf()).cursor;
  await tab('train').click();
  const resumed = await waitFor(async () => { const c = (await replayOf()).cursor; return c !== parked ? c : null; }, 2000, 100);
  check(`${tag} the replay moves within 2 s of switching to the tab`, resumed !== null, `frame ${parked} -> ${resumed}`);
  // Smoothness over 5 s, sampled on every animation frame: game frames advanced per second (real time is 62.5) and the longest gap
  // between two pictures within one run of the race (the pause when it goes back to GO is not counted). Floors from tools/tas-ui-memory.mjs
  // with a training on the same computer: 62.5 frames a second and gaps up to 33 ms (60 pictures a second) or 87 ms (30) once the editor no
  // longer prepared on this tab, 52.3 frames a second and gaps up to 1067 ms while it did.
  const smooth = await page.evaluate(() => new Promise(done => {
    const g = () => document.querySelector('.page[data-page="train"] iframe.game-frame').contentWindow.__game;
    const t0 = performance.now();
    let last = g().cursor, at = t0, frames = 0, longest = 0, pictures = 0, loop = 0;
    const step = () => {
      const now = performance.now(), c = g().cursor;
      if (c !== last) { if (c > last) { frames += c - last; longest = Math.max(longest, now - at); } else { frames += c; loop += now - at; } at = now; last = c; pictures++; }
      if (now - t0 < 5000) requestAnimationFrame(step);
      else done({ fps: frames / ((now - t0 - loop) / 1000), longest: Math.max(longest, now - at), pictures: pictures / ((now - t0) / 1000) });
    };
    requestAnimationFrame(step);
  }));
  check(`${tag} the replay keeps real time: at least 56 game frames a second, no gap over 150 ms`, smooth.fps >= 56 && smooth.longest <= 150,
    `${smooth.fps.toFixed(1)} frames a second, ${smooth.pictures.toFixed(1)} pictures a second, longest gap ${smooth.longest.toFixed(0)} ms`);
  await tab('settings').click(); await sleep(700);
  const stopA = (await replayOf()).cursor; await sleep(2000); const stopB = (await replayOf()).cursor;
  check(`${tag} the replay stops advancing while another tab is shown`, stopA === stopB, `frame ${stopA} then ${stopB} two seconds later`);
  await tab('train').click(); await sleep(500);

  // ---- 獎勵調整: one row per item, every description folded until its label is clicked
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.rw-row').length > 0), 20000, 300);
  const folded = await page.evaluate(() => {
    const seen = el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    return [...document.querySelectorAll('.rw-row:not(.rw-stretches)')].map(r => ({ key: r.dataset.key, text: r.querySelector('.rw-text').textContent.trim(), shown: seen(r.querySelector('.rw-text')) }));
  });
  check(`${tag} every reward description is hidden until its label is clicked`, folded.length > 0 && folded.every(r => !r.shown && r.text), `${folded.length} rows, ${folded.filter(r => r.shown).length} shown, ${folded.filter(r => !r.text).length} without a description`);
  const leftovers = await page.evaluate(() => /回復預設|目前 |還沒改任何一項/.test(document.querySelector('.tr-rw').innerText));
  check(`${tag} no 回復預設, no 目前 N, no sentence beside 套用`, !leftovers);
  const toggled = [];
  for (const r of folded) {
    const row = page.locator(`.rw-row[data-key="${r.key}"]`);
    await row.locator('.rw-label').click();
    const open = await row.locator('.rw-text').isVisible();
    await row.locator('.rw-label').click();
    if (!open || await row.locator('.rw-text').isVisible()) toggled.push(r.key);
  }
  check(`${tag} clicking a label shows its description and clicking again folds it`, toggled.length === 0, toggled.length ? `not working for ${toggled.slice(0, 4).join(', ')}` : `${folded.length} rows`);
  await page.locator('.rw-row:not(.rw-stretches) .rw-label').first().click(); await sleep(200);
  await shot('train-open');
  await page.locator('.rw-row:not(.rw-stretches) .rw-label').first().click();
  const free = await page.evaluate(() => { const r = [...document.querySelectorAll('.rw-row')].find(x => !x.classList.contains('locked') && x.querySelector('input[type=number]')); return r ? r.dataset.key : null; });
  if (free) {
    const row = page.locator(`.rw-row[data-key="${free}"]`), dflt = await page.evaluate(k => String(window.__tas.train.rewards.items.find(i => i.key === k).default), free);
    await row.locator('input').fill('7.5');
    const marked = await row.evaluate(e => e.classList.contains('changed'));
    await row.locator('.rw-default').click();
    const got = await row.locator('input').inputValue();
    check(`${tag} 預設 N puts the default back and the row is marked while it differs`, marked && got === dflt, `${free}: typed 7.5, marked ${marked}, after the click ${got}, default ${dflt}`);
  }
  const foot = () => page.evaluate(() => { const b = document.querySelector('.rw-top').getBoundingClientRect(); return [b.x, b.y, b.width, b.height].map(Math.round); });
  const footBefore = await foot();
  await page.evaluate(() => { const l = document.querySelector('.rw-body'); l.scrollTop = l.scrollHeight; });
  await sleep(200);
  const footAfter = await foot(), vh = h;
  check(`${tag} the name box and 套用 stay in place and in view while the list scrolls`, JSON.stringify(footBefore) === JSON.stringify(footAfter) && footAfter[1] + footAfter[3] <= vh && await page.locator('.rw-apply').isVisible(), `${footBefore} -> ${footAfter}`);
  await page.evaluate(() => { document.querySelector('.rw-body').scrollTop = 0; });

  // ---- a new best: keys edited before stay in their own branch, 「AI 最佳」 and the replay become the new race
  await tab('editor').click(); await sleep(500);
  await page.locator('.kt-body .kt-c[data-k="2"]').nth(2).click(); await settle();
  const edited = await page.evaluate(() => ({ name: window.__tas.state.active, inputs: JSON.stringify(window.__tas.state.inputs) }));
  check(`${tag} keys edited on 「AI 最佳」 go to a branch of their own`, edited.name === 'AI 最佳 修改', edited.name);
  await tab('train').click();
  const fastId = publishFaster(smoke.fast), fastMs = smoke.fast.info.timeMs, fastKeys = JSON.stringify(smoke.fast.frames.map(pad6)), published = Date.now();
  const arrived = () => page.evaluate(({ id, ms, keys }) => {
    const s = window.__tas.state, replay = document.querySelector('.tr-replay')?.dataset.best;
    return { editor: s.active === 'AI 最佳' && s.busy === 0 && s.info?.finishFrame * 16 === ms && JSON.stringify(s.inputs) === keys, replay: replay === id, active: s.active, finish: s.info?.finishFrame * 16, replayBest: replay };
  }, { id: fastId, ms: fastMs, keys: fastKeys });
  let now = await arrived();
  for (; !(now.editor && now.replay) && Date.now() - published < 15000; await sleep(250)) now = await arrived();
  const seconds = ((Date.now() - published) / 1000).toFixed(1);
  check(`${tag} within 15 s 「AI 最佳」 is the new race`, now.editor, `${seconds} s; branch ${now.active}, finish ${now.finish} ms, new best ${fastMs} ms`);
  check(`${tag} within 15 s the replay is the new race`, now.replay, `${seconds} s; replay ${now.replayBest}, new ${fastId}`);
  const kept = await page.evaluate(name => { const b = window.__tas.state.branches.find(x => x.name === name); return b ? JSON.stringify(b.inputs) : null; }, edited.name);
  check(`${tag} the edited keys are still in their own branch, frame for frame`, kept === edited.inputs, kept === null ? 'the branch is gone' : `${JSON.parse(kept).length} frames`);

  // ---- the replay's race ends at the best's time, and its positions equal the editor's game view
  await tab('settings').click(); await sleep(500); // the page's own loop is stopped; the driver is run from here to the finish
  let end = null;
  for (let i = 0; i < 200 && !end; i++) {
    end = await page.evaluate(() => {
      const g = document.querySelector('.page[data-page="train"] iframe.game-frame').contentWindow.__game;
      for (let k = 0; k < 300; k++) { g.advance(1, false, 1, false); const l = g.lifecycle(); if (l.finishAt) return { frame: g.cursor, elapsedMs: l.finishElapsedMs }; }
      return null;
    });
  }
  check(`${tag} the replay's race reaches its finish at the best's time (16 ms a frame)`, !!end && end.frame * 16 === fastMs && end.elapsedMs === fastMs, end ? `finish at frame ${end.frame} (${end.frame * 16} ms), the game says ${end.elapsedMs} ms, best ${fastMs} ms` : 'no finish');
  const FRAMES = [1, 60, 300, 900, 2000];
  const replayAt = await page.evaluate(fs_ => { const g = document.querySelector('.page[data-page="train"] iframe.game-frame').contentWindow.__game; return fs_.map(f => g.positions[f] ?? null); }, FRAMES);
  await tab('editor').click(); await sleep(500);
  let farthest = 0, missing = [];
  for (const [i, f] of FRAMES.entries()) {
    await page.evaluate(f_ => window.__tas.store.setCursor(f_), f);
    const p = await waitFor(() => page.evaluate(f_ => { const w = window.__tas.world; return w.lastSeek.frames === f_ && w.position(f_) ? w.position(f_) : null; }, f), 60000, 200);
    if (!p || !replayAt[i]) { missing.push(f); continue; }
    farthest = Math.max(farthest, Math.hypot(p.x - replayAt[i].x, p.y - replayAt[i].y, p.z - replayAt[i].z));
  }
  check(`${tag} the replay's positions equal the editor's game view to 1e-4 m`, missing.length === 0 && farthest <= 1e-4, `frames ${FRAMES.join(', ')}; largest difference ${farthest.toExponential(2)} m${missing.length ? `; no position at ${missing.join(', ')}` : ''}`);
  await tab('train').click(); await sleep(3000); // the replay goes on from where it is, and again from the start after its finish
  const resumedAgain = await replayOf();
  check(`${tag} the replay goes on after its driver was run to the finish`, resumedAgain.cursor !== end?.frame, `frame ${resumedAgain.cursor}`);

  await clickThroughEditor(page, { tag, audit, shot, settle, tab });
  check(`${tag} no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

// ---------------------------------------------------------------- 輕量, and the page following the training
// The smoke service is reached directly here (KARTSIM_TRAIN_PORT, never 8805): the follow check starts a training through it, not through the page.
const svcPort = process.env.KARTSIM_TRAIN_PORT;
const svc = svcPort && svcPort !== '8805' ? `http://127.0.0.1:${svcPort}` : null;
const svcPost = (p, body = {}) => fetch(`${svc}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) })
  .then(async r => ({ ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) }));
const svcActive = () => fetch(`${svc}/api/train/state`, { signal: AbortSignal.timeout(10000) }).then(r => r.json()).then(s => s.active ?? null).catch(() => null);
/** The combinations of the smoke root that have a best race (the replay has something to play there). */
const combosWithBest = () => fs.readdirSync(smokeRoot, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.includes('~'))
  .filter(d => fs.readdirSync(path.join(smokeRoot, d.name), { withFileTypes: true }).some(b => b.isDirectory() && fs.existsSync(path.join(smokeRoot, d.name, b.name, 'best.json'))))
  .map(d => { const [track, kart] = d.name.split('~'); return { track, kart: Number(kart) }; });
const info = text => console.log(`info ${text}`);

/**
 * 輕量 on at the page's first load (a reload keeps what the button saved): no game view at all, the tabs still pass the page checks, the numbers
 * still work, nothing wakes the page often. `full` (once): the button turns it off and the replay plays again, then a training of another
 * combination is started through the service and the page must open it by itself; a refused open is said once and not tried again.
 */
async function runLite(browser, [w, h], full) {
  const tag = `${w}x${h} lite`;
  const context = await browser.newContext({ viewport: { width: w, height: h } });
  await context.addInitScript(() => {
    if (sessionStorage.getItem('ui-check-lite')) return;
    sessionStorage.setItem('ui-check-lite', '1');
    localStorage.setItem('tas:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('tas:prefs') ?? '{}'), lite: true }));
  });
  const page = await context.newPage();
  const errors = [], requests = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => requests.push({ url: r.url(), at: Date.now() }));
  const lt = (name, ok, detail) => check(`${tag} ${name}`, ok, detail);
  const tab = id => page.locator(`.tab[data-page="${id}"]`);
  const audit = auditOf(page, tag);
  const ready = () => page.waitForFunction(() => window.__tasReady === true && window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 300000, polling: 300 });
  const settle = () => page.waitForFunction(() => window.__tas.state.busy === 0, null, { timeout: 60000, polling: 100 }).then(() => sleep(150));
  const iframes = () => page.evaluate(() => [...document.querySelectorAll('iframe')].map(f => `${f.className || 'iframe'} src=${f.getAttribute('src') ?? 'none'}`));
  const replayOf = () => page.evaluate(() => {
    const g = document.querySelector('.page[data-page="train"] iframe.game-frame')?.contentWindow?.__game;
    return { ready: !!g, cursor: g?.cursor ?? null, best: document.querySelector('.tr-replay')?.dataset.best ?? null };
  });
  try {
    await page.goto(`${web}/`);
    await ready();

    // ---- the button and what it says
    const flags = await page.evaluate(() => {
      const b = document.querySelector('.status .sb-lite'), r = b?.getBoundingClientRect();
      return { dataset: 'lite' in document.documentElement.dataset, pressed: b?.getAttribute('aria-pressed'), on: b?.classList.contains('on'), text: b?.textContent, last: b === b?.parentElement.lastElementChild,
        gapToEdge: r ? Math.round(document.documentElement.clientWidth - r.right) : null, titled: b?.hasAttribute('title') };
    });
    lt('輕量 is on: html data-lite, the button pressed, labelled 輕量, last in the status bar and at its far right',
      flags.dataset && flags.pressed === 'true' && flags.on && flags.text === '輕量' && flags.last && flags.gapToEdge !== null && flags.gapToEdge <= 40 && !flags.titled, JSON.stringify(flags));

    // ---- every tab: the page checks pass, and no game view exists (no iframe, replay box gone, the editor's view slot empty)
    for (const [id, label] of TABS) {
      await tab(id).click(); await sleep(1500);
      await audit(`tab ${label}`);
      const fr = await iframes();
      lt(`tab ${label}: no game view is loaded, no iframe at all`, fr.length === 0, fr.join(', '));
      await page.screenshot({ path: path.join(out, `${tag}-${id}.png`) });
    }
    const gone = await page.evaluate(() => ({ replay: getComputedStyle(document.querySelector('.tr-replay')).display, view: getComputedStyle(document.querySelector('.ed-view .view16')).display }));
    lt('the replay box and the editor\'s view are not shown', gone.replay === 'none' && gone.view === 'none', JSON.stringify(gone));
    const curveBox = await page.evaluate(() => { const c = document.querySelector('.tr-curve').getBoundingClientRect(); return [Math.round(c.width), Math.round(c.height)]; });
    lt('the curve takes the place of the replay box', curveBox[0] > w * 0.4, `curve ${curveBox.join('x')}`);

    // ---- the numbers still work: the key table edits a key, the timeline moves the cursor, play runs the cursor
    await tab('editor').click(); await sleep(500);
    const keysBefore = await page.evaluate(() => JSON.stringify(window.__tas.state.inputs));
    await page.locator('.kt-body .kt-c[data-k="2"]').nth(2).click(); await settle();
    const keysAfter = await page.evaluate(() => ({ inputs: JSON.stringify(window.__tas.state.inputs), tel: window.__tas.state.tel.x?.length ?? 0, illegal: window.__tas.state.info?.illegal ?? null }));
    lt('the key table still edits a key and the server recalculates', keysAfter.inputs !== keysBefore && keysAfter.tel > 0, `${keysAfter.tel} telemetry frames`);
    const box = await page.locator('canvas.tl-canvas').boundingBox();
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2); await sleep(300);
    const mid = await page.evaluate(() => ({ cursor: window.__tas.state.cursor, end: window.__tas.store.end() }));
    lt('the timeline moves the cursor to where it is clicked', mid.cursor > mid.end * 0.4 && mid.cursor < mid.end * 0.6, `cursor ${mid.cursor} of ${mid.end}`);
    await page.locator('button.play').click(); await sleep(1200);
    const ran = await page.evaluate(() => ({ cursor: window.__tas.state.cursor, playing: window.__tas.state.playing }));
    await page.locator('button.play').click(); await sleep(200);
    const stopped = await page.evaluate(() => window.__tas.state.playing);
    lt('play runs the cursor with no game view, and pause stops it', ran.playing && ran.cursor - mid.cursor >= 20 && stopped === false, `${mid.cursor} -> ${ran.cursor} in 1.2 s, playing after pause ${stopped}`);

    // ---- nothing wakes the page often: animation frames asked while a tab sits idle, and the status polling
    const idleFrames = async id => {
      await tab(id).click(); await sleep(800);
      await page.evaluate(() => {
        if (!window.__raf) { window.__raf = { n: 0 }; const o = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = f => { window.__raf.n++; return o(f); }; }
        window.__raf.n = 0;
      });
      await sleep(3000);
      return page.evaluate(() => window.__raf.n);
    };
    // The timeline asks for a frame 60 times a second on every tab (it always did); what 輕量 must not add is the game views' loops, so each tab is
    // compared with the tab of records (which has nothing of its own).
    const base = await idleFrames('records');
    for (const [id, label] of TABS.filter(([id]) => id !== 'records')) { const n = await idleFrames(id); lt(`tab ${label} idle: at most 10 more animation frames in 3 s than the records tab`, n - base <= 10, `${n} against ${base}`); }
    await tab('train').click();
    const from = requests.length;
    await sleep(19000);
    const polls = requests.slice(from).filter(r => r.url.includes('/api/train/state')).map(r => r.at), gaps = polls.slice(1).map((t, i) => t - polls[i]);
    lt('the training state is polled once every 5 s or slower', polls.length >= 3 && Math.min(...gaps) >= 4800, `${polls.length} polls in 19 s, gaps ${gaps.join(', ')} ms`);
    lt('no page errors with 輕量 on', errors.length === 0, errors.slice(0, 3).join(' | '));
    if (!full) return;

    // ---- 輕量 off again: the replay plays within the limit of the first load
    await Promise.all([page.waitForEvent('framenavigated', f => f === page.mainFrame()), page.locator('.sb-lite').click()]);
    const t0 = Date.now();
    await page.waitForFunction(() => !('lite' in document.documentElement.dataset) && window.__tasReady === true, null, { timeout: 300000, polling: 500 });
    await tab('train').click();
    const playing = await waitFor(async () => { const r = await replayOf(); return r.ready && r.best && r.cursor > 0 ? r : null; }, 240000, 500);
    const off = await page.evaluate(() => ({ pressed: document.querySelector('.sb-lite').getAttribute('aria-pressed'), frames: document.querySelectorAll('iframe.game-frame').length, shown: getComputedStyle(document.querySelector('.tr-replay')).display }));
    lt('輕量 off again: the button is released, both game views are back and the replay plays within 240 s of the reload', !!playing && off.pressed === 'false' && off.frames === 2 && off.shown !== 'none',
      `${((Date.now() - t0) / 1000).toFixed(0)} s; ${JSON.stringify(off)}${playing ? `; race ${playing.best}, frame ${playing.cursor}` : '; it never played'}`);
    await tab('editor').click(); await sleep(700);
    const parked = (await replayOf()).cursor;
    await tab('train').click();
    const resumed = await waitFor(async () => { const c = (await replayOf()).cursor; return c !== parked ? c : null; }, 2000, 100);
    lt('the replay moves within 2 s of switching to the tab', resumed !== null, `frame ${parked} -> ${resumed}`);

    // ---- the page follows a training it did not ask for
    const cur = await page.evaluate(() => ({ ...window.__tas.train.combo }));
    const other = svc ? combosWithBest().find(c => c.track !== cur.track || c.kart !== cur.kart) : null;
    if (!svc) { info(`${tag} the page-follows check needs KARTSIM_TRAIN_PORT of a test service (not 8805); skipped`); return; }
    if (!other) { info(`${tag} the smoke service has no second combination with a best race; the page-follows check is skipped`); return; }
    const opens = () => requests.filter(r => r.url.endsWith('/api/open')).length;
    const origin = () => page.evaluate(() => performance.timeOrigin);
    try {
      const opens0 = opens(), begun = Date.now();
      const started = await svcPost('/api/train/start', { track: other.track, kart: other.kart });
      if (!started.ok) { info(`${tag} the smoke service would not start ${other.track} ${other.kart}: ${started.status} ${JSON.stringify(started.body)}; the page-follows check is skipped`); return; }
      const opened = await waitFor(() => page.evaluate(o => { const t = window.__tas?.train, s = window.__tas?.state; return t?.combo?.track === o.track && t.combo.kart === o.kart && s?.info?.track === o.track ? true : null; }, other), 60000, 500);
      const said = await svcActive();
      lt(`the page opened ${other.track} ${other.kart} by itself within 60 s of a training started through the service`, !!opened,
        `${((Date.now() - begun) / 1000).toFixed(1)} s; the service's training: ${said ? `${said.track} ${said.kart} ${said.status}` : 'none'}`);
      if (opened) {
        await ready(); await tab('train').click();
        const again = await waitFor(async () => { const r = await replayOf(); return r.ready && r.best && r.cursor > 0 ? r : null; }, 240000, 500);
        const a = again?.cursor; await sleep(1000);
        lt('the replay of the followed combination is moving within 240 s', !!again && (await replayOf()).cursor !== a, `${((Date.now() - begun) / 1000).toFixed(0)} s after the start; ${again ? `race ${again.best}` : 'no replay'}`);
        const o1 = await origin(); await sleep(12000);
        lt('one /api/open and no further reload while the training goes on', opens() - opens0 === 1 && await origin() === o1, `${opens() - opens0} opens`);
      }

      // the way back is refused: one sentence, one attempt, no reload
      await page.route('**/api/open', route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'ui-check refuses' }) }));
      const o2 = await origin(), opens1 = opens();
      const back = await svcPost('/api/train/start', { track: cur.track, kart: cur.kart });
      if (!back.ok) info(`${tag} the smoke service would not start ${cur.track} ${cur.kart} again: ${back.status}; the refused-open check is skipped`);
      else {
        const toast = await waitFor(() => page.evaluate(() => { const t = document.querySelector('.toast.on'); return t && t.textContent.includes('ui-check refuses') ? t.textContent : null; }), 30000, 250);
        lt('a refused open is said in one sentence', !!toast, toast ?? 'no toast');
        await sleep(16000);
        lt('a refused combination is not tried again and the page does not reload', opens() - opens1 === 1 && await origin() === o2, `${opens() - opens1} open attempts, page ${await origin() === o2 ? 'not reloaded' : 'reloaded'}`);
      }
      await page.unroute('**/api/open');
    } finally {
      const stop = await svcPost('/api/train/stop').catch(e => ({ ok: false, body: String(e) }));
      const stopped = await waitFor(async () => { const a = await svcActive(); return !a || a.status === 'stopped' || a.status === 'failed' ? true : null; }, 120000, 1000);
      info(`${tag} the test service's training stopped: ${stop.ok} then ${stopped ? 'stopped' : 'still running'}`);
    }
  } finally {
    await context.close();
  }
}

// ---------------------------------------------------------------- the pictures in the picker (tas/src/cards.ts), in 輕量 (no game view, quick to load)
/**
 * The picker's pictures: a first open (kart rows and the track rows in view show loaded thumbnails, the track list scrolled to its end shows
 * loaded ones too), then a reload of the page and a second open: no container and no archive index is read at any time (the pictures are
 * the server's own files, never the game's containers), and no picture is fetched from the server again (the browser's cache holds
 * them: CDP says each request was served from it). Then a reload where the server's list lacks one kart: that row has no image and keeps its name.
 */
async function runCards(browser, [w, h]) {
  const tag = `${w}x${h} cards`;
  const context = await browser.newContext({ viewport: { width: w, height: h } });
  await context.addInitScript(() => {
    if (sessionStorage.getItem('ui-check-lite')) return;
    sessionStorage.setItem('ui-check-lite', '1');
    localStorage.setItem('tas:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('tas:prefs') ?? '{}'), lite: true }));
  });
  const page = await context.newPage();
  const errors = [], containers = [], pictures = new Map(), served = new Set();
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (/\/p3553\/|archive-index/.test(r.url())) containers.push(r.url()); });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', e => { if (/\/api\/cards\/(track|kart)\//.test(e.request.url)) pictures.set(e.requestId, e.request.url); });
  cdp.on('Network.requestServedFromCache', e => served.add(e.requestId));
  cdp.on('Network.responseReceived', e => { if (e.response.fromDiskCache || e.response.fromPrefetchCache) served.add(e.requestId); });
  const ready = () => page.waitForFunction(() => window.__tasReady === true && window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 300000, polling: 300 });
  const open = async () => { await page.locator('.status .sb-kart').click(); await page.locator('.picker-grid').waitFor({ timeout: 10000 }); };
  const close = async () => { await page.keyboard.press('Escape'); await sleep(200); };
  try {
    await page.goto(`${web}/`); await ready();
    await open();
    const first = await pictureChecks(page, tag, 'first open');
    const inView = first.tracks.filter(x => x.inView).length + first.karts.filter(x => x.inView).length;
    check(`${tag} only the rows in view asked for a picture`, pictures.size <= inView + 8, `${pictures.size} picture requests for ${inView} rows in view (${first.tracks.length} track rows, ${first.karts.length} kart rows)`);
    // the track list scrolled to its end: those rows come into view and load too
    await page.evaluate(() => { const l = document.querySelector('.pick-tracks'); l.scrollTop = l.scrollHeight; });
    await sleep(500);
    await pictureChecks(page, tag, 'track list scrolled to its end');
    await page.screenshot({ path: path.join(out, `${tag}-picker.png`) });
    await close();
    check(`${tag} no container and no archive index was read`, containers.length === 0, containers.slice(0, 3).join(', '));

    pictures.clear(); served.clear();
    await page.reload(); await ready();
    await open();
    await pictureChecks(page, tag, 'open after a reload');
    const fetched = [...pictures.keys()].filter(id => !served.has(id));
    check(`${tag} after a reload every picture comes from the browser's cache, none is fetched again`, pictures.size > 0 && fetched.length === 0, `${pictures.size} picture requests, ${fetched.length} went to the server`);
    check(`${tag} after a reload still no container and no archive index was read`, containers.length === 0, containers.slice(0, 3).join(', '));
    await close();

    // the server's side: a picture is an image the browser may keep for good, a bad id is a 404
    const route = await page.evaluate(async () => {
      const list = await (await fetch('/api/cards')).json();
      const track = Object.keys(list.tracks)[0], kart = Object.keys(list.karts)[0];
      const get = async url => { const r = await fetch(url); const b = await r.arrayBuffer(); return { status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), bytes: b.byteLength }; };
      return { track, kart, t: track && await get(`/api/cards/track/${track}?v=${list.tracks[track]}`), k: kart && await get(`/api/cards/kart/${kart}?v=${list.karts[kart]}`),
        bad: [await get('/api/cards/track/nope'), await get('/api/cards/kart/..%2F..%2Fpackage'), await get('/api/cards/kart/0x1')].map(x => x.status) };
    });
    check(`${tag} the server gives a picture as an image kept for good, and 404 for an id it does not have`,
      !route.track || (route.t.status === 200 && route.t.type === 'image/webp' && /immutable/.test(route.t.cache) && route.t.bytes > 1000 && route.k.status === 200 && route.k.type === 'image/webp' && route.bad.every(s => s === 404)),
      JSON.stringify(route));

    // a kart the server has no picture for: its row has no image, the name stays
    const gone = first.karts.find(k => k.img?.ok)?.id;
    if (gone) {
      await page.route('**/api/cards', async route => { const r = await route.fetch(), j = await r.json(); delete j.karts[gone]; await route.fulfill({ response: r, json: j }); });
      await page.reload(); await ready(); await open();
      const missing = await pictureChecks(page, tag, `server list without kart ${gone}`);
      const row = missing.karts.find(k => k.id === gone);
      check(`${tag} the kart without a picture keeps its name and has no image`, !!row && row.name.length > 0 && row.img === null, JSON.stringify(row));
      await page.unroute('**/api/cards');
    } else info(`${tag} no kart row with a picture on this computer; the missing-picture case is skipped`);
    check(`${tag} no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await context.close(); }
}

// ---------------------------------------------------------------- the 賽道紀錄 tab (tas/src/pages/records.ts), in 輕量 (no game view, quick to load)
const fmtMs = ms => { const cs = Math.floor(ms / 10); return `${Math.floor(cs / 6000)}:${String(Math.floor(cs % 6000 / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`; };
const plainText = s => s.replace(/\s*[（(]([^）)]*)[）)]/g, ' $1').replace(/[（(]/g, ' ').replace(/[）)]/g, '').trim();

/**
 * Against the smoke service. The expected rows are worked out here from the service's own answers (state, branches) and from localStorage, not from the
 * page's code: every `ok` track has exactly one row under its theme; a trained track's time is the faster of the service's best and the editor best
 * planted here (a faster one for one combination, a slower one for another, one for a track nobody trained), with the right label and kart; the opened
 * row lists the service's branches with their times; 接著練 on a stopped branch asks the service to train exactly that branch and the row then says 訓練中;
 * a kart no longer `ok` (the state is rewritten on the way) keeps its records and gets no button; pictures: the rows in view show loaded images, only the
 * rows in view asked for one, nothing is requested while the tab is not shown (not even when the hidden page is scrolled); while the tab is not
 * shown the page asks for no branch list but the editor's own; the tab switch with the whole list drawn stays inside the limit.
 */
async function runRecords(browser, [w, h]) {
  const tag = `${w}x${h} records`;
  const context = await browser.newContext({ viewport: { width: w, height: h } });
  await context.addInitScript(() => {
    if (sessionStorage.getItem('ui-check-lite')) return;
    sessionStorage.setItem('ui-check-lite', '1');
    localStorage.setItem('tas:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('tas:prefs') ?? '{}'), lite: true }));
  });
  const page = await context.newPage();
  const errors = [], branchReqs = [], pictures = [], starts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => {
    const u = r.url();
    if (r.method() === 'GET' && u.includes('/api/train/branches')) { const q = new URL(u).searchParams; branchReqs.push({ at: Date.now(), key: `${q.get('track')}~${q.get('kart')}` }); }
    if (/\/api\/cards\/(track|kart)\//.test(u)) pictures.push({ at: Date.now(), url: u });
    if (r.method() === 'POST' && u.endsWith('/api/train/start')) starts.push({ at: Date.now(), body: r.postDataJSON() });
  });
  const lt = (name, ok, detail) => check(`${tag} ${name}`, ok, detail);
  const tab = id => page.locator(`.tab[data-page="${id}"]`);
  const audit = auditOf(page, tag);
  const ready = () => page.waitForFunction(() => window.__tasReady === true && window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 300000, polling: 300 });
  const getJson = url => page.evaluate(u => fetch(u).then(r => r.json()), url);
  const comboKey = c => `${c.track}~${c.kart}`;
  const rowsOf = () => page.evaluate(() => [...document.querySelectorAll('.rc-row')].map(r => ({
    track: r.dataset.track, theme: r.closest('.rc-theme').querySelector('h2').firstChild.textContent,
    time: r.querySelector('.rc-best .rc-time')?.textContent ?? null, src: r.querySelector('.rc-best .rc-src')?.textContent ?? null, who: r.querySelector('.rc-who span')?.textContent ?? null,
    none: r.querySelector('.rc-none')?.textContent.trim() ?? null,
    start: [...r.querySelectorAll('.rc-start .rc-go')].map(b => ({ text: b.textContent, kart: Number(b.dataset.kart) })),
    karts: [...r.querySelectorAll('.rc-kart')].map(k => ({
      kart: Number(k.dataset.kart), name: k.querySelector('.rc-kname').textContent, time: k.querySelector('.rc-ktime').textContent, src: k.querySelector('.rc-src')?.textContent ?? null,
      buttons: [...k.querySelectorAll('.rc-go')].map(b => b.textContent),
      branches: [...k.querySelectorAll('.rc-br')].map(b => ({ id: b.dataset.branch, name: b.querySelector('.rc-bn').textContent, time: b.querySelector('.rc-bt').textContent,
        live: !!b.querySelector('.rc-live'), button: b.querySelector('.rc-go')?.textContent ?? null })),
    })),
  })));
  try {
    await page.goto(`${web}/`); await ready();
    await tab('train').click();
    const state = await getJson('/api/train/state');
    const okTracks = state.catalog.tracks.filter(t => t.status === 'ok'), combos = state.combos, here = await page.evaluate(() => ({ ...window.__tas.train.combo }));
    const kartRow = id => state.catalog.karts.find(k => k.id === id);
    if (!combos.length || !okTracks.length) { info(`${tag} the service has no trained combination or no ok track; the records checks are skipped`); return; }

    // ---- nothing asked for while the tab was never shown: no branch list but the editor's own
    await sleep(6500);
    const early = branchReqs.filter(r => r.key !== comboKey(here));
    lt('before the tab is ever shown, no branch list is asked for except the editor\'s own', early.length === 0, `${branchReqs.length} branch requests, ${early.length} for another combination`);
    lt('before the tab is ever shown, no picture is requested', pictures.length === 0, `${pictures.length} requests`);

    // ---- plant editor bests: faster than the training for one combination, slower for another, one on a track nobody trained
    const branchesOf = new Map();
    for (const c of combos) branchesOf.set(comboKey(c), await getJson(`/api/train/branches?track=${encodeURIComponent(c.track)}&kart=${c.kart}`));
    const trainMs = c => Math.min(...[c.bestMs, ...branchesOf.get(comboKey(c)).map(b => b.bestMs)].filter(v => v != null), Infinity);
    const planted = [];
    const plant = (track, kart, ms) => { planted.push({ track, kart, ms }); return page.evaluate(([t, k, v]) => { localStorage.setItem(`tas:best:${t}:${k}`, String(v)); localStorage.setItem(`tas:start:${t}:${k}`, 'board'); }, [track, kart, ms]); };
    const cA = combos[0], cB = combos[1] ?? null;
    await plant(cA.track, cA.kart, Number.isFinite(trainMs(cA)) ? trainMs(cA) - 2000 : 100000);
    if (cB) await plant(cB.track, cB.kart, Number.isFinite(trainMs(cB)) ? trainMs(cB) + 5000 : 100000);
    const trainedTracks = new Set(combos.map(c => c.track));
    const untrained = okTracks.find(t => !trainedTracks.has(t.id));
    if (untrained) await plant(untrained.id, here.kart, 123456);
    // a best nobody has opened since the start changed (no `tas:start:` mark, store.ts settleBest) may be the old start's: the tab must not list it, however fast
    await page.evaluate(([t, k]) => localStorage.setItem(`tas:best:${t}:${k}`, '1000'), [cA.track, 999001]);
    const edits = await page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter(k => /^tas:best:.+:\d+$/.test(k) && localStorage.getItem(k.replace('tas:best:', 'tas:start:')) === 'board').map(k => [k, Number(localStorage.getItem(k))])));

    // ---- show the tab: one row per ok track, grouped by theme, with the right times
    pictures.length = 0;
    const shownAt = Date.now();
    await tab('records').click();
    const drawn = await waitFor(() => page.evaluate(n => document.querySelectorAll('.rc-row').length === n, okTracks.length), 20000, 200);
    lt('every ok track has a row, and the tab shows the list within 2 s', !!drawn && Date.now() - shownAt < 2000, `${okTracks.length} ok tracks, drawn in ${Date.now() - shownAt} ms`);
    const waitBranches = () => waitFor(async () => {
      const rows = await rowsOf();
      return combos.every(c => { const k = rows.find(r => r.track === c.track)?.karts.find(x => x.kart === c.kart); return k && k.branches.length === branchesOf.get(comboKey(c)).length; }) ? rows : null;
    }, 30000, 300);
    let rows = (await waitBranches()) ?? await rowsOf();
    const ids = rows.map(r => r.track);
    lt('exactly one row per ok track, none for another track', ids.length === okTracks.length && new Set(ids).size === ids.length && okTracks.every(t => ids.includes(t.id)),
      `${ids.length} rows, ${new Set(ids).size} different, ${okTracks.length} ok tracks`);
    const badTheme = rows.filter(r => r.theme !== plainText(state.catalog.themes[okTracks.find(t => t.id === r.track).theme]));
    lt('each row sits under its theme', badTheme.length === 0, badTheme.slice(0, 3).map(r => `${r.track} under 「${r.theme}」`).join(', '));
    // the expected best of a track: the fastest over its karts of the faster of training and editor
    const expectBest = trackId => {
      let best = null;
      const karts = new Set([...combos.filter(c => c.track === trackId).map(c => c.kart), ...Object.keys(edits).map(k => /^tas:best:(.+):(\d+)$/.exec(k)).filter(m => m[1] === trackId).map(m => Number(m[2]))]);
      for (const kart of karts) {
        const c = combos.find(x => x.track === trackId && x.kart === kart), t = c ? trainMs(c) : Infinity, e = edits[`tas:best:${trackId}:${kart}`] ?? Infinity, ms = Math.min(t, e);
        if (Number.isFinite(ms) && (!best || ms < best.ms)) best = { ms, kart, src: t <= e ? '訓練' : '編輯' };
      }
      return best;
    };
    const wrongBest = [], seenBest = [];
    for (const r of rows) {
      const want = expectBest(r.track);
      if (!want) continue;
      const got = `${r.time} ${r.src} ${r.who}`, exp = `${fmtMs(want.ms)} ${want.src} ${plainText(kartRow(want.kart)?.name ?? `車 ${want.kart}`)}`;
      seenBest.push(`${r.track} ${exp}`);
      if (got !== exp) wrongBest.push(`${r.track}: page 「${got}」, expected 「${exp}」`);
    }
    lt('a track\'s time is the faster of the training best and the editor best, labelled 訓練 or 編輯, with the kart that made it', seenBest.length > 0 && wrongBest.length === 0, wrongBest.length ? wrongBest.slice(0, 3).join(' | ') : seenBest.join('; '));
    const labels = new Set(rows.filter(r => expectBest(r.track)).map(r => expectBest(r.track).src));
    lt('both labels are exercised', labels.has('訓練') && labels.has('編輯') || !cB, [...labels].join(', '));
    // opened rows: the service's branches with their times
    const wrongBranches = [];
    for (const c of combos) {
      const k = rows.find(r => r.track === c.track)?.karts.find(x => x.kart === c.kart), api = branchesOf.get(comboKey(c));
      if (!k) { wrongBranches.push(`${comboKey(c)}: no kart group`); continue; }
      const got = k.branches.map(b => `${b.id} ${b.name} ${b.time}`).join('|'), exp = api.map(b => `${b.id} ${plainText(b.name)} ${b.bestMs == null ? '—' : fmtMs(b.bestMs)}`).join('|');
      if (got !== exp) wrongBranches.push(`${comboKey(c)}: page 「${got}」, service 「${exp}」`);
    }
    lt('every trained combination lists the service\'s branches with their times', wrongBranches.length === 0, wrongBranches.length ? wrongBranches.slice(0, 3).join(' | ') : `${combos.length} combinations, ${[...branchesOf.values()].reduce((n, b) => n + b.length, 0)} branches`);
    // tracks nobody trained: 還沒練過 and 開始練 with the tool's current kart
    const startKart = kartRow(here.kart)?.status === 'ok' ? here.kart : state.catalog.karts.find(k => k.status === 'ok')?.id;
    const bare = rows.filter(r => !combos.some(c => c.track === r.track) && !expectBest(r.track));
    const wrongBare = bare.filter(r => !(r.none === '還沒練過' && r.start.length === 1 && r.start[0].text === '開始練' && r.start[0].kart === startKart && r.karts.length === 0));
    lt('a track nobody trained says 還沒練過 and has 開始練 with the tool\'s current kart', bare.length > 0 && wrongBare.length === 0, `${bare.length} such tracks${wrongBare.length ? `; wrong: ${wrongBare.slice(0, 3).map(r => r.track).join(', ')}` : ''}`);
    if (untrained) {
      const r = rows.find(x => x.track === untrained.id);
      lt('a track with only an editor best shows it as 編輯 and still offers 開始練', r.src === '編輯' && r.time === '2:03.45' && r.start.length === 1, `${untrained.id}: ${r.time} ${r.src}, ${r.start.length} start button`);
    }
    // page checks and the picture of the first screen
    await sleep(2500);
    await audit('tab 賽道紀錄');
    await page.screenshot({ path: path.join(out, `${tag}-records.png`) });

    // ---- pictures: only the rows near the view asked for one, and the ones in view show an image that loaded
    const list = await getJson('/api/cards');
    const near = await page.evaluate(() => {
      const root = document.querySelector('.page[data-page="records"]').getBoundingClientRect();
      const rows = [...document.querySelectorAll('.rc-row')], rect = r => r.getBoundingClientRect();
      const within = (r, m) => rect(r).bottom > root.top - m && rect(r).top < root.bottom + m;
      return { total: rows.length, near: rows.filter(r => within(r, 300)).map(r => ({ track: r.dataset.track, karts: [...r.querySelectorAll('.rc-kart')].map(k => Number(k.dataset.kart)) })),
        inView: rows.filter(r => within(r, 0)).map(r => r.dataset.track) };
    });
    const nearKarts = new Set(near.near.flatMap(r => r.karts)), nearTracks = near.near.filter(r => list.tracks[r.track]).length, nearKartPics = [...nearKarts].filter(k => list.karts[k]).length;
    const asked = pictures.length;
    lt('only the rows near the view asked for a picture', asked <= nearTracks + nearKartPics + 2, `${asked} requests for ${near.near.length} rows near the view (${nearTracks} track pictures, ${nearKartPics} kart pictures) of ${near.total} rows`);
    const loaded = await waitFor(() => page.evaluate(({ tracks, inView }) => inView.filter(t => tracks[t]).every(t => { const i = document.querySelector(`.rc-row[data-track="${t}"] .rc-art-img`); return i && i.complete && i.naturalWidth > 0; }), { tracks: list.tracks, inView: near.inView }), 15000, 300);
    const withPicture = near.inView.filter(t => list.tracks[t]);
    if (!Object.keys(list.tracks).length) info(`${tag} this computer has no track pictures; only the names are checked`);
    else lt('every track row in view with a picture shows an image that loaded', !!loaded && withPicture.length > 0, `${withPicture.length}/${near.inView.length} rows in view have a picture`);
    const plainArt = await page.evaluate(({ tracks, inView }) => inView.filter(t => !tracks[t]).map(t => { const a = document.querySelector(`.rc-row[data-track="${t}"] .rc-art`); return { t, img: !!a.querySelector('img'), name: a.querySelector('b').textContent.trim() }; }), { tracks: list.tracks, inView: near.inView });
    lt('a track row without a picture has the plain block with its name and no image', plainArt.every(a => !a.img && a.name), `${plainArt.length} such rows in view`);
    // nothing loads while the tab is not shown, not even when the hidden page is scrolled; it loads again when shown
    await tab('train').click(); await sleep(600);
    const before = pictures.length;
    await page.evaluate(() => { document.querySelector('.page[data-page="records"]').scrollTop = 1e7; });
    await sleep(2500);
    lt('no picture is requested while the tab is not shown, even when its page is scrolled', pictures.length === before, `${pictures.length - before} requests`);
    await tab('records').click();
    const more = await waitFor(() => pictures.length > before ? pictures.length - before : null, 15000, 300);
    lt('the pictures of the rows now in view load when the tab is shown again', !!more || !Object.keys(list.tracks).length, `${more ?? 0} requests after showing it`);
    // a trained row in view: its kart's small picture (and the one beside the best time) loaded
    await page.evaluate(t => document.querySelector(`.rc-row[data-track="${t}"]`).scrollIntoView({ block: 'center' }), cA.track);
    await sleep(500);
    const kartPic = await waitFor(() => page.evaluate(({ t, k }) => {
      const imgs = [...document.querySelectorAll(`.rc-row[data-track="${t}"] .rc-kart-img`)];
      return imgs.length && imgs.every(i => i.complete && i.naturalWidth > 0 && i.naturalWidth <= 128 && i.naturalHeight <= 88) ? imgs.map(i => `${i.naturalWidth}x${i.naturalHeight}`) : null;
    }, { t: cA.track, k: cA.kart }), 15000, 300);
    if (!list.karts[cA.kart]) info(`${tag} no picture for kart ${cA.kart} on this computer; its small picture is not checked`);
    else lt('a kart with a picture shows a small image that loaded, on its record and beside the best time', !!kartPic, kartPic ? kartPic.join(', ') : 'no loaded kart image in the row');
    await page.screenshot({ path: path.join(out, `${tag}-records-trained.png`) });

    // ---- the tab switch with the whole list drawn
    const slowest = [];
    for (let i = 0; i < SWITCHES; i++) {
      const id = i % 2 === 0 ? 'train' : 'records';
      const ms = await page.evaluate(id => new Promise(done => {
        const t0 = performance.now();
        document.querySelector(`.tab[data-page="${id}"]`).click();
        const p = document.querySelector(`.page[data-page="${id}"]`);
        requestAnimationFrame(() => requestAnimationFrame(() => done(getComputedStyle(p).visibility === 'visible' ? performance.now() - t0 : Infinity)));
      }), id);
      if (id === 'records') slowest.push(ms);
    }
    lt(`a switch to the tab with ${okTracks.length} rows drawn shows it within ${SWITCH_MS} ms`, Math.max(...slowest) <= SWITCH_MS, `slowest of ${slowest.length}: ${Math.max(...slowest).toFixed(0)} ms`);

    // ---- while the tab is not shown the page asks for no branch list but the editor's own; shown, it asks
    await tab('train').click(); await sleep(500);
    const t0 = Date.now(); await sleep(12000);
    const hiddenAsks = branchReqs.filter(r => r.at > t0 && r.key !== comboKey(here));
    lt('while the tab is not shown no branch list is asked for except the editor\'s own', hiddenAsks.length === 0, `${hiddenAsks.length} requests in 12 s`);
    const mark = Date.now();
    await tab('records').click();
    await sleep(500);
    lt('shown again, an unchanged combination is not asked for again', branchReqs.filter(r => r.at > mark && r.key !== comboKey(here)).length === 0, `${branchReqs.filter(r => r.at > mark && r.key !== comboKey(here)).length} requests`);
    lt('the branch lists were asked for once the tab was first shown', combos.filter(c => comboKey(c) !== comboKey(here)).every(c => branchReqs.some(r => r.key === comboKey(c))) || combos.length === 1, `${new Set(branchReqs.map(r => r.key)).size} combinations asked for`);

    // ---- 接著練 on a stopped branch trains exactly that branch
    const target = combos.find(c => comboKey(c) === comboKey(here)) ?? cA;
    const stopped = branchesOf.get(comboKey(target)).find(b => !b.running);
    if (!svc) info(`${tag} 接著練 is not checked: it needs KARTSIM_TRAIN_PORT of a test service (not 8805)`);
    else if (!stopped) info(`${tag} 接著練 is not checked: ${comboKey(target)} has no stopped branch`);
    else {
      const idle = await svcActive();
      if (idle && (idle.status === 'running' || idle.status === 'starting')) info(`${tag} 接著練 is not checked: the test service is already training ${idle.track} ${idle.kart}`);
      else try {
        await page.evaluate(t => document.querySelector(`.rc-row[data-track="${t}"]`).scrollIntoView({ block: 'center' }), target.track);
        const sel = `.rc-row[data-track="${target.track}"] .rc-kart[data-kart="${target.kart}"] .rc-br[data-branch="${stopped.id}"]`;
        await page.locator(`${sel} .rc-go`).click();
        const asked = await waitFor(() => starts.length ? starts.at(-1) : null, 30000, 200);
        lt('接著練 asks the service to train exactly that branch', !!asked && JSON.stringify(asked.body) === JSON.stringify({ track: target.track, kart: target.kart, branch: stopped.id }), asked ? JSON.stringify(asked.body) : 'no request');
        const active = await waitFor(async () => { const a = await svcActive(); return a && a.branch === stopped.id && a.track === target.track && a.kart === target.kart && ['starting', 'running'].includes(a.status) ? a : null; }, 60000, 500);
        lt('the service trains that branch', !!active, active ? `${active.track} ${active.kart} ${active.branch} ${active.status}` : 'it did not start');
        const live = await waitFor(() => page.evaluate(s => { const b = document.querySelector(s); return b && b.querySelector('.rc-live') && !b.querySelector('.rc-go') ? b.querySelector('.rc-live').textContent : null; }, sel), 30000, 300);
        lt('the branch then says 訓練中 and has no 接著練', live === '訓練中', String(live));
      } finally {
        const stop = await svcPost('/api/train/stop').catch(e => ({ ok: false, body: String(e) }));
        const done = await waitFor(async () => { const a = await svcActive(); return !a || a.status === 'stopped' || a.status === 'failed' ? (a?.status ?? 'none') : null; }, 120000, 1000);
        info(`${tag} left the test service ${done ? `stopped (${done})` : 'STILL RUNNING'} after the stop request (${stop.ok}); its selection is now ${comboKey(target)} ${stopped.id}`);
      }
      const back = await waitFor(() => page.evaluate(s => { const b = document.querySelector(s); return b && b.querySelector('.rc-go') && !b.querySelector('.rc-live') ? b.querySelector('.rc-go').textContent : null; }, `.rc-row[data-track="${target.track}"] .rc-kart[data-kart="${target.kart}"] .rc-br[data-branch="${stopped.id}"]`), 30000, 300);
      lt('after the stop the branch offers 接著練 again', back === '接著練', String(back));
    }

    // ---- a kart that is no longer ok keeps its records and gets no button
    await page.route('**/api/train/state', async route => {
      const r = await route.fetch(), j = await r.json(), k = j.catalog?.karts.find(x => x.id === cA.kart);
      if (k) k.status = 'unverified';
      await route.fulfill({ response: r, json: j });
    });
    const gone = await waitFor(async () => { const r = (await rowsOf()).find(x => x.track === cA.track)?.karts.find(x => x.kart === cA.kart); return r && r.buttons.length === 0 ? r : null; }, 20000, 300);
    const after = (await rowsOf()).find(x => x.track === cA.track);
    const group = after.karts.find(x => x.kart === cA.kart);
    lt('a kart no longer ok keeps its time and its branches but has no 接著練 and no 開始練', !!gone && group.branches.length === branchesOf.get(comboKey(cA)).length && group.time !== '—' && after.start.every(s => s.kart !== cA.kart),
      group ? `${group.name}: ${group.branches.length} branches, ${group.buttons.length} buttons, start ${JSON.stringify(after.start)}` : 'its group is gone');
    await page.unroute('**/api/train/state');
    lt('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await context.close(); }
}

/** A browser context whose page starts in 輕量 (no game view loads: the checks below need only the page's own parts). */
async function liteContext(browser, w, h) {
  const context = await browser.newContext({ viewport: { width: w, height: h } });
  await context.addInitScript(() => {
    if (sessionStorage.getItem('ui-check-lite')) return;
    sessionStorage.setItem('ui-check-lite', '1');
    localStorage.setItem('tas:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('tas:prefs') ?? '{}'), lite: true }));
  });
  return context;
}
const pageReady = page => page.waitForFunction(() => window.__tasReady === true && window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null, null, { timeout: 300000, polling: 300 });

/**
 * Answers GET and POST /api/upstream/account from memory for `target` (a page or context), the way the exe does (app/src/upstream.rs): both empty clears, an empty password
 * keeps the saved one, an account is needed for a password, the password never comes back. The request never reaches the server, so the 上游帳號 card is enabled under
 * the dev server too and a run against the exe never reads or writes the owner's real file. `fake.posts` is every body the page sent.
 */
async function fakeUpstream(target, saved = { account: '', password: '' }) {
  const fake = { ...saved, posts: [] };
  await target.route('**/api/upstream/account', async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      const b = req.postDataJSON();
      fake.posts.push(b);
      if (b.account === '' && b.password === '') { fake.account = ''; fake.password = ''; }
      else if (b.account === '') return route.fulfill({ status: 400, json: { error: '請填帳號' } });
      else { fake.account = b.account; if (b.password !== '') fake.password = b.password; }
    }
    await route.fulfill({ json: { available: true, account: fake.account, hasPassword: fake.password !== '' } });
  });
  return fake;
}

/**
 * The 設定 tab (in 輕量, at both sizes): one row each for 關閉視窗時, CPU 用量, 音量, 輕量, the chosen button is what the service (or the preference) holds;
 * each control changes what it should and the choice is still there after a reload; every value is put back. The page checks of the tab itself are in runPage.
 * The 上游帳號 card (#11) runs against fakeUpstream: disabled when the answer says unavailable; save, reload, change only the name, clear; the password is never in the page.
 */
async function runSettings(browser, [w, h]) {
  const tag = `${w}x${h} settings`;
  const context = await liteContext(browser, w, h);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const lt = (name, ok, detail) => check(`${tag} ${name}`, ok, detail);
  const audit = auditOf(page, tag);
  const seg = key => page.evaluate(k => {
    const b = [...document.querySelectorAll(`.seg button[data-setting="${k}"]`)];
    return { on: b.find(x => x.classList.contains('on'))?.dataset.value ?? null, values: b.map(x => x.dataset.value), disabled: b.length > 0 && b.every(x => x.disabled) };
  }, key);
  const button = (key, value) => page.locator(`.seg button[data-setting="${key}"][data-value="${value}"]`);
  const service = () => page.evaluate(() => fetch('/api/train/state').then(r => r.json()).then(s => ({ installed: s.installed, settings: s.settings, status: s.active?.status ?? null })));
  const volume = () => page.evaluate(() => ({ stored: JSON.parse(localStorage.getItem('tas.volume') ?? 'null'), slider: document.querySelector('.volume-box .volume')?.value ?? null }));
  const restore = {};
  try {
    await page.route('**/api/upstream/account', route => route.fulfill({ json: { available: false, account: '', hasPassword: false } }));
    await page.goto(`${web}/`); await pageReady(page);
    await page.locator('.tab[data-page="settings"]').click(); await sleep(500);
    const labels = await page.evaluate(() => [...document.querySelectorAll('.set-row .set-label')].map(e => e.textContent));
    lt('the rows are 關閉視窗時, CPU 用量, 音量, 配色, the three layouts, 輕量, 上游帳號', JSON.stringify(labels) === JSON.stringify(['關閉視窗時', 'CPU 用量', '音量', '配色', '編輯器版面', '訓練版面', '賽道紀錄版面', '輕量', '上游帳號']), labels.join(' / '));
    await audit('tab 設定');
    await page.screenshot({ path: path.join(out, `${tag}.png`) });

    // ---- 上游帳號: greyed out when the server cannot keep it, else save / reload / rename / clear, and the password is never in the page
    const card = () => page.evaluate(() => {
      const q = s => document.querySelector(`.set-up ${s}`);
      const [account, password] = document.querySelectorAll('.set-up .up-in');
      return { account: account.value, password: password.value, placeholder: password.placeholder, types: `${account.type}/${password.type}`, autocomplete: `${account.autocomplete}/${password.autocomplete}`,
        labels: [...document.querySelectorAll('.set-up .up-field')].map(l => l.firstChild.textContent).join('/'), buttons: [...document.querySelectorAll('.set-up button')].filter(b => !b.hidden).map(b => b.textContent).join('/'),
        disabled: [...document.querySelectorAll('.set-up input, .set-up button')].every(e => e.disabled), enabled: [...document.querySelectorAll('.set-up input')].every(e => !e.disabled), tab: document.querySelector('.tab.on')?.dataset.page, ok: !!q('.up-in') };
    });
    const toast = () => page.evaluate(() => document.querySelector('.toast.on')?.textContent ?? '');
    const dots = '••••••••';
    const disabled = await card();
    lt('上游帳號: the inputs and buttons are greyed out when the server cannot keep the account', disabled.ok && disabled.disabled && disabled.account === '' && disabled.placeholder === '', JSON.stringify(disabled));
    await page.unroute('**/api/upstream/account');
    const fake = await fakeUpstream(page);
    await page.reload(); await pageReady(page);
    await page.locator('.tab[data-page="settings"]').click(); await sleep(400);
    const empty = await card();
    lt('上游帳號: with nothing saved, two empty fields 帳號 and 密碼 (password type, no autofill), only 儲存', empty.enabled && empty.account === '' && empty.password === '' && empty.placeholder === '' && empty.types === 'text/password' && empty.autocomplete === 'off/new-password' && empty.labels === '帳號/密碼' && empty.buttons === '儲存', JSON.stringify(empty));
    const accountBox = page.locator('.set-up .up-in').nth(0), passwordBox = page.locator('.set-up .up-in').nth(1);
    await accountBox.click(); await page.keyboard.type('1234');
    const typed = await card();
    lt('上游帳號: digits typed into the box do not switch the tab', typed.account === '1234' && typed.tab === 'settings', JSON.stringify(typed));
    await passwordBox.fill('test-pass-123'); await accountBox.fill(''); await page.locator('.set-up button:text-is("儲存")').click();
    await waitFor(async () => (await toast()) === '請填帳號', 4000, 100);
    lt('上游帳號: a password with no account is refused with one sentence and nothing changes', fake.posts.length === 1 && fake.account === '' && (await card()).password === 'test-pass-123' && (await toast()) === '請填帳號', `${JSON.stringify(fake.posts)} ${await toast()}`);
    await accountBox.fill('test-user'); await page.locator('.set-up button:text-is("儲存")').click();
    await waitFor(async () => (await card()).placeholder === dots, 4000, 100);
    const saved = await card();
    lt('上游帳號: 儲存 sends both values; the password box is empty with a row of dots, 清除 appears', fake.account === 'test-user' && fake.password === 'test-pass-123' && saved.account === 'test-user' && saved.password === '' && saved.placeholder === dots && saved.buttons === '儲存/清除', JSON.stringify({ posts: fake.posts.length, saved }));
    lt('上游帳號: one short sentence 已儲存', (await toast()) === '已儲存', await toast());
    const leaks = await page.evaluate(() => ({ html: document.documentElement.outerHTML.includes('test-pass-123'), storage: JSON.stringify({ ...localStorage, ...sessionStorage }).includes('test-pass-123') }));
    lt('上游帳號: the password is not in the page or in the browser\'s storage', !leaks.html && !leaks.storage, JSON.stringify(leaks));
    await audit('tab 設定 with a saved account');
    await page.screenshot({ path: path.join(out, `${tag}-upstream.png`) });
    // the card in every scheme (the colours are only the variables of <html data-theme>, which prefs.ts writes; the full theme run does the other tabs)
    const scheme = await page.evaluate(() => document.documentElement.dataset.theme ?? null);
    for (const id of ['sky', 'race', 'mint', 'night', 'neon']) {
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, id); await sleep(150);
      await contrastOf(page, `${tag} 上游帳號 in ${id}`)('tab 設定 with a saved account');
    }
    await page.evaluate(t => { if (t === null) delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t; }, scheme);
    await page.reload(); await pageReady(page);
    await page.locator('.tab[data-page="settings"]').click(); await sleep(400);
    const again = await card();
    lt('上游帳號: after a reload the account and the dots are still there, the password box is empty', again.account === 'test-user' && again.password === '' && again.placeholder === dots && again.buttons === '儲存/清除', JSON.stringify(again));
    await accountBox.fill('other-name'); await page.locator('.set-up button:text-is("儲存")').click();
    await waitFor(async () => fake.account === 'other-name', 4000, 100);
    lt('上游帳號: a new name with an empty password keeps the saved password', fake.password === 'test-pass-123' && fake.posts.at(-1).password === '' && (await card()).placeholder === dots, JSON.stringify(fake.posts.at(-1)));
    await page.locator('.set-up button:text-is("清除")').click();
    await waitFor(async () => (await card()).account === '' && (await card()).buttons === '儲存', 4000, 100);
    const cleared = await card();
    lt('上游帳號: 清除 sends both empty; the fields are empty, no dots, 清除 is gone, one sentence 已清除', fake.account === '' && fake.password === '' && JSON.stringify(fake.posts.at(-1)) === JSON.stringify({ account: '', password: '' }) && cleared.placeholder === '' && (await toast()) === '已清除', JSON.stringify(cleared));

    // ---- the two settings the training service keeps
    const svc = await service();
    if (!svc.installed) info(`${tag} this computer cannot train: the service settings are not checked`);
    else for (const key of ['onClose', 'cpu']) {
      const before = await seg(key), want = svc.settings[key];
      lt(`${key}: the chosen button is what the service holds, and it is not greyed out`, before.on === want && before.values.length >= 2 && !before.disabled, `buttons ${before.values}, chosen ${before.on}, service ${want}`);
      if (key === 'cpu' && ['starting', 'running', 'stopping'].includes(svc.status)) { info(`${tag} cpu is not changed: the service is training (${svc.status}) and a change restarts it`); continue; }
      restore[key] = want;
      const other = before.values.find(v => v !== before.on);
      await button(key, other).click();
      const saved = await waitFor(async () => (await service()).settings[key] === other, 10000, 200);
      lt(`${key}: ${other} is saved in the service`, !!saved);
      const followed = await waitFor(async () => (await seg(key)).on === other, 10000, 200);
      lt(`${key}: the button follows`, !!followed);
      await page.reload(); await pageReady(page);
      const again = await seg(key);
      lt(`${key}: the choice survives a reload`, again.on === other && (await service()).settings[key] === other, `chosen ${again.on}`);
      await button(key, want).click();
      const back = await waitFor(async () => (await service()).settings[key] === want, 10000, 200);
      lt(`${key}: put back to ${want}`, !!back);
      delete restore[key];
    }

    // ---- the volume (kept by this browser)
    const v0 = await volume();
    await page.evaluate(() => { const s = document.querySelector('.volume-box .volume'); s.value = '30'; s.dispatchEvent(new Event('input', { bubbles: true })); });
    const v1 = await volume();
    lt('the slider stores the volume', Math.abs(v1.stored.volume - 0.3) < 1e-9 && v1.stored.muted === false && v1.slider === '30', JSON.stringify(v1));
    await page.locator('.volume-box .mute').click();
    const v2 = await volume();
    lt('the mute button mutes: the slider goes to 0, the volume is kept', v2.stored.muted === true && Math.abs(v2.stored.volume - 0.3) < 1e-9 && v2.slider === '0', JSON.stringify(v2));
    await page.locator('.volume-box .mute').click();
    await page.reload(); await pageReady(page);
    const v3 = await volume();
    lt('the volume survives a reload', v3.stored.muted === false && v3.slider === '30', JSON.stringify(v3));
    await page.evaluate(v => { localStorage.setItem('tas.volume', JSON.stringify(v ?? { volume: 0.5, muted: false })); }, v0.stored);
    await page.reload(); await pageReady(page);

    // ---- 輕量: this page is in it; 關 saves the preference and reloads the page out of it, 開 puts it back (at once: the full page loads two game views)
    lt('輕量 says 開 (this page started in it)', (await seg('lite')).on === 'on');
    await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), button('lite', 'off').click()]);
    await page.waitForSelector('.seg button[data-setting="lite"]');
    const off = await page.evaluate(() => ({ attr: document.documentElement.dataset.lite ?? null, lite: JSON.parse(localStorage.getItem('tas:prefs')).lite, on: document.querySelector('.seg button[data-setting="lite"].on')?.dataset.value ?? null }));
    lt('輕量 關: the preference is saved, the page reloaded out of it, the button says 關', off.attr === null && off.lite === false && off.on === 'off', JSON.stringify(off));
    await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), button('lite', 'on').click()]);
    await pageReady(page);
    const on = await page.evaluate(() => ({ attr: document.documentElement.dataset.lite ?? null, lite: JSON.parse(localStorage.getItem('tas:prefs')).lite, iframes: document.querySelectorAll('iframe').length }));
    lt('輕量 開 again: saved, applied, no game view in the page', on.attr !== null && on.lite === true && on.iframes === 0, JSON.stringify(on));
    lt('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    for (const [key, value] of Object.entries(restore)) await page.evaluate(([k, v]) => fetch('/api/train/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [k]: v }) }), [key, value]).catch(() => undefined);
    await context.close();
  }
}

const INSTALL_STEPS = [['python', 'Python 執行環境'], ['node', 'Node.js'], ['packages', '訓練用的運算套件'], ['source', '官方訓練器程式'], ['client-deps', '遊戲物理程式與套件'],
  ['site', '遊戲網頁檔案'], ['packs', '遊戲資源包'], ['patches', '訓練器補丁（連噴）'], ['trial', '試跑一次']];
/** An `install` object as the service answers it (the exe: app/src/install.rs), with `over` on top. */
const fakeInstall = (over = {}, at = -1) => ({
  phase: 'idle', current: null, doneBytes: 0, totalBytes: 5.3e9, downloadBytes: 5.2e9, diskBytes: 8.1e9, diskFree: 120e9, enough: true, missingBytes: 0, error: null, log: 'x', confirmed: false,
  steps: INSTALL_STEPS.map(([id, label], i) => ({ id, label, download: 1e8, state: i < at ? 'done' : i === at ? 'running' : 'todo' })), ...over,
});

/**
 * The install screen (in 輕量, at both sizes): the page's state answer is rewritten to say this computer has no training environment (no real install is started:
 * the start request is answered by the check). Idle with room: three numbers and one button; too little room: only how much is missing and no button; running; failed with
 * a one-sentence reason and 再試一次; each state covers the whole window, cannot be dismissed (Esc, clicking a tab, a key) and passes the page checks;
 * the start asks the service once and remembers the combination to train afterwards; a reload while it runs shows it running again; an answer with no `install`
 * (dev mode) shows nothing; once the service says installed the screen goes by itself (the page reloads once) and the remembered combination is started.
 */
async function runInstall(browser, [w, h]) {
  const tag = `${w}x${h} install`;
  const context = await liteContext(browser, w, h);
  const page = await context.newPage();
  const errors = [], posts = [], starts = [];
  page.on('pageerror', e => errors.push(e.message));
  const lt = (name, ok, detail) => check(`${tag} ${name}`, ok, detail);
  const audit = auditOf(page, tag);
  let fake = null, last = null;
  await page.route('**/api/train/state', async route => {
    const r = await route.fetch(), j = await r.json();
    last = j;
    await route.fulfill({ response: r, json: fake ? { ...j, ...fake() } : j });
  });
  await page.route('**/api/train/install/start', async route => {
    posts.push(route.request().postDataJSON());
    fake = () => ({ installed: false, install: fakeInstall({ phase: 'running', current: { id: 'node', label: 'Node.js', note: '下載中', done: 1e7, total: 3.6e7 }, doneBytes: 1e9 }, 1) });
    await route.fulfill({ json: { ...last, ...fake() } });
  });
  await page.route('**/api/train/start', async route => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: last }); });
  const screen = () => page.evaluate(() => {
    const el = document.querySelector('.install'), shown = !!el && !el.hidden && el.getBoundingClientRect().width > 0;
    const vis = e => !!e && !e.closest('[hidden]');
    const b = el?.getBoundingClientRect();
    return {
      shown, box: b ? [b.x, b.y, b.width, b.height] : null, title: el?.querySelector('.inst-title')?.textContent ?? null,
      tiles: [...(el?.querySelectorAll('.inst-tiles .st') ?? [])].filter(vis).map(t => `${t.querySelector('.lb').textContent} ${t.querySelector('.v').textContent}`),
      percent: vis(el?.querySelector('.inst-run')) ? el.querySelector('.inst-percent').textContent : null,
      fill: vis(el?.querySelector('.inst-run')) ? el.querySelector('.inst-bar > div').style.width : null,
      step: vis(el?.querySelector('.inst-run')) ? el.querySelector('.inst-step').textContent : null,
      error: vis(el?.querySelector('.inst-error')) ? el.querySelector('.inst-error').textContent : null,
      button: vis(el?.querySelector('.inst-go')) ? el.querySelector('.inst-go').textContent : null,
      buttonOff: el?.querySelector('.inst-go')?.disabled ?? null,
      inert: document.getElementById('app').inert,
    };
  });
  const showing = async (name, make, want) => { fake = make; return waitFor(async () => { const s = await screen(); return want(s) ? s : null; }, 20000, 300); };
  const covers = async name => {
    const s = await screen();
    lt(`${name}: it covers the whole window and the tool behind it cannot be used`, s.shown && JSON.stringify(s.box) === JSON.stringify([0, 0, w, h]) && s.inert, JSON.stringify(s.box));
    const tabBefore = await page.evaluate(() => JSON.parse(localStorage.getItem('tas:prefs')).tab);
    const volumeBefore = await page.evaluate(() => localStorage.getItem('tas.volume'));
    const under = await page.evaluate(() => [...document.querySelectorAll('.tab, .sb-kart')].map(e => { const r = e.getBoundingClientRect(); return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.install'); }));
    await page.keyboard.press('Escape'); await page.keyboard.press(tabBefore === 'train' ? '2' : '1'); await page.keyboard.press('m');
    await sleep(300);
    const after = await page.evaluate(() => ({ tab: JSON.parse(localStorage.getItem('tas:prefs')).tab, hidden: document.querySelector('.install').hidden, volume: localStorage.getItem('tas.volume') }));
    lt(`${name}: the tabs and the status bar are under it, and Esc or a number key does not get past it`, under.every(Boolean) && after.tab === tabBefore && !after.hidden && after.volume === volumeBefore, `under ${under}, tab ${tabBefore} -> ${after.tab}`);
    await audit(name);
  };
  try {
    await page.goto(`${web}/`); await pageReady(page);
    const combo = await page.evaluate(() => ({ ...window.__tas.train.combo }));
    lt('a computer that can train shows no install screen', !(await screen()).shown);

    // ---- idle with room
    let s = await showing('idle', () => ({ installed: false, install: fakeInstall() }), x => x.shown && x.button === '開始準備');
    lt('idle with room: the title, three numbers and one button', !!s && s.title === '準備訓練環境' && JSON.stringify(s.tiles) === JSON.stringify(['要下載 5.2 GB', '需要硬碟 8.1 GB', '現在剩 120.0 GB']) && !s.percent && !s.error && !s.buttonOff, s ? JSON.stringify(s) : 'never shown');
    await covers('idle');
    await page.screenshot({ path: path.join(out, `${tag}-idle.png`) });

    // ---- not enough room
    s = await showing('short', () => ({ installed: false, install: fakeInstall({ diskFree: 3e9, enough: false, missingBytes: 5.1e9 }) }), x => x.shown && x.title === '硬碟空間不夠');
    lt('too little room: only how much is missing, and no button', !!s && JSON.stringify(s.tiles) === JSON.stringify(['還差 5.1 GB']) && s.button === null && !s.percent && !s.error, s ? JSON.stringify(s) : 'never shown');
    await covers('short');
    await page.screenshot({ path: path.join(out, `${tag}-short.png`) });

    // ---- failed
    const reason = '下載到一半一直斷線（node-v24.12.0-win-x64.zip）。確認網路後再開一次工具，已經下載好的部分不會重來。';
    s = await showing('failed', () => ({ installed: false, install: fakeInstall({ phase: 'failed', error: reason }, 1) }), x => x.shown && x.title === '沒有成功');
    lt('failed: the reason in one sentence without parentheses, and 再試一次', !!s && s.error === '下載到一半一直斷線 node-v24.12.0-win-x64.zip。確認網路後再開一次工具，已經下載好的部分不會重來。' && s.button === '再試一次' && s.tiles.length === 0, s ? JSON.stringify(s) : 'never shown');
    await covers('failed');
    await page.screenshot({ path: path.join(out, `${tag}-failed.png`) });

    // ---- one agreement starts it: exactly one request, the combination is remembered, the screen turns into the progress
    posts.length = 0;
    await page.locator('.inst-go').click();
    s = await waitFor(async () => { const x = await screen(); return x.percent ? x : null; }, 20000, 200);
    const wanted = await page.evaluate(() => JSON.parse(localStorage.getItem('tas:install-wanted') ?? 'null'));
    lt('再試一次 asks the service once and remembers what to train afterwards', posts.length === 1 && JSON.stringify(wanted) === JSON.stringify(combo), `${posts.length} requests, wanted ${JSON.stringify(wanted)}, the tool's combination ${JSON.stringify(combo)}`);
    lt('running: percent, a bar of the same width, the step, no button', !!s && s.title === '正在準備' && s.percent === '18%' && s.fill === '18%' && /^第 2／9 步　Node\.js　下載中$/.test(s.step) && s.button === null && s.tiles.length === 0 && !s.error, s ? JSON.stringify(s) : 'it did not turn into the progress');
    await covers('running');
    await page.screenshot({ path: path.join(out, `${tag}-running.png`) });

    // ---- a plain label: the step with parentheses in its label reads without them
    s = await showing('running 8', () => ({ installed: false, install: fakeInstall({ phase: 'running', current: { id: 'patches', label: '訓練器補丁（連噴）', note: null, done: 0, total: 0 }, doneBytes: 5.3e9 }, 7) }), x => x.shown && /第 8／9 步/.test(x.step ?? ''));
    lt('running: a label with parentheses is shown without them, and the percent stops at 99', !!s && s.step === '第 8／9 步　訓練器補丁 連噴' && s.percent === '99%', s ? JSON.stringify(s.step) + ' ' + s.percent : 'never shown');

    // ---- a restart in the middle: the page opens on the progress by itself
    fake = () => ({ installed: false, install: fakeInstall({ phase: 'running', current: { id: 'packs', label: '遊戲資源包', note: '下載中', done: 2e9, total: 4.7e9 }, doneBytes: 2.9e9 }, 6) });
    await page.reload();
    s = await waitFor(async () => { const x = await screen(); return x.shown && x.percent ? x : null; }, 120000, 300);
    lt('after a reload while it runs, the screen is the progress at once (nothing asked)', !!s && s.percent === '54%' && /第 7／9 步　遊戲資源包　下載中/.test(s.step) && s.button === null, s ? `${s.percent} ${s.step}` : 'not shown');

    // ---- an answer with no install object (dev mode, a broken environment): nothing covers the tool
    s = await showing('none', () => ({ installed: false, install: null }), x => !x.shown && !x.inert);
    lt('an answer without an install object shows no screen and the tool is usable', !!s);
    await page.locator('.tab[data-page="train"]').click();
    lt('and a tab can be clicked then', await page.evaluate(() => document.querySelector('.page[data-page="train"]').classList.contains('on')));

    // ---- done: the screen goes by itself, the page reloads once, the remembered combination starts
    await page.evaluate(() => { window.__before = 1; });
    fake = () => ({ installed: false, install: fakeInstall({ phase: 'running', current: { id: 'trial', label: '試跑一次', note: null, done: 0, total: 0 }, doneBytes: 5.3e9 }, 8) });
    await waitFor(async () => (await screen()).shown, 20000, 300);
    starts.length = 0;
    fake = null; // the service now says installed
    lt('once the service says installed the page reloads by itself', !!await waitFor(() => page.evaluate(() => window.__before === undefined).catch(() => true), 30000, 300));
    await pageReady(page);
    lt('and shows no install screen', !(await screen()).shown);
    const running = last.active && ['starting', 'running'].includes(last.active.status) && last.active.track === combo.track && last.active.kart === combo.kart;
    if (running) info(`${tag} the remembered combination is already training in the service: its start is not checked`);
    else {
      const asked = await waitFor(() => starts.length ? starts.at(-1) : null, 20000, 300);
      lt('the combination that was open is started (and asked only once)', !!asked && asked.track === combo.track && asked.kart === combo.kart && starts.length === 1, asked ? JSON.stringify(asked) : 'no start request');
    }
    lt('nothing is remembered any more', await page.evaluate(() => localStorage.getItem('tas:install-wanted')) === null);
    lt('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await context.close(); }
}

// ---------------------------------------------------------------- the colour schemes (#29 stage 2)
const THEME_LIST = [['sky', '晴空'], ['race', '賽車'], ['mint', '薄荷'], ['night', '夜幕'], ['neon', '霓虹']];
// Text is readable when its colour and what is behind it differ by at least 3:1 (WCAG 1.4.3's floor for large text and 1.4.11's for parts of a control; this tool's text is
// 15-21 px and mostly bold, and the shipped 賽車 white-on-orange is 3.3:1, so the stricter 4.5:1 of body text would fail the scheme the owner approved). Ratios between 3 and
// 4.5 are listed, not failed. A control keeps its outline when its fill differs from what it sits on by 1.08:1 (the soft 賽車 card/fill pair is 1.19:1; identical fills are 1.00).
const MIN_TEXT = 3, WARN_TEXT = 4.5, MIN_FILL = 1.08;

/**
 * Runs in the page: the contrast of every visible text node against what is really behind it (the background colours of its ancestors composited from the
 * bottom up, a gradient judged at its worst stop, an ancestor's opacity folded into the text colour), and of every filled control against its surroundings.
 * Not judged: text drawn on a canvas (the map, the timeline's seconds), text over a picture, disabled and locked controls, text with alpha 0.
 */
const CONTRAST = ({ minText, warnText, minFill }) => {
  const g = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const parse = c => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (t, b) => { const a = t[3] + b[3] * (1 - t[3]); return a === 0 ? [0, 0, 0, 0] : [0, 1, 2].map(i => (t[i] * t[3] + b[i] * b[3] * (1 - t[3])) / a).concat(a); };
  const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const shown = el => { const b = el.getBoundingClientRect(), s = getComputedStyle(el); return b.width > 0 && b.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  /** What is behind `el` (its own fill excluded unless `own`): a list of opaque colours (more than one for a gradient), or null over a picture. */
  const behind = (el, own) => {
    const layers = [];
    for (let p = own ? el : el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/url\(/.test(s.backgroundImage) && p.tagName !== 'HTML') return null;
      const stops = /gradient/.test(s.backgroundImage) ? (s.backgroundImage.match(/rgba?\([^)]*\)|color\([^)]*\)/g) ?? []).map(parse) : null;
      const fill = parse(s.backgroundColor);
      if (stops) layers.push(stops); else if (fill[3] > 0) layers.push([fill]);
      if (stops || fill[3] >= 0.99) break;
    }
    let out = [[255, 255, 255, 1]];
    for (const options of layers.reverse()) out = options.flatMap(o => out.map(b => over(o, b)));
    return out;
  };
  const faded = el => { let k = 1; for (let p = el; p && p.nodeType === 1; p = p.parentElement) k *= parseFloat(getComputedStyle(p).opacity); return k; };
  const exempt = el => !!el.closest(':disabled, .locked, [aria-disabled=true]');
  const label = el => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/)[0]}` : ''}`;
  const text = [], fills = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const str = node.textContent.trim(), el = node.parentElement;
    if (!str || !el || ['SCRIPT', 'STYLE', 'OPTION'].includes(el.tagName) || el.closest('[hidden]') || !shown(el) || exempt(el)) continue;
    if (el.closest('.toast') && !(el.closest('.toast.on') && faded(el) > 0.99)) continue; // a toast fading in or out is not read
    const s = getComputedStyle(el), svg = !!el.closest('svg');
    const fg = parse(svg ? s.fill : s.color), bg = behind(el, true);
    if (!bg || fg[3] === 0) continue;
    const k = faded(el) * fg[3];
    let worst = Infinity, wf = null, wb = null;
    for (const b of bg) { const f = over([fg[0], fg[1], fg[2], k], b), r = ratio(f, b); if (r < worst) { worst = r; wf = f; wb = b; } }
    text.push({ r: worst, what: `「${str.slice(0, 18)}」 ${label(el)} ${wf.slice(0, 3).map(Math.round)} on ${wb.slice(0, 3).map(Math.round)}` });
  }
  const sel = 'button, select, textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file])';
  for (const el of document.querySelectorAll(sel)) {
    if (!shown(el) || el.disabled || exempt(el) || el.closest('.map, [hidden]')) continue;
    const style = getComputedStyle(el), own = parse(style.backgroundColor), around = behind(el, false);
    if (own[3] < 0.5 || !around) continue; // a flat button (no fill) has no outline to lose
    const name = `${label(el)} 「${(el.textContent || el.value || '').trim().slice(0, 12)}」`;
    fills.push({ r: Math.min(...around.map(b => ratio(over(own, b), b))), what: name });
    // what is typed into a field or chosen in a select: its colour against its own fill
    if (el.tagName !== 'BUTTON') { const fg = parse(style.color), solid = over(own, around[0]); text.push({ r: ratio(over(fg, solid), solid), what: `${name} (its own text)` }); }
  }
  text.sort((a, b) => a.r - b.r); fills.sort((a, b) => a.r - b.r);
  return {
    texts: text.length, controls: fills.length,
    lowText: text.filter(x => x.r < minText).slice(0, 5).map(x => `${x.r.toFixed(2)} ${x.what}`),
    lowFill: fills.filter(x => x.r < minFill).slice(0, 5).map(x => `${x.r.toFixed(2)} ${x.what}`),
    weakest: text[0] ? `${text[0].r.toFixed(2)} ${text[0].what}` : null, warn: text.filter(x => x.r >= minText && x.r < warnText).length,
  };
};
const contrastOf = (page, tag) => async name => {
  const r = await page.evaluate(CONTRAST, { minText: MIN_TEXT, warnText: WARN_TEXT, minFill: MIN_FILL });
  check(`${tag} ${name}: every text reads against its background (at least ${MIN_TEXT}:1)`, r.lowText.length === 0, `${r.texts} texts, weakest ${r.weakest}, ${r.warn} between ${MIN_TEXT} and ${WARN_TEXT}${r.lowText.length ? `; too low: ${r.lowText.join(' | ')}` : ''}`);
  check(`${tag} ${name}: every filled control differs from what it sits on (at least ${MIN_FILL}:1)`, r.lowFill.length === 0, `${r.controls} controls${r.lowFill.length ? `; no outline: ${r.lowFill.join(' | ')}` : ''}`);
};

/**
 * The five colour schemes, one page load each size (the full page, so the editor's game view and the replay are real): each button of 設定 → 配色 turns the page into that
 * scheme at once (no reload: a marker on `window` survives, the colours really change, the preference is stored, the button follows); in every scheme every tab, the map and
 * 匯入匯出 windows, the picker, the confirm dialog and the toast pass the page checks and the contrast checks, 訓練 and the editor with the map open are photographed
 * (`<size>-theme-<id>-train.png`, `…-editor-map.png`); the chosen scheme survives a reload and an unknown stored value falls back to 賽車. The install screen is
 * checked the same way in 輕量 (its state answer rewritten as in runInstall) with the scheme set the way prefs.ts sets it.
 */
async function runThemes(browser, [w, h], which) {
  const tag = `${w}x${h} themes`;
  const context = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await fakeUpstream(page, { account: 'test-user', password: 'test-pass-123' }); // the 上游帳號 card, enabled and saved, in every scheme (#11)
  const tabOf = id => page.locator(`.tab[data-page="${id}"]`);
  const dataset = () => page.evaluate(() => ({ attr: document.documentElement.dataset.theme ?? null, stored: JSON.parse(localStorage.getItem('tas:prefs') ?? '{}').theme ?? null, bg: getComputedStyle(document.body).backgroundColor, mark: window.__themeMark ?? null,
    on: document.querySelector('.seg button[data-setting="theme"].on')?.dataset.value ?? null }));
  try {
    await page.goto(`${web}/`); await pageReady(page);
    await page.evaluate(() => { window.__themeMark = 1; });
    const replayReady = () => page.evaluate(() => { const g = document.querySelector('.page[data-page="train"] iframe.game-frame')?.contentWindow?.__game; return !!g && g.cursor > 0; });
    await tabOf('train').click();
    await waitFor(replayReady, 240000, 500);
    await tabOf('settings').click(); await sleep(400);
    const start = await dataset();
    check(`${tag} the button row 配色 has the five schemes in order`, JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('.seg button[data-setting="theme"]')].map(b => `${b.dataset.value}:${b.textContent}`))) === JSON.stringify(THEME_LIST.map(([id, name]) => `${id}:${name}`)));
    check(`${tag} the default is 賽車`, start.attr === 'race' && start.on === 'race', JSON.stringify(start));

    const backgrounds = new Map();
    for (const [id, name] of THEME_LIST.filter(([id]) => which.includes(id))) {
      const t = `${tag} ${name}`, audit = auditOf(page, t), contrast = contrastOf(page, t);
      // ---- one click, at once: no reload, new colours, stored, the button follows
      await tabOf('settings').click(); await sleep(200);
      await page.locator(`.seg button[data-setting="theme"][data-value="${id}"]`).click();
      const now = await dataset();
      backgrounds.set(id, now.bg);
      check(`${t}: one click changes the page at once (no reload), stores it, the button follows`, now.attr === id && now.stored === id && now.on === id && now.mark === 1, JSON.stringify(now));
      await sleep(300);
      // ---- every tab
      for (const [tabId, label] of TABS) {
        await tabOf(tabId).click(); await sleep(600);
        await audit(`tab ${label}`); await contrast(`tab ${label}`);
        if (tabId === 'train') await page.screenshot({ path: path.join(out, `${tag.split(' ')[0]}-theme-${id}-train.png`) });
        if (tabId === 'settings') await page.screenshot({ path: path.join(out, `${tag.split(' ')[0]}-theme-${id}-settings.png`) });
        if (tabId === 'records') await page.screenshot({ path: path.join(out, `${tag.split(' ')[0]}-theme-${id}-records.png`) });
      }
      // ---- the editor's windows, the picker, the confirm dialog, the toast
      await tabOf('editor').click(); await sleep(500);
      await page.locator('.ed-br button[data-open="map"]').click(); await sleep(600);
      await audit('map window'); await contrast('map window');
      await page.screenshot({ path: path.join(out, `${tag.split(' ')[0]}-theme-${id}-editor-map.png`) });
      await page.keyboard.press('Escape'); await sleep(200);
      await page.locator('.ed-br button[data-open="io"]').click(); await sleep(300);
      await page.locator('.io-pane button:text-is("顯示目前按鍵")').click().catch(() => undefined);
      await audit('io window'); await contrast('io window');
      await page.locator('.ov[data-overlay="io"] .ov-close').click(); await sleep(200);
      await page.locator('.status .sb-kart').click(); await page.locator('.picker-grid').waitFor({ timeout: 5000 });
      await audit('picker'); await contrast('picker');
      await page.keyboard.press('Escape'); await sleep(200);
      await tabOf('editor').click();
      if (!(await page.locator('.ed-br .pick').count())) { await page.locator('.ed-br input[type=text]').fill('theme-check'); await page.locator('.ed-br button:text-is("新分支")').click(); await sleep(300); }
      await page.locator('.ed-br .pick').first().check(); await page.locator('.del-picked').click();
      await page.locator('.confirm').waitFor({ timeout: 5000 });
      await audit('confirm dialog'); await contrast('confirm dialog');
      await page.locator('.confirm .no').click(); await sleep(150);
      await page.locator('.ed-br button:text-is("全不選")').click().catch(() => undefined);
      await page.evaluate(() => window.__tas.store.setMessage('已存檔'));
      await page.locator('.toast.on').waitFor({ timeout: 3000 }); await sleep(400);
      await contrast('toast');
      await tabOf('train').click(); await sleep(300);
    }
    const distinct = new Set(backgrounds.values());
    check(`${tag} every scheme paints its own background`, distinct.size === backgrounds.size, [...backgrounds].map(([k, v]) => `${k} ${v}`).join(', '));

    // ---- the last scheme survives a reload (and shows on the first paint of the settings tab)
    const last = which.at(-1);
    await page.reload(); await pageReady(page);
    await tabOf('settings').click(); await sleep(300);
    const again = await dataset();
    check(`${tag} the chosen scheme (${last}) is still there after a reload`, again.attr === last && again.on === last && again.stored === last, JSON.stringify(again));
    await page.evaluate(() => localStorage.setItem('tas:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('tas:prefs')), theme: 'no-such-scheme' })));
    await page.reload(); await pageReady(page);
    check(`${tag} an unknown stored scheme falls back to 賽車`, (await dataset()).attr === 'race');
    check(`${tag} no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await context.close(); }

  // ---- the install screen in every scheme (輕量: no game view; the state answer is rewritten, nothing is installed)
  const lite = await liteContext(browser, w, h), p2 = await lite.newPage();
  const e2 = [];
  p2.on('pageerror', e => e2.push(e.message));
  let fake = null;
  await p2.route('**/api/train/state', async route => { const r = await route.fetch(), j = await r.json(); await route.fulfill({ response: r, json: fake ? { ...j, ...fake() } : j }); });
  try {
    await p2.goto(`${web}/`); await pageReady(p2);
    for (const [label, make] of [['idle', () => fakeInstall()], ['short', () => fakeInstall({ diskFree: 3e9, enough: false, missingBytes: 5.1e9 })], ['running', () => fakeInstall({ phase: 'running', current: { id: 'node', label: 'Node.js', note: '下載中', done: 1e7, total: 3.6e7 }, doneBytes: 1e9 }, 1)], ['failed', () => fakeInstall({ phase: 'failed', error: '下載到一半一直斷線。確認網路後再開一次工具。' }, 1)]]) {
      fake = () => ({ installed: false, install: make() });
      await waitFor(() => p2.evaluate(() => !!document.querySelector('.install') && !document.querySelector('.install').hidden), 20000, 300);
      await waitFor(() => p2.evaluate(s => document.querySelector('.inst-title')?.textContent === s, { idle: '準備訓練環境', short: '硬碟空間不夠', running: '正在準備', failed: '沒有成功' }[label]), 20000, 300);
      for (const [id, name] of THEME_LIST.filter(([id]) => which.includes(id))) {
        await p2.evaluate(t => { document.documentElement.dataset.theme = t; }, id); await sleep(150);
        const t = `${tag} ${name} install ${label}`;
        await auditOf(p2, t)('screen'); await contrastOf(p2, t)('screen');
        if (label === 'idle') await p2.screenshot({ path: path.join(out, `${tag.split(' ')[0]}-theme-${id}-install.png`) });
      }
    }
    check(`${tag} install screen: no page errors`, e2.length === 0, e2.slice(0, 3).join(' | '));
  } finally { await lite.close(); }
}

// ---------------------------------------------------------------- the layouts (#29 stage 3)
// [page, the row's label in 設定, the attribute on <html>, its layouts (the first listed is not the default: the default is marked), the tab that shows it]
const LAYOUT_PAGES = [
  { page: 'editor', label: '編輯器版面', attr: 'ed', tab: 'editor', tabName: '編輯器', fallback: 'three', list: [['wide', '大畫面'], ['three', '三欄'], ['lanes', '橫軌']] },
  { page: 'train', label: '訓練版面', attr: 'tr', tab: 'train', tabName: '訓練', fallback: 'tiles', list: [['replay', '大重播'], ['tiles', '數字磚']] },
  { page: 'records', label: '賽道紀錄版面', attr: 'rec', tab: 'records', tabName: '賽道紀錄', fallback: 'list', list: [['cards', '卡片'], ['list', '清單']] },
];
const layoutIds = opt('layouts', 'all') === 'all' ? null : opt('layouts', 'all').split(',');
const wanted = id => !layoutIds || layoutIds.includes(id);
const layoutState = page => page.evaluate(() => ({
  ed: document.documentElement.dataset.ed ?? null, tr: document.documentElement.dataset.tr ?? null, rec: document.documentElement.dataset.rec ?? null,
  stored: JSON.parse(localStorage.getItem('tas:prefs') ?? '{}').layout ?? null, mark: window.__layoutMark ?? null,
  on: Object.fromEntries(['editor', 'train', 'records'].map(p => [p, document.querySelector(`.seg button[data-setting="layout-${p}"].on`)?.dataset.value ?? null])),
}));
const rectOf = (page, sel) => page.evaluate(s => {
  const e = document.querySelector(s);
  if (!e) return null;
  const b = e.getBoundingClientRect(), st = getComputedStyle(e);
  return st.display === 'none' || st.visibility === 'hidden' || b.width === 0 ? null : { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
}, sel);

/** What each layout must still show or do, checked in the page that is in that layout now (the page checks and the screenshots are the caller's). */
async function layoutFacts(page, t, { page: which, id }, lite, facts) {
  if (which === 'train') {
    const blocks = Object.fromEntries(await Promise.all(['.tr-hero', '.tr-stats', '.tr-curve', '.tr-rw'].map(async s => [s, await rectOf(page, s)])));
    check(`${t}: the best, the numbers, the curve and the reward list are all shown`, Object.values(blocks).every(Boolean), Object.entries(blocks).filter(([, v]) => !v).map(([k]) => k).join(', '));
    const numbers = await page.evaluate(() => document.querySelectorAll('.tr-stats .st').length);
    check(`${t}: all thirteen numbers are there`, numbers === 13, `${numbers}`);
    const rows = await page.evaluate(() => document.querySelectorAll('.rw-row').length);
    check(`${t}: the reward list has its rows and 套用`, rows > 0 && !!(await rectOf(page, '.rw-apply')), `${rows} rows`);
    // each circled stretch is one tidy line: its text is whole (not cut) and the line is no taller than one line of text
    const lines = await page.evaluate(() => [...document.querySelectorAll('.rw-stretch-list > div')].map(e => ({ text: e.textContent, whole: e.scrollWidth <= e.clientWidth + 1, h: Math.round(e.getBoundingClientRect().height) })));
    if (lines.length) check(`${t}: every circled stretch is one whole line`, lines.every(l => l.whole && l.h <= 26), lines.map(l => `${l.text} ${l.h}px${l.whole ? '' : ' cut'}`).join(' | '));
    if (!lite) {
      const view = await rectOf(page, '.tr-replay .view16');
      check(`${t}: the replay is shown`, !!view && view.w >= 320, JSON.stringify(view));
      if (view) facts.replay[id] = view.w * view.h;
      const a = await page.evaluate(() => document.querySelector('.page[data-page="train"] iframe.game-frame')?.contentWindow?.__game?.cursor ?? null);
      const moved = await waitFor(async () => { const c = await page.evaluate(() => document.querySelector('.page[data-page="train"] iframe.game-frame')?.contentWindow?.__game?.cursor ?? null); return c !== null && c !== a; }, 2500, 100);
      check(`${t}: the replay moves`, !!moved, `frame ${a}`);
    } else check(`${t}: 輕量 has no replay box and the curve fills its place`, !(await rectOf(page, '.tr-replay')) && !!(await rectOf(page, '.tr-curve')));
  } else if (which === 'editor') {
    const six = ['.ed-view', '.ed-tl', '.ed-ctrl', '.ed-keys', '.ed-num', '.ed-br'];
    const r = Object.fromEntries(await Promise.all(six.map(async s => [s, await rectOf(page, s)])));
    check(`${t}: the six blocks are all shown`, Object.values(r).every(Boolean), Object.entries(r).filter(([, v]) => !v).map(([k]) => k).join(', '));
    if (!lite) { const v = await rectOf(page, '.ed-view .view16'); check(`${t}: the game view is at least 400x225`, !!v && v.w >= 400 && v.h >= 225, JSON.stringify(v)); if (v) facts.editor[id] = v.w * v.h; }
    if (id === 'wide') {
      const g = await page.evaluate(() => [...document.querySelectorAll('.ed-br .br-grp')].map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.height)]; }));
      check(`${t}: the three groups of saves and branches sit side by side in the band`, g.length === 3 && new Set(g.map(x => x[1])).size === 1 && g[0][0] < g[1][0] && g[1][0] < g[2][0], JSON.stringify(g));
      check(`${t}: the band sits under the transport and the timeline, the key table is the last column`, r['.ed-br'].y > r['.ed-tl'].y && r['.ed-keys'].x > r['.ed-view'].x + r['.ed-view'].w - 1, `br ${JSON.stringify(r['.ed-br'])}, keys ${JSON.stringify(r['.ed-keys'])}`);
    }
    if (id === 'lanes') {
      const lane = await page.evaluate(() => {
        const cells = k => [...document.querySelectorAll(`.kt-body .kt-c[data-k="${k}"]`)].map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; });
        const a = cells(0), b = cells(2), cur = document.querySelector('.kt-body .kt-row.cur .kt-f')?.getBoundingClientRect();
        const body = document.querySelector('.kt-body').getBoundingClientRect();
        return { n: a.length, sameY: new Set(a.map(c => c[1])).size, ys: [a[0]?.[1], b[0]?.[1]], w: a[0]?.[2], h: a[0]?.[3], curInside: !!cur && cur.x >= body.x - 1 && cur.right <= body.right + 1, heads: [...document.querySelectorAll('.kt-head > span')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.textContent).join(' ') };
      });
      check(`${t}: one lane per key, one column per frame (the same row for every frame of a key, different rows for different keys)`, lane.n >= 30 && lane.sameY === 1 && lane.ys[0] !== lane.ys[1] && lane.h >= 14, JSON.stringify(lane));
      check(`${t}: the lane names are 格 ← → ↑ ↓ 漂移 氮氣 充電 and the cursor's column is inside the lanes`, lane.heads === '格 ← → ↑ ↓ 漂移 氮氣 充電' && lane.curInside, JSON.stringify(lane));
      const tools = await page.evaluate(() => [...document.querySelectorAll('.kt-tools button')].map(e => ({ t: e.textContent, ok: e.getBoundingClientRect().height >= 30 })));
      check(`${t}: the four edit buttons are there and big enough to press`, tools.length === 4 && tools.every(b => b.ok), JSON.stringify(tools));
    } else {
      const rows = await page.evaluate(() => new Set([...document.querySelectorAll('.kt-body .kt-c[data-k="0"]')].map(e => Math.round(e.getBoundingClientRect().x))).size);
      check(`${t}: the key table is one row per frame (all rows start at the same x)`, rows === 1, `${rows} different x`);
    }
  } else {
    const cards = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.rc-row')].map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width)]; });
      const same = [...document.querySelectorAll('.rc-theme')].find(s => s.querySelectorAll('.rc-row').length >= 2);
      const two = same ? [...same.querySelectorAll('.rc-row')].slice(0, 2).map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y)]; }) : null;
      return { rows: rows.length, go: document.querySelectorAll('button.rc-go').length, arts: document.querySelectorAll('.rc-art').length, names: [...document.querySelectorAll('.rc-name')].filter(e => e.textContent.trim()).length, two, widest: Math.max(0, ...rows.map(r => r[2])) };
    });
    check(`${t}: every track row has its card, its name and the same buttons in every layout`, cards.rows > 0 && cards.arts === cards.rows && cards.names === cards.rows, JSON.stringify(cards));
    if (facts.records.rows !== undefined) check(`${t}: as many tracks and as many 接著練 and 開始練 buttons as the other layout`, facts.records.rows === cards.rows && facts.records.go === cards.go, `${cards.rows} rows ${cards.go} buttons, the other layout ${facts.records.rows} rows ${facts.records.go} buttons`);
    facts.records.rows = cards.rows; facts.records.go = cards.go;
    if (cards.two) {
      if (id === 'cards') check(`${t}: two tracks of a theme sit side by side`, cards.two[0][1] === cards.two[1][1] && cards.two[0][0] < cards.two[1][0], JSON.stringify(cards.two));
      else check(`${t}: a track is one row (the next one is under it)`, cards.two[0][0] === cards.two[1][0] && cards.two[0][1] < cards.two[1][1], JSON.stringify(cards.two));
    }
  }
}

/**
 * The layouts, one full page load per size: each button of 設定 → 編輯器版面 / 訓練版面 / 賽道紀錄版面 changes its page at once (no reload: a marker on `window` survives, the
 * attribute on <html> and the stored preference change, the button follows); in every layout of every page the page checks of the tab (nothing outside the window, no
 * horizontal scrollbar, no text under 15 px, no title, no parenthesis, no engineering word) and what the layout must still show or do (layoutFacts) pass, the editor's six
 * blocks keep their boxes through every click, and the page is photographed (`<size>-layout-<page>-<id>.png`). In 夜幕 every layout is checked again once (page checks, contrast,
 * `<size>-layout-night-<page>-<id>.png`). The three layouts that are not the default, chosen together, survive a reload; an unknown stored layout falls back to the default.
 * `--layouts a,b` narrows the layouts (ids: wide three lanes replay tiles cards list). Then the same pass in 輕量 (runLayoutsLite).
 */
async function runLayouts(browser, [w, h]) {
  const size = `${w}x${h}`, tag = `${size} layouts`;
  const context = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const tabOf = id => page.locator(`.tab[data-page="${id}"]`);
  const facts = { replay: {}, editor: {}, records: {} };
  const choose = async (p, id) => { await tabOf('settings').click(); await sleep(150); await page.locator(`.seg button[data-setting="layout-${p}"][data-value="${id}"]`).click(); };
  const pass = async (night) => {
    for (const L of LAYOUT_PAGES) for (const [id, name] of L.list.filter(([x]) => wanted(x))) {
      const t = `${tag}${night ? ' 夜幕' : ''} ${L.tabName} ${name}`, audit = auditOf(page, t);
      await choose(L.page, id);
      if (!night) {
        const now = await layoutState(page);
        check(`${t}: one click changes the page at once (no reload), stores it, the button follows`, now[L.attr] === id && now.stored?.[L.page] === id && now.on[L.page] === id && now.mark === 1, JSON.stringify(now));
      }
      await tabOf(L.tab).click(); await sleep(800);
      await audit(`tab ${L.tabName}`);
      if (night) await contrastOf(page, t)(`tab ${L.tabName}`);
      else await layoutFacts(page, t, { page: L.page, id }, false, facts);
      await page.screenshot({ path: path.join(out, `${size}-layout-${night ? 'night-' : ''}${L.page}-${id}.png`) });
      if (!night && L.page === 'editor') await clickThroughEditor(page, { tag: t, audit, shot: n => page.screenshot({ path: path.join(out, `${size}-layout-${L.page}-${id}-${n}.png`) }), settle: () => page.waitForFunction(() => window.__tas.state.busy === 0, null, { timeout: 60000, polling: 100 }).then(() => sleep(150)), tab: tabOf, picker: false });
    }
  };
  try {
    await page.goto(`${web}/`); await pageReady(page);
    await page.evaluate(() => { window.__layoutMark = 1; });
    const replayReady = () => page.evaluate(() => { const g = document.querySelector('.page[data-page="train"] iframe.game-frame')?.contentWindow?.__game; return !!g && g.cursor > 0; });
    await tabOf('train').click();
    await waitFor(replayReady, 240000, 500);
    await tabOf('settings').click(); await sleep(400);
    const labels = await page.evaluate(() => [...document.querySelectorAll('.set-row')].map(r => ({ label: r.querySelector('.set-label').textContent, buttons: [...r.querySelectorAll('.seg button')].map(b => `${b.dataset.value}:${b.textContent}`).join(' ') })));
    for (const L of LAYOUT_PAGES) {
      const row = labels.find(r => r.label === L.label);
      check(`${tag}: the row ${L.label} has ${L.list.map(x => x[1]).join(' ')} in order`, row?.buttons === L.list.map(([id, name]) => `${id}:${name}`).join(' '), row?.buttons ?? 'no such row');
    }
    const start = await layoutState(page);
    check(`${tag}: the defaults are 三欄, 數字磚 and 清單`, start.ed === 'three' && start.tr === 'tiles' && start.rec === 'list' && start.on.editor === 'three' && start.on.train === 'tiles' && start.on.records === 'list', JSON.stringify(start));
    await pass(false);
    if (facts.replay.replay && facts.replay.tiles) check(`${tag}: 大重播 shows the replay larger than 數字磚`, facts.replay.replay > facts.replay.tiles, `${facts.replay.replay} px² against ${facts.replay.tiles} px²`);
    else info(`${tag}: replay sizes of both layouts not measured (${JSON.stringify(facts.replay)})`);
    info(`${tag}: game view areas ${JSON.stringify(facts.editor)} px² (大畫面 / 三欄 / 橫軌)`);

    // ---- the three that are not the default, chosen together, survive a reload; an unknown stored value falls back to the default
    await choose('editor', 'lanes'); await choose('train', 'replay'); await choose('records', 'cards');
    await page.reload(); await pageReady(page);
    await tabOf('settings').click(); await sleep(300);
    const again = await layoutState(page);
    check(`${tag}: 橫軌, 大重播 and 卡片 are still there after a reload`, again.ed === 'lanes' && again.tr === 'replay' && again.rec === 'cards' && again.on.editor === 'lanes' && again.on.train === 'replay' && again.on.records === 'cards', JSON.stringify(again));
    await page.evaluate(() => localStorage.setItem('tas:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('tas:prefs')), layout: { editor: 'no-such', train: 3 } })));
    await page.reload(); await pageReady(page);
    const bad = await layoutState(page);
    check(`${tag}: an unknown or missing stored layout falls back to the default`, bad.ed === 'three' && bad.tr === 'tiles' && bad.rec === 'list', JSON.stringify(bad));

    // ---- 夜幕, every layout once
    await tabOf('settings').click(); await sleep(200);
    await page.locator('.seg button[data-setting="theme"][data-value="night"]').click();
    await pass(true);
    await tabOf('settings').click(); await sleep(200);
    await page.locator('.seg button[data-setting="theme"][data-value="race"]').click();
    check(`${tag}: no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await context.close(); }
}

/** The layouts in 輕量 (no game view anywhere): every layout of every page passes the page checks and what it must show, and the key table still edits in 橫軌. */
async function runLayoutsLite(browser, [w, h]) {
  const size = `${w}x${h}`, tag = `${size} layouts 輕量`;
  const context = await liteContext(browser, w, h);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const tabOf = id => page.locator(`.tab[data-page="${id}"]`);
  const facts = { replay: {}, editor: {}, records: {} };
  try {
    await page.goto(`${web}/`); await pageReady(page);
    for (const L of LAYOUT_PAGES) for (const [id, name] of L.list.filter(([x]) => wanted(x))) {
      const t = `${tag} ${L.tabName} ${name}`;
      await tabOf('settings').click(); await sleep(150);
      await page.locator(`.seg button[data-setting="layout-${L.page}"][data-value="${id}"]`).click();
      await tabOf(L.tab).click(); await sleep(600);
      await auditOf(page, t)(`tab ${L.tabName}`);
      await layoutFacts(page, t, { page: L.page, id }, true, facts);
      await page.screenshot({ path: path.join(out, `${size}-layout-lite-${L.page}-${id}.png`) });
      if (L.page === 'editor' && id === 'lanes') {
        const before = await page.evaluate(() => JSON.stringify(window.__tas.state.inputs));
        await page.locator('.kt-body .kt-c[data-k="2"]').nth(2).click();
        await page.waitForFunction(() => window.__tas.state.busy === 0, null, { timeout: 60000, polling: 100 });
        const after = await page.evaluate(() => JSON.stringify(window.__tas.state.inputs));
        check(`${t}: a click on a lane cell edits that key`, before !== after);
        await page.locator('.kt-body .kt-f').nth(5).click();
        const moved = await page.evaluate(() => window.__tas.state.cursor);
        check(`${t}: a click on a frame number moves the cursor`, moved > 0, `frame ${moved}`);
      }
    }
    check(`${tag}: no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await context.close(); }
}

/**
 * `--editor-only` (the overhead-map check of #35; `--themes` picks the schemes, `--sizes` the first size is used): for each scheme a fresh page on whichever track the server has open,
 * the editor's click-through (the picker left out) and the map window checked again with the contrast check. `--map-only` is the short form: 輕量 (no game view loads), just the map
 * window, audited, contrast-checked and photographed. The map photographs are `<size>-ed-<scheme>-editor-map.png`. Needs no training service.
 */
async function runEditor(browser, [w, h], which, mapOnly) {
  for (const id of which) {
    const tag = `${w}x${h}-ed-${id}`;
    const context = await browser.newContext({ viewport: { width: w, height: h } });
    await context.addInitScript(([theme, lite]) => { if (!localStorage.getItem('tas:prefs')) localStorage.setItem('tas:prefs', JSON.stringify({ theme, lite })); }, [id, mapOnly]);
    const page = await context.newPage();
    await fakeUpstream(page, { account: 'test-user', password: 'test-pass-123' }); // the upload button of 匯入匯出 is enabled with a saved account (#11)
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
      // the keys the server starts with need not finish the race on another track, so no finishFrame is waited for
      await page.goto(`${web}/`);
      await page.waitForFunction(() => window.__tasReady === true && window.__tas.state.busy === 0, null, { timeout: 300000, polling: 300 });
      const tab = tabId => page.locator(`.tab[data-page="${tabId}"]`);
      const audit = auditOf(page, tag), contrast = contrastOf(page, tag);
      const shot = name => page.screenshot({ path: path.join(out, `${tag}-${name}.png`) });
      const settle = () => page.waitForFunction(() => window.__tas.state.busy === 0, null, { timeout: 60000, polling: 100 }).then(() => sleep(150));
      const openMap = async () => { await page.locator('.ed-br button[data-open="map"]').click(); await sleep(600); };
      if (mapOnly) {
        await tab('editor').click(); await sleep(500);
        await openMap();
        await audit('map window'); await shot('editor-map');
      } else {
        await clickThroughEditor(page, { tag, audit, shot, settle, tab, picker: false });
        await openMap();
      }
      await contrast('map window');
      check(`${tag}: no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
    } finally { await context.close(); }
  }
}

/**
 * The dots behind the progress curve (#40; 輕量, the training tab, the state answer rewritten: no training is touched). The service sends `races` per branch
 * ([trained seconds, race seconds] of every finished test race); the curve draws them as dots behind the best line. Checked here:
 *   - two branches (the shown one and a fork): 「全部」 paints the dots of both in their own colours (sampled from a screenshot: the pixel at a dot's centre has moved from the
 *     card's colour towards the branch colour by about the dot's opacity), the picked branch paints its own only, the best line is still drawn with all its points, a race ten times
 *     slower than the rest is not drawn and does not flatten the axis (the dots fill most of the plot's height), better times stay at the top;
 *   - in every colour scheme (`--themes`): the dots are visible, and the page checks and the contrast checks of the tab still pass;
 *   - five branches of 1000 dots (the wire's cap, 5000 dots): repainting through the branch menu takes a measured time, reported and held under one frame (16.7 ms of script and layout).
 * Screenshots: `<size>-curve-<scheme>.png` in --out.
 */
async function runCurve(browser, [w, h], schemes) {
  const tag = `${w}x${h} curve`;
  const context = await liteContext(browser, w, h);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const lt = (name, ok, detail) => check(`${tag} ${name}`, ok, detail);
  let make = null, active = null;
  await page.route('**/api/train/state', async route => {
    const r = await route.fetch(), j = await r.json();
    if (j.active) { active = j.active; if (make) j.active = { ...j.active, curves: make(j.active) }; }
    await route.fulfill({ response: r, json: j });
  });
  let seed = 7;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  /** n races between t0 and t1 seconds of training, around `level` seconds with a spread, getting `gain` seconds faster over the span. */
  const races = (n, t0, t1, level, spread, gain) => Array.from({ length: n }, (_, i) => { const t = t0 + (t1 - t0) * (i + rnd()) / n; return [Math.round(t), +(level - gain * (t - t0) / (t1 - t0) + spread * (rnd() + rnd() - 1)).toFixed(2)]; });
  const other = a => `b${(parseInt(a.branch.slice(1), 10) || 1) + 1}`;
  const two = (outliers = 0) => a => [
    { branch: a.branch, name: a.branchName ?? '主線', parent: null, forkedAtSeconds: 0, points: [[900, 140.2], [3600, 129.5], [9000, 122.6], [14400, 119.8]],
      races: [...races(300, 900, 14400, 128, 5, 8), ...Array.from({ length: outliers }, (_, i) => [2000 + i * 900, 1250 + i])] },
    { branch: other(a), name: '分支', parent: a.branch, forkedAtSeconds: 9000, points: [[9600, 123.1], [13000, 118.9], [17000, 117.4]], races: races(200, 9000, 17000, 124, 4, 6) },
  ];
  const plot = () => page.evaluate(() => {
    const svg = document.querySelector('.tr-curve svg'), b = svg.getBoundingClientRect();
    const read = d => [...d.matchAll(/M([\d.-]+) ([\d.-]+)h0/g)].map(m => [+m[1], +m[2]]);
    return {
      box: [b.left, b.top, b.width, b.height], card: getComputedStyle(document.querySelector('.tr-curve')).backgroundColor,
      dots: [...svg.querySelectorAll('.tr-races')].map(p => ({ branch: p.dataset.branch, color: p.getAttribute('stroke'), count: +p.dataset.count, points: read(p.getAttribute('d')), opacity: getComputedStyle(p).strokeOpacity, width: getComputedStyle(p).strokeWidth })),
      lines: [...svg.querySelectorAll('.tr-line-path')].map(p => ({ branch: p.dataset.branch, points: p.getAttribute('points').split(' ').map(s => s.split(',').map(Number)) })),
      select: [...document.querySelectorAll('.curve-pick option')].map(o => o.value),
    };
  });
  /** Pixel at (x, y) of the page now, from a screenshot decoded in the page. */
  const pixelsAt = async spots => {
    const png = (await page.screenshot()).toString('base64');
    return page.evaluate(async ({ png, spots }) => {
      const img = new Image(); img.src = `data:image/png;base64,${png}`; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0);
      return spots.map(([x, y]) => [...g.getImageData(Math.round(x), Math.round(y), 1, 1).data].slice(0, 3));
    }, { png, spots });
  };
  const rgb = css => page.evaluate(c => { const g = document.createElement('canvas').getContext('2d'); g.fillStyle = '#000'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3); }, css);
  /** How far the pixels at some isolated dots of a branch have moved from the card's colour towards the branch colour (1 = all the way): the median over up to 30 dots. */
  const leanOnce = async (info, group) => {
    const [bx, by] = info.box, away = (p, list, r) => list.every(q => Math.hypot(p[0] - q[0], p[1] - q[1]) > r);
    const polyline = info.lines.flatMap(l => l.points);
    const lineDist = p => Math.min(...info.lines.flatMap(l => l.points.slice(1).map((q, i) => { const a = l.points[i], dx = q[0] - a[0], dy = q[1] - a[1], k = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(p[0] - a[0] - k * dx, p[1] - a[1] - k * dy); })), Infinity);
    const everyDot = info.dots.flatMap(d => d.points);
    const chosen = group.points.filter(p => p[0] > 70 && p[1] > 8 && lineDist(p) > 9 && away(p, everyDot.filter(q => q !== p), 7)).slice(0, 30);
    if (!chosen.length) return null;
    const px = await pixelsAt(chosen.map(p => [bx + p[0], by + p[1]]));
    const bg = await rgb(info.card), fg = await rgb(group.color);
    const axis = fg.map((v, i) => v - bg[i]), norm = axis.reduce((s, v) => s + v * v, 0);
    const shifts = px.map(c => c.reduce((s, v, i) => s + (v - bg[i]) * axis[i], 0) / norm).sort((a, b) => a - b);
    return { median: shifts[Math.floor(shifts.length / 2)], n: shifts.length, polyline: polyline.length };
  };
  /** leanOnce, again up to three times after a short wait while the first picture shows no dot yet (the SVG may not be painted when the screenshot is taken). */
  const lean = async (info, group) => {
    let seen = await leanOnce(info, group);
    for (let i = 0; i < 3 && seen && seen.median < 0.05; i++) { await sleep(500); info = await plot(); group = info.dots.find(d => d.branch === group.branch) ?? group; seen = await leanOnce(info, group); }
    return seen;
  };
  try {
    // ---- two branches, one dot far off the rest
    make = two(1);
    await page.goto(`${web}/`); await pageReady(page);
    await page.locator('.tab[data-page="train"]').click();
    await waitFor(async () => (await plot()).dots.length > 0, 30000, 300);
    let info = await plot();
    const mine = info.dots.find(d => d.branch === active.branch), fork = info.dots.find(d => d.branch !== active.branch);
    lt('the shown branch draws its dots, the one race ten times slower is left out', info.dots.length === 1 && !!mine && mine.count === 300, JSON.stringify(info.dots.map(d => [d.branch, d.count])));
    lt('the line of best times is drawn with all its points', info.lines.length === 1 && info.lines[0].branch === active.branch && info.lines[0].points.length === 4, JSON.stringify(info.lines.map(l => [l.branch, l.points.length])));
    lt('the dots are small, see-through and not outlined', !!mine && +mine.opacity < 0.5 && parseFloat(mine.width) >= 3 && parseFloat(mine.width) <= 7, mine ? `${mine.opacity} ${mine.width}` : '');
    const ys = (mine?.points ?? []).map(p => p[1]), plotHeight = info.box[3] - 10 - 32;
    lt('the axis is not flattened by the slow race: the dots fill most of the height', ys.length > 0 && (Math.max(...ys) - Math.min(...ys)) / plotHeight > 0.5, `${((Math.max(...ys) - Math.min(...ys)) / plotHeight).toFixed(2)} of the height`);
    const lineTop = Math.min(...info.lines[0].points.map(p => p[1]));
    lt('better times are at the top: the best point is higher than the median dot', lineTop < [...ys].sort((a, b) => a - b)[Math.floor(ys.length / 2)], `line top ${lineTop.toFixed(0)}`);
    let seen = mine && await lean(info, mine);
    lt('the dots are painted in the branch colour (the pixel at a dot moved from the card colour towards it)', !!seen && seen.median > 0.12 && seen.median < 0.6, seen ? `median ${seen.median.toFixed(2)} over ${seen.n} dots` : 'no isolated dot to sample');
    await page.selectOption('.curve-pick', 'all');
    info = await plot();
    lt('「全部」 draws the dots of both branches, each in its own colour', info.dots.length === 2 && info.dots[0].color !== info.dots[1].color && info.dots.find(d => d.branch !== active.branch)?.count === 200 && info.lines.length === 2, JSON.stringify(info.dots.map(d => [d.branch, d.count, d.color])));
    const second = info.dots.find(d => d.branch !== active.branch);
    seen = second && await lean(info, second);
    lt('「全部」: the second branch is painted too', !!seen && seen.median > 0.12 && seen.median < 0.6, seen ? `median ${seen.median.toFixed(2)} over ${seen.n} dots` : 'no isolated dot to sample');
    await page.selectOption('.curve-pick', other(active));
    info = await plot();
    lt('one picked branch draws its own dots only', info.dots.length === 1 && info.dots[0].branch === other(active) && info.dots[0].count >= 170 && info.dots[0].count <= 200 && info.lines.length === 1, JSON.stringify(info.dots.map(d => [d.branch, d.count])));
    await page.selectOption('.curve-pick', 'all');

    // ---- every colour scheme: the dots show, the page checks pass
    const audit = auditOf(page, tag), contrast = contrastOf(page, tag);
    for (const id of schemes) {
      await page.evaluate(scheme => { document.documentElement.dataset.theme = scheme; }, id);
      await sleep(200);
      info = await plot();
      const a = info.dots.find(d => d.branch === active.branch), b = info.dots.find(d => d.branch !== active.branch);
      const shifts = [a && await lean(info, a), b && await lean(info, b)];
      lt(`${id}: the dots of both branches are visible against the card`, shifts.every(s => s && s.median > 0.1 && s.median < 0.65), shifts.map(s => s ? s.median.toFixed(2) : 'none').join(' '));
      await audit(id); await contrast(id);
      await page.screenshot({ path: path.join(out, `${w}x${h}-curve-${id}.png`) });
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'race'; });

    // ---- a tight line with a few races ten times slower: the axis stays on the line and the dots
    make = a => [{ branch: a.branch, name: a.branchName ?? '主線', parent: null, forkedAtSeconds: 0, points: [[600, 125.2], [14400, 116.4]], races: [...races(300, 600, 14400, 124, 6, 8), [3000, 1250], [6000, 1251], [9000, 1252]] }];
    await page.reload(); await pageReady(page);
    await page.locator('.tab[data-page="train"]').click();
    await waitFor(async () => (await plot()).dots.length > 0, 30000, 300);
    info = await plot();
    const tight = info.dots[0]?.points.map(p => p[1]) ?? [];
    lt('three races ten times slower neither show nor flatten the axis (the slowest tenth of the dots is left out too)', info.dots[0]?.count >= 250 && info.dots[0]?.count <= 290 &&(Math.max(...tight) - Math.min(...tight)) / (info.box[3] - 42) > 0.5, `${info.dots[0]?.count} dots, ${((Math.max(...tight) - Math.min(...tight)) / (info.box[3] - 42)).toFixed(2)} of the height`);

    // ---- 5000 dots: five branches of the wire's cap
    make = a => Array.from({ length: 5 }, (_, i) => ({ branch: i === 0 ? a.branch : `b${900 + i}`, name: `分支 ${i}`, parent: i ? a.branch : null, forkedAtSeconds: i * 3000,
      points: [[i * 3000 + 600, 130 - i], [i * 3000 + 12000, 118 - i]], races: races(1000, i * 3000 + 300, i * 3000 + 13000, 126 - i, 6, 8) }));
    await page.reload(); await pageReady(page);
    await page.locator('.tab[data-page="train"]').click();
    await waitFor(async () => (await plot()).dots.length > 0, 30000, 300);
    await page.selectOption('.curve-pick', 'all');
    info = await plot();
    lt('5000 dots from five branches are drawn: one element per branch', info.dots.length === 5 && info.dots.reduce((s, d) => s + d.count, 0) >= 4000, JSON.stringify(info.dots.map(d => d.count)));
    const times = await page.evaluate(async () => {
      const pick = document.querySelector('.curve-pick'), sync = [], frame = [];
      const toggle = v => { pick.value = v; pick.dispatchEvent(new Event('change')); };
      for (let i = 0; i < 24; i++) {
        const t0 = performance.now();
        toggle(i % 2 ? 'all' : pick.options[1].value);
        document.querySelector('.tr-curve svg').getBoundingClientRect(); // layout now
        sync.push(performance.now() - t0);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        frame.push(performance.now() - t0);
      }
      toggle('all');
      const med = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
      return { sync: med(sync), syncMax: Math.max(...sync), frame: med(frame) };
    });
    lt('a repaint of 5000 dots stays under one frame of script and layout', times.sync < 16.7, `script and layout median ${times.sync.toFixed(1)} ms (worst ${times.syncMax.toFixed(1)}), to the second frame after it ${times.frame.toFixed(1)} ms`);
    lt('no page error', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await context.close(); }
}

/** One size: the smoke branch holds a slower race while the page runs, and the original is put back afterwards. */
async function run(browser, size) {
  const smoke = prepareSmoke();
  try { await runPage(browser, size, smoke); } finally { restoreSmoke(); }
}

fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  // a part runs unless it is switched off (--no-<part>) or another part was asked for alone (--<part>-only); the full page checks are the part that no flag names
  const alone = ['lite', 'cards', 'records', 'settings', 'install', 'themes', 'layouts', 'curve', 'editor'].find(p => args.includes(`--${p}-only`));
  const want = part => (alone ? alone === part : !args.includes(`--no-${part}`));
  if (alone === 'editor') await runEditor(browser, sizes[0], themeIds, args.includes('--map-only'));
  if (!alone) for (const size of sizes) await run(browser, size);
  if (want('themes')) await runThemes(browser, sizes[0], themeIds);
  if (want('layouts')) for (const size of sizes) { await runLayouts(browser, size); await runLayoutsLite(browser, size); }
  if (want('lite')) for (const [i, size] of sizes.entries()) await runLite(browser, size, i === 0);
  if (want('cards')) for (const size of sizes) await runCards(browser, size);
  if (want('records')) for (const size of sizes) await runRecords(browser, size);
  if (want('settings')) for (const size of sizes) await runSettings(browser, size);
  if (want('install')) for (const size of sizes) await runInstall(browser, size);
  if (want('curve')) await runCurve(browser, sizes[0], themeIds);
} finally { await browser.close(); }
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
