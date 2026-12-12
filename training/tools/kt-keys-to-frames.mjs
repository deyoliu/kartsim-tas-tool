// Official trainer (KartSim kart-train) key file -> TAS .frames.json.
//
// The upstream "指法" file (kart-ai-live-trajectory-v1, tools/kt-export-keys.py in kartrider-ai-ppo) lists, for every
// 16 ms tick, the ordered key events (action ids: 0 left, 1 right, 2 up, 3 down, 4 drift, 5 boost = our ctrl,
// 8 exceed = our charger) the kart's input accumulator received before that tick's physics, and the keys held after it.
// A booster-key tap that arms the dual booster is a down+up pair inside one tick, or up+down when the driver holds the key.
// A TAS frame is [steer 0-3, up, drift, ctrl, charger, down] with 0 released, 1 held, 2 re-pressed (see tas-text.mjs).
// A down+up tap on a released key has no frame equivalent: it becomes one held frame (the key is up again at the next
// frame's start); a driver press on the very next tick becomes a re-press.
//
//   node tools/kt-keys-to-frames.mjs <upstream keys.json> <out.frames.json>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KEY_ACTION = { up: 2, down: 3, drift: 4, boost: 5, exceed: 8 };
// TAS frame slot of each key.
const SLOT = { up: 1, drift: 2, boost: 3, exceed: 4, down: 5 };
const KNOWN = new Set([0, 1, ...Object.values(KEY_ACTION)]);

export function ticksToFrames(ticks) {
  const ourHeld = { up: false, drift: false, boost: false, exceed: false, down: false };
  return ticks.map((tick, f) => {
    for (const e of tick.edges) if (!KNOWN.has(e.action)) throw new Error(`tick ${f}: unexpected action ${e.action}`);
    const frame = [(tick.keys.left ? 1 : 0) | (tick.keys.right ? 2 : 0), 0, 0, 0, 0, 0];
    for (const [key, action] of Object.entries(KEY_ACTION)) {
      const events = tick.edges.filter(e => e.action === action);
      const pressed = events.some(e => e.down);
      const wantHeld = !!tick.keys[key];
      const tapOnly = pressed && !wantHeld; // down then up inside the tick: the kart sees the press but ends released
      let value = 0;
      if (wantHeld || tapOnly) value = pressed && ourHeld[key] ? 2 : 1;
      frame[SLOT[key]] = value;
      ourHeld[key] = value >= 1;
    }
    return frame;
  });
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) { console.error('usage: kt-keys-to-frames.mjs <upstream keys.json> <out.frames.json>'); process.exit(2); }
  const data = JSON.parse(fs.readFileSync(input, 'utf8'));
  const frames = ticksToFrames(data.ticks);
  fs.writeFileSync(output, JSON.stringify(frames));
  const count = k => frames.filter(f => f[SLOT[k]] === 2).length;
  process.stdout.write(`${frames.length} frames (${data.race.raceMs} ms page clock) -> ${output}; re-presses: up ${count('up')} drift ${count('drift')} boost ${count('boost')} exceed ${count('exceed')}\n`);
}
