// A motorcycle in the exe (#31): opens a race with a bike on the exe's server (the Rust core must answer, it used to
// panic on `motorcycleType`), then runs tas-game-parity.mjs on it, so the game's own race is compared with the exe's telemetry.
//   node tools/tas-exe-run.mjs --exe <exe> tools/tas-bike-check.mjs [--vehicle 1493] [--track village_R01] [--frames 3000] [--keys runs/demo/ref.frames.json]
// (tas-exe-run adds --web <origin>; the exe serves the API on the same origin.) Exit 1 on any failure.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const origin = opt('web', 'http://127.0.0.1:8793'), vehicle = Number(opt('vehicle', 1493)), track = opt('track', 'village_R01'), frames = opt('frames', '3000');
const raw = JSON.parse(fs.readFileSync(path.resolve(root, opt('keys', 'runs/demo/ref.frames.json')), 'utf8'));
const inputs = (Array.isArray(raw) ? raw : raw.frames ?? raw.inputs).map(f => { const k = [...f]; while (k.length < 6) k.push(0); return k; });
const say = line => process.stdout.write(`${line}\n`);

const open = await fetch(`${origin}/api/open`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ track, vehicle, laps: 2, inputs }) });
const core = open.headers.get('x-kartsim-core');
const body = await open.json().catch(() => ({}));
say(`open ${track} kart ${vehicle}: HTTP ${open.status}, core ${core}, ${body.error ?? 'no error'}`);
if (!open.ok || core !== 'rust') process.exit(1);
const info = await (await fetch(`${origin}/api/info`)).json();
say(`race: kart ${info.vehicle}, ${inputs.length} frames, finish ${JSON.stringify(info.finish ?? null)}`);
if (info.vehicle !== vehicle) { say('the exe did not switch to the bike'); process.exit(1); }
const tel = await (await fetch(`${origin}/api/telemetry?from=0&to=${frames}`)).json();
say(`nitro slots filled, most at once: ${Math.max(...tel.slots)}`);
const run = spawnSync(process.execPath, [path.join(root, 'tools/tas-game-parity.mjs'), frames, '--api', origin, '--web', origin], { stdio: 'inherit', windowsHide: true });
process.exit(run.status ?? 1);
