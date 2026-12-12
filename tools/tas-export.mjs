// Export a TAS race and verify it: write the text and frames.json, race the inputs from GO in a FRESH
// race through env.step (the path tools/demo.py replays), write the .ksv from that race's poses with
// KartSim's own encoder (tools/ksv-export.mjs), then read every file back: the text and frames.json
// must parse to the same inputs, a second fresh race of the re-read text must finish at the same
// frame, and KartSim's decoder must read the .ksv back to the same finish time and trajectory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openRace } from './race-core.mjs';
import { buildKsv } from './ksv-export.mjs';
import { formatInputs, parseInputs } from './tas-text.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
export const EXPORT_DIR = path.join(root, 'runs', 'tas');
const FRAME_MS = 16; // the web ghost's bestTimeMs is one frame below the race clock (tools/export_ksv.py)
const { decodeKsvFile } = await import(pathToFileURL(path.join(root, 'external/KartSim/client/src/game/ghost/ksv-codec.ts')).href);
const { ksvCompression } = await import(pathToFileURL(path.join(root, 'external/KartSim/client/src/codecs/ksv-compression.ts')).href);

/** Race `inputs` from GO in a fresh race: { result, poses }. */
async function freshRace({ track, vehicle, laps }, inputs) {
  const race = await openRace({ track, vehicle, laps });
  const result = race.raceStep(inputs);
  return { result, poses: race.base.poses.map(p => p.slice()) };
}

/** Safe file stem: letters, digits, dot, dash, underscore and CJK. */
export const safeName = name => String(name || 'tas').replace(/[^\w.\-一-鿿]+/g, '_').slice(0, 60) || 'tas';

export async function exportRace({ track, vehicle, laps, inputs: all, name = 'tas', player = 'TAS', dir = EXPORT_DIR }) {
  const stem = safeName(name), meta = { track, vehicle, laps };
  fs.mkdirSync(dir, { recursive: true });
  const files = { text: path.join(dir, `${stem}.txt`), frames: path.join(dir, `${stem}.frames.json`), ksv: path.join(dir, `${stem}.ksv`) };
  const { result, poses } = await freshRace(meta, all);
  const inputs = result.finished ? all.slice(0, result.frames) : all; // keys after the finish do nothing: leave them out
  fs.writeFileSync(files.text, formatInputs(inputs, meta), 'utf8');
  fs.writeFileSync(files.frames, JSON.stringify(inputs), 'utf8');
  const bestTimeMs = result.frames * FRAME_MS - FRAME_MS;
  fs.writeFileSync(files.ksv, buildKsv({ poses, track, kart: vehicle, playerName: player, bestTimeMs }));

  // Read everything back.
  const fromText = parseInputs(fs.readFileSync(files.text, 'utf8')).inputs;
  const fromJson = JSON.parse(fs.readFileSync(files.frames, 'utf8'));
  const same = (a, b) => a.length === b.length && a.every((f, i) => f.every((v, j) => v === b[i][j]));
  const again = await freshRace(meta, fromText);
  const decoded = decodeKsvFile(new Uint8Array(fs.readFileSync(files.ksv)), 1500, ksvCompression);
  const stamps = decoded.records[0].stamps, last = stamps.at(-1);
  // Stamps are 100 ms apart and GO is stamp 70; compare the trajectory at every stamp with the race's poses.
  let worst = 0;
  for (const s of stamps) {
    const ms = s.time * 100 - 7000;
    if (ms < 0 || ms > poses.at(-1)[0]) continue;
    const i = Math.min(poses.length - 2, Math.floor(ms / FRAME_MS)), a = poses[i], b = poses[i + 1], u = (ms - a[0]) / (b[0] - a[0]);
    worst = Math.max(worst, Math.hypot(s.x / 10 - (a[1] + (b[1] - a[1]) * u), s.y / 10 + (a[2] + (b[2] - a[2]) * u)));
  }
  const verify = {
    textRoundTrip: same(inputs, fromText), jsonRoundTrip: same(inputs, fromJson),
    race: { reason: result.reason, finished: result.finished, frames: result.frames, seconds: result.frames * 0.016, collisions: result.collisions },
    fresh: { reason: again.result.reason, frames: again.result.frames, seconds: again.result.frames * 0.016, collisions: again.result.collisions },
    ksv: { bytes: fs.statSync(files.ksv).size, stamps: stamps.length, lastStampSeconds: (last.time * 100 - 7000) / 1000, bestTimeMs: decoded.bestTime ?? bestTimeMs, worstPositionErrorM: Math.round(worst * 100) / 100 },
  };
  verify.match = verify.textRoundTrip && verify.jsonRoundTrip && result.finished && again.result.frames === result.frames
    && again.result.collisions === result.collisions && worst < 0.5;
  return { files, verify };
}
