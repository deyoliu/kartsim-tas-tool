// Write a KartSim web ghost (.ksv) from poses recorded by the training env, using KartSim's own
// encoder (client/src/game/ghost/ksv-codec.ts) and its own 100 ms recorder, so the format is exact.
//   node --experimental-transform-types --no-warnings tools/ksv-export.mjs <in.json> <out.ksv>
// in.json: { poses: [[elapsed_ms, x, z, y, qw, qx, qy, qz, status], ...]   (env poses, 16 ms apart,
//            elapsed 0 = GO), track, kart, playerName, bestTimeMs, countdownMs? (default 7000) }
// The web recorder starts at the countdown, so stationary start poses are prepended; GO is stamp 70.
// Everything below the `// ported` marker is copied from the release bundle (client/src/generated/
// formats.js O6/da, timeattack.js Ih0/xD constants) because those modules cannot be imported alone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const src = path.resolve(fileURLToPath(import.meta.url), '../../external/KartSim/client/src');
const load = rel => import(pathToFileURL(path.join(src, rel)).href);
const { GhostPoseRecorder } = await load('timeattack/ghost-runtime.ts');
const { encodeGhostKsvRecording, buildGhostKsvHeader } = await load('timeattack/ghost-ksv-export.ts');
const { encodeKsvFile } = await load('game/ghost/ksv-codec.ts');
const { ksvCompression } = await load('codecs/ksv-compression.ts');

// ported
const f = Math.fround;
const bits = new Uint32Array(1), floats = new Float32Array(bits.buffer);
const P4 = n => ((bits[0] = n >>> 0), floats[0]);
const [gj, mj, zb, Ub, $b, wj, vj] = [1062380241, 1058398929, 1064666457, 3204993777, 1065533027, 1063930709, 1059516753].map(P4);
const dot = (n, e) => f(f(f(f(n.x * e.x) + f(n.w * e.w)) + f(n.y * e.y)) + f(n.z * e.z));
function blend(n, e, t) { // O6
  const i = dot(e, n), r = f(f(1) - f(i * gj)), s = f(f(r * r) * mj);
  const o = d => f(f(f(f(f(f(d + d) - f(3)) * f(s * d)) + f(1)) + s) * d);
  const a = t > f(0.5) ? f(f(1) - o(f(f(1) - t))) : o(t);
  let c = { w: f(f(f(e.w - n.w) * a) + n.w), x: f(f(f(e.x - n.x) * a) + n.x),
    y: f(f(f(e.y - n.y) * a) + n.y), z: f(f(f(e.z - n.z) * a) + n.z) };
  const l = f(f(f(f(c.w * c.w) + f(c.x * c.x)) + f(c.y * c.y)) + f(c.z * c.z));
  const u = d => f(f(f(f(f(d * d) * l) - zb) * Ub) + $b);
  let h = f(f(f(l - zb) * Ub) + $b);
  if (l <= wj) { h = f(h * u(h)); if (l <= vj) h = f(h * u(h)); }
  return { w: f(c.w * h), x: f(c.x * h), y: f(c.y * h), z: f(c.z * h) };
}
function interpolatePose(n, e, t) { // Ih0
  const flip = dot({ w: e.w, x: e.qx, y: e.qy, z: e.qz }, { w: n.w, x: n.qx, y: n.qy, z: n.qz }) < 0;
  const s = blend({ w: flip ? -n.w : n.w, x: flip ? -n.qx : n.qx, y: flip ? -n.qy : n.qy, z: flip ? -n.qz : n.qz },
    { w: e.w, x: e.qx, y: e.qy, z: e.qz }, t);
  const o = (a, c) => f(f(f(c - a) * t) + a);
  return { timeMs: e.timeMs, x: o(n.x, e.x), y: o(n.y, e.y), z: o(n.z, e.z), w: s.w, qx: s.x, qy: s.y, qz: s.z, status: e.status };
}
const clamp = (n, lo, hi) => { const i = f(n); return i > hi ? f(hi) : i < lo ? f(lo) : i; };
const trunc = n => Math.trunc(f(n));
const Z_OFFSET = 590, Z_SCALE = 50, XY_SCALE = 10, Q_SCALE = 1e4, XY_LIMIT = 3000, Z_FLOOR = -10;
const encodeStamp = (n, zCeiling) => ({ // xD
  time: Math.trunc((n.timeMs >>> 0) / 100),
  x: trunc(clamp(n.x, -XY_LIMIT, XY_LIMIT) * XY_SCALE), y: trunc(clamp(n.y, -XY_LIMIT, XY_LIMIT) * XY_SCALE),
  z: trunc(f(clamp(n.z, Z_FLOOR, zCeiling) - Z_OFFSET) * Z_SCALE),
  w: trunc(f(n.w) * Q_SCALE), qx: trunc(f(n.qx) * Q_SCALE), qy: trunc(f(n.qy) * Q_SCALE), qz: trunc(f(n.qz) * Q_SCALE),
  status: n.status & 65535,
});
const deps = {
  encodeStatus: status => status, // poses already carry the packed status word
  encodeRuntimeStamp: encodeStamp,
  createRecorder: zCeiling => new GhostPoseRecorder(zCeiling, { interpolatePose, encodeStamp }),
};
// end ported

/** Env pose [t, x, z, y, qw, qx, qy, qz, status] -> the web's NativeRaceFrame (stamp y = -z, z = height). */
const nativeFrame = (stageTimeMs, p) => ({ stageTimeMs, position: { x: p[1], y: p[3], z: p[2] },
  rotation: { w: p[4], x: p[5], y: p[6], z: p[7] }, state: { stateCode: p[8] } });

export function buildKsv({ poses, track, kart, playerName = 'AI', bestTimeMs, countdownMs = 7000, zCeiling = 1500 }) {
  if (!poses?.length) throw new Error('no poses');
  const frames = [];
  for (let t = 0; t < countdownMs; t += 16) frames.push(nativeFrame(t, poses[0]));
  for (const p of poses) frames.push(nativeFrame(countdownMs + p[0], p));
  const recording = { frames, metadata: { trackId: track, speed: 7, summary: { elapsedMs: bestTimeMs },
    equipment: { character: 1, kartPaint: 1, characterColor: 1, kart, plate: 0, goggle: 0, balloon: 0, headBand: 0,
      handGearL: 0, plateText: '', startSlot: 0, playerName } } };
  const header = buildGhostKsvHeader(recording, encodeGhostKsvRecording(recording, zCeiling, deps));
  header.recordTitle = '计时赛 (标准速度 / 个人赛)';
  header.recorderAccount = playerName;
  return encodeKsvFile(header, zCeiling, ksvCompression);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw new Error('usage: ksv-export.mjs <in.json> <out.ksv>');
  const bytes = buildKsv(JSON.parse(fs.readFileSync(input, 'utf8')));
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, bytes);
  console.log(`${output} ${bytes.length} bytes`);
}
