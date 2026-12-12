// A kart's real visual settings and collision box, which the physics depends on.
//
// kart-ai-lab builds every kart with placeholders: visual { autoChargeLowSpeed 100, wheelPosition
// 0.85 } and a 0.9 x 1.5 m collision box. The game reads the visual settings from the kart's
// kart_/<folder>/param@cn.xml (else param.xml; defaults from the release parser) and builds the box
// from the spec's footprint: half width min(footprintExtent0, 0.98), half length footprintExtent1
// (findings of ryan910707/kartai, sim/kart.ts and sim/kart-resources.ts).
//
// The param files live in the LFS data packs, which training machines do not have, so extract once
// into tools/kart-visual/<id>.json (gitignored: derived from the game resources):
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/kart-visual.mjs 1587
// It names the pack parts it needs; fetch them with
//   git -C external/KartSim lfs pull --include="mirror/p3553/<part>"
//
// The transform animation also needs each kart's animation clip lengths (tools/transform-animation.mjs):
// tools/kart-clips.json, per kart the maximum key time of its state 0-6 KartSequence clips, the way the game's
// kart animation reads them. It is taken from the official trainer's kart profiles (kart-train
// webclone/KartSim-src/client/kart-profiles.json, built from the same resources by its kart-profiles.ts). The same file
// gives each kart model's half width and half length (box), which the game uses as the collision box when the spec row has
// no footprint (every 迅 kart but 1587):
//   node tools/kart-visual.mjs --clips <kart-profiles.json>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { KARTSIM, openArchive } from './archive-reader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, 'kart-visual');
const CLIPS = path.join(HERE, 'kart-clips.json');
let clips;

/** { transformTime, autoChargeLowSpeed, isTransformAutoCharge, wheelPosition, driftGaugeReset, clipMs, box } (clipMs[state] in ms; a missing state has no clip; box: the model's [half width, half length] in m) */
export function kartVisual(kartId) {
  const file = path.join(CACHE, `${kartId}.json`);
  if (!fs.existsSync(file)) throw new Error(`${file} missing: run tools/kart-visual.mjs ${kartId} (see its header)`);
  clips ??= JSON.parse(fs.readFileSync(CLIPS, 'utf8'));
  return { ...JSON.parse(fs.readFileSync(file, 'utf8')), clipMs: clips.clips[kartId], box: clips.boxes?.[kartId] };
}

export function kartCollision(spec, box) {
  const width = Math.fround(spec.footprintExtent0 ?? 0) || Math.fround(box?.[0] ?? 0), length = Math.fround(spec.footprintExtent1 ?? 0) || Math.fround(box?.[1] ?? 0);
  if (!width || !length) return { rawHalfWidth: 0.9, rawHalfLength: 1.5, scaleX: 1, scaleY: 1, rawHeight: 1 };
  return { rawHalfWidth: Math.min(width, Math.fround(0.98)), rawHalfLength: length, scaleX: 1, scaleY: 1, rawHeight: 1 };
}

const formats = () => import(pathToFileURL(path.join(KARTSIM, 'client/src/generated/formats.js')).href);

export async function kartFolder(kartId) {
  const { read } = await openArchive();
  const { x1: parseXml, j0: attr } = await formats();
  let folder;
  for (const table of ['etc_/itemTable.kml', 'etc_/itemTable@cn.xml']) {
    const bytes = await read(table);
    for (const node of bytes ? parseXml(bytes).root.children : [])
      if (node.name === 'kart' && Number(attr(node, 'id')) === kartId) folder = attr(node, 'name') ?? folder;
  }
  if (!folder) throw new Error(`kart ${kartId} is not in the item table`);
  return folder;
}

export async function extract(kartId) {
  const { read } = await openArchive();
  const { x1: parseXml, j0: attr } = await formats();
  const folder = await kartFolder(kartId);
  const bytes = await read(`kart_/${folder}/param@cn.xml`) ?? await read(`kart_/${folder}/param.xml`);
  if (!bytes) throw new Error(`kart_/${folder} has no param.xml`);
  const root = parseXml(bytes).root, text = key => attr(root, key);
  const number = (key, fallback) => /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text(key)?.trim() ?? '') ? Number(text(key)) : fallback;
  const bool = (key, fallback) => text(key) === undefined ? fallback : /^(true|1)$/i.test(text(key).trim());
  // Defaults follow the release parser (generated/vehicle.js `cv`).
  return { kartId, folder,
    transformTime: Math.trunc(number('TransformTime', 0)),
    autoChargeLowSpeed: Math.fround(number('autoChargeLowSpeed', 999999)),
    isTransformAutoCharge: bool('isTransformAutoCharge', true),
    wheelPosition: Math.fround(number('WheelPosition', 0.8)),
    driftGaugeReset: bool('DriftGaugeReset', true) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--clips') {
  const { profiles } = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const { gameVehicles } = await import('./kart-vehicles.mjs');
  const out = {}, boxes = {};
  for (const { id } of gameVehicles()) {
    const clip = profiles[id]?.clipMs;
    if (!clip) continue;
    const states = Object.keys(clip).map(Number).sort((a, b) => a - b);
    if (states.some((s, i) => s !== i)) throw new Error(`kart ${id}: clip states ${states} are not 0..n`);
    out[id] = states.map(s => clip[s]);
    const box = profiles[id].box;
    if (box) boxes[id] = [box.rawHalfWidth, box.rawHalfLength];
  }
  const lines = table => Object.entries(table).map(([id, c]) => `"${id}":${JSON.stringify(c)}`).join(',\n');
  fs.writeFileSync(CLIPS, `{"source":"kart-train kart-profiles.json: clipMs (ms per animation state 0-6) and box (the model's half width and half length, m)","clips":{\n${lines(out)}\n},"boxes":{\n${lines(boxes)}\n}}\n`);
  process.stdout.write(`${Object.keys(out).length} karts -> ${CLIPS}\n`);
  process.exit(0);
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const visual = await cacheVisual(Number(process.argv[2] ?? 1587));
  process.stdout.write(JSON.stringify(visual) + '\n');
  process.exit(0);
}

export async function cacheVisual(kartId) {
  const visual = await extract(kartId);
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(path.join(CACHE, `${visual.kartId}.json`), JSON.stringify(visual, null, 2) + '\n');
  return visual;
}
