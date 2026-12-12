// Every track of the game for the tool's physics (issue #24). kart-ai-lab only allows eight hard-coded tracks and only reads
// a track from its own container track_<id>.rho. The game has 796 tracks, and 487 of them keep their track.1s in a rho5 pack
// (DataPack1-4) instead, found through the archive index.
// The checks are the ones loadTrack makes, with its own messages (tools/tas-verify-track.mjs sorts them into reasons).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { KARTSIM, PARTS, partFile, openArchive, trackFolder, isReverse } from './archive-reader.mjs';
import { baseTransform, composeMatrix, multiply } from './moving-obstacles.mjs';
import { routeLoop } from './route-loop.mjs';

const DIRECTORY = path.join(KARTSIM, 'server-go/internal/data/economy/track-directory.json');

/** All tracks of the game: [{ id, title, theme, themeTitle, gameType: speed | item, reverse, difficulty, aliases }]. */
export function gameTracks() { return JSON.parse(fs.readFileSync(DIRECTORY, 'utf8')).tracks; }

export function registerGameTracks(TRACK_IDS) {
  const known = new Set(TRACK_IDS);
  for (const t of gameTracks()) if (!known.has(t.id)) TRACK_IDS.push(t.id);
}

const container = folder => `track_${folder}.rho`;

async function modelNames(id) {
  const { isXmasTrack } = await import(pathToFileURL(path.join(KARTSIM, 'client/src/resources/xmas-theme.ts')).href);
  // The game's xmasTrackModelPath: a reverse Christmas track races track_xmas_rvs.1s when its folder ships one.
  const plain = isReverse(id) ? 'track_rvs.1s' : 'track.1s';
  return isXmasTrack(id) ? [plain.replace('track', 'track_xmas'), plain] : [plain];
}

/** The first of `names` that a track folder holds (its own container, else a DataPack): { name, bytes } or undefined. */
async function folderFile(r, folder, names) {
  const name = container(folder), file = partFile(name);
  if (!file && fs.existsSync(path.join(PARTS, name))) throw Object.assign(new Error(`${name} 还没有下载`), { part: name });
  if (!file) {
    const archive = await openArchive();
    for (const wanted of names) { const bytes = await archive.read(`track_/${folder}/${wanted}`); if (bytes) return { name: wanted, bytes }; }
    return undefined;
  }
  const b = fs.readFileSync(file), idx = r.indexes.rho.find(entry => entry.name === name);
  if (!idx) throw new Error('资源索引缺少这张赛道');
  const copy = a => Uint8Array.from(a).buffer;
  const reader = new r.RhoReader({ name, size: b.length, arrayBuffer: async () => copy(b),
    slice: (s = 0, e = b.length) => ({ arrayBuffer: async () => copy(b.subarray(s, e)) }) }, idx);
  const record = names.map(wanted => reader.files.find(f => f.path.toLowerCase() === wanted)).find(Boolean);
  return record && { name: record.path.toLowerCase(), bytes: await reader.readRecord(record) };
}

const bml = () => import(pathToFileURL(path.join(KARTSIM, 'client/src/codecs/binary-xml.ts')).href);

let rails;
/** track_common's rail.bml as the game reads it (generated/vehicle.js d30): { records, defaultConfig }, speeds in m/s. */
function railRegistry(r) {
  return rails ??= (async () => {
    const file = await folderFile(r, 'common', ['rail.bml']);
    if (!file) return undefined;
    const { decodeBinaryXml, attribute } = await bml(), f = Math.fround, KMH = f(3.5999999046325684);
    const number = (node, name, fallback) => { const text = attribute(node, name), n = Number(text); return f(text === undefined || text.trim() === '' || !Number.isFinite(n) ? fallback : n); };
    const root = decodeBinaryXml(new Uint8Array(file.bytes));
    if (root.name.toLowerCase() !== 'raillist') throw new Error('rail.bml 根节点不是目标 railList 布局');
    const records = root.children.filter(node => node.name.toLowerCase() === 'rail').map(node => ({
      id: attribute(node, 'id') ?? '',
      minVelocity: f(number(node, 'minVelocity', 50) / KMH), maxVelocity: f(number(node, 'maxVelocity', 300) / KMH),
      accelFactor: number(node, 'accelFactor', 1), resistFactor: number(node, 'resistFactor', 1), gravityFactor: number(node, 'gravityFactor', 0.5) }));
    return { records, defaultConfig: { minVelocity: f(f(50) / KMH), maxVelocity: f(f(300) / KMH), accelFactor: f(1), resistFactor: f(1), gravityFactor: f(0.5) } };
  })();
}

/** How close a kart must come to a rail to be caught (generated/vehicle.js y30, p30): 10 m when the track's warp is the fairy kind, else 4. */
async function railCaptureDistance(r, id, model) {
  const config = await folderFile(r, trackFolder(id), ['track.bml', 'track.xml']);
  if (!config) return Math.fround(4);
  if (config.name !== 'track.bml') throw new Error('track.xml 的赛道设定还没有读取');
  const { decodeBinaryXml, attribute } = await bml(), filename = model.replace(/\.1s$/i, '').replace(/_rvs$/, '');
  const track = decodeBinaryXml(new Uint8Array(config.bytes)).children.find(node => attribute(node, 'filename') === filename);
  const warp = track?.children.find(node => node.name === 'warp');
  return Math.fround(warp && attribute(warp, 'inType') === 'fairy' ? 10 : 4);
}

function withoutDecorations(parsed, issues) {
  const decoration = new Set();
  for (const object of parsed.root?.trackObjects ?? []) {
    if (object.kind !== 'ToMovableObject') continue;
    const raw = object.property?.children.find(child => child.name === 'object')?.attributes.find(a => a.name === 'type')?.value;
    const end = raw?.indexOf('\0') ?? -1, type = raw === undefined ? undefined : raw.slice(0, end < 0 ? raw.length : end);
    if (type === undefined || type === '' || type === 'dummy') decoration.add(object.name || `#${object.instanceOrdinal}`);
  }
  return issues.filter(issue => {
    const named = /^ToMovableObject (.+?) 的 object type=(<missing>|<empty>|dummy)(?:\s|$)/.exec(issue);
    return !(named && decoration.has(named[1]));
  });
}

const STILL_NODES = new Set(['Relement', 'ReTriList', 'ReTriStrip']);
/**
 * A road tagged movable that provably never moves (no controller anywhere up its node lineage) is admitted: the official trainer's rule
 * (bench/stationary-roads.ts). Roads that do move stay refused. The trainer joins these faces into the static collision; the game runs every
 * movable road as a MovingTrackSurface instead (vehicle/load-track-map.ts movingRoadTriangles), and the two differ by float rounding, which is
 * enough to part the kart from the game's after a few seconds near such a road (fairy_R02 frame 1454, #24). So the faces go to
 * data.stillRoadTriangles with their own descriptor, and trackWorld gives the world the game's surface for them.
 */
async function settleStillRoads(data) {
  if (!data.deferredRoadTriangles.length) return;
  const { isMovableRoad, roadDescriptorIssue } = await import(pathToFileURL(path.join(KARTSIM, 'client/src/resources/track-road-descriptor.ts')).href);
  const still = (descriptor, mesh) => {
    if (!isMovableRoad(descriptor) || roadDescriptorIssue(descriptor, true)) return false;
    const seen = new Set();
    for (let m = mesh; m; m = m.parent) {
      if (seen.has(m) || !STILL_NODES.has(m.node.className)) return false;
      seen.add(m);
      if ([0, 1, 2].some(slot => m.node.slotOccurrences?.[slot] != null || m.node.slots?.[slot] != null)) return false;
    }
    return true;
  };
  const settled = new Map(), kept = [], moving = [];
  for (const triangle of data.deferredRoadTriangles) {
    const { roadDescriptor: descriptor, origin: { mesh } } = triangle;
    if (!still(descriptor, mesh)) { moving.push(triangle); continue; }
    kept.push(triangle);
    settled.set(mesh, (settled.get(mesh) ?? new Set()).add(descriptor));
  }
  if (!kept.length) return;
  data.stillRoadTriangles = kept;
  data.deferredRoadTriangles = moving;
  data.collisionStats = { ...data.collisionStats, deferredTriangleCount: moving.length };
  data.roadIssues = data.roadIssues.filter(issue => !settled.get(issue.mesh)?.has(issue.descriptor));
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** The world matrix the game's scene gives a model node (resources/track-scene-assembly.js buildNode): identity times each local matrix down the lineage. */
function sceneWorldMatrix(mesh) {
  const lineage = [];
  for (let m = mesh; m; m = m.parent) lineage.unshift(m.node);
  return lineage.reduce((world, node) => multiply(world, composeMatrix(baseTransform(node))), IDENTITY);
}

/**
 * The track's collision world. Still roads get the game's MovingTrackSurface over their nodes' scene matrices, rebased the way the game's
 * resetSceneClock does: vertices and normals from those matrices, zero surface velocity. The matrices never change, so the game's per-frame
 * update (stage-update.ts updateMovingRoads) would publish the same values again and is not run.
 */
async function trackWorld(r, data) {
  const world = new r._L(data, new r.T2());
  if (!data.stillRoadTriangles) return world;
  const { MovingTrackSurface } = await import(pathToFileURL(path.join(KARTSIM, 'client/src/world/moving-track-surface.ts')).href);
  const matrices = new Map(data.stillRoadTriangles.map(t => [t.origin.mesh.node, sceneWorldMatrix(t.origin.mesh)]));
  // resourceVersion is p3553, so the world's OBB query is the p3553 one the game hands the surface.
  world.movingSurface = new MovingTrackSurface(data.stillRoadTriangles, node => matrices.get(node), world.triangleObbQuery, { p3553ObbQuery: world.triangleObbQuery });
  world.movingSurface.rebase();
  return world;
}

const loaded = new Map();
async function loadFromArchive(r, id, sourceHash) {
  if (loaded.has(id)) return loaded.get(id);
  const folder = trackFolder(id), models = await modelNames(id), model = await folderFile(r, folder, models);
  if (!model) throw new Error(partFile(container(folder)) ? `缺少 ${models[0]}` : '资源索引缺少这张赛道');
  const raw = model.bytes, parsed = r.y9(raw);
  // The trainer's mode: a solo race like speed-individual, and moving obstacles the game admits are no runtime issue (tools/moving-obstacles.mjs runs them).
  const data = r.YW(parsed, 'time-attack', { forceReverse: isReverse(id) });
  data.runtimeIssues = withoutDecorations(parsed, data.runtimeIssues);
  await settleStillRoads(data);
  data.resourceVersion = 'p3553'; data.trackId = id;
  if (data.collisionTriangles.some(triangle => r.Ri(triangle.roadDescriptor))) {
    data.railConfig = await railRegistry(r);
    data.railCaptureDistance = await railCaptureDistance(r, id, model.name);
  }
  const validationWorld = await trackWorld(r, data);
  // One lap is the loop of outgoing[0] edges (route-loop.mjs); a fork's other ways and the orphan sections are no part of its length.
  const { loop, orphan, forks } = routeLoop(data.sections, data.firstSection), onLoop = new Set(loop);
  const route = loop.flatMap(i => data.sections[i].frames.map(f => [f.position.x, f.position.z, f.position.y]));
  const gapBefore = {}, gaps = {}; let totalGap = 0;
  const gapTo = (i, to) => {
    const tail = data.sections[i].frames.at(-1).position, next = data.sections[to].frames[0].position;
    return Math.hypot(next.x - tail.x, next.y - tail.y, next.z - tail.z);
  };
  for (const i of loop) {
    gapBefore[i] = totalGap;
    gaps[i] = gapTo(i, data.sections[i].outgoing[0].section);
    totalGap += gaps[i];
  }
  // A way round a fork carries the gaps passed so far along that way, so gapBefore[] is a number on every section the gates lead to.
  for (const { fork, first } of forks) {
    let before = gapBefore[fork] + gapTo(fork, first);
    for (let i = first; !onLoop.has(i); i = data.sections[i].outgoing[0].section) {
      gapBefore[i] = before;
      before += gaps[i] = gapTo(i, data.sections[i].outgoing[0].section);
    }
  }
  for (const i of orphan) gapBefore[i] = gaps[i] = 0;
  const length = data.sections.reduce((sum, s, i) => onLoop.has(i) ? sum + s.length : sum, 0) + totalGap;
  if (!Number.isFinite(length) || length < 10) throw new Error('无效赛道长度');
  const start = data.start.position;
  const hit = validationWorld.rayQuery({ x: start.x, y: start.y + 5, z: start.z }, { x: 0, y: -15, z: 0 }, false);
  if (!hit) throw new Error('起点下方未检测到路面');
  const movables = (parsed.root?.trackObjects ?? []).filter(object => object.kind === 'ToMovableObject');
  const value = { data, movables, route, length, gapBefore, gaps, totalGap, id, name: r.names[id]?.[0] || id,
    trackHash: createHash('sha256').update(raw).digest('hex'), sourceHash };
  loaded.set(id, value);
  return value;
}

let proto;
/**
 * A KartEnvironment for config.trackId. sim is kart-ai-lab's simulator module, cfg its config module. kart-ai-lab keeps its
 * runtime (the game's modules) private, so every track borrows it from village_R01's environment; the track itself always
 * comes from loadFromArchive, because kart-ai-lab's own loader never sets a rail track's railConfig.
 */
export async function createBase(sim, cfg, config) {
  proto ??= await sim.KartEnvironment.create(cfg.validateConfig({ trackId: 'village_R01', vehicleId: config.vehicleId, laps: 2 }));
  const r = proto.r, id = config.trackId;
  const track = await loadFromArchive(r, id, proto.track.sourceHash);
  const env = new sim.KartEnvironment(); env.config = config; env.r = r; env.track = track;
  env.world = await trackWorld(r, { ...track.data, lapTarget: config.laps });
  const spec = r.bundledVehicleSpecCatalog().lookup(config.vehicleId, 7).spec;
  const tuning = r.vehiclePhysicsParameters(spec, { autoChargeLowSpeed: 100, driftGaugeReset: true, wheelPosition: 0.85 },
    cfg.VEHICLES.find(v => v.id === config.vehicleId).grade);
  env.vehicle = new r.AL(tuning, { rawHalfWidth: 0.9, rawHalfLength: 1.5, scaleX: 1, scaleY: 1, rawHeight: 1 });
  env.reference = null;
  env.signature = { rules: cfg.RULES, observation: cfg.OBS_VERSION, action: cfg.ACTION_VERSION,
    trackId: id, vehicleId: config.vehicleId, laps: config.laps,
    trackHash: track.trackHash, sourceHash: track.sourceHash, frameMs: 16, actionFrames: 4,
    dimensions: 'standard-0.9x1.5x1', speed: 7, referenceHash: null };
  env.reset();
  return env;
}

/**
 * Why the tool's physics refuses a track, from the message loadTrack (kart-ai-lab's own or the one above) throws: a record() exclusion
 * { code, reason } for a rule the track breaks, or null for any other message (those are not evidence about the track).
 */
export function admissionRule(message) {
  const rules = [
    [/分岔/, 'fork', '路線的分岔形狀工具的物理還不收（只收分出去的路接回前方主路的一般岔路）'],
    [/闭环|閉環/, 'open-route', '路線不是完整的一圈，工具的物理沒辦法算圈數'],
    [/路面/, 'no-ground', '起點下面沒有路面，車子沒有地方起跑'],
    [/赛道长度|賽道長度/, 'bad-length', '賽道長度不合理，工具的物理算不了'],
    [/runtime object/, 'moving-object', '賽道上有會動的機關或事件物件，工具的物理還沒有模擬'],
    [/road descriptor/, 'road-surface', '賽道有工具的物理還不認得的路面種類'],
  ];
  const hit = rules.find(([pattern]) => pattern.test(message));
  return hit ? { code: hit[1], reason: hit[2] } : null;
}
