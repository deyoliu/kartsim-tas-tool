// Which changes between two KartSim client folders reach this project (issue #26: upgrading external/KartSim).
// Lists every source file under <client>/src that differs (line endings ignored, *.test.* and *.spec.* skipped) and
// the layers of this project that reach it:
//   node    the tool's Node physics: named as 'dir/file.ts' by tools/*.mjs, tests/*.mjs, kart-core/tools/*.mjs or
//           kart-ai-lab/src (the one next to the new client, else the old), or imported from such a file; coarse, as
//           generated/*.js import most of the client (2026-12-11: 659 of ~930 files)
//   game    the game page: tas/src/game imports through @client/... (it loads generated/app.js, so nearly everything)
//   rust    named in a kart-core/src module header (`//! driving/x.ts ...`): the Rust port has to follow it
//   anchor  a file tas/vite.config.mjs patches at an anchor line: a build fails when the anchor moved
// Plain node, no bootstrap, from the repository root:
//   node tools/tas-kartsim-diff.mjs <old KartSim client folder> <new KartSim client folder> [--only node,rust]
// Reports only; the exit code is 0 unless the folders cannot be read.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const onlyAt = args.indexOf('--only');
const only = onlyAt >= 0 ? new Set(args.splice(onlyAt, 2)[1].split(',')) : undefined;
const [oldClient, newClient] = args.map(a => path.resolve(a));
if (!oldClient || !newClient) {
  process.stderr.write('usage: tas-kartsim-diff.mjs <old client folder> <new client folder> [--only node,game,rust,anchor]\n');
  process.exit(2);
}

const SOURCE = /\.(ts|js|mjs|json)$/;
function walk(dir, base = dir, out = new Map()) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, base, out); continue; }
    if (!SOURCE.test(e.name) || /\.(test|spec)\./.test(e.name)) continue;
    out.set(path.relative(base, p).split(path.sep).join('/'), p);
  }
  return out;
}
const text = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const oldFiles = walk(path.join(oldClient, 'src')), newFiles = walk(path.join(newClient, 'src'));

/** Relative imports of a client file, resolved to src-relative paths that exist in files. */
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"'?]+)(?:\?[^"']*)?["']/g;
function resolveIn(files, fromRel, spec) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const c of [base, `${base}.ts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, base.replace(/\.js$/, '.ts')])
    if (files.has(c)) return c;
  return undefined;
}
function closure(files, seeds) {
  const seen = new Set(), todo = [...seeds].filter(s => files.has(s));
  while (todo.length) {
    const rel = todo.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (/\.json$/.test(rel)) continue;
    for (const m of text(files.get(rel)).matchAll(SPEC)) {
      const hit = resolveIn(files, rel, m[1]);
      if (hit && !seen.has(hit)) todo.push(hit);
    }
  }
  return seen;
}
const reach = seeds => new Set([...closure(oldFiles, seeds), ...closure(newFiles, seeds)]);
const projectFiles = (dir, re) => fs.existsSync(path.join(ROOT, dir))
  ? fs.readdirSync(path.join(ROOT, dir)).filter(n => re.test(n)).map(n => path.join(ROOT, dir, n)) : [];

// node: client paths the tools name (path.join(client, 'world/x.ts') and the like), plus what kart-ai-lab imports.
// kart-ai-lab loads the client the same way (load('driving/x.ts') under <KartSim>/client/src).
const nodeSeeds = new Set();
const lab = [path.join(newClient, '../kart-ai-lab/src'), path.join(oldClient, '../kart-ai-lab/src')].find(d => fs.existsSync(d));
const labFiles = lab ? fs.readdirSync(lab).filter(n => n.endsWith('.mjs')).map(n => path.join(lab, n)) : [];
for (const f of [...projectFiles('tools', /\.mjs$/), ...projectFiles('tests', /\.mjs$/), ...projectFiles('kart-core/tools', /\.mjs$/), ...labFiles])
  for (const m of text(f).matchAll(/['"`]([a-z0-9-]+\/[A-Za-z0-9_./-]+\.(?:ts|js|mjs))['"`]/g)) nodeSeeds.add(m[1]);
// game: @client/... in the game page.
const gameSeeds = new Set();
for (const f of projectFiles('tas/src/game', /\.ts$/))
  for (const m of text(f).matchAll(/['"]@client\/([^'"]+)['"]/g))
    for (const c of [m[1], `${m[1]}.ts`, `${m[1]}.js`]) gameSeeds.add(c);
// rust: //! headers name the client files a module ports.
const rust = new Map();
(function rs(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) rs(p);
    else if (e.name.endsWith('.rs'))
      for (const line of text(p).split('\n').filter(l => l.startsWith('//!')))
        for (const m of line.matchAll(/([a-z0-9-]+\/)?([a-z0-9-]+\.(?:ts|js))\b/g))
          (rust.get(m[0]) ?? rust.set(m[0], new Set()).get(m[0])).add(path.relative(ROOT, p).split(path.sep).join('/'));
  }
})(path.join(ROOT, 'kart-core/src'));
const rustFor = rel => {
  const hits = new Set();
  for (const [name, modules] of rust)
    if (rel === name || rel.endsWith(`/${name}`)) modules.forEach(m => hits.add(m));
  return [...hits];
};
// anchor: the client files tas/vite.config.mjs transforms.
const anchors = new Set([...text(path.join(ROOT, 'tas/vite.config.mjs')).matchAll(/([a-z0-9-]+\/[a-z0-9-]+\.(?:ts|js))/g)].map(m => m[1]));

const node = reach(nodeSeeds), game = reach(gameSeeds);
const rows = [];
for (const rel of new Set([...oldFiles.keys(), ...newFiles.keys()])) {
  const a = oldFiles.get(rel), b = newFiles.get(rel);
  const status = !a ? 'added' : !b ? 'removed' : text(a) === text(b) ? '' : 'changed';
  if (!status) continue;
  const layers = [];
  if (node.has(rel)) layers.push('node');
  if (game.has(rel)) layers.push('game');
  const ported = rustFor(rel);
  if (ported.length) layers.push(`rust(${ported.join(' ')})`);
  if ([...anchors].some(x => rel.endsWith(x))) layers.push('anchor');
  if (only && !layers.some(l => only.has(l.replace(/\(.*/, '')))) continue;
  rows.push([status, rel, layers.join(' ') || '-']);
}
rows.sort((x, y) => (x[2] === '-') - (y[2] === '-') || x[1].localeCompare(y[1]));
const say = s => process.stdout.write(`${s}\n`);
for (const [status, rel, layers] of rows) say(`${status.padEnd(8)} ${rel.padEnd(56)} ${layers}`);
const count = tag => rows.filter(r => r[2].split(' ').some(l => l.startsWith(tag))).length;
say(`\n${rows.length} files differ; node ${count('node')}, game ${count('game')}, rust ${count('rust')}, anchor ${count('anchor')}` +
  ` (node seeds ${nodeSeeds.size}, reached ${node.size} files; game reached ${game.size})`);
