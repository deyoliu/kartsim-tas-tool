// Throwaway folders of the check tools (WebView2 profiles of the exe, headless Edge profiles, a fake LOCALAPPDATA), all in one
// place: %TEMP%\kartsim-tas-checks\<name>-XXXXXX. Every tool makes them with tempDir() and removes them with removeTemp().
//
// Why: one profile holds 0.6-0.7 GB (the game page's File System storage), and until 2026-12-11 almost every run left its
// folder behind (297 folders, 171 GB on the secondary). The tools end the exe with taskkill /F, which returns before Windows
// has closed the files of the killed WebView2 processes; Node 24's rmSync then fails at once with EPERM (it does not retry
// EPERM despite maxRetries, measured 0.01 s), the folder can be removed about 0.8 s later, and the failure was swallowed.
//
// removeTemp(dir) retries for up to 20 s, after the first failure ends the msedgewebview2.exe / msedge.exe processes whose
// command line names `dir` (never any other: the owner's tool and browser run on the same machine), and reports on stderr
// what it could not remove. It never throws, so a tool's exit code stays its own.
// tempDir(name) first sweeps: it removes every folder in %TEMP%\kartsim-tas-checks made more than SWEEP_HOURS ago that no
// process names on its command line. Bound: whatever happens to a run (killed hard, power cut), as soon as any check tool
// starts again the folder holds only folders made in the last SWEEP_HOURS hours, plus older ones a live process still uses.
// SWEEP_HOURS = 6: longer than the 4 h a run of the KartExeTest task may take (tools/register-exe-test-task.ps1), so the
// sweep never takes the folder of a run in progress.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(os.tmpdir(), 'kartsim-tas-checks');
const SWEEP_HOURS = 6;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Edge and WebView2 processes: [{ pid, cmd }] with the command line in lower case. */
function edgeProcesses() {
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe' OR Name='msedge.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
  const out = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, encoding: 'utf8' }).stdout?.trim();
  return out ? [JSON.parse(out)].flat().map(p => ({ pid: p.ProcessId, cmd: (p.CommandLine ?? '').toLowerCase() })) : [];
}
const names = (cmd, dir) => { const d = dir.toLowerCase(); return cmd.includes(`${d}\\`) || cmd.includes(`${d}"`) || cmd.includes(`${d} `) || cmd.endsWith(d); };

/** Removes `dir`, trying for up to `waitMs`; true when it is gone. Never throws: a folder it cannot remove is named on stderr. */
export function removeTemp(dir, waitMs = 20000) {
  if (!dir) return true;
  let error = null, ended = false;
  for (const end = Date.now() + waitMs; ; sleep(250)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { error = e; }
    if (!fs.existsSync(dir)) return true;
    if (!ended) {
      ended = true;
      for (const p of edgeProcesses().filter(p => names(p.cmd, dir))) spawnSync('taskkill', ['/PID', String(p.pid), '/F'], { windowsHide: true, stdio: 'ignore' });
    }
    if (Date.now() > end) break;
  }
  process.stderr.write(`tas-temp: could not remove ${dir} (${error?.code ?? 'still there'}); the next check tool removes it after ${SWEEP_HOURS} h\n`);
  return false;
}

/** A new empty folder %TEMP%\kartsim-tas-checks\<name>-XXXXXX, after removing the old leftovers there. */
export function tempDir(name) {
  fs.mkdirSync(ROOT, { recursive: true });
  const old = fs.readdirSync(ROOT, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(ROOT, e.name))
    .filter(d => { try { return Date.now() - fs.statSync(d).birthtimeMs > SWEEP_HOURS * 3600e3; } catch { return false; } });
  if (old.length) {
    const procs = edgeProcesses();
    for (const d of old) if (!procs.some(p => names(p.cmd, d))) removeTemp(d, 0); // nothing holds it: one try
  }
  return fs.mkdtempSync(path.join(ROOT, `${name}-`));
}
