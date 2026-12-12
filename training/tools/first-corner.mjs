// Where the first corner of a track ends, as the patched trainer works it out for the start rewards (KT_START_SHAPE with no endSection:
// tools/kt-repress-setup.py, buildTrackInfo's `firstCornerEnd`). This is the same rule on the tool's physics data, to look at a track and to check the trainer's number.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../training/tools/first-corner.mjs --track forest_I04 [--vehicle 1587] [--rows 14]
// The rule: a section turns by the bend inside it (its first frame to its last) plus the bend into it from the section before. Sections that turn
// 4 degrees or more are put in a run while the next one is at most two sections further and turns the same way; the first run that adds up to 25 degrees
// or more is the first corner, and the rewards go on until the kart enters the section after it. The numbers are the ones of section-geometry.mjs.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TURNING_DEG = 4, CORNER_DEG = 25;

/** `turns`: degrees (+ left) per section along the lap, in lap order; `ids`: the section number of each. Returns the section number after the first corner. */
export function firstCornerEnd(turns, ids) {
  let run = null;
  const runs = [];
  turns.forEach((deg, i) => {
    if (Math.abs(deg) < TURNING_DEG) return;
    if (run && Math.sign(run.deg) === Math.sign(deg) && i - run.to <= 2) { run.to = i; run.deg += deg; }
    else { run = { from: i, to: i, deg }; runs.push(run); }
  });
  const found = runs.find(r => Math.abs(r.deg) >= CORNER_DEG) ?? runs[0];
  return found ? { end: ids[Math.min(found.to + 1, ids.length - 1)], run: found } : { end: ids[Math.floor(ids.length / 4)], run: null };
}

export function sectionTurns(world) {
  const sections = world.data.sections, ids = [];
  for (let s = world.data.firstSection, guard = 0; guard <= sections.length; guard++) {
    ids.push(s); s = sections[s].outgoing[0].section;
    if (s === world.data.firstSection) break;
  }
  const head = (u, v) => Math.atan2(v.x - u.x, v.z - u.z);
  const wrap = d => Math.atan2(Math.sin(d), Math.cos(d));
  // per section: the direction of its first and of its last step along the route's frames
  const ends = ids.map(i => { const p = sections[i].frames.map(f => f.position); return { first: head(p[0], p[Math.min(1, p.length - 1)]), last: head(p[Math.max(0, p.length - 2)], p[p.length - 1]), whole: head(p[0], p[p.length - 1]) }; });
  // a section's turn: the bend inside it plus the bend from the end of the section before into it
  const turns = ends.map((e, k) => (wrap(e.whole - e.first) + wrap(e.first - ends[(k + ends.length - 1) % ends.length].last)) * 180 / Math.PI);
  return { ids, turns };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: a } = parseArgs({ options: { track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' }, rows: { type: 'string', default: '14' } } });
  const here = path.dirname(fileURLToPath(import.meta.url));
  const { openRace } = await import(pathToFileURL(path.join(here, '../../tools/race-core.mjs')).href);
  const race = await openRace({ track: a.track, vehicle: Number(a.vehicle), laps: 2 });
  const { ids, turns } = sectionTurns(race.base.world);
  const { end, run } = firstCornerEnd(turns, ids);
  const say = line => process.stdout.write(`${line}\n`);
  say(`${a.track}: ${ids.length} sections in the lap, first corner ${run ? `sections ${ids[run.from]}-${ids[run.to]}, ${run.deg.toFixed(0)} deg` : 'none'}, rewards end at section ${end}`);
  say('  ' + turns.slice(0, Number(a.rows)).map((t, i) => `${ids[i]}:${t.toFixed(1)}`).join('  '));
}
