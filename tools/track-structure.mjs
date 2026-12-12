// What the physics reads from a track, hashed per part, from KartSim's own loader (issue #8 P2b). The Rust loader
// (kart-core's track-structure) must print the same lines. Numbers are hashed as their f64 bits, so the two agree
// only if every value is bit-identical.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/track-structure.mjs [--keys] <track id>...
// Per track: the SHA-256 of track.1s, then of the collision triangles, the route sections, and the start pose.
// Triangles: corners a, b, c, normal, auxiliary direction; the road texture's name, the road property XML and the
// class and name of the node that declared it. Sections: sequence index, frames (position, forward, up), length,
// surface, outgoing and incoming links (target section, gate triangles, normal, final flag, name).
import { createHash } from 'node:crypto';
import { loadTrack } from '../external/KartSim/kart-ai-lab/src/simulator.mjs';

class Bytes {
  parts = [];
  f64(v) { const b = Buffer.alloc(8); b.writeDoubleLE(v); this.parts.push(b); }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.parts.push(b); }
  str(s) { const b = Buffer.from(s ?? '', 'utf8'); this.u32(b.length); this.parts.push(b); }
  vec(v) { this.f64(v.x); this.f64(v.y); this.f64(v.z); }
  xml(n) {
    this.str(n?.name); this.str(n?.text);
    const attrs = n?.attributes ?? []; this.u32(attrs.length);
    for (const a of attrs) { this.str(a.name ?? a[0]); this.str(a.value ?? a[1]); }
    const kids = n?.children ?? []; this.u32(kids.length);
    for (const c of kids) this.xml(c);
  }
  hash() { return createHash('sha256').update(Buffer.concat(this.parts)).digest('hex'); }
}

function triangles(data) {
  const w = new Bytes();
  w.u32(data.collisionTriangles.length);
  for (const t of data.collisionTriangles) {
    for (const v of [t.a, t.b, t.c, t.normal, t.auxiliaryDirection]) w.vec(v);
    const d = t.roadDescriptor;
    w.str(d.texture?.value?.name);
    w.xml(d.road);
    w.str(d.declaredAt?.node?.className); w.str(d.declaredAt?.node?.name);
  }
  return w.hash();
}

function sections(data) {
  const w = new Bytes();
  w.u32(data.sections.length); w.u32(data.firstSection); w.u32(data.lastSection);
  const link = l => {
    w.u32(l.section);
    w.u32(l.gate.triangles.length);
    for (const tri of l.gate.triangles) for (const v of tri) w.vec(v);
    w.vec(l.gate.normal); w.u32(l.gate.final ? 1 : 0); w.str(l.gate.name);
  };
  for (const s of data.sections) {
    w.u32(s.sequenceIndex);
    w.u32(s.frames.length);
    for (const f of s.frames) { w.vec(f.position); w.vec(f.forward); w.vec(f.up); }
    w.f64(s.length); w.str(s.surface);
    w.u32(s.outgoing.length); s.outgoing.forEach(link);
    w.u32(s.incoming.length); s.incoming.forEach(link);
  }
  return w.hash();
}

function start(data) {
  const w = new Bytes();
  w.vec(data.start.position); w.vec(data.start.forward); w.vec(data.start.up);
  return w.hash();
}

const args = process.argv.slice(2), keys = args.includes('--keys');
for (const id of args.filter(a => !a.startsWith('--'))) {
  const t = await loadTrack(id);
  if (keys) {
    const shape = (o, depth) => {
      if (o === null || typeof o !== 'object') return typeof o;
      if (ArrayBuffer.isView(o)) return `${o.constructor.name}(${o.length})`;
      if (Array.isArray(o)) return `[${o.length}] ${depth ? shape(o[0], depth - 1) : ''}`;
      if (!depth) return `{${Object.keys(o).join(',')}}`;
      return `{${Object.entries(o).map(([k, v]) => `${k}: ${shape(v, depth - 1)}`).join(', ')}}`;
    };
    console.log(id, shape(t.data, 3));
    continue;
  }
  console.log(`${id} bytes ${t.trackHash}`);
  console.log(`${id} triangles ${t.data.collisionTriangles.length} ${triangles(t.data)}`);
  console.log(`${id} sections ${t.data.sections.length} ${sections(t.data)}`);
  console.log(`${id} start ${start(t.data)}`);
}
