// Builds tools/link-templates.json, the prior of the bruteforce's `link` candidate (link噴, 連噴), from a key file that
// chains small boosts the way the AI does: the community record runs/demo/ref.frames.json (village 1:32.320, 37 re-presses of up).
//   node training/tools/link-templates-build.mjs [runs/demo/ref.frames.json] [tools/link-templates.json]
//
// A unit is one drift exit and the re-press of up that fires its window: e = the frame the shift run ends, r = the frame up is
// re-pressed (value 2), 0 <= r - e <= WINDOW (31 frames = the 0.5 s window). A chain is units that follow each other (the next
// re-press at most CHAIN_GAP frames after the last); every run of 1..MAX_UNITS consecutive units of a chain is a template.
// A template keeps what the keys do from A frames before the first drift exit to 2 frames after the last re-press:
//   steer  one digit per frame (0 none, 1 left, 2 right, 3 both), shift one digit per frame, rep the frames (relative to the
//   template start) where up is re-pressed, dir the side the first drift goes (1 / 2, or 0; see driftSide).
// The bruteforce replays a template at a drift exit of the keys it improves (mirrored when the drift goes the other way).
import fs from 'node:fs';
const [src = 'runs/demo/ref.frames.json', dst = 'tools/link-templates.json'] = process.argv.slice(2);
const raw = JSON.parse(fs.readFileSync(src, 'utf8'));
const frames = Array.isArray(raw) ? raw : raw.frames, n = frames.length;
const A = 8, TAIL = 2, WINDOW = 31, CHAIN_GAP = 64, MAX_UNITS = 4, MIN_REPRESS_GAP = 8;
/** The side a drift goes: the nearest single-key steer value (1 left, 2 right) looking back from `anchor - 1` to 0, else forward; 0 if none in the A + TAIL frames. (The bruteforce reads its keys the same way.) */
const driftSide = (steerAt, anchor) => {
  for (let k = anchor - 1; k >= 0; k--) if (steerAt(k) === 1 || steerAt(k) === 2) return steerAt(k);
  for (let k = anchor; k < anchor + TAIL; k++) if (steerAt(k) === 1 || steerAt(k) === 2) return steerAt(k);
  return 0;
};
const shiftOn = f => f < n && frames[f][2] >= 1;
const ends = []; // frames at which a shift run ends
for (let f = 1; f <= n; f++) if (shiftOn(f - 1) && !shiftOn(f)) ends.push(f);
const units = [];
let lastRep = -1e9;
for (let r = 0; r < n; r++) {
  if (frames[r][1] !== 2) continue;
  const gap = r - lastRep; lastRep = r;
  if (gap < MIN_REPRESS_GAP) continue; // the instant-acceleration clicks every other frame are not links
  const e = [...ends].reverse().find(x => x <= r);
  if (e !== undefined && r - e <= WINDOW) units.push({ e, r });
}
const chains = [];
for (const u of units) {
  const c = chains.at(-1);
  if (c && u.r - c.at(-1).r <= CHAIN_GAP && u.e > c.at(-1).e) c.push(u); else chains.push([u]);
}
const templates = [], seen = new Set();
for (const chain of chains) for (let i = 0; i < chain.length; i++) for (let len = 1; len <= MAX_UNITS && i + len <= chain.length; len++) {
  const part = chain.slice(i, i + len), start = part[0].e - A, end = part.at(-1).r + 1 + TAIL;
  if (start < 1 || end > n) continue;
  const idx = Array.from({ length: end - start }, (_, k) => start + k);
  const t = { steer: idx.map(f => frames[f][0] & 3).join(''), shift: idx.map(f => (frames[f][2] >= 1 ? 1 : 0)).join(''),
    rep: part.map(u => u.r - start), at: start };
  t.dir = driftSide(k => frames[start + k][0] & 3, A);
  const key = `${t.steer}|${t.shift}|${t.rep}`;
  if (!seen.has(key)) { seen.add(key); templates.push(t); }
}
const gaps = units.map(u => u.r - u.e).sort((a, b) => a - b);
fs.writeFileSync(dst, JSON.stringify({ source: src, anchor: A, units: units.length, chains: chains.map(c => c.length), templates }, null, 0) + '\n');
process.stdout.write(`${units.length} units in ${chains.length} chains (lengths ${chains.map(c => c.length).join(',')}); ${templates.length} templates; re-press ${gaps[0]}..${gaps.at(-1)} frames after the drift exit, median ${gaps[gaps.length >> 1]}\n`);
