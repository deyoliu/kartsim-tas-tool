// The physics state of a KartSim race as plain data, shared by physics-dump.mjs and race-dump.mjs (issue #8 P2c).
// plain(): the vehicle as JSON-ready data, runtime accessors as named fields, road descriptors as {descriptor: n}
// (n: first use in the collision triangles, then in the still roads' triangles). json(): numbers exact, -0 as -0.0. stateHash(): SHA-256 of a canonical
// encoding that kart-core/src/physics/hash.rs reproduces: object keys sorted, null entries left out, numbers as f64 bits.
import crypto from 'node:crypto';

export function vehicleSnapshotter(race) {
  const v = race.base.vehicle;
  const descriptors = new Map();
  // The still roads' descriptors (data.stillRoadTriangles, #36) come after the static ones, as kart-core's Track::new numbers them.
  for (const t of [...race.base.track.data.collisionTriangles, ...(race.base.track.data.stillRoadTriangles ?? [])]) if (!descriptors.has(t.roadDescriptor)) descriptors.set(t.roadDescriptor, descriptors.size);
  const CONSTANT = new Set(['tuning', 'collisionShape']);
  const SKIP = new Set(['flyingPetListeners', 'cameraRuntimeView', 'driftVisualView', 'driftVisualScratch']);
  function plain(value, where) {
    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'string') return value ?? null;
    // JSON and Rust's serde_json have no Infinity or NaN: both sides write them as null (the game does reach one:
    // a drift charge over a ~0 s drift makes pendingGauge Infinity). A finite value on one side still differs.
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'function') return undefined;
    if (descriptors.has(value)) return { descriptor: descriptors.get(value) };
    if (ArrayBuffer.isView(value)) return Array.from(value);
    if (Array.isArray(value)) return value.map((x, i) => plain(x, `${where}[${i}]`));
    const proto = Object.getPrototypeOf(value);
    const out = {};
    if (proto && proto !== Object.prototype && value.numbers instanceof Float64Array) { // the runtime storage
      for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(proto))) if (d.get && d.set) out[k] = plain(value[k], `${where}.${k}`);
      for (const [k, x] of Object.entries(value)) if (k !== 'numbers' && k !== 'flags') out[k] = plain(x, `${where}.${k}`);
      return out;
    }
    if (proto && proto !== Object.prototype && !(value instanceof Set) && !(value instanceof Map) && where !== 'vehicle' && where !== 'vehicle.clock')
      throw new Error(`${where}: instance of ${proto.constructor?.name} is not plain data`);
    if (value instanceof Set || value instanceof Map) {
      if (value.size) throw new Error(`${where}: non-empty ${value.constructor.name}`);
      return [];
    }
    for (const [k, x] of Object.entries(value)) {
      if (where === 'vehicle' && (CONSTANT.has(k) || SKIP.has(k))) continue;
      const p = plain(x, `${where}.${k}`);
      if (p !== undefined) out[k] = p;
    }
    return out;
  }
  return { vehicle: () => plain(v, 'vehicle'), descriptorCount: descriptors.size };
}

export const json = x => JSON.stringify(x, (k, val) => (Object.is(val, -0) ? '__NEG0__' : val)).replaceAll('"__NEG0__"', '-0.0');

/** The whole race state the TAS path changes: vehicle, key accumulator, held keys, animation, route, clock. */
export function raceSnapshotter(race) {
  const { env, base } = race;
  const vs = vehicleSnapshotter(race), obstacles = obstacleSnapshotter(env);
  const ownFields = o => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, typeof x === 'object' && x !== null ? { ...x } : x]));
  return {
    descriptorCount: vs.descriptorCount,
    /** The obstacles' own state (undefined while not started); a dump line holds it under `obstacles` next to the race state. */
    obstacles,
    /** The obstacle triangle hash of the animators' current triangles (undefined without obstacles). */
    triangleHash: () => (env.obstacles ? triangleHash(env.obstacles.triangles()) : undefined),
    state: () => ({
      vehicle: vs.vehicle(),
      input: ownFields(env.input),
      held: [...env.held],
      animation: { state: env.animation.state, enteredAt: env.animation.enteredAt, duration: env.animation.duration, previousPhysicsState: env.animation.previousPhysicsState },
      route: { ...base.world.getRouteState(base.vehicle) },
      previousPosition: { ...base.coordinator.previousPosition },
      now: base.now, elapsed: base.elapsed, startNow: Number.isFinite(env.startNow) ? env.startNow : null, done: base.done, // a practice start has none (-Infinity): JSON and serde_json write null
      ...(env.warp.plain() ? { warp: env.warp.plain() } : {}),
    }),
  };
}

/**
 * The moving obstacles of a race as kart-core/src/physics/moving_obstacles.rs `ObstacleWorld` serializes them (issue #34), or undefined while they are
 * not started (a track without obstacles, or between a reset and the countdown): then a race's state is exactly what it was before obstacles. The scene
 * nodes are in the Rust order (each root depth first), the surface is the animators whose triangles it holds (mapped back by identity).
 */
function obstacleSnapshotter(env) {
  const walk = (state, visit) => { visit(state); for (const child of state.children) walk(child, visit); };
  const v3 = p => p && { x: p.x, y: p.y, z: p.z };
  const triangle = t => ({ a: v3(t.a), b: v3(t.b), c: v3(t.c), normal: v3(t.normal), motion: v3(t.motion) });
  return () => {
    const o = env.obstacles, world = o?.world;
    if (!world) return undefined;
    const nodes = [];
    for (const root of o.roots) walk(root, state => nodes.push(state));
    const owner = new Map();
    o.animators.forEach((a, i) => { for (const t of a.currentTriangles) owner.set(t, i); });
    let surface = null;
    if (world.obstacleSurface) {
      surface = [];
      for (const t of world.obstacleSurface.triangles) {
        const i = owner.get(t);
        if (i === undefined) throw new Error('the obstacle surface holds a triangle no animator holds now');
        if (surface[surface.length - 1] !== i) surface.push(i);
      }
    }
    return {
      started: true,
      matrices: nodes.map(s => Array.from(s.matrix)),
      runtimes: nodes.map(s => (s.runtime ? { anchor: s.runtime.anchor, previousCycle: s.runtime.previousCycle, reverseHalf: s.runtime.reverseHalf } : { anchor: 0, previousCycle: 0, reverseHalf: false })),
      animators: o.animators.map(a => ({
        lastUpdateMs: a.lastUpdateMs, center: v3(a.center), radius: a.radius,
        triangles: a.currentTriangles.map(triangle),
        bindings: a.bindings.map(b => ({ normal: v3(b.normal), motion: v3(b.motion), previousCenter: v3(b.previousCenter) })),
      })),
      paired: o.animators.some(a => world.obstacleKartPairs.has(a)),
      kartPaired: world.obstacleKartPaired,
      surface,
      touching: o.touching,
      touched: o.touched,
    };
  };
}

/** tools/tas-obstacle-hash.mjs obstacleHash of the triangles the animators hold, with node:crypto (same bytes: a, b, c, normal, motion, velFactor as f64). */
export function triangleHash(triangles) {
  const f = new Float64Array(triangles.length * 16);
  triangles.forEach((t, i) => f.set([t.a.x, t.a.y, t.a.z, t.b.x, t.b.y, t.b.z, t.c.x, t.c.y, t.c.z, t.normal.x, t.normal.y, t.normal.z, t.motion.x, t.motion.y, t.motion.z, t.velFactor], i * 16));
  return crypto.createHash('sha256').update(Buffer.from(f.buffer, f.byteOffset, f.byteLength)).digest('hex').slice(0, 16);
}

export function stateHash(value) {
  let buf = new Uint8Array(1 << 16), view = new DataView(buf.buffer), n = 0;
  const room = k => { if (n + k > buf.length) { const b = new Uint8Array(Math.max(buf.length * 2, n + k)); b.set(buf); buf = b; view = new DataView(buf.buffer); } };
  const byte = c => { room(1); buf[n++] = c; };
  const u32 = x => { room(4); view.setUint32(n, x, true); n += 4; };
  const str = s => { const b = Buffer.from(s, 'utf8'); byte(0x73); u32(b.length); room(b.length); buf.set(b, n); n += b.length; };
  const enc = x => {
    if (x === null || x === undefined) byte(0x7a);
    else if (typeof x === 'boolean') byte(x ? 0x74 : 0x66);
    else if (typeof x === 'number') { byte(0x6e); room(8); view.setFloat64(n, x, true); n += 8; }
    else if (typeof x === 'string') str(x);
    else if (Array.isArray(x)) { byte(0x61); u32(x.length); for (const y of x) enc(y); }
    else {
      const keys = Object.keys(x).filter(k => x[k] !== null && x[k] !== undefined).sort();
      byte(0x6f); u32(keys.length);
      for (const k of keys) { str(k); enc(x[k]); }
    }
  };
  enc(value);
  return crypto.createHash('sha256').update(buf.subarray(0, n)).digest('hex');
}
