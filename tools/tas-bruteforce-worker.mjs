// worker_threads entry of tools/tas-bruteforce.mjs: one race (session) that serves requests from
// openSearchWorker(): { type: 'search' | 'analyze' | 'verify' | 'drive' | 'stop', id, inputs, params, from, policy }.
// Every reply carries the request's id; a search streams 'ready' / 'improvement' / 'progress' and ends with 'search-done'.
// A 'stop' ends the running search, or the next one when none runs yet (a stop sent while the worker still opens its race).
import { parentPort, workerData } from 'node:worker_threads';
import { Bruteforce } from './tas-bruteforce.mjs';
import { TasSession } from './tas-session.mjs';
import { routeNext } from './tas-gates.mjs';
import { loadPolicy, drive } from './tas-ai-driver.mjs';

const post = message => parentPort.postMessage(message);
const ANALYSIS_COLUMNS = ['x', 'y', 'z', 'kmh', 'state', 'boostMs', 'slide', 'exitWin', 'section', 'progress', 'slots', 'collisions', 'gauge'];
let stopped = false, session;
const policies = new Map(); // file -> loaded policy

/** The columns a planner needs (copies, only the valid rows), the route graph and the race's totals. */
function analysis() {
  const n = session.simulated + 1;
  return { cols: Object.fromEntries(ANALYSIS_COLUMNS.map(k => [k, session.cols[k].slice(0, n)])), next: routeNext(session.race.world), simulated: session.simulated,
    finishFrame: session.finishFrame, collisions: session.cols.collisions[session.simulated], illegal: session.firstIllegal };
}

const handlers = {
  async search({ id, inputs, params }) {
    try {
      session.setInputs(inputs);
      const search = new Bruteforce(session, { params });
      await search.run(m => post({ ...m, id, type: m.type === 'done' ? 'search-done' : m.type }), () => stopped);
    } finally { stopped = false; }
  },
  analyze({ id, inputs }) { session.setInputs(inputs); post({ type: 'analyze-done', id, ...analysis() }); },
  verify({ id, inputs }) { post({ type: 'verify-done', id, ...session.raceFromGo(inputs) }); },
  /** `inputs` up to frame `from`, then the policy drives on (tas-ai-driver.mjs): the whole keys and why the drive ended. */
  drive({ id, inputs, from, policy, sample = null }) {
    if (!policies.has(policy)) policies.set(policy, loadPolicy(policy));
    const { restore, step } = session.race, head = inputs.slice(0, from);
    session.setInputs(inputs);
    let snap = 0;
    for (const f of session.snaps.keys()) if (f <= from && f > snap) snap = f;
    restore(session.snaps.get(snap));
    for (let f = snap; f < from; f++) step(inputs[f]);
    const r = drive(session.race, policies.get(policy), 20000, sample);
    post({ type: 'drive-done', id, inputs: [...head, ...r.keys], reason: r.reason });
  },
};

parentPort.on('message', async m => {
  if (m.type === 'stop') { stopped = true; return; }
  try { await handlers[m.type](m); } catch (error) { post({ type: 'error', id: m.id, message: String(error?.message ?? error) }); }
});
try {
  session = await TasSession.create({ track: workerData.track, vehicle: workerData.vehicle, laps: workerData.laps, inputs: workerData.inputs, snapEvery: 16 });
  post({ type: 'open' });
} catch (error) { post({ type: 'error', message: String(error?.message ?? error) }); }
