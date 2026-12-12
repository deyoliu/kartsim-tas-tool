// Checks that a seek on a track with moving obstacles leaves the obstacles exactly where playing from GO leaves them (issue #34):
// for each target frame f the hash and count of the collision triangles the animators hold after seek(f), from the front (seek 0, then f) and
// from behind (seek f + 600, then f), against what the game page's verify() recorded at tick f (a full tick every frame from the restart:
// tools/tas-verify-track.mjs compares the same hashes with the tool's physics), plus the kart's position at f.
// Needs the dev TAS tool (the Node server and Vite: tas/launch.ps1) and playwright-core (PLAYWRIGHT_CORE=<dir of the package>).
//   node tools/tas-obstacle-seek-check.mjs [--web http://127.0.0.1:8790] [--at 700,730,761,770,780,799]
//     [--track forest_R06 --vehicle 1587 --laps 2 --keys <frames.json, at least max(at) + 700 frames>] (opens that race on the server first)
// Exit code 1 when one frame differs.
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openRace } from './tas-open-race.mjs';

const { values: opt } = parseArgs({ options: {
  web: { type: 'string', default: 'http://127.0.0.1:8790' }, at: { type: 'string', default: '700,730,761,770,780,799' },
  track: { type: 'string' }, vehicle: { type: 'string', default: '1587' }, laps: { type: 'string', default: '2' }, keys: { type: 'string' },
} });
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');
if (opt.track) await openRace(opt.web, opt);

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
let failed = true;
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.goto(`${opt.web}/`);
  await page.locator('.tab[data-page=editor]').click();
  await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000 });
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 900000, polling: 500 });
  const result = await page.evaluate(targets => {
    const g = window.__tas.world.game, last = window.__tas.state.inputs.length - 1;
    g.work = () => false; // background work would store a snapshot of the shown frame between the seeks
    const seen = [];
    for (const f of targets) {
      const row = { f };
      g.seek(0); g.seek(f);
      row.front = { ...g.obstacleTriangles(), pos: { ...g.positions[f] }, cursor: g.cursor, from: g.lastSeek.from };
      g.seek(Math.min(last, f + 600)); g.seek(f);
      row.behind = { ...g.obstacleTriangles(), pos: { ...g.positions[f] }, cursor: g.cursor, from: g.lastSeek.from };
      seen.push(row);
    }
    const v = g.verify(Math.max(...targets) + 1); // last: it starts the race over and drops every keyframe
    return { rows: seen.map(r => ({ ...r, played: { hash: v.obstacles[r.f], count: v.obstacleCounts[r.f], pos: v.positions[r.f] } })),
      animators: v.obstacleCounts[0], distinct: new Set(v.obstacles).size, track: g.info.track, frames: last + 1 };
  }, opt.at.split(',').map(Number));
  const same = (a, b) => a.hash === b.hash && a.count === b.count && a.pos.x === b.pos.x && a.pos.y === b.pos.y && a.pos.z === b.pos.z;
  let bad = 0;
  for (const r of result.rows) {
    const front = same(r.front, r.played), behind = same(r.behind, r.played);
    if (!front || !behind) bad++;
    if (!same(r.front, r.played) || !same(r.behind, r.played)) console.log(`  positions: played ${JSON.stringify(r.played.pos)} front ${JSON.stringify(r.front.pos)} behind ${JSON.stringify(r.behind.pos)}`);
    console.log(`frame ${r.f}: played ${r.played.hash} (${r.played.count} triangles); seek from the front ${r.front.hash} ${front ? 'same' : 'DIFFERENT'} (restored ${r.front.from}); `
      + `from behind ${r.behind.hash} ${behind ? 'same' : 'DIFFERENT'} (restored ${r.behind.from})`);
  }
  console.log(`${bad} of ${result.rows.length} frames differ (${result.track}, ${result.frames} frames, ${result.animators} triangles held at GO, ${result.distinct} distinct hashes over the played frames)`);
  failed = bad > 0 || result.distinct < 2;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
