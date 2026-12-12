// TAS 頁面的 Vite 設定。vite 與 three 用 external/KartSim/client/node_modules 的那一份（不另外安裝），
// 程式碼用別名引用 external/KartSim/client/src（不修改 KartSim）。遊戲資源從 external/KartSim/mirror 供應，
// 和 client 的 vite.config.ts 一樣。/api 轉給 tools/tas-server.mjs（只聽 127.0.0.1）。
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { trainerSite } from '../tools/tas-train-proxy.mjs';
import { aiRuntimeVersion } from '../tools/airun-version.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url));
const client = fileURLToPath(new URL('../external/KartSim/client', import.meta.url));
const mirror = fileURLToPath(new URL('../external/KartSim/mirror', import.meta.url));
const apiPort = process.env.TAS_API_PORT ?? '8791';

/**
 * Snapshots (tas/src/game/snapshot.ts) walk objects, not closures. KartSim's scene assembly keeps every effect scene's
 * animation state in closure variables of assembleTrackScene: node controllers in its TrackSceneStore, material and
 * morph controllers, the last root world matrix. A seek restored everything else, so a booster wave or charger effect
 * kept the shown frame's animation (issue #13). This hangs references to that state on the scene's group, where the
 * walk reaches it and discovery keeps what changes. The store's per-node world matrices are left out: every update
 * recomputes them (about 1 GB of snapshots when the whole store was included). Throws if KartSim changes the anchor.
 */
function exposeSceneClosure() {
  const anchor = /^ {4}store = new TrackSceneStore\(records\);\r?$/m; // the checkout has CRLF line ends
  const exposed = `    object.tasClosure = { visibility: store.visibility, prs: store.prs, prsRuntime: store.prsRuntime,
      prsFallback: store.prsFallback, enabled: store.enabled, matrixDirty: store.matrixDirty, boundsDirty: store.boundsDirty,
      materialEntries, morphControllers, previousRootWorld,
      get frameTime() { return frameTime; }, set frameTime(v) { frameTime = v; },
      get lastLightFactor() { return lastLightFactor; }, set lastLightFactor(v) { lastLightFactor = v; } };\n`;
  return {
    name: 'tas-expose-scene-closure',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/resources/track-scene-assembly.js')) return null;
      if ((code.match(new RegExp(anchor, 'gm')) ?? []).length !== 1) throw new Error('track-scene-assembly.js changed: the TrackSceneStore line to expose its state is gone');
      return { code: code.replace(anchor, line => `${line}\n${exposed}`), map: null };
    },
  };
}

/**
 * The same for a character (resources/character-scene-render.js, #13 and #17): its motion controller, with the motion
 * playing and how far, lives only in buildCharacterScene's closure. Unrestored, a seek showed the rider in the pose of
 * the frame shown before, steering or cheering at the finish. This hangs it on the returned scene (session.characterRender).
 */
function exposeCharacterAnimation() {
  const anchor = /^ {4}reset: \(\) => animation\.reset\(\),\r?$/m;
  return {
    name: 'tas-expose-character-animation',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/resources/character-scene-render.js')) return null;
      if ((code.match(new RegExp(anchor, 'gm')) ?? []).length !== 1) throw new Error('character-scene-render.js changed: the reset line to expose its animation is gone');
      return { code: code.replace(anchor, line => `${line}\n    tasClosure: { animation },`), map: null };
    },
  };
}

/**
 * Skid marks that stay. vehicle/drift-effect.ts keeps at most 47 pairs per skid (writeSkidTail stops extending a mark after
 * about 1.5 s of drifting) and at most 96 skids (startSkid/finishSkid drop the oldest), so on a 2-lap race the early marks
 * vanish; nothing fades by age. Here: 2048 pairs per skid (about 66 s of one drift), 2048 skids, and one vertex buffer for 16384 quads
 * (98,304 vertices, about 2 MB; a race makes about 31 quads per second per drifting wheel, so 2 laps is 3,000 to 7,500).
 * The oldest finished skids are dropped only past that budget. A finished skid is replaced by a deeply frozen copy:
 * snapshots (tas/src/game/snapshot.ts) skip frozen objects, so thousands of immutable pairs are not walked or recorded
 * on every keyframe, and a restore to a frame where the skid was still active gets the original, unfrozen object back.
 * The exceptions stay the game's: skidBlocked (airborne, wheel compression), slip surface, one rear wheel.
 */
function persistentSkidMarks() {
  const edits = [
    [/^const maxSkidPairs = 47;\r?$/m, 'const maxSkidPairs = 2048;'],
    [/^const maxSkidHistories = 96;\r?$/m, 'const maxSkidHistories = 2048;'],
    [/^const skidVertexCapacity = .*;\r?$/m, 'const skidVertexCapacity = 16384 * 6;'],
    [/^( {6})this\.finishedSkids\.push\(history\);\r?$/m,
      '$1this.finishedSkids.push(tasFrozenSkid(history));'],
    [/^( {4})writeSkidGeometry\(\): void \{\r?$/m,
      '$&\n$1  while (this.finishedSkids.length > 0 && this.skidVertexCount() > skidVertexCapacity - maxSkidPairs * 12) this.finishedSkids.shift();'],
    [/^function skidBlocked\(/m,
      `function tasFrozenSkid(history: any): any {
  const freeze = (v: any) => Object.freeze(v);
  const pairs = history.pairs.map((p: any) => freeze({ ...p, center: freeze({ ...p.center }), first: freeze({ ...p.first }), second: freeze({ ...p.second }) }));
  return freeze({ ...history, pairs: freeze(pairs) });
}
$&`],
  ];
  return {
    name: 'tas-persistent-skid-marks',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/vehicle/drift-effect.ts')) return null;
      for (const [pattern, to] of edits)
        if ((code.match(new RegExp(pattern, 'gm')) ?? []).length !== 1) throw new Error(`drift-effect.ts changed: ${pattern} is gone`);
      for (const [pattern, to] of edits) code = code.replace(pattern, to);
      return { code, map: null };
    },
  };
}

/**
 * The AI board's start for the editor's race (#11). The board gives GO no physics step: timeattack/driving-loop.ts returns after
 * synchronizing the vehicle clock when `ai && phase === 2 && effectiveNowMs === startAtMs` ("GO establishes the physics anchor; input
 * tick zero advances the following 16 ms"), a branch only an AI race (selection.aiRace) reaches. The tool's physics starts the same way
 * (tools/keyboard-env.mjs countdown()). The driver (tas/src/game/driver.ts createDriver) sets globalThis.__tasBoardStart, and the
 * condition takes that branch too; the AI-run page (airun.ts) never sets it and keeps `ai` alone. Nothing else of the AI race
 * (selection.aiRace is read in many places) is switched on. Throws if KartSim changes the condition.
 */
function boardStartGo() {
  const anchor = /^( {2}if \()ai( && host\.session\.lifecycle\.phase === 2 && effectiveNowMs === host\.session\.lifecycle\.startAtMs\) \{\r?)$/m;
  return {
    name: 'tas-board-start-go',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/timeattack/driving-loop.ts')) return null;
      if ((code.match(new RegExp(anchor, 'gm')) ?? []).length !== 1) throw new Error('driving-loop.ts changed: the AI race\'s GO condition to share with the editor is gone');
      return { code: code.replace(anchor, '$1(ai || (globalThis as any).__tasBoardStart)$2'), map: null };
    },
  };
}

/**
 * The game's resource manifest (/__p3553/resources) and archive index (/__p3553/archive-index), cut to the containers
 * that are on disk for real, not Git LFS pointers (#8). The full index has about 1,900 containers; indexing them cost
 * the page about 100 MB of heap and 2 s of startup, and a pointer cannot be read anyway. DataPack parts (.rho5) stay
 * whole. The exe serves the same (app/src/resources.rs).
 */
function prunedResources() {
  let pruned = null;
  const head = Buffer.alloc(24);
  const isPointer = file => { const fd = fs.openSync(file, 'r'); try { return fs.readSync(fd, head, 0, 24, 0) >= 24 && head.toString('latin1').startsWith('version https://git-lfs'); } finally { fs.closeSync(fd); } };
  const site = trainerSite(); // the trainer's own copy of the game's files: read when the mirror lacks a container
  const prune = () => {
    const real = new Set([`${mirror}/p3553`, ...(site ? [`${site}/p3553`] : [])].flatMap(dir =>
      fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && !isPointer(`${dir}/${e.name}`)).map(e => e.name.toLowerCase())));
    const keep = name => real.has(name.toLowerCase()) || /\.rho5$/i.test(name);
    const manifest = JSON.parse(fs.readFileSync(`${mirror}/__p3553/resources`, 'utf8'));
    const index = JSON.parse(zlib.inflateSync(fs.readFileSync(`${mirror}/__p3553/archive-index`)).toString('utf8'));
    return {
      manifest: JSON.stringify({ ...manifest, files: manifest.files.filter(f => keep(f.name)) }),
      index: zlib.deflateSync(JSON.stringify({ ...index, rho: index.rho.filter(r => keep(r.name)) }), { level: 1 }),
    };
  };
  return {
    name: 'tas-pruned-resources',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0];
        if (site && path?.startsWith('/p3553/')) { // a container the mirror lacks (or holds as a Git LFS pointer): the trainer's copy
          const name = decodeURIComponent(path.slice('/p3553/'.length));
          const mine = `${mirror}/p3553/${name}`, theirs = `${site}/p3553/${name}`;
          if (!name.includes('/') && !name.includes('\\') && !name.includes('..') && (!fs.existsSync(mine) || isPointer(mine)) && fs.existsSync(theirs)) {
            res.setHeader('Content-Type', 'application/octet-stream');
            return fs.createReadStream(theirs).pipe(res);
          }
        }
        if (path !== '/__p3553/resources' && path !== '/__p3553/archive-index') return next();
        pruned ??= prune();
        res.setHeader('Content-Type', path.endsWith('resources') ? 'application/json' : 'application/octet-stream');
        res.end(path.endsWith('resources') ? pruned.manifest : pruned.index);
      });
    },
  };
}


/** The tab icon (#16): tools/tas-icon.ps1 writes tas/favicon.ico from the owner's KartRider.exe; it is not in git.
 *  Dev serves it from the root; a build copies it into dist when it exists and leaves no icon otherwise. */
function favicon() {
  const file = `${here}favicon.ico`;
  return {
    name: 'tas-favicon',
    generateBundle() { if (fs.existsSync(file)) this.emitFile({ type: 'asset', fileName: 'favicon.ico', source: fs.readFileSync(file) }); },
  };
}

export default {
  // What timeattack/ai-race.ts reports as the result's runtimeVersion: upstream's value with the tool's tag (tools/airun-version.mjs, tas/src/game/airun.ts)
  define: { __AI_RUNTIME_VERSION__: JSON.stringify(aiRuntimeVersion({ src: `${client}/src`, manifest: `${mirror}/__p3553/resources` })) },
  plugins: [persistentSkidMarks(), boardStartGo(), exposeSceneClosure(),exposeCharacterAnimation(), prunedResources(), favicon()],
  root: here,
  publicDir: mirror,
  resolve: {
    alias: [
      { find: /^three$/, replacement: `${client}/node_modules/three/build/three.module.js` },
      { find: /^three\/addons\//, replacement: `${client}/node_modules/three/examples/jsm/` },
      { find: '@client', replacement: `${client}/src` },
      { find: '@tools', replacement: `${repo}/tools` },
    ],
  },
  // dist/ is the exe's page (app/): both pages, without the game resources, which the exe serves from the
  // owner's KartSim folder (copyrighted, never bundled).
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true, copyPublicDir: false,
    rollupOptions: { input: { index: `${here}index.html`, game: `${here}game.html` } } },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.TAS_PORT ?? 8790),
    strictPort: true,
    fs: { allow: [here, repo, client, mirror] },
    proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } },
  },
};
