// Checks: 4-ship Alpha F2 FIFO queue smooth advance (zero teleports, monotonic spacing, alphaSlotsFree protection), 4-condition Tower release gate (clear 29L, <2,500 ft dep corridor -> LUAW, Low-Key PFL hold, >=2.0 NM final hold, proceduresOnly), flat rewind-safe sim.groundStats(), opt-in Monte Carlo groundDepartures: true turnover + alphaSpawns[] 0 ft Replay parity, and 6-whitelist/delta separation.
// Serves: Traffic Pattern Sim Phase C Slice 4b (TR-266: Hold-Short Alpha FIFO Queue, Tower Release Gate, & Ground Departures).
// Expected values: F2 queue spacing 120 ft (est.) at ~14 kt advance (12-15 kt est.), 2.0 NM final & <2,500 ft / Low-Key PFL gates, 0 ft Monte Carlo replay drift, and default groundDepartures=false unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import {
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  HOLD_ALPHA_SPACING_FT,
  HOLD_ALPHA_MAX_QUEUE,
  runwayFrameFt,
  magneticToTrue,
} from '../../../src/modules/traffic/airfield.js';
import { FT_PER_NM } from '../../../src/core/units.js';
import {
  buildSingleScenarioSpec,
  buildStudyMatrixCampaign,
  runMonteCarloScenario,
  runMonteCarloUntil,
} from '../../../src/modules/traffic/monte-carlo.js';
import { aggregateCampaign } from '../../../src/modules/traffic/hotspot-aggregate.js';
import { validateAndNormalizeDataset, computeDeltaSlice } from '../../../src/modules/traffic/hotspot-worker.js';
import {
  buildReplaySpec,
  createReplayActionApplier,
  hydrateSnapshotFromJson,
  serializeSnapshotForJson,
} from '../../../src/modules/traffic/hotspot-replay.js';

const BASE_PROFILE = BUILT_IN[0].profile;

function makeSetup(aircraft = [], extra = {}) {
  return {
    name: 'Hold-Short Alpha FIFO Test',
    anchor: structuredClone(BASE_PROFILE.anchor),
    routes: structuredClone(BASE_PROFILE.routes),
    aircraft,
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    conflictLimits: { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 },
    stackedLimits: { latFt: 1500, vertFt: 600 },
    windFromDeg: magneticToTrue(289),
    windKt: 10,
    deconflict: true,
    randomize: false,
    annexJRadio: true,
    ...extra,
  };
}

test('Hold-Short Alpha FIFO queue advance, Tower release gate, rewind groundStats, & MC replay parity (TR-266)', () => {
  assert.equal(HOLD_ALPHA_MAX_QUEUE, 4);
  assert.equal(HOLD_ALPHA_SPACING_FT, 120);

  // 1. 4-ship FIFO smooth advance along F2 connector, LUAW behind preceding <2,500 ft departure, & zero teleports.
  const sim = createSim(makeSetup([], { annexJRadio: true, windKt: 10 }), { seed: 266, headless: true });
  assert.equal(sim.alphaSlotsFree(), HOLD_ALPHA_MAX_QUEUE);
  assert.deepEqual(sim.groundStats(), {
    groundDepartureCount: 0,
    holdShortWaitSumSec: 0,
    holdShortWaitSamples: 0,
    holdShortMeanWaitSec: 0,
    holdShortMaxWaitSec: 0,
    lineUpWaitCount: 0,
  });
  // When no ground departures have occurred, snapshot omits groundStatsState to preserve baseline SHA-1 parity.
  assert.equal('groundStatsState' in sim.snapshot(), false);

  const ids = ['ALP1', 'ALP2', 'ALP3', 'ALP4'];
  for (let i = 0; i < ids.length; i++) {
    const type = i === 3 ? 'CT-102B' : 'CT-156';
    const spawned = sim.spawnAtAlpha({ id: ids[i], type });
    assert.ok(spawned, `spawns ${ids[i]} at Alpha`);
  }
  assert.equal(sim.alphaSlotsFree(), 0, '4-ship Alpha queue leaves 0 free slots');
  assert.throws(() => sim.spawnAtAlpha({ id: 'ALP5', type: 'CT-156' }), /queue is full/i, '5th Alpha spawn throws while queue full');

  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const ux = (DEPARTURE_END_29L.x - THRESHOLD_29L.x) / rwyLen;
  const uy = (DEPARTURE_END_29L.y - THRESHOLD_29L.y) / rwyLen;
  const distFromCenterline = (ac) => Math.abs(runwayFrameFt(ac.x, ac.y, THRESHOLD_29L, ux, uy).acrossFt);

  const prevHoldPos = new Map();
  const liftoffOrder = [];
  let sawAdvance = false;
  let sawSlotProtection = false;
  let midAdvanceSnap = null;
  let midAdvanceT = null;
  let simMidEndStats = null;
  let simMidEndState = null;

  for (let step = 1; step <= 4000; step++) {
    const t = step * 0.05;
    sim.stepTo(t);
    const st = sim.state();

    const holdShips = [];
    for (const ac of st.aircraft) {
      if (!ids.includes(ac.id)) continue;
      if (ac.groundStage === 'hold_short') {
        holdShips.push(ac);
        const prev = prevHoldPos.get(ac.id);
        if (prev) {
          const stepDistFt = Math.hypot(ac.x - prev.x, ac.y - prev.y);
          // Advancing taxi speed ~14 kt (12-15 kt est.) -> <= ~1.5 ft per 0.05 s tick; reject teleports.
          assert.ok(stepDistFt <= 2.5, `${ac.id} smooth F2 taxi step ${stepDistFt.toFixed(2)} ft (no teleport)`);
        }
        prevHoldPos.set(ac.id, { x: ac.x, y: ac.y });
        if (ac.groundAdvancing) sawAdvance = true;
      } else {
        prevHoldPos.delete(ac.id);
      }
      if (ac.phase === 'climb' || ac.phase === 'climb_out' || ac.phase === 'upwind') {
        if (!liftoffOrder.includes(ac.id)) liftoffOrder.push(ac.id);
      }
    }

    // Strict FIFO spatial ordering along F2: earlier-queued ship always strictly closer to 29L than later-queued ship.
    holdShips.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    for (let k = 1; k < holdShips.length; k++) {
      const leadD = distFromCenterline(holdShips[k - 1]);
      const trailD = distFromCenterline(holdShips[k]);
      assert.ok(
        trailD - leadD >= HOLD_ALPHA_SPACING_FT - 2,
        `FIFO spacing preserved (${holdShips[k - 1].id} @ ${leadD.toFixed(0)} ft, ${holdShips[k].id} @ ${trailD.toFixed(0)} ft)`,
      );
    }

    // Spawn-slot protection while slot 0->1 advances and tail slots free up:
    if (sawAdvance && !sawSlotProtection && sim.alphaSlotsFree() > 0 && holdShips.length >= 2) {
      sawSlotProtection = true;
      const tailFreeSlots = sim.alphaSlotsFree();
      assert.ok(tailFreeSlots >= 1 && tailFreeSlots < HOLD_ALPHA_MAX_QUEUE);
      const aheadSlot = holdShips[holdShips.length - 1].groundSlot;
      assert.ok(aheadSlot >= 0 && aheadSlot < HOLD_ALPHA_MAX_QUEUE);
    }

    if (!midAdvanceSnap && sawAdvance && st.aircraft.some((a) => a.groundAdvancing)) {
      midAdvanceSnap = sim.snapshot();
      midAdvanceT = t;
      assert.ok('groundStatsState' in midAdvanceSnap, 'non-zero groundStatsState persisted in snapshot');
    }
    if (midAdvanceT !== null && !simMidEndStats && t >= midAdvanceT + 15 - 1e-6) {
      simMidEndStats = sim.groundStats();
      simMidEndState = st.aircraft.filter((a) => ids.includes(a.id)).map((a) => [a.id, a.x, a.y, a.groundSlot]);
    }
    if (liftoffOrder.length === ids.length && holdShips.length === 0 && simMidEndStats) break;
  }

  assert.equal(sawAdvance, true, 'trailing F2 aircraft smoothly advanced when slot ahead opened');
  assert.equal(sawSlotProtection, true, 'alphaSlotsFree stayed consistent during advance');
  assert.deepEqual(liftoffOrder, ids, 'strict FIFO liftoff sequence A1 -> A2 -> A3 -> A4');
  const stats = sim.groundStats();
  assert.equal(stats.groundDepartureCount, 4);
  assert.equal(stats.holdShortWaitSamples, 4);
  assert.ok(stats.holdShortMeanWaitSec > 0 && stats.holdShortMaxWaitSec >= stats.holdShortMeanWaitSec);
  assert.ok(stats.lineUpWaitCount >= 1, 'trailing departure entered line_up_wait behind preceding climb-out');
  assert.ok(
    sim.comms().some((c) => /line up and wait RWY 29L$/.test(c.text ?? '')),
    'Annex J emits verbatim line up and wait RWY 29L call',
  );

  // Snapshot / restore rewind determinism for mid-advance queue and groundStats().
  assert.ok(midAdvanceSnap && Number.isFinite(midAdvanceT) && simMidEndStats);
  const simRew = createSim(makeSetup([], { annexJRadio: true, windKt: 10 }), { seed: 266, headless: true });
  simRew.restore(midAdvanceSnap);
  simRew.stepTo(midAdvanceT + 15);
  const rewEndStats = simRew.groundStats();
  const rewEndState = simRew.state().aircraft.filter((a) => ids.includes(a.id)).map((a) => [a.id, a.x, a.y, a.groundSlot]);
  assert.deepEqual(rewEndStats, simMidEndStats, 'sim.groundStats() rewind matches bit-exactly');
  assert.deepEqual(rewEndState, simMidEndState, 'advancing Alpha queue positions & groundSlot rewind identically');

  // resetGroundMaxWait() clears peak wait cleanly without erasing historical totals.
  sim.resetGroundMaxWait();
  assert.equal(sim.groundStats().holdShortMaxWaitSec, 0);
  assert.equal(sim.groundStats().groundDepartureCount, 4);

  // Reserved delayed slot guard: an active ship at slot 2 never advances through a delayed slot 1 reservation.
  const simRes = createSim(makeSetup([], { annexJRadio: true }), { seed: 271, headless: true });
  simRes.spawnAtAlpha({ id: 'RES1', type: 'CT-156', slotIdx: 1, delaySec: 20 });
  simRes.spawnAtAlpha({ id: 'ACT2', type: 'CT-156', slotIdx: 2, delaySec: 0 });
  for (let s = 1; s <= 100; s++) simRes.stepTo(s * 0.05);
  const act2 = simRes.state().aircraft.find((a) => a.id === 'ACT2');
  assert.equal(act2?.groundStage, 'hold_short');
  assert.equal(act2?.groundSlot, 2, 'active slot 2 holds behind delayed slot 1 reservation');

  // 2. Tower Release Gate: Low-Key PFL blocker, <2.0 NM final blocker, prompt LUAW exit under approaching arrival, & proceduresOnly silence.
  const simPfl = createSim(makeSetup([], { annexJRadio: true }), { seed: 267, headless: true });
  simPfl.spawnAtAlpha({ id: 'ALP-PFL', type: 'CT-156' });
  simPfl.spawnPflFromArea({ id: 'PFL-LOW', radialDeg: 109, distNm: 1.5, altFt: 3500 });
  for (let s = 1; s <= 200; s++) simPfl.stepTo(s * 0.05);
  const alpPflAfter = simPfl.state().aircraft.find((a) => a.id === 'ALP-PFL');
  assert.equal(alpPflAfter.groundStage, 'hold_short', 'Low-Key/<=3,900 ft PFL holds Alpha aircraft short (no LUAW or roll)');

  const simFinal = createSim(
    makeSetup([{ id: 'ARR-SI', type: 'CT-102B', routeId: 'ENT2', startIndex: 0, startsAtSec: 0, backFt: 9500, intent: 'full_stop' }], { annexJRadio: true }),
    { seed: 268, headless: true },
  );
  simFinal.spawnAtAlpha({ id: 'ALP-FIN', type: 'CT-156' });
  let blockedWhileFinalClose = false;
  let departedAfterClear = false;
  for (let s = 1; s <= 4000; s++) {
    simFinal.stepTo(s * 0.05);
    const st = simFinal.state();
    const arr = st.aircraft.find((a) => a.id === 'ARR-SI');
    const alp = st.aircraft.find((a) => a.id === 'ALP-FIN');
    if (arr && (arr.phase === 'straight_in' || arr.phase === 'final')) {
      const dTh = Math.hypot(arr.x - THRESHOLD_29L.x, arr.y - THRESHOLD_29L.y);
      if (dTh < 2.0 * FT_PER_NM && dTh > 500) {
        assert.equal(alp?.groundStage, 'hold_short', 'arriving final < 2.0 NM blocks BOTH cleared takeoff and LUAW');
        blockedWhileFinalClose = true;
      }
    }
    if (arr && (arr.phase === 'flare' || arr.phase === 'rollout')) {
      assert.equal(alp?.groundStage, 'hold_short', 'arriving flare/rollout holds Alpha short');
    }
    if (alp && (alp.phase === 'climb' || alp.phase === 'climb_out' || alp.phase === 'upwind')) {
      departedAfterClear = true;
      break;
    }
  }
  assert.equal(blockedWhileFinalClose, true);
  assert.equal(departedAfterClear, true, 'Alpha ship releases after < 2.0 NM arrival clears');

  const simProc = createSim(makeSetup([], { annexJRadio: true, proceduresOnly: true }), { seed: 269, headless: true });
  simProc.spawnAtAlpha({ id: 'ALP-PROC', type: 'CT-156' });
  for (let s = 1; s <= 700; s++) simProc.stepTo(s * 0.05);
  assert.equal(simProc.comms().some((c) => c.role === 'tower'), false, 'proceduresOnly emits zero Tower replies');
  assert.equal(simProc.groundStats().groundDepartureCount, 1);

  // Prompt line_up_wait clearance under approaching arrival (< 2.0 NM, >= 0.5 NM): aircraft ALREADY on 29L clears expeditiously rather than freezing motionless.
  const simLuaw = createSim(makeSetup([], { annexJRadio: true, windKt: 10 }), { seed: 272, headless: true });
  simLuaw.spawnAtAlpha({ id: 'ALP-L1', type: 'CT-156', slotIdx: 0 });
  simLuaw.spawnAtAlpha({ id: 'ALP-L2', type: 'CT-156', slotIdx: 1 });
  let luawStartT = null;
  let luawEndT = null;
  let spawnedApproacher = false;
  let l2LiftedOff = false;
  for (let s = 1; s <= 1800; s++) {
    const t = s * 0.05;
    simLuaw.stepTo(t);
    const l2 = simLuaw.state().aircraft.find((a) => a.id === 'ALP-L2');
    if (l2?.groundStage === 'line_up_wait' && luawStartT === null) {
      luawStartT = t;
      if (!spawnedApproacher) {
        spawnedApproacher = true;
        // Spawn an arrival inside 2.0 NM (well outside < 0.5 NM) while ALP-L2 is already sitting on 29L in line_up_wait.
        simLuaw.spawn({ id: 'ARR-APP', type: 'CT-102B', routeId: 'ENT2', startPoint: 1, backFt: 8500, intent: 'full_stop' });
      }
    }
    if (luawStartT !== null && l2?.groundStage !== 'line_up_wait' && luawEndT === null) luawEndT = t;
    if (l2 && (l2.phase === 'climb' || l2.phase === 'climb_out' || l2.phase === 'upwind')) {
      l2LiftedOff = true;
      break;
    }
  }
  assert.ok(spawnedApproacher && luawStartT !== null && luawEndT !== null, 'ALP-L2 entered and cleared line_up_wait');
  assert.ok(luawEndT - luawStartT < 35, `line_up_wait cleared promptly (${(luawEndT - luawStartT).toFixed(1)}s < 35s)`);
  assert.equal(l2LiftedOff, true, 'ALP-L2 lifted off ahead of approaching arrival');

  // 3. Opt-in Monte Carlo groundDepartures: false default vs true turnover + alphaSpawns[] Replay parity & 6-whitelist pairing.
  const specOff = buildSingleScenarioSpec({
    harvards: 6,
    grobs: 4,
    windBucket: 'hw_10',
    windFromMagDeg: 289,
    windKt: 10,
    durationSec: 180,
    warmupSec: 60,
    seed: 71002,
    annexJRadio: true,
  });
  assert.equal(specOff.groundDepartures, false);
  assert.equal(specOff.scenarioId.includes('_gdep'), false);
  const studyOff = buildStudyMatrixCampaign({ harvards: [4], grobs: [2], studyWinds: ['hw_10'], hours: 1, includeErrorArm: false });
  assert.ok(studyOff.every((s) => s.groundDepartures === false && !s.scenarioId.includes('_gdep')));

  const specOn = buildSingleScenarioSpec({
    harvards: 6,
    grobs: 4,
    windBucket: 'hw_10',
    windFromMagDeg: 289,
    windKt: 10,
    durationSec: 1200,
    warmupSec: 60,
    seed: 71002,
    annexJRadio: true,
    groundDepartures: true,
  });
  assert.equal(specOn.groundDepartures, true);
  assert.ok(specOn.scenarioId.includes('_gdep'));

  const resOff = runMonteCarloScenario(specOff, { headless: true });
  const resOn = runMonteCarloScenario(specOn, { headless: true });
  const resWarmupOnly = runMonteCarloScenario({ ...specOn, durationSec: 120, warmupSec: 60 }, { headless: true });
  assert.equal(resWarmupOnly.metrics.groundStats.holdShortWaitSamples, 0);
  assert.equal(resWarmupOnly.metrics.groundStats.holdShortMaxWaitSec, 0, 'zero post-warmup hold waits yields holdShortMaxWaitSec === 0');
  assert.equal(resOff.scenario.groundDepartures, false);
  assert.equal(resOff.metrics.groundStats.groundDepartureCount, 0);
  assert.equal(resOn.scenario.groundDepartures, true);
  assert.ok(resOn.metrics.groundStats.groundDepartureCount > 0, 'groundDepartures: true produces Alpha turnover departures');
  assert.ok(resOn.metrics.groundStats.holdShortMaxWaitSec >= resOn.metrics.groundStats.holdShortMeanWaitSec);
  assert.ok(resOn.metrics.realizedH <= 6.1 && resOn.metrics.realizedG <= 4.1, 'activeRoster ground count prevents fleet over-spawning');

  // Verify aggregate + worker normalization + paired delta never cross-pair groundDepartures true vs false.
  const aggOff = aggregateCampaign([resOff], { designLabel: 'off' });
  const aggOn = aggregateCampaign([resOn], { designLabel: 'on' });
  assert.ok((aggOn.summary.byTrack.single?.groundStats?.groundDepartureCount ?? 0) > 0);
  assert.equal(aggOff.summary.byTrack.single?.groundStats, undefined);
  const dsOff = validateAndNormalizeDataset(aggOff, 'off.json');
  const dsOn = validateAndNormalizeDataset(aggOn, 'on.json');
  const shelfDelta = computeDeltaSlice(dsOn, dsOff, {}, 'design_b_minus_a');
  assert.equal(shelfDelta.pairedSeeds, 1, 'Design B - A CRN-pairs groundDepartures: true vs false across Shelf runs');
  const mixedGdepDs = validateAndNormalizeDataset(
    aggregateCampaign([
      { ...resOn, scenario: { ...resOn.scenario, track: 'study_tower_on', towerMode: 'on', proceduresOnly: false, seed: 71002, repeatIdx: 0 } },
      { ...resOff, scenario: { ...resOff.scenario, track: 'study_tower_off', towerMode: 'off', proceduresOnly: true, seed: 71002, repeatIdx: 0 } },
    ], { designLabel: 'mixed' }),
    'mixed.json',
  );
  const crossDelta = computeDeltaSlice(mixedGdepDs, null, {}, 'tower_on_minus_off');
  assert.equal(crossDelta.pairedSeeds, 0, 'within-dataset paired presets never cross-pair groundDepartures true vs false');

  // Replay parity with alphaSpawns[] across JSON snapshot round-trip.
  const cutA = runMonteCarloUntil(specOn, 400, { recordActionsUntilSec: 560 });
  const cutB = runMonteCarloUntil(specOn, 560);
  const alphaActions = cutA.replayActions.filter((a) => Array.isArray(a.alphaSpawns) && a.alphaSpawns.length > 0);
  assert.ok(alphaActions.length > 0, 'recordActionsUntilSec captures alphaSpawns[] actions');

  const jsonSnap = serializeSnapshotForJson(cutA.snapshot);
  const hydratedSnap = hydrateSnapshotFromJson(jsonSnap);
  assert.ok(hydratedSnap, 'JSON snapshot with groundStatsState hydrates cleanly');
  const malformedHydrated = hydrateSnapshotFromJson({ ...jsonSnap, groundStatsState: { holdShortWaitSamples: 1, holdShortMaxWaitSec: -5 } });
  assert.equal(malformedHydrated?.groundStatsState, undefined, 'malformed negative groundStatsState subfield is rejected cleanly');
  const zeroSamplesHydrated = hydrateSnapshotFromJson({ ...jsonSnap, groundStatsState: { groundDepartureCount: 2, holdShortWaitSamples: 0, holdShortWaitSumSec: 42 } });
  assert.equal(zeroSamplesHydrated?.groundStatsState?.holdShortWaitSumSec, 0, 'holdShortWaitSamples === 0 clamps holdShortWaitSumSec to 0');
  const built = buildReplaySpec({ scenario: resOn.scenario, tTriggerSec: 560 }, resOn.scenario);
  assert.equal(built.spec.groundDepartures, true);

  const simReplay = createSim(cutA.setup, { seed: specOn.seed, headless: true });
  simReplay.restore(hydratedSnap);
  const applier = createReplayActionApplier(simReplay, cutA.replayActions, hydratedSnap);
  applier.stepTo(560);

  const fwdList = cutB.sim.state().aircraft.filter((a) => a.active);
  const repList = simReplay.state().aircraft.filter((a) => a.active);
  assert.equal(repList.length, fwdList.length, 'replay active fleet count matches forward MC');
  for (const fAc of fwdList) {
    const rAc = repList.find((x) => x.id === fAc.id);
    assert.ok(rAc, `replay includes ${fAc.id}`);
    assert.equal(Math.hypot(rAc.x - fAc.x, rAc.y - fAc.y), 0, `${fAc.id} 0 ft horizontal replay parity`);
    assert.equal(Math.abs((rAc.alt ?? 0) - (fAc.alt ?? 0)), 0, `${fAc.id} 0 ft altitude replay parity`);
  }
  assert.deepEqual(simReplay.groundStats(), cutB.sim.groundStats(), 'replay groundStats() matches forward MC bit-exactly');
});
