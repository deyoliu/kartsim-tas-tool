// Which tracks have a rail (a collision road with the "rail" attribute, driving/rail-capture.ts) and what the rail code of the game would see there (issue #38).
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/rail-census.mjs <track id>...
//   ... rail-census.mjs --catalog <training/catalog.json> [--skip N --take M]   (the tracks with status ok, a slice of them)
// One line per track that has a rail road or a rail section: `<id> rail tris=<n> ids=[<rail ids>] capture=<m> railSections=<n>/<all> surfaces=[<rail section surfaces>] entries=[<section>><rail section>(<its surface>) ...]`
// (entries: the sections that lead onto a rail, for `race-dump.mjs --mid <section>` practice starts that ride it).
// A track without a rail prints nothing; one that does not load prints `<id> LOAD-ERROR <message>`; the last line is `done <tracks> <with rails>`.
// The loaded tracks stay cached by kart-tracks.mjs, so run a slice at a time.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';

for (const level of ['log', 'info', 'debug', 'warn']) console[level] = () => {};
const here = path.dirname(fileURLToPath(import.meta.url));
const lab = path.resolve(here, '../../external/KartSim/kart-ai-lab/src');
const sim = await import(pathToFileURL(path.join(lab, 'simulator.mjs')).href);
const cfg = await import(pathToFileURL(path.join(lab, 'config.mjs')).href);
const { registerGameVehicles } = await import('../../tools/kart-vehicles.mjs');
const { registerGameTracks, createBase } = await import('../../tools/kart-tracks.mjs');
registerGameVehicles(cfg.VEHICLES);
registerGameTracks(cfg.TRACK_IDS);

const { values: opt, positionals } = parseArgs({ allowPositionals: true, options: {
  catalog: { type: 'string' }, skip: { type: 'string', default: '0' }, take: { type: 'string', default: '100000' },
} });
const say = line => process.stdout.write(`${line}\n`);

let ids = positionals;
if (opt.catalog) {
  const rows = JSON.parse(fs.readFileSync(opt.catalog, 'utf8')).tracks.filter(t => t.status === 'ok');
  ids = rows.map(t => t.id).slice(Number(opt.skip), Number(opt.skip) + Number(opt.take));
}

let withRails = 0;
for (const id of ids) {
  try {
    const config = cfg.validateConfig({ trackId: id, vehicleId: 1587, laps: 2 });
    const { track } = await createBase(sim, cfg, config);
    const triangles = [...track.data.collisionTriangles, ...(track.data.stillRoadTriangles ?? [])];
    const railIds = new Map();
    for (const t of triangles) {
      const rail = t.roadDescriptor?.road.attributes.find(a => a.name === 'rail')?.value;
      if (rail) railIds.set(rail, (railIds.get(rail) ?? 0) + 1);
    }

    const sections = track.data.sections, railSections = sections.filter(s => s.surface.includes("rail"));
    if (!railIds.size && !railSections.length) continue; // a rail road or a rail section: either one runs the rail code (a ski lift can end on a rail section without a rail road)
    withRails++;
    const surfaces = [...new Set(railSections.map(s => s.surface))];
    const entries = sections.flatMap((s, k) => (s.surface.includes("rail") ? [] : s.outgoing.filter(e => sections[e.section].surface.includes("rail")).map(e => `${k}>${e.section}${s.surface ? `(${s.surface})` : ""}`)));
    const total = [...railIds.values()].reduce((a, b) => a + b, 0);
    say(`${id} rail tris=${total} ids=[${[...railIds.keys()].join(',')}] capture=${track.data.railCaptureDistance} railSections=${railSections.length}/${sections.length} surfaces=[${surfaces.join(",")}] entries=[${entries.join(" ")}]`);
  } catch (e) {
    say(`${id} LOAD-ERROR ${String(e.message ?? e).split('\n')[0]}`);
  }
}
say(`done ${ids.length} ${withRails}`);
