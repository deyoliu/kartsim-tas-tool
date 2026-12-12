// The game's own pictures for the pickers, dev mode (the exe's twin is app/src/cards.rs; read its header for what the files are):
//   GET /api/cards                       { tracks: { <track id>: <8 hex of the file name> }, karts: { <item id>: … } }
//   GET /api/cards/track/<id>?v=<hex>    the picture, cached for good (the file name carries a hash of the content)
//   GET /api/cards/kart/<item id>?v=<hex>
// Files: server-go/admin-ui/src/assets/{track,vehicle}-previews under <root>/external/KartSim, then under the trainer's folder (the install of
// #23 unpacks the same two folders there from the pinned KartSim source archive); the first one wins for an id. Without them the list is empty.
import fs from 'node:fs';
import path from 'node:path';
import { trainerRoot } from './tas-train-proxy.mjs';

const ASSETS = 'server-go/admin-ui/src/assets';
let held = null;

const readObject = file => { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
/** The index names a file by its hash; anything else would let a bad index leave the folder. */
const safe = name => typeof name === 'string' && name.length <= 64 && name.endsWith('.webp') && /^[A-Za-z0-9.]+$/.test(name);

/** Adds what one assets folder has; an id that is already in the index keeps its first file. */
function readAssets(index, assets) {
  const tracks = path.join(assets, 'track-previews'), karts = path.join(assets, 'vehicle-previews');
  const files = readObject(path.join(tracks, 'index.json')), meta = readObject(path.join(tracks, 'metadata.json'));
  if (files && meta) for (const [id, name] of Object.entries(files)) if (!index.tracks.has(id) && meta[id]?.kind === 'card' && safe(name) && fs.existsSync(path.join(tracks, name))) index.tracks.set(id, { file: path.join(tracks, name), name });
  const vehicles = readObject(path.join(karts, 'index.json'));
  if (vehicles) for (const [key, name] of Object.entries(vehicles)) {
    const id = /^catalog:3:(\d+)$/.exec(key)?.[1];
    if (id && !index.karts.has(id) && safe(name) && fs.existsSync(path.join(karts, name))) index.karts.set(id, { file: path.join(karts, name), name });
  }
}

function readIndex(root) {
  const index = { tracks: new Map(), karts: new Map() };
  readAssets(index, path.join(root, 'external/KartSim', ASSETS));
  readAssets(index, path.join(trainerRoot(), ASSETS));
  return index;
}

/** Read once; a half answer (no tracks or no karts) is not kept, so pictures that appear later (the install unpacks them) are found. */
function indexOf(root) {
  if (held) return held;
  const made = readIndex(root);
  if (made.tracks.size && made.karts.size) held = made;
  return made;
}

export function serveCards(req, res, root) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const index = indexOf(root);
  if (req.method !== 'GET') { res.writeHead(405, { 'content-type': 'text/plain' }); return res.end('GET only'); }
  if (url.pathname === '/api/cards') {
    const list = map => Object.fromEntries([...map].map(([id, { name }]) => [id, name.slice(0, 8)]));
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ tracks: list(index.tracks), karts: list(index.karts) }));
  }
  const m = /^\/api\/cards\/(track|kart)\/([^/]+)$/.exec(url.pathname);
  const found = m && (m[1] === 'track' ? index.tracks : index.karts).get(decodeURIComponent(m[2]));
  if (!found) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no such picture'); }
  res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'max-age=31536000, immutable' });
  res.end(fs.readFileSync(found.file));
}
