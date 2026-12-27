// Checks: Stage 0 6-corner wind/temp flyability gate accepts published CYMJ baseline and restores field temperature, enforces TR-277 20-knob lock / 32 active levers / spacing floor / altitude envelope / Gate A engine-out downwind glide reach / Gate B window-vs-base clearance, rejects physically unflyable patterns, vetted design export round-trips cleanly through designToText/designFromText, and Feasibility-First NSGA-II deterministically ranks feasible over infeasible candidates and selects distinct Pareto finalists.
// Serves: Traffic Pattern Sim Phase 2 Multi-Objective Optimizer (TR-275, TR-277, Spec 4.24).
// Expected values: Published CYMJ baseline passes all 6 corners + Gate A + Gate B (SMM 4.7 para 12 3 deg final, SMM 13.5 para 7 T6A clean glide, AIF 26-02 500 ft pattern stack, WFO AL6.2 2,000 ft final spacing); unflyable candidates fail with pilot-readable reasons; all 4 study configs validate with exact TR-277 active knob counts and passing pilotSeeds; exported Grob/Harvard designs round-trip identically; feasible Pareto candidates outrank infeasible ones and yield distinct finalist roles.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OPTIMIZER_PARAMS,
  LOCKED_NON_ORDERS_KEYS,
  ACTIVE_ORDERS_PARAM_KEYS,
  BASELINE_GENOME,
  STAGE0_CORNERS,
  STAGE0_DEFAULTS,
  validateStudyConfig,
  repairGenome,
  diffFromBaseline,
  genomeToDesignsAndPolicy,
  buildVettedDesignObjects,
  computeDownwindGlideReach,
  evaluateStage0,
  scoreCandidateResults,
  pairedCandidateDelta,
  fastNonDominatedSort,
  crowdingDistance,
  createNsga2Engine,
  selectStage3Finalists,
} from '../../../src/modules/traffic/optimizer-core.js';
import {
  GROB_DESIGNS,
  HARVARD_DESIGNS,
  designToText,
  designFromText,
} from '../../../src/modules/traffic/astra-designs.js';
import {
  STANDARD_FIELD_TEMP_C,
  setFieldTemperature,
  temperatureKey,
} from '../../../src/modules/traffic/weather.js';

test('Published CYMJ baseline passes Stage 0 across all 6 wind/temp corners and restores field temperature', () => {
  assert.equal(STAGE0_CORNERS.length, 6);
  assert.equal(diffFromBaseline(BASELINE_GENOME).length, 0);

  const baselineMat = genomeToDesignsAndPolicy(BASELINE_GENOME, 'Baseline');
  assert.equal(baselineMat.astraDesign, null);
  assert.equal(baselineMat.harvardDesign, null);
  assert.equal(baselineMat.policy, null);

  // Set a distinctive pre-existing field temperature to verify Stage 0 restores it cleanly.
  setFieldTemperature(22.5);
  const keyBefore = temperatureKey();
  try {
    const res = evaluateStage0(BASELINE_GENOME);
    assert.equal(res.ok, true, `Baseline should pass Stage 0 across all 6 corners, got: ${res.reasons.join(' | ')}`);
    assert.equal(res.corners.length, 6);
    for (const corner of res.corners) {
      assert.equal(corner.ok, true, `Corner ${corner.id} failed: ${corner.issues.join('; ')}`);
      assert.ok(corner.grobFinalSec >= STAGE0_DEFAULTS.minStabilizedFinalSec, `Grob final ${corner.grobFinalSec}s too short on ${corner.id}`);
      assert.ok(corner.harvardFinalSec >= STAGE0_DEFAULTS.minStabilizedFinalSec, `Harvard final ${corner.harvardFinalSec}s too short on ${corner.id}`);
    }
    assert.equal(temperatureKey(), keyBefore, 'Stage 0 must restore previous field temperature without leaking corner temp');
  } finally {
    setFieldTemperature(STANDARD_FIELD_TEMP_C);
  }
});

test('Stage 0 rejects physically unflyable patterns with clear pilot-readable reasons', () => {
  // 1. Same-side vertical pattern stack overlap (< 500 ft, AIF 26-02).
  const stackOverlap = evaluateStage0({ ...BASELINE_GENOME, 'astra.patternAltFt': 3250 });
  assert.equal(stackOverlap.ok, false);
  assert.ok(stackOverlap.reasons.some((r) => /stack/i.test(r)), `Expected stack reason, got: ${stackOverlap.reasons.join(' | ')}`);

  // 2. Sub-minimum final window (0.25 NM < 0.50 NM min / < 12 s stabilized final).
  const shortFinal = evaluateStage0({ ...BASELINE_GENOME, 'astra.finalRollOutNm': 0.25 });
  assert.equal(shortFinal.ok, false);
  assert.ok(shortFinal.reasons.some((r) => /window|stabilized final/i.test(r)), `Expected window/final reason, got: ${shortFinal.reasons.join(' | ')}`);

  // 3. Gate A (TR-277): Engine-out downwind glide-to-29L reachability (replaces arbitrary static 3.0 NM downwind cap).
  const grobTooWide = evaluateStage0({ ...BASELINE_GENOME, 'astra.patternDownwindOutFt': 12152 });
  assert.equal(grobTooWide.ok, false);
  assert.ok(grobTooWide.reasons.some((r) => /glide reach/i.test(r)), `Expected glide-reach reason, got: ${grobTooWide.reasons.join(' | ')}`);

  const grobFarOut = evaluateStage0({ ...BASELINE_GENOME, 'astra.patternDownwindOutFt': 25000 });
  assert.equal(grobFarOut.ok, false);
  assert.ok(grobFarOut.reasons.some((r) => /glide reach/i.test(r)), `Expected glide-reach reason, got: ${grobFarOut.reasons.join(' | ')}`);

  // Climbing Grob to 3,500 ft (with Harvard at 4,000 ft) unlocks 2.0 NM downwind cleanly under Gate A.
  const grobHigherGlideOk = evaluateStage0({
    ...BASELINE_GENOME,
    'astra.patternAltFt': 3500,
    'astra.patternDownwindOutFt': 12152,
    'harvard.patternAltFt': 4000,
    'harvard.breakoutAltFt': 5000,
  });
  assert.equal(grobHigherGlideOk.ok, true, `Higher Grob at 3,500 ft should glide from 2.0 NM, got: ${grobHigherGlideOk.reasons.join(' | ')}`);

  // Harvard at 4,500 ft cleanly unlocks 3.5 NM downwind (beyond the old arbitrary static 3.0 NM cap).
  const harvWideGlideOk = evaluateStage0({
    ...BASELINE_GENOME,
    'harvard.patternAltFt': 4500,
    'harvard.breakoutAltFt': 5500,
    'harvard.downwindOutFt': 21266,
  });
  assert.equal(harvWideGlideOk.ok, true, `Harvard at 4,500 ft should glide from 3.5 NM, got: ${harvWideGlideOk.reasons.join(' | ')}`);

  // 4. Spacing floor (WFO AL6.2 >= 2,000 ft) & TR-277 altitude envelope checks.
  const lowSpacing = evaluateStage0({ ...BASELINE_GENOME, 'policy.finalSpacingFt': 1500 });
  assert.equal(lowSpacing.ok, false);
  assert.ok(lowSpacing.reasons.some((r) => /spacing/i.test(r)), `Expected spacing floor reason, got: ${lowSpacing.reasons.join(' | ')}`);

  const lowGrobAlt = evaluateStage0({ ...BASELINE_GENOME, 'astra.patternAltFt': 2800 });
  assert.equal(lowGrobAlt.ok, false);
  assert.ok(lowGrobAlt.reasons.some((r) => /2900|1,000 ft AGL/i.test(r)), `Expected Grob alt floor reason, got: ${lowGrobAlt.reasons.join(' | ')}`);

  const highHarvAlt = evaluateStage0({ ...BASELINE_GENOME, 'harvard.patternAltFt': 4750, 'harvard.breakoutAltFt': 5500 });
  assert.equal(highHarvAlt.ok, false);
  assert.ok(highHarvAlt.reasons.some((r) => /4500/i.test(r)), `Expected Harvard alt cap reason, got: ${highHarvAlt.reasons.join(' | ')}`);

  const highHarvBo = evaluateStage0({ ...BASELINE_GENOME, 'harvard.breakoutAltFt': 5750 });
  assert.equal(highHarvBo.ok, false);
  assert.ok(highHarvBo.reasons.some((r) => /5500/i.test(r)), `Expected Harvard breakout cap reason, got: ${highHarvBo.reasons.join(' | ')}`);

  const lowGrobBo = evaluateStage0({ ...BASELINE_GENOME, 'astra.patternAltFt': 3500, 'astra.breakoutAltFt': 3750, 'harvard.patternAltFt': 4000, 'harvard.breakoutAltFt': 5000 });
  assert.equal(lowGrobBo.ok, false);
  assert.ok(lowGrobBo.reasons.some((r) => /breakout alt.*above/i.test(r)), `Expected breakout-above-pattern reason, got: ${lowGrobBo.reasons.join(' | ')}`);

  // 5. Gate B (TR-277): Window-vs-Base-Leg clearance.
  const winConflicts45 = evaluateStage0({
    ...BASELINE_GENOME,
    'harvard.windowNm': 1.5,
    'harvard.fortyFiveMeetsFt': 12152,
    'harvard.squareLegFt': 16709,
  });
  assert.equal(winConflicts45.ok, false);
  assert.ok(winConflicts45.reasons.some((r) => /45°|final-turn sweep|conflicts/i.test(r)), `Expected base-leg conflict reason, got: ${winConflicts45.reasons.join(' | ')}`);

  const winConflictsSi = evaluateStage0({
    ...BASELINE_GENOME,
    'harvard.windowNm': 1.5,
    'harvard.straightInAltFt': 2500,
    'harvard.straightInBaseFt': 19747,
  });
  assert.equal(winConflictsSi.ok, false);
  assert.ok(winConflictsSi.reasons.some((r) => /SI final rollout.*final-turn sweep|conflicts/i.test(r)), `Expected SI base conflict reason, got: ${winConflictsSi.reasons.join(' | ')}`);

  const winMovedClean = evaluateStage0({
    ...BASELINE_GENOME,
    'harvard.windowNm': 1.5,
    'harvard.fortyFiveMeetsFt': 16709,
    'harvard.squareLegFt': 21266,
    'harvard.straightInBaseFt': 24304,
  });
  assert.equal(winMovedClean.ok, true, `Extending window with OHB 45/base and SI base moved behind it should pass, got: ${winMovedClean.reasons.join(' | ')}`);

  // 6. Stall-overshoot tight turn: 60 deg break from 140 KIAS rolls out very tight (~1,600 ft) while trying
  //    to fly a 120 KIAS solved final turn, demanding bank beyond the CT-102B stall line -> tightLegs rejection.
  const tightTurn = evaluateStage0({
    ...BASELINE_GENOME,
    'astra.finalTurnRule': 'solved-from-break-rollout',
    'astra.initialKias': 140,
    'astra.breakBankDeg': 60,
    'astra.finalTurnKias': 120,
  });
  assert.equal(tightTurn.ok, false);
  assert.ok(
    tightTurn.reasons.some((r) => /tight turn|misses window|build problem/i.test(r)),
    `Expected tight-turn/window/build rejection, got: ${tightTurn.reasons.join(' | ')}`,
  );
});

test('TR-277 locks 20 non-orders knobs across all 4 study configs and validates every pilotSeed through Stage 0', () => {
  assert.equal(LOCKED_NON_ORDERS_KEYS.size, 20);
  assert.equal(ACTIVE_ORDERS_PARAM_KEYS.length, 32);

  // Every single locked key must be rejected if a study config tries to unlock it, override it, or mutate it via repairGenome(null).
  for (const lockedKey of LOCKED_NON_ORDERS_KEYS) {
    const res = validateStudyConfig({
      id: 'bad-unlock',
      params: { [lockedKey]: { fixed: false } },
    });
    assert.equal(res.ok, false, `Expected unlocking locked key ${lockedKey} to fail validation`);
    assert.ok(res.errors.some((e) => e.includes(lockedKey) && /TR-277/i.test(e)));
  }
  const badFixedOverride = validateStudyConfig({
    id: 'bad-override',
    params: { 'astra.breakBankDeg': { fixed: true, value: 60 } },
  });
  assert.equal(badFixedOverride.ok, false);
  assert.ok(badFixedOverride.errors.some((e) => e.includes('astra.breakBankDeg') && /TR-277/i.test(e)));

  const repairedLocked = repairGenome({ ...BASELINE_GENOME, 'astra.breakBankDeg': 60, 'harvard.thresholdKias': 110 }, null);
  assert.equal(repairedLocked['astra.breakBankDeg'], BASELINE_GENOME['astra.breakBankDeg']);
  assert.equal(repairedLocked['harvard.thresholdKias'], BASELINE_GENOME['harvard.thresholdKias']);

  // Verify standalone computeDownwindGlideReach restores temperature and matches published expectations.
  setFieldTemperature(19);
  const kBefore = temperatureKey();
  try {
    const grobCold = computeDownwindGlideReach({
      altMslFt: 3000,
      downwindKias: 180,
      glideKias: STAGE0_DEFAULTS.grobCleanGlideKias,
      nmPer1000Ft: STAGE0_DEFAULTS.grobCleanGlideNmPer1000Ft,
      tempC: -30,
    });
    assert.ok(grobCold.reachFt >= 9140, `Published Grob 3,000 ft cold glide reach (${grobCold.reachFt} ft) must cover published 9,140 ft downwind`);
    assert.equal(temperatureKey(), kBefore, 'computeDownwindGlideReach must restore field temperature');
  } finally {
    setFieldTemperature(STANDARD_FIELD_TEMP_C);
  }

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const cfgDir = path.resolve(testDir, '../../../tools/traffic-optimizer/configs');
  const expectedCounts = [
    ['mode1-grob-geometry.json', 12],
    ['mode2-grob-and-rules.json', 22],
    ['mode3-joint-both.json', 32],
    ['mode4-cleansheet-alt.json', 32],
  ];

  for (const [file, wantActive] of expectedCounts) {
    const raw = JSON.parse(fs.readFileSync(path.join(cfgDir, file), 'utf8'));
    const val = validateStudyConfig(raw);
    assert.equal(val.ok, true, `${file} failed validation: ${val.errors?.join('; ')}`);
    assert.equal(val.activeKeys.length, wantActive, `${file} expected ${wantActive} active knobs, got ${val.activeKeys.length}`);
    for (const k of val.activeKeys) {
      assert.equal(LOCKED_NON_ORDERS_KEYS.has(k), false, `${file} must not activate locked knob ${k}`);
    }
    const baseRepaired = repairGenome(BASELINE_GENOME, val.config);
    assert.equal(diffFromBaseline(baseRepaired).length, 0, `${file} repairGenome must preserve BASELINE_GENOME untouched`);
    for (let i = 0; i < val.config.pilotSeeds.length; i++) {
      const merged = repairGenome({ ...BASELINE_GENOME, ...val.config.pilotSeeds[i] }, val.config);
      const st0 = evaluateStage0(merged, val.config.constraints);
      assert.equal(st0.ok, true, `${file} pilotSeed[${i}] failed Stage 0: ${st0.reasons.join(' | ')}`);
    }
  }
});

test('Exported designs from buildVettedDesignObjects round-trip cleanly through designToText and designFromText', () => {
  // Verify design-roundtrip test uses a TR-277-valid Grob downwind (7,595 ft = 1.25 NM at 3,000 ft).
  const modified = {
    ...BASELINE_GENOME,
    'astra.patternDownwindOutFt': 7595,
    'astra.finalRollOutNm': 1.0,
    'astra.breakoutAltFt': 4250,
    'harvard.windowNm': 0.875,
    'harvard.breakoutAltFt': 4750,
    'policy.dissimilarFinalSpacingFt': 3000,
    'policy.towerGrobSiPolicy': 'si_plus_circuit_cap',
  };
  const vetted = buildVettedDesignObjects(modified, 'Candidate Alpha');
  assert.equal(vetted.ok, true, `Expected vetted designs ok, got: ${vetted.errors.join('; ')}`);
  assert.ok(vetted.astraDesign && vetted.harvardDesign);

  const astraTxt = designToText(vetted.astraDesign, GROB_DESIGNS);
  assert.equal(astraTxt.ok, true);
  const astraBack = designFromText(astraTxt.text, 'RoundTrip Grob', GROB_DESIGNS);
  assert.equal(astraBack.ok, true);
  assert.equal(astraBack.design.inputs.patternDownwindOutFt.value, 7595);
  assert.equal(astraBack.design.inputs.finalRollOutNm.value, 1.0);
  assert.equal(astraBack.design.inputs.breakoutAltFt.value, 4250);

  const harvTxt = designToText(vetted.harvardDesign, HARVARD_DESIGNS);
  assert.equal(harvTxt.ok, true);
  const harvBack = designFromText(harvTxt.text, 'RoundTrip Harvard', HARVARD_DESIGNS);
  assert.equal(harvBack.ok, true);
  assert.equal(harvBack.design.inputs.windowNm.value, 0.875);
  assert.equal(harvBack.design.inputs.breakoutAltFt.value, 4750);
});

test('Feasibility-First NSGA-II deterministically ranks feasible over infeasible candidates and selects distinct Pareto finalists', () => {
  const pool = [
    { id: 'infeas-low-j1', objectives: [0.05, 0.5, 0.0], cv: 0.40, feasible: false },
    { id: 'infeas-worse-cv', objectives: [0.01, 0.1, 0.0], cv: 1.20, feasible: false },
    { id: 'safest-cand', objectives: [0.20, 4.5, 0.12], cv: 0, feasible: true },
    { id: 'low-work-cand', objectives: [0.65, 1.2, 0.10], cv: 0, feasible: true },
    { id: 'knee-cand', objectives: [0.30, 2.0, 0.04], cv: 0, feasible: true },
    { id: 'rules-cand', objectives: [0.35, 2.3, 0.01], cv: 0, feasible: true, isRulesOnly: true },
    { id: 'dominated-cand', objectives: [0.50, 3.0, 0.15], cv: 0, feasible: true },
  ];

  const fronts = fastNonDominatedSort(pool);
  const front0Ids = new Set(fronts[0].map((c) => c.id));
  assert.ok(front0Ids.has('safest-cand'));
  assert.ok(front0Ids.has('low-work-cand'));
  assert.ok(front0Ids.has('knee-cand'));
  assert.ok(front0Ids.has('rules-cand'));
  assert.equal(front0Ids.has('dominated-cand'), false, 'Dominated feasible candidate must not be on Front 0');
  assert.equal(front0Ids.has('infeas-low-j1'), false, 'Infeasible candidate must rank behind all feasible candidates');
  assert.equal(front0Ids.has('infeas-worse-cv'), false, 'Infeasible candidate must rank behind all feasible candidates');

  const infeasibleA = pool.find((c) => c.id === 'infeas-low-j1');
  const infeasibleB = pool.find((c) => c.id === 'infeas-worse-cv');
  const dominated = pool.find((c) => c.id === 'dominated-cand');
  assert.ok(dominated.rank < infeasibleA.rank, 'Feasible dominated candidate must outrank infeasible candidate');
  assert.ok(infeasibleA.rank < infeasibleB.rank, 'Smaller constraint violation must outrank larger violation');

  const dists = crowdingDistance(fronts[0]);
  assert.equal(dists.length, fronts[0].length);
  assert.ok(dists.some((d) => d === Infinity), 'Boundary points on Front 0 must receive infinite crowding distance');

  const finalists = selectStage3Finalists(pool, 4);
  assert.equal(finalists.length, 4);
  assert.equal(new Set(finalists.map((f) => f.id)).size, 4, 'Selected finalists must be distinct');
  assert.equal(finalists.find((f) => f.role === 'safest')?.id, 'safest-cand');
  assert.equal(finalists.find((f) => f.role === 'lowest-workload')?.id, 'low-work-cand');
  assert.equal(finalists.find((f) => f.role === 'balanced-knee')?.id, 'knee-cand');
  assert.equal(finalists.find((f) => f.role === 'rules-only')?.id, 'rules-cand');

  // Verify deterministic seeded NSGA-II offspring generation with active policy + geometry knobs.
  const cfgRes = validateStudyConfig({
    id: 'test-study',
    params: {
      'astra.patternDownwindOutFt': { fixed: false },
      'astra.finalRollOutNm': { fixed: false },
      'policy.dissimilarFinalSpacingFt': { fixed: false },
      'policy.towerGrobSiPolicy': { fixed: false },
    },
  });
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.activeKeys.length, 4);
  assert.ok(Object.keys(OPTIMIZER_PARAMS).length >= 50);

  const eng1 = createNsga2Engine(cfgRes.config, 2000);
  const eng2 = createNsga2Engine(cfgRes.config, 2000);
  const pop1 = eng1.initialPopulation(6);
  const pop2 = eng2.initialPopulation(6);
  assert.deepEqual(pop1.map((c) => c.key), pop2.map((c) => c.key), 'Same seed must produce identical initial population');

  const eval1 = pop1.map((c, idx) => ({ ...c, objectives: [0.5 + idx * 0.1, 3.0 - idx * 0.2, idx * 0.02], cv: 0 }));
  const next1 = eng1.nextGeneration(eval1, 4);
  const next2 = eng2.nextGeneration(eval1, 4);
  assert.deepEqual(next1.map((c) => c.key), next2.map((c) => c.key), 'Same seed must produce identical NSGA-II offspring');
  assert.ok(next1.length > 0);

  // Verify paired scoring & guardrails on synthetic Tower ON + Tower OFF results.
  const makeRun = (seed, proceduresOnly, nmacCount, hitlCount, landings) => ({
    scenario: { harvards: 4, grobs: 2, windBucket: 'hw_10', tempTag: 'standard', proceduresOnly, seed },
    metrics: {
      durationHours: 1,
      ghPairExpHours: 8,
      hhPairExpHours: 6,
      ggPairExpHours: 1,
      totalLandings: landings,
      harvardLandings: Math.round(landings * 0.6),
      grobLandings: Math.round(landings * 0.4),
      completedLaps: 20,
      lapDurationSumSec: 20 * 300,
      spawnFailures: { harvard: 0, grob: 0 },
      radioStats: { commsBusyPct: 25, unseqFlyThroughs: 0, unclearedGoArounds: 0, closedUnables: 0 },
      groundStats: { holdShortWaitSumSec: 120, holdShortWaitSamples: 6 },
    },
    events: [
      ...Array.from({ length: nmacCount }, () => ({ nmac: true, collision: false, pairClass: 'grob_harvard', severity: 'red', hasTowerHitl: false, maxTier: 3 })),
      ...Array.from({ length: hitlCount }, () => ({ nmac: false, collision: false, pairClass: 'grob_harvard', severity: 'amber', hasTowerHitl: true, maxTier: 2 })),
    ],
  });
  const baseRuns = [makeRun(2000, false, 4, 8, 40), makeRun(2001, false, 6, 10, 40), makeRun(2000, true, 9, 0, 40)];
  const candRuns = [makeRun(2000, false, 1, 4, 39), makeRun(2001, false, 2, 5, 39), makeRun(2000, true, 5, 0, 39)];
  const baseScore = scoreCandidateResults(baseRuns, null);
  const candScore = scoreCandidateResults(candRuns, baseScore.metrics);
  assert.equal(baseScore.J3, 0);
  assert.equal(baseScore.metrics.towerOffNmacPerHr, 9);
  assert.equal(candScore.feasible, true);
  assert.ok(candScore.J1 < baseScore.J1);
  assert.ok(candScore.J2 < baseScore.J2);
  const delta = pairedCandidateDelta(candRuns, baseRuns);
  assert.equal(delta.pairedCount, 2);
  assert.equal(delta.towerOffPairedCount, 1);
  assert.ok(delta.allNmacPerHr.mean < 0);
  assert.equal(delta.towerOffNmacPerHr.mean, -4);

  // TR-283: Stage 0 Gate C rejects squeezed 90-45 corners (M3-F3 style) & tiny 45° corners (M3-F1 style),
  // returns soloOhb lap time & est. fuel, rewards faster/lower-fuel patterns with negative J3, and surfaces
  // a strictly safer throughput-only edge-case finalist when includeEdgeCase: true.
  const baseS0 = evaluateStage0(BASELINE_GENOME);
  assert.ok(baseS0.soloOhb && baseS0.soloOhb.harvardLapSec > 350 && baseS0.soloOhb.harvardFuelLb > 30);
  assert.ok(baseS0.soloOhb.grobLapSec > 350 && baseS0.soloOhb.grobFuelLb > 15);

  const squeezed9045 = evaluateStage0({
    ...BASELINE_GENOME,
    'astra.patternAltFt': 3900,
    'astra.patternDownwindOutFt': 15190,
    'astra.squareLegFt': 22785,
    'astra.fortyFiveLegMeetsFt': 10633,
    'astra.breakoutAltFt': 4500,
    'harvard.patternAltFt': 4500,
    'harvard.breakoutAltFt': 5000,
  });
  assert.equal(squeezed9045.ok, false, 'Squeezed 90-45 square leg must fail Stage 0 Gate C');
  assert.ok(squeezed9045.reasons.some((r) => /square leg|90-45/i.test(r)), `Expected Gate C square-leg reason, got: ${squeezed9045.reasons.join(' | ')}`);

  const tiny45Corner = evaluateStage0({
    ...BASELINE_GENOME,
    'harvard.squareLegFt': 27342,
    'harvard.fortyFiveMeetsFt': 25823,
  });
  assert.equal(tiny45Corner.ok, false, 'Tiny 45° corner too close to centreline must fail Stage 0 Gate C');
  assert.ok(tiny45Corner.reasons.some((r) => /90-45 corner|too close to centreline/i.test(r)), `Expected Gate C corner reason, got: ${tiny45Corner.reasons.join(' | ')}`);

  const fastBaseScore = scoreCandidateResults(baseRuns, null, undefined, { harvardLapSec: 426.8, harvardFuelLb: 45.6, grobLapSec: 460.6, grobFuelLb: 21.9 });
  const fastCandScore = scoreCandidateResults(
    [makeRun(2000, false, 2, 5, 42), makeRun(2001, false, 3, 6, 42), makeRun(2000, true, 5, 0, 42)],
    fastBaseScore.metrics,
    undefined,
    { harvardLapSec: 426.8, harvardFuelLb: 45.6, grobLapSec: 427.2, grobFuelLb: 19.9 },
  );
  assert.ok(fastCandScore.J3 < 0, `Faster & lower-fuel pattern should earn negative J3, got ${fastCandScore.J3}`);

  const edgePool = [
    ...pool,
    {
      id: 'edge-safe-cand',
      objectives: [0.08, 2.0, 0.35],
      cv: 0.03,
      feasible: false,
      violations: ['landingsPerHr 40.5 < 41.8 (90% of baseline).'],
    },
  ];
  const withEdge = selectStage3Finalists(edgePool, 4, { includeEdgeCase: true });
  assert.equal(withEdge.length, 5);
  assert.equal(withEdge.find((f) => f.role === 'edge-case-safest')?.id, 'edge-safe-cand');
});
