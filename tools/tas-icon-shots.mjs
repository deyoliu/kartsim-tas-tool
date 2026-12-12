// #16: screenshots that show the exe's icon where Windows shows it: the title bar and the taskbar (the exe opened
// normally, maximized), Alt+Tab (held while capturing) and Explorer (the exe selected in its folder).
// Runs on a desktop session: on the secondary machine through tools/remote_exe_test.sh.
//   bash tools/remote_exe_test.sh --fetch runs/bench/icon tools/tas-icon-shots.mjs
// Writes runs/bench/icon/{window,alttab,explorer}.png. Exit 1 if the exe has no icon resource.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const exe = path.join(root, 'TAS工具.exe'), out = path.join(root, 'runs/bench/icon');
fs.mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ps = script => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
const HELPERS = `
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Shot {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr ExtractIcon(IntPtr inst, string file, int index);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
}
'@
function Save-Screen($file) {
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size); $g.Dispose()
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
}`;
const q = s => `'${s.replace(/'/g, "''")}'`;

const hasIcon = ps(`${HELPERS}; [Shot]::ExtractIcon([IntPtr]::Zero, ${q(exe)}, 0) -ne [IntPtr]::Zero`).trim() === 'True';
console.log(`icon resource in the exe: ${hasIcon}`);

const proc = spawn(exe, [], { stdio: 'ignore', windowsHide: false });
try {
  for (const until = Date.now() + 90000; Date.now() < until; await sleep(500)) {
    const title = ps(`(Get-Process -Id ${proc.pid} -ErrorAction SilentlyContinue).MainWindowTitle`).trim();
    if (title) { console.log(`window: ${title}`); break; }
  }
  await sleep(8000); // the page paints
  ps(`${HELPERS}; Save-Screen ${q(path.join(out, 'window.png'))}`);
  // Alt held, Tab pressed: the switcher stays up while Alt is down
  ps(`${HELPERS}; [Shot]::keybd_event(0x12,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 100; [Shot]::keybd_event(0x09,0,0,[UIntPtr]::Zero); [Shot]::keybd_event(0x09,0,2,[UIntPtr]::Zero);
      Start-Sleep -Milliseconds 1200; Save-Screen ${q(path.join(out, 'alttab.png'))}; [Shot]::keybd_event(0x1B,0,0,[UIntPtr]::Zero); [Shot]::keybd_event(0x1B,0,2,[UIntPtr]::Zero); [Shot]::keybd_event(0x12,0,2,[UIntPtr]::Zero)`);
  // minimize the exe so the Explorer window it opens is on top
  ps(`${HELPERS}; [void][Shot]::ShowWindow((Get-Process -Id ${proc.pid}).MainWindowHandle, 6)`);
  spawn('explorer.exe', [`/select,${exe}`], { stdio: 'ignore', detached: true }).unref();
  await sleep(4000);
  // bring that window to the front, maximized (another app may be on top); an Alt tap lets SetForegroundWindow work
  ps(`${HELPERS}; $w = (New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.LocationURL -like '*kartrider*' } | Select-Object -First 1
      if ($w) { $h = [IntPtr]$w.HWND; [Shot]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [Shot]::keybd_event(0x12,0,2,[UIntPtr]::Zero); [void][Shot]::ShowWindow($h, 3); [void][Shot]::SetForegroundWindow($h) }`);
  await sleep(1500);
  ps(`${HELPERS}; Save-Screen ${q(path.join(out, 'explorer.png'))}`);
  // close the Explorer window this opened (the shell process stays)
  ps(`(New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.LocationURL -like '*kartrider*' } | ForEach-Object { $_.Quit() }`);
} finally {
  try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
}
console.log(`screenshots in ${path.relative(root, out)}`);
process.exitCode = hasIcon ? 0 : 1;
