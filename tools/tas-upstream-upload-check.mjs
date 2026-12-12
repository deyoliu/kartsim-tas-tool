// The exe's upload to upstream's AI board (issue #11, app/src/upstream/), checked on the REAL exe against the local stand-in
// (tools/upstream-standin.mjs). Nothing here reaches kartweb.app or any upstream server; the only account is a dummy one
// (test-user / test-pass-123) that exists in the stand-in; no window, port 8793, no training service.
//   node tools/tas-upstream-upload-check.mjs --exe <kartsim-tas.exe> [--port 8793] [--standin-port 8880] [--input <forest AI input file>]
// On the secondary machine, in the logged-on desktop, through the lock helper (see C:\Users\Public\kt\k11x\k11x-upload.cmd):
//   REAL_LOCALAPPDATA=%LOCALAPPDATA%, then LOCALAPPDATA to a scratch folder (the exe writes folder.txt there), KARTSIM_TRAIN_PORT/PYTHON to nothing.
// The exe runs with KARTSIM_TAS_TEST=<temp folder> (where it keeps the account, the token and upstream-runs/) and KARTSIM_UPSTREAM_URL=<the stand-in>.
// Checked:
//   - no account saved, and a result that is not finished: the upload answers the sentence and the stand-in saw no request at all
//   - the happy path: one login, one input POST, one result POST, both with the bearer token, the row back, the file the site holds is the file we gave, the run folder gone
//   - the same keys again (a new run): 「這場已經傳過」, no new login (the kept token was used), no result POST
//   - a wrong password: 「帳號或密碼不對」, one login, and an immediate second upload makes no second login (no retry loop)
//   - the owner logs in to the site elsewhere (the token is replaced): exactly one new login, then the upload goes through
//   - a rate-limited login: the sentence, one login attempt, no loop
//   - the exe killed while the result POST is in flight (the site applies it, or never gets it): the exe started again converges to ONE row, with no second input POST
//   - while an upload runs against a slow site, the command line of every process (Get-CimInstance Win32_Process) holds neither the password nor any token,
//     and every curl.exe's is exactly `-q --config -` with the exe as its parent
//   - the account file, the token file and the pending folder hold the password and token in clear nowhere; clearing the account deletes the token
//   - the owner's real %LOCALAPPDATA%\kartsim-tas upstream files are the same before and after
// Exit code 0 = all as expected.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { exited } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';
import { startStandIn } from './upstream-standin.mjs';

const { values: opt } = parseArgs({ options: { exe: { type: 'string' }, port: { type: 'string', default: '8793' }, 'standin-port': { type: 'string', default: '8880' }, input: { type: 'string', default: 'C:\\Users\\Public\\kt\\k11\\forest_I04-b20.ai.json' } } });
if (!opt.exe) { console.error('usage: tas-upstream-upload-check.mjs --exe <kartsim-tas.exe> [--port 8793] [--standin-port 8880] [--input <file>]'); process.exit(2); }

const ACCOUNT = 'test-user', PASSWORD = 'test-pass-123';
const origin = `http://127.0.0.1:${opt.port}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`); };

const inputText = fs.readFileSync(opt.input, 'utf8');
const base = JSON.parse(inputText);
/** Another timeline of the same race: one more edge on one tick (the site treats the same keys as the same run). */
const variant = n => { const f = structuredClone(base); f.ticks[10 + n].edges.push({ action: 5, down: true }); return JSON.stringify(f); };
const SELECTION = { trackId: 'forest_I04', kartId: 1587, laps: 3, speed: 7, booster: 0 };
const FINISHED = { status: 'finished', elapsedMs: 69040, runMs: 69040, runtimeVersion: 'p3553-ai1-tas-0123456789abcdef' };
const REPLAY = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);

const api = async (method, route, body, from = origin) => {
  const res = await fetch(`${origin}${route}`, { method, headers: { 'content-type': 'application/json', origin: from }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const text = Buffer.from(await res.arrayBuffer());
  let json = null; try { json = JSON.parse(text.toString('utf8')); } catch { /* not JSON */ }
  return { status: res.status, text, json };
};
const makeRun = async (text, filename = 'forest_I04-b20.ai.json') => (await api('POST', '/api/upstream/runs', { filename, selection: SELECTION, input: text })).json?.id;
const postResult = (id, result = FINISHED, replay = REPLAY) => api('POST', `/api/upstream/runs/${id}/result`, { result, replay: replay.toString('base64') });
const upload = async id => (await api('POST', `/api/upstream/runs/${id}/upload`)).json;
const saveAccount = (account, password) => api('POST', '/api/upstream/account', { account, password });
const listRuns = async () => (await api('GET', '/api/upstream/runs')).json?.runs ?? [];

const standin = await startStandIn({ port: Number(opt['standin-port']) });
const profile = tempDir('upstream-upload');
const realDir = path.join(process.env.REAL_LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? '', 'kartsim-tas');
const snapshot = () => ['upstream-account.bin', 'upstream-token.bin', 'upstream-runs'].map(n => { const f = path.join(realDir, n); return fs.existsSync(f) ? `${n}:${fs.statSync(f).size}:${fs.statSync(f).mtimeMs}` : `${n}:absent`; }).join(' ');
const realBefore = snapshot();
console.log(`owner's upstream files before: ${realBefore}; stand-in ${standin.url}; test folder ${profile}`);

let proc = null;
async function startExe() {
  if (await fetch(`${origin}/api/upstream/account`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) throw new Error(`port ${opt.port} already answers; stop it first`);
  const p = spawn(path.resolve(opt.exe), [], { windowsHide: true, stdio: 'ignore', env: { ...process.env, KARTSIM_TAS_TEST: profile, KARTSIM_TAS_PORT: opt.port, KARTSIM_TAS_HIDDEN: '1', KARTSIM_UPSTREAM_URL: standin.url } });
  for (const end = Date.now() + 120000; Date.now() < end; await sleep(300)) {
    if (p.exitCode !== null) throw new Error(`the exe exited with ${p.exitCode}`);
    if (await fetch(`${origin}/api/upstream/account`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok, () => false)) return p;
  }
  p.kill();
  throw new Error('the exe never answered');
}
async function stopExe(p, hard = false) {
  const args = hard ? ['/PID', String(p.pid), '/T', '/F'] : ['/PID', String(p.pid)];
  try { execFileSync('taskkill', args, { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
  if (!await exited(p, 15000)) try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  await exited(p, 15000);
  await sleep(1500);
}

const logSince = mark => standin.log.slice(mark);
const kinds = entries => entries.map(e => `${e.method === 'POST' ? '' : e.method + ' '}${e.path.replace('/multiplayer/auth/', '').replace('/api/ai-runs', 'runs').replace(/\/\d+\//, '/N/')}${e.bearer ? '+token' : ''}=${e.status}`);
const only = (entries, test) => entries.filter(test);
const isLogin = e => e.path === '/multiplayer/auth/login';
const isInput = e => e.method === 'POST' && e.path === '/api/ai-runs';
const isResult = e => e.method === 'POST' && /^\/api\/ai-runs\/\d+\/result$/.test(e.path);

try {
  proc = await startExe();

  // ---- nothing saved, then an unfinished result: nothing is sent
  let mark = standin.log.length;
  const a0 = await makeRun(inputText);
  check('a run is made and its input comes back byte for byte', !!a0 && (await api('GET', `/api/upstream/runs/${a0}/input`)).text.equals(Buffer.from(inputText, 'utf8')));
  check('a run needs the page itself: another origin is refused', (await api('POST', '/api/upstream/runs', { filename: 'x.json', selection: SELECTION, input: '{}' }, 'http://evil.example')).status === 403);
  check('a result that is not finished is stored', (await postResult(a0, { status: 'unfinished', elapsedMs: 0, runMs: 69056, runtimeVersion: 'p3553-ai1-tas-0123456789abcdef' }, Buffer.alloc(0))).json?.ok === true);
  let r = await upload(a0);
  check('unfinished: 「這場沒有完賽，不能上傳」 and nothing sent', r?.ok === false && r.error === '這場沒有完賽，不能上傳' && logSince(mark).length === 0, JSON.stringify(r));
  await postResult(a0);
  r = await upload(a0);
  check('finished but no account saved: 「請先在設定填上游帳號」 and nothing sent', r?.ok === false && r.error === '請先在設定填上游帳號' && logSince(mark).length === 0, JSON.stringify(r));

  // ---- the happy path
  check('the account is saved', (await saveAccount(ACCOUNT, PASSWORD)).json?.hasPassword === true);
  mark = standin.log.length;
  r = await upload(a0);
  let seen = logSince(mark);
  console.log(`  A: ${kinds(seen).join(' | ')}`);
  check('A: the row comes back finished with the time, rank and names', r?.ok === true && r.row?.status === 'finished' && r.row.elapsedMs === 69040 && r.row.rank === 1 && r.row.trackName === '森林 奇石' && r.row.kartName === '疾影迅' && Number.isInteger(r.row.id), JSON.stringify(r));
  check('A: the site saw one login, one input POST, one result POST, the last two with the token', seen.length === 3 && isLogin(seen[0]) && !seen[0].bearer && isInput(seen[1]) && seen[1].bearer && isResult(seen[2]) && seen[2].bearer && seen.every(e => e.status === 200 && e.user === ACCOUNT), kinds(seen).join(' '));
  const siteRun = standin.runs.at(-1);
  check('A: the site holds our file (same SHA-256), our replay bytes, the selection and the result', siteRun.sourceHash === crypto.createHash('sha256').update(inputText).digest('hex') && siteRun.replay?.equals(REPLAY) && siteRun.trackId === 'forest_I04' && siteRun.kartId === 1587 && siteRun.laps === 3 && siteRun.runtimeVersion === FINISHED.runtimeVersion && siteRun.requestKey.endsWith(`|${a0}`), `${siteRun.sourceHash.slice(0, 12)}`);
  check('A: the run folder is gone and a token was kept', !(await listRuns()).some(x => x.id === a0) && fs.existsSync(path.join(profile, 'upstream-token.bin')));
  check('A: asking again for a finished upload that is gone answers 「找不到這場的資料」', (await upload(a0))?.error === '找不到這場的資料');

  // ---- the same keys again
  const b = await makeRun(inputText);
  await postResult(b);
  mark = standin.log.length;
  r = await upload(b);
  seen = logSince(mark);
  console.log(`  B: ${kinds(seen).join(' | ')}`);
  check('B: the same keys: 「這場已經傳過」', r?.ok === false && r.error === '這場已經傳過', JSON.stringify(r));
  check('B: the kept token was used (no login), one input POST refused 409, no result POST', seen.length === 1 && isInput(seen[0]) && seen[0].status === 409 && seen[0].bearer, kinds(seen).join(' '));
  check('B: the run stays for a later look (nothing was uploaded)', (await listRuns()).some(x => x.id === b && x.files.created === false && x.files.result === true));

  // ---- a wrong password
  check('a wrong password is saved (the kept token goes)', (await saveAccount(ACCOUNT, 'wrong-pass-999')).json?.hasPassword === true && !fs.existsSync(path.join(profile, 'upstream-token.bin')));
  mark = standin.log.length;
  r = await upload(b);
  const second = await upload(b);
  seen = logSince(mark);
  console.log(`  wrong password: ${kinds(seen).join(' | ')}`);
  check('wrong password: 「帳號或密碼不對」 both times', r?.error === '帳號或密碼不對' && second?.error === '帳號或密碼不對', JSON.stringify([r, second]));
  check('wrong password: exactly one login attempt in all, and no input POST', only(seen, isLogin).length === 1 && only(seen, isInput).length === 0 && seen[0].status === 401, kinds(seen).join(' '));
  check('the saved password is put right again', (await saveAccount(ACCOUNT, PASSWORD)).json?.hasPassword === true);

  // ---- the token is replaced (the owner logged in to the site elsewhere)
  const d = await makeRun(variant(1));
  await postResult(d);
  mark = standin.log.length;
  r = await upload(d);
  seen = logSince(mark);
  check('D: a new timeline goes through (login, input, result)', r?.ok === true && kinds(seen).join(' | ') === 'login=200 | runs+token=200 | runs/N/result+token=200', kinds(seen).join(' | '));
  standin.browserLogin(ACCOUNT);
  const e = await makeRun(variant(2));
  await postResult(e);
  mark = standin.log.length;
  r = await upload(e);
  seen = logSince(mark);
  console.log(`  token replaced: ${kinds(seen).join(' | ')}`);
  check('E: the replaced token: one 401, exactly one new login, then input and result go through', r?.ok === true && seen.length === 4 && isInput(seen[0]) && seen[0].status === 401 && isLogin(seen[1]) && seen[1].status === 200 && isInput(seen[2]) && seen[2].status === 200 && isResult(seen[3]) && seen[3].status === 200, kinds(seen).join(' '));

  // ---- a rate-limited login
  standin.browserLogin(ACCOUNT);
  standin.set({ rateLimitLogin: true });
  const f = await makeRun(variant(3));
  await postResult(f);
  mark = standin.log.length;
  r = await upload(f);
  const again = await upload(f);
  seen = logSince(mark);
  console.log(`  rate limited: ${kinds(seen).join(' | ')}`);
  check('F: a rate-limited login: 「太頻繁了，等一下再試」 both times', r?.error === '太頻繁了，等一下再試' && again?.error === '太頻繁了，等一下再試', JSON.stringify([r, again]));
  check('F: one 401 and one login attempt in all, no loop', only(seen, isLogin).length === 1 && only(seen, isInput).length === 1, kinds(seen).join(' '));
  standin.set({ rateLimitLogin: false });
  check('F: after the account is saved again (the wait is forgotten) the upload goes through', (await saveAccount(ACCOUNT, PASSWORD)).json?.hasPassword === true && (await upload(f))?.ok === true);

  // ---- the exe killed while the result POST is in flight, the site applies it (the answer is lost), and when it never arrives
  for (const [name, apply, n] of [['G', true, 4], ['H', false, 5]]) {
    const id = await makeRun(variant(n));
    await postResult(id);
    mark = standin.log.length;
    const rowsBefore = standin.runs.length;
    standin.set({ holdResult: true });
    const pending = upload(id).catch(() => null);
    let held = false;
    for (const end = Date.now() + 30000; Date.now() < end && !held; await sleep(100)) held = logSince(mark).some(x => x.held);
    check(`${name}: the result POST is on its way (parked at the site)`, held, kinds(logSince(mark)).join(' '));
    await stopExe(proc, true);
    proc = null;
    standin.release({ apply });
    standin.set({ holdResult: false });
    check(`${name}: the exe's own upload call ended without an answer`, (await pending) === null);
    await sleep(500);
    proc = await startExe();
    const left = (await listRuns()).find(x => x.id === id);
    check(`${name}: the run is still there with its input at the site, its result and its replay, no row`, !!left && left.files.created && left.files.result && left.files.replay && !left.files.row, JSON.stringify(left?.files));
    const mark2 = standin.log.length;
    r = await upload(id);
    seen = logSince(mark2);
    console.log(`  ${name} after the restart: ${kinds(seen).join(' | ')}`);
    const mine = standin.runs.filter(x => x.requestKey.endsWith(`|${id}`));
    check(`${name}: the upload after the restart converges to one finished row`, r?.ok === true && r.row.status === 'finished' && r.row.id === mine[0]?.id && mine.length === 1 && standin.runs.length === rowsBefore + 1 && mine[0].status === 'finished', JSON.stringify(r));
    check(`${name}: no new login, no second input POST, one result POST (the site had ${apply ? 'applied the first' : 'never got it'})`, only(seen, isLogin).length === 0 && only(seen, isInput).length === 0 && only(seen, isResult).length === 1, kinds(seen).join(' '));
  }

  // ---- the command lines while an upload runs against a slow site
  standin.browserLogin(ACCOUNT);
  standin.set({ delayMs: { login: 2500, input: 2500, result: 2500 } });
  const stop = path.join(profile, 'stop-sampling');
  const sampler = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `while (-not (Test-Path '${stop}')) { Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $_.CommandLine }; 'ITER'; Start-Sleep -Milliseconds 150 }`],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = new Set();
  let carry = '', iterations = 0;
  sampler.stdout.on('data', chunk => { const parts = (carry + chunk.toString('utf8')).split(/\r?\n/); carry = parts.pop(); parts.forEach(l => { if (l === 'ITER') iterations++; else lines.add(l); }); });
  const slow = await makeRun(variant(6));
  await postResult(slow);
  mark = standin.log.length;
  r = await upload(slow);
  fs.writeFileSync(stop, 'x');
  await new Promise(resolve => { sampler.once('exit', resolve); setTimeout(resolve, 15000); });
  standin.set({ delayMs: { login: 0, input: 0, result: 0 } });
  const all = [...lines];
  const curls = all.filter(l => l.split('|')[2]?.toLowerCase() === 'curl.exe');
  const commandLines = new Set(curls.map(l => l.split('|').slice(3).join('|')));
  const tokens = standin.tokens();
  check('slow upload (login, input, result, each 2.5 s) goes through', r?.ok === true && only(logSince(mark), isLogin).length === 1, JSON.stringify(r));
  check('sampled the command lines of every process many times', iterations >= 10 && all.length > 50 && tokens.length >= 2, `${iterations} passes over the process list, ${all.length} different lines, ${tokens.length} tokens made`);
  check('curl.exe was seen running, as a child of the exe', curls.length >= 3 && curls.some(l => Number(l.split('|')[1]) === proc.pid), `${curls.length} curl.exe processes, ${commandLines.size} different command line`);
  check('every curl.exe command line is exactly `-q --config -`', [...commandLines].length > 0 && [...commandLines].every(c => /curl\.exe"?\s+-q --config -\s*$/i.test(c)), [...commandLines].join(' ;; '));
  check('no process command line holds the password or any token', !all.some(l => l.includes(PASSWORD) || tokens.some(t => l.includes(t))), `${all.length} lines checked`);

  // ---- what is on disk
  const files = [];
  const walk = d => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) { if (n !== 'WebView2' && n !== 'EBWebView') walk(p); } else files.push(p); } };
  walk(profile);
  const sealed = files.filter(p => /upstream-(account|token)\.bin$/.test(p));
  const leaks = sealed.filter(p => { const b = fs.readFileSync(p); return [PASSWORD, ACCOUNT, ...tokens].some(s => b.includes(Buffer.from(s, 'utf8')) || b.includes(Buffer.from(s, 'utf16le'))); });
  check('the account file and the token file hold neither the password, the name nor a token in clear', sealed.length === 2 && leaks.length === 0, sealed.map(p => path.basename(p)).join(' '));
  const pendingText = files.filter(p => p.includes('upstream-runs')).map(p => fs.readFileSync(p)).filter(b => b.includes(Buffer.from(PASSWORD)) || tokens.some(t => b.includes(Buffer.from(t))));
  check('no pending run file holds the password or a token', pendingText.length === 0);
  const cleared = await saveAccount('', '');
  check('clearing the account deletes the account and the token', cleared.json?.account === '' && !fs.existsSync(path.join(profile, 'upstream-token.bin')) && !fs.existsSync(path.join(profile, 'upstream-account.bin')));
  check('the owner\'s upstream files are the same as before', snapshot() === realBefore, `${realBefore} -> ${snapshot()}`);
} catch (err) {
  failed++;
  console.log(`FAIL ${err.stack ?? err}`);
} finally {
  if (proc) await stopExe(proc);
  await standin.close();
  removeTemp(profile);
}
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
