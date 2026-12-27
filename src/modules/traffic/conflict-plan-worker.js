// The background worker that works out "Spawn a conflict" (issue log G-24, 30 Oct 2026): conflictSpawnPlan flies everyone
// ahead on a copy of the run, which took about a minute on the Busy circuit and froze the page while it ran. This file only
// passes messages; all the work is scenario-timing.js `conflictSpawnPlan`, unchanged, on a copy of the run's snapshot.
//
// In:  { id, snapshot, setup, targetId, routeId, type }   (sim.snapshot() and the setup, copied)
// Out: { id, ok: true, plan } (plan null when no start meets) or { id, ok: false, reason }
import { conflictSpawnPlan } from './scenario-timing.js';

const scope = /** @type {any} */ (self); // a dedicated worker's global scope

scope.onmessage = (event) => {
  const { id, snapshot, setup, targetId, routeId, type } = event.data ?? {};
  let reply;
  try {
    // conflictSpawnPlan reads only the running sim's snapshot, so the copy stands in for it.
    reply = { ok: true, plan: conflictSpawnPlan({ snapshot: () => snapshot }, setup, targetId, routeId, { type }) };
  } catch (err) {
    reply = { ok: false, reason: String(err?.message ?? err) };
  }
  scope.postMessage({ id, ...reply });
};
