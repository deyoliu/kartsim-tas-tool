// Makes the release archive of the TAS tool: TAS工具.exe plus the part of the project folder that the exe, the training
// service and the installer read on a computer that has nothing else. The install of issue #23 fills in the rest under
// training/runtime on that computer (Python, Node, the trainer, the game's resources).
//   node tools/tas-release-pack.mjs --project <folder with everything> [--tracked <checkout>] [--exe <exe>] [--out <dir>]
//        [--name kartsim-tas-tool] [--url <page with the instructions>]
// --project  the folder that has the untracked parts: external/KartSim, kart-core/data/vehicles.json, tools/kart-visual,
//            training/catalog.json (the verifying computer's copy is the current one) and TAS工具.exe
// --tracked  where the tracked files come from (default: this script's checkout). Give an unpacked `git archive` of the
//            commit being released when --project is not a git checkout.
// What goes in is PARTS and UPSTREAM below, nothing else. The game's resources never do: external/KartSim/mirror is
// shipped with one text file, because the exe looks for that folder to recognize its project folder.
// Output: <out>/<name>/ (the folder as the user gets it) and <out>/<name>.zip with UTF-8 names. Prints counts and sizes.
// Exit code 1 when a part is missing or a file that must not be published got in (BANNED).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
if (!opt('project')) { console.error('usage: tas-release-pack.mjs --project <folder with everything> [--tracked <checkout>] [--exe <exe>] [--out <dir>] [--name <name>] [--url <url>]'); process.exit(2); }
const project = path.resolve(opt('project'));
const tracked = path.resolve(opt('tracked', here));
const exe = path.resolve(opt('exe', path.join(project, 'TAS工具.exe')));
const name = opt('name', 'kartsim-tas-tool');
const out = path.resolve(opt('out', path.join(project, 'runs/release')));
const stage = path.join(out, name);
const url = opt('url');
const version = fs.existsSync(path.join(tracked, 'VERSION')) ? fs.readFileSync(path.join(tracked, 'VERSION'), 'utf8').trim() : ''; // the release's name, tools/tas-publish.ps1 reads the same file

const posix = p => p.split(path.sep).join('/');
function walk(dir, base = dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, found);
    else if (entry.isFile()) found.push(posix(path.relative(base, full)));
  }
  return found;
}
/** The tracked files: git's list in a checkout, every file in an unpacked archive. */
function trackedFiles() {
  if (!fs.existsSync(path.join(tracked, '.git'))) return walk(tracked);
  return execFileSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-z'], { cwd: tracked, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
}

// Tracked files the tool runs on the user's computer: the Node physics and tools, and the training (service, installer, trainer patches).
const SHIPPED = f => (f.startsWith('tools/') || f.startsWith('training/')) && !/^training\/(tests|docs)\//.test(f) && !/(^|\/)(AGENTS|CLAUDE)\.md$/.test(f) && !/\.bat$/.test(f)
  && !/(^|\/)(__pycache__|\.pytest_cache)\//.test(f) // an unpacked archive that ran its tests has these; git never does
  && f !== 'tools/tas-publish.ps1'; // the owner's own step to the public repo
// Untracked files of the project folder. The catalog is tracked too, but the project's copy is the one the verifier wrote last.
const PARTS = ['kart-core/data/vehicles.json', 'training/catalog.json'];
const PART_FOLDERS = [['tools/kart-visual', f => f.endsWith('.json')]];
// What the Node tools import from KartSim (through kart-ai-lab's bootstrap): its client source, the loader, and three packages.
const UPSTREAM = [
  ['kart-ai-lab/package.json'], ['kart-ai-lab/src'],
  ['kart-ai-lab/node_modules/tsx'], ['kart-ai-lab/node_modules/esbuild'], ['kart-ai-lab/node_modules/@esbuild/win32-x64'],
  ['client/package.json'], ['client/tsconfig.json'], ['client/kartsim-upgrade.json'],
  ['client/src', f => !/\.test\.[tj]s$/.test(f)],
  ['client/node_modules/three/package.json'], ['client/node_modules/three/build'],
  // the addons the client source imports by name (the rest of three/examples is 20 MB nobody loads)
  ['client/node_modules/three/examples/jsm/loaders/DDSLoader.js'], ['client/node_modules/three/examples/jsm/loaders/TGALoader.js'],
  ['client/node_modules/three/examples/jsm/controls/OrbitControls.js'], ['client/node_modules/three/examples/jsm/controls/TransformControls.js'],
  ['client/node_modules/fflate'], ['client/node_modules/pako'],
  ['server-go/internal/data/economy/track-directory.json'], ['server-go/internal/data/economy/vehicle-directory.json'],
];
// Never published: this computer's settings, training output, Python environments, and the game's resources.
const BANNED = f => /(^|\/)(trainer\.json|\.env|folder\.txt)$/.test(f) || /\.(pt|rho|rho5|ksv|zip|log)$/.test(f)
  || /^(training|tools)\/(.*\/)?(runs|runtime|\.venv|__pycache__|\.pytest_cache)\//.test(f)
  || (f.startsWith('external/KartSim/mirror/') && f !== 'external/KartSim/mirror/README.txt');

let missing = 0, count = 0, bytes = 0;
const sizes = {};
function put(from, to, group) {
  if (!fs.existsSync(from)) { console.error(`missing: ${from}`); missing++; return; }
  const target = path.join(stage, to);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(from, target);
  const size = fs.statSync(target).size;
  count++; bytes += size; sizes[group] = (sizes[group] ?? 0) + size;
}

fs.rmSync(stage, { recursive: true, force: true });
fs.rmSync(`${stage}.zip`, { force: true });
fs.mkdirSync(stage, { recursive: true });

put(exe, 'TAS工具.exe', 'exe');
for (const f of trackedFiles().filter(SHIPPED)) if (!PARTS.includes(f)) put(path.join(tracked, f), f, f.split('/')[0]);
for (const f of PARTS) put(path.join(project, f), f, f.split('/')[0]);
for (const [dir, keep] of PART_FOLDERS) {
  const files = fs.existsSync(path.join(project, dir)) ? walk(path.join(project, dir)).filter(keep) : [];
  if (!files.length) { console.error(`missing: ${dir}`); missing++; }
  for (const f of files) put(path.join(project, dir, f), `${dir}/${f}`, dir.split('/')[0]);
}
const kartsim = path.join(project, 'external/KartSim');
for (const [rel, keep = () => true] of UPSTREAM) {
  const from = path.join(kartsim, rel);
  if (fs.existsSync(from) && fs.statSync(from).isDirectory()) {
    const files = walk(from).filter(keep);
    if (!files.length) { console.error(`missing: ${from}`); missing++; }
    for (const f of files) put(path.join(from, f), `external/KartSim/${rel}/${f}`, 'external');
  } else put(from, `external/KartSim/${rel}`, 'external');
}

const crlf = lines => `﻿${lines.join('\r\n')}\r\n`;
fs.mkdirSync(path.join(stage, 'external/KartSim/mirror'), { recursive: true });
fs.writeFileSync(path.join(stage, 'external/KartSim/mirror/README.txt'), crlf([
  '這個資料夾要留著：TAS 工具靠它認出自己的資料夾。',
  '遊戲資源不在這裡。第一次開啟工具時，它會把需要的資源下載到 training\\runtime。',
]));
fs.writeFileSync(path.join(stage, '說明.txt'), crlf([
  `KartSim TAS 工具${version ? ` ${version}` : ''}`,
  '',
  '1. 雙擊「TAS工具.exe」。',
  '2. 第一次開啟會出現「準備訓練環境」。按「開始準備」。要下載約 5 GB，需要約 9 GB 的硬碟空間。',
  '3. 準備好之後，工具自己開始練你選的賽道與車。',
  '',
  '整個資料夾要留在一起。不要只把 TAS工具.exe 拿出來。',
  ...(url ? ['', `使用說明：${url}`] : []),
]));
count += 2;

const banned = walk(stage).filter(BANNED);
for (const f of banned) console.error(`must not be published: ${f}`);

if (!missing && !banned.length) {
  const made = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    // entry by entry: CreateFromDirectory of Windows PowerShell's .NET writes "\" between folders, which only Windows tools read as folders
    'Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem; $from = $env:PACK_FROM; $top = Split-Path $from -Leaf;'
    + ' $zip = [IO.Compression.ZipFile]::Open($env:PACK_TO, [IO.Compression.ZipArchiveMode]::Create, [Text.Encoding]::UTF8);'
    + " try { foreach ($f in Get-ChildItem -LiteralPath $from -Recurse -File) { $name = $top + '/' + $f.FullName.Substring($from.Length + 1).Replace([string][char]92, '/');"
    + ' [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $name, [IO.Compression.CompressionLevel]::Optimal) } } finally { $zip.Dispose() }'],
    { windowsHide: true, encoding: 'utf8', env: { ...process.env, PACK_FROM: stage, PACK_TO: `${stage}.zip` } });
  if (made.status !== 0) { console.error(`zip failed: ${made.stderr}`); missing++; }
}

const mb = n => `${(n / 1e6).toFixed(1)} MB`;
console.log(`${count} files, ${mb(bytes)} in ${stage}`);
for (const [group, size] of Object.entries(sizes).sort((a, b) => b[1] - a[1])) console.log(`  ${group.padEnd(10)} ${mb(size)}`);
if (!missing && !banned.length) console.log(`${stage}.zip ${mb(fs.statSync(`${stage}.zip`).size)}`);
process.exit(missing || banned.length ? 1 : 0);
