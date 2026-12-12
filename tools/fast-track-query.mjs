// Faster StaticTrackSurface.queryBest, swapped into KartSim's class at runtime (issue #8, P0b).
//
// KartSim's queryBest (client/src/world/static-track-surface.ts) takes ~71% of pure physics time:
// per call it looks up cells in a Map keyed by x*67108864+y, dedups candidates in a Set and
// rebuilds edge vectors per triangle. This version answers the same question from a per-surface
// index built on first use: a dense grid of cell start offsets into one Int32Array of triangle
// ids, a stamp array instead of the Set, and the triangle's vertex A, edges AB and AC
// (already Math.fround'ed) and wall flag in flat typed arrays. The arithmetic is
// rayTriangleFraction's, step for step in the same float32 order, and candidates are visited in the
// same first-seen order with the same tie rule (a later equal fraction wins), so bestTriangle and
// the returned fraction are bit-identical. tests/fast-query.test.mjs proves it per frame.
//
// Importing this module patches the class; keyboard-env.mjs imports it, so the training env
// (kart_env_server.mjs) and TAS / search (race-core.mjs) all get it. setFastQuery(false) restores
// KartSim's own method (for the equivalence test and benchmarks).
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const client = path.resolve(fileURLToPath(import.meta.url), '../../external/KartSim/client/src');
const { StaticTrackSurface } = await import(pathToFileURL(path.join(client, 'world/static-track-surface.ts')).href);

const f32 = Math.fround;
const EPS = f32(0.0001); // obstacle-surface.ts PARALLEL_EPSILON
const QUARTER = f32(0.25);
const CELL_FACTOR = 67108864; // static-track-surface.ts cellKey
const WALL_NORMAL_Y = 0.6499999761581421;
const cellCoordinate = v => Math.trunc(f32(v * QUARTER));

/** Flat copy of one surface's triangles and cell grid; the surface never changes after construction. */
function buildIndex(surface) {
  const T = surface.triangles, n = T.length;
  const tri = new Float64Array(n * 9), wall = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const { a, b, c, normal } = T[i];
    tri.set([a.x, a.y, a.z, f32(b.x - a.x), f32(b.y - a.y), f32(b.z - a.z), f32(c.x - a.x), f32(c.y - a.y), f32(c.z - a.z)], i * 9);
    wall[i] = Math.abs(normal.y) < WALL_NORMAL_Y ? 1 : 0;
  }
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const key of surface.cells.keys()) {
    const x = Math.round(key / CELL_FACTOR), y = key - x * CELL_FACTOR;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const width = x1 - x0 + 1, height = y1 - y0 + 1;
  const start = new Int32Array(width * height + 1), ids = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    start[y * width + x] = ids.length;
    const occupants = surface.cells.get((x + x0) * CELL_FACTOR + (y + y0));
    if (occupants) for (const id of occupants) ids.push(id);
  }
  start[width * height] = ids.length;
  return { tri, wall, x0, x1, y0, y1, width, start, ids: Int32Array.from(ids), stamp: new Uint32Array(n), list: new Int32Array(n), gen: 0 };
}

const indexes = new WeakMap();
let lastSurface = null, lastIndex = null;

function fastQueryBest(origin, movement, includeWalls) {
  this.bestTriangle = undefined;
  if (this !== lastSurface) {
    lastIndex = indexes.get(this);
    if (!lastIndex) indexes.set(this, lastIndex = buildIndex(this));
    lastSurface = this;
  }
  const { tri, wall, start, ids, stamp, list, width } = lastIndex;
  const ox = origin.x, oy = origin.y, oz = origin.z, mx = movement.x, my = movement.y, mz = movement.z;
  const endX = f32(ox + mx), endZ = f32(oz + mz);
  const minX = Math.max(cellCoordinate(Math.min(ox, endX)), lastIndex.x0), maxX = Math.min(cellCoordinate(Math.max(ox, endX)), lastIndex.x1);
  const minY = Math.max(cellCoordinate(-Math.max(oz, endZ)), lastIndex.y0), maxY = Math.min(cellCoordinate(-Math.min(oz, endZ)), lastIndex.y1);
  let gen = lastIndex.gen = (lastIndex.gen + 1) >>> 0;
  if (gen === 0) { stamp.fill(0); gen = lastIndex.gen = 1; } // the stamp array wrapped
  let m = 0;
  for (let y = minY; y <= maxY; y++) {
    const row = (y - lastIndex.y0) * width - lastIndex.x0;
    for (let x = minX; x <= maxX; x++) {
      for (let j = start[row + x], e = start[row + x + 1]; j < e; j++) {
        const i = ids[j];
        if (stamp[i] !== gen) { stamp[i] = gen; list[m++] = i; }
      }
    }
  }
  let best = Number.POSITIVE_INFINITY, bestI = -1;
  for (let j = 0; j < m; j++) {
    const i = list[j];
    if (!includeWalls && wall[i]) continue;
    const k = i * 9, abx = tri[k + 3], aby = tri[k + 4], abz = tri[k + 5], acx = tri[k + 6], acy = tri[k + 7], acz = tri[k + 8];
    const px = f32(f32(my * acz) - f32(mz * acy)), py = f32(f32(mz * acx) - f32(mx * acz)), pz = f32(f32(mx * acy) - f32(my * acx));
    const det = f32(f32(f32(abx * px) + f32(aby * py)) + f32(abz * pz));
    if (det > -EPS && det < EPS) continue;
    const inv = f32(1 / det);
    const sx = f32(ox - tri[k]), sy = f32(oy - tri[k + 1]), sz = f32(oz - tri[k + 2]);
    const u = f32(f32(f32(f32(sx * px) + f32(sy * py)) + f32(sz * pz)) * inv);
    if (u < 0 || u > 1) continue;
    const cx = f32(f32(sy * abz) - f32(sz * aby)), cy = f32(f32(sz * abx) - f32(sx * abz)), cz = f32(f32(sx * aby) - f32(sy * abx));
    const v = f32(f32(f32(f32(mx * cx) + f32(my * cy)) + f32(mz * cz)) * inv);
    if (v < 0 || f32(u + v) > 1) continue;
    const fraction = f32(f32(f32(f32(acx * cx) + f32(acy * cy)) + f32(acz * cz)) * inv);
    if (!(fraction >= 0 && fraction <= 1) || fraction > best) continue;
    best = fraction; bestI = i;
  }
  if (bestI >= 0) this.bestTriangle = this.triangles[bestI];
  return best;
}

const originalQueryBest = StaticTrackSurface.prototype.queryBest;
/** true: this module's queryBest (the default once imported); false: KartSim's own. */
export function setFastQuery(on) {
  StaticTrackSurface.prototype.queryBest = on ? fastQueryBest : originalQueryBest;
}
setFastQuery(true);
