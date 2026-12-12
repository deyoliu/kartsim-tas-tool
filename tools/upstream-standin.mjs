// A local stand-in for the part of upstream KartSim's data service (kartweb.app) that the exe's upload talks to (issue #11), so the
// upload code is tested without ever touching the real site. It answers what the upstream source answers (read with
// `git -C external/KartSim show origin/main:<path>`, origin/main af8aefb1, 2026-12-07): server-go/internal/data/api/ai_runs.go
// (createAIRun, completeAIRun), accounts.go (login, single sign-on), limits.go, economy.go (requestID), api.go (routes),
// store/ai_runs.go (CreateAIRun, CompleteAIRun: idempotency, conflict, duplicate), airuns/input.go (ParseKeys, InputHash).
//   node tools/upstream-standin.mjs [--port 8880] [--account name:password]...   (the exe: KARTSIM_TAS_TEST=<dir> KARTSIM_UPSTREAM_URL=http://127.0.0.1:8880)
// Imported: `const s = await startStandIn({ port })` gives { url, state, log, close }.
//
// What it does like the site:
//   POST /multiplayer/auth/login    JSON {username, password} -> 200 {account, token} (43 chars A-Za-z0-9_-); wrong password 401
//                                   INVALID_CREDENTIALS; 10 failed logins of a username -> 429 TOO_MANY_ATTEMPTS; a banned account 403
//                                   ACCOUNT_BANNED. A login ends the account's other sessions (single sign-on): their tokens answer 401 SESSION_REPLACED.
//   GET  /multiplayer/auth/me       Bearer -> {account}
//   POST /api/ai-runs               multipart requestId, file, selection -> the row (status pending). Same account + requestId + same file and
//                                   selection answers the first row; another file 409 AI_RUN_CONFLICT; the same keys in the same race by any account,
//                                   not cancelled, 409 AI_RUN_DUPLICATE {self}; bad file 400 INVALID_AI_INPUT; unknown track 400 INVALID_TRACK;
//                                   unknown kart 400 INVALID_AI_INPUT; a cardboard kart 400 AI_KART_NOT_ALLOWED; bad requestId 400 INVALID_REQUEST_ID.
//   POST /api/ai-runs/{id}/result   multipart result (JSON), replay -> the row (status finished). Only the owner's pending run; the same result again answers
//                                   the row, another result 409 AI_RUN_CONFLICT; numbers that do not fit 400 INVALID_AI_RESULT; unknown run 404 AI_RUN_NOT_FOUND.
//   Any other /api/ path with no or a wrong token: 401 LOGIN_REQUIRED, or SESSION_REPLACED for a token a newer login ended.
// What the source says and this does NOT do (the source is explicit, the stand-in is not the site):
//   - the .ksv is not parsed (ksv.go ValidateReplay checks envelope, checksum, header, last stamp against runMs); here it only has to be non-empty and
//     <= 8 MiB, and `state.rejectReplay = true` makes the next result answer INVALID_AI_RESULT the way a bad replay does;
//   - no per-IP login limit, no 300 writes per minute; `state.rateLimitLogin = true` makes every login answer 429;
//   - the response of the real site to a request that no route matches is not copied (here 404 NOT_FOUND).
// Where the source is silent: the exact body of a 5xx, and how the edge in front of the site treats a client that is not a browser; `state.failNext`
// makes the next request answer 503 SERVER_BUSY (source: api.go errServerBusy) to test the exe's handling of a site that is down.
// Test controls (not part of the site), all JSON POST to /__control/<name> or plain function calls when imported:
//   set {delayMs:{login,input,result}, holdResult, rejectReplay, rateLimitLogin, failNext}   release {apply:true|false}   browser-login {username}   reset
// holdResult parks a result request (the log shows it with held:true) until `release`: apply:true applies it and answers, apply:false drops the connection.
// GET /__control/log is the request log: method, path, whether a Bearer was sent, who it was, the status. It never holds a password or token.
import crypto from 'node:crypto';
import http from 'node:http';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const ACTIONS = new Set([0, 1, 2, 3, 4, 5, 6, 8, 11]);
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TRACKS = { forest_I04: '森林 奇石', village_R01: '城鎮 R01', desert_R01: '沙漠 R01' };
const KARTS = { 1587: '疾影迅', 1493: '黃金風翼 V1', 9999: '纸箱车' };
const CARDBOARD = new Set([9999]);

class ApiError extends Error { constructor(status, code, extra = {}) { super(code); Object.assign(this, { status, code, extra }); } }

/** airuns.ParseKeys: the config of the file and a digest of its key timeline. */
function parseKeys(raw) {
  const bad = () => new ApiError(400, 'INVALID_AI_INPUT');
  let f;
  try { f = JSON.parse(raw.toString('utf8')); } catch { throw bad(); }
  const c = f?.conversion?.sourceConfiguration, tickMs = f?.timing?.tickMs, race = f?.race;
  if (!f || f.format !== 'kart-ai-live-trajectory-v1' || (tickMs !== 16 && tickMs !== 8) || !c || !race || !/^[A-Za-z0-9_]{1,64}$/.test(race.trackId ?? '')
    || String(race.trackId).toLowerCase() !== String(c.track).toLowerCase() || !Number.isInteger(c.kart) || c.kart !== race.kart?.itemId || c.kart < 0 || c.kart > 65535
    || !Number.isInteger(c.speed) || c.speed < 0 || c.speed > 9 || typeof c.personalNitro !== 'boolean' || !Number.isInteger(c.startSlot) || c.startSlot < 0 || c.startSlot > 8
    || c.region !== '国服' || c.resourceVersion !== 'p3553' || !Number.isInteger(race.laps) || race.laps < 1 || race.laps > 9
    || !Array.isArray(f.ticks) || f.ticks.length < 1 || f.ticks.length * tickMs > 600000) throw bad();
  const digest = crypto.createHash('sha256');
  if (tickMs !== 16) digest.update(`tickMs ${tickMs}\n`);
  f.ticks.forEach((t, i) => {
    if (t.tick !== i || t.timeMs !== i * tickMs || !Array.isArray(t.edges) || t.edges.length > 64) throw bad();
    const line = [t.edges.length];
    for (const e of t.edges) {
      if (!ACTIONS.has(e.action) || typeof e.down !== 'boolean') throw bad();
      line.push(e.action | (e.down ? 0x80 : 0));
    }
    digest.update(Buffer.from(line));
  });
  const config = { trackId: race.trackId, kartId: c.kart, laps: race.laps, speed: c.speed, booster: c.personalNitro ? 0 : 1, startSlot: c.startSlot, durationMs: f.ticks.length * tickMs };
  return { config, keys: digest.digest() };
}

/** airuns.InputHash */
const inputHash = (c, keys) => crypto.createHash('sha256')
  .update(`kart-ai-input-v1\n${c.trackId.toLowerCase()}\n${c.kartId} ${c.laps} ${c.speed} ${c.booster} ${c.startSlot}\n`).update(keys).digest('hex');

/** A multipart body as { fields: {name: string}, files: {name: {filename, data}} }. */
function parseMultipart(contentType, body) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  if (!boundary) throw new ApiError(400, 'INVALID_AI_INPUT');
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  const out = { fields: {}, files: {} };
  let at = body.indexOf(delimiter);
  while (at >= 0) {
    const start = at + delimiter.length;
    if (body.subarray(start, start + 2).toString() === '--') break;
    const next = body.indexOf(delimiter, start);
    if (next < 0) break;
    const part = body.subarray(start + 2, next - 2); // after the CRLF following the boundary, before the CRLF that precedes the next
    const split = part.indexOf('\r\n\r\n');
    const head = part.subarray(0, split).toString('utf8'), data = part.subarray(split + 4);
    const name = /name="([^"]*)"/.exec(head)?.[1], filename = /filename="([^"]*)"/.exec(head)?.[1];
    if (name) { if (filename !== undefined) out.files[name] = { filename, data }; else out.fields[name] = data.toString('utf8'); }
    at = next;
  }
  return out;
}

export async function startStandIn({ port = 8880, accounts = { 'test-user': 'test-pass-123' }, banned = ['banned-user'] } = {}) {
  const state = { delayMs: { login: 0, input: 0, result: 0 }, holdResult: false, rejectReplay: false, rateLimitLogin: false, failNext: false };
  const users = new Map(Object.entries(accounts).map(([name, password]) => [name, { password, failures: 0 }]));
  for (const name of banned) users.set(name, { password: 'test-pass-123', failures: 0, banned: true });
  const sessions = new Map(); // token -> { user, replaced }
  const runs = [], log = [], held = [];
  let nextId = 100;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const nickname = user => `${user}-nick`;

  const login = (user) => { // the exclusive login of accounts.go: the account's other sessions end
    for (const s of sessions.values()) if (s.user === user) s.replaced = true;
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, { user, replaced: false });
    return token;
  };
  const who = (req) => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const s = bearer && sessions.get(bearer);
    if (!s) throw new ApiError(401, 'LOGIN_REQUIRED');
    if (s.replaced) throw new ApiError(401, 'SESSION_REPLACED');
    return s.user;
  };
  const rank = (row) => {
    if (row.status !== 'finished') return 0;
    const same = runs.filter(r => r.status === 'finished' && ['trackId', 'laps', 'speed', 'booster'].every(k => r[k] === row[k]));
    return 1 + same.filter(r => r.elapsedMs < row.elapsedMs || (r.elapsedMs === row.elapsedMs && r.id < row.id)).length;
  };
  const view = (run, user) => {
    const { resultHash: _a, requestKey: _b, sourceHash: _c, inputHash: _d, replay: _e, user: _f, ...row } = run; // what the site keeps but does not send
    return { ...row, accountId: `acc-${run.user}`, nickname: nickname(run.user), trackName: TRACKS[run.trackId] ?? run.trackId, hasReplay: !!run.replay, rank: rank(run), self: run.user === user };
  };

  function createRun(req, user, body) {
    const form = parseMultipart(req.headers['content-type'], body);
    const requestId = form.fields.requestId ?? '';
    if (!UUID.test(requestId)) throw new ApiError(400, 'INVALID_REQUEST_ID');
    const file = form.files.file;
    if (!file || file.data.length === 0 || file.data.length > 8 << 20) throw new ApiError(400, 'INVALID_AI_INPUT');
    const name = file.filename.split(/[\\/]/).pop();
    if (!name || name.length > 255 || !/\.json$/i.test(name)) throw new ApiError(400, 'INVALID_AI_INPUT');
    const { config, keys } = parseKeys(file.data);
    const value = form.fields.selection;
    if (value) {
      let s;
      try { s = JSON.parse(value); } catch { throw new ApiError(400, 'INVALID_AI_INPUT'); }
      const allowed = ['trackId', 'kartId', 'laps', 'speed', 'booster'];
      if (value.length > 1024 || typeof s !== 'object' || !s || Object.keys(s).some(k => !allowed.includes(k)) || !Number.isInteger(s.kartId)) throw new ApiError(400, 'INVALID_AI_INPUT');
      config.trackId = s.trackId; config.kartId = s.kartId;
      for (const [k, lo, hi] of [['laps', 1, 9], ['speed', 0, 9], ['booster', 0, 1]]) if (s[k] !== undefined) { if (!Number.isInteger(s[k]) || s[k] < lo || s[k] > hi) throw new ApiError(400, 'INVALID_AI_INPUT'); config[k] = s[k]; }
    }
    if (!(config.trackId in TRACKS)) throw new ApiError(400, 'INVALID_TRACK');
    if (!(config.kartId in KARTS)) throw new ApiError(400, 'INVALID_AI_INPUT');
    if (CARDBOARD.has(config.kartId)) throw new ApiError(400, 'AI_KART_NOT_ALLOWED');
    const key = `${user}|${requestId.toLowerCase()}`, sourceHash = crypto.createHash('sha256').update(file.data).digest('hex');
    const saved = runs.find(r => r.requestKey === key);
    if (saved) { // a retry: the first row; another file is a conflict
      if (saved.sourceHash !== sourceHash || ['trackId', 'kartId', 'laps', 'speed', 'booster', 'startSlot', 'durationMs'].some(k => saved[k] !== config[k])) throw new ApiError(409, 'AI_RUN_CONFLICT');
      return saved;
    }
    const hash = inputHash(config, keys);
    const holder = runs.filter(r => r.inputHash === hash && r.status !== 'cancelled').sort((a, b) => (b.user === user) - (a.user === user) || a.id - b.id)[0];
    if (holder) throw new ApiError(409, 'AI_RUN_DUPLICATE', { self: holder.user === user });
    const run = { id: nextId++, user, requestKey: key, sourceHash, inputHash: hash, filename: name, ...config, kartName: KARTS[config.kartId], status: 'pending', elapsedMs: 0, runMs: 0, runtimeVersion: '', replay: null, createdAt: Date.now() };
    runs.push(run);
    return run;
  }

  function completeRun(req, user, id, body) {
    const run = runs.find(r => r.id === id);
    if (!run || run.user !== user) throw new ApiError(404, 'AI_RUN_NOT_FOUND');
    const form = parseMultipart(req.headers['content-type'], body);
    const bad = () => new ApiError(400, 'INVALID_AI_RESULT');
    let r;
    try { r = JSON.parse(form.fields.result ?? ''); } catch { throw bad(); }
    if (typeof r?.runtimeVersion !== 'string' || !r.runtimeVersion || r.runtimeVersion.length > 128 || !Number.isInteger(r.runMs) || !Number.isInteger(r.elapsedMs) || r.runMs < 0 || r.runMs > run.durationMs || r.runMs % 8 !== 0) throw bad();
    if (r.status === 'finished') { if (r.elapsedMs !== r.runMs || r.elapsedMs <= 0) throw bad(); }
    else if (r.status === 'unfinished') { if (r.elapsedMs !== 0 || r.runMs !== run.durationMs) throw bad(); }
    else if (r.status === 'cancelled') { if (r.elapsedMs !== 0) throw bad(); }
    else throw bad();
    const replay = form.files.replay?.data ?? Buffer.alloc(0);
    if (r.status !== 'cancelled' && replay.length === 0) throw bad();
    if (replay.length > 8 << 20 || (replay.length && state.rejectReplay)) throw bad();
    const hash = crypto.createHash('sha256').update(`${r.status}\n${r.runtimeVersion}\n`).update(replay).digest('hex');
    if (run.status === 'pending') Object.assign(run, { status: r.status, elapsedMs: r.elapsedMs, runMs: r.runMs, runtimeVersion: r.runtimeVersion, replay: replay.length ? replay : null, resultHash: hash });
    else if (run.resultHash !== hash || run.elapsedMs !== r.elapsedMs || run.runMs !== r.runMs) throw new ApiError(409, 'AI_RUN_CONFLICT');
    return run;
  }

  const entry = (req, path) => { const e = { seq: log.length + 1, method: req.method, path, bearer: !!req.headers.authorization, user: null, status: 0 }; log.push(e); return e; };
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const path = (req.url ?? '').split('?')[0];
    const e = path.startsWith('/__control/') ? null : entry(req, path);
    const finish = (status, payload) => { if (e) e.status = status; send(res, status, payload); };
    try {
      if (path.startsWith('/__control/')) return handleControl(path.slice(11), body, res);
      if (state.failNext) { state.failNext = false; throw new ApiError(503, 'SERVER_BUSY'); }
      if (req.method === 'POST' && path === '/multiplayer/auth/login') {
        await sleep(state.delayMs.login);
        let f;
        try { f = JSON.parse(body.toString('utf8')); } catch { throw new ApiError(401, 'INVALID_CREDENTIALS'); }
        e.user = typeof f?.username === 'string' ? f.username : null;
        if (state.rateLimitLogin) throw new ApiError(429, 'TOO_MANY_ATTEMPTS');
        const u = typeof f?.username === 'string' ? users.get(f.username) : undefined;
        if (u && u.failures >= 10) throw new ApiError(429, 'TOO_MANY_ATTEMPTS');
        if (!u || u.password !== f.password) { if (u) u.failures++; throw new ApiError(401, 'INVALID_CREDENTIALS'); }
        if (u.banned) throw new ApiError(403, 'ACCOUNT_BANNED', { until: 0, reason: 'stand-in' });
        u.failures = 0;
        return finish(200, { account: { username: f.username, nickname: nickname(f.username), admin: false }, token: login(f.username) });
      }
      if (req.method === 'GET' && path === '/multiplayer/auth/me') { const user = who(req); e.user = user; return finish(200, { account: { username: user, nickname: nickname(user), admin: false } }); }
      if (req.method === 'GET' && path === '/multiplayer/auth/config') return finish(200, { loginRequired: true, backendOrigin: null, registration: 'closed', guests: false });
      if (path.startsWith('/api/')) {
        const user = who(req);
        e.user = user;
        if (req.method === 'POST' && path === '/api/ai-runs') {
          await sleep(state.delayMs.input);
          return finish(200, view(createRun(req, user, body), user));
        }
        const m = /^\/api\/ai-runs\/(\d+)\/result$/.exec(path);
        if (req.method === 'POST' && m) {
          await sleep(state.delayMs.result);
          if (state.holdResult) { // park it: the log shows it, `release` decides
            e.held = true;
            await new Promise(resolve => held.push({ resolve }));
            const verdict = held.verdict;
            if (!verdict) { e.status = 0; req.socket.destroy(); return; }
          }
          return finish(200, view(completeRun(req, user, Number(m[1]), body), user));
        }
      }
      throw new ApiError(404, 'NOT_FOUND');
    } catch (err) {
      if (!(err instanceof ApiError)) { console.error(err); return finish(500, { error: 'INTERNAL_ERROR' }); }
      finish(err.status, { error: err.code, ...err.extra });
    }
  });

  function handleControl(name, body, res) {
    const arg = body.length ? JSON.parse(body.toString('utf8')) : {};
    if (name === 'log') return send(res, 200, log);
    if (name === 'set') { for (const [k, v] of Object.entries(arg)) state[k] = k === 'delayMs' ? { ...state.delayMs, ...v } : v; }
    else if (name === 'release') { held.verdict = arg.apply !== false; for (const h of held.splice(0)) h.resolve(); }
    else if (name === 'browser-login') login(arg.username); // the owner logs in to the site in his browser: every other session ends
    else if (name === 'reset') { runs.length = 0; log.length = 0; sessions.clear(); held.length = 0; for (const u of users.values()) u.failures = 0; Object.assign(state, { delayMs: { login: 0, input: 0, result: 0 }, holdResult: false, rejectReplay: false, rateLimitLogin: false, failNext: false }); }
    else return send(res, 404, { error: 'NO_CONTROL' });
    send(res, 200, { ok: true });
  }

  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`, state, log, runs,
    set: patch => { for (const [k, v] of Object.entries(patch)) state[k] = k === 'delayMs' ? { ...state.delayMs, ...v } : v; },
    release: ({ apply = true } = {}) => { held.verdict = apply; for (const h of held.splice(0)) h.resolve(); },
    browserLogin: username => login(username),
    tokens: () => [...sessions.keys()],
    close: () => new Promise(resolve => { for (const h of held.splice(0)) h.resolve(); server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '8880' }, account: { type: 'string', multiple: true } } });
  const accounts = values.account?.length ? Object.fromEntries(values.account.map(a => a.split(/:(.*)/s).slice(0, 2))) : undefined;
  const s = await startStandIn({ port: Number(values.port), accounts });
  console.log(`upstream stand-in on ${s.url}`);
}
