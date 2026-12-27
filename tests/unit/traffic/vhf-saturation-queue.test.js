// Checks: CYMJ CH 3 priority saturation queue (P0-P3), simultaneous-keying & distracted stepped-on garble with deterministic retry backoff, WFO operational consequences (unsequenced Initial fly-through, uncleared non-PFL final go-around with PFL exemption, second area PFL delay outside 5 DME & release, latched Grob straight-in), Slice 3a passive parity, six-whitelist dataset/delta compatibility, and bit-exact rewind.
// Serves: Traffic Pattern Sim Slice 3b (TR-264: Active CH 3 Priority Saturation Queue, WFO Operational Consequences & Six-Whitelist KPI Sync).
// Expected values: WFO:S2.401 para 9 Note 2 (unsequenced Initial fly-through), WFO:S2.403 para 1a (second area PFL delay outside 5 DME), TR-245 (engine-out PFLs never gated on VHF), TR-264 est. constants (0.35 s keying window, 1.5 s garble, 1.0-2.5 s backoff, 200 ft break lead, 1,500 ft final go-around gate), and bit-exact rewind (TR-R21).

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { magneticToTrue } from '../../../src/modules/traffic/airfield.js';
import { aggregateCampaign } from '../../../src/modules/traffic/hotspot-aggregate.js';
import { validateAndNormalizeDataset, computeDeltaSlice } from '../../../src/modules/traffic/hotspot-worker.js';
import { buildSingleScenarioSpec, runMonteCarloScenario } from '../../../src/modules/traffic/monte-carlo.js';
import { serializeSnapshotForJson, hydrateSnapshotFromJson } from '../../../src/modules/traffic/hotspot-replay.js';
import {
  dmeFromThresholdNm,
  VHF_CONTENTION_WINDOW_SEC,
  VHF_STEPPED_ON_GARBLE_SEC,
  VHF_BACKOFF_MIN_SEC,
  VHF_BACKOFF_MAX_SEC,
  VHF_UNSEQ_BREAK_LEAD_FT,
  VHF_UNCLEARED_FINAL_GA_FT,
  formatLandingClearanceFollowupExchange,
  formatPflReleaseExchange,
  formatStraightInBaseExchange,
} from '../../../src/modules/traffic/annex-j-radio.js';

const BASE_PROFILE = BUILT_IN[0].profile;

function makeSetup(aircraft, extra = {}) {
  return {
    name: 'CH 3 Priority Saturation Queue Test',
    anchor: structuredClone(BASE_PROFILE.anchor),
    routes: structuredClone(BASE_PROFILE.routes),
    aircraft,
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    conflictLimits: { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 },
    stackedLimits: { latFt: 1500, vertFt: 600 },
    windFromDeg: magneticToTrue(289),
    windKt: 12,
    deconflict: true,
    randomize: false,
    annexJRadio: true,
    vhfClearanceQueue: true,
    ...extra,
  };
}

test('Active CH 3 saturation queue enforces WFO fly-through/go-around/PFL-delay/latched-SI, preserves PFL exemption, syncs datasets, and rewinds bit-exactly', () => {
  // Verify pure exported constants & phraseology helpers
  assert.equal(VHF_CONTENTION_WINDOW_SEC, 0.35);
  assert.equal(VHF_STEPPED_ON_GARBLE_SEC, 1.5);
  assert.equal(VHF_BACKOFF_MIN_SEC, 1.0);
  assert.equal(VHF_BACKOFF_MAX_SEC, 2.5);
  assert.equal(VHF_UNSEQ_BREAK_LEAD_FT, 200);
  assert.equal(VHF_UNCLEARED_FINAL_GA_FT, 1500);
  const followup = formatLandingClearanceFollowupExchange({ id: 'H1', windFromMagDeg: 289, windKt: 12 });
  assert.equal(followup.parts[0].role, 'tower');
  assert.equal(followup.parts[0].kind, 'tower_landing_clearance');
  assert.equal(formatPflReleaseExchange({ id: 'P2' }).parts[0].text, 'P2, call high key RWY 29L');
  assert.equal(formatStraightInBaseExchange({ id: 'G1', fromDownwind: true }).parts[0].text, 'G1, downwind, straight-in');

  // 1. Slice 3a passive parity (vhfClearanceQueue: false) must produce zero saturation aborts or delays.
  {
    const simOff = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 9, startsAtSec: 0 },
    ], { vhfClearanceQueue: false, annexJRadio: true }), { headless: true, seed: 11 });
    simOff.stepTo(60);
    const rsOff = simOff.radioStats();
    assert.equal(rsOff.unseqFlyThroughs, 0);
    assert.equal(rsOff.unclearedGoArounds, 0);
    assert.equal(rsOff.pflDelays, 0);
  }

  // 2. Simultaneous keying / distracted STEPPED ON garble, queue wait metrics, and auto-activation of annexJRadio when annexJRadio:false.
  {
    const runSteppedCheck = () => {
      const sim = createSim(makeSetup([
        { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
        { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
        { id: 'H3', type: 'CT-156', routeId: 'PAT1', startIndex: 9, startsAtSec: 0 },
        { id: 'H4', type: 'CT-156', routeId: 'PAT1', startIndex: 10, startsAtSec: 0 },
        { id: 'H5', type: 'CT-156', routeId: 'ENT1', startIndex: 0, startsAtSec: 0 },
        { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 8, startsAtSec: 0 },
        { id: 'G2', type: 'CT-102B', routeId: 'ENT2', startIndex: 0, startsAtSec: 0 },
      ], {
        annexJRadio: false, // Must auto-activate via vhfClearanceQueue: true
        vhfClearanceQueue: true,
        pilotProfile: 'phase2_solo',
        oodaPerception: true,
        flyingDeviations: false,
        pilotSeed: 17,
      }), { headless: true, seed: 17 });
      sim.stepTo(75);
      return { stats: sim.radioStats(), comms: sim.comms() };
    };
    const rA = runSteppedCheck();
    const rB = runSteppedCheck();
    assert.deepEqual(rA.stats, rB.stats, 'Same seed must give bit-identical radioStats under active CH 3 queue');
    assert.ok(rA.stats.callCount > 5, 'vhfClearanceQueue alone must auto-activate Annex J radio calls');
    assert.ok(rA.stats.steppedOnCount >= 1, `Busy mixed traffic with P2 distractions must trigger >= 1 STEPPED ON garble (got ${rA.stats.steppedOnCount})`);
    assert.ok(rA.comms.some((c) => c.steppedOn === true), 'commsLog must record steppedOn: true event');
    assert.ok(rA.stats.commsBusyPct > 0 && rA.stats.commsBusyPct <= 100, `commsBusyPct must remain <= 100% (got ${rA.stats.commsBusyPct})`);
    assert.ok(rA.stats.meanQueueWaitSec > 0 && rA.stats.maxQueueWaitSec >= rA.stats.meanQueueWaitSec, 'Queue wait metrics must accumulate on backlog');
  }

  // 3. Unsequenced Initial -> automatic Fly-Through + uncleared non-PFL final go-around + PFL exemption + Tier 1 hotspot logging.
  {
    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 3 },
      { id: 'H3', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 0 },
      { id: 'H4', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 2 },
      { id: 'H5', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 4 },
      { id: 'H6', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 6 },
      { id: 'H7', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 8 },
      { id: 'H8', type: 'CT-156', routeId: 'PAT1', startIndex: 1, startsAtSec: 0 },
      { id: 'H9', type: 'CT-156', routeId: 'PAT1', startIndex: 1, startsAtSec: 4 },
      { id: 'H10', type: 'CT-156', routeId: 'ENT1', startIndex: 0, startsAtSec: 0 },
      { id: 'G1', type: 'CT-102B', routeId: 'ENT2', startIndex: 0, startsAtSec: 0 },
      { id: 'G2', type: 'CT-102B', routeId: 'ENT2', startIndex: 1, startsAtSec: 0 },
      { id: 'G3', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 11, startsAtSec: 0 },
    ], {
      pilotProfile: 'phase2_solo',
      oodaPerception: true,
      flyingDeviations: false,
      pilotSeed: 31,
      randomize: false,
      deconflict: false,
    }), { headless: true, seed: 31, hotSpotLog: log });

    // Queue closed-pattern requests + spawn an area PFL gliding under saturated CH 3 (PFL must NEVER get unclearedGoAround).
    sim.stepTo(0.5);
    sim.command('H8', 'closed_pattern');
    sim.command('H9', 'closed_pattern');
    const pflId = sim.spawnPflFromArea({ distNm: 7.5, radialDeg: 180, id: 'PFL1' });
    assert.ok(pflId);

    sim.stepTo(85);
    const rs = sim.radioStats();
    const events = log.getEvents();
    const hasUnseq = rs.unseqFlyThroughs >= 1;
    const hasUnclear = rs.unclearedGoArounds >= 1;
    assert.ok(hasUnseq || hasUnclear, `Saturated pattern must trigger unseq fly-through or uncleared go-around (unseq=${rs.unseqFlyThroughs}, unclear=${rs.unclearedGoArounds})`);
    const vhfAbortEvents = events.filter((ev) => ev.primaryKind === 'vhf_unseq_fly_through' || ev.primaryKind === 'vhf_uncleared_go_around');
    assert.ok(vhfAbortEvents.length >= 1, 'onVhfAbort must log Tier 1 pilot_abort hotspot event');
    for (const ev of vhfAbortEvents) {
      assert.equal(ev.maxTier, 1);
      assert.equal(ev.tier, 'pilot_abort');
      assert.equal(ev.hasPilotAbort, true);
      assert.equal(ev.cpa, null);
      assert.equal(ev.idA, ev.trigger?.actorId);
      assert.equal(ev.idB, 'CH3_VHF');
      assert.ok(Number.isFinite(ev.trigger?.x) && Number.isFinite(ev.trigger?.y) && Number.isFinite(ev.trigger?.alt));
    }
    const pflAbortEvs = vhfAbortEvents.filter((ev) => ev.trigger?.actorId === pflId);
    assert.equal(pflAbortEvs.length, 0, 'Engine-out / active PFLs must NEVER be forced to go around for VHF clearance');

    // Validate logged VHF abort events survive strict worker dataset validation
    const validated = validateAndNormalizeDataset({
      schemaVersion: 2,
      scenarios: [{
        scenarioId: 'sat_test',
        harvards: 10,
        grobs: 3,
        windBucket: 'hw_10',
        windFromMagDeg: 289,
        windKt: 12,
        durationSec: 85,
        warmupSec: 0,
        annexJRadio: true,
        vhfClearanceQueue: true,
        radioStats: rs,
      }],
      events: vhfAbortEvents.map((ev) => ({ sIdx: 0, ...ev })),
    });
    assert.equal(validated.events.length, vhfAbortEvents.length);
  }

  // 4. Explicit deterministic Unsequenced Initial Fly-Through AND Uncleared Final Go-Around verification:
  {
    // P1 final/90-deg saturation keeps HL unsequenced past Break - 200 ft AND leaves trailing perch aircraft uncleared inside -1,500 ft:
    const logFT = createHotSpotLog({ warmupSec: 0 });
    const simFT = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 1 },
      { id: 'H3', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 2 },
      { id: 'H4', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 3 },
      { id: 'H5', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 4 },
      { id: 'H6', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 5 },
      { id: 'H7', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 6 },
      { id: 'H8', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 7 },
      { id: 'H9', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 8 },
      { id: 'H10', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 9 },
      { id: 'GL', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 5, startsAtSec: 16 },
      { id: 'HL', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 18 },
    ], {
      pilotProfile: 'ideal',
      oodaPerception: false,
      flyingDeviations: false,
      deconflict: false,
    }), { headless: true, seed: 5, hotSpotLog: logFT });
    simFT.stepTo(80);
    const rsFT = simFT.radioStats();
    assert.ok(rsFT.unseqFlyThroughs >= 1, `Expected unseqFlyThroughs >= 1 under P1 saturation starvation (got ${rsFT.unseqFlyThroughs})`);
    assert.ok(rsFT.unclearedGoArounds >= 1, `Expected unclearedGoArounds >= 1 when perch clearances saturate CH 3 before -1,500 ft (got ${rsFT.unclearedGoArounds})`);
    const evFT = logFT.getEvents();
    assert.ok(evFT.some((ev) => ev.primaryKind === 'vhf_unseq_fly_through'), 'Must log vhf_unseq_fly_through Tier 1 abort');
    assert.ok(evFT.some((ev) => ev.primaryKind === 'vhf_uncleared_go_around'), 'Must log vhf_uncleared_go_around Tier 1 abort');
  }

  // 5. Second Area PFL delay outside 5 DME -> hold safely -> release once P1 passes High Key (WFO:S2.403 para 1a).
  {
    const simPfl = createSim(makeSetup([], { deconflict: true }), { headless: true, seed: 7 });
    const p1 = simPfl.spawnPflFromArea({ distNm: 4.2, radialDeg: 180, id: 'P1' });
    const p2 = simPfl.spawnPflFromArea({ distNm: 7.6, radialDeg: 210, id: 'P2' });
    assert.ok(p1 && p2);

    let sawDelayCall = false;
    let sawReleaseCall = false;
    let sawInboundAfterRelease = false;
    let delayedMinDme = Infinity;
    let minAltDuringDelay = Infinity;
    for (let s = 1; s <= 250; s += 1) {
      simPfl.stepTo(s);
      const st = simPfl.state();
      const a2 = st.aircraft.find((x) => x.id === 'P2');
      const snapA2 = simPfl.snapshot().aircraft.find((x) => x.id === 'P2');
      const dme2 = a2 ? dmeFromThresholdNm(a2.x, a2.y) : NaN;
      if (snapA2?.radio?.pflDelayed) {
        delayedMinDme = Math.min(delayedMinDme, dme2);
        minAltDuringDelay = Math.min(minAltDuringDelay, a2.alt);
        assert.ok(Number.isFinite(a2.x) && Number.isFinite(a2.y) && Number.isFinite(a2.alt), 'Delayed PFL position/alt must stay finite');
      } else if (sawReleaseCall && Number.isFinite(dme2) && dme2 < 5.0) {
        sawInboundAfterRelease = true;
      }
      for (const c of simPfl.comms()) {
        if (c.kind === 'tower_pfl_delay' && c.text.includes('P2, delay outside 5')) sawDelayCall = true;
        if (c.kind === 'tower_pfl_release' && c.text.includes('P2, call high key')) sawReleaseCall = true;
      }
      if (sawDelayCall && sawReleaseCall && sawInboundAfterRelease) break;
    }
    assert.equal(sawDelayCall, true, 'Second area PFL approaching 5-8 DME must receive "delay outside 5, one inside"');
    assert.ok(simPfl.radioStats().pflDelays >= 1, 'radioStats().pflDelays must increment when delayed');
    assert.ok(delayedMinDme >= 4.8, `Delayed second PFL must hold safely outside ~5 DME (min=${delayedMinDme.toFixed(2)} NM)`);
    assert.ok(minAltDuringDelay >= 4900, `Delayed practice PFL must not lose altitude below profile while holding (minAlt=${minAltDuringDelay.toFixed(0)} ft)`);
    assert.equal(sawReleaseCall, true, 'Once P1 passes High Key, Tower must emit release exchange for P2');
    assert.equal(sawInboundAfterRelease, true, 'Released P2 must resume glide inbound inside 5 DME cleanly');
  }

  // 6. Latched Grob Straight-In + Monte Carlo / Six-Whitelist Sync + JSON Replay Round-Trip & Bit-Exact Rewind:
  {
    const simSi = createSim(makeSetup([
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 9, startsAtSec: 0 },
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 2 },
      { id: 'H3', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ], { randomize: true, randomizeSharePct: 100 }), { headless: false, seed: 42 });

    let sawSiCall = false;
    let snapAt15 = null;
    for (let s = 1; s <= 75; s++) {
      simSi.stepTo(s);
      if (s === 15) snapAt15 = simSi.snapshot();
      if (simSi.comms().some((c) => c.kind === 'tower_si_base' || c.kind === 'tower_si_refused')) sawSiCall = true;
    }
    assert.equal(sawSiCall, true, 'Latched Grob SI exchange must transmit over CH 3');
    const endRadio = simSi.radioStats();
    const endAc = simSi.state().aircraft.map((a) => ({ id: a.id, x: a.x, y: a.y, alt: a.alt }));
    simSi.seek(15);
    simSi.stepTo(75);
    assert.deepEqual(simSi.radioStats(), endRadio, 'seek(15) -> stepTo(75) must reproduce bit-exact radioStats');
    assert.deepEqual(simSi.state().aircraft.map((a) => ({ id: a.id, x: a.x, y: a.y, alt: a.alt })), endAc, 'Rewind must reproduce bit-exact aircraft states');

    const jsonSnap = serializeSnapshotForJson({ ...snapAt15, annexJRadio: true, vhfClearanceQueue: true });
    const hydSnap = hydrateSnapshotFromJson(jsonSnap);
    assert.equal(hydSnap.vhfClearanceQueue, true);
    assert.equal(hydSnap.annexJRadio, true);

    const specOff = buildSingleScenarioSpec({ harvards: 6, grobs: 3, durationSec: 90, warmupSec: 0, annexJRadio: true, vhfClearanceQueue: false, seed: 42 });
    const specOn = buildSingleScenarioSpec({ harvards: 6, grobs: 3, durationSec: 90, warmupSec: 0, vhfClearanceQueue: true, seed: 42 });
    const specErrOn = buildSingleScenarioSpec({ harvards: 6, grobs: 3, durationSec: 90, warmupSec: 0, pilotProfile: 'phase2_solo', flyingDeviations: true, oodaPerception: true, vhfClearanceQueue: true, seed: 42 });
    assert.ok(specOn.scenarioId.endsWith('_radio_vhfq'), `Expected _radio_vhfq suffix on specOn scenarioId (${specOn.scenarioId})`);
    assert.equal(specOn.annexJRadio, true);
    assert.equal(specOn.vhfClearanceQueue, true);
    assert.ok(!specOff.scenarioId.includes('_vhfq'));

    const resOff = runMonteCarloScenario(specOff);
    const resOn = runMonteCarloScenario(specOn);
    const resErrOn = runMonteCarloScenario(specErrOn);
    const ds = aggregateCampaign([resOff, resOn, resErrOn], { designLabel: 'vhfq_check', preset: 'single' });
    const norm = validateAndNormalizeDataset(ds);
    assert.equal(norm.scenarios[0].vhfClearanceQueue, false);
    assert.equal(norm.scenarios[1].vhfClearanceQueue, true);
    assert.ok(norm.scenarios[1].commsBusyPct > 0);
    const delta = computeDeltaSlice(norm, null, {}, 'error_on_minus_off');
    assert.equal(delta.sliceA.runs, 1, 'error_on_minus_off must pair vhfClearanceQueue:true error arm with vhfClearanceQueue:true control');
    assert.equal(delta.sliceB.runs, 1, 'error_on_minus_off must exclude mismatched vhfClearanceQueue:false control arm');
    const dsOff = validateAndNormalizeDataset(aggregateCampaign([resOff], { designLabel: 'off', preset: 'single' }));
    const dsOn = validateAndNormalizeDataset(aggregateCampaign([resOn], { designLabel: 'on', preset: 'single' }));
    const deltaBvsA = computeDeltaSlice(dsOn, dsOff, {}, 'design_b_minus_a');
    assert.equal(deltaBvsA.pairedSeeds, 1, 'design_b_minus_a must pair vhfQueue ON vs OFF cleanly across runs');
  }

  // 7. Breaking out while pilot_perch is queued purges stale pilot_perch so no "three green" airs after "breaking out":
  {
    const simBo = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 1 },
      { id: 'H3', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 2 },
      { id: 'H4', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 3 },
      { id: 'H5', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 4 },
      { id: 'B1', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 6 },
    ], { deconflict: false, randomize: false }), { headless: true, seed: 9 });

    let breakoutT = null;
    for (let s = 0.5; s <= 40; s += 0.5) {
      simBo.stepTo(s);
      const q = simBo.snapshot().radioState?.radioQueue ?? [];
      if (q.some((item) => item.id?.endsWith('_0') && item.kind === 'pilot_perch' && item.sourceId === 'B1')) {
        breakoutT = simBo.t;
        assert.equal(simBo.command('B1', 'breakout'), true);
        break;
      }
    }
    assert.ok(Number.isFinite(breakoutT), 'B1 must reach queued unstarted pilot_perch under CH 3 saturation');
    const qAfter = simBo.snapshot().radioState?.radioQueue ?? [];
    assert.equal(qAfter.some((item) => item.kind === 'pilot_perch' && item.sourceId === 'B1'), false, 'purgeQueuedExchangesFor must drop queued pilot_perch immediately on breakout');
    simBo.stepTo(breakoutT + 30);
    const b1Comms = simBo.comms().filter((c) => c.speaker === 'B1' && c.t >= breakoutT - 1e-6);
    assert.ok(b1Comms.some((c) => c.kind === 'pilot_breakout' && c.text.includes('breaking out')), 'B1 must transmit breaking out call');
    assert.equal(b1Comms.some((c) => c.kind === 'pilot_perch' || c.text.includes('three green')), false, 'Stale three-green call must NEVER air after breaking out');
  }
});
