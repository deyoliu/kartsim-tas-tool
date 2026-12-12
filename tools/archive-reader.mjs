import fs from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { trainerSite } from './tas-train-proxy.mjs';

export const KARTSIM = path.resolve(fileURLToPath(import.meta.url), '../../external/KartSim');
export const MIRROR = path.join(KARTSIM, 'mirror');
export const PARTS = path.join(MIRROR, 'p3553');

export const isReverse = id => /_rvs$/i.test(id);
export const trackFolder = id => id.replace(/_rvs$/i, '');

const inflated = () => inflateSync(fs.readFileSync(path.join(MIRROR, '__p3553/archive-index'))).toString('utf8');

let plain;
export function readIndex() { return plain ??= JSON.parse(inflated()); }

export function readManifest() {
  const { files } = JSON.parse(fs.readFileSync(path.join(MIRROR, '__p3553/resources'), 'utf8'));
  return new Map(files.map(f => [f.name, f.size]));
}

const isPointer = file => fs.statSync(file).size < 1024 && fs.readFileSync(file, 'latin1').startsWith('version https://git-lfs');

export function partFile(name) {
  const site = trainerSite();
  for (const dir of [PARTS, ...(site ? [path.join(site, 'p3553')] : [])]) {
    const file = path.join(dir, name);
    try { if (!isPointer(file)) return file; } catch {}
  }
  return null;
}

export function partState(name, size) {
  const file = partFile(name);
  if (file && fs.statSync(file).size === size) return 'present';
  return fs.existsSync(path.join(PARTS, name)) ? 'pointer' : 'absent';
}

/**
 * The rho5 parts that hold the files of every `track_/<folder>/` and `kart_/<folder>/`:
 * { track: Map(folder lower case -> Map(part name -> size)), kart: same }.
 */
export function partsByFolder() {
  const out = { track: new Map(), kart: new Map() };
  for (const group of readIndex().rho5) {
    const byId = new Map(group.parts.map(p => [p.id, p]));
    for (const file of group.files) {
      const m = /^(track|kart)_\/([^/]+)\//i.exec(file.path ?? '');
      if (!m) continue;
      const part = byId.get(file.partId), kind = m[1].toLowerCase(), folder = m[2].toLowerCase();
      if (!out[kind].has(folder)) out[kind].set(folder, new Map());
      out[kind].get(folder).set(part.name, part.size);
    }
  }
  return out;
}

const u8 = (_k, v) => v && typeof v === 'object' && typeof v.$u8 === 'string' ? Uint8Array.from(Buffer.from(v.$u8, 'base64')) : v;
let opened;
/**
 * { read(virtualPath) }: the bytes of one file of a rho5 pack, undefined when the index has no such file. A part that was
 * not downloaded throws an Error with .part set to its name (the file is an LFS pointer).
 */
export function openArchive() {
  return opened ??= (async () => {
    const { Rho5Reader } = await import(pathToFileURL(path.join(KARTSIM, 'client/src/codecs/rho5.ts')).href);
    const index = JSON.parse(inflated(), u8);
    async function read(virtualPath) {
      for (const group of index.rho5) {
        const record = group.files.find(f => (f.path ?? '').toLowerCase() === virtualPath.toLowerCase());
        if (!record) continue;
        const part = group.parts.find(p => p.id === record.partId);
        const file = partFile(part.name);
        if (!file || fs.statSync(file).size !== part.size) {
          throw Object.assign(new Error(`${part.name} is an LFS pointer: git -C external/KartSim lfs pull --include="mirror/p3553/${part.name}"`), { part: part.name });
        }
        const buffer = fs.readFileSync(file);
        const reader = new Rho5Reader({ ...group, parts: [part], files: group.files.filter(f => f.partId === part.id) }, [{
          name: part.name, size: part.size, arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length),
          slice: (s = 0, e = part.size) => ({ arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset + s, buffer.byteOffset + e) }),
        }]);
        return reader.readRecord(record);
      }
      return undefined;
    }
    return { read };
  })();
}
