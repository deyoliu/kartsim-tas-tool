// Which tracks have the road surface commands of driving/road-consumers.ts (BH, MZ, BS, JM, DJ) on their collision roads (issue #37).
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/road-commands-census.mjs <track id>...
//   ... road-commands-census.mjs --catalog <training/catalog.json> [--skip N --take M]   (the tracks with status ok, a slice of them)
// One line per track that has any: the id, then per command the triangle count and the distinct tags, e.g. `village_I12 JM 12 [JM1.5/2.0]`.
// A track without them prints nothing; one that does not load prints `<id> LOAD-ERROR <message>`; the last line is `done <tracks> <with commands>`.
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
const COMMANDS = ['BH', 'MZ', 'BS', 'JM', 'DJ'];

let ids = positionals;
if (opt.catalog) {
  const rows = JSON.parse(fs.readFileSync(opt.catalog, 'utf8')).tracks.filter(t => t.status === 'ok');
  ids = rows.map(t => t.id).slice(Number(opt.skip), Number(opt.skip) + Number(opt.take));
}

let withCommands = 0;
for (const id of ids) {
  try {
    const config = cfg.validateConfig({ trackId: id, vehicleId: 1587, laps: 2 });
    const { track } = await createBase(sim, cfg, config);
    const triangles = [...track.data.collisionTriangles, ...(track.data.stillRoadTriangles ?? [])];
    const found = new Map();
    for (const t of triangles) {
      const surface = t.roadDescriptor?.road.attributes.find(a => a.name === 'surface')?.value ?? '';
      const command = surface.slice(0, 2);
      if (!COMMANDS.includes(command)) continue;
      const entry = found.get(command) ?? { count: 0, tags: new Set() };
      entry.count++; entry.tags.add(surface);
      found.set(command, entry);
    }
    if (found.size) withCommands++;
    for (const [command, { count, tags }] of found) say(`${id} ${command} ${count} [${[...tags].slice(0, 6).join(' ')}]`);
  } catch (e) {
    say(`${id} LOAD-ERROR ${String(e.message ?? e).split('\n')[0]}`);
  }
}
say(`done ${ids.length} ${withCommands}`);
