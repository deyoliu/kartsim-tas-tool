// Generates JS reference results for kart-core/src/math.rs (issue #8, unit P2a).
//
// For each function writes <out>/<name>.bin: N little-endian records of
// [arg0, ..., argK-1, result] as f64, where result is what this Node computes.
// The Rust checker (cargo run --release --bin math-check -- <out>) recomputes
// every record and counts results whose bits differ (NaN matches NaN).
//
// Usage: node kart-core/tools/gen-math-cases.mjs [--n 10000000] [--out kart-core/data/cases]
//        [--seed 1] [--only sin,cos]
// Run with `node --jitless` to produce results from the interpreter tier only.

import { mkdirSync, openSync, writeSync, closeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
);
const N = Number(args.n ?? 10_000_000);
const OUT = resolve(args.out ?? join(here, "..", "data", "cases"));
const SEED = Number(args.seed ?? 1);
const ONLY = args.only ? new Set(args.only.split(",")) : null;

// xoshiro128** — deterministic u32 stream.
let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
function seed(n) {
  let z = (n * 0x9e3779b9) >>> 0;
  const next = () => {
    z = (z + 0x6d2b79f5) >>> 0;
    let t = Math.imul(z ^ (z >>> 15), z | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  s0 = next(); s1 = next(); s2 = next(); s3 = next();
}
function u32() {
  const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
  const t = s1 << 9;
  s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t; s3 = rotl(s3, 11);
  return result;
}
function rotl(x, k) { return (x << k) | (x >>> (32 - k)); }
const unit = () => u32() / 4294967296; // [0, 1)
const uniform = (lo, hi) => lo + (hi - lo) * unit();
const int = (lo, hi) => lo + Math.floor(unit() * (hi - lo + 1));

const scratch = new Float64Array(1);
const words = new Uint32Array(scratch.buffer); // [lo, hi] on little-endian x64
function fromWords(hi, lo) { words[1] = hi >>> 0; words[0] = lo >>> 0; return scratch[0]; }
const randomBits = () => fromWords(u32(), u32());
// Random sign and mantissa, biased exponent uniform in [elo, ehi].
const withExponent = (elo, ehi) => fromWords(((u32() & 0x800fffff) | (int(elo, ehi) << 20)) >>> 0, u32());
const big = new BigUint64Array(scratch.buffer);
function nudge(x, ulps) {
  scratch[0] = x;
  big[0] = BigInt.asUintN(64, big[0] + BigInt(ulps));
  return scratch[0];
}

const PI = Math.PI;
const edgeBits = [
  [0, 0], [0x80000000, 0], [0, 1], [0x80000000, 1], [0x000fffff, 0xffffffff], [0x800fffff, 0xffffffff],
  [0x00100000, 0], [0x80100000, 0], [0x7fefffff, 0xffffffff], [0xffefffff, 0xffffffff],
  [0x7ff00000, 0], [0xfff00000, 0], [0x7ff80000, 0], [0xfff80000, 0], [0x7ff00000, 1], [0x7fffffff, 0xffffffff],
];
const edgeValues = [
  ...edgeBits.map(([hi, lo]) => fromWords(hi, lo)),
  1, -1, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 0.49999999999999994, -0.49999999999999994, 2, 3, 1e-300, 1e300,
  PI, -PI, PI / 2, -PI / 2, PI / 4, -PI / 4, 3 * PI / 4, 2 * PI, 4 * PI, 1e6 * PI, 2 ** 19 * PI / 2, 2 ** 20 * PI,
  2 ** 31, -(2 ** 31), 2 ** 32, 2 ** 32 - 1, 2 ** 32 + 0.5, 2 ** 53, 2 ** 53 + 2, 2 ** 64, 4294967295.5, -4294967296.5,
  // the double closest to a multiple of pi/2 (worst case for argument reduction)
  6381956970095103 * 2 ** 797, -6381956970095103 * 2 ** 797,
  709.782712893384, 7.09782712893383973096e+02, -7.45133219101941108420e+02, -708.3964185322641,
  -708.39641853226408, -709.08956571282405, -744.4400719213812, 0.34657359027997264, 1.0397207708399179, Math.LN2,
  // high-word thresholds used by the fdlibm branches
  ...[0x3fe921fb, 0x4002d97c, 0x413921fb, 0x3ff921fb, 0x3e400000, 0x3e300000, 0x3fd33333, 0x3fe90000, 0x3fe59428,
    0x44100000, 0x3fdc0000, 0x3fe60000, 0x3ff30000, 0x40038000, 0x40862e42, 0x3fd62e42, 0x3ff0a2b2, 0x7fe00000]
    .flatMap((hi) => [fromWords(hi, 0), fromWords(hi, 0xffffffff), fromWords(hi | 0x80000000, 0), fromWords(hi | 0x80000000, 0xffffffff), fromWords(hi, 0x54442d18)]),
];
const edge = () => {
  const x = edgeValues[int(0, edgeValues.length - 1)];
  return x !== x ? x : nudge(x, int(-4, 4));
};
const f32 = Math.fround;
const pick = (table) => {
  let r = unit() * table.reduce((sum, [w]) => sum + w, 0);
  for (const [w, make] of table) if ((r -= w) < 0) return make();
  return table[table.length - 1][1]();
};

const nearHalfPi = () => {
  const range = pick([[6, () => 64], [2, () => 2 ** 20], [1, () => 2 ** 40], [1, () => 2 ** 60]]);
  return nudge(int(-range, range) * (PI / 2), int(-8, 8));
};
const angleInputs = () => pick([
  [25, randomBits],
  [25, () => uniform(-4 * PI, 4 * PI)],
  [10, () => f32(uniform(-4 * PI, 4 * PI))],
  [10, nearHalfPi],
  [10, () => withExponent(1023 - 60, 1023 + 60)],
  [10, () => withExponent(1023 + 19, 2046)],
  [10, edge],
]);
const expInputs = () => pick([
  [20, randomBits],
  [20, () => uniform(-50, 50)],
  [15, () => uniform(-745.2, 709.8)],
  [10, () => f32(-uniform(0, 100))],
  [10, () => nudge(int(-1100, 1030) * Math.LN2, int(-8, 8))],
  [10, () => withExponent(1023 - 60, 1023 + 10)],
  [15, edge],
]);
const scalarInputs = () => pick([
  [25, randomBits],
  [20, () => uniform(-10, 10)],
  [10, () => f32(uniform(-1000, 1000))],
  [10, () => int(-100, 100) / 2 + (unit() < 0.5 ? 0 : nudge(0, int(-3, 3)))],
  [20, () => withExponent(1023 - 60, 1023 + 70)],
  [15, edge],
]);
const acosInputs = () => pick([
  [25, randomBits],
  [35, () => uniform(-1, 1)],
  [10, () => f32(uniform(-1, 1))],
  [10, () => nudge(int(-2, 2) / 2, int(-8, 8))],
  [10, () => withExponent(1023 - 70, 1023)],
  [10, edge],
]);
const atan2Inputs = () => pick([
  [20, () => [randomBits(), randomBits()]],
  [15, () => { const t = uniform(-PI, PI); return [f32(Math.sin(t)), f32(Math.cos(t))]; }],
  [15, () => [f32(uniform(-100, 100)), Math.abs(f32(uniform(-200, 200))) + 1e-4]],
  [10, () => [uniform(-1000, 1000), uniform(-1000, 1000)]],
  [10, () => { const x = uniform(-1e3, 1e3); return [x * 2 ** (int(55, 70) * (unit() < 0.5 ? 1 : -1)) * (unit() < 0.5 ? 1 : -1), x]; }],
  [5, () => [scalarInputs(), 1]],
  [10, () => [edge(), edge()]],
  [15, () => [withExponent(1023 - 80, 1023 + 80), withExponent(1023 - 80, 1023 + 80)]],
]);
const hypotComponent = () => pick([
  [20, randomBits],
  [30, () => f32(uniform(-200, 200))],
  [15, () => withExponent(1023 - 40, 1023 + 40)],
  [10, () => withExponent(unit() < 0.5 ? 0 : 1990, unit() < 0.5 ? 60 : 2046)],
  [15, edge],
  [10, () => 0],
]);
const hypotInputs = (k) => () => {
  const values = Array.from({ length: k }, hypotComponent);
  if (unit() < 0.1) values.fill(values[0]);
  return values;
};
const pair = (make) => () => [make(), make()];
const one = (make) => () => [make()];

const cases = {
  sin: [one(angleInputs), (x) => Math.sin(x)],
  cos: [one(angleInputs), (x) => Math.cos(x)],
  tan: [one(angleInputs), (x) => Math.tan(x)],
  exp: [one(expInputs), (x) => Math.exp(x)],
  expm1: [one(expInputs), (x) => Math.expm1(x)],
  tanh: [one(scalarInputs), (x) => Math.tanh(x)],
  atan: [one(scalarInputs), (x) => Math.atan(x)],
  acos: [one(acosInputs), (x) => Math.acos(x)],
  atan2: [atan2Inputs, (y, x) => Math.atan2(y, x)],
  hypot1: [hypotInputs(1), (a) => Math.hypot(a)],
  hypot2: [hypotInputs(2), (a, b) => Math.hypot(a, b)],
  hypot3: [hypotInputs(3), (a, b, c) => Math.hypot(a, b, c)],
  hypot4: [hypotInputs(4), (a, b, c, d) => Math.hypot(a, b, c, d)],
  hypot5: [hypotInputs(5), (a, b, c, d, e) => Math.hypot(a, b, c, d, e)],
  max: [pair(scalarInputs), (a, b) => Math.max(a, b)],
  min: [pair(scalarInputs), (a, b) => Math.min(a, b)],
  round: [one(scalarInputs), (x) => Math.round(x)],
  floor: [one(scalarInputs), (x) => Math.floor(x)],
  ceil: [one(scalarInputs), (x) => Math.ceil(x)],
  trunc: [one(scalarInputs), (x) => Math.trunc(x)],
  sqrt: [one(scalarInputs), (x) => Math.sqrt(x)],
  fround: [one(scalarInputs), (x) => Math.fround(x)],
  toInt32: [one(scalarInputs), (x) => x | 0],
  toUint32: [one(scalarInputs), (x) => x >>> 0],
  imul: [pair(scalarInputs), (a, b) => Math.imul(a, b)],
};

mkdirSync(OUT, { recursive: true });
const CHUNK = 1 << 18;
const summary = [];
for (const [name, [makeInputs, fn]] of Object.entries(cases)) {
  if (ONLY && !ONLY.has(name)) continue;
  seed(SEED * 1000 + Object.keys(cases).indexOf(name));
  const arity = fn.length;
  const width = arity + 1;
  const fd = openSync(join(OUT, `${name}.bin`), "w");
  const buffer = new Float64Array(CHUNK * width);
  let jsNs = 0n;
  for (let done = 0; done < N; done += CHUNK) {
    const count = Math.min(CHUNK, N - done);
    for (let i = 0; i < count; i++) {
      const inputs = makeInputs();
      for (let a = 0; a < arity; a++) buffer[i * width + a] = inputs[a];
    }
    const start = process.hrtime.bigint();
    if (arity === 1) for (let i = 0; i < count; i++) buffer[i * 2 + 1] = fn(buffer[i * 2]);
    else if (arity === 2) for (let i = 0; i < count; i++) buffer[i * 3 + 2] = fn(buffer[i * 3], buffer[i * 3 + 1]);
    else for (let i = 0, o = 0; i < count; i++, o += width) {
      buffer[o + arity] = fn(...buffer.subarray(o, o + arity));
    }
    jsNs += process.hrtime.bigint() - start;
    writeSync(fd, new Uint8Array(buffer.buffer, 0, count * width * 8));
  }
  closeSync(fd);
  summary.push(`${name}\t${N}\t${(Number(jsNs) / N).toFixed(1)} ns/call (js)`);
}
console.log(`node ${process.version} v8 ${process.versions.v8} ${process.execArgv.join(" ")} -> ${OUT}`);
console.log(summary.join("\n"));
