// Decode two .ksv files with KartSim's own decoder and compare headers and stamps.
//   node --experimental-transform-types --no-warnings tools/ksv-compare.mjs <ours.ksv> [reference.ksv]
//   node ... tools/ksv-compare.mjs --dump <file.ksv>     prints the stamps as JSON [{time,x,y,z,w,qx,qy,qz,status}]
// Prints stamp count, header fields, and the max/mean difference per stamp field in codec units
// (x, y: 0.1 m; z: 0.02 m; quaternion: 1e-4), the status mismatches, and the largest position error in metres.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const src = path.resolve(fileURLToPath(import.meta.url), '../../../external/KartSim/client/src');
const { decodeKsvFile } = await import(pathToFileURL(path.join(src, 'game/ghost/ksv-codec.ts')).href);
const { ksvCompression } = await import(pathToFileURL(path.join(src, 'codecs/ksv-compression.ts')).href);
const decode = file => decodeKsvFile(new Uint8Array(fs.readFileSync(file)), 1500, ksvCompression);
const FIELDS = ['time', 'x', 'y', 'z', 'w', 'qx', 'qy', 'qz'];

if (process.argv[2] === '--dump') { console.log(JSON.stringify(decode(process.argv[3]).records[0].stamps)); process.exit(0); }
const [ours, ref] = process.argv.slice(2).map(decode);
const a = ours.records[0].stamps;
const brief = ({ records, players, opaqueBlob, ...h }) => ({ ...h, kart: players[0].equipment.kart, player: players[0].playerName, stamps: records[0].stamps.length });
console.log('ours', JSON.stringify(brief(ours)));
if (!ref) process.exit(0);
const b = ref.records[0].stamps;
console.log('ref ', JSON.stringify(brief(ref)));
const n = Math.min(a.length, b.length);
console.log(`stamps ours ${a.length} ref ${b.length}, compared ${n}`);
for (const k of FIELDS) {
  let max = 0, sum = 0, at = 0;
  for (let i = 0; i < n; i++) { const d = Math.abs(a[i][k] - b[i][k]); sum += d; if (d > max) { max = d; at = i; } }
  console.log(`${k.padEnd(4)} max ${max} (stamp ${at}) mean ${(sum / n).toFixed(3)}`);
}
let worst = 0, worstAt = 0, statusDiff = 0;
for (let i = 0; i < n; i++) {
  const e = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y) / 10;
  if (e > worst) { worst = e; worstAt = i; }
  if (a[i].status !== b[i].status) statusDiff++;
}
console.log(`max position error ${worst.toFixed(2)} m at stamp ${worstAt} (${worstAt / 10} s); status differs in ${statusDiff}/${n} stamps`);
