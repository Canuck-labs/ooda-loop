// Thin Node worker_threads wrapper executing shared pure `runMonteCarloScenario()` batches.
import { parentPort } from 'node:worker_threads';
import { runMonteCarloScenario } from '../../src/modules/traffic/monte-carlo.js';

if (!parentPort) throw new Error('worker.mjs must run inside a Node worker_threads Worker');

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'run') return;
  const t0 = performance.now();
  try {
    const result = runMonteCarloScenario(msg.spec);
    const elapsedMs = Math.round(performance.now() - t0);
    parentPort.postMessage({ type: 'done', index: msg.index, result, elapsedMs });
  } catch (err) {
    parentPort.postMessage({
      type: 'error',
      index: msg.index,
      scenarioId: msg.spec?.scenarioId,
      message: err?.stack || String(err),
    });
  }
});
