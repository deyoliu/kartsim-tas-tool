// The upstream KartSim account the exe keeps (issue #11, app/src/upstream.rs), checked on the real exe: no window, port 8793, and ONLY dummy values
// (test-user / test-pass-123). Nothing here logs in to or reaches the upstream site.
//   node tools/tas-upstream-account-check.mjs --exe <kartsim-tas.exe> [--port 8793]
// Needs playwright-core (PLAYWRIGHT_CORE=<dir of the package>) and Edge, like tools/tas-ui-check.mjs. On the secondary machine, in the logged-on desktop:
//   C:\Users\Public\kt\desk-run.ps1 -Cmd <a .cmd that sets REAL_LOCALAPPDATA=%LOCALAPPDATA%, then LOCALAPPDATA to a scratch folder, the way k35-exe-open.cmd does>
// The exe runs with KARTSIM_TAS_TEST=<a temp folder>, which is where it keeps the account file then (never the owner's %LOCALAPPDATA%\kartsim-tas). Checked:
//   - nothing saved: GET says { available: true, account: '', hasPassword: false } and no file exists
//   - the page: the 設定 tab's 上游帳號 card saves test-user / test-pass-123; the card shows the name and a row of dots, the password box is empty
//   - the answer carries the account and hasPassword: true and never the password; the file holds neither string, in UTF-8 or UTF-16
//   - an empty password with a new name keeps the saved password; a password with no account, a field over 512 characters and a POST from another origin are refused and change nothing
//   - the exe closed and started again on the same folder: still saved, the page shows it, and the card's 清除 deletes the file (GET empty again)
//   - the owner's real %LOCALAPPDATA%\kartsim-tas\upstream-account.bin (REAL_LOCALAPPDATA, else LOCALAPPDATA) is the same before and after, and the folder the exe saw as LOCALAPPDATA has none
// Exit code 0 = all as expected.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { exited } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';

const { values: opt } = parseArgs({ options: { exe: { type: 'string' }, port: { type: 'string', default: '8793' } } });
if (!opt.exe) { console.error('usage: tas-upstream-account-check.mjs --exe <kartsim-tas.exe> [--port 8793]'); process.exit(2); }
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

const ACCOUNT = 'test-user', PASSWORD = 'test-pass-123', DOTS = '••••••••';
const origin = `http://127.0.0.1:${opt.port}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`); };

const call = async (method, body, from = origin) => {
  const res = await fetch(`${origin}/api/upstream/account`, { method, headers: { 'content-type': 'application/json', origin: from }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
const shape = (r, account, hasPassword) => r.status === 200 && r.json?.available === true && r.json.account === account && r.json.hasPassword === hasPassword && Object.keys(r.json).length === 3;

const profile = tempDir('upstream-account');
const file = path.join(profile, 'upstream-account.bin');
const realDir = path.join(process.env.REAL_LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? '', 'kartsim-tas');
const redirected = path.join(process.env.LOCALAPPDATA ?? '', 'kartsim-tas');
const snapshot = dir => { const f = path.join(dir, 'upstream-account.bin'); return fs.existsSync(f) ? `${fs.statSync(f).size} bytes, ${fs.statSync(f).mtimeMs}` : 'absent'; };
const realBefore = snapshot(realDir);
console.log(`owner's file before: ${realBefore}; account file of this run: ${file}`);

async function startExe() {
  if (await fetch(`${origin}/api/boot`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) throw new Error(`port ${opt.port} already answers; stop it first`);
  const proc = spawn(path.resolve(opt.exe), [], { windowsHide: true, stdio: 'ignore', env: { ...process.env, KARTSIM_TAS_TEST: profile, KARTSIM_TAS_PORT: opt.port, KARTSIM_TAS_HIDDEN: '1' } });
  for (const end = Date.now() + 120000; Date.now() < end; await sleep(300)) {
    if (proc.exitCode !== null) throw new Error(`the exe exited with ${proc.exitCode}`);
    if (await call('GET').then(r => r.status === 200, () => false)) return proc;
  }
  proc.kill();
  throw new Error('the exe never answered');
}
async function stopExe(proc) {
  try { execFileSync('taskkill', ['/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
  if (!await exited(proc, 15000)) try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  await exited(proc, 15000);
  await sleep(1500);
}
/** The page in its own headless Edge, in 輕量 (no game view), on the settings tab. */
async function openCard(browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  await context.addInitScript(() => localStorage.setItem('tas:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('tas:prefs') ?? '{}'), lite: true, tab: 'settings' })));
  const page = await context.newPage();
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => window.__tasReady === true, null, { timeout: 300000, polling: 300 });
  await page.locator('.tab[data-page="settings"]').click();
  await page.locator('.set-up .up-in').first().waitFor({ timeout: 10000 });
  return { context, page };
}
const cardOf = page => page.evaluate(() => {
  const [account, password] = document.querySelectorAll('.set-up .up-in');
  return { account: account.value, password: password.value, placeholder: password.placeholder, disabled: account.disabled, clear: [...document.querySelectorAll('.set-up button')].some(b => !b.hidden && b.textContent === '清除') };
});
const waitCard = async (page, test) => { for (const end = Date.now() + 8000; Date.now() < end; await sleep(150)) if (test(await cardOf(page))) return true; return false; };

let proc = null, browser = null;
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  proc = await startExe();

  // ---- nothing saved
  check('nothing saved: GET says available, no account, no password', shape(await call('GET'), '', false));
  check('nothing saved: no file', !fs.existsSync(file));

  // ---- the page saves
  let { context, page } = await openCard(browser);
  const first = await cardOf(page);
  check('the card is enabled and empty', !first.disabled && first.account === '' && first.placeholder === '' && !first.clear, JSON.stringify(first));
  await page.locator('.set-up .up-in').nth(0).fill(ACCOUNT);
  await page.locator('.set-up .up-in').nth(1).fill(PASSWORD);
  await page.locator('.set-up button:text-is("儲存")').click();
  const shown = await waitCard(page, c => c.placeholder === DOTS);
  const saved = await cardOf(page);
  check('the page saved: the name stays, the password box is empty with a row of dots, 清除 appears', shown && saved.account === ACCOUNT && saved.password === '' && saved.clear, JSON.stringify(saved));
  const html = await page.evaluate(() => document.documentElement.outerHTML + JSON.stringify({ ...localStorage, ...sessionStorage }));
  check('the password is not in the page or its storage', !html.includes(PASSWORD));
  await context.close();

  // ---- the answer and the file
  const got = await call('GET');
  check('GET: the account and hasPassword true, and no password in the answer', shape(got, ACCOUNT, true) && !got.text.includes(PASSWORD), got.text);
  check('the account file is in the test folder', fs.existsSync(file), file);
  const bytes = fs.readFileSync(file);
  const has = s => bytes.includes(Buffer.from(s, 'utf8')) || bytes.includes(Buffer.from(s, 'utf16le'));
  check('the file holds neither the account nor the password in clear, nor a JSON key', !has(ACCOUNT) && !has(PASSWORD) && !has('password') && !has('account'), `${bytes.length} bytes`);

  // ---- rules of the API
  const renamed = await call('POST', { account: 'other-name', password: '' });
  check('a new name with an empty password keeps the password', shape(renamed, 'other-name', true), renamed.text);
  const noAccount = await call('POST', { account: '', password: 'x-secret' });
  check('a password with no account is refused (400) and changes nothing', noAccount.status === 400 && shape(await call('GET'), 'other-name', true), noAccount.text);
  const tooLong = await call('POST', { account: 'a'.repeat(513), password: 'x' });
  check('a field over 512 characters is refused (400)', tooLong.status === 400 && shape(await call('GET'), 'other-name', true), tooLong.text);
  const notString = await call('POST', { account: 5, password: 'x' });
  check('an account that is not text is refused (400)', notString.status === 400, notString.text);
  const foreign = await call('POST', { account: '', password: '' }, 'http://evil.example');
  check('a POST from another origin is refused (403) and changes nothing', foreign.status === 403 && shape(await call('GET'), 'other-name', true), `${foreign.status} ${foreign.text}`);
  check('no answer carries a password', ![renamed, noAccount, tooLong, notString, foreign].some(r => r.text.includes(PASSWORD)));

  // ---- the exe restarts
  await stopExe(proc); proc = null;
  proc = await startExe();
  check('after a restart the account and password are still saved', shape(await call('GET'), 'other-name', true));
  ({ context, page } = await openCard(browser));
  const again = await cardOf(page);
  check('after a restart the page shows the name and the dots', again.account === 'other-name' && again.placeholder === DOTS && again.password === '' && again.clear, JSON.stringify(again));

  // ---- clear
  await page.locator('.set-up button:text-is("清除")').click();
  const gone = await waitCard(page, c => c.account === '' && c.placeholder === '' && !c.clear);
  check('the page cleared: fields empty, no dots, no 清除', gone, JSON.stringify(await cardOf(page)));
  await context.close();
  check('GET says nothing is saved and the file is gone', shape(await call('GET'), '', false) && !fs.existsSync(file));
  const again2 = await call('POST', { account: '', password: '' });
  check('clearing nothing is fine', shape(again2, '', false));

  // ---- the owner's own file
  check('the owner\'s upstream-account.bin is the same as before', snapshot(realDir) === realBefore, `${realBefore} -> ${snapshot(realDir)}`);
  check('the folder the exe saw as LOCALAPPDATA holds no upstream-account.bin', redirected === realDir || snapshot(redirected) === 'absent', snapshot(redirected));
} catch (e) {
  failed++;
  console.log(`FAIL ${e.stack ?? e}`);
} finally {
  await browser?.close().catch(() => undefined);
  if (proc) await stopExe(proc);
  removeTemp(profile);
}
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
