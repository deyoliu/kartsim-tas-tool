// The upstream exporter over a folder of saved key files (issue #11 unit 8): which of them finish in the tool under the board's start, and does the
// exporter (tools/tas-export-upstream.mjs `predict`: the same two races it makes before it writes a file) take every one that finishes?
//
//   cd external/KartSim/kart-ai-lab && node --import ./src/bootstrap.mjs ../../../tools/tas-export-upstream-all.mjs
//        [--dir runs/verify-all/keys] [--kart 1587] [--part k/n] [--out report.json]
//   <track>.frames.json in the folder is that track's keys; its laps come from training/catalog.json. --part 2/4 takes every 4th file from the 2nd (a process holds one
//   track at a time but its memory only grows, so a long folder is run in parts). Read only: the folder is never written, nothing is uploaded.
//
// A file ends as one of: `exportable` (finishes in the tool, the board race of the tapped frames finishes at the same frame), `refused` (finishes in
// the tool, the board's race does not finish at that frame: what the exporter's exit 3 says), `no-finish` (the tool's race ends another way), `error`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { catalogLaps, loadFrames, predict } from './tas-export-upstream.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const say = line => process.stdout.write(`${line}\n`); // the bootstrap silences console.log
const { values: opt } = parseArgs({ options: { dir: { type: 'string', default: path.join(root, 'runs/verify-all/keys') }, kart: { type: 'string', default: '1587' }, part: { type: 'string' }, out: { type: 'string' } } });
const kart = Number(opt.kart);
const [part, parts] = opt.part ? opt.part.split('/').map(Number) : [1, 1];
const files = fs.readdirSync(opt.dir).filter(f => f.endsWith('.frames.json')).sort().filter((_, i) => i % parts === part - 1);
const { openRace } = await import('./race-core.mjs');

const rows = [];
for (const file of files) {
  const track = file.replace(/\.frames\.json$/, '');
  const row = { file, track };
  try {
    const laps = catalogLaps(track);
    if (!Number.isInteger(laps)) throw new Error(`no lap count for ${track} in training/catalog.json`);
    const { frames } = loadFrames(path.join(opt.dir, file));
    const rc = await openRace({ track, vehicle: kart, laps });
    const p = await predict({ rc, kart, frames });
    Object.assign(row, { laps, frames: frames.length, reason: p.ours.reason });
    if (p.finishFrame === null) row.status = 'no-finish';
    else {
      Object.assign(row, { finishFrame: p.finishFrame, taps: p.taps.length, boardFinish: p.board.finishFrame, boardReason: p.board.reason, maxDiffM: p.max });
      row.status = p.board.finishFrame === p.finishFrame ? 'exportable' : 'refused';
    }
  } catch (e) { row.status = 'error'; row.error = String(e.message ?? e).slice(0, 300); }
  rows.push(row);
  say(`${row.status.padEnd(10)} ${track}${row.finishFrame ? ` finish ${row.finishFrame} taps ${row.taps} board ${row.boardFinish}` : ''}${row.reason && row.status !== 'exportable' ? ` (${row.reason})` : ''}${row.error ? ` ${row.error}` : ''}`);
}
const count = s => rows.filter(r => r.status === s).length;
say(`part ${part}/${parts}: ${rows.length} files, ${count('exportable')} exportable, ${count('refused')} refused, ${count('no-finish')} do not finish, ${count('error')} errors`);
if (opt.out) fs.writeFileSync(opt.out, JSON.stringify(rows));
process.exit(count('refused') + count('error') === 0 ? 0 : 1);
