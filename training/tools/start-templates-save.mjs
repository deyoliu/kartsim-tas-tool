// Save start prefixes (start-search.mjs --out: [{label, keys}], the last one the control) as named templates in the TAS repo's
// tools/tas-start-templates.json, where the brute-force resume (bruteforce-resume-kt.mjs) seeds its start step from them. Templates with the
// same name are replaced, the others kept. Each records where it comes from: `derived` is the map whose record the shape was read from
// (owner 2026-12-07: desert from desert, village from village; a shape from another map's record is a secondary seed only).
//   node start-templates-save.mjs --prefixes <prefixes.json> --name desert-human --top 2 --derived desert --source "..."
//       [--templates <TAS repo>/tools/tas-start-templates.json] [--track desert_R01] [--vehicle 1587]
// Names are <name>-1 .. <name>-<top> in the prefixes' order (best first).
import fs from 'node:fs';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({ options: {
  prefixes: { type: 'string' }, name: { type: 'string' }, top: { type: 'string', default: '4' }, derived: { type: 'string' }, source: { type: 'string' },
  templates: { type: 'string', default: 'D:/side-project/kartrider-tas-tool/tools/tas-start-templates.json' },
  track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' },
} });
const file = fs.existsSync(a.templates) ? JSON.parse(fs.readFileSync(a.templates, 'utf8')) : { templates: [] };
const picked = JSON.parse(fs.readFileSync(a.prefixes, 'utf8')).filter(p => !p.label.includes('(control)')).slice(0, Number(a.top));
const fresh = picked.map((p, i) => ({ name: `${a.name}-${i + 1}`, track: a.track, vehicle: Number(a.vehicle), derived: a.derived, source: a.source, search: p.label, frames: p.keys.length, keys: p.keys }));
const names = new Set(fresh.map(t => t.name));
file.note = 'Start templates: keys from GO up to the hand-off (nitro pressed on the last frame). `derived` = the map whose record the shape comes from. Written by kartrider-ai-ppo tools/start-templates-save.mjs; used by bruteforce-resume-kt.mjs (start step) and start-seed.mjs.';
file.templates = [...file.templates.filter(t => !names.has(t.name)), ...fresh];
// one template per line keeps the file diffable
fs.writeFileSync(a.templates, `{"note":${JSON.stringify(file.note)},\n"templates":[\n${file.templates.map(t => JSON.stringify(t)).join(',\n')}\n]}\n`);
process.stdout.write(`${fresh.map(t => `${t.name}: ${t.frames} frames, ${t.search}`).join('\n')}\n${file.templates.length} templates in ${a.templates}\n`);
