// Starts the TAS exe (app/) for an automated check and attaches Playwright to its page.
// KARTSIM_TAS_TEST puts the window off screen, unfocused and out of the taskbar, and WebView2's data in `profile`;
// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS opens WebView2's DevTools port. Used by tas-bench.mjs --exe and tas-exe-smoke.mjs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const answers = async url => { try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };

/** -> { proc, browser, context, page, tCdp } (tCdp: performance.now() when the DevTools port first answered). */
/** noSystemNode: start the exe with no Node on PATH, as on a machine without Node (it must not need Node). */
/** browserArgs: more WebView2 switches (tas-bench --memdump adds --enable-memory-infra). */
export async function launchExe({ exe, chromium, cdpPort, profile, timeoutMs = 120000, noSystemNode = false, browserArgs = '' }) {
  const cdp = `http://127.0.0.1:${cdpPort}`;
  if (await answers(`${cdp}/json/version`)) throw new Error(`port ${cdpPort} already answers; stop it first`);
  const env = { ...process.env, KARTSIM_TAS_TEST: profile, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort} ${browserArgs}`.trim() };
  if (noSystemNode) {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
    env[key] = env[key].split(path.delimiter).filter(d => !fs.existsSync(path.join(d, 'node.exe'))).join(path.delimiter);
  }
  const proc = spawn(exe, [], { windowsHide: true, stdio: 'ignore', env });
  try { return await attach(proc, cdp, chromium, timeoutMs); } catch (e) { proc.kill(); throw e; }
}

async function attach(proc, cdp, chromium, timeoutMs) {
  const end = performance.now() + timeoutMs;
  let tCdp = null;
  // Connect once the exe's page is a target: connecting earlier leaves Playwright without it.
  for (;; await sleep(100)) {
    if (performance.now() > end) throw new Error('the exe never opened its page');
    if (proc.exitCode !== null) throw new Error(`the exe exited with ${proc.exitCode}`);
    const list = await fetch(`${cdp}/json/list`).then(r => r.json()).catch(() => null);
    if (list && tCdp === null) tCdp = performance.now();
    if (list?.some(t => t.type === 'page' && t.url.startsWith('http://127.0.0.1'))) break;
  }
  const browser = await chromium.connectOverCDP(cdp);
  let context, page;
  for (const until = performance.now() + 20000; !page && performance.now() < until; await sleep(100)) { // attaching takes a moment
    context = browser.contexts()[0];
    page = context?.pages().find(p => p.url().startsWith('http://127.0.0.1'));
  }
  if (!page) throw new Error(`no page over CDP: ${context?.pages().map(p => p.url()).join(', ')}`);
  return { proc, browser, context, page, tCdp };
}

/** Waits up to `ms` for the process to end; true if it did. */
export async function exited(proc, ms) {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(100)) if (proc.exitCode !== null || proc.signalCode) return true;
  return proc.exitCode !== null || proc.signalCode !== null;
}
