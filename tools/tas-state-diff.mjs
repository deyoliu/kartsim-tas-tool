// Seeks the 3D view to the same frame twice and lists every game value that differs (issue #13): state a snapshot
// misses shows up here, because the second seek starts from a different shown frame than the first. With
// --against play the second state is played frame by frame from the keyframe before the one the seek restores, as
// tools/tas-seek-ab.mjs does: state that is live at a keyframe but missing from its snapshot shows up there.
// Walks the whole game object graph from the app (what snapshots leave out as external is left out here too) and
// compares primitive values by path. Version counters, watermarks and world matrices are reported separately by object:
// the counters only grow, and world matrices are where render-side state that snapshots cannot reach shows.
// Needs the dev TAS tool (tas/launch.ps1) and playwright-core (PLAYWRIGHT_CORE=<dir of the package>).
// --from and --against each take seek, play (from the keyframe before the one a seek restores) or playN (N keyframes
// before that one).
// --draws: counts next() calls on app.targetRandom's class by call stack over frames K+1..f (K the keyframe a seek restores), on a
// seek and on playing there, and lists the stacks whose counts differ.
//   node tools/tas-state-diff.mjs [--draws] [--frames 4891,7207] [--every 12] [--from seek|playN] [--against seek|playN] [--skip <regex>] [--web http://127.0.0.1:8790]
// Differing values are listed by group first (indices collapsed to #, cut after 4 parts), then one by one.
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
  web: { type: 'string', default: 'http://127.0.0.1:8790' }, frames: { type: 'string', default: '4891,7207' },
  every: { type: 'string', default: '12' }, against: { type: 'string', default: 'seek' }, from: { type: 'string', default: 'seek' },
  skip: { type: 'string', default: '' },
  draws: { type: 'boolean', default: false }, // instead: who draws from the shared random generator, seek against play
 // a regex: differing paths that match it are only counted
} });
const { chromium } = createRequire(process.env.PLAYWRIGHT_CORE ? path.join(process.env.PLAYWRIGHT_CORE, 'x.js') : import.meta.url)('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.addInitScript(every => { window.__tasSnapEvery = every; }, Number(opt.every));
  await page.goto(`${opt.web}/`);
  await page.waitForFunction(() => window.__tasReady, null, { timeout: 300000 });
  if (await page.locator('.tab[data-page=editor]').count()) await page.locator('.tab[data-page=editor]').click(); // the editor prepares its snapshots only while shown
  await page.waitForFunction(() => window.__tas.world.snapshotStatus(window.__tas.state.inputs.length) === '', null, { timeout: 900000, polling: 500 });
  if (opt.draws) {
    console.log(await page.evaluate(frames => {
      // on the prototype: a snapshot restore deletes own properties its record does not have
      const g = window.__tas.world.game, proto = Object.getPrototypeOf(g.app.targetRandom), next = proto.next;
      g.work = () => false;
      let counts = null, order = [];
      proto.next = function () {
        if (counts) { const at = new Error().stack.split('\n').slice(2, 7).map(l => l.trim().replace(/^at /, '').replace(/\(?https?:\/\/[^/]+\/assets\//, '').replace(/\)$/, '')).join(' < '); counts.set(at, (counts.get(at) ?? 0) + 1); order.push([this === g.app.targetRandom ? this.state : `other ${this.state}`, at]); }
        return next.call(this);
      };
      const lines = [];
      for (const f of frames) {
        const every = g.stats().every, k = f - (f % every);
        g.seek(0); counts = new Map(); order = []; g.seek(f); const seek = counts, seekOrder = order; counts = null;
        g.seek(0); g.seek(k - every);
        for (let x = k - every + 1; x <= k; x++) g.seek(x);
        counts = new Map(); order = []; for (let x = k + 1; x <= f; x++) g.seek(x); const play = counts, playOrder = order; counts = null;
        const total = m => [...m.values()].reduce((a, b) => a + b, 0);
        lines.push(`frame ${f} (from keyframe ${k}): seek draws ${total(seek)}, play draws ${total(play)}`);
        const first = seekOrder.findIndex((d, i) => !playOrder[i] || d[0] !== playOrder[i][0] || d[1] !== playOrder[i][1]);
        if (first >= 0) lines.push(`  first different draw #${first}: seek state ${seekOrder[first][0]} at ${seekOrder[first][1].slice(0, 300)}
    play state ${playOrder[first]?.[0]} at ${playOrder[first]?.[1].slice(0, 300)}`);
        else lines.push('  every draw the same: same state before it, same caller');
        for (const at of new Set([...seek.keys(), ...play.keys()])) {
          const a = seek.get(at) ?? 0, b = play.get(at) ?? 0;
          if (a !== b) lines.push(`  seek ${String(a).padStart(4)}  play ${String(b).padStart(4)}  ${at.slice(0, 400)}`);
        }
      }
      proto.next = next;
      return lines.join('\n');
    }, opt.frames.split(',').map(Number)));
    process.exit(0);
  }
  const report = await page.evaluate(([frames, from, against, skip]) => {
    const skipped = skip ? new RegExp(skip) : null;
    const g = window.__tas.world.game;
    g.work = () => false; // background work would move the game between the two seeks
    const { external } = g.debugSnapshot();
    function leaves() {
      const out = new Map(), seen = new Set(), queue = [[g.app, 'app']];
      for (let i = 0; i < queue.length; i++) {
        const [o, p] = queue[i];
        const tag = Object.prototype.toString.call(o); // the game lives in the iframe: instanceof is false for its built-ins here
        if (seen.has(o) || external(o) || Object.isFrozen(o) || tag === '[object Promise]' || tag === '[object WeakMap]' || tag === '[object WeakSet]') continue;
        seen.add(o);
        const entries = ArrayBuffer.isView(o) ? (o.length > 4096 ? [] : Array.from(o, (v, j) => [j, v]))
          : tag === '[object Map]' ? [...o].map(([k, v]) => [typeof k === 'object' ? '?' : k, v])
          : Array.isArray(o) || tag === '[object Set]' ? [...o].map((v, j) => [j, v]) : Object.entries(o);
        for (const [k, v] of entries) {
          if (v !== null && typeof v === 'object') queue.push([v, `${p}.${k}`]);
          else if (typeof v !== 'function') out.set(`${p}.${k}`, v);
        }
      }
      return out;
    }
    const lines = [];
    for (const f of frames) {
      const reach = how => {
        const back = /^play(\d*)$/.exec(how);
        if (!back) { g.seek(0); g.seek(f); return; }
        const every = g.stats().every, start = f - (f % every) - every * Number(back[1] || 1);
        g.seek(0); g.seek(start);
        for (let x = start + 1; x <= f; x++) g.seek(x);
      };
      reach(from); const a = leaves();
      reach(against); const b = leaves();
      const values = [], matrices = new Map();
      let counters = 0;
      for (const [k, v] of a) {
        if (!b.has(k) || Object.is(v, b.get(k))) continue;
        const m = /^(.*)\.matrixWorld\.elements\.\d+$/.exec(k);
        if (m) matrices.set(m[1], (matrices.get(m[1]) ?? 0) + 1);
        else if (k.endsWith('.version') || k.endsWith('Watermark')) counters++;
        else values.push([k, `${k}: ${v} -> ${b.get(k)}`]);
      }
      const shape = [...a.keys()].filter(k => !b.has(k)).length + [...b.keys()].filter(k => !a.has(k)).length;
      lines.push(`frame ${f}: ${a.size} values; ${values.length} differ, ${matrices.size} world matrices differ, ${counters} counters moved, ${shape} paths in only one walk`);
      const groups = new Map();
      // is the object holding the value in the keyframe's snapshot? (not: discovery judged it static, or it is external)
      const kept = new Set(g.debugSnapshot(f - (f % g.stats().every)).snap?.objs ?? []);
      const owner = k => { let o = g.app; for (const part of k.split('.').slice(1, -1)) o = o?.[part]; return o; };
      const unsaved = new Map();
      for (const [k] of values) {
        const gk = k.replace(/\.\d+(?=\.|$)/g, '.#').split('.').slice(0, 4).join('.');
        groups.set(gk, (groups.get(gk) ?? 0) + 1);
        if (!kept.has(owner(k))) unsaved.set(gk, (unsaved.get(gk) ?? 0) + 1);
      }
      for (const [gk, n] of [...groups].sort((x, y) => y[1] - x[1]).slice(0, 30)) lines.push(`  group ${String(n).padStart(5)}  ${gk}  (${unsaved.get(gk) ?? 0} not in the snapshot)`);
      const samples = values.filter(([k]) => !kept.has(owner(k))).slice(0, 12);
      for (const [k] of samples) { const o = owner(k); lines.push(`  not in the snapshot: ${k.slice(0, 160)}  [${o?.constructor?.name}${o?.isObject3D ? ` "${o.name}"` : ''}]`); }
      for (const [, v] of values.filter(([k]) => !skipped?.test(k)).slice(0, 80)) lines.push(`  ${v.slice(0, 200)}`);
      for (const k of [...a.keys()].filter(k => !b.has(k)).slice(0, 15)) lines.push(`  only in ${from}: ${k.slice(0, 200)}`);
      for (const k of [...b.keys()].filter(k => !a.has(k)).slice(0, 15)) lines.push(`  only in ${against}: ${k.slice(0, 200)}`);
      for (const [k] of [...matrices].slice(0, 20)) {
        let o = g.app; for (const part of k.split('.').slice(1)) o = o?.[part];
        lines.push(`  matrixWorld ${k}  name="${o?.name}" ${o?.type} visible=${o?.visible} autoUpdate=${o?.matrixWorldAutoUpdate}`);
      }
    }
    return lines.join('\n');
  }, [opt.frames.split(',').map(Number), opt.from, opt.against, opt.skip]);
  console.log(report);
} finally {
  await browser.close();
}
