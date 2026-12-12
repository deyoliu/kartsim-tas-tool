// Runs a page tool on the exe's server instead of the dev servers: starts the exe (test mode: off screen, its own
// WebView2 data), runs `node <tool> --web <the exe's origin> <args...>`, then closes the exe. The tool keeps its own
// headless Edge; the exe serves the built page and answers /api, so it runs with no window (KARTSIM_TAS_HIDDEN) and off the
// tool's own port (KARTSIM_TAS_PORT, 8793): the owner's tool opens beside it as usual. Exit code: the tool's.
// Needs playwright-core (PLAYWRIGHT_CORE=<dir of the package>). On the secondary machine, through tools/remote_exe_test.sh:
//   bash tools/remote_exe_test.sh tools/tas-exe-run.mjs tools/tas-seek-ab.mjs --variants now --frames 24
//   node tools/tas-exe-run.mjs [--exe TAS工具.exe] [--cdp-port 8796] <tool.mjs> [tool args...]
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchExe, exited } from './tas-exe.mjs';
import { tempDir, removeTemp } from './tas-temp.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const argv = process.argv.slice(2);
const take = (flag, fallback) => { const i = argv.indexOf(flag); if (i < 0) return fallback; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const exe = path.resolve(root, take('--exe', 'TAS工具.exe')), cdpPort = take('--cdp-port', '8796');
const [tool, ...args] = argv;
if (!tool) { console.error('usage: tas-exe-run.mjs [--exe <exe>] [--cdp-port <port>] <tool.mjs> [args...]'); process.exit(2); }
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

const profile = tempDir('tas-exe-run');
process.env.KARTSIM_TAS_PORT ??= '8793';
process.env.KARTSIM_TAS_HIDDEN ??= '1';
let status = 1, proc = null;
try {
  const exeRun = await launchExe({ exe, chromium, cdpPort, profile });
  proc = exeRun.proc;
  const origin = new URL(exeRun.page.url()).origin;
  await exeRun.browser.close(); // the tool opens its own browser on the origin; the exe's window stays as it is
  status = spawnSync(process.execPath, [path.resolve(root, tool), '--web', origin, ...args], { stdio: 'inherit', windowsHide: true }).status ?? 1;
} finally {
  if (proc) {
    try { execFileSync('taskkill', ['/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
    if (!await exited(proc, 15000)) try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  }
  removeTemp(profile);
}
process.exit(status);
