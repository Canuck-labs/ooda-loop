// Checks: 10 Mile Lake arrival wave opt-in modes (off/realistic/surge), post-warmup bunched wave counts & fleet ceilings, warmup isolation, composition with Alpha groundDepartures + realistic PFL, delta pairing isolation across all 6 computeDeltaSlice presets + studyMatrix, and 0 ft Replay parity across staggered spawns and JSON snapshot round-trip.
// Serves: Traffic Pattern Sim Phase C Slice 5a (TR-267: 10 Mile Lake Arrival Wave Bunching).
// Expected values: Realistic waves every 8-10 min (2-3 ships, est.) and Surge every 5-6 min (3-4 ships, est.) staggered 15-25 s (est.), 0 spawnFailures & 0 collisions, Surge produces more wave arrivals than Realistic, 0 waves when horizon precedes first post-warmup wave, and 0 ft Replay drift.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createSim } from '../../../src/modules/traffic/sim.js';
import {
  ARRIVAL_WAVE_MODES,
  normalizeArrivalWaves,
  buildSingleScenarioSpec,
  runMonteCarloScenario,
  runMonteCarloUntil,
} from '../../../src/modules/traffic/monte-carlo.js';
import { aggregateCampaign } from '../../../src/modules/traffic/hotspot-aggregate.js';
import {
  validateAndNormalizeDataset,
  summarizeDatasetMeta,
  computeDeltaSlice,
} from '../../../src/modules/traffic/hotspot-worker.js';
import {
  buildReplaySpec,
  createReplayActionApplier,
  hydrateSnapshotFromJson,
  serializeSnapshotForJson,
} from '../../../src/modules/traffic/hotspot-replay.js';

test('10 Mile Lake arrival waves preserve ceilings, compose with ops flags, isolate deltas, and replay to 0 ft (TR-267)', () => {
  assert.deepEqual(ARRIVAL_WAVE_MODES, ['off', 'realistic', 'surge']);
  assert.equal(normalizeArrivalWaves(undefined), 'off');
  assert.equal(normalizeArrivalWaves('invalid_mode'), 'off');
  assert.equal(normalizeArrivalWaves(' REALISTIC '), 'realistic');
  assert.equal(normalizeArrivalWaves('surge'), 'surge');

  const baseOpts = {
    harvards: 6,
    grobs: 4,
    // Rejoin Surge regime (35% full-stop turnover) feeds enough replacement arrivals to distinguish 3-4 ship surge waves from 2-3 ship realistic waves.
    regime: 'rejoin_surge',
    windBucket: 'hw_10',
    windFromMagDeg: 289,
    windKt: 10,
    durationSec: 1800,
    warmupSec: 120,
    seed: 72671,
  };
  const specOff = buildSingleScenarioSpec(baseOpts);
  const specRealistic = buildSingleScenarioSpec({ ...baseOpts, arrivalWaves: 'realistic' });
  const specSurge = buildSingleScenarioSpec({ ...baseOpts, arrivalWaves: 'surge' });

  assert.equal(specOff.arrivalWaves, 'off');
  assert.equal(specOff.scenarioId.includes('_waves_'), false);
  assert.equal(specRealistic.arrivalWaves, 'realistic');
  assert.ok(specRealistic.scenarioId.includes('_waves_realistic'));
  assert.equal(specSurge.arrivalWaves, 'surge');
  assert.ok(specSurge.scenarioId.includes('_waves_surge'));

  const resOff = runMonteCarloScenario(specOff, { headless: true });
  const resRealistic = runMonteCarloScenario(specRealistic, { headless: true });
  const resSurge = runMonteCarloScenario(specSurge, { headless: true });

  assert.equal(resOff.scenario.arrivalWaves, 'off');
  assert.equal(resOff.metrics.waveStats?.waveCount ?? 0, 0);
  assert.equal(resOff.metrics.waveStats?.waveAircraftCount ?? 0, 0);

  for (const [label, res] of [['realistic', resRealistic], ['surge', resSurge]]) {
    const ws = res.metrics.waveStats;
    assert.ok(ws && ws.waveCount > 0, `${label} launches >= 1 post-warmup bunched arrival wave`);
    assert.ok(ws.waveAircraftCount >= 2 * ws.waveCount, `${label} every counted wave contains >= 2 ships`);
    assert.equal((res.metrics.spawnFailures?.harvard ?? 0) + (res.metrics.spawnFailures?.grob ?? 0), 0, `${label} 0 spawnFailures`);
    assert.equal(res.metrics.collisions ?? 0, 0, `${label} 0 collisions`);
    assert.ok(res.metrics.realizedH <= 6.1 && res.metrics.realizedG <= 4.1, `${label} respects target fleet ceiling`);
  }
  assert.ok(
    resSurge.metrics.waveStats.waveAircraftCount > resRealistic.metrics.waveStats.waveAircraftCount,
    'surge mode launches more bunched arrival aircraft than realistic mode over matched 30-min horizon',
  );

  // Warmup isolation: short horizon ending before first post-warmup wave interval (minInterWaveSec = 360 s) produces 0 waves.
  const resWarmupOnly = runMonteCarloScenario({ ...specRealistic, warmupSec: 300, durationSec: 120 }, { headless: true });
  assert.equal(resWarmupOnly.metrics.waveStats?.waveCount ?? 0, 0, 'zero post-warmup waves yields waveCount === 0');
  assert.equal(resWarmupOnly.metrics.waveStats?.waveAircraftCount ?? 0, 0);

  // Composition with Alpha groundDepartures: true and pflMode: 'realistic'.
  const specComposed = buildSingleScenarioSpec({
    ...baseOpts,
    seed: 72672,
    annexJRadio: true,
    groundDepartures: true,
    pflMode: 'realistic',
    arrivalWaves: 'realistic',
  });
  const resComp = runMonteCarloScenario(specComposed, { headless: true });
  assert.ok((resComp.metrics.waveStats?.waveCount ?? 0) > 0, 'composed scenario launches 10 Mile Lake waves');
  assert.ok((resComp.metrics.groundStats?.groundDepartureCount ?? 0) > 0, 'composed scenario launches Alpha departures');
  assert.ok((resComp.metrics.pflStats?.pflCount ?? 0) > 0, 'composed scenario runs Area/Pattern PFLs');
  assert.equal((resComp.metrics.spawnFailures?.harvard ?? 0) + (resComp.metrics.spawnFailures?.grob ?? 0), 0);
  assert.equal(resComp.metrics.collisions ?? 0, 0);
  assert.ok(resComp.metrics.realizedH <= 6.1 && resComp.metrics.realizedG <= 4.1);

  // Aggregation + worker normalization + studyMatrix + 6-preset delta isolation.
  const aggOff = aggregateCampaign([resOff], { designLabel: 'off' });
  const aggReal = aggregateCampaign([resRealistic], { designLabel: 'realistic' });
  assert.equal(aggOff.summary.byTrack.single?.waveStats, undefined);
  assert.ok((aggReal.summary.byTrack.single?.waveStats?.waveCount ?? 0) > 0);

  const dsOff = validateAndNormalizeDataset(aggOff, 'off.json');
  const dsReal = validateAndNormalizeDataset(aggReal, 'realistic.json');
  const dsSurge = validateAndNormalizeDataset(aggregateCampaign([resSurge], { designLabel: 'surge' }), 'surge.json');
  assert.deepEqual(summarizeDatasetMeta(dsReal, 'realistic.json').facets.arrivalWavesModes, ['realistic']);
  assert.deepEqual(summarizeDatasetMeta(dsSurge, 'surge.json').facets.arrivalWavesModes, ['surge']);

  // Design B - A pairs matched seeds across differing arrivalWaves modes while carrying wave KPIs on each side.
  const shelfDelta = computeDeltaSlice(dsReal, dsOff, {}, 'design_b_minus_a');
  assert.equal(shelfDelta.pairedSeeds, 1, 'Design B - A CRN-pairs realistic vs off across Shelf runs');
  assert.ok(shelfDelta.sliceA.waveCount > 0 && shelfDelta.sliceB.waveCount === 0);

  // Overlapping wave modes in Design B - A (both realistic & surge present on both sides) never collapse CRN keys.
  const dsMultiA = validateAndNormalizeDataset(aggregateCampaign([
    { ...resRealistic, scenario: { ...resRealistic.scenario, repeatIdx: 0 } },
    { ...resSurge, scenario: { ...resSurge.scenario, repeatIdx: 0 } },
  ], { designLabel: 'multiA' }), 'multiA.json');
  const dsMultiB = validateAndNormalizeDataset(aggregateCampaign([
    { ...resRealistic, scenario: { ...resRealistic.scenario, repeatIdx: 0 } },
    { ...resSurge, scenario: { ...resSurge.scenario, repeatIdx: 0 } },
  ], { designLabel: 'multiB' }), 'multiB.json');
  const multiDelta = computeDeltaSlice(dsMultiA, dsMultiB, {}, 'design_b_minus_a');
  assert.equal(multiDelta.pairedSeeds, 2, 'Design B - A keeps distinct CRN pairs for realistic and surge');

  // Within-dataset presets (tower_on_minus_off, rxw_minus_hw, lxw_minus_hw, error_on_minus_off, mixed_minus_harvard_only) never cross-pair mismatched wave modes, and studyMatrix respects arrivalWaves pairing.
  const mkVar = (base, patch) => ({
    ...base,
    scenario: { ...base.scenario, seed: 72671, repeatIdx: 0, ...patch },
  });
  const mixedWaveDs = validateAndNormalizeDataset(
    aggregateCampaign([
      mkVar(resRealistic, { track: 'study_tower_on', towerMode: 'on', proceduresOnly: false, windBucket: 'rxw_25', errorProfile: 'student', grobs: 4, harvards: 6 }),
      mkVar(resOff, { track: 'study_tower_off', towerMode: 'off', proceduresOnly: true, windBucket: 'hw_10', errorProfile: 'none', grobs: 0, harvards: 6 }),
      mkVar(resSurge, { track: 'study_tower_on', towerMode: 'on', proceduresOnly: false, windBucket: 'lxw_25', errorProfile: 'none', grobs: 4, harvards: 6 }),
    ], { designLabel: 'mixed_waves' }),
    'mixed_waves.json',
  );
  assert.equal(computeDeltaSlice(mixedWaveDs, null, {}, 'tower_on_minus_off').pairedSeeds, 0);
  assert.equal(computeDeltaSlice(mixedWaveDs, null, {}, 'rxw_minus_hw').pairedSeeds, 0);
  assert.equal(computeDeltaSlice(mixedWaveDs, null, {}, 'lxw_minus_hw').pairedSeeds, 0);
  assert.equal(computeDeltaSlice(mixedWaveDs, null, {}, 'error_on_minus_off').pairedSeeds, 0);
  assert.equal(computeDeltaSlice(mixedWaveDs, null, {}, 'mixed_minus_harvard_only').pairedSeeds, 0);

  const studyMismatch = aggregateCampaign([
    mkVar(resRealistic, { track: 'study_tower_on', towerMode: 'on', proceduresOnly: false }),
    mkVar(resOff, { track: 'study_tower_off', towerMode: 'off', proceduresOnly: true }),
  ], { designLabel: 'study_mismatch' });
  assert.deepEqual([...studyMismatch.studyMatrix.arrivalWavesModes].sort(), ['off', 'realistic']);
  assert.equal(studyMismatch.studyMatrix.comparisons.towerOnMinusOff.overall.pairedSeeds, 0);

  // Exact 0 ft horizontal & vertical Replay parity across staggered wave launches and JSON snapshot round-trip.
  const cutA = runMonteCarloUntil(specRealistic, 900, { recordActionsUntilSec: 1800 });
  const cutB = runMonteCarloUntil(specRealistic, 1800);
  const staggeredWaveSpawns = cutA.replayActions.filter((a) => Array.isArray(a.spawns) && a.spawns.some((s) => (s.delaySec ?? 0) > 0));
  assert.ok(staggeredWaveSpawns.length > 0, 'recordActionsUntilSec captures sub-chunk staggered wave delaySec > 0 spawns');

  const jsonSnap = serializeSnapshotForJson(cutA.snapshot);
  assert.equal(jsonSnap.arrivalWaves, 'realistic');
  const hydratedSnap = hydrateSnapshotFromJson(jsonSnap);
  assert.equal(hydratedSnap?.arrivalWaves, 'realistic');

  const replaySpecOut = buildReplaySpec({ scenario: resRealistic.scenario, tTriggerSec: 1620 }, resRealistic.scenario);
  assert.equal(replaySpecOut.spec.arrivalWaves, 'realistic');

  const simReplay = createSim(cutA.setup, { seed: specRealistic.seed, headless: true });
  simReplay.restore(hydratedSnap);
  const applier = createReplayActionApplier(simReplay, cutA.replayActions, hydratedSnap);
  applier.stepTo(1800);

  const fwdList = cutB.sim.state().aircraft.filter((a) => a.active);
  const repList = simReplay.state().aircraft.filter((a) => a.active);
  assert.equal(repList.length, fwdList.length, 'replay active fleet count matches forward MC');
  for (const fAc of fwdList) {
    const rAc = repList.find((x) => x.id === fAc.id);
    assert.ok(rAc, `replay includes ${fAc.id}`);
    assert.equal(Math.hypot(rAc.x - fAc.x, rAc.y - fAc.y), 0, `${fAc.id} 0 ft horizontal replay parity`);
    assert.equal(Math.abs((rAc.alt ?? 0) - (fAc.alt ?? 0)), 0, `${fAc.id} 0 ft altitude replay parity`);
  }
});
