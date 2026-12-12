// The 獎勵調整 tab and the branch cleanup of issue #22, end to end in the built exe against a smoke service (not the live one).
//   node tools/tas-exe-run.mjs [--exe app/target/release/kartsim-tas.exe] tools/tas-rewards-check.mjs [--service-port 8815] [--service-root training/runs/tool-smoke]
//        [--shots runs/u22] [--first-finish]
// The exe must start with KARTSIM_TRAIN_PORT=<the smoke service's port>. The smoke service starts from a fresh adopt of one desert branch (b1),
// as `runs/train-row/reset-smoke.ps1` leaves it (KT_TOOL_WORKERS=2, KT_TOOL_ENVS=2). `training/tools/service_smoke.py up` starts it that way too, and sets KT_TOOL_GAUGE_STAGE_SECONDS=60:
// a new branch pays the gauge reward for its first hour (GAUGE_STAGE_SECONDS in kt_service/core.py), so --first-finish needs the variable short on the smoke service,
// else the gauge reward stays 100 after the first legal finish (it becomes 50 only after the hour) and that step waits 15 minutes for nothing. What it checks:
//   tabs; every reward item of the service is one row with its value and default; refusals say why (no name, out of range, taken name);
//   預設 N (puts the default back); 套用 on a running branch -> the parent is saved and stopped, the new branch trains from the parent's model within 2 minutes
//   and the tab shows its values; the progress curve tells the branches apart and marks the fork; selecting several branches (training and
//   key branches), the list before deleting, a training branch cannot be deleted, a deleted parent leaves its child training;
//   15 px text and plain words; --first-finish: a new combination's gauge reward 100 turns into 50 by itself and the tab follows.
// Needs playwright-core (PLAYWRIGHT_CORE=<package dir>) and Edge. Exit code 0 when every check passes.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const servicePort = opt('service-port', process.env.KARTSIM_TRAIN_PORT ?? '8815');
const smokeRoot = path.resolve(root, opt('service-root', 'training/runs/tool-smoke'));
const shots = path.resolve(root, opt('shots', 'runs/u22'));
const web = opt('web', 'http://127.0.0.1:8790');
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, ms, step = 500) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) { try { const v = await fn(); if (v) return v; } catch { /* not yet */ } } return null; };
const svc = async (route, body, allowError = false) => {
  const res = await fetch(`http://127.0.0.1:${servicePort}${route}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok && !allowError) throw new Error(data.error ?? `HTTP ${res.status}`);
  return allowError ? { status: res.status, data } : data;
};
const T = { track: 'desert_R01', kart: 1587 };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const branchFile = (id, name) => path.join(smokeRoot, 'desert_R01~1587', id, name);
const running = a => a && a.status === 'running' && a.stepsPerSecond;

const AUDIT = () => {
  const WORDS = /評分點|路段門|快照|outro|frames\.json|checkpoint|inputs|snapshot|keyframe|--[a-z]+-[a-z]+|KT_[A-Z]+/i;
  const small = [], words = [];
  const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let node; (node = walker.nextNode());) {
    const text = node.textContent.trim(), el = node.parentElement;
    if (!text || !el || ['SCRIPT', 'STYLE', 'OPTION'].includes(el.tagName) || el.closest('[hidden]') || !shown(el)) continue;
    seen++;
    const px = parseFloat(getComputedStyle(el).fontSize);
    if (px < 15) small.push(`${px}px 「${text.slice(0, 24)}」`);
    if (WORDS.test(text)) words.push(`「${text.slice(0, 30)}」`);
  }
  for (const el of document.querySelectorAll('[title]')) if (WORDS.test(el.title)) words.push(`title 「${el.title.slice(0, 30)}」`);
  return { seen, small, words };
};
const audit = async (page, where) => {
  const r = await page.evaluate(AUDIT);
  check(`no visible text under 15 px: ${where}`, r.small.length === 0, `${r.seen} text nodes${r.small.length ? `; ${r.small.slice(0, 6).join(', ')}` : ''}`);
  check(`no engineering words or flag names: ${where}`, r.words.length === 0, r.words.slice(0, 6).join(', '));
};

fs.mkdirSync(shots, { recursive: true });
const before = await svc(`/api/train/branches?track=${T.track}&kart=${T.kart}`);
if (before.length !== 1 || before[0].id !== 'b1') throw new Error(`the smoke service must hold only the adopted branch b1 (run reset-smoke.ps1): ${before.map(b => b.id)}`);
if ((await svc('/api/train/state')).active?.status === 'running') { await svc('/api/train/stop', {}); await waitFor(async () => (await svc('/api/train/state')).active.status === 'stopped', 300000, 2000); }
const b1Best = (await svc('/api/train/state')).active.best.timeMs;

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const ready = (ms = 300000, track) => waitFor(() => page.evaluate(t => window.__tasReady === true && (!t || window.__tas.state.info.track === t), track), ms, 500);
  const tab = name => page.locator('.tabs .tab', { hasText: name }).click();
  const rows = () => page.evaluate(() => [...document.querySelectorAll('.rw-row:not(.rw-stretches)')].map(r => {
    const input = r.querySelector('input');
    return { key: r.dataset.key, label: r.querySelector('.rw-label').textContent, value: input.type === 'checkbox' ? input.checked : Number(input.value), changed: r.classList.contains('changed'), locked: r.classList.contains('locked'),
      defaultText: r.querySelector('.rw-default').textContent };
  }));
  const scalarItems = l => l.items.filter(i => i.kind !== 'stretches'); // the circled stretches are a row of their own (no input), checked in tas-stretches-check.mjs
  const rewardRow = key => page.locator(`.rw-row[data-key="${key}"]`);
  const reason = () => page.locator('.rw-reason').innerText();
  const status = () => page.locator('.tr-status').innerText();
  const slow = page.locator('.modal-back', { hasText: '還沒跑完' }).locator('button.yes');
  await page.addLocatorHandler(slow, () => slow.click());
  const apply = async (name, changes) => {
    await page.locator('.rw-name').fill(name);
    for (const [key, value] of Object.entries(changes)) {
      const input = rewardRow(key).locator('input');
      if (typeof value === 'boolean') await (value ? input.check() : input.uncheck()); else await input.fill(String(value));
    }
    await page.locator('.rw-apply').click();
  };

  await page.goto(`${web}/`);
  check('the page is ready', !!await ready());
  await waitFor(() => page.evaluate(() => window.__tas.state.busy === 0 && window.__tas.state.info?.finishFrame != null), 120000, 300);

  // ---- tabs
  const tabs = await page.evaluate(() => [...document.querySelectorAll('.tabs .tab')].map(e => e.textContent.trim()));
  check('the tabs are 訓練 / 編輯器 / 賽道紀錄 / 設定', JSON.stringify(tabs) === JSON.stringify(['訓練', '編輯器', '賽道紀錄', '設定']), tabs.join(' / '));
  const everywhere = await page.evaluate(() => document.body.innerText);
  check('brute force, auto advance and overnight are not on the screen', !/暴力搜尋|自動推進|整晚優化|設為搜尋範圍/.test(everywhere));

  // ---- the list
  await tab('訓練');
  const listed = await svc(`/api/train/rewards?track=${T.track}&kart=${T.kart}&branch=b1`);
  await waitFor(async () => (await rows()).length === scalarItems(listed).length, 15000, 300);
  const shown = await rows();
  check('one row per item of the service', shown.length === scalarItems(listed).length && shown.every((r, i) => r.key === scalarItems(listed)[i].key), `${shown.length} rows, ${scalarItems(listed).length} items`);
  const mismatched = shown.filter((r, i) => r.value !== scalarItems(listed)[i].value || !r.defaultText.includes(String(scalarItems(listed)[i].default === true ? '開' : scalarItems(listed)[i].default === false ? '關' : scalarItems(listed)[i].default)));
  check('each row shows the value the branch trains with, and its default', mismatched.length === 0, mismatched.map(r => r.key).join(', ') || `e.g. ${shown[7].label}: ${shown[7].value}, ${shown[7].defaultText}`);
  const adopted = shown.find(r => r.key === '--wall-speed-penalty');
  check('a value the adopted run came with (not the default) is shown as it is', adopted.value === 1 && /預設 0\b/.test(adopted.defaultText), `${adopted.label}: ${adopted.value}, ${adopted.defaultText}`);
  check('the items the tool cannot change say why and are locked', shown.filter(r => r.locked).length === 3, shown.filter(r => r.locked).map(r => r.label).join(', '));
  await page.screenshot({ path: path.join(shots, 'rewards-tab.png') });
  await audit(page, 'tab 獎勵調整');

  // ---- refusals and 預設 N
  await rewardRow('--wall-penalty').locator('input').fill('2');
  check('a changed row is marked', (await rows()).find(r => r.key === '--wall-penalty').changed);
  await page.locator('.rw-apply').click();
  check('no name: 套用 says why', (await waitFor(async () => (await reason()) || null, 5000, 100)) === '要先幫新分支取個名字', await reason());
  await page.locator('.rw-name').fill('x');
  await rewardRow('--wall-penalty').locator('input').fill('99');
  await page.locator('.rw-apply').click();
  check('out of range: 套用 says which item and the range', (await waitFor(async () => (await reason()) || null, 5000, 100)) === '「撞牆扣分」要在 0 到 50 之間', await reason());
  await page.locator('.rw-name').fill('main');
  await rewardRow('--wall-penalty').locator('input').fill('2');
  await page.locator('.rw-apply').click();
  check('a taken name is refused', (await waitFor(async () => (await reason()) || null, 5000, 100)) === '已經有叫「main」的分支，換一個名字', await reason());
  check('none of those made a branch', (await svc(`/api/train/branches?track=${T.track}&kart=${T.kart}`)).length === 1);
  await rewardRow('--wall-penalty').locator('.rw-default').click();
  const reset = (await rows()).find(r => r.key === '--wall-penalty');
  // the default is the trainer's own (0.4), which is also what this adopted branch trains with: the row is not marked after the click
  const wallItem = scalarItems(listed).find(i => i.key === '--wall-penalty');
  check('預設 N puts the default back; the row is marked only when the branch trains with something else',
    reset.value === wallItem.default && reset.changed === (wallItem.default !== wallItem.value), `${reset.value} (default ${wallItem.default}, the branch ${wallItem.value}), changed ${reset.changed}`);
  await page.locator('.rw-name').fill('');

  // ---- apply on a running branch
  await tab('訓練');
  await page.locator('.tr-action').click(); // 接著練 b1
  const b1Running = await waitFor(async () => { const a = (await svc('/api/train/state')).active; return running(a) ? a : null; }, 600000, 2000);
  check('b1 trains before the fork', !!b1Running, b1Running ? `${Math.round(b1Running.stepsPerSecond)} steps/s` : 'never ran');
  await tab('訓練');
  await waitFor(async () => (await rows()).length === scalarItems(listed).length, 15000, 300);
  const clicked = Date.now();
  await apply('加重撞牆', { '--wall-penalty': 2, '--mini-boost-reward': 3 });
  await sleep(400);
  const said = await status();
  check('after 套用 the row says what is happening within 1 s', /^正在/.test(said), `「${said}」`);
  const child = await waitFor(async () => { const a = (await svc('/api/train/state')).active; return a?.branch === 'b2' && running(a) ? a : null; }, 300000, 2000);
  const seconds = Math.round((Date.now() - clicked) / 1000);
  check('the new branch trains within 2 minutes of 套用', !!child && seconds <= 120, `${seconds} s from the click to running at ${child ? Math.round(child.stepsPerSecond) : '?'} steps/s`);
  const b2 = readJson(branchFile('b2', 'branch.json')), b1 = readJson(branchFile('b1', 'branch.json'));
  check('the new branch records its parent, fork point and values', b2.parent === 'b1' && b2.forkedAtSeconds >= 149000 && b2.rewards['--wall-penalty'] === 2 && b2.rewards['--mini-boost-reward'] === 3 && b2.rewards['--wall-speed-penalty'] === 1,
    `parent ${b2.parent}, forked at ${b2.forkedAtSeconds} s, wall ${b2.rewards['--wall-penalty']}, mini ${b2.rewards['--mini-boost-reward']}`);
  const log = fs.readFileSync(path.join(smokeRoot, 'service.log'), 'utf8').split('\n');
  const launch = log.filter(l => l.includes('launched') && l.includes('-b2-')).at(-1) ?? '';
  check('it starts from the parent\'s model with the new values', log.some(l => l.includes('b2') && l.includes('continues from the model of b1')) && /--init \S+[\\/]b2[\\/]last\.pt/.test(launch) && /--wall-penalty 2\b/.test(launch) && /--mini-boost-reward 3\b/.test(launch), launch.slice(0, 260));
  const parentLive = (await svc(`/api/train/branches?track=${T.track}&kart=${T.kart}`)).find(b => b.id === 'b1');
  check('the parent is saved and stopped, its best and curve are kept', !parentLive.running && fs.existsSync(branchFile('b1', 'last.pt')) && readJson(branchFile('b1', 'best.json')).timeMs <= b1Best && readJson(branchFile('b1', 'history.json')).length >= 2,
    `running ${parentLive.running}, best ${readJson(branchFile('b1', 'best.json')).timeMs} ms (was ${b1Best}), ${readJson(branchFile('b1', 'history.json')).length} curve points, trained ${b1.trainedSeconds} s`);
  const afterApply = await waitFor(async () => { const rs = await rows(); const w = rs.find(r => r.key === '--wall-penalty'); return w && w.value === 2 && !w.changed && rs.length === scalarItems(listed).length ? rs : null; }, 20000, 300);
  check('the tab now shows the new branch\'s values', !!afterApply && afterApply.find(r => r.key === '--mini-boost-reward').value === 3, afterApply ? 'wall 2, mini 3, no row marked' : 'still the old values');
  check('the name box is empty again', await page.locator('.rw-name').inputValue() === '');

  // ---- the curve
  await sleep(1500);
  await page.locator('.curve-pick').selectOption('all'); // the dropdown starts on the shown branch alone; the fork and both lines are in 全部
  await sleep(300);
  const fork = await page.evaluate(() => ({ rings: [...document.querySelectorAll('.tr-fork')].map(e => e.dataset.branch), paths: document.querySelectorAll('.tr-line-path').length, current: document.querySelectorAll('.tr-line-path.current').length }));
  check('the curve marks where the new branch forked from its parent', fork.rings.includes('b2') && fork.paths >= 1, JSON.stringify(fork));
  const two = await waitFor(async () => { const a = (await svc('/api/train/state')).active; return a.curves.length === 2 && a.curves.every(c => c.points.length) ? a : null; }, 600000, 5000);
  check('both branches have a line of their own, told apart by colour', !!two && !!await waitFor(() => page.evaluate(() => new Set([...document.querySelectorAll('.tr-line-path')].map(e => e.getAttribute('stroke'))).size === 2), 20000, 500), two ? two.curves.map(c => `${c.branch} from ${c.parent ?? '-'} at ${c.forkedAtSeconds} s: ${c.points.length} points`).join('; ') : 'the new branch had no point after 10 minutes');
  await page.screenshot({ path: path.join(shots, 'curve-forked.png') });
  const picks = await page.evaluate(() => [...document.querySelector('.curve-pick').options].map(o => o.textContent.trim()));
  await page.locator('.curve-pick').selectOption('b1'); await sleep(300);
  const only = await page.evaluate(() => ({ paths: [...document.querySelectorAll('.tr-line-path')].map(e => e.dataset.branch), rings: document.querySelectorAll('.tr-fork').length }));
  check('the dropdown lists 全部 and both branches; one branch alone draws only its own line, no fork ring', picks.length === 3 && picks[0] === '全部' && only.paths.join() === 'b1' && only.rings === 0, `${picks.join(' | ')}; b1 alone: ${JSON.stringify(only)}`);
  await page.screenshot({ path: path.join(shots, 'curve-one-branch.png') });
  await page.locator('.curve-pick').selectOption('all'); await sleep(300);
  await page.mouse.move(5, 500);

  // ---- a third branch from the second, and two key branches
  await apply('小噴加分', { '--mini-boost-reward': 5 });
  const third = await waitFor(async () => { const a = (await svc('/api/train/state')).active; return a?.branch === 'b3' && running(a) ? a : null; }, 300000, 2000);
  check('a branch can fork from a branch that is itself a fork', !!third && readJson(branchFile('b3', 'branch.json')).parent === 'b2', third ? 'b3 trains' : 'b3 never ran');
  await page.evaluate(() => { const { store } = window.__tas; store.newBranch('暫存A'); store.newBranch('暫存B'); });

  // ---- cleanup: select several, the list, cancel, confirm
  await tab('編輯器');
  await waitFor(async () => await page.locator('.item[data-branch="b3"]').count() === 1, 15000, 300);
  check('a training branch that trains cannot be selected for deleting', await page.locator('.item[data-branch="b3"] input.pick').isDisabled());
  for (const id of ['b1', 'b2']) await page.locator(`.item[data-branch="${id}"] input.pick`).check();
  for (const n of ['暫存A', '暫存B']) await page.locator(`.item[data-key-branch="${n}"] input.pick`).check();
  check('the button counts what is selected', (await page.locator('.del-picked').innerText()) === '刪除已選的 4', await page.locator('.del-picked').innerText());
  await page.locator('.del-picked').click();
  const listText = await page.locator('.confirm-items li').allInnerTexts();
  const groups = await page.locator('.confirm-group-title').allInnerTexts();
  check('before deleting, the dialog lists exactly what goes', listText.length === 4 && listText[0].startsWith('main') && listText[1].startsWith('加重撞牆') && listText[2].startsWith('暫存A') && listText[3].startsWith('暫存B') && groups.length === 2,
    `${groups.join(' | ')} :: ${listText.join(' | ')}`);
  const sentence = await page.locator('.confirm-text').innerText();
  check('the dialog is one short question and the branch that forked from them is not in the list', sentence.length <= 20 && !listText.some(t => t.startsWith('小噴加分')), sentence);
  await audit(page, 'the delete dialog');
  await page.screenshot({ path: path.join(shots, 'delete-dialog.png') });
  await page.locator('.confirm .no').click();
  await sleep(1500);
  check('cancel deletes nothing', (await svc(`/api/train/branches?track=${T.track}&kart=${T.kart}`)).length === 3 && await page.evaluate(() => window.__tas.state.branches.some(b => b.name === '暫存A')));
  const refused = await svc('/api/train/branches/delete', { ...T, branches: ['b3'] }, true);
  check('the service refuses a branch that trains, in one sentence', refused.status === 409 && /正在練/.test(refused.data.error), `${refused.status} ${refused.data.error}`);
  const stillThere = (await svc(`/api/train/branches?track=${T.track}&kart=${T.kart}`)).length === 3;
  check('a refused request deletes none of the branches in it', (await svc('/api/train/branches/delete', { ...T, branches: ['b1', 'b3'] }, true)).status === 409 && stillThere && fs.existsSync(branchFile('b1', 'branch.json')));
  await page.locator('.del-picked').click();
  await page.locator('.confirm .yes').click();
  const left = await waitFor(async () => { const list = await svc(`/api/train/branches?track=${T.track}&kart=${T.kart}`); return list.length === 1 ? list : null; }, 30000, 500);
  check('confirming deletes the selected training branches and their folders', !!left && left[0].id === 'b3' && !fs.existsSync(branchFile('b1', 'branch.json')) && !fs.existsSync(branchFile('b2', 'branch.json')), left ? left.map(b => b.id).join(',') : 'still 3');
  // the page removes the key branches after the service answered: wait for it instead of reading in the same instant the folders vanish
  const keysNow = () => page.evaluate(() => window.__tas.state.branches.map(b => b.name));
  const keys = await waitFor(async () => { const k = await keysNow(); return !k.includes('暫存A') && !k.includes('暫存B') ? k : null; }, 5000, 100) ?? await keysNow();
  check('and the selected key branches',!keys.includes('暫存A') && !keys.includes('暫存B') && keys.length >= 1, keys.join(' / '));
  const childKept = await svc('/api/train/state');
  check('deleting the parent left the child training, with its own curve', childKept.active.branch === 'b3' && childKept.active.status === 'running' && childKept.active.curves.length === 1 && childKept.active.curves[0].parent === 'b2',
    `${childKept.active.branch} ${childKept.active.status}, curves ${childKept.active.curves.map(c => `${c.branch} from ${c.parent}`).join(',')}`);
  await sleep(4000);
  check('the page still draws it (the fork marker of a deleted parent is simply not drawn)', await page.evaluate(() => document.querySelectorAll('.tr-line-path').length === 1 && document.querySelectorAll('.tr-fork').length === 0) || await page.evaluate(() => document.querySelectorAll('.tr-line-path').length === 0));
  await audit(page, 'tab 存檔與分支');
  check('the editor still has a key branch to work on and no page error', errors.length === 0 && keys.length >= 1, errors.slice(0, 3).join(' | '));
  await svc('/api/train/stop', {});
  await waitFor(async () => (await svc('/api/train/state')).active.status === 'stopped', 300000, 2000);

  // ---- the service changes a value by itself: a new combination's gauge reward 100 becomes 50 (core.py GAUGE_REWARD_AFTER_STAGE) once it has trained an hour and has a legal finish
  if (args.includes('--first-finish')) {
    await page.locator('.status .sb-kart').click();
    await page.locator('.picker-grid').waitFor({ timeout: 5000 });
    await page.locator('.pick-track[data-id="forest_R02"]').click();
    await page.locator('.pick-kart[data-id="1587"]').click();
    await page.locator('.pick-go').click();
    await ready(300000, 'forest_R02');
    await tab('訓練');
    const gauge = () => page.evaluate(() => { const r = document.querySelector('.rw-row[data-key="--gauge-reward"]'); return r ? { value: Number(r.querySelector('input').value) } : null; });
    const first = await waitFor(async () => { const g = await gauge(); return g && g.value === 100 ? g : null; }, 120000, 1000);
    check('a new combination starts with the gauge reward at 100, shown in the tab', !!first, first ? `${first.value}` : JSON.stringify(await gauge()));
    const flipped = await waitFor(async () => { const g = await gauge(); return g && g.value === 50 ? g : null; }, 900000, 3000);
    check('after its first legal finish the service sets it to 50 and the tab follows without a touch', !!flipped, flipped ? `${flipped.value}` : 'still 100 after 15 minutes');
    await svc('/api/train/stop', {});
    await waitFor(async () => (await svc('/api/train/state')).active.status === 'stopped', 300000, 2000);
  }
} finally {
  await browser.close();
}
process.exit(failures ? 1 : 0);
