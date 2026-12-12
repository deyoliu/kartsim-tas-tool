// Timeline of one synthetic pattern from a snapshot: per frame drift flags, windows, boost timers, speed, slip angle.
//   node --import ./external/KartSim/kart-ai-lab/src/bootstrap.mjs training/tools/link-timeline-probe.mjs <frames.json> --at 3680 --m 5 --rep 12 [--side 2] [--frames 90]
import fs from 'node:fs';
import { TasSession } from '../../tools/tas-session.mjs';
const out = line => process.stdout.write(`${line}\n`);
const argv = process.argv.slice(2), opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i < 0 ? d : argv[i + 1]; };
const inputs = JSON.parse(fs.readFileSync(argv[0], 'utf8'));
const at = Number(opt('at', 3680)), m = Number(opt('m', 5)), rep = Number(opt('rep', -1)), side = Number(opt('side', 2)), n = Number(opt('frames', 90));
const session = await TasSession.create({ track: 'desert_R01', vehicle: 1587, laps: 2, inputs, snapEvery: 16 });
const { base, restore, step } = session.race;
restore(session.snaps.get(at));
out('t key           kmh  slip  act sub trig  decay  B50   B44   state');
for (let t = 0; t < n; t++) {
  step([t < m ? side : 0, t === rep ? 2 : 1, t < m ? 1 : 0, 0, 0, 0]);
  const r = base.vehicle.runtime;
  const slip = Math.atan2(Math.abs(r.localRightSpeed), Math.abs(r.localForwardSpeed)) * 180 / Math.PI;
  out(`${String(t).padStart(2)} ${t < m ? 'S+steer' : t === rep ? 're-up  ' : '       '} ${base.vehicle.displaySpeedKmh().toFixed(0).padStart(5)} ${slip.toFixed(1).padStart(5)} ${+r.activeDrift} ${+r.oneSubstepDrift} ${+r.triggerPhase} ${r.driftDecay.toFixed(3)} ${r.driftLifecycleB50.toFixed(3)} ${r.driftLifecycleB44.toFixed(3)} ${r.physicsState}`);
}
