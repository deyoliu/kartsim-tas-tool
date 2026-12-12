// The tracks the official trainer can train (<trainer>/kart-train/webclone/rl/maps.json), against the status table.
// Run it on the PC that has the trainer (the secondary), from the project folder:
//   bin\node.exe training\tools\upstream-tracks.mjs            what the tool still misses, by reason
//   bin\node.exe training\tools\upstream-tracks.mjs --ids      the upstream-trainable tracks that are not ok and not yet tried with the current
//       physics and game, comma-separated: a batch that was interrupted goes on where it stopped
//       [--plain]          only those the trainer runs without simulating anything extra (no obstacles, roads, rails, special surfaces)
//       [--no-obstacles]   all but those with moving obstacles, which the tool cannot open yet (issue #26)
//   bin\node.exe training\tools\upstream-tracks.mjs --exclude-untrainable [--dry-run]
//       records every track the survey calls untrainable as excluded ('upstream-untrainable', the survey's first blockers as `blockers`),
//       and every track the survey does not list at all as excluded ('upstream-unlisted': variant models and the like; a survey id
//       `tw_X` counts as our `X`), so the menu stops listing rows that will never be verified (#24, owner 2026-12-09). Skipped: rows that are ok, already excluded
//       (they keep their own reason), or whose `trainer` check passed with our patched trainer copy. The exclusion carries the stamp like
//       any exclusion: run it again after the stamps change without an `accept`, and after a trainer upgrade (the survey may change).
import fs from 'node:fs';
import path from 'node:path';
import { trainerSite } from '../../tools/tas-train-proxy.mjs';
import { readTable, stampFor, withTable, record, settle, summary } from '../../tools/tas-catalog.mjs';

const site = trainerSite();
if (!site) { process.stderr.write('no trainer on this PC (training/trainer.json or training/runtime)\n'); process.exit(2); }
const survey = JSON.parse(fs.readFileSync(path.join(site, '../rl/maps.json'), 'utf8'));
const surveyRows = Array.isArray(survey) ? survey : survey.maps ?? survey.tracks ?? Object.values(survey);
const upstream = surveyRows.filter(row => row.trainable);
const ours = new Map(readTable().tracks.map(row => [row.id, row]));

function simulatedByTrainer(row) {
  const kinds = new Set();
  for (const blocker of row.relaxedBlockers ?? []) {
    if (/visual-only/.test(blocker)) continue;
    if (/moving obstacles/.test(blocker)) kinds.add('moving-obstacles');
    else if (!/^runtime-object/.test(blocker)) kinds.add(blocker);
  }
  if (row.railTriangles > 0) kinds.add('rail');
  return [...kinds].sort();
}

const state = row => !row ? 'not-in-table' : row.status === 'ok' ? 'ok' : row.status === 'excluded' ? `excluded:${row.exclude?.code}` : row.pending ? `pending:${row.pending.code}` : 'untried';
const flag = name => process.argv.includes(`--${name}`);

if (flag('exclude-untrainable')) {
  const skipReason = row => !row ? 'not in table' : row.status === 'ok' ? 'ok' : row.status === 'excluded' ? 'already excluded' : row.checks?.trainer?.pass === true ? 'trainer accepted' : null;
  // The survey names some tracks with a `tw_` prefix the game's own directory (our table) does not have: tw_desert_R01_old is our desert_R01_old.
  const tableId = row => (ours.has(row.track) || !row.track.startsWith('tw_') ? row.track : row.track.slice(3));
  const untrainable = surveyRows.filter(row => !row.trainable);
  const skipped = {}, byBlocker = {}, todo = [];
  for (const row of untrainable) {
    const why = skipReason(ours.get(tableId(row)));
    if (why) { skipped[why] = (skipped[why] ?? 0) + 1; continue; }
    todo.push(row);
    const first = String(row.blockers?.[0] ?? 'none').split(':')[0];
    byBlocker[first] = (byBlocker[first] ?? 0) + 1;
  }
  // Rows the survey does not list at all (variant models `X__name` and the like): the trainer cannot be asked to train them.
  const listed = new Set(surveyRows.map(tableId));
  const unlisted = [...ours.values()].filter(row => !listed.has(row.id) && !skipReason(row)).map(row => row.id);
  const report = extra => process.stdout.write(`${JSON.stringify({ untrainable: untrainable.length, excluded: todo.length, unlisted: unlisted.length, skipped, byFirstBlocker: byBlocker, ...extra }, null, 1)}\n`);
  if (flag('dry-run')) report({ dryRun: true });
  else {
    const after = withTable(table => {
      // the table may have moved since the read above: decide again under the lock
      const open = id => !skipReason(table.tracks.find(r => r.id === id));
      for (const row of todo) {
        if (open(tableId(row))) record(table, 'tracks', tableId(row), { exclude: { code: 'upstream-untrainable', reason: '官方訓練器還練不了這張賽道', blockers: (row.blockers ?? []).slice(0, 5) }, outcome: 'excluded' });
      }
      for (const id of unlisted) {
        if (open(id)) record(table, 'tracks', id, { exclude: { code: 'upstream-unlisted', reason: '官方訓練器的賽道表裡沒有這張賽道' }, outcome: 'excluded' });
      }
      return summary(settle(table)).tracks;
    });
    report({ tableAfter: after });
  }
} else if (flag('ids')) {
  const stamp = stampFor('tracks');
  const tried = row => row.pending?.code !== 'crashed' && row.tried?.stamp?.tool === stamp.tool && row.tried?.stamp?.game === stamp.game;
  const wanted = upstream.filter(row => ours.has(row.track) && ours.get(row.track).status !== 'ok' && !tried(ours.get(row.track))
    && (!flag('plain') || !simulatedByTrainer(row).length) && (!flag('no-obstacles') || !simulatedByTrainer(row).includes('moving-obstacles')));
  process.stdout.write(wanted.map(row => row.track).join(',') + '\n');
} else {
  const groups = new Map();
  for (const row of upstream) {
    const key = `${simulatedByTrainer(row).join('+') || 'plain'}  ->  ${state(ours.get(row.track))}`;
    groups.set(key, [...groups.get(key) ?? [], row.track]);
  }
  const lines = [...groups].sort((a, b) => a[0].localeCompare(b[0])).map(([key, ids]) => `${String(ids.length).padStart(4)}  ${key}   ${ids.slice(0, 4).join(' ')}${ids.length > 4 ? ' …' : ''}`);
  const ok = upstream.filter(row => ours.get(row.track)?.status === 'ok').length;
  process.stdout.write(`upstream trainable ${upstream.length}, ok in the tool ${ok}\n   n  what the trainer simulates  ->  the tool's row\n${lines.join('\n')}\n`);
}
