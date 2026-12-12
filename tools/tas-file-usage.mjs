// Lists tracked files outside training/ that the TAS tool does not use.
//   node tools/tas-file-usage.mjs            -> prints unused files, exits 1 if any
//   node tools/tas-file-usage.mjs --used     -> prints the used files and who first reached each
//   node tools/tas-file-usage.mjs --files <list>   -> the file list from a file (git ls-files -z) instead of git
// A file is used when it is a root (below) or when a used code file names it: by repo path,
// by file name (only when no other tracked file shares that name, or it sits in the same
// folder), or as a dotted Python module. Docs (.md/.txt/.csv) count only as roots: they
// mention many tools and would otherwise keep everything alive.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOTS = [
  /^tas\//, /^app\//, /^kart-core\//,
  /^tools\/tas-[^/]+$/, /^tests\/tas\.test\.mjs$/, /^tests\/test_tas\.py$/,
  /^tools\/remote_exe_test\.sh$/, /^tools\/kartsim-upgrade\.ps1$/,
  // JS baselines the Rust core is compared against, and the physics benchmark #8 measured with.
  /^tools\/track-structure\.mjs$/, /^tools\/bench-physics\.mjs$/, /^tests\/fast-query\.test\.mjs$/,
  /^(AGENTS|CLAUDE|HANDOFF)\.md$/, /^README(\.[A-Za-z-]+)?\.md$/, /^VERSION$/, /^\.git(ignore|attributes)$/,
  /^docs\/(tas-design|rust-exe-plan|secondary-machine)\.md$/,
  /^docs\/images\/[^/]+\.png$/, // README.md's screenshots: a doc names them, and docs only count as roots
  /^pytest\.ini$/, /^requirements\.txt$/,
  /^建置TAS工具\.bat$/, /^開發版TAS工具\.bat$/, /^發布公開版\.bat$/,
];
const PASSIVE = /\.(md|txt|csv)$/;

// `--files <list>`: the tracked files from a list (NUL separated, `git ls-files -z` output) instead of asking git, for a computer without git.
const listArg = process.argv.indexOf('--files');
const tracked = (listArg > 0 ? readFileSync(process.argv[listArg + 1], 'utf8') : execFileSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-z'], { encoding: 'utf8' }))
  .split('\0').filter((f) => f && !f.startsWith('training/'));
const byName = new Map();
for (const f of tracked) {
  const n = path.posix.basename(f);
  byName.set(n, (byName.get(n) ?? 0) + 1);
}

function names(content, from, f) {
  if (content.includes(f)) return true;
  const base = path.posix.basename(f);
  if (content.includes(base) && (byName.get(base) === 1 || path.posix.dirname(f) === path.posix.dirname(from))) return true;
  if (f.endsWith('.py') && f.includes('/') && content.includes(f.slice(0, -3).replaceAll('/', '.'))) return true;
  return false;
}

// A comment that names a file ("ported from keyboard-env.mjs") is not a use of it.
// A trailing comment needs whitespace before it, so `http://` inside a string survives.
function stripComments(file, text) {
  if (/\.(m?js|ts|rs)$/.test(file)) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  }
  if (/\.(py|sh|ps1|toml)$/.test(file)) {
    return text.replace(/<#[\s\S]*?#>/g, '').replace(/(^|\s)#.*$/gm, '').replace(/"""[\s\S]*?"""/g, '');
  }
  if (/\.bat$/.test(file)) return text.replace(/^\s*(rem|::).*$/gim, '');
  return text;
}

const reachedBy = new Map(tracked.filter((f) => ROOTS.some((r) => r.test(f))).map((f) => [f, 'root']));
const queue = [...reachedBy.keys()];
while (queue.length) {
  const from = queue.shift();
  if (PASSIVE.test(from)) continue;
  let content;
  try { content = stripComments(from, readFileSync(from, 'utf8')); } catch { continue; }
  for (const f of tracked) {
    if (reachedBy.has(f) || !names(content, from, f)) continue;
    reachedBy.set(f, from);
    queue.push(f);
  }
}

if (process.argv.includes('--used')) {
  for (const [f, by] of reachedBy) if (by !== 'root') console.log(`${f}  <- ${by}`);
} else {
  const unused = tracked.filter((f) => !reachedBy.has(f));
  for (const f of unused) console.log(f);
  console.error(`${unused.length} of ${tracked.length} tracked files unused by the TAS tool`);
  process.exitCode = unused.length ? 1 : 0;
}
