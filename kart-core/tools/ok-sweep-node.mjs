// Node side of one ok-sweep confirmation (kart-core/tools/ok-sweep.mjs): the Node physics of today on one track with one keys file, no dump, no hashes.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/ok-sweep-node.mjs <track> <keys .frames.json> [laps 2] [vehicle 1587]
// Prints one JSON line {frames, done, reason}: frames = steps taken when the race ended (what race-dump.mjs's `end` line holds) or all the keys.
import fs from 'node:fs';

const [track, keysFile, laps = '2', vehicle = '1587'] = process.argv.slice(2);
const { openRace } = await import('../../tools/race-core.mjs');
const race = await openRace({ track, vehicle: Number(vehicle), laps: Number(laps) });
const keys = (j => Array.isArray(j) ? j : j.frames ?? j.inputs)(JSON.parse(fs.readFileSync(keysFile, 'utf8')));
race.env.reset(0);
let frame = 0;
for (; frame < keys.length && !race.base.done; frame++) {
  const k = [...keys[frame]];
  while (k.length < 6) k.push(0);
  race.step(k);
}
process.stdout.write(JSON.stringify({ frames: frame, done: race.base.done, reason: race.base.reason ?? null }) + '\n');
