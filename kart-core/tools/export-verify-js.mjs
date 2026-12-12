// Reads the .ksv files that kart-core's export-check wrote (data/export/rust/) with KartSim's own decoder (decodeKsvFile,
// pako inflate) and compares what comes out with what the JS exportRace's file decoded to (export-dump.mjs's golden/):
// the whole recording, and the uncompressed body bytes. This is the proof that the game can read Rust's deflate stream.
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../kart-core/tools/export-verify-js.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const out = path.join(root, 'kart-core/data/export');
const client = path.join(root, 'external/KartSim/client/src');
const { decodeKsvFile, decodeKrData } = await import(pathToFileURL(path.join(client, 'game/ghost/ksv-codec.ts')).href);
const { ksvCompression } = await import(pathToFileURL(path.join(client, 'codecs/ksv-compression.ts')).href);

let failed = 0, checked = 0;
const goldens = fs.readdirSync(path.join(out, 'golden')).filter(f => f.endsWith('.json') && f !== 'text-cases.json');
for (const file of goldens) {
  const golden = JSON.parse(fs.readFileSync(path.join(out, 'golden', file), 'utf8'));
  const ksv = new Uint8Array(fs.readFileSync(path.join(out, 'rust', golden.files.ksv)));
  const recording = decodeKsvFile(ksv, 1500, ksvCompression);
  const body = decodeKrData(ksv.subarray(4), ksvCompression);
  const want = fs.readFileSync(path.join(out, 'golden', file.replace(/\.json$/, '.body.bin')));
  const sameRecording = JSON.stringify({ ...recording, opaqueBlob: Array.from(recording.opaqueBlob) }) === JSON.stringify(golden.recording);
  const sameBody = Buffer.compare(Buffer.from(body), want) === 0;
  const stamps = recording.records[0].stamps;
  checked += 2;
  if (!sameRecording || !sameBody) failed += (sameRecording ? 0 : 1) + (sameBody ? 0 : 1);
  process.stdout.write(`${golden.name}: KartSim decodes the Rust .ksv (${ksv.length} bytes, JS file ${golden.verify.ksv.bytes}): ${stamps.length} stamps, track ${recording.trackName}, `
    + `recording ${sameRecording ? 'identical' : 'DIFFERENT'}, body ${sameBody ? 'identical' : 'DIFFERENT'}\n`);
}
process.stdout.write(`${checked} checks, ${failed} failed\n`);
if (failed) process.exit(1);
