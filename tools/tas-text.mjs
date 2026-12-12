// TAS key text format (TMInterface-style), lossless against runs/demo/*.frames.json.
//
//   # tas track=desert_R01 vehicle=1587 laps=2 frames=8466
//   0.000-2.400 up          key held from 0.000 s up to (not including) 2.400 s
//   1.232 repress up        that frame is a re-press: release and press in the same millisecond
//   3.104-3.360 left
//
// A frame is [steer 0-3, up, shift, ctrl, charger, down]: steer is left | right << 1, the other five
// keys are 0 released, 1 held, 2 re-pressed. Frame f is f * 16 ms after GO. Keys: left right up shift
// ctrl charger down. A re-press frame counts as held, so a `repress` line outside any held range is a
// one-frame press. Pure module: no Node imports, the browser uses it too.
export const FRAME_MS = 16;
export const KEY_NAMES = ['left', 'right', 'up', 'shift', 'ctrl', 'charger', 'down'];

const seconds = f => (f * FRAME_MS / 1000).toFixed(3);
const value = (frame, k) => k < 2 ? (frame[0] >> k) & 1 : frame[k - 1] ?? 0;

/** Frame[] -> text. `meta` entries (track, vehicle, laps) go in the first line with the frame count. */
export function formatInputs(inputs, meta = {}) {
  const lines = [`# tas ${Object.entries({ ...meta, frames: inputs.length }).map(([k, v]) => `${k}=${v}`).join(' ')}`];
  const events = [];
  for (let k = 0; k < KEY_NAMES.length; k++) {
    let start = -1;
    for (let f = 0; f <= inputs.length; f++) {
      const v = f < inputs.length ? value(inputs[f], k) : 0;
      if (v >= 1 && start < 0) start = f;
      if (v < 1 && start >= 0) { events.push([start, k, 0, `${seconds(start)}-${seconds(f)} ${KEY_NAMES[k]}`]); start = -1; }
      if (v === 2) events.push([f, k, 1, `${seconds(f)} repress ${KEY_NAMES[k]}`]);
    }
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  for (const e of events) lines.push(e[3]);
  return lines.join('\n') + '\n';
}

const toFrame = (text, line) => {
  const ms = Math.round(Number(text) * 1000);
  if (!Number.isFinite(ms) || ms < 0) throw new Error(`第 ${line} 行：時間 ${text} 不是正數`);
  if (ms % FRAME_MS) throw new Error(`第 ${line} 行：時間 ${text} 不是 16 ms 的倍數`);
  return ms / FRAME_MS;
};

/** Text -> { inputs, meta }. Throws an Error naming the line on bad input. */
export function parseInputs(text) {
  const meta = {}, ranges = [], repress = [];
  let length = 0;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1, s = raw.trim();
    if (!s) return;
    if (s.startsWith('#')) {
      const m = /^#\s*tas\s+(.*)$/.exec(s);
      if (m) for (const pair of m[1].split(/\s+/)) { const [k, v] = pair.split('='); if (k) meta[k] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v; }
      return;
    }
    const press = /^(\d+(?:\.\d+)?)\s+repress\s+(\w+)$/i.exec(s);
    const range = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s+(\w+)$/.exec(s);
    const name = (press ?? range)?.[press ? 2 : 3].toLowerCase();
    if (!name) throw new Error(`第 ${line} 行：看不懂「${s}」`);
    const k = KEY_NAMES.indexOf(name);
    if (k < 0) throw new Error(`第 ${line} 行：沒有「${name}」這個鍵（${KEY_NAMES.join(' ')}）`);
    if (press) {
      if (k < 2) throw new Error(`第 ${line} 行：方向鍵不能重按`);
      const f = toFrame(press[1], line); repress.push([f, k]); length = Math.max(length, f + 1);
    } else {
      const a = toFrame(range[1], line), b = toFrame(range[2], line);
      if (b <= a) throw new Error(`第 ${line} 行：結束時間要大於開始時間`);
      ranges.push([a, b, k]); length = Math.max(length, b);
    }
  });
  const frames = Number.isInteger(meta.frames) ? meta.frames : length;
  if (frames < length) throw new Error(`按鍵超出總格數 ${frames}`);
  const inputs = Array.from({ length: frames }, () => [0, 0, 0, 0, 0, 0]);
  for (const [a, b, k] of ranges) for (let f = a; f < b; f++) { if (k < 2) inputs[f][0] |= 1 << k; else inputs[f][k - 1] = 1; }
  for (const [f, k] of repress) inputs[f][k - 1] = 2;
  return { inputs, meta };
}
