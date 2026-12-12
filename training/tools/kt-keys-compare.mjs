// Replay an official-trainer key file (converted by kt-keys-to-frames.mjs) in the shared physics (race-core, the TAS
// tool's session path) and compare the kart with the per-tick states the upstream export recorded
// (ticks[i].state = x y z vx vy vz boostGauge nitro physicsState animationSlot action after tick i): the same race when
// every difference is 0. Position and velocity alone miss a hidden fork (a nitro slot, a gauge, a boost state that
// differs while the kart is still in the same place), so the first tick where any recorded field differs is named too.
// Run from external/KartSim/kart-ai-lab like the other tools that use race-core:
//   node --import ./src/bootstrap.mjs ../../../training/tools/kt-keys-compare.mjs <upstream keys.json> [--detail 0-30]
// Prints the finish frame, the first tick whose position or velocity differs, the first tick and field where any
// recorded value differs, and the largest difference.
import fs from 'node:fs';
import { openRace } from '../../tools/race-core.mjs';
import { ticksToFrames } from './kt-keys-to-frames.mjs';

const say = line => process.stdout.write(`${line}\n`); // race-core silences console.log
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : fallback; };
const detail = opt('detail');
const data = JSON.parse(fs.readFileSync(args[0], 'utf8'));
const frames = ticksToFrames(data.ticks);
const race = await openRace({ track: data.race.trackId, vehicle: data.race.kart.itemId, laps: data.race.laps });
const { env, base, step } = race;
env.reset(0);
const v = base.vehicle;
const FIELDS = ['boostGauge', 'nitro', 'physicsState', 'animationSlot'];
const hidden = () => [v.state.boostGauge, v.state.nitro, v.runtime.physicsState, v.runtime.animationSlot];
const [a, b] = detail ? detail.split('-').map(Number) : [1, 0];
let first = -1, max = 0, maxAt = 0, finish = null, fork = null;
for (let i = 0; i < frames.length && !base.done; i++) {
  step(frames[i]);
  const s = data.ticks[i].state, p = v.body.position, u = v.body.linearVelocity, h = hidden();
  const d = Math.max(Math.abs(p.x - s[0]), Math.abs(p.y - s[1]), Math.abs(p.z - s[2]), Math.abs(u.x - s[3]), Math.abs(u.y - s[4]), Math.abs(u.z - s[5]));
  if (d > max) { max = d; maxAt = i; }
  if (first < 0 && d > 0) first = i;
  if (!fork) {
    const field = d > 0 ? 'position/velocity' : FIELDS.find((_, k) => h[k] !== s[6 + k]);
    if (field) fork = { tick: i, field, ours: field === 'position/velocity' ? d : h[FIELDS.indexOf(field)], export: field === 'position/velocity' ? 0 : s[6 + FIELDS.indexOf(field)] };
  }
  if (i >= a && i <= b) say(`tick ${i} diff ${d.toExponential(2)} frame ${JSON.stringify(frames[i])} edges ${JSON.stringify(data.ticks[i].edges.map(e => `${e.action}${e.down ? 'v' : '^'}`))} `
    + `ours ${h.map(x => +x.toFixed(4)).join(' ')} export ${s.slice(6, 10).map(x => +x.toFixed(4)).join(' ')}`);
  if (base.done) finish = i + 1;
}
say(`finish frame ${finish} (upstream ticks ${data.ticks.length}, raceMs ${data.race.raceMs}); first differing tick ${first}; `
  + `first fork ${fork ? `tick ${fork.tick} ${fork.field} (ours ${fork.ours}, export ${fork.export})` : 'none'}; largest state difference ${max.toExponential(2)} at tick ${maxAt}`);
process.exitCode = finish === data.ticks.length && max === 0 && !fork ? 0 : 1;
