// Summarise a V8 .cpuprofile: self time by function and by source file.
//   node tools/cpuprofile-top.mjs <file.cpuprofile> [n]
import fs from 'node:fs';

const [file, n = '25'] = process.argv.slice(2);
const p = JSON.parse(fs.readFileSync(file, 'utf8'));
const byId = new Map(p.nodes.map(x => [x.id, x]));
const self = new Map();
for (let i = 0; i < p.samples.length; i++) {
  const dt = p.timeDeltas[i] ?? 0;
  self.set(p.samples[i], (self.get(p.samples[i]) ?? 0) + dt);
}
const total = [...self.values()].reduce((a, b) => a + b, 0);
const fn = new Map(), src = new Map();
for (const [id, t] of self) {
  const c = byId.get(id).callFrame;
  const where = c.url ? c.url.replace(/^.*\/(external\/KartSim|tools)\//, '$1/') : '(native)';
  const k = `${c.functionName || '(anonymous)'}  ${where}:${c.lineNumber + 1}`;
  fn.set(k, (fn.get(k) ?? 0) + t);
  const f = c.url ? where : c.functionName; // (garbage collector), (program), (idle)...
  src.set(f, (src.get(f) ?? 0) + t);
}
const pct = t => (100 * t / total).toFixed(1).padStart(5) + '%';
console.log(`total ${(total / 1e6).toFixed(1)} s sampled`);
console.log('\nby file:');
for (const [k, t] of [...src].sort((a, b) => b[1] - a[1]).slice(0, Number(n))) console.log(pct(t), k);
console.log('\nby function:');
for (const [k, t] of [...fn].sort((a, b) => b[1] - a[1]).slice(0, Number(n))) console.log(pct(t), k);
