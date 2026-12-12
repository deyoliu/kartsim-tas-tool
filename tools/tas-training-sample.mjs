//   node tools/tas-training-sample.mjs --theme desert [--hours 1] [--track <id>] [--kart 1587] [--port 8805]
import path from 'node:path';
import { withTable, readTable, TABLE, REFERENCE } from './tas-catalog.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const say = line => process.stdout.write(`${line}\n`);
const port = Number(opt('port', 8805)), hours = Number(opt('hours', 1)), kart = Number(opt('kart', REFERENCE.kart));
const api = async (route, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${route}: ${res.status}`);
  return data;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const live = a => !!a && ['starting', 'running', 'stopping'].includes(a.status);

async function main() {
  const state = await api('/api/train/state');
  if (!state.installed) return say(JSON.stringify({ result: 'skipped', reason: 'this computer cannot train yet' }));
  if (live(state.active)) return say(JSON.stringify({ result: 'skipped', reason: `a training is running (${state.active.track}); it is not interrupted` }));
  const table = readTable(path.resolve(opt('table', TABLE)));
  const track = opt('track') ?? table.tracks.find(t => t.status === 'ok' && t.theme === opt('theme') && !state.combos.some(c => c.track === t.id))?.id;
  if (!track) return say(JSON.stringify({ result: 'skipped', reason: 'no ok track of this theme without a training yet' }));
  const began = Date.now();
  await api('/api/train/start', { track, kart });
  let best = null;
  while (best === null && Date.now() - began < hours * 3600000) {
    await sleep(15000);
    const a = (await api('/api/train/state')).active;
    if (!a || a.track !== track) return say(JSON.stringify({ result: 'interrupted', reason: 'the training was changed by someone else', track }));
    best = a.best?.timeMs ?? null;
  }
  await api('/api/train/stop', {});
  const sample = { pass: best !== null, seconds: Math.round((Date.now() - began) / 1000), bestMs: best, at: new Date().toISOString() };
  withTable(t => { const row = t.tracks.find(r => r.id === track); if (row) row.sample = sample; });
  say(JSON.stringify({ result: sample.pass ? 'pass' : 'no-finish', track, ...sample }));
}
await main().catch(e => { say(JSON.stringify({ result: 'error', reason: String(e.message) })); process.exitCode = 1; });
