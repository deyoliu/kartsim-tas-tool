// The exe's physics (kart-core) runs a track's moving obstacles as the game does (issue #34, kart-core/src/physics/obstacle_*.rs): /api/open opens such a track,
// and what the exe answers for it equals what tools/tas-session.mjs answers in Node. Checked on the exe's server:
//   node tools/tas-exe-run.mjs --exe <exe> tools/tas-exe-open-check.mjs [--open forest_R06] [--session <tas dump>] [--refuse <tracks>] [--also village_R14]
// (tas-exe-run passes --web <origin>; on the secondary through tools/remote_exe_test.sh, port 8793, no window.)
// --open: tracks that must open (HTTP 200, /api/info and /api/map answer, a 900-frame race on them simulates every frame). Last, desert_R01 must open again.
// --session: a dump of kart-core/tools/tas-dump.mjs (made from the same keys on the Node side): the exe opens its track with its inputs, replays its script of
//   edits and sets over HTTP (every edit restores a snapshot and re-simulates), and after every step the first changed frame, the summary (but the
//   re-simulation time) and the telemetry from that frame on equal the dump's, number by number.
// --refuse: tracks the exe still cannot run (an animation feature kart-core does not port): HTTP 400 with the one sentence, the open race untouched. Default none.
// --also: tracks only reported (what the exe does with them: status, answer, whether the open race and the server still answer); none by default.
// Exit code 0 = all as expected. Tracks kept in a DataPack open like the others (issue #39): village_R14, ice_I11, china_I09 are in the --open list of the check.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { parseArgs } from 'node:util';

const SENTENCE = '這張賽道有會動的機關，編輯器還開不了';
const { values: opt } = parseArgs({ options: {
  web: { type: 'string' }, open: { type: 'string', default: 'forest_R06' }, session: { type: 'string' }, refuse: { type: 'string', default: '' }, also: { type: 'string', default: '' },
} });
if (!opt.web) { console.error('usage: tas-exe-open-check.mjs --web <the exe origin> (through tools/tas-exe-run.mjs)'); process.exit(2); }

const call = async (method, route, body) => {
  const res = await fetch(`${opt.web}${route}`, { method, headers: { 'content-type': 'application/json', origin: opt.web }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(180000) })
    .catch(e => ({ status: 0, text: async () => String(e) }));
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
};
const open = (track, inputs) => call('POST', '/api/open', { track, vehicle: 1587, laps: 2, ...(inputs ? { inputs } : {}) });
const state = async () => {
  const info = await call('GET', '/api/info'), map = await call('GET', '/api/map');
  const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 12);
  const { lastSim, ...rest } = info.json ?? {}; // how long the last simulation took differs from run to run
  return { info: info.status, track: info.json?.track, infoHash: hash(JSON.stringify(rest)), map: map.status, mapHash: hash(map.text), ...(map.status === 200 ? {} : { mapError: map.text.slice(0, 200) }) };
};
/** The first place where two parsed JSON values differ, or null. */
function firstDifference(a, b, path = '') {
  if (a === b) return null;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return `${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array vs object`;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) { const d = firstDifference(a[k], b[k], `${path}.${k}`); if (d) return d; }
  return null;
}
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const first = await state();
console.log(`before: ${JSON.stringify(first)}`);
check(first.info === 200 && first.map === 200, 'the exe answers /api/info and /api/map on its first race');

for (const track of opt.open.split(',').filter(Boolean)) {
  const r = await open(track), after = await state();
  console.log(`open ${track}: HTTP ${r.status} ${r.text.slice(0, 160)}; then ${JSON.stringify(after)}`);
  check(r.status === 200 && after.track === track && after.info === 200 && after.map === 200, `${track}: opens (HTTP 200, /api/info names it, /api/map answers)`);
  const race = await call('POST', '/api/inputs', { inputs: Array.from({ length: 900 }, () => [0, 1, 0, 0, 0, 0]) });
  check(race.status === 200 && race.json?.summary?.simulated === 900, `${track}: a 900-frame race simulates every frame (${race.json?.summary?.simulated ?? race.text.slice(0, 120)})`);
}
for (const track of opt.refuse.split(',').filter(Boolean)) {
  const before = await state();
  const r = await open(track), after = await state();
  console.log(`open ${track}: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  check(r.status === 400 && r.json?.error === SENTENCE, `${track}: HTTP 400 with the sentence`);
  check(JSON.stringify(after) === JSON.stringify(before), `${track}: the race that was open still answers (info, map identical: ${JSON.stringify(after)})`);
}
for (const track of opt.also.split(',').filter(Boolean)) {
  const r = await open(track), after = await state();
  console.log(`also ${track}: HTTP ${r.status} ${r.text.slice(0, 300)}`);
  console.log(`  afterwards the exe answers info ${after.info}, map ${after.map}${after.mapError ? ` (${after.mapError})` : ''}, track ${after.track}`);
  const back = await open('desert_R01');
  console.log(`  and then opens desert_R01: HTTP ${back.status}`);
}

if (opt.session) {
  const dump = JSON.parse(fs.readFileSync(opt.session, 'utf8'));
  const view = res => { const { lastSim, ...summary } = res.json?.summary ?? {}; return { from: res.json?.from, summary, telemetry: res.json?.telemetry }; };
  const started = Date.now();
  const opened = await call('POST', '/api/open', { track: dump.track, vehicle: dump.vehicle, laps: dump.laps, inputs: dump.inputs });
  let bad = 0;
  const compare = (i, res) => {
    const d = firstDifference(dump.steps[i], view(res));
    if (d) { bad++; console.log(`  step ${i}: ${d}`); }
  };
  check(opened.status === 200, `${dump.track}: opens with the dump's ${dump.inputs.length} inputs (HTTP ${opened.status} ${opened.status === 200 ? '' : opened.text.slice(0, 160)})`);
  if (opened.status === 200) {
    compare(0, opened);
    for (let i = 0; i < dump.script.length; i++) {
      const step = dump.script[i];
      const res = step.set ? await call('POST', '/api/inputs', { inputs: step.set }) : await call('POST', '/api/edit', step.edit);
      if (res.status !== 200) { bad++; console.log(`  step ${i + 1}: HTTP ${res.status} ${res.text.slice(0, 160)}`); continue; }
      compare(i + 1, res);
    }
    check(bad === 0, `${dump.track}: the exe equals Node in all ${dump.steps.length} steps (first changed frame, summary, telemetry; ${((Date.now() - started) / 1000).toFixed(0)} s)`);
  }
}
const again = await open('desert_R01'), end = await state();
console.log(`open desert_R01: HTTP ${again.status}; ${JSON.stringify(end)}`);
check(again.status === 200 && end.track === 'desert_R01' && end.info === 200 && end.map === 200, 'desert_R01 opens afterwards');
console.log(failed ? `${failed} failed` : 'passed');
process.exitCode = failed ? 1 : 0;
