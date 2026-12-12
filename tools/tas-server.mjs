// TAS server: one race with editable inputs, telemetry, bruteforce jobs and export, as a JSON API on
// 127.0.0.1 only. The browser tool (tas/) proxies /api here. Design: docs/tas-design.md.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/tas-server.mjs [--port 8791] [--inputs <frames.json>] [--track desert_R01] [--vehicle 1587] [--laps 2]
//
//   GET  /api/boot                       { track, vehicle, laps, ready }, answered at once: the server listens before the
//                                        race is built (~10 s), so the page loads its 3D scene meanwhile; every other
//                                        route waits for the race
//   GET  /api/info                       race, finish, last re-simulation, bruteforce state
//   GET  /api/inputs                     Frame[]
//   GET  /api/map                        the track from above: road/wall triangles, section centre lines, route gates, our checkpoints (tas-checkpoints.mjs)
//   GET  /api/telemetry?from=&to=        columns (see tas-session.mjs COLUMNS) for frames from..to
//   POST /api/inputs   { inputs }        replace all inputs; re-simulates from the first changed frame
//   POST /api/edit     { from, frames, removed? }   replace frames [from, from + removed) by `frames`
//   POST /api/open     { track, vehicle, laps, inputs? }   new race
//   POST /api/export   { name, inputs? } text + frames.json + .ksv into runs/tas/, verified in a fresh race
//   GET  /api/download?name=<file>       a file of runs/tas/
//   POST /api/bf/start { params, inputs?, workers? }       -> { job }
//   GET  /api/bf?job=&since=             status, progress, improvements after index `since`
//   GET  /api/bf/result?job=&id=         the inputs of one improvement
//   POST /api/bf/stop  { job }
//   POST /api/advance/start { params, inputs?, workers? }  -> { job }   auto-advance (tools/tas-advance.mjs)
//   GET  /api/advance?job=&since=        status, the window being searched, finished windows after index `since`, report
//   GET  /api/advance/result?job=        the stitched inputs so far (at the end: up to the finish)
//   POST /api/advance/stop { job }
//   GET|POST /api/train/*                the training service of this computer (training/service.py), forwarded; tas-train-proxy.mjs
//   GET  /api/cards[/track|kart/<id>]    the game's track cards and garage kart cards for the pickers (tas-cards.mjs)
//   GET|POST /api/upstream/account       the upstream KartSim account lives in the exe only: GET answers { available: false }, POST is refused
//   GET  /api/training                   { trainers, processes, paused }: an AI training (train.py) on this machine (#9)
//   POST /api/training { action: 'pause' | 'resume' }   suspend or resume it (tools/training-pause.ps1)
// Every mutating response carries `summary` and `telemetry` from the first changed frame on.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { TasSession, validateInputs, trackMap } from './tas-session.mjs';
import { startBruteforce } from './tas-bruteforce.mjs';
import { startAdvance } from './tas-advance.mjs';
import { exportRace, EXPORT_DIR } from './tas-export.mjs';
import { serveTrain } from './tas-train-proxy.mjs';
import { serveCards } from './tas-cards.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const say = line => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
const { values: opt } = parseArgs({ options: {
  port: { type: 'string', default: '8791' }, inputs: { type: 'string', default: path.join(root, 'runs/demo/desert-117344.frames.json') },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' },
} });

const seed = fs.existsSync(opt.inputs) ? JSON.parse(fs.readFileSync(opt.inputs, 'utf8')) : undefined;
let session = null;
const booting = TasSession.create({ track: opt.track, vehicle: opt.vehicle, laps: opt.laps, inputs: seed }).then(s => {
  session = s;
  say(`race ${session.track} kart ${session.vehicle} laps ${session.laps}: ${session.inputs.length} frames, finish ${session.seconds}`);
});
booting.catch(e => say(`race failed: ${e?.stack ?? e}`));

// ------------------------------------------------------------------ bruteforce jobs
const jobs = new Map();
let jobCount = 0;
function startJob(body) {
  for (const j of jobs.values()) if (j.status === 'running') throw new Error('已經有一個暴力搜尋在跑，先停止它');
  const inputs = body.inputs ? validateInputs(body.inputs) : session.inputs;
  const params = body.params ?? {};
  const workers = Math.max(1, Math.min(4, Number(body.workers ?? 2)));
  const id = `bf${++jobCount}`;
  const job = { id, status: 'running', params, workers, results: [], progress: {}, baseline: null, error: null, handles: [], started: Date.now() };
  jobs.set(id, job);
  let open = workers;
  for (let w = 0; w < workers; w++) {
    const handle = startBruteforce({ track: session.track, vehicle: session.vehicle, laps: session.laps, inputs, params: { ...params, seed: (params.seed ?? 1) + w * 7919 } }, m => {
      if (m.type === 'ready') job.baseline = m.baseline;
      else if (m.type === 'improvement') {
        const { inputs: found, ...summary } = m;
        job.results.push({ ...summary, index: job.results.length, worker: w, inputs: found });
        say(`${id} w${w} improvement ${m.previous} -> ${m.text} (${m.notes.join(', ')})`);
      } else if (m.type === 'progress') job.progress[w] = m;
      else if (m.type === 'error') { job.error = m.message; say(`${id} w${w} error ${m.message}`); }
      if (m.type === 'done' || m.type === 'error') { if (--open === 0) { job.status = job.error && !job.results.length ? 'error' : 'done'; say(`${id} ${job.status}`); } }
    });
    job.handles.push(handle);
  }
  return job;
}

/** Auto-advance: the windows are searched one after the other; `inputs` always holds the stitched best so far. */
function startAdvanceJob(body) {
  for (const j of jobs.values()) if (j.status === 'running') throw new Error('已經有一個暴力搜尋在跑，先停止它');
  const inputs = body.inputs ? validateInputs(body.inputs) : session.inputs;
  const params = { ...(body.params ?? {}), workers: Number(body.workers ?? body.params?.workers ?? 2) };
  if (params.plan === 'checkpoints') {
    params.checkpoints ??= trackMap(session.race.world).checkpoints.gates; // the page sends its edited ones
    const policy = path.join(root, 'runs', 'ai', `${session.track}.policy.json`); // training/tools/export_policy.py
    if (params.policy === undefined && fs.existsSync(policy)) params.policy = policy;
  }
  const job = { kind: 'advance', status: 'running', params, windows: [], plan: null, progress: null, initial: null, report: null, error: null, inputs, started: Date.now() };
  const handle = startAdvance({ track: session.track, vehicle: session.vehicle, laps: session.laps, inputs, params }, m => {
    if (m.type === 'opened') job.initial = m.initial;
    else if (m.type === 'plan') job.plan = m;
    else if (m.type === 'progress') job.progress = m;
    else if (m.type === 'window') {
      const { inputs: stitched, ...window } = m;
      if (stitched) job.inputs = stitched;
      job.windows.push(window); job.plan = null; job.progress = null;
      say(`${job.id} window ${m.index} frames ${m.from}-${m.to} score ${JSON.stringify(m.score)}: ${m.error ?? m.skipped ?? `${(m.gainSeconds ?? 0).toFixed(3)} s`}`);
    } else if (m.type === 'done') { job.report = m.report; job.inputs = m.report.inputs; }
  });
  job.id = `adv${++jobCount}`; // only now: bad params throw above, before the job exists
  jobs.set(job.id, job);
  job.handle = handle;
  handle.done.then(report => { job.status = report.error ? 'error' : 'done'; job.error = report.error ?? null; say(`${job.id} ${job.status}`); });
  return job;
}

function advanceView(job, since) {
  const { inputs, ...report } = job.report ?? {};
  return { job: job.id, status: job.status, params: job.params, error: job.error, elapsed: (Date.now() - job.started) / 1000, initial: job.initial,
    plan: job.plan, progress: job.progress, windows: job.windows.slice(since), report: job.report ? report : null };
}

function jobView(job, since) {
  const sum = key => Object.values(job.progress).reduce((n, p) => n + (p[key] ?? 0), 0);
  return { job: job.id, status: job.status, params: job.params, workers: job.workers, baseline: job.baseline, error: job.error,
    elapsed: (Date.now() - job.started) / 1000, evals: sum('evals'), accepted: job.results.length,
    rejects: Object.values(job.progress).reduce((r, p) => { for (const [k, v] of Object.entries(p.rejects ?? {})) r[k] = (r[k] ?? 0) + v; return r; }, {}),
    results: job.results.slice(since).map(({ inputs, ...r }) => r) };
}

// ------------------------------------------------------------------ http
const send = (res, code, body, type = 'application/json') => {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(data);
};
const readBody = req => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > 64e6) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('bad JSON')); } });
});
const changed = from => ({ summary: session.summary(), from, telemetry: session.telemetry(from) });

function advanceJob(id) {
  const job = jobs.get(id);
  if (!job || job.kind !== 'advance') throw new Error('no such auto-advance job');
  return job;
}
function bfJob(id) {
  const job = jobs.get(id);
  if (!job || job.kind === 'advance') throw new Error('no such bruteforce job (auto-advance jobs are under /api/advance)');
  return job;
}

/** tools/training-pause.ps1 with -Status, -Pause or -Resume; hidden (windowsHide: CREATE_NO_WINDOW). */
const training = flag => new Promise((resolve, reject) => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
  fileURLToPath(new URL('./training-pause.ps1', import.meta.url)), flag], { windowsHide: true, timeout: 60000 }, (error, stdout, stderr) => {
  if (error) return reject(new Error(String(stderr || error.message).trim()));
  resolve(stdout.trim());
}));

const routes = {
  'GET /api/boot': () => session ? { track: session.track, vehicle: session.vehicle, laps: session.laps, ready: true }
    : { track: opt.track, vehicle: Number(opt.vehicle), laps: Number(opt.laps), ready: false },
  'GET /api/info': () => ({ ...session.summary(), discovery: session.discovery, exportDir: EXPORT_DIR, frameMs: 16 }),
  'GET /api/inputs': () => ({ inputs: session.inputs }),
  'GET /api/map': () => trackMap(session.race.world),
  'GET /api/telemetry': (q) => session.telemetry(Number(q.get('from') ?? 0), Number(q.get('to') ?? session.simulated)),
  'POST /api/inputs': body => { const from = session.setInputs(validateInputs(body.inputs)); return changed(from); },
  'POST /api/edit': body => {
    const from = Number(body.from);
    if (!Number.isInteger(from) || from < 0) throw new Error('from must be a frame number');
    const frames = validateInputs(body.frames ?? []);
    return changed(session.edit(from, frames, body.removed === undefined ? frames.length : Number(body.removed)));
  },
  'POST /api/open': async body => {
    for (const j of jobs.values()) if (j.status === 'running') throw new Error('先停止暴力搜尋');
    session = await TasSession.create({ track: body.track ?? session.track, vehicle: body.vehicle ?? session.vehicle,
      laps: body.laps ?? session.laps, inputs: body.inputs ? validateInputs(body.inputs) : undefined });
    return changed(0);
  },
  'POST /api/export': async body => {
    const inputs = body.inputs ? validateInputs(body.inputs) : session.inputs;
    const out = await exportRace({ track: session.track, vehicle: session.vehicle, laps: session.laps, inputs, name: body.name });
    say(`export ${JSON.stringify(out.verify)}`);
    return { files: Object.fromEntries(Object.entries(out.files).map(([k, f]) => [k, path.basename(f)])), dir: EXPORT_DIR, verify: out.verify };
  },
  'POST /api/bf/start': body => ({ job: startJob(body).id }),
  'GET /api/bf': q => jobView(bfJob(q.get('job')), Number(q.get('since') ?? 0)),
  'GET /api/bf/result': q => {
    const result = bfJob(q.get('job')).results[Number(q.get('id'))];
    if (!result) throw new Error('no such result');
    return { inputs: result.inputs, text: result.text, notes: result.notes };
  },
  'POST /api/advance/start': body => ({ job: startAdvanceJob(body).id }),
  'GET /api/advance': q => advanceView(advanceJob(q.get('job')), Number(q.get('since') ?? 0)),
  'GET /api/advance/result': q => ({ inputs: advanceJob(q.get('job')).inputs }),
  'POST /api/advance/stop': body => { const job = advanceJob(body.job); job.handle.stop(); return { job: job.id, status: job.status }; },
  'GET /api/training': async () => { const out = await training('-Status'); return JSON.parse(out.slice(out.lastIndexOf('{'))); },
  'POST /api/training': async body => {
    if (body.action !== 'pause' && body.action !== 'resume') throw new Error("action 要是 'pause' 或 'resume'");
    return { message: await training(body.action === 'pause' ? '-Pause' : '-Resume') };
  },
  'POST /api/bf/stop': body => {
    const job = bfJob(body.job);
    for (const h of job.handles) h.stop();
    return { job: job.id, status: job.status };
  },
};

const server = http.createServer(async (req, res) => {
  try {
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return send(res, 403, { error: 'localhost only' });
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/train/')) return await serveTrain(req, res); // the training service of this computer; does not wait for the race
    if (url.pathname === '/api/cards' || url.pathname.startsWith('/api/cards/')) return serveCards(req, res, root); // pictures of tracks and karts (tas-cards.mjs)
    // The upstream account is kept by the exe only (app/src/upstream.rs); here the page learns that it cannot be saved.
    if (url.pathname === '/api/upstream/account') return req.method === 'GET' ? send(res, 200, { available: false, account: '', hasPassword: false }) : send(res, 400, { error: '只有 exe 能存' });
    if (url.pathname !== '/api/boot') await booting;
    if (req.method === 'GET' && url.pathname === '/api/download') {
      const file = path.join(EXPORT_DIR, path.basename(url.searchParams.get('name') ?? ''));
      if (!fs.existsSync(file)) return send(res, 404, { error: 'no such file' });
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}` });
      return res.end(fs.readFileSync(file));
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { error: `no route ${req.method} ${url.pathname}` });
    const body = req.method === 'POST' ? await readBody(req) : url.searchParams;
    send(res, 200, await route(body));
  } catch (error) {
    send(res, 400, { error: String(error?.message ?? error) });
  }
});
server.listen(Number(opt.port), '127.0.0.1', () => say(`tas-server http://127.0.0.1:${opt.port}`));
