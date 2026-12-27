// Verifies the unified "Realistic CYMJ Day" preset builder, CLI arg preset/overrides, 60-min
// full-stack ops smoke run, campaign/report Phase C KPIs, and 0 ft JSON-hydrated Replay parity.
// Serves TR-269 / Spec 4.23; expectations follow REALISTIC_CYMJ_DAY_PRESET, WFO AL 6.2 & TR-264.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createSim } from '../../../src/modules/traffic/sim.js';
import {
  REALISTIC_CYMJ_DAY_PRESET,
  buildRealisticDayCampaign,
  buildScenarioSetup,
  runMonteCarloScenario,
  runMonteCarloUntil,
} from '../../../src/modules/traffic/monte-carlo.js';
import {
  serializeSnapshotForJson,
  hydrateSnapshotFromJson,
  buildReplaySpec,
  applyReplaySnapshotToLive,
  createReplayActionApplier,
} from '../../../src/modules/traffic/hotspot-replay.js';
import { aggregateCampaign } from '../../../src/modules/traffic/hotspot-aggregate.js';
import {
  validateAndNormalizeDataset,
  summarizeDatasetMeta,
  summarizeShelfEntry,
} from '../../../src/modules/traffic/hotspot-worker.js';
import { parseArgs } from '../../../tools/traffic-monte-carlo/run.mjs';
import { buildMarkdownReport } from '../../../tools/traffic-monte-carlo/render-report.mjs';

test('Realistic CYMJ Day preset: full matrix, CLI flags, 60-min smoke run, KPIs & 0 ft Replay parity', () => {
  assert.equal(Object.isFrozen(REALISTIC_CYMJ_DAY_PRESET), true);
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.pflMode, 'realistic');
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.pilotProfile, 'mixed_wing');
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.includePilotArm, true);
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.annexJRadio, true);
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.vhfClearanceQueue, true);
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.groundDepartures, true);
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.arrivalWaves, 'realistic');
  assert.equal(REALISTIC_CYMJ_DAY_PRESET.formationShare, 0.20);
  assert.deepEqual(REALISTIC_CYMJ_DAY_PRESET.studyWinds, ['hw_10', 'lxw_25', 'rxw_25']);
  assert.deepEqual(REALISTIC_CYMJ_DAY_PRESET.studyTemps, ['std', 'hot', 'cold']);

  const fullMatrix = buildRealisticDayCampaign({ studyHours: 1, harvards: [4], grobs: [4] });
  // 1 cell x 3 winds x 3 temps x (Tower ON/OFF) x (ideal + mixed_wing) = 36 scenarios
  assert.equal(fullMatrix.length, 36);
  const windsSeen = new Set(fullMatrix.map((s) => s.windBucket));
  const tempsSeen = new Set(fullMatrix.map((s) => s.tempTag));
  const pilotsSeen = new Set(fullMatrix.map((s) => s.pilotProfile));
  assert.deepEqual([...windsSeen].sort(), ['hw_10', 'lxw_25', 'rxw_25']);
  assert.deepEqual([...tempsSeen].sort(), ['cold', 'hot', 'standard']);
  assert.deepEqual([...pilotsSeen].sort(), ['ideal', 'mixed_wing']);
  for (const sc of fullMatrix) {
    assert.equal(sc.preset, 'realistic-day');
    assert.equal(sc.pflMode, 'realistic');
    assert.equal(sc.annexJRadio, true);
    assert.equal(sc.vhfClearanceQueue, true);
    assert.equal(sc.groundDepartures, true);
    assert.equal(sc.arrivalWaves, 'realistic');
    assert.equal(sc.formationShare, 0.20);
  }

  const cliDefaults = parseArgs(['--preset', 'realistic-day']);
  assert.equal(cliDefaults.preset, 'realistic-day');
  assert.equal(cliDefaults.pflMode, 'realistic');
  assert.equal(cliDefaults.pilotProfile, 'mixed_wing');
  assert.equal(cliDefaults.includePilotArm, true);
  assert.equal(cliDefaults.annexJRadio, true);
  assert.equal(cliDefaults.vhfClearanceQueue, true);
  assert.equal(cliDefaults.groundDepartures, true);
  assert.equal(cliDefaults.arrivalWaves, 'realistic');
  assert.equal(cliDefaults.formationShare, 0.20);
  assert.deepEqual(cliDefaults.studyWinds, ['hw_10', 'lxw_25', 'rxw_25']);
  assert.deepEqual(cliDefaults.studyTemps, ['std', 'hot', 'cold']);

  const cliOverride = parseArgs([
    '--preset', 'realistic-day',
    '--study-hours', '0.25',
    '--duration-min', '15',
    '--study-winds', 'rxw_25',
    '--study-temps', 'hot',
    '--formation-share', '0.3',
    '--no-pilot-arm',
  ]);
  assert.equal(cliOverride.studyHours, 0.25);
  assert.equal(cliOverride.durationMin, 15);
  assert.deepEqual(cliOverride.studyWinds, ['rxw_25']);
  assert.deepEqual(cliOverride.studyTemps, ['hot']);
  assert.equal(cliOverride.formationShare, 0.3);
  assert.equal(cliOverride.includePilotArm, false);

  const smokeCampaign = buildRealisticDayCampaign({
    studyHours: 3,
    harvards: 8,
    grobs: 4,
    studyWinds: ['rxw_25'],
    studyTemps: ['std'],
    // Generous 60-min horizon so 2-ship wave batches occur naturally with 0 collisions.
    durationMin: 60,
    warmupMin: 5,
    includePilotArm: false,
    designLabel: 'rday_smoke',
  }).filter((sc) => !sc.proceduresOnly);
  assert.equal(smokeCampaign.length, 3, 'Expected 3 stratified 60-min Tower ON regimes');

  const smokeRuns = smokeCampaign.map((sc) => runMonteCarloScenario(sc));
  let totalCalls = 0;
  for (const r of smokeRuns) {
    assert.equal(r.metrics.tally.collisions, 0, `${r.scenario.regime} must have 0 collisions`);
    assert.equal(r.metrics.spawnFailures.harvard, 0, 'Expected 0 Harvard spawn failures');
    assert.equal(r.metrics.spawnFailures.grob, 0, 'Expected 0 Grob spawn failures');
    assert.ok((r.metrics.radioStats?.maxQueueWaitSec ?? 0) <= 45, 'Expected max CH 3 wait <= 45 s stale TTL');
    totalCalls += r.metrics.radioStats?.callCount ?? 0;
  }
  assert.ok(totalCalls > 0, 'Expected active CH 3 radio calls');

  const agg = aggregateCampaign(smokeRuns, {
    designLabel: 'rday_smoke',
    preset: 'realistic-day',
    ...REALISTIC_CYMJ_DAY_PRESET,
  });
  assert.equal(agg.meta.preset, 'realistic-day');
  assert.ok((agg.summary.phaseC?.groundDepartureCount ?? 0) > 0, 'Expected active Alpha ground departures');
  assert.ok((agg.summary.phaseC?.waveCount ?? 0) > 0, 'Expected active 10 Mile Lake arrival waves');
  assert.ok((agg.summary.phaseC?.formationPairCount ?? 0) > 0, 'Expected active 2-ship Harvard recoveries');
  assert.ok((agg.summary.phaseC?.commsBusyPct ?? 0) > 0, 'Expected active CH 3 busy time');
  assert.ok((agg.summary.phaseC?.pflCount ?? 0) > 0, 'Expected active CT-156 PFLs');

  const norm = validateAndNormalizeDataset(agg, 'rday_smoke.hotspot.json');
  const normMeta = summarizeDatasetMeta(norm, 'rday_smoke.hotspot.json');
  assert.equal(normMeta.preset, 'realistic-day');
  const shelfEntry = summarizeShelfEntry({ id: 'rday', dataset: norm });
  assert.equal(shelfEntry.preset, 'realistic-day');
  assert.ok((shelfEntry.headline.groundDepartureCount ?? 0) > 0);
  assert.ok((shelfEntry.headline.waveCount ?? 0) > 0);
  assert.ok((shelfEntry.headline.formationPairCount ?? 0) > 0);

  const md = buildMarkdownReport(agg);
  assert.equal(md.includes('Realistic CYMJ Day'), true);
  assert.equal(md.includes('Phase C Ops Summary:'), true);

  // Also ensure baseline/Browser-Sweep meta (empty operational flags) renders Study Matrix & Ops headers cleanly without ReferenceError
  const fallbackMd = buildMarkdownReport({ ...agg, meta: { preset: 'study-matrix', designLabel: 'sweep' } });
  assert.equal(fallbackMd.includes('## Rev 3 Study Matrix Summary'), true);
  assert.equal(fallbackMd.includes('**CH 3 Radio:** `annexJ + queue`'), true);
  assert.equal(fallbackMd.includes('**Ground Deps:** `Alpha FIFO`'), true);

  // Exact 0 ft Replay parity through JSON stringify/parse hydration on active rejoin/ground/2-ship scenario
  const replayTarget = smokeRuns.find((r) => (r.metrics.waveStats?.waveCount ?? 0) > 0)?.scenario ?? smokeCampaign[0];
  const until = runMonteCarloUntil(replayTarget, 900, { recordActionsUntilSec: 1200 });
  const roundTrippedSnap = hydrateSnapshotFromJson(
    JSON.parse(JSON.stringify(serializeSnapshotForJson(until.snapshot))),
  );
  const replayBuilt = buildReplaySpec(
    { scenario: { ...replayTarget, sIdx: 0 }, t: 910, cpaT: 920 },
    replayTarget,
  );
  const replaySetup = buildScenarioSetup(replayBuilt.spec);
  const replaySim = createSim(replaySetup, { seed: replayTarget.seed, headless: true });
  applyReplaySnapshotToLive({
    sim: replaySim,
    setup: replaySetup,
    clock: { pause: () => {} },
    replaySetup,
    snapshot: roundTrippedSnap,
    eventMeta: { scenario: replayTarget },
  });
  createReplayActionApplier(replaySim, until.replayActions, roundTrippedSnap).stepTo(1200);

  const liveFinal = until.sim.state().aircraft;
  const replayFinal = replaySim.state().aircraft;
  assert.equal(replayFinal.length, liveFinal.length);
  let maxHorizErrFt = 0;
  let maxVertErrFt = 0;
  for (const a of liveFinal) {
    const b = replayFinal.find((x) => x.id === a.id);
    assert.ok(b, `Replay missing aircraft ${a.id}`);
    maxHorizErrFt = Math.max(maxHorizErrFt, Math.hypot(a.x - b.x, a.y - b.y));
    maxVertErrFt = Math.max(maxVertErrFt, Math.abs(a.alt - b.alt));
  }
  assert.ok(maxHorizErrFt < 0.01 && maxVertErrFt < 0.01, `Expected 0 ft Replay parity (got ${maxHorizErrFt} ft / ${maxVertErrFt} ft)`);
});
