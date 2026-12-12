// The route sections of a track as numbers: where each starts along the lap (m), how long it is, how much the route turns in it and from the
// previous one (degrees, + = to the left, the way the kart turns when it steers left), and the width of its outgoing gate (road width there).
// Used to pick the sections a shaping or a practice start refers to (docs/kt-repress.md, "Corner practice starts", "Start of the race").
// Corners are runs of sections whose turn adds up to --min degrees; the walls' sections can be marked with --mark 91,98,122.
//   cd <TAS repo>/external/KartSim/kart-ai-lab && ../../../bin/node.exe --import ./src/bootstrap.mjs ../../../training/tools/section-geometry.mjs
//       [--tas <TAS repo>] [--track desert_R01] [--min 25] [--from 0 --to 152] [--mark 91,98,122] [--all]
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const out = line => process.stdout.write(`${line}\n`);
const { values: a } = parseArgs({ options: {
  tas: { type: 'string', default: process.env.TAS_REPO ?? 'D:/side-project/kartrider-tas-tool' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' },
  min: { type: 'string', default: '25' }, from: { type: 'string', default: '0' }, to: { type: 'string', default: '9999' },
  mark: { type: 'string', default: '' }, all: { type: 'boolean', default: false },
} });
const { TasSession } = await import(pathToFileURL(path.join(a.tas, 'tools', 'tas-session.mjs')).href);
const session = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: 2, inputs: [[0, 1, 0, 0, 0, 0]] });
const sections = session.race.world.data.sections;
const marks = new Set(a.mark.split(',').filter(Boolean).map(Number));

const rows = [];
let arc = 0;
for (const [i, s] of sections.entries()) {
  const p = s.frames.map(f => f.position);
  const head = (u, v) => Math.atan2(v.x - u.x, v.z - u.z);
  const first = head(p[0], p[Math.min(1, p.length - 1)]), last = head(p[Math.max(0, p.length - 2)], p[p.length - 1]);
  let len = 0; for (let k = 1; k < p.length; k++) len += Math.hypot(p[k].x - p[k - 1].x, p[k].z - p[k - 1].z);
  const wrap = d => Math.atan2(Math.sin(d), Math.cos(d));
  const turn = wrap(head(p[0], p[p.length - 1]) - first) * 180 / Math.PI; // inside the section
  const gate = s.outgoing[0].gate, n = gate.normal, h = Math.hypot(n.x, n.z) || 1, across = { x: -n.z / h, z: n.x / h };
  const along = gate.triangles.flat().map(q => q.x * across.x + q.z * across.z);
  rows.push({ i, arc, len, turn, first, last, width: Math.max(...along) - Math.min(...along) });
  arc += len;
}
for (let i = 0; i < rows.length; i++) { const prev = rows[(i + rows.length - 1) % rows.length]; rows[i].joint = Math.atan2(Math.sin(rows[i].first - prev.last), Math.cos(rows[i].first - prev.last)) * 180 / Math.PI; rows[i].total = rows[i].turn + rows[i].joint; }
const lo = Number(a.from), hi = Number(a.to), min = Number(a.min);
out(`${a.track}: ${rows.length} sections, lap ${arc.toFixed(1)} m`);
out('section  arc_m  len_m  turn_deg(+left)  width_m   mark');
for (const r of rows) {
  if (r.i < lo || r.i > hi) continue;
  if (!a.all && Math.abs(r.total) < 4 && !marks.has(r.i)) continue;
  out(`${String(r.i).padStart(5)} ${r.arc.toFixed(0).padStart(7)} ${r.len.toFixed(1).padStart(6)} ${r.total.toFixed(1).padStart(10)} ${r.width.toFixed(1).padStart(10)}   ${marks.has(r.i) ? '<- wall' : ''}`);
}
out('\ncorners (runs of sections within 2 of each other turning the same way, total >= --min degrees):');
let run = null; const corners = [];
for (const r of rows) {
  if (Math.abs(r.total) >= 4) {
    if (run && Math.sign(run.deg) === Math.sign(r.total) && r.i - run.to <= 2) { run.to = r.i; run.deg += r.total; }
    else { if (run) corners.push(run); run = { from: r.i, to: r.i, deg: r.total }; }
  }
}
if (run) corners.push(run);
for (const c of corners.filter(c => Math.abs(c.deg) >= min && c.to >= lo && c.from <= hi)) {
  const at = rows[c.from].arc, end = rows[c.to].arc + rows[c.to].len;
  out(`  sections ${c.from}-${c.to}: ${c.deg.toFixed(0)} deg ${c.deg > 0 ? 'left' : 'right'}, from ${at.toFixed(0)} m to ${end.toFixed(0)} m (${(end - at).toFixed(0)} m long)${[...marks].some(m => m >= c.from && m <= c.to) ? '  <- a wall hit is here' : ''}`);
}
