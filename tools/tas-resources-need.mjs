//   node tools/tas-resources-need.mjs                       what every track and kart of the table lacks, by theme, with sizes
//   node tools/tas-resources-need.mjs --theme desert        the same for one theme
//   node tools/tas-resources-need.mjs --tracks a_R01,b_R02    only these
//   node tools/tas-resources-need.mjs --json                machine readable (what tools/tas-verify-all.mjs --report prints is this)
//   --lfs                                                   also print the `git lfs pull --include` argument for the missing files
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readManifest, partState, partsByFolder, trackFolder } from './archive-reader.mjs';
import { readTable, TABLE } from './tas-catalog.mjs';

let manifest, parts;
const load = () => { manifest ??= readManifest(); parts ??= partsByFolder(); };

export function trackNeeds(track) {
  load();
  const wanted = new Map(), add = (name, size) => wanted.set(name, size);
  const folder = trackFolder(track.id), own = `track_${folder}.rho`;
  if (manifest.has(own)) add(own, manifest.get(own));
  for (const [name, size] of parts.track.get(folder.toLowerCase()) ?? []) add(name, size);
  const themed = new Set(['theme_common', `theme_${track.theme}`]); // the game's own rule (resource-groups.ts): the home group has theme_common, a theme brings theme_<theme>
  for (const [name, size] of manifest) if (themed.has(name.replace(/\.(rho5?|pk)$/i, ''))) add(name, size);
  return [...wanted].map(([name, size]) => ({ name, size, state: partState(name, size) }));
}

export function kartNeeds(folder) {
  load();
  return [...parts.kart.get(String(folder).toLowerCase()) ?? []].map(([name, size]) => ({ name, size, state: partState(name, size) }));
}

export function total(needLists) {
  const byName = new Map();
  for (const { id, needs } of needLists) for (const n of needs) {
    if (!byName.has(n.name)) byName.set(n.name, { ...n, by: [] });
    byName.get(n.name).by.push(id);
  }
  const containers = [...byName.values()].sort((a, b) => b.size - a.size);
  const missing = containers.filter(c => c.state !== 'present');
  return { containers, missing, missingBytes: missing.reduce((n, c) => n + c.size, 0), totalBytes: containers.reduce((n, c) => n + c.size, 0) };
}

export const gb = n => `${(n / 1e9).toFixed(2)} GB`;

export function report(table, { theme, tracks } = {}) {
  const rows = table.tracks.filter(t => (!theme || t.theme === theme) && (!tracks || tracks.includes(t.id)));
  const lists = rows.map(t => ({ id: t.id, theme: t.theme, needs: trackNeeds(t) }));
  const byTheme = {};
  for (const l of lists) (byTheme[l.theme] ??= []).push(l);
  const themes = Object.entries(byTheme).map(([id, ls]) => ({ theme: id, tracks: ls.length, ...summary(total(ls)) }));
  const all = total(lists);
  const noPart = rows.filter(t => !trackNeeds(t).some(n => n.name === `track_${t.id}.rho` || /^DataPack/i.test(n.name))).map(t => t.id);
  return { tracks: rows.length, themes, ...summary(all), tracksWithoutAnyFile: noPart };
}
const summary = t => ({ missingBytes: t.missingBytes, totalBytes: t.totalBytes, missing: t.missing.map(c => ({ name: c.name, size: c.size, state: c.state, by: c.by.length })) });

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), say = line => process.stdout.write(`${line}\n`);
  const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const table = readTable(path.resolve(opt('table') ?? TABLE));
  const result = report(table, { theme: opt('theme'), tracks: opt('tracks')?.split(',') });
  if (args.includes('--json')) say(JSON.stringify(result, null, 1));
  else {
    say(`${result.tracks} tracks; missing in total ${gb(result.missingBytes)} in ${result.missing.length} containers (all needed: ${gb(result.totalBytes)})`);
    for (const t of result.themes.sort((a, b) => b.missingBytes - a.missingBytes))
      say(`  ${t.theme.padEnd(16)} ${String(t.tracks).padStart(4)} tracks  missing ${gb(t.missingBytes).padStart(9)}  (${t.missing.length} containers)`);
    if (result.tracksWithoutAnyFile.length) say(`tracks the archive has no file for: ${result.tracksWithoutAnyFile.join(' ')}`);
    if (args.includes('--lfs')) say(`git -C external/KartSim lfs pull --include="${result.missing.map(c => `mirror/p3553/${c.name}`).join(',')}"`);
  }
}
