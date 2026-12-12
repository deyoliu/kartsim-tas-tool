// Wall hits of a key file, and where the time against a human record is lost.
//
// Replays the keys in the TAS physics (the TAS repo's TasSession: the game's own physics, per-frame telemetry), finds every wall hit
// (the game's crash counter, resultCrashCount, goes up), joins hits closer than 0.5 s into one, and for each prints when it happened,
// the checkpoint segment (tools/tas-checkpoints.mjs of the TAS repo: 12 per lap on desert) and route section, the speed before and the lowest
// speed after, how long the kart needs to get back to 97% of the speed it had, and what that cost: metres behind a kart that kept the speed,
// and seconds (those metres at the speed before). Then, per checkpoint segment, the time against a human record
// (the TAS repo's tas-human-compare: runs/ref-video/*-speed.json) next to the hits in it.
//
// Runs from the TAS repo's kart-ai-lab, like tas-verify, with that repo's node (the PPO repo's physics files are not the ones used here):
//   cd <TAS repo>/external/KartSim/kart-ai-lab && ../../../bin/node.exe --import ./src/bootstrap.mjs ../../../training/tools/wall-scan.mjs <frames.json> [more]
//       --human <TAS repo>/runs/ref-video/xun-speed.json [--tas <TAS repo>] [--track desert_R01] [--vehicle 1587] [--laps 2] [--json out.json]
// A frames.json is an array of frames or { frames | inputs }: [steer, up, shift, ctrl, charger, down] each.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FRAME_S = 0.016;
const out = line => process.stdout.write(`${line}\n`);
const { values: a, positionals: files } = parseArgs({ allowPositionals: true, options: {
  tas: { type: 'string', default: process.env.TAS_REPO ?? 'D:/side-project/kartrider-tas-tool' },
  human: { type: 'string' }, track: { type: 'string', default: 'desert_R01' }, vehicle: { type: 'string', default: '1587' },
  laps: { type: 'string', default: '2' }, json: { type: 'string' },
} });
if (!files.length) { process.stderr.write('usage: wall-scan.mjs <frames.json> [more] [--human speed.json] [--tas <TAS repo>] [--json out.json]\n'); process.exit(2); }
const load = name => import(pathToFileURL(path.join(a.tas, 'tools', name)).href);
const { TasSession, trackMap, validateInputs } = await load('tas-session.mjs');
const { routeNext } = await load('tas-gates.mjs');
const { checkpointCuts } = await load('tas-advance.mjs');
const { humanLoss } = await load('tas-human-compare.mjs');
const human = a.human ? JSON.parse(fs.readFileSync(a.human, 'utf8')) : null;

const report = [];
for (const file of files) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const inputs = validateInputs(Array.isArray(raw) ? raw : raw.frames ?? raw.inputs);
  const session = await TasSession.create({ track: a.track, vehicle: Number(a.vehicle), laps: Number(a.laps), inputs });
  const { kmh, section, collisions, lap } = session.cols;
  const n = session.finishFrame ?? inputs.length;
  const an = { cols: session.cols, next: routeNext(session.race.world), finishFrame: session.finishFrame, simulated: session.simulated };
  const gates = trackMap(session.race.world).checkpoints.gates;
  const bounds = [0, ...checkpointCuts(an, gates).map(c => c.frame), n];
  const segmentOf = f => { let k = 0; while (k + 1 < bounds.length - 1 && f >= bounds[k + 1]) k++; return k; };

  // one hit per cluster of crash-counter increments less than 0.5 s apart
  const events = [];
  for (let f = 1; f < n; f++) if (collisions[f] > collisions[f - 1]) events.push(f);
  const clusters = [];
  for (const f of events) { const c = clusters.at(-1); if (c && f - c.last <= 31) { c.last = f; c.count++; } else clusters.push({ first: f, last: f, count: 1 }); }
  const hits = clusters.map((c, i) => {
    const f0 = c.first;
    let before = 0; for (let f = Math.max(0, f0 - 3); f < f0; f++) before = Math.max(before, kmh[f]);
    let low = Infinity, lowAt = f0; for (let f = f0; f <= Math.min(n - 1, f0 + 16); f++) if (kmh[f] < low) { low = kmh[f]; lowAt = f; }
    const limit = Math.min(n - 1, f0 + 250, i + 1 < clusters.length ? clusters[i + 1].first - 1 : Infinity); let back = f0; while (back < limit && kmh[back] < 0.97 * before) back++; // ends where the next hit starts, so hits are not counted twice
    let metres = 0; for (let f = f0; f <= back; f++) metres += Math.max(0, before - kmh[f]) / 3.6 * FRAME_S;
    return { t: +(f0 * FRAME_S).toFixed(3), lap: lap[f0], segment: segmentOf(f0), section: section[f0], events: c.count, spanMs: Math.round((c.last - c.first + 1) * FRAME_S * 1000),
      before: +before.toFixed(0), low: +low.toFixed(0), dropKmh: +(before - low).toFixed(0), lowAfterMs: Math.round((lowAt - f0) * FRAME_S * 1000), recoverS: +((back - f0) * FRAME_S).toFixed(2),
      lostM: +metres.toFixed(1), lostS: before > 0 ? +(metres / (before / 3.6)).toFixed(2) : 0 };
  });

  const finish = session.finishFrame;
  out(`\n${path.basename(file)}: ${finish === null ? 'does not finish' : `finish ${(finish * FRAME_S).toFixed(3)} s`}, crash counter ${collisions[n - 1]}, ${hits.length} wall hits (${events.length} counter steps)`);
  out('hit    t(s) lap seg section  km/h before->low  drop  low_after_ms  span_ms  recover_s  lost_m  lost_s');
  hits.forEach((h, i) => out(`${String(i + 1).padStart(3)} ${h.t.toFixed(2).padStart(7)} ${String(h.lap).padStart(3)} ${String(h.segment).padStart(3)} ${String(h.section).padStart(7)}  ${String(h.before).padStart(5)} -> ${String(h.low).padStart(4)}  ${String(h.dropKmh).padStart(4)}  ${String(h.lowAfterMs).padStart(11)}  ${String(h.spanMs).padStart(7)}  ${h.recoverS.toFixed(2).padStart(9)}  ${h.lostM.toFixed(1).padStart(6)}  ${h.lostS.toFixed(2).padStart(6)}`));
  const sum = (list, key) => list.reduce((s, h) => s + h[key], 0);
  out(`total: ${sum(hits, 'lostS').toFixed(2)} s, ${sum(hits, 'lostM').toFixed(0)} m behind a kart that kept its speed; speed dropped ${sum(hits, 'dropKmh')} km/h in all (the wall-speed penalty counts those drops: metres per km/h = ${(sum(hits, 'lostM') / Math.max(1, sum(hits, 'dropKmh'))).toFixed(2)})`);

  let segments = [];
  if (human) {
    const r = humanLoss(an, human, gates);
    segments = r.segments.map((s, k) => {
      const inSeg = hits.filter(h => h.segment === k);
      return { segment: k, from: +(bounds[k] * FRAME_S).toFixed(2), ours: +s.ours.toFixed(2), human: +s.human.toFixed(2), lost: +s.lost.toFixed(2), minOurs: Math.round(s.minOurs), minHuman: Math.round(s.minHuman),
        hits: inSeg.length, hitLostS: +sum(inSeg, 'lostS').toFixed(2) };
    });
    out(`\nagainst ${human.label}: ours ${r.ours.toFixed(2)} s, human ${r.human.toFixed(2)} s, ${(r.ours - r.human).toFixed(2)} s behind; segments that lose >= 0.15 s or have a hit:`);
    out('seg  from_s  ours_s  human_s  lost_s  min_ours  min_human  hits  hit_lost_s');
    for (const s of segments) if (s.lost >= 0.15 || s.hits) out(`${String(s.segment).padStart(3)} ${s.from.toFixed(1).padStart(7)} ${s.ours.toFixed(2).padStart(7)} ${s.human.toFixed(2).padStart(8)} ${s.lost.toFixed(2).padStart(7)} ${String(s.minOurs).padStart(9)} ${String(s.minHuman).padStart(10)} ${String(s.hits).padStart(5)} ${s.hitLostS.toFixed(2).padStart(11)}`);
    const withHits = segments.filter(s => s.hits), lostThere = withHits.reduce((x, s) => x + s.lost, 0), lostTotal = segments.reduce((x, s) => x + Math.max(0, s.lost), 0);
    out(`segments with hits: ${withHits.length} of ${segments.length}, they lose ${lostThere.toFixed(2)} s of the ${lostTotal.toFixed(2)} s lost in all segments that lose time`);
  }
  report.push({ file, finish: finish === null ? null : +(finish * FRAME_S).toFixed(3), hits, segments, bounds });
}
if (a.json) fs.writeFileSync(a.json, JSON.stringify(report, null, 1));
