// Golden data for the Rust export (issue #8 P3a): the real tools/tas-export.mjs exportRace on a set of key files, plus
// everything export-check compares it with.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/export-dump.mjs
// Writes under kart-core/data/export/ (gitignored):
//   js/<stem>.txt|.frames.json|.ksv   what exportRace wrote
//   golden/<case>.json                the request, the verify object, the env.step poses, the decoded recording, the
//                                     corridor probes (corridorDistance and offTrack on perturbed positions)
//   golden/<case>.body.bin            the .ksv's uncompressed body (decodeKrData)
//   golden/text-cases.json            formatInputs / parseInputs on random frames and hand-written texts
// Cases: two finished races (desert_R01 117.344 s, village_R01 1:32), a race that ends by `sequence ended` (ice_R01, random
// keys, many collisions), one that ends `stuck` (village_R01, full throttle, a file name with characters to replace),
// a 1-lap race and a second kart. No input I could find ends `off-track` or `timeout`: the probes cover the corridor
// numbers those rules read.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const out = path.join(root, 'kart-core/data/export');
const jsDir = path.join(out, 'js'), goldenDir = path.join(out, 'golden');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(jsDir, { recursive: true });
fs.mkdirSync(goldenDir, { recursive: true });

const { exportRace } = await import('../../tools/tas-export.mjs');
const { openRace } = await import('../../tools/race-core.mjs');
const { formatInputs, parseInputs } = await import('../../tools/tas-text.mjs');
const client = path.join(root, 'external/KartSim/client/src');
const { decodeKsvBody, decodeKrData } = await import(pathToFileURL(path.join(client, 'game/ghost/ksv-codec.ts')).href);
const { ksvCompression } = await import(pathToFileURL(path.join(client, 'codecs/ksv-compression.ts')).href);
const log = s => process.stdout.write(s + '\n');

const pad = frames => frames.map(f => { const g = f.slice(); while (g.length < 6) g.push(0); return g; });
const load = file => pad(JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')));
function randomKeys(seed, frames) {
  let s = seed >>> 0;
  const rnd = n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
  const o = [];
  while (o.length < frames) {
    const a = [rnd(4), 1, rnd(3), rnd(3), rnd(3), 0];
    for (let k = 2 + rnd(16); k > 0; k--) o.push(a);
  }
  return o.slice(0, frames);
}
const rep = (n, f) => Array.from({ length: n }, () => f);
const ref = load('runs/demo/ref.frames.json');
const cases = [
  { name: 'desert-117344', track: 'desert_R01', vehicle: 1587, laps: 2, inputs: load('runs/demo/desert-117344.frames.json') },
  { name: 'ref', track: 'village_R01', vehicle: 1587, laps: 2, inputs: ref },
  { name: 'ice-random', track: 'ice_R01', vehicle: 1587, laps: 2, inputs: randomKeys(7919, 2500) },
  { name: 'stuck 測試/x:y*z', track: 'village_R01', vehicle: 1587, laps: 2, inputs: rep(3000, [0, 1, 0, 0, 0, 0]) },
  { name: 'ref-1lap', track: 'village_R01', vehicle: 1587, laps: 1, inputs: ref },
  { name: 'kart-1634', track: 'village_R01', vehicle: 1634, laps: 2, inputs: ref.slice(0, 3000) },
];

const races = new Map();
const open = async c => { const k = `${c.track} ${c.vehicle} ${c.laps}`; if (!races.has(k)) races.set(k, await openRace({ track: c.track, vehicle: c.vehicle, laps: c.laps })); return races.get(k); };

// Corridor probes: keyboard-env offTrack and kart-ai-lab corridorDistance on the real state, moved by a few offsets.
const OFFSETS = [[0, 0, 0], [40, 0, 0], [0, 0, -60], [75, 0, 0], [0, 25, 0], [0, -25, 0], [-30, 0, 120], [0, 60, 0]];
function probes(race, inputs, every) {
  const { env, base } = race, rows = [];
  env.reset(0);
  const body = base.vehicle.body;
  for (let f = 0; f < inputs.length && !base.done; f++) {
    env.step(inputs[f]);
    if (f % every) continue;
    const home = { x: body.position.x, y: body.position.y, z: body.position.z };
    const probe = OFFSETS.map(([dx, dy, dz]) => {
      body.position.x = home.x + dx; body.position.y = home.y + dy; body.position.z = home.z + dz;
      const corridor = base.corridorDistance();
      return [corridor.lateral, env.offTrack(corridor)];
    });
    body.position.x = home.x; body.position.y = home.y; body.position.z = home.z;
    rows.push({ frame: f + 1, probe });
  }
  return rows;
}

for (const c of cases) {
  const race = await open(c);
  const dir = jsDir;
  const t0 = performance.now();
  const exported = await exportRace({ track: c.track, vehicle: c.vehicle, laps: c.laps, inputs: c.inputs, name: c.name, dir });
  const ms = Math.round(performance.now() - t0);
  const stem = path.basename(exported.files.text, '.txt');
  // The poses of the same race (what freshRace feeds buildKsv), then the probes (a second pass over the same keys).
  race.raceStep(c.inputs);
  const poses = race.base.poses.map(p => p.slice());
  const bytes = new Uint8Array(fs.readFileSync(exported.files.ksv));
  const body = decodeKrData(bytes.subarray(4), ksvCompression);
  const recording = decodeKsvBody(body, 1500);
  const every = c.name === 'desert-117344' || c.name === 'ref' || c.name === 'ice-random' ? 25 : 40;
  const probeRows = probes(race, c.inputs, every);
  fs.writeFileSync(path.join(goldenDir, `${c.name.replace(/[^\w-]+/g, '_')}.body.bin`), body);
  fs.writeFileSync(path.join(goldenDir, `${c.name.replace(/[^\w-]+/g, '_')}.json`), JSON.stringify({
    ...c, stem, files: Object.fromEntries(Object.entries(exported.files).map(([k, f]) => [k, path.basename(f)])), verify: exported.verify,
    poses, recording: { ...recording, opaqueBlob: Array.from(recording.opaqueBlob) }, offsets: OFFSETS, probes: probeRows,
  }));
  log(`${c.name}: ${JSON.stringify(exported.verify.race)} ksv ${exported.verify.ksv.bytes} bytes, ${poses.length} poses, ${probeRows.length} probe rows, exportRace ${ms} ms`);
}

// tas-text: random frames through formatInputs (with parseInputs on its output) and hand-written texts through parseInputs.
let s = 99;
const rnd = n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
const formatCases = Array.from({ length: 40 }, (_, i) => {
  const inputs = [];
  while (inputs.length < rnd(i < 3 ? 1 : 400)) {
    const f = [rnd(4), rnd(3), rnd(3), rnd(3), rnd(3), rnd(3)];
    for (let k = rnd(30); k >= 0; k--) inputs.push(f);
  }
  const meta = i % 3 ? { track: 'desert_R01', vehicle: 1587, laps: 2 } : {};
  return { inputs, meta: Object.entries(meta), text: formatInputs(inputs, meta), parsed: parseInputs(formatInputs(inputs, meta)) };
});
const texts = [
  '# tas track=desert_R01 vehicle=1587 laps=2 frames=10\n0.000-0.160 up\n0.032 repress up\n0.048-0.096 left\n',
  '# tas frames=4\r\n0.000-0.064 UP\r\n0.016 REPRESS up\r\n\r\n# comment\r\n',
  '0.000-0.032 up\n0.016 repress shift\n',
  '#tas frames=3\n0.000-0.032 up\n',
  '# tas frames=2.0 x=-3 y=1.5 z=abc w\n0.000-0.016 down\n',
  '# tas frames=2\n0.000-0.080 up\n',
  '0.000-0.017 up\n',
  '0.016-0.016 up\n',
  '0.032-0.016 up\n',
  '1.0 repress left\n',
  '0.000-0.016 jump\n',
  'hello\n',
  '0.000 - 0.032 ctrl\n0 -0.016 charger\n',
  '0.000-0.032\tup\n',
  '0.016 repress  shift\n0.016 repress charger\n0.032 repress down\n',
  '  \n\n   \n',
  '',
  '# tas frames=abc\n0.000-0.032 up\n',
  '# tas frames=-5\n',
  '1e3-2 up\n',
  '0.000-0.016 up extra\n',
  '5.-6 up\n',
  '0.0-0.048 left\n0.016-0.064 left\n0.032-0.080 right\n',
];
const parseCases = texts.map(text => {
  try { const r = parseInputs(text); return { text, inputs: r.inputs, meta: r.meta }; }
  catch (error) { return { text, error: error.message }; }
});
fs.writeFileSync(path.join(goldenDir, 'text-cases.json'), JSON.stringify({ formatCases, parseCases }));
log(`text cases: ${formatCases.length} format, ${parseCases.length} parse (${parseCases.filter(c => c.error).length} errors)`);
