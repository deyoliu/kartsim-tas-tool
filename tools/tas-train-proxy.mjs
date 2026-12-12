// The training service as the page sees it, for the dev server (the exe does the same in app/src/train.rs):
// /api/train/* goes to training/service.py on 127.0.0.1. When nothing answers and training/.venv has its Python, the
// service is started once (hidden, detached) and the request retried for a few seconds; otherwise GET /api/train/state
// is answered here with installed: false and the catalog from training/catalog.json (this computer cannot train yet).
// Environment: KARTSIM_TRAIN_PORT (8805), KARTSIM_TRAIN_ROOT (the service's --root), KARTSIM_TRAIN_PYTHON (the venv's python).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const project = path.resolve(fileURLToPath(import.meta.url), '../..');
const port = Number(process.env.KARTSIM_TRAIN_PORT) || 8805;
const python = process.env.KARTSIM_TRAIN_PYTHON || path.join(project, 'training/.venv/Scripts/python.exe');
const service = path.join(project, 'training/service.py');
const STARTUP_WAIT_MS = 12000, RETRY_AFTER_MS = 60000;
let gaveUp = 0, starting = null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The trainer's folder: training/trainer.json's "root", else training/runtime (where the install of #23 puts everything). */
export function trainerRoot() {
  let root = path.join(project, 'training/runtime');
  try { root = JSON.parse(fs.readFileSync(path.join(project, 'training/trainer.json'), 'utf8')).root ?? root; } catch { /* no trainer.json */ }
  return root;
}

/** The game's files of the trainer (training/trainer.json): <root>/kart-train/webclone/site, or null. */
export function trainerSite() {
  const site = path.join(trainerRoot(), 'kart-train/webclone/site');
  return fs.existsSync(site) ? site : null;
}

function raw(method, target, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 30000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

const canStart = () => fs.existsSync(python) && fs.existsSync(service);

async function startService() {
  const args = [service, 'start', '--port', String(port), ...(process.env.KARTSIM_TRAIN_ROOT ? ['--root', process.env.KARTSIM_TRAIN_ROOT] : [])];
  spawnSync(python, args, { cwd: path.join(project, 'training'), windowsHide: true, stdio: 'ignore' });
  for (const end = Date.now() + STARTUP_WAIT_MS; Date.now() < end; await sleep(400)) {
    try { await raw('GET', '/api/train/state', ''); return true; } catch { /* not yet */ }
  }
  gaveUp = Date.now();
  return false;
}

async function call(method, target, body) {
  try { return await raw(method, target, body); } catch (down) {
    if (!['ECONNREFUSED', 'ETIMEDOUT'].includes(down.code) || !canStart()) throw down;
  }
  starting ??= (Date.now() - gaveUp < RETRY_AFTER_MS ? Promise.resolve(false) : startService()).finally(() => { starting = null; });
  if (!await starting) throw new Error('the service is not there');
  return raw(method, target, body);
}

/** The catalog of the page's menu from the rows of training/catalog.json: what Catalog.to_json (training/kt_service/model.py) answers; training/tests/offline-catalog-cases.json keeps the three copies (this, that and app/src/train.rs) equal. */
export function offlineCatalog(catalog) {
  const tracks = (catalog.tracks ?? []).filter(t => t.status !== 'excluded'), karts = (catalog.karts ?? []).filter(k => k.status !== 'excluded');
  return { themes: Object.fromEntries(tracks.map(t => [t.theme ?? '', t.themeTitle ?? ''])),
    tracks: tracks.map(t => ({ id: t.id, name: t.name, laps: t.laps ?? 2, theme: t.theme ?? '', type: t.type ?? 'speed', status: t.status ?? 'unverified', note: t.pending?.text ?? null })),
    karts: karts.map(k => ({ id: k.id, name: k.name, status: k.status ?? 'unverified', note: k.pending?.text ?? null })) };
}

function offlineState() {
  let catalog = {};
  try { catalog = JSON.parse(fs.readFileSync(path.join(project, 'training/catalog.json'), 'utf8')); } catch { /* no catalog */ }
  return { installed: false, missing: ['service'], offline: true, settings: { cpu: 'half', onClose: 'ask' }, catalog: offlineCatalog(catalog), combos: [], active: null,
    machine: { cpuPercent: 0, memoryUsedMb: 0, memoryTotalMb: 0, logicalCores: 0 } };
}

/** Handles one /api/train/* request (Node http req/res); a POST only from a page on this computer (the dev page sits on another port than this server). */
export async function serveTrain(req, res) {
  const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(data); };
  const target = req.url, route = target.split('?')[0], post = req.method === 'POST';
  if (!route.startsWith('/api/train/') || /[\x00-\x20\x7f]/.test(target)) return send(404, JSON.stringify({ error: 'no route' }));
  if (post && req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)) return send(403, JSON.stringify({ error: 'same origin only' }));
  const chunks = [];
  for await (const c of req) { chunks.push(c); if (Buffer.concat(chunks).length > 64 * 1024) return send(400, JSON.stringify({ error: 'too large' })); }
  try {
    const answer = await call(req.method, target, Buffer.concat(chunks));
    send(answer.status, answer.body);
  } catch {
    if (!post && route === '/api/train/state') send(200, JSON.stringify(offlineState()));
    else send(503, JSON.stringify({ error: '這台電腦的訓練服務沒有開，還不能訓練' }));
  }
}
