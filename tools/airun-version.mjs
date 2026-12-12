// The runtimeVersion this tool's game page reports for a run it raced with upstream's AI-race code (issue #11, tas/src/game/airun.ts).
//
// Upstream builds the value in client/vite.config.ts aiRuntimeVersion(): "p3553-ai1-" + the first 16 hex of a SHA-256 over every non-test
// .ts/.js/.json/.csv file under client/src/{app, driving, physics, input, world, vehicle, timeattack, game/ghost, resources, generated}
// (sorted by name within each folder, the path and then the bytes) and then the resource manifest mirror/__p3553/resources, and hands it to
// the bundle as the define __AI_RUNTIME_VERSION__ (timeattack/ai-race.ts reads it into the result). Our client/src is upstream ca6a07c plus
// the official trainer's patches, so the live site's value cannot be ours: this makes the same kind of value over our tree and puts the
// tool's tag in it, "p3553-ai1-tas-<16 hex>", so a row says which build raced it and upstream can tell it apart.
// Differences from upstream's function, all deliberate: the tag; carriage returns are left out of every file (a Windows checkout has CRLF
// line ends, and the value must not depend on that); a missing folder or manifest throws. The hash covers upstream's own game code and
// the manifest, not tas/ (the page only drives that code; its Vite plugins change drawing, not the physics).
// tas/vite.config.mjs puts the value in the page as __AI_RUNTIME_VERSION__, so ai-race.ts needs no change.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const HASHED_FOLDERS = ['app', 'driving', 'physics', 'input', 'world', 'vehicle', 'timeattack', 'game/ghost', 'resources', 'generated'];
export const TAG = 'p3553-ai1-tas-';

const withoutCr = bytes => (bytes.includes(13) ? Buffer.from(bytes.filter(b => b !== 13)) : bytes);

/** @param {{ src: string, manifest: string }} where src = client/src, manifest = mirror/__p3553/resources */
export function aiRuntimeVersion({ src, manifest }) {
  const hash = crypto.createHash('sha256');
  const walk = relative => {
    for (const entry of fs.readdirSync(path.join(src, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else if (!/\.test\./.test(name) && /\.(ts|js|json|csv)$/.test(name)) hash.update(name).update(withoutCr(fs.readFileSync(path.join(src, name))));
    }
  };
  for (const folder of HASHED_FOLDERS) walk(folder);
  hash.update(withoutCr(fs.readFileSync(manifest)));
  return `${TAG}${hash.digest('hex').slice(0, 16)}`;
}
