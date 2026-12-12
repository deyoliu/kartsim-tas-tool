// A row is facts (from the game's own directories, refreshed by `refresh`) plus evidence (written by the verifier):
//   status    unverified | ok | excluded      derived from the evidence by settle(); stored so a reader needs no rules
//   checks    { <name>: { pass, at, stamp: { tool, game }, ...the numbers } }; a check made by a person has by: "hand" and no stamp
//   exclude   null | { code, reason (plain Traditional Chinese), at, stamp }   a track or kart that must not be listed
//   pending   null | { code, text, ... }       why an unverified row is not ok yet (needs a download, no finish found yet, stale)
//   tried     { at, stamp, finder, outcome }   the last automatic attempt: a row is attempted once per physics and finder version
//
//   node tools/tas-catalog.mjs status                    counts
//   node tools/tas-catalog.mjs refresh                   add rows for what the game has (keeps every result)
//   node tools/tas-catalog.mjs settle                    statuses from the evidence and the current stamps
//   node tools/tas-catalog.mjs record --kind track|kart --id <id> --file <result.json>   merge one result (see record())
//   node tools/tas-catalog.mjs offer --karts 1587,1636,…  the karts the tool offers from now on (`--karts all`: every 迅 kart again)
//   node tools/tas-catalog.mjs accept [--game <older game stamp,…>] [--tool <older tool stamp,…>] --reason <text>   evidence made at
//        those stamps (as `status` printed them then) counts at the current ones (`accept --none` ends it; each call replaces the
//        last). For a change that cannot move the kart on the rows already verified, while the code still changes often: the game
//        part lapses by itself at the next change of the game page, the tool part at the next change of the physics.
//        `status` prints it and how many ok rows rest on it (okOnOlder).
//   node tools/tas-catalog.mjs require --tracks load,parity,trainer   the checks a track needs to be ok, kept in the table (`required`).
//        The full list is load,parity,finish,trainer. Without `finish` a track opens once the physics agree with the game and the
//        trainer starts on it, before anyone has finished it (owner 2026-12-11, while verification is kept rough).
// The table may carry `offered: { karts: [ids] }`: the karts the tool offers (the owner's choice, #31). Every other kart is excluded with
// code not-offered. That is a choice, not evidence: no stamp, never stale, never due for the verifier. A listed kart need not be a 迅 kart.
// Options: --table <file> (default training/catalog.json).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PROJECT = path.resolve(fileURLToPath(import.meta.url), '../..');
export const TABLE = path.join(PROJECT, 'training/catalog.json');
const ECONOMY = path.join(PROJECT, 'external/KartSim/server-go/internal/data/economy');
export const KINDS = ['tracks', 'karts'];

export const REQUIRED = { tracks: ['load', 'parity', 'finish', 'trainer'], karts: ['data', 'parity'] };
export const REFERENCE = { track: 'village_R01', kart: 1587 };
const LAPS = [1, 5]; // what the tool's physics accepts (kart-ai-lab validateConfig)

export const TOOL_FILES = ['tools/keyboard-env.mjs', 'tools/race-core.mjs', 'tools/fast-track-query.mjs', 'tools/warp-next.mjs', 'tools/moving-obstacles.mjs', 'tools/transform-animation.mjs',
  'tools/kart-visual.mjs', 'tools/kart-vehicles.mjs', 'tools/kart-tracks.mjs', 'tools/route-loop.mjs', 'tools/archive-reader.mjs', 'tools/tas-session.mjs'];
const GAME_DIRS = ['external/KartSim/client/src', 'tas/src/game'];
const GAME_FILES = ['tas/vite.config.mjs', 'tas/game.html'];
const FINDER_FILES = ['tools/tas-finish-driver.mjs', 'tools/tas-kt-driver.mjs', 'tools/tas-ai-driver.mjs'];

const digest = parts => { const h = createHash('sha256'); for (const [name, bytes] of parts) h.update(name).update('\0').update(bytes).update('\0'); return h.digest('hex').slice(0, 12); };
const bytesWithoutCr = file => { const b = fs.readFileSync(path.join(PROJECT, file)); return b.includes(13) ? Buffer.from(b.filter(x => x !== 13)) : b; };
function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(PROJECT, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(rel, out); }
    else if (/\.(ts|js|mjs|json)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) out.push(rel);
  }
  return out;
}

let stamps;
export function currentStamps() {
  return stamps ??= {
    tool: digest(TOOL_FILES.map(f => [f, bytesWithoutCr(f)])),
    game: digest([...GAME_DIRS.flatMap(d => walk(d)), ...GAME_FILES].map(f => [f, bytesWithoutCr(f)])),
    finder: digest(FINDER_FILES.map(f => [f, bytesWithoutCr(f)])),
  };
}
export function kartDataHash(id) {
  const file = path.join(PROJECT, 'tools/kart-visual', `${id}.json`);
  if (!fs.existsSync(file)) return '';
  let clips = '';
  try { const table = JSON.parse(fs.readFileSync(path.join(PROJECT, 'tools/kart-clips.json'), 'utf8')); clips = JSON.stringify([table.clips[id] ?? '', table.boxes?.[id] ?? '']); } catch {}
  return digest([[`${id}`, fs.readFileSync(file)], ['clips', Buffer.from(clips)]]);
}
/** A row's tool stamp when the physics files hash to `tool`: a track also depends on the reference kart's data, a kart on its own. */
export const toolStampFor = (tool, kind, id) => digest([['tool', Buffer.from(tool)], ['kart', Buffer.from(kartDataHash(kind === 'karts' ? id : REFERENCE.kart))]]);
export function stampFor(kind, id) {
  const cur = currentStamps();
  return { tool: toolStampFor(cur.tool, kind, id), game: cur.game };
}

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function lockFile(file) {
  const lock = `${file}.lock`, until = Date.now() + 15000;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lock); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let held = null;
      try { held = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch {}
      if (!held || Date.now() - held.at > 120000 || !alive(held.pid)) { try { fs.unlinkSync(lock); } catch {} continue; }
      if (Date.now() > until) throw new Error(`${lock} is held by process ${held.pid}`);
      sleep(50);
    }
  }
}

export function readTable(file = TABLE) {
  const table = JSON.parse(fs.readFileSync(file, 'utf8'));
  table.required ??= REQUIRED;
  for (const kind of KINDS) table[kind] ??= [];
  return table;
}

export function serialize(table) {
  const head = Object.entries(table).filter(([k]) => !KINDS.includes(k)).map(([k, v]) => ` ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  const rows = list => `[\n${list.map(r => `  ${JSON.stringify(r)}`).join(',\n')}\n ]`;
  return `{\n${head.join('\n')}\n "tracks": ${rows(table.tracks)},\n "karts": ${rows(table.karts)}\n}\n`;
}

function writeFile(file, table) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, serialize(table));
  for (let tries = 0; ; tries++) { // a reader may hold the file for a moment on Windows
    try { fs.renameSync(tmp, file); return; } catch (e) { if (tries >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { try { fs.unlinkSync(tmp); } catch {} throw e; } sleep(100); }
  }
}

export function withTable(fn, file = TABLE) {
  const unlock = lockFile(file);
  try {
    const table = readTable(file);
    const result = fn(table);
    settle(table);
    writeFile(file, table);
    return result;
  } finally { unlock(); }
}

/** Older stamps whose evidence counts on this row: table.accept = { game?: { at, from, reason, on }, tool?: { at, from, reason, on } },
 * the owner's choice for one named change. `from` are the stamps `status` printed before the change. Each part holds only while
 * that stamp is still `at`, so the next change of the game page (or of the physics) ends it by itself. */
const NONE = { game: [], tool: [] };
const accepted = (table, kind, id, cur = currentStamps()) => ({
  game: table.accept?.game?.at === cur.game ? table.accept.game.from : [],
  tool: table.accept?.tool?.at === cur.tool ? table.accept.tool.from.map(tool => toolStampFor(tool, kind, id)) : [],
});
const stale = (check, stamp, old = NONE) => !!check?.stamp
  && ((check.stamp.tool !== stamp.tool && !old.tool.includes(check.stamp.tool)) || (check.stamp.game !== stamp.game && !old.game.includes(check.stamp.game)));
const passes = (check, stamp, old) => !!check && check.pass === true && !stale(check, stamp, old);

export function statusOf(row, kind, required, stamp, old = NONE) {
  if (row.exclude && !stale(row.exclude, stamp, old)) return 'excluded';
  const checks = required[kind].every(name => passes(row.checks?.[name], stamp, old));
  const lapsOk = kind !== 'tracks' || (Number.isInteger(row.laps) && row.laps >= LAPS[0] && row.laps <= LAPS[1]);
  return checks && lapsOk ? 'ok' : 'unverified';
}

const NOT_OFFERED = 'not-offered';

export function settle(table) {
  const offered = table.offered?.karts && new Set(table.offered.karts);
  for (const kind of KINDS) {
    const required = table.required;
    for (const row of table[kind]) {
      const stamp = stampFor(kind, row.id), old = accepted(table, kind, row.id);
      if (kind === 'karts') {
        const listed = !offered || offered.has(row.id);
        if (listed && row.exclude?.code === NOT_OFFERED) row.exclude = null;
        else if (!listed && !row.exclude) row.exclude = { code: NOT_OFFERED, reason: '沒有列入可選的車', at: new Date().toISOString() };
      }
      if (row.exclude && stale(row.exclude, stamp, old)) { row.exclude = null; row.pending = { code: 'stale', text: '物理或遊戲程式變了，要重新判斷' }; }
      const before = row.status;
      row.status = statusOf(row, kind, required, stamp, old);
      if (row.status === 'ok') row.pending = null;
      else if (row.status === 'unverified' && before === 'ok') row.pending = { code: 'stale', text: '物理或遊戲程式變了，要重新驗證' };
      else if (row.status === 'excluded') row.pending = null;
      row.checks ??= {};
    }
  }
  return table;
}

const fresh = facts => ({ ...facts, status: 'unverified', checks: {}, exclude: null, pending: null });

export function refreshFacts(table, tracks, vehicles) {
  const added = { tracks: 0, karts: 0 };
  const merge = (kind, list, facts) => {
    const byId = new Map(table[kind].map(r => [r.id, r]));
    for (const f of list.map(facts)) {
      const row = byId.get(f.id);
      if (row) Object.assign(row, { ...f, name: row.name ?? f.name });
      else { table[kind].push(fresh(f)); added[kind]++; }
    }
  };
  merge('tracks', tracks, t => ({ id: t.id, name: t.title, theme: t.theme, themeTitle: t.themeTitle, type: t.gameType, reverse: !!t.reverse }));
  merge('karts', vehicles, v => ({ id: v.itemId, name: v.title }));
  return { added };
}

/** 迅 karts plus the karts the table offers by id (a motorcycle is not a 迅 kart). */
export function gameKarts(table) {
  const { vehicles } = JSON.parse(fs.readFileSync(path.join(ECONOMY, 'vehicle-directory.json'), 'utf8'));
  const extra = new Set(table.offered?.karts ?? []);
  return vehicles.filter(v => /^catalog:3:\d+$/.test(v.id) && v.category === 'speed' && (v.engineGrade === 9 || extra.has(v.itemId)));
}
/** Evidence made at the stamps from = { game?: [stamp], tool?: [stamp] } counts at the current ones from now on (null: no longer). See accepted(). */
export function acceptOlder(table, from, reason, cur = currentStamps()) {
  const on = new Date().toISOString();
  const part = name => (from?.[name]?.length ? { [name]: { at: cur[name], from: from[name], reason, on } } : {});
  table.accept = { ...part('game'), ...part('tool') };
  if (!Object.keys(table.accept).length) delete table.accept;
  return table.accept ?? null;
}
/** The karts the tool offers from now on (null: every 迅 kart again). Rows for listed karts the table does not have yet are added. */
export function offerKarts(table, ids, vehicles = gameKarts({ offered: { karts: ids ?? [] } })) {
  if (ids) table.offered = { ...table.offered, karts: ids }; else delete table.offered;
  const { added } = refreshFacts(table, [], vehicles);
  const missing = (ids ?? []).filter(id => !table.karts.some(r => r.id === id));
  if (missing.length) throw new Error(`not speed karts of the game: ${missing.join(', ')}`);
  return { offered: ids ?? 'all', added: added.karts };
}
export function gameTracks() { return JSON.parse(fs.readFileSync(path.join(ECONOMY, 'track-directory.json'), 'utf8')).tracks; }

/**
 * Merge one result into a row. result = { checks: { name: { pass, ...numbers } }, laps?, exclude?: { code, reason }, pending?: { code, text },
 * outcome }. Only the checks it names are replaced; the others keep their evidence.
 */
export function record(table, kind, id, result, finder = currentStamps().finder) {
  const row = table[kind].find(r => r.id === id);
  if (!row) throw new Error(`${kind} ${id} is not in the table: run refresh first`);
  const at = new Date().toISOString(), stamp = stampFor(kind, id);
  row.checks ??= {};
  for (const [name, check] of Object.entries(result.checks ?? {})) row.checks[name] = { ...check, at, stamp };
  if (result.laps !== undefined) row.laps = result.laps;
  row.exclude = result.exclude ? { ...result.exclude, at, stamp } : null;
  row.pending = result.pending ?? null;
  if (result.extra) Object.assign(row, result.extra);
  row.tried = { at, stamp, finder, outcome: result.outcome ?? 'recorded' };
  return row;
}

export function isDue(row, kind, { again = false, recheckHand = false } = {}) {
  const cur = currentStamps(), stamp = stampFor(kind, row.id);
  if (row.status === 'excluded') return again && !!row.exclude && row.exclude.code !== NOT_OFFERED;
  if (row.status === 'ok') return recheckHand && Object.values(row.checks ?? {}).some(c => c.by === 'hand');
  if (again || !row.tried || row.pending?.code === 'stale') return true;
  return row.tried.stamp?.tool !== stamp.tool || row.tried.stamp?.game !== stamp.game || row.tried.finder !== cur.finder;
}

export function summary(table) {
  const out = {};
  for (const kind of KINDS) {
    const count = { ok: 0, unverified: 0, excluded: 0, total: table[kind].length, needsDownload: 0, noFinishYet: 0, stale: 0, okOnOlder: 0 };
    const reasons = {};
    for (const row of table[kind]) {
      count[row.status]++;
      if (row.status === 'ok' && statusOf(row, kind, table.required, stampFor(kind, row.id)) !== 'ok') count.okOnOlder++;
      if (row.pending?.code === 'needs-download') count.needsDownload++;
      if (row.pending?.code === 'no-finish-yet') count.noFinishYet++;
      if (row.pending?.code === 'stale') count.stale++;
      if (row.exclude) reasons[row.exclude.code] = (reasons[row.exclude.code] ?? 0) + 1;
    }
    out[kind] = { ...count, excludedBy: reasons };
  }
  const sampled = table.tracks.filter(t => t.sample?.pass);
  out.sample = { passed: sampled.length, themes: [...new Set(sampled.map(t => t.theme))].length, failed: table.tracks.filter(t => t.sample && !t.sample.pass).length };
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), say = line => process.stdout.write(`${line}\n`);
  const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const file = path.resolve(opt('table') ?? TABLE), command = args[0];
  if (command === 'status') { const table = settle(readTable(file)); say(JSON.stringify({ stamps: currentStamps(), accept: table.accept ?? null, ...summary(table) }, null, 1)); }
  else if (command === 'accept') {
    const list = name => (opt(name) ?? '').split(',').filter(Boolean);
    const from = { game: list('game'), tool: list('tool') }, reason = opt('reason');
    if (args[1] !== '--none' && ((!from.game.length && !from.tool.length) || !reason)) { say('usage: accept [--game <older game stamp,…>] [--tool <older tool stamp,…>] --reason <text> | accept --none'); process.exit(2); }
    say(JSON.stringify(withTable(table => acceptOlder(table, args[1] === '--none' ? null : from, reason), file)));
  }
  else if (command === 'require') {
    const tracks = (opt('tracks') ?? '').split(',').filter(Boolean);
    if (!tracks.length || tracks.some(name => !REQUIRED.tracks.includes(name))) { say(`usage: require --tracks <some of ${REQUIRED.tracks.join(',')}>`); process.exit(2); }
    say(JSON.stringify(withTable(table => (table.required = { ...table.required, tracks }), file)));
  }
  else if (command === 'settle') withTable(() => {}, file), say('settled');
  else if (command === 'refresh') {
    if (!fs.existsSync(file)) fs.writeFileSync(file, serialize({ format: 2, required: REQUIRED, tracks: [], karts: [] }));
    say(JSON.stringify(withTable(table => refreshFacts(table, gameTracks(), gameKarts(table)), file)));
  } else if (command === 'offer') {
    const list = opt('karts');
    const ids = list === 'all' ? null : (list ?? '').split(',').map(Number);
    if (!list || (ids && ids.some(id => !Number.isInteger(id) || id <= 0))) { say('usage: offer --karts <id,id,…> | all'); process.exit(2); }
    say(JSON.stringify(withTable(table => offerKarts(table, ids), file)));
  } else if (command === 'record') {
    const kind = { track: 'tracks', kart: 'karts' }[opt('kind')];
    if (!kind || !opt('id') || !opt('file')) { say('usage: record --kind track|kart --id <id> --file <result.json>'); process.exit(2); }
    const id = kind === 'karts' ? Number(opt('id')) : opt('id');
    withTable(table => record(table, kind, id, JSON.parse(fs.readFileSync(opt('file'), 'utf8'))), file);
    say(`recorded ${kind} ${id}`);
  } else { say('usage: tas-catalog.mjs status | refresh | settle | offer --karts <ids|all> | record --kind track|kart --id <id> --file <result.json> [--table <file>]'); process.exit(2); }
}
