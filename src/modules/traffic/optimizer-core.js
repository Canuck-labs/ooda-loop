// Pure DOM-free and Node-free multi-objective optimizer core for Moose Jaw Traffic Pattern (TR-275, TR-277, Spec 4.24).
// Shared between the headless Node CLI pipeline (`tools/traffic-optimizer/`) and optional browser UI analysis.
// Zero `node:*` imports, zero `document`/`window` references, zero new npm dependencies.

import { FT_PER_NM, ktToFtps } from '../../core/units.js';
import { compassDegFromVector } from '../../core/angles.js';
import { legOffsetsFt } from '../../core/geo.js';
import { windTriangle } from '../../core/wind.js';
import { T6A_GLIDE, energyHeightFt } from '../../core/t6-performance.js';
import { turnRadiusFromBankFt } from '../../core/flight-math.js';
import { createDice } from './dice.js';
import {
  FIELD_ELEV_FT,
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  THRESHOLD_DATA_ELEV_FT,
  NUMBER_BASE_PAST_THRESHOLD_FT,
  RUNWAY_29L_TRUE_HDG_DEG,
  magneticToTrue,
} from './airfield.js';
import {
  STANDARD_FIELD_TEMP_C,
  iasToTasKt,
  heightFactor,
  interceptOutFt,
  setFieldTemperature,
  temperatureKey,
} from './weather.js';
import {
  ASTRA_START_DESIGN,
  HARVARD_WAY_BACK,
  HARVARD_STRAIGHT_IN,
} from './astra-design.js';
import { HARVARD_START_DESIGN } from './harvard-design.js';
import { GROB_DESIGNS, HARVARD_DESIGNS, vetDesign } from './astra-designs.js';
import { POLICY_DEFAULTS, normalizePolicy, isDefaultPolicy } from './manoeuvres.js';
import { createSim } from './sim.js';
import { routePath, simRouteOptions } from './route.js';
import { buildScenarioSetup, tempTagFromTempC } from './monte-carlo.js';
import { pairedDiffCI95 } from './hotspot-aggregate.js';
import { estimateTrackLapTimeAndFuel, measureOuterTrackKinks } from './lap-metrics.js';

const FORBIDDEN_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
const HAS_OWN = Object.prototype.hasOwnProperty;
const GLIDE_SLOPE_TAN = Math.tan(3 * Math.PI / 180); // SMM 4.7 para 12: 3.0 deg glide path
const RUNWAY_29L_LEN_FT = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
const WINDOW_MISS_LIMIT_FT = 100; // TR-190: [MISSES WINDOW] beyond 100 ft
const SI_FINAL_GAP_FT = 1000; // astra-design.js / harvard-design.js straight-in final gap before 3 deg intercept
const HARVARD_OUTER_DOWNWIND_KIAS = 220; // PAT1 outer downwind speed (CT156_INNER / TR-R7)
const GROB_FINAL_TURN_SWEEP_EST_FT = 3350; // est., conservative above 3,243 ft measured across all 6 corners (TR-277)
const HARVARD_FINAL_TURN_SWEEP_EST_FT = 4150; // est., conservative above 4,073 ft measured across all 6 corners (TR-277)

/**
 * 20 non-orders knobs permanently locked to published CYMJ values across all optimizer modes (TR-277):
 * bank angles (4), airspeeds (8), break points (2), and solver/derived/TR-251 cap knobs (6).
 * Leaves 32 pure WFO / AIF 26-02 / Tower operational levers (13 Grob + 10 Harvard + 9 Policy).
 */
export const LOCKED_NON_ORDERS_KEYS = Object.freeze(new Set([
  // Bank angles (4)
  'astra.breakBankDeg',
  'astra.finalTurnBankDeg',
  'harvard.breakBankDeg',
  'harvard.finalTurnBankDeg',
  // Airspeeds (8)
  'astra.initialKias',
  'astra.patternDownwindKias',
  'astra.straightInRejoinKias',
  'astra.finalTurnKias',
  'astra.thresholdKias',
  'astra.straightInGlideKias',
  'harvard.finalTurnKias',
  'harvard.thresholdKias',
  // Break points (2)
  'astra.breakPastThresholdFt',
  'harvard.breakPastThresholdFt',
  // Solver / derived / TR-251 cap (6)
  'astra.finalTurnRule',
  'harvard.circuitDownwindRule',
  'harvard.circuitDownwindOutFt',
  'harvard.straightInLevelOutFt',
  'astra.latestBreak',
  'astra.latestBreakFixedFt',
]));

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const numClose = (a, b, eps = 1e-4) => (
  typeof a === 'number' && typeof b === 'number'
    ? Math.abs(a - b) <= eps
    : a === b
);
const roundTo = (v, decimals) => {
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
};

// ── 1. Declarative Parameter Registry & Baseline Genome ──────────────────────

function makeNumParam(scope, field, { min, max, step, unit, label, baseline, decimals = 0, designRange = null }) {
  const key = `${scope}.${field}`;
  return Object.freeze({
    key,
    scope,
    field,
    kind: 'number',
    label,
    unit,
    baseline,
    min,
    max,
    step,
    decimals,
    locked: LOCKED_NON_ORDERS_KEYS.has(key),
    ...(designRange ? { designRange: Object.freeze([designRange[0], designRange[1]]) } : {}),
  });
}

function makeChoiceParam(scope, field, { choices, unit = '', label, baseline, kind = 'choice' }) {
  const key = `${scope}.${field}`;
  return Object.freeze({
    key,
    scope,
    field,
    kind,
    label,
    unit,
    baseline,
    locked: LOCKED_NON_ORDERS_KEYS.has(key),
    choices: Object.freeze([...choices]),
  });
}

const AI = ASTRA_START_DESIGN.inputs;
const HI = HARVARD_START_DESIGN.inputs;

const PARAM_LIST = [
  // Grob (CT-102B Astra II) — ASTRA_START_DESIGN.inputs (TR-275, TR-277)
  makeNumParam('astra', 'patternAltFt', { min: 2900, max: 4500, step: 100, unit: 'ft', label: 'Grob pattern alt', baseline: AI.patternAltFt.value, designRange: AI.patternAltFt.range }),
  makeChoiceParam('astra', 'climbOutLevel', { choices: ['level-until-departure-end', 'straight-to-pattern-height'], label: 'Grob climb-out level rule', baseline: AI.climbOutLevel.value }),
  makeNumParam('astra', 'climbOutLevelAltFt', { min: 2400, max: 3000, step: 100, unit: 'ft', label: 'Grob climb-out level alt', baseline: AI.climbOutLevelAltFt.value, designRange: AI.climbOutLevelAltFt.range }),
  makeChoiceParam('astra', 'climbOutLevelSpeed', { choices: ['accelerate-to-pattern-speed', 'hold-climb-speed'], label: 'Grob climb-out level speed', baseline: AI.climbOutLevelSpeed.value }),
  makeNumParam('astra', 'straightInAltFt', { min: 2400, max: 3500, step: 100, unit: 'ft', label: 'Grob straight-in alt', baseline: AI.straightInAltFt.value, designRange: AI.straightInAltFt.range }),
  makeNumParam('astra', 'breakoutAltFt', { min: 3750, max: 5000, step: 250, unit: 'ft', label: 'Grob breakout alt', baseline: AI.breakoutAltFt.value, designRange: AI.breakoutAltFt.range }),
  makeNumParam('astra', 'patternDownwindOutFt', { min: 6076, max: 18228, step: 1519, unit: 'ft', label: 'Grob pattern downwind width', baseline: AI.patternDownwindOutFt.value, designRange: AI.patternDownwindOutFt.range }),
  makeNumParam('astra', 'squareLegFt', { min: 12152, max: 30380, step: 1519, unit: 'ft', label: 'Grob OHB square leg', baseline: AI.squareLegFt.value, designRange: AI.squareLegFt.range }),
  makeNumParam('astra', 'fortyFiveLegMeetsFt', { min: 9114, max: 25823, step: 1519, unit: 'ft', label: 'Grob 45-to-initial join', baseline: AI.fortyFiveLegMeetsFt.value, designRange: AI.fortyFiveLegMeetsFt.range }),
  makeChoiceParam('astra', 'crosswindTurnRule', { choices: ['height-and-speed', 'ground-point'], label: 'Grob crosswind turn rule', baseline: AI.crosswindTurnRule.value }),
  makeNumParam('astra', 'crosswindTurnAlongFt', { min: 9000, max: 27000, step: 1500, unit: 'ft', label: 'Grob crosswind ground point', baseline: AI.crosswindTurnAlongFt.value, designRange: AI.crosswindTurnAlongFt.range }),
  makeNumParam('astra', 'breakPastThresholdFt', { min: 0, max: 5000, step: 500, unit: 'ft', label: 'Grob break point (10 kt HW)', baseline: AI.breakPastThresholdFt.value, designRange: AI.breakPastThresholdFt.range }),
  makeNumParam('astra', 'breakBankDeg', { min: 35, max: 60, step: 5, unit: '°', label: 'Grob break bank', baseline: AI.breakBankDeg.value, designRange: AI.breakBankDeg.range }),
  makeNumParam('astra', 'finalRollOutNm', { min: 0.5, max: 1.5, step: 0.125, decimals: 3, unit: 'NM', label: 'Grob window distance', baseline: AI.finalRollOutNm.value, designRange: AI.finalRollOutNm.range }),
  makeChoiceParam('astra', 'finalTurnRule', { choices: ['set-bank-searched-perch', 'solved-from-break-rollout'], label: 'Grob final turn rule', baseline: AI.finalTurnRule.value }),
  makeNumParam('astra', 'finalTurnBankDeg', { min: 25, max: 45, step: 5, unit: '°', label: 'Grob final turn bank', baseline: AI.finalTurnBankDeg.value, designRange: AI.finalTurnBankDeg.range }),
  makeNumParam('astra', 'straightInBaseFt', { min: 18228, max: 36456, step: 1519, unit: 'ft', label: 'Grob straight-in base', baseline: AI.straightInBaseFt.value, designRange: AI.straightInBaseFt.range }),
  makeNumParam('astra', 'straightInRejoinKias', { min: 110, max: 160, step: 10, unit: 'KIAS', label: 'Grob SI rejoin speed', baseline: AI.straightInRejoinKias.value, designRange: AI.straightInRejoinKias.range }),
  makeNumParam('astra', 'initialKias', { min: 140, max: 200, step: 10, unit: 'KIAS', label: 'Grob initial speed', baseline: AI.initialKias.value, designRange: AI.initialKias.range }),
  makeNumParam('astra', 'patternDownwindKias', { min: 140, max: 200, step: 10, unit: 'KIAS', label: 'Grob pattern downwind speed', baseline: AI.patternDownwindKias.value, designRange: AI.patternDownwindKias.range }),
  makeNumParam('astra', 'finalTurnKias', { min: 90, max: 120, step: 5, unit: 'KIAS', label: 'Grob final turn speed', baseline: AI.finalTurnKias.value, designRange: AI.finalTurnKias.range }),
  makeNumParam('astra', 'thresholdKias', { min: 75, max: 95, step: 5, unit: 'KIAS', label: 'Grob threshold speed', baseline: AI.thresholdKias.value, designRange: AI.thresholdKias.range }),
  makeNumParam('astra', 'straightInGlideKias', { min: 90, max: 120, step: 5, unit: 'KIAS', label: 'Grob SI glide speed', baseline: AI.straightInGlideKias.value, designRange: AI.straightInGlideKias.range }),
  makeChoiceParam('astra', 'latestBreak', { choices: ['climb-out-or-departure-end', 'fixed-distance'], label: 'Grob latest break rule', baseline: AI.latestBreak.value }),
  makeNumParam('astra', 'latestBreakFixedFt', { min: 3000, max: 7000, step: 500, unit: 'ft', label: 'Grob latest break fixed cap', baseline: AI.latestBreakFixedFt.value, designRange: AI.latestBreakFixedFt.range }),

  // Harvard (CT-156 Harvard II) — HARVARD_START_DESIGN.inputs (TR-213, TR-275)
  makeNumParam('harvard', 'patternAltFt', { min: 3000, max: 4500, step: 250, unit: 'ft', label: 'Harvard pattern alt', baseline: HI.patternAltFt.value, designRange: HI.patternAltFt.range }),
  makeNumParam('harvard', 'straightInAltFt', { min: 2500, max: 3500, step: 100, unit: 'ft', label: 'Harvard straight-in alt', baseline: HI.straightInAltFt.value, designRange: HI.straightInAltFt.range }),
  makeNumParam('harvard', 'breakoutAltFt', { min: 4000, max: 5500, step: 250, unit: 'ft', label: 'Harvard breakout alt', baseline: HI.breakoutAltFt.value, designRange: HI.breakoutAltFt.range }),
  makeNumParam('harvard', 'breakPastThresholdFt', { min: 0, max: 5000, step: 500, unit: 'ft', label: 'Harvard break point (10 kt HW)', baseline: HI.breakPastThresholdFt.value, designRange: HI.breakPastThresholdFt.range }),
  makeNumParam('harvard', 'breakBankDeg', { min: 45, max: 65, step: 5, unit: '°', label: 'Harvard break bank', baseline: HI.breakBankDeg.value, designRange: HI.breakBankDeg.range }),
  makeNumParam('harvard', 'downwindOutFt', { min: 9114, max: 24304, step: 1519, unit: 'ft', label: 'Harvard downwind width', baseline: HI.downwindOutFt.value, designRange: HI.downwindOutFt.range }),
  makeNumParam('harvard', 'squareLegFt', { min: 15190, max: 30380, step: 1519, unit: 'ft', label: 'Harvard OHB square leg', baseline: HI.squareLegFt.value, designRange: HI.squareLegFt.range }),
  makeNumParam('harvard', 'fortyFiveMeetsFt', { min: 10633, max: 25823, step: 1519, unit: 'ft', label: 'Harvard 45-to-initial join', baseline: HI.fortyFiveMeetsFt.value, designRange: HI.fortyFiveMeetsFt.range }),
  makeChoiceParam('harvard', 'circuitDownwindRule', { choices: ['searched-perch', 'set-distance'], label: 'Harvard circuit downwind rule', baseline: HI.circuitDownwindRule.value }),
  makeNumParam('harvard', 'circuitDownwindOutFt', { min: 3000, max: 7500, step: 500, unit: 'ft', label: 'Harvard circuit downwind width', baseline: HI.circuitDownwindOutFt.value, designRange: HI.circuitDownwindOutFt.range }),
  makeChoiceParam('harvard', 'crosswindTurnRule', { choices: ['height-and-speed', 'ground-point'], label: 'Harvard crosswind turn rule', baseline: HI.crosswindTurnRule.value }),
  makeNumParam('harvard', 'crosswindTurnAlongFt', { min: 12000, max: 32000, step: 1500, unit: 'ft', label: 'Harvard crosswind ground point', baseline: HI.crosswindTurnAlongFt.value, designRange: HI.crosswindTurnAlongFt.range }),
  makeNumParam('harvard', 'windowNm', { min: 0.5, max: 1.5, step: 0.125, decimals: 3, unit: 'NM', label: 'Harvard window distance', baseline: HI.windowNm.value, designRange: HI.windowNm.range }),
  makeNumParam('harvard', 'finalTurnKias', { min: 110, max: 135, step: 5, unit: 'KIAS', label: 'Harvard final turn speed', baseline: HI.finalTurnKias.value, designRange: HI.finalTurnKias.range }),
  makeNumParam('harvard', 'finalTurnBankDeg', { min: 25, max: 45, step: 5, unit: '°', label: 'Harvard final turn bank', baseline: HI.finalTurnBankDeg.value, designRange: HI.finalTurnBankDeg.range }),
  makeNumParam('harvard', 'thresholdKias', { min: 95, max: 110, step: 5, unit: 'KIAS', label: 'Harvard threshold speed', baseline: HI.thresholdKias.value, designRange: HI.thresholdKias.range }),
  makeNumParam('harvard', 'straightInBaseFt', { min: 18228, max: 36456, step: 1519, unit: 'ft', label: 'Harvard straight-in base', baseline: HI.straightInBaseFt.value, designRange: HI.straightInBaseFt.range }),
  makeNumParam('harvard', 'straightInLevelOutFt', { min: 18000, max: 40000, step: 2000, unit: 'ft', label: 'Harvard SI level-out distance', baseline: HI.straightInLevelOutFt.value, designRange: HI.straightInLevelOutFt.range }),

  // Orders & Tower Policy Knobs — POLICY_DEFAULTS (TR-275, TR-277)
  makeNumParam('policy', 'finalSpacingFt', { min: 2000, max: 3500, step: 500, unit: 'ft', label: 'Final spacing minimum', baseline: POLICY_DEFAULTS.finalSpacingFt }),
  makeChoiceParam('policy', 'dissimilarFinalSpacingFt', { choices: [0, 2500, 3000, 3500, 4000], unit: 'ft', label: 'Dissimilar final spacing (WFO:S2.404)', baseline: POLICY_DEFAULTS.dissimilarFinalSpacingFt }),
  makeNumParam('policy', 'grobStraightInSpacingFt', { min: 2000, max: 6000, step: 500, unit: 'ft', label: 'Grob SI approval spacing', baseline: POLICY_DEFAULTS.grobStraightInSpacingFt }),
  makeChoiceParam('policy', 'harvardLaterBreak', { choices: [true, false], kind: 'boolean', label: 'Harvard later break', baseline: POLICY_DEFAULTS.harvardLaterBreak }),
  makeChoiceParam('policy', 'towerGrobSiPolicy', { choices: ['si_only', 'si_plus_circuit_cap', 'si_plus_ohb_predict'], label: 'Tower Grob SI policy (RULE-07a)', baseline: POLICY_DEFAULTS.towerGrobSiPolicy }),
  makeNumParam('policy', 'towerGrobSiCircuitCap', { min: 2, max: 5, step: 1, unit: 'ac', label: 'Tower Grob SI circuit cap', baseline: POLICY_DEFAULTS.towerGrobSiCircuitCap }),
  makeChoiceParam('policy', 'grobExtendUnderHarvardFinal', { choices: ['breakout_level', 'extend_past_clear'], label: 'Grob extend under Harvard final (RULE-05)', baseline: POLICY_DEFAULTS.grobExtendUnderHarvardFinal }),
  makeChoiceParam('policy', 'towerEarlyPflHold', { choices: ['low_key', 'high_key'], label: 'Tower Alpha PFL hold trigger (RULE-06)', baseline: POLICY_DEFAULTS.towerEarlyPflHold }),
  makeChoiceParam('policy', 'climbOutOvertakePolicy', { choices: ['none', 'offset_climb_right'], label: 'Climb-out overtake policy', baseline: POLICY_DEFAULTS.climbOutOvertakePolicy }),
];

/** Canonical registry of all 52 tunable pattern & policy parameters keyed by `<scope>.<field>`. */
export const OPTIMIZER_PARAMS = Object.freeze(
  Object.fromEntries(PARAM_LIST.map((p) => [p.key, p])),
);

export const ALL_PARAM_KEYS = Object.freeze(PARAM_LIST.map((p) => p.key));

/** The 32 pure WFO / AIF 26-02 / Tower operational levers unlocked for optimization (TR-277). */
export const ACTIVE_ORDERS_PARAM_KEYS = Object.freeze(
  PARAM_LIST.filter((p) => !p.locked).map((p) => p.key),
);

/** Exact published CYMJ baseline genome sourced directly from ASTRA_START_DESIGN, HARVARD_START_DESIGN, and POLICY_DEFAULTS. */
export const BASELINE_GENOME = Object.freeze(
  Object.fromEntries(PARAM_LIST.map((p) => [p.key, p.baseline])),
);

/** Stage 0 CYMJ airspace, altitude envelope, spacing floor, physics glide-reach, and base-leg clearance limits (TR-275, TR-277). */
export const STAGE0_DEFAULTS = Object.freeze({
  maxOhbBaseFt: Math.round(5.0 * FT_PER_NM),     // 30,381 ft (5.0 NM, est.)
  maxSiBaseFt: Math.round(6.0 * FT_PER_NM),      // 36,457 ft (6.0 NM, est.)
  minWindowNm: 0.50,                             // est.
  minStabilizedFinalSec: 12,                     // est.
  minPatternStackFt: 500,                        // AIF 26-02
  minBreakoutStackFt: 500,                       // AIF 26-02 / TR-193
  minFinalSpacingFt: 2000,                       // WFO AL6.2 (TR-277)
  minGrobPatternAltFt: 2900,                     // ~1,000 ft AGL floor (TR-277)
  maxHarvardPatternAltFt: 4500,                  // TR-277
  maxHarvardBreakoutAltFt: 5500,                 // TR-277
  minBreakoutAbovePatternFt: 500,                // est., breakout climbs above own pattern (TR-277)
  glideWindMaxXwindKt: 25,                       // SOF-43 / TR-277: 25 kt north crosswind (019 deg M)
  glideWindMaxTotalKt: 35,                       // SOF-37 / TR-277: 35 kt total wind within 25 kt xwind limit
  grobCleanGlideNmPer1000Ft: 1.8,                // est. (TR-277)
  grobCleanGlideKias: 95,                        // est. (TR-277)
  glideZoomEfficiency: 0.63,                     // est.: share of the ideal energy trade an engine-out zoom from 3,500 ft keeps on this T-6 drag curve (2 s at 1 G, 2-3 G pull to 20° nose up, held to 125 KIAS); 180-250 KIAS only
  glideTurnBankDeg: 35,                          // est., emergency 90 deg turn-in + 90 deg lineup bank
  glideReserveAltFt: 100,                        // est., touchdown/configuration margin beyond 180 deg turn loss & 2 s reaction
  minFinalTurnTo45Ft: 2000,                      // est., own-fleet clearance behind flown final-turn aft sweep to OHB 45 join
  minFinalTurnToOhbBaseFt: 3500,                 // est., own-fleet clearance behind flown final-turn aft sweep to OHB square/base
  minFinalTurnToSiFinalFt: 2000,                 // est., own-fleet clearance behind flown final-turn aft sweep to SI final rollout
  minCrossFleetFinalTurnClearanceFt: 1000,       // est., cross-fleet base/45/SI clearance behind other fleet's final-turn sweep
  minWindowToSiInterceptFt: 1500,                // est., Cold -30C SI 3 deg glidepath intercept must stay outside Window
  maxOuterRightBankDeg: 12,                      // est. (TR-283), catches >= 15 deg outer-leg S-turn kinks (Published CYMJ worst <= 7.4 deg)
  minSquareRoomRadiusMult: 1.45,                 // est. (TR-283), downwind-to-corner room >= 1.45 x R_hot for a real straight square leg
  minCornerOutRadiusMult: 0.70,                  // est. (TR-283), 90-45 corner offset >= 0.70 x R_hot for a clean 45 deg leg before Initial
  maxThresholdLatMissFt: 50,                     // est.
  maxThresholdAltMissFt: 25,                     // est.
  maxFinalTurnAvgAirFpaDeg: 12,                  // est. (TR-284, Decision #1a), CT-156 idle glide reference; flags >12 deg steep final turns (M3.F3 = 18.9 deg; Published <= 11.2 deg)
  enforceSteepFinalTurnGate: false,              // est. (TR-284), flag by default ('References, not walls'); set true in a study to hard-reject > maxFinalTurnAvgAirFpaDeg
});

/** Six Stage 0 wind & seasonal temperature flyability corners for Runway 29L (TR-275). */
export const STAGE0_CORNERS = Object.freeze([
  Object.freeze({ id: 'calm', label: 'Calm 289°M / 0 kt (Std)', windFromMagDeg: 289, windFromDeg: magneticToTrue(289), windKt: 0, fieldTempC: STANDARD_FIELD_TEMP_C }),
  Object.freeze({ id: 'hw_15', label: 'Headwind 289°M / 15 kt (Std)', windFromMagDeg: 289, windFromDeg: magneticToTrue(289), windKt: 15, fieldTempC: STANDARD_FIELD_TEMP_C }),
  Object.freeze({ id: 'lxw_25', label: 'Left Xwind 199°M / 25 kt (Std)', windFromMagDeg: 199, windFromDeg: magneticToTrue(199), windKt: 25, fieldTempC: STANDARD_FIELD_TEMP_C }),
  Object.freeze({ id: 'rxw_25', label: 'Right Xwind 019°M / 25 kt (Std)', windFromMagDeg: 19, windFromDeg: magneticToTrue(19), windKt: 25, fieldTempC: STANDARD_FIELD_TEMP_C }),
  Object.freeze({ id: 'hot', label: 'Hot +30°C (289°M / 10 kt)', windFromMagDeg: 289, windFromDeg: magneticToTrue(289), windKt: 10, fieldTempC: 30 }),
  Object.freeze({ id: 'cold', label: 'Cold −30°C (289°M / 10 kt)', windFromMagDeg: 289, windFromDeg: magneticToTrue(289), windKt: 10, fieldTempC: -30 }),
]);

/** Pareto objective weights & hard post-simulation guardrail ratios (TR-275, TR-283, est.). */
export const SCORING_DEFAULTS = Object.freeze({
  collisionWeight: 100,
  yellowAbortWeight: 0.5,
  vhfFailureWeight: 2.0,
  busyLapWeight: 1.0,
  soloLapWeight: 0.75,
  fuelWeight: 1.0,
  holdShortWeight: 0.35,
  landingsDropWeight: 2.0,
  harvardFleetWeight: 0.70,
  grobFleetWeight: 0.30,
  minLandingsRatio: 0.90,
  maxLapRatio: 1.25,
  maxSameFleetRatio: 1.05,
  sameFleetFloorPerHr: 0.25,
  maxSpawnFailuresFloor: 5,
  maxSpawnFailuresRatio: 2.0,
});

// ── Quantization, Canonical Keys, Validation & Repair ────────────────────────

/**
 * Snaps `rawVal` onto a parameter's discrete briefing grid (or valid choice set).
 * Preserves the exact un-rounded baseline value when `rawVal` already matches `paramSpec.baseline`.
 */
export function snapParamValue(paramSpec, rawVal) {
  if (!paramSpec) return rawVal;
  if (paramSpec.choices) {
    if (paramSpec.choices.includes(rawVal)) return rawVal;
    if (typeof rawVal === 'number' && paramSpec.choices.every((c) => typeof c === 'number')) {
      let best = paramSpec.choices[0];
      let bestD = Math.abs(rawVal - best);
      for (let i = 1; i < paramSpec.choices.length; i++) {
        const d = Math.abs(rawVal - paramSpec.choices[i]);
        if (d < bestD) { best = paramSpec.choices[i]; bestD = d; }
      }
      return best;
    }
    return paramSpec.baseline;
  }
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return paramSpec.baseline;
  if (numClose(n, paramSpec.baseline, 1e-4) && n >= paramSpec.min - 1e-6 && n <= paramSpec.max + 1e-6) {
    return paramSpec.baseline;
  }
  const clamped = Math.max(paramSpec.min, Math.min(paramSpec.max, n));
  const step = paramSpec.step > 0 ? paramSpec.step : 1;
  const k = Math.round((clamped - paramSpec.min) / step);
  const snapped = Math.max(paramSpec.min, Math.min(paramSpec.max, paramSpec.min + k * step));
  const decimals = paramSpec.decimals ?? (paramSpec.unit === 'NM' ? 3 : 0);
  return decimals > 0 ? roundTo(snapped, decimals) : Math.round(snapped);
}

/** Deterministic canonical deduplication key for `genome` across `activeKeys` (or all keys if omitted). */
export function genomeKey(genome, activeKeys = ALL_PARAM_KEYS) {
  const keys = Array.isArray(activeKeys) && activeKeys.length > 0 ? [...activeKeys].sort() : ALL_PARAM_KEYS;
  const parts = [];
  for (const k of keys) {
    const spec = OPTIMIZER_PARAMS[k];
    const v = genome && HAS_OWN.call(genome, k) ? genome[k] : spec?.baseline;
    if (typeof v === 'number') {
      const dec = spec?.decimals ?? (spec?.unit === 'NM' ? 3 : 0);
      parts.push(`${k}=${dec > 0 ? roundTo(v, dec).toFixed(dec) : Math.round(v)}`);
    } else {
      parts.push(`${k}=${String(v)}`);
    }
  }
  return parts.join('|');
}

/** Returns ONLY parameters whose candidate value differs from published CYMJ baseline. */
export function diffFromBaseline(genome) {
  const diffs = [];
  if (!isPlainObject(genome)) return diffs;
  for (const spec of PARAM_LIST) {
    const cand = HAS_OWN.call(genome, spec.key) ? genome[spec.key] : spec.baseline;
    if (numClose(cand, spec.baseline, 1e-4)) continue;
    diffs.push({
      key: spec.key,
      scope: spec.scope,
      field: spec.field,
      label: spec.label,
      baseline: spec.baseline,
      candidate: cand,
      unit: spec.unit,
    });
  }
  return diffs;
}

/** Recursively verifies an untrusted config object contains no prototype-pollution keys (capped at depth 16). */
function hasForbiddenKeysDeep(obj, seen = new Set(), depth = 0) {
  if (!obj || typeof obj !== 'object') return false;
  if (depth > 16) return true;
  if (seen.has(obj)) return false;
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) if (hasForbiddenKeysDeep(item, seen, depth + 1)) return true;
    return false;
  }
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
    if (hasForbiddenKeysDeep(obj[k], seen, depth + 1)) return true;
  }
  return false;
}

/**
 * Validates and normalizes an optimizer study configuration JSON (`tools/traffic-optimizer/configs/*.json`).
 * Returns `{ ok: true, config, activeKeys, fixedKeys }` or `{ ok: false, errors }`.
 */
export function validateStudyConfig(cfg) {
  const errors = [];
  if (!isPlainObject(cfg)) {
    return { ok: false, errors: ['Study config must be a plain object.'] };
  }
  if (hasForbiddenKeysDeep(cfg)) {
    return { ok: false, errors: ['Study config contains forbidden prototype keys.'] };
  }

  const rawParams = cfg.params === undefined ? {} : cfg.params;
  if (!isPlainObject(rawParams)) {
    return { ok: false, errors: ['config.params must be a plain object when provided.'] };
  }

  for (const key of Object.keys(rawParams)) {
    if (!HAS_OWN.call(OPTIMIZER_PARAMS, key)) {
      errors.push(`Unknown optimizer parameter "${key}".`);
    }
  }

  const resolvedParams = {};
  const activeKeys = [];
  const fixedKeys = [];

  for (const baseSpec of PARAM_LIST) {
    const key = baseSpec.key;
    const ov = HAS_OWN.call(rawParams, key) ? rawParams[key] : null;
    if (ov !== null && !isPlainObject(ov)) {
      errors.push(`Parameter "${key}" config must be an object.`);
      continue;
    }
    const fixed = ov ? ov.fixed !== false : true;
    if (baseSpec.locked) {
      if (!fixed) {
        errors.push(`Parameter "${key}" is locked to published CYMJ value (${baseSpec.baseline}) under TR-277.`);
        continue;
      }
      if (ov && ov.value !== undefined && !numClose(ov.value, baseSpec.baseline, 1e-4)) {
        errors.push(`Locked parameter "${key}" must remain at published CYMJ value (${baseSpec.baseline}) under TR-277.`);
        continue;
      }
    }
    if (fixed) {
      const value = ov && ov.value !== undefined ? ov.value : baseSpec.baseline;
      if (baseSpec.choices) {
        if (!baseSpec.choices.includes(value)) {
          errors.push(`Fixed value for "${key}" (${String(value)}) is not in allowed choices.`);
          continue;
        }
      } else if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`Fixed value for "${key}" must be a finite number.`);
        continue;
      }
      resolvedParams[key] = Object.freeze({ ...baseSpec, fixed: true, value });
      fixedKeys.push(key);
    } else {
      if (baseSpec.choices) {
        const choices = Array.isArray(ov.choices) && ov.choices.length > 0 ? ov.choices : baseSpec.choices;
        const invalid = choices.filter((c) => !baseSpec.choices.includes(c));
        if (invalid.length) {
          errors.push(`Invalid choices for "${key}": ${invalid.join(', ')}.`);
          continue;
        }
        resolvedParams[key] = Object.freeze({
          ...baseSpec,
          fixed: false,
          choices: Object.freeze([...new Set(choices)]),
          value: ov.value !== undefined && choices.includes(ov.value) ? ov.value : baseSpec.baseline,
        });
      } else {
        const min = ov.min !== undefined ? Number(ov.min) : baseSpec.min;
        const max = ov.max !== undefined ? Number(ov.max) : baseSpec.max;
        const step = ov.step !== undefined ? Number(ov.step) : baseSpec.step;
        if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) || step <= 0 || min > max) {
          errors.push(`Invalid numeric bounds/step for "${key}".`);
          continue;
        }
        if (min < baseSpec.min - 1e-6 || max > baseSpec.max + 1e-6) {
          errors.push(`Bounds for "${key}" ([${min}, ${max}]) exceed registry bounds ([${baseSpec.min}, ${baseSpec.max}]).`);
          continue;
        }
        resolvedParams[key] = Object.freeze({
          ...baseSpec,
          fixed: false,
          min,
          max,
          step,
          value: ov.value !== undefined ? snapParamValue({ ...baseSpec, min, max, step }, ov.value) : baseSpec.baseline,
        });
      }
      activeKeys.push(key);
    }
  }

  const constraints = Object.freeze({
    ...STAGE0_DEFAULTS,
    ...(isPlainObject(cfg.constraints) ? cfg.constraints : {}),
  });
  const scoring = Object.freeze({
    ...SCORING_DEFAULTS,
    ...(isPlainObject(cfg.scoring) ? cfg.scoring : {}),
  });
  const pilotSeeds = Array.isArray(cfg.pilotSeeds)
    ? cfg.pilotSeeds.filter((s) => isPlainObject(s))
    : [];
  for (let i = 0; i < pilotSeeds.length; i++) {
    for (const [k, v] of Object.entries(pilotSeeds[i])) {
      if (LOCKED_NON_ORDERS_KEYS.has(k) && !numClose(v, OPTIMIZER_PARAMS[k].baseline, 1e-4)) {
        errors.push(`pilotSeeds[${i}] cannot override locked parameter "${k}" under TR-277.`);
      }
    }
  }

  if (errors.length) return { ok: false, errors };

  const normalizedConfig = Object.freeze({
    id: typeof cfg.id === 'string' && cfg.id.trim() ? cfg.id.trim() : 'custom-study',
    label: typeof cfg.label === 'string' && cfg.label.trim() ? cfg.label.trim() : 'Custom Traffic Study',
    params: Object.freeze(resolvedParams),
    activeKeys: Object.freeze(activeKeys),
    fixedKeys: Object.freeze(fixedKeys),
    constraints,
    scoring,
    pilotSeeds: Object.freeze(pilotSeeds),
    nsga2: Object.freeze({
      popSize: Number.isInteger(cfg.nsga2?.popSize) && cfg.nsga2.popSize >= 4 ? cfg.nsga2.popSize : 24,
      generations: Number.isInteger(cfg.nsga2?.generations) && cfg.nsga2.generations >= 1 ? cfg.nsga2.generations : 6,
      crossoverRate: Number.isFinite(cfg.nsga2?.crossoverRate) ? cfg.nsga2.crossoverRate : 0.85,
      ...(Number.isFinite(cfg.nsga2?.mutationRate) ? { mutationRate: cfg.nsga2.mutationRate } : {}),
    }),
  });

  return { ok: true, config: normalizedConfig, activeKeys, fixedKeys };
}

/** Resolves effective parameter spec map and active set from either a raw or validated study config. */
function resolveConfigContext(config) {
  if (config?.params && Array.isArray(config.activeKeys)) {
    return {
      params: config.params,
      activeSet: new Set(config.activeKeys),
      constraints: config.constraints ?? STAGE0_DEFAULTS,
    };
  }
  const v = config ? validateStudyConfig(config) : null;
  if (v?.ok) {
    return {
      params: v.config.params,
      activeSet: new Set(v.activeKeys),
      constraints: v.config.constraints,
    };
  }
  return {
    params: OPTIMIZER_PARAMS,
    activeSet: new Set(ACTIVE_ORDERS_PARAM_KEYS),
    constraints: STAGE0_DEFAULTS,
  };
}

// ── Physics Gate A Helper: Engine-Out Downwind Glide-to-29L Reachability ─────

function buildGlideWindCorners(constraints) {
  const xwKt = Math.max(0, constraints.glideWindMaxXwindKt ?? STAGE0_DEFAULTS.glideWindMaxXwindKt);
  const totKt = Math.max(xwKt, constraints.glideWindMaxTotalKt ?? STAGE0_DEFAULTS.glideWindMaxTotalKt);
  const xwAngleDeg = totKt > 0 ? Math.asin(Math.min(1, xwKt / totKt)) * 180 / Math.PI : 90;
  return [
    { id: `xw${xwKt}_019M`, label: `${xwKt} kt @ 019°M`, mag: 19, kt: xwKt },
    { id: `w${totKt}_335M`, label: `${totKt} kt @ ${Math.round((289 + xwAngleDeg) % 360)}°M`, mag: (289 + xwAngleDeg) % 360, kt: totKt },
    { id: `w${totKt}_063M`, label: `${totKt} kt @ ${String(Math.round((109 - xwAngleDeg + 360) % 360)).padStart(3, '0')}°M`, mag: (109 - xwAngleDeg + 360) % 360, kt: totKt },
    { id: `w${totKt}_289M`, label: `${totKt} kt @ 289°M`, mag: 289, kt: totKt },
    { id: `w${totKt}_109M`, label: `${totKt} kt @ 109°M`, mag: 109, kt: totKt },
  ];
}

/**
 * Computes worst-case perpendicular engine-out glide-to-29L reach from left-hand outer downwind across CYMJ wind limits
 * (`25 kt` north crosswind `019°M` + `35 kt` total wind within `25 kt` crosswind, `SOF-37` / `SOF-43`, `TR-277`).
 * Reuses core `energyHeightFt`, `turnRadiusFromBankFt` (in ft/s), `windTriangle`, `iasToTasKt`, and `heightFactor`.
 * Always restores global `weather.js` field temperature in a `finally` block.
 */
export function computeDownwindGlideReach({
  altMslFt,
  downwindKias,
  glideKias,
  nmPer1000Ft,
  tempC = STANDARD_FIELD_TEMP_C,
  constraints = STAGE0_DEFAULTS,
}) {
  const c = { ...STAGE0_DEFAULTS, ...(isPlainObject(constraints) ? constraints : {}) };
  const prevTempC = STANDARD_FIELD_TEMP_C + temperatureKey();
  try {
    setFieldTemperature(tempC);
    const aglTrueFt = Math.max(0, (altMslFt - FIELD_ELEV_FT) * heightFactor(altMslFt));
    const idealZoomFt = Math.max(
      0,
      energyHeightFt(altMslFt, iasToTasKt(downwindKias, altMslFt))
        - energyHeightFt(altMslFt, iasToTasKt(glideKias, altMslFt)),
    );
    const zoomGainFt = (c.glideZoomEfficiency ?? STAGE0_DEFAULTS.glideZoomEfficiency) * idealZoomFt;
    const midAltFt = FIELD_ELEV_FT + 0.5 * (aglTrueFt + zoomGainFt);
    const glideTasKt = iasToTasKt(glideKias, midAltFt);
    const glideRatioAir = nmPer1000Ft * FT_PER_NM / 1000;
    const bankDeg = c.glideTurnBankDeg ?? STAGE0_DEFAULTS.glideTurnBankDeg;
    // turnRadiusFromBankFt expects ft/s (NOT knots).
    const radFt = turnRadiusFromBankFt(ktToFtps(glideTasKt), bankDeg);
    const turnLoad = 1 / Math.cos(bankDeg * Math.PI / 180);
    // Two 90 deg turns (turn-in off downwind toward 29L + lineup onto 29L): extra air distance beyond 2*R straight.
    const turnExtraAirFt = 2 * ((Math.PI / 2) * turnLoad - 1) * radFt;
    const turnLossFt = glideRatioAir > 0 ? turnExtraAirFt / glideRatioAir : 0;
    const reserveFt = turnLossFt + (c.glideReserveAltFt ?? STAGE0_DEFAULTS.glideReserveAltFt);
    const effAltFt = Math.max(0, aglTrueFt + zoomGainFt - reserveFt);
    const trackToRwyDeg = (RUNWAY_29L_TRUE_HDG_DEG + 90) % 360;
    const windCorners = buildGlideWindCorners(c);

    let worstReachFt = Infinity;
    let worstWindId = windCorners[0].id;
    let worstWindLabel = windCorners[0].label;
    for (const wd of windCorners) {
      const wt = windTriangle(trackToRwyDeg, glideTasKt, magneticToTrue(wd.mag), wd.kt);
      const reachFt = wt.canHoldTrack && wt.groundSpeedKt > 0
        ? effAltFt * glideRatioAir * (wt.groundSpeedKt / glideTasKt)
        : 0;
      if (reachFt < worstReachFt) {
        worstReachFt = reachFt;
        worstWindId = wd.id;
        worstWindLabel = wd.label;
      }
    }
    if (!Number.isFinite(worstReachFt)) worstReachFt = 0;

    return {
      reachFt: Math.round(worstReachFt),
      reachNm: roundTo(worstReachFt / FT_PER_NM, 2),
      worstWindId,
      worstWindLabel,
      tempC,
      aglTrueFt: Math.round(aglTrueFt),
      zoomGainFt: Math.round(zoomGainFt),
      turnLossFt: Math.round(turnLossFt),
      reserveFt: Math.round(reserveFt),
      effAltFt: Math.round(effAltFt),
    };
  } finally {
    setFieldTemperature(prevTempC);
  }
}

/** Snaps `raw` inside `[lo, hi]` using `spec`'s discrete grid (clamped within both `spec` and optional `[lo, hi]`). */
function snapBounded(spec, raw, lo = spec.min, hi = spec.max) {
  const effMin = Math.max(spec.min, lo);
  const effMax = Math.min(spec.max, hi);
  if (effMin > effMax) return snapParamValue(spec, Math.max(spec.min, Math.min(spec.max, raw)));
  const step = spec.step > 0 ? spec.step : 1;
  const clamped = Math.max(effMin, Math.min(effMax, raw));
  let k = Math.round((clamped - spec.min) / step);
  let val = spec.min + k * step;
  if (val > effMax + 1e-6) val = spec.min + Math.floor((effMax - spec.min) / step) * step;
  if (val < effMin - 1e-6) val = spec.min + Math.ceil((effMin - spec.min) / step) * step;
  val = Math.max(effMin, Math.min(effMax, val));
  const dec = spec.decimals ?? (spec.unit === 'NM' ? 3 : 0);
  return dec > 0 ? roundTo(val, dec) : Math.round(val);
}

/**
 * Repairs coupled structural and speed invariants in-place on a cloned genome before Stage 0 evaluation.
 * Never mutates the input object; leaves exact baseline values untouched when all invariants already hold.
 */
export function repairGenome(genome, config = null) {
  const { params, activeSet, constraints } = resolveConfigContext(config);
  const g = { ...BASELINE_GENOME };
  const isAct = (k) => activeSet.has(k);

  for (const key of ALL_PARAM_KEYS) {
    const spec = params[key] ?? OPTIMIZER_PARAMS[key];
    if (spec.locked) {
      g[key] = spec.baseline;
      continue;
    }
    if (!isAct(key)) {
      g[key] = spec.fixed && spec.value !== undefined ? spec.value : spec.baseline;
      continue;
    }
    const raw = genome && HAS_OWN.call(genome, key) ? genome[key] : spec.baseline;
    let val = snapParamValue(spec, raw);
    // Keep active numeric values inside the underlying design checker's hard sanity range (e.g. astra downwind <= 18,000 ft).
    if (spec.kind === 'number' && spec.designRange) {
      const [dMin, dMax] = spec.designRange;
      if (val < dMin || val > dMax) {
        val = snapBounded(spec, val, dMin, dMax);
      }
    }
    g[key] = val;
  }

  // 1. Vertical stack between Harvard and Grob patterns (|H - G| >= minPatternStackFt, AIF 26-02).
  const minStack = constraints.minPatternStackFt ?? STAGE0_DEFAULTS.minPatternStackFt;
  if (Math.abs(g['harvard.patternAltFt'] - g['astra.patternAltFt']) < minStack) {
    if (isAct('astra.patternAltFt')) {
      const sp = params['astra.patternAltFt'];
      const below = g['harvard.patternAltFt'] - minStack;
      const above = g['harvard.patternAltFt'] + minStack;
      if (below >= sp.min) g['astra.patternAltFt'] = snapBounded(sp, below, sp.min, below);
      else if (above <= sp.max) g['astra.patternAltFt'] = snapBounded(sp, above, above, sp.max);
    } else if (isAct('harvard.patternAltFt')) {
      const sp = params['harvard.patternAltFt'];
      const above = g['astra.patternAltFt'] + minStack;
      const below = g['astra.patternAltFt'] - minStack;
      if (above <= sp.max) g['harvard.patternAltFt'] = snapBounded(sp, above, above, sp.max);
      else if (below >= sp.min) g['harvard.patternAltFt'] = snapBounded(sp, below, sp.min, below);
    }
  }

  // 2. Own breakout altitude >= own pattern altitude + minBreakoutAbovePatternFt (TR-277).
  const minBoAbove = constraints.minBreakoutAbovePatternFt ?? STAGE0_DEFAULTS.minBreakoutAbovePatternFt;
  if (g['astra.breakoutAltFt'] < g['astra.patternAltFt'] + minBoAbove && isAct('astra.breakoutAltFt')) {
    const sp = params['astra.breakoutAltFt'];
    const need = g['astra.patternAltFt'] + minBoAbove;
    if (need <= sp.max) g['astra.breakoutAltFt'] = snapBounded(sp, need, need, sp.max);
  }
  if (g['harvard.breakoutAltFt'] < g['harvard.patternAltFt'] + minBoAbove && isAct('harvard.breakoutAltFt')) {
    const sp = params['harvard.breakoutAltFt'];
    const need = g['harvard.patternAltFt'] + minBoAbove;
    if (need <= sp.max) g['harvard.breakoutAltFt'] = snapBounded(sp, need, need, sp.max);
  }

  // 3. Breakout vertical stack (|H_bo - G_bo| >= minBreakoutStackFt), respecting own pattern + minBoAbove floor.
  const minBoStack = constraints.minBreakoutStackFt ?? STAGE0_DEFAULTS.minBreakoutStackFt;
  const gBoFloor = g['astra.patternAltFt'] + minBoAbove;
  const hBoFloor = g['harvard.patternAltFt'] + minBoAbove;
  if (Math.abs(g['harvard.breakoutAltFt'] - g['astra.breakoutAltFt']) < minBoStack) {
    if (isAct('astra.breakoutAltFt')) {
      const sp = params['astra.breakoutAltFt'];
      const effMin = Math.max(sp.min, gBoFloor);
      const below = g['harvard.breakoutAltFt'] - minBoStack;
      const above = g['harvard.breakoutAltFt'] + minBoStack;
      if (below >= effMin) g['astra.breakoutAltFt'] = snapBounded(sp, below, effMin, below);
      else if (above <= sp.max) g['astra.breakoutAltFt'] = snapBounded(sp, above, Math.max(effMin, above), sp.max);
      else if (isAct('harvard.breakoutAltFt')) {
        const spH = params['harvard.breakoutAltFt'];
        const hAbove = g['astra.breakoutAltFt'] + minBoStack;
        if (hAbove <= spH.max) g['harvard.breakoutAltFt'] = snapBounded(spH, hAbove, Math.max(spH.min, hBoFloor, hAbove), spH.max);
      }
    } else if (isAct('harvard.breakoutAltFt')) {
      const sp = params['harvard.breakoutAltFt'];
      const effMin = Math.max(sp.min, hBoFloor);
      const above = g['astra.breakoutAltFt'] + minBoStack;
      const below = g['astra.breakoutAltFt'] - minBoStack;
      if (above <= sp.max) g['harvard.breakoutAltFt'] = snapBounded(sp, above, Math.max(effMin, above), sp.max);
      else if (below >= effMin) g['harvard.breakoutAltFt'] = snapBounded(sp, below, effMin, below);
    }
  }

  // 4. Climb-out level alt <= Grob pattern alt, and SI alt <= pattern alt - 200 (never overwrite fixed params).
  if (g['astra.climbOutLevelAltFt'] > g['astra.patternAltFt']) {
    if (isAct('astra.climbOutLevelAltFt')) {
      const sp = params['astra.climbOutLevelAltFt'];
      g['astra.climbOutLevelAltFt'] = snapBounded(sp, g['astra.patternAltFt'], sp.min, g['astra.patternAltFt']);
    } else if (isAct('astra.patternAltFt')) {
      const sp = params['astra.patternAltFt'];
      g['astra.patternAltFt'] = snapBounded(sp, g['astra.climbOutLevelAltFt'], g['astra.climbOutLevelAltFt'], sp.max);
    }
  }
  if (g['astra.straightInAltFt'] > g['astra.patternAltFt'] - 200) {
    if (isAct('astra.straightInAltFt')) {
      const sp = params['astra.straightInAltFt'];
      g['astra.straightInAltFt'] = snapBounded(sp, g['astra.patternAltFt'] - 200, sp.min, g['astra.patternAltFt'] - 200);
    } else if (isAct('astra.patternAltFt')) {
      const sp = params['astra.patternAltFt'];
      g['astra.patternAltFt'] = snapBounded(sp, g['astra.straightInAltFt'] + 200, g['astra.straightInAltFt'] + 200, sp.max);
    }
  }
  if (g['harvard.straightInAltFt'] > g['harvard.patternAltFt'] - 200) {
    if (isAct('harvard.straightInAltFt')) {
      const sp = params['harvard.straightInAltFt'];
      g['harvard.straightInAltFt'] = snapBounded(sp, g['harvard.patternAltFt'] - 200, sp.min, g['harvard.patternAltFt'] - 200);
    } else if (isAct('harvard.patternAltFt')) {
      const sp = params['harvard.patternAltFt'];
      g['harvard.patternAltFt'] = snapBounded(sp, g['harvard.straightInAltFt'] + 200, g['harvard.straightInAltFt'] + 200, sp.max);
    }
  }

  // 5. Gate A repair: clamp active outer downwind inside Cold (-30C) engine-out glide-to-29L reach (TR-277).
  const grobGlideCapFt = computeDownwindGlideReach({
    altMslFt: g['astra.patternAltFt'],
    downwindKias: g['astra.patternDownwindKias'],
    glideKias: constraints.grobCleanGlideKias ?? STAGE0_DEFAULTS.grobCleanGlideKias,
    nmPer1000Ft: constraints.grobCleanGlideNmPer1000Ft ?? STAGE0_DEFAULTS.grobCleanGlideNmPer1000Ft,
    tempC: -30,
    constraints,
  }).reachFt;
  if (isAct('astra.patternDownwindOutFt') && g['astra.patternDownwindOutFt'] > grobGlideCapFt) {
    const sp = params['astra.patternDownwindOutFt'];
    const hi = Math.min(sp.max, sp.designRange ? sp.designRange[1] : sp.max, grobGlideCapFt);
    if (hi >= sp.min) g['astra.patternDownwindOutFt'] = snapBounded(sp, hi, sp.min, hi);
  }
  const harvGlideCapFt = computeDownwindGlideReach({
    altMslFt: g['harvard.patternAltFt'],
    downwindKias: HARVARD_OUTER_DOWNWIND_KIAS,
    glideKias: T6A_GLIDE.clean.kias,
    nmPer1000Ft: T6A_GLIDE.clean.nmPer1000Ft,
    tempC: -30,
    constraints,
  }).reachFt;
  if (isAct('harvard.downwindOutFt') && g['harvard.downwindOutFt'] > harvGlideCapFt) {
    const sp = params['harvard.downwindOutFt'];
    const hi = Math.min(sp.max, sp.designRange ? sp.designRange[1] : sp.max, harvGlideCapFt);
    if (hi >= sp.min) g['harvard.downwindOutFt'] = snapBounded(sp, hi, sp.min, hi);
  }

  // 6. Gate B repair: Window-vs-Base-Leg clearance & Hot/Cold 3 deg SI glide-path intercept (TR-277).
  const min45Clear = constraints.minFinalTurnTo45Ft ?? STAGE0_DEFAULTS.minFinalTurnTo45Ft;
  const minOhbBaseClear = constraints.minFinalTurnToOhbBaseFt ?? STAGE0_DEFAULTS.minFinalTurnToOhbBaseFt;
  const minSiFinalClear = constraints.minFinalTurnToSiFinalFt ?? STAGE0_DEFAULTS.minFinalTurnToSiFinalFt;
  const minCrossClear = constraints.minCrossFleetFinalTurnClearanceFt ?? STAGE0_DEFAULTS.minCrossFleetFinalTurnClearanceFt;
  const minWinSiGap = constraints.minWindowToSiInterceptFt ?? STAGE0_DEFAULTS.minWindowToSiInterceptFt;
  const siRef = HARVARD_STRAIGHT_IN;
  const winBeforeTh = (winNm) => winNm * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
  const maxWinNmForBeforeTh = (maxBeforeThFt) => (maxBeforeThFt + NUMBER_BASE_PAST_THRESHOLD_FT) / FT_PER_NM;

  const prevTempC = STANDARD_FIELD_TEMP_C + temperatureKey();
  const interceptAtTemp = (altFt, tempC) => {
    setFieldTemperature(tempC);
    return interceptOutFt(GLIDE_SLOPE_TAN, altFt);
  };
  try {
    const repairWindowAndBases = ({ winKey, meetKey, sqKey, siBaseKey, siAltKey, patAltKey, sweepEstFt }) => {
      const spWin = params[winKey];
      const spMeet = params[meetKey];
      const spSq = params[sqKey];
      const spSiBase = params[siBaseKey];
      const spSiAlt = params[siAltKey];

      // 6a. Own-fleet OHB 45 join & square leg behind Window + final-turn sweep.
      const needMeet = winBeforeTh(g[winKey]) + sweepEstFt + min45Clear;
      if (g[meetKey] < needMeet) {
        if (isAct(meetKey) && needMeet <= spMeet.max) {
          g[meetKey] = snapBounded(spMeet, needMeet, needMeet, spMeet.max);
        } else if (isAct(winKey)) {
          const maxNm = maxWinNmForBeforeTh(g[meetKey] - sweepEstFt - min45Clear);
          g[winKey] = snapBounded(spWin, maxNm, spWin.min, maxNm);
        }
      }
      const needSq = winBeforeTh(g[winKey]) + sweepEstFt + minOhbBaseClear;
      if (g[sqKey] < needSq) {
        if (isAct(sqKey) && needSq <= spSq.max) {
          g[sqKey] = snapBounded(spSq, needSq, needSq, spSq.max);
        } else if (isAct(winKey)) {
          const maxNm = maxWinNmForBeforeTh(g[sqKey] - sweepEstFt - minOhbBaseClear);
          g[winKey] = snapBounded(spWin, maxNm, spWin.min, maxNm);
        }
      }

      // 6b. Cold (-30C) SI 3 deg intercept outside Window + minWinSiGap.
      const coldIntercept = interceptAtTemp(g[siAltKey], -30);
      const needColdInt = winBeforeTh(g[winKey]) + minWinSiGap;
      if (coldIntercept < needColdInt) {
        // Solve indicated alt needed at -30C for intercept >= needColdInt.
        setFieldTemperature(-30);
        const hfCold = heightFactor(g[siAltKey]);
        const needTrueAlt = THRESHOLD_DATA_ELEV_FT + (needColdInt + NUMBER_BASE_PAST_THRESHOLD_FT) * GLIDE_SLOPE_TAN;
        const needIndAlt = FIELD_ELEV_FT + (needTrueAlt - FIELD_ELEV_FT) / Math.max(0.5, hfCold);
        const maxAllowedSiAlt = Math.min(spSiAlt.max, g[patAltKey] - 200);
        if (isAct(siAltKey) && needIndAlt <= maxAllowedSiAlt) {
          g[siAltKey] = snapBounded(spSiAlt, needIndAlt, needIndAlt, maxAllowedSiAlt);
        } else if (isAct(winKey)) {
          const maxNm = maxWinNmForBeforeTh(coldIntercept - minWinSiGap);
          g[winKey] = snapBounded(spWin, maxNm, spWin.min, maxNm);
        }
      }

      // 6c. SI final rollout outside Hot (+30C) 3 deg intercept + SI_FINAL_GAP_FT AND behind Window + sweep + minSiFinalClear.
      if (siRef) {
        const hotIntercept = interceptAtTemp(g[siAltKey], 30);
        const needSiFinal = Math.max(
          hotIntercept + SI_FINAL_GAP_FT + 50,
          winBeforeTh(g[winKey]) + sweepEstFt + minSiFinalClear,
        );
        const curSiFinal = siRef.finalOutFt + (g[siBaseKey] - siRef.baseFt);
        if (curSiFinal < needSiFinal) {
          const needBase = siRef.baseFt + (needSiFinal - siRef.finalOutFt);
          if (isAct(siBaseKey) && needBase <= spSiBase.max) {
            g[siBaseKey] = snapBounded(spSiBase, needBase, needBase, spSiBase.max);
          } else if (isAct(siAltKey) && curSiFinal < hotIntercept + SI_FINAL_GAP_FT + 50) {
            setFieldTemperature(30);
            const hfHot = heightFactor(g[siAltKey]);
            const maxTrueAlt = THRESHOLD_DATA_ELEV_FT + (curSiFinal - SI_FINAL_GAP_FT - 50 + NUMBER_BASE_PAST_THRESHOLD_FT) * GLIDE_SLOPE_TAN;
            const maxIndAlt = FIELD_ELEV_FT + (maxTrueAlt - FIELD_ELEV_FT) / Math.max(0.5, hfHot);
            if (maxIndAlt >= spSiAlt.min) g[siAltKey] = snapBounded(spSiAlt, maxIndAlt, spSiAlt.min, maxIndAlt);
          } else if (isAct(winKey) && curSiFinal < winBeforeTh(g[winKey]) + sweepEstFt + minSiFinalClear) {
            const maxNm = maxWinNmForBeforeTh(curSiFinal - sweepEstFt - minSiFinalClear);
            g[winKey] = snapBounded(spWin, maxNm, spWin.min, maxNm);
          }
        }
      }
    };

    repairWindowAndBases({
      winKey: 'astra.finalRollOutNm',
      meetKey: 'astra.fortyFiveLegMeetsFt',
      sqKey: 'astra.squareLegFt',
      siBaseKey: 'astra.straightInBaseFt',
      siAltKey: 'astra.straightInAltFt',
      patAltKey: 'astra.patternAltFt',
      sweepEstFt: GROB_FINAL_TURN_SWEEP_EST_FT,
    });
    repairWindowAndBases({
      winKey: 'harvard.windowNm',
      meetKey: 'harvard.fortyFiveMeetsFt',
      sqKey: 'harvard.squareLegFt',
      siBaseKey: 'harvard.straightInBaseFt',
      siAltKey: 'harvard.straightInAltFt',
      patAltKey: 'harvard.patternAltFt',
      sweepEstFt: HARVARD_FINAL_TURN_SWEEP_EST_FT,
    });

    // 6d. Cross-fleet clearance: neither fleet's 45/base/SI-final may sit inside the other fleet's final-turn sweep + 1,000 ft.
    const repairCrossFleet = (otherWinKey, otherSweepFt, meetKey, sqKey, siBaseKey) => {
      const floorFt = winBeforeTh(g[otherWinKey]) + otherSweepFt + minCrossClear;
      if (g[meetKey] < floorFt) {
        if (isAct(meetKey) && floorFt <= params[meetKey].max) {
          g[meetKey] = snapBounded(params[meetKey], floorFt, floorFt, params[meetKey].max);
        } else if (isAct(otherWinKey)) {
          const maxNm = maxWinNmForBeforeTh(g[meetKey] - otherSweepFt - minCrossClear);
          g[otherWinKey] = snapBounded(params[otherWinKey], maxNm, params[otherWinKey].min, maxNm);
        }
      }
      if (g[sqKey] < floorFt) {
        if (isAct(sqKey) && floorFt <= params[sqKey].max) {
          g[sqKey] = snapBounded(params[sqKey], floorFt, floorFt, params[sqKey].max);
        }
      }
      if (siRef) {
        const curSiFinal = siRef.finalOutFt + (g[siBaseKey] - siRef.baseFt);
        if (curSiFinal < floorFt) {
          const needBase = siRef.baseFt + (floorFt - siRef.finalOutFt);
          if (isAct(siBaseKey) && needBase <= params[siBaseKey].max) {
            g[siBaseKey] = snapBounded(params[siBaseKey], needBase, needBase, params[siBaseKey].max);
          } else if (isAct(otherWinKey)) {
            const maxNm = maxWinNmForBeforeTh(curSiFinal - otherSweepFt - minCrossClear);
            g[otherWinKey] = snapBounded(params[otherWinKey], maxNm, params[otherWinKey].min, maxNm);
          }
        }
      }
    };
    repairCrossFleet('harvard.windowNm', HARVARD_FINAL_TURN_SWEEP_EST_FT, 'astra.fortyFiveLegMeetsFt', 'astra.squareLegFt', 'astra.straightInBaseFt');
    repairCrossFleet('astra.finalRollOutNm', GROB_FINAL_TURN_SWEEP_EST_FT, 'harvard.fortyFiveMeetsFt', 'harvard.squareLegFt', 'harvard.straightInBaseFt');
  } finally {
    setFieldTemperature(prevTempC);
  }

  // 7. Way-back 90-45 turn-room invariants (TR-283): enforce both inner 45 deg leg room (>= 0.70 x R_hot)
  // and outer square-leg room (>= 1.45 x R_hot) so neither fleet squeezes into an S-turn or skips the square leg.
  const hwb = HARVARD_WAY_BACK;
  const cornerSlope = hwb ? hwb.cornerOutFt / (hwb.squareLegFt - hwb.fortyFiveMeetsFt) : 1.032;
  const minSqMult = constraints.minSquareRoomRadiusMult ?? STAGE0_DEFAULTS.minSquareRoomRadiusMult;
  const minCorMult = constraints.minCornerOutRadiusMult ?? STAGE0_DEFAULTS.minCornerOutRadiusMult;
  const hotRadiusFt = (kias, altFt, bankDeg) => {
    const savedTemp = STANDARD_FIELD_TEMP_C + temperatureKey();
    try {
      setFieldTemperature(30);
      return turnRadiusFromBankFt(ktToFtps(iasToTasKt(kias, altFt)), bankDeg);
    } finally {
      setFieldTemperature(savedTemp);
    }
  };
  const grobHotR = hotRadiusFt(g['astra.patternDownwindKias'], g['astra.patternAltFt'], 45);
  const harvHotR = hotRadiusFt(HARVARD_OUTER_DOWNWIND_KIAS, g['harvard.patternAltFt'], 60);

  const repairWayBack = (sqKey, meetKey, dwKey, rHotFt, glideCapFt) => {
    const spSq = params[sqKey];
    const spMeet = params[meetKey];
    const spDw = params[dwKey];
    const minCornerOutFt = minCorMult * rHotFt;
    const minSquareRoomFt = minSqMult * rHotFt;
    const minGapFt = Math.max(1519, minCornerOutFt / cornerSlope);
    if (g[meetKey] > g[sqKey] - minGapFt) {
      if (isAct(sqKey) && g[meetKey] + minGapFt <= spSq.max) {
        g[sqKey] = snapBounded(spSq, g[meetKey] + minGapFt, g[meetKey] + minGapFt, spSq.max);
      } else if (isAct(meetKey) && g[sqKey] - minGapFt >= spMeet.min) {
        g[meetKey] = snapBounded(spMeet, g[sqKey] - minGapFt, spMeet.min, g[sqKey] - minGapFt);
      }
    }
    const maxGapForDw = (g[dwKey] - minSquareRoomFt) / cornerSlope;
    if (g[sqKey] - g[meetKey] > maxGapForDw) {
      const targetMeet = g[sqKey] - Math.max(minGapFt, maxGapForDw);
      if (isAct(meetKey) && targetMeet <= g[sqKey] - minGapFt && targetMeet <= spMeet.max && targetMeet >= g[meetKey]) {
        g[meetKey] = snapBounded(spMeet, targetMeet, targetMeet, g[sqKey] - minGapFt);
      } else if (isAct(dwKey)) {
        const needDw = cornerSlope * (g[sqKey] - g[meetKey]) + minSquareRoomFt;
        const dwMax = Math.min(spDw.designRange ? Math.min(spDw.max, spDw.designRange[1]) : spDw.max, glideCapFt);
        if (needDw <= dwMax) {
          g[dwKey] = snapBounded(spDw, needDw, needDw, dwMax);
        } else if (isAct(sqKey)) {
          const targetSq = g[meetKey] + Math.max(minGapFt, maxGapForDw);
          g[sqKey] = snapBounded(spSq, targetSq, g[meetKey] + minGapFt, Math.max(g[meetKey] + minGapFt, targetSq));
        }
      } else if (isAct(sqKey)) {
        const targetSq = g[meetKey] + Math.max(minGapFt, maxGapForDw);
        g[sqKey] = snapBounded(spSq, targetSq, g[meetKey] + minGapFt, Math.max(g[meetKey] + minGapFt, targetSq));
      }
    }
  };
  repairWayBack('astra.squareLegFt', 'astra.fortyFiveLegMeetsFt', 'astra.patternDownwindOutFt', grobHotR, grobGlideCapFt);
  repairWayBack('harvard.squareLegFt', 'harvard.fortyFiveMeetsFt', 'harvard.downwindOutFt', harvHotR, harvGlideCapFt);

  // Post-way-back safety clamp: if way-back pulled 45 or squareLeg inward, ensure active window stays clear behind them.
  const clampWindowBehindBase = (winKey, meetKey, sqKey, sweepEstFt) => {
    if (!isAct(winKey)) return;
    const spWin = params[winKey];
    const maxBeforeTh = Math.min(
      g[meetKey] - sweepEstFt - min45Clear,
      g[sqKey] - sweepEstFt - minOhbBaseClear,
    );
    if (winBeforeTh(g[winKey]) > maxBeforeTh) {
      const maxNm = maxWinNmForBeforeTh(maxBeforeTh);
      g[winKey] = snapBounded(spWin, maxNm, spWin.min, maxNm);
    }
  };
  clampWindowBehindBase('astra.finalRollOutNm', 'astra.fortyFiveLegMeetsFt', 'astra.squareLegFt', GROB_FINAL_TURN_SWEEP_EST_FT);
  clampWindowBehindBase('harvard.windowNm', 'harvard.fortyFiveMeetsFt', 'harvard.squareLegFt', HARVARD_FINAL_TURN_SWEEP_EST_FT);

  // 8. Speed ordering invariants (never overwrite fixed params).
  if (g['astra.thresholdKias'] > g['astra.finalTurnKias']) {
    if (isAct('astra.thresholdKias')) {
      const sp = params['astra.thresholdKias'];
      g['astra.thresholdKias'] = snapBounded(sp, g['astra.finalTurnKias'], sp.min, g['astra.finalTurnKias']);
    } else if (isAct('astra.finalTurnKias')) {
      const sp = params['astra.finalTurnKias'];
      g['astra.finalTurnKias'] = snapBounded(sp, g['astra.thresholdKias'], g['astra.thresholdKias'], sp.max);
    }
  }
  if (g['astra.finalTurnKias'] > g['astra.initialKias']) {
    if (isAct('astra.finalTurnKias')) {
      const sp = params['astra.finalTurnKias'];
      g['astra.finalTurnKias'] = snapBounded(sp, g['astra.initialKias'], sp.min, g['astra.initialKias']);
    } else if (isAct('astra.initialKias')) {
      const sp = params['astra.initialKias'];
      g['astra.initialKias'] = snapBounded(sp, g['astra.finalTurnKias'], g['astra.finalTurnKias'], sp.max);
    }
  }
  const siThKias = AI.straightInThresholdKias.value;
  if (g['astra.straightInGlideKias'] < siThKias && isAct('astra.straightInGlideKias')) {
    const sp = params['astra.straightInGlideKias'];
    g['astra.straightInGlideKias'] = snapBounded(sp, siThKias, siThKias, sp.max);
  }
  if (g['astra.straightInGlideKias'] > g['astra.straightInRejoinKias']) {
    if (isAct('astra.straightInRejoinKias')) {
      const sp = params['astra.straightInRejoinKias'];
      g['astra.straightInRejoinKias'] = snapBounded(sp, g['astra.straightInGlideKias'], g['astra.straightInGlideKias'], sp.max);
    } else if (isAct('astra.straightInGlideKias')) {
      const sp = params['astra.straightInGlideKias'];
      g['astra.straightInGlideKias'] = snapBounded(sp, g['astra.straightInRejoinKias'], sp.min, g['astra.straightInRejoinKias']);
    }
  }
  if (g['harvard.thresholdKias'] > g['harvard.finalTurnKias']) {
    if (isAct('harvard.thresholdKias')) {
      const sp = params['harvard.thresholdKias'];
      g['harvard.thresholdKias'] = snapBounded(sp, g['harvard.finalTurnKias'], sp.min, g['harvard.finalTurnKias']);
    } else if (isAct('harvard.finalTurnKias')) {
      const sp = params['harvard.finalTurnKias'];
      g['harvard.finalTurnKias'] = snapBounded(sp, g['harvard.thresholdKias'], g['harvard.thresholdKias'], sp.max);
    }
  }

  return g;
}

// ── 2. Design & Policy Materializer ──────────────────────────────────────────

function buildRawDesignFromGenome(genome, scope, startDesign, name) {
  const inputs = {};
  for (const [field, def] of Object.entries(startDesign.inputs)) {
    const key = `${scope}.${field}`;
    const hasVal = genome && HAS_OWN.call(genome, key) && genome[key] !== undefined;
    inputs[field] = { value: hasVal ? genome[key] : def.value };
  }
  const marks = {};
  for (const [field, def] of Object.entries(startDesign.marks ?? {})) {
    marks[field] = { value: def.value };
  }
  return { name, inputs, marks };
}

function extractRawPolicyFromGenome(genome) {
  const out = {};
  for (const spec of PARAM_LIST) {
    if (spec.scope !== 'policy') continue;
    out[spec.field] = genome && HAS_OWN.call(genome, spec.key) ? genome[spec.key] : spec.baseline;
  }
  return normalizePolicy(out);
}

/**
 * Always constructs full vetted `{ ok, astraDesign, harvardDesign, policy, astraVet, harvardVet, errors }`
 * ready for `designToText` export and Stage 0 validation.
 */
export function buildVettedDesignObjects(genome, label = 'Candidate') {
  const g = { ...BASELINE_GENOME, ...(isPlainObject(genome) ? genome : {}) };
  const rawAstra = buildRawDesignFromGenome(g, 'astra', ASTRA_START_DESIGN, `${label} — Grob`);
  const rawHarvard = buildRawDesignFromGenome(g, 'harvard', HARVARD_START_DESIGN, `${label} — Harvard`);
  const astraVet = vetDesign(rawAstra, `${label} — Grob`, GROB_DESIGNS);
  const harvardVet = vetDesign(rawHarvard, `${label} — Harvard`, HARVARD_DESIGNS);
  const policy = extractRawPolicyFromGenome(g);
  const errors = [];
  if (!astraVet.ok) errors.push(`Grob design: ${astraVet.message}`);
  if (!harvardVet.ok) errors.push(`Harvard design: ${harvardVet.message}`);
  return {
    ok: errors.length === 0,
    astraDesign: astraVet.ok ? astraVet.design : null,
    harvardDesign: harvardVet.ok ? harvardVet.design : null,
    policy,
    astraVet,
    harvardVet,
    errors,
  };
}

/**
 * Materializes `{ astraDesign, harvardDesign, policy }` for `buildScenarioSetup` / `runMonteCarloScenario`,
 * returning `null` for any scope unchanged from published baseline so `verify.mjs` baseline parity stays bit-exact.
 */
export function genomeToDesignsAndPolicy(genome, label = 'Candidate') {
  const g = { ...BASELINE_GENOME, ...(isPlainObject(genome) ? genome : {}) };
  const diffs = diffFromBaseline(g);
  const hasAstraDiff = diffs.some((d) => d.scope === 'astra');
  const hasHarvardDiff = diffs.some((d) => d.scope === 'harvard');
  const vetted = buildVettedDesignObjects(g, label);
  const policy = isDefaultPolicy(vetted.policy) ? null : vetted.policy;
  return {
    astraDesign: hasAstraDiff ? vetted.astraDesign : null,
    harvardDesign: hasHarvardDiff ? vetted.harvardDesign : null,
    policy,
  };
}

// ── 3. Stage 0 — 6-Corner Wind/Temp Flyability Gate ──────────────────────────

/** Wings-level stabilized final time (s) from Window to 29L threshold in a corner's wind & density altitude. */
function stabilizedFinalTimeSec({ windowNm, finalTurnKias, thresholdKias, corner }) {
  const distToThresholdFt = windowNm * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
  if (!(distToThresholdFt > 0)) return 0;
  const avgIasKt = 0.5 * (finalTurnKias + thresholdKias);
  const midAltFt = THRESHOLD_DATA_ELEV_FT + 0.5 * windowNm * FT_PER_NM * GLIDE_SLOPE_TAN;
  const tasKt = iasToTasKt(avgIasKt, midAltFt);
  const wt = windTriangle(RUNWAY_29L_TRUE_HDG_DEG, tasKt, corner.windFromDeg, corner.windKt);
  if (!wt.canHoldTrack || !(wt.groundSpeedKt > 1)) return 0;
  return distToThresholdFt / ktToFtps(wt.groundSpeedKt);
}

/** Verifies every point in a track is finite and the touchdown point lies on 29L within lat/alt bounds. */
function checkTrackEndpoints(points, label, maxLatMissFt, maxAltMissFt) {
  if (!Array.isArray(points) || points.length < 4) {
    return `${label}: empty or truncated track.`;
  }
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.alt) || !Number.isFinite(p.kt)) {
      return `${label}: non-finite coordinate at sample ${i}.`;
    }
  }
  const end = points[points.length - 1];
  const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, end);
  if (off.alongFt < -50 || off.alongFt > RUNWAY_29L_LEN_FT + 50) {
    return `${label}: touchdown along-runway ${Math.round(off.alongFt)} ft outside 29L.`;
  }
  if (Math.abs(off.crossFt) > maxLatMissFt) {
    return `${label}: touchdown lateral miss ${Math.round(Math.abs(off.crossFt))} ft > ${maxLatMissFt} ft.`;
  }
  const altMiss = Math.abs(end.alt - THRESHOLD_DATA_ELEV_FT);
  if (altMiss > maxAltMissFt) {
    return `${label}: touchdown altitude miss ${Math.round(altMiss)} ft > ${maxAltMissFt} ft.`;
  }
  return null;
}

/**
 * Average descent air flight-path angle (deg, positive downward) over a flown track's `final_turn` phase in a given
 * wind (TR-284, Decision #1a): compares true altitude drop against true air distance (`tas * dt`) so headwind/tailwind
 * ground-track shortening never masks an unflyably steep idle descent (e.g. M3·F3 4,500 -> 2,091 ft at ~18.9 deg).
 */
export function measureFinalTurnAvgAirFpaDeg(points, windFromDeg = 360, windKt = 0) {
  if (!Array.isArray(points) || points.length < 2) return null;
  let airFt = 0, trueDropFt = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    if (!a || !b || a.phase !== 'final_turn') continue;
    const ds = Math.hypot(b.x - a.x, b.y - a.y);
    if (!(ds > 0.5)) continue;
    const alt = 0.5 * (a.alt + b.alt);
    const kias = 0.5 * (a.kt + b.kt);
    const tasKt = iasToTasKt(kias, alt);
    const tasFtps = ktToFtps(tasKt);
    const trkDeg = compassDegFromVector(b.x - a.x, b.y - a.y);
    const gsKt = Math.max(10, windTriangle(trkDeg, tasKt, windFromDeg, windKt).groundSpeedKt);
    const dt = ds / ktToFtps(gsKt);
    airFt += tasFtps * dt;
    trueDropFt += (a.alt - b.alt) * heightFactor(alt);
  }
  if (!(airFt > 1)) return null;
  return roundTo(Math.atan2(trueDropFt, airFt) * 180 / Math.PI, 2);
}

/** Furthest-aft distance before 29L threshold (ft) swept by `final_turn` / `perch` points on a flown track. */
function measureFinalTurnBackFt(points, fallbackFt) {
  let maxBack = fallbackFt;
  if (!Array.isArray(points)) return maxBack;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!pt || (pt.phase !== 'final_turn' && pt.phase !== 'perch')) continue;
    const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, pt);
    if (-off.alongFt > maxBack) maxBack = -off.alongFt;
  }
  return maxBack;
}

/**
 * Stage 0 static + physics-based Gate A (engine-out downwind glide reach) + 6-corner wind/temp flyability
 * & Gate B (Window-vs-Base-Leg clearance) gate (`TR-275`, `TR-277`, Spec 4.24).
 * Saves and restores global `weather.js` field temperature in a `finally` block so Stage 0 never leaks state.
 */
export function evaluateStage0(genome, constraints = STAGE0_DEFAULTS) {
  const c = { ...STAGE0_DEFAULTS, ...(isPlainObject(constraints) ? constraints : {}) };
  const g = { ...BASELINE_GENOME, ...(isPlainObject(genome) ? genome : {}) };
  const reasons = [];

  // 1. Fast static spacing floor, altitude envelope, airspace outer bounds, vertical stacks, and design vetting.
  if (g['policy.finalSpacingFt'] < c.minFinalSpacingFt) {
    reasons.push(`Final spacing minimum (${Math.round(g['policy.finalSpacingFt'])} ft) below WFO AL6.2 floor (${c.minFinalSpacingFt} ft).`);
  }
  if (g['astra.patternAltFt'] < c.minGrobPatternAltFt) {
    reasons.push(`Grob pattern alt (${Math.round(g['astra.patternAltFt'])} ft MSL) below ${c.minGrobPatternAltFt} ft MSL (~1,000 ft AGL floor).`);
  }
  if (g['harvard.patternAltFt'] > c.maxHarvardPatternAltFt) {
    reasons.push(`Harvard pattern alt (${Math.round(g['harvard.patternAltFt'])} ft MSL) exceeds ${c.maxHarvardPatternAltFt} ft MSL cap.`);
  }
  if (g['harvard.breakoutAltFt'] > c.maxHarvardBreakoutAltFt) {
    reasons.push(`Harvard breakout alt (${Math.round(g['harvard.breakoutAltFt'])} ft MSL) exceeds ${c.maxHarvardBreakoutAltFt} ft MSL cap.`);
  }
  if (g['astra.breakoutAltFt'] < g['astra.patternAltFt'] + c.minBreakoutAbovePatternFt) {
    reasons.push(`Grob breakout alt (${Math.round(g['astra.breakoutAltFt'])} ft) must be at least ${c.minBreakoutAbovePatternFt} ft above Grob pattern alt (${Math.round(g['astra.patternAltFt'])} ft).`);
  }
  if (g['harvard.breakoutAltFt'] < g['harvard.patternAltFt'] + c.minBreakoutAbovePatternFt) {
    reasons.push(`Harvard breakout alt (${Math.round(g['harvard.breakoutAltFt'])} ft) must be at least ${c.minBreakoutAbovePatternFt} ft above Harvard pattern alt (${Math.round(g['harvard.patternAltFt'])} ft).`);
  }
  if (g['astra.squareLegFt'] > c.maxOhbBaseFt) {
    reasons.push(`Grob OHB square leg (${Math.round(g['astra.squareLegFt'])} ft) exceeds CYMJ cap (${c.maxOhbBaseFt} ft).`);
  }
  if (g['harvard.squareLegFt'] > c.maxOhbBaseFt) {
    reasons.push(`Harvard OHB square leg (${Math.round(g['harvard.squareLegFt'])} ft) exceeds CYMJ cap (${c.maxOhbBaseFt} ft).`);
  }
  if (g['astra.straightInBaseFt'] > c.maxSiBaseFt) {
    reasons.push(`Grob SI base (${Math.round(g['astra.straightInBaseFt'])} ft) exceeds CYMJ cap (${c.maxSiBaseFt} ft).`);
  }
  if (g['harvard.straightInBaseFt'] > c.maxSiBaseFt) {
    reasons.push(`Harvard SI base (${Math.round(g['harvard.straightInBaseFt'])} ft) exceeds CYMJ cap (${c.maxSiBaseFt} ft).`);
  }
  if (g['astra.finalRollOutNm'] < c.minWindowNm) {
    reasons.push(`Grob window (${g['astra.finalRollOutNm']} NM) below minimum (${c.minWindowNm} NM).`);
  }
  if (g['harvard.windowNm'] < c.minWindowNm) {
    reasons.push(`Harvard window (${g['harvard.windowNm']} NM) below minimum (${c.minWindowNm} NM).`);
  }
  const patStackFt = Math.abs(g['harvard.patternAltFt'] - g['astra.patternAltFt']);
  if (patStackFt < c.minPatternStackFt) {
    reasons.push(`Same-side pattern vertical stack (${patStackFt} ft) below ${c.minPatternStackFt} ft (AIF 26-02).`);
  }
  const boStackFt = Math.abs(g['harvard.breakoutAltFt'] - g['astra.breakoutAltFt']);
  if (boStackFt < c.minBreakoutStackFt) {
    reasons.push(`Breakout vertical stack (${boStackFt} ft) below ${c.minBreakoutStackFt} ft.`);
  }

  // 2. Gate A (TR-277): Engine-out downwind glide-to-29L reachability across CYMJ wind limits & temperatures.
  const glideTemps = [STANDARD_FIELD_TEMP_C, 30, -30];
  let worstGrobGlide = null;
  let worstHarvGlide = null;
  for (const tempC of glideTemps) {
    const gr = computeDownwindGlideReach({
      altMslFt: g['astra.patternAltFt'],
      downwindKias: g['astra.patternDownwindKias'],
      glideKias: c.grobCleanGlideKias,
      nmPer1000Ft: c.grobCleanGlideNmPer1000Ft,
      tempC,
      constraints: c,
    });
    if (!worstGrobGlide || gr.reachFt < worstGrobGlide.reachFt) worstGrobGlide = gr;

    const hr = computeDownwindGlideReach({
      altMslFt: g['harvard.patternAltFt'],
      downwindKias: HARVARD_OUTER_DOWNWIND_KIAS,
      glideKias: T6A_GLIDE.clean.kias,
      nmPer1000Ft: T6A_GLIDE.clean.nmPer1000Ft,
      tempC,
      constraints: c,
    });
    if (!worstHarvGlide || hr.reachFt < worstHarvGlide.reachFt) worstHarvGlide = hr;
  }
  const glideReach = { grob: worstGrobGlide, harvard: worstHarvGlide };
  if (g['astra.patternDownwindOutFt'] > worstGrobGlide.reachFt) {
    reasons.push(
      `Grob downwind (${Math.round(g['astra.patternDownwindOutFt'])} ft / ${(g['astra.patternDownwindOutFt'] / FT_PER_NM).toFixed(2)} NM) exceeds engine-out glide reach to 29L (${worstGrobGlide.reachFt} ft / ${worstGrobGlide.reachNm} NM at ${Math.round(g['astra.patternAltFt'])} ft MSL, ${worstGrobGlide.worstWindLabel}, ${worstGrobGlide.tempC}°C).`,
    );
  }
  if (g['harvard.downwindOutFt'] > worstHarvGlide.reachFt) {
    reasons.push(
      `Harvard downwind (${Math.round(g['harvard.downwindOutFt'])} ft / ${(g['harvard.downwindOutFt'] / FT_PER_NM).toFixed(2)} NM) exceeds engine-out glide reach to 29L (${worstHarvGlide.reachFt} ft / ${worstHarvGlide.reachNm} NM at ${Math.round(g['harvard.patternAltFt'])} ft MSL, ${worstHarvGlide.worstWindLabel}, ${worstHarvGlide.tempC}°C).`,
    );
  }

  // Gate C analytical 90-45 turn-room check (TR-283): both fleets need a clean square-leg room (>= 1.45 x R_hot)
  // and a clean 45 deg corner offset (>= 0.70 x R_hot) so neither fleet skips square or S-turns onto 45/Initial.
  {
    const hwb = HARVARD_WAY_BACK;
    const cornerSlope = hwb ? hwb.cornerOutFt / (hwb.squareLegFt - hwb.fortyFiveMeetsFt) : 1.032;
    const prevT = STANDARD_FIELD_TEMP_C + temperatureKey();
    let grobHotR = 0;
    let harvHotR = 0;
    try {
      setFieldTemperature(30);
      grobHotR = turnRadiusFromBankFt(ktToFtps(iasToTasKt(g['astra.patternDownwindKias'], g['astra.patternAltFt'])), 45);
      harvHotR = turnRadiusFromBankFt(ktToFtps(iasToTasKt(HARVARD_OUTER_DOWNWIND_KIAS, g['harvard.patternAltFt'])), 60);
    } finally {
      setFieldTemperature(prevT);
    }
    const checkWayBackRoom = (fleetLabel, dwFt, sqFt, meetFt, rHotFt) => {
      const cornerOutFt = cornerSlope * (sqFt - meetFt);
      const minCornerOutFt = c.minCornerOutRadiusMult * rHotFt;
      const minSqRoomFt = c.minSquareRoomRadiusMult * rHotFt;
      if (cornerOutFt < minCornerOutFt) {
        reasons.push(`${fleetLabel} 90-45 corner (${Math.round(cornerOutFt)} ft out) is too close to centreline (< ${Math.round(minCornerOutFt)} ft min for clean 45° intercept).`);
      }
      if (dwFt - cornerOutFt < minSqRoomFt) {
        reasons.push(`${fleetLabel} 90-45 square leg room (${Math.round(dwFt - cornerOutFt)} ft from ${(dwFt / FT_PER_NM).toFixed(2)} NM DW to ${Math.round(cornerOutFt)} ft corner) is too tight (< ${Math.round(minSqRoomFt)} ft min to avoid S-turn overshoot).`);
      }
    };
    checkWayBackRoom('Grob', g['astra.patternDownwindOutFt'], g['astra.squareLegFt'], g['astra.fortyFiveLegMeetsFt'], grobHotR);
    checkWayBackRoom('Harvard', g['harvard.downwindOutFt'], g['harvard.squareLegFt'], g['harvard.fortyFiveMeetsFt'], harvHotR);
  }

  const vetted = buildVettedDesignObjects(g, 'Stage0');
  if (!vetted.ok) {
    reasons.push(...vetted.errors);
  } else {
    if (vetted.astraVet.check.flagged.length > 0) reasons.push(...vetted.astraVet.check.flagged);
    if (vetted.astraVet.check.problem) reasons.push(vetted.astraVet.check.problem);
    if (vetted.harvardVet.check.flagged.length > 0) reasons.push(...vetted.harvardVet.check.flagged);
    if (vetted.harvardVet.check.problem) reasons.push(vetted.harvardVet.check.problem);
  }

  if (reasons.length > 0) {
    return { ok: false, reasons, corners: [], glideReach };
  }

  const { astraDesign, harvardDesign } = genomeToDesignsAndPolicy(g, 'Stage0');
  const cornerResults = [];
  const flags = [];
  let soloOhb = null;
  const prevTempC = STANDARD_FIELD_TEMP_C + temperatureKey();
  const grobWinBeforeThFt = g['astra.finalRollOutNm'] * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
  const harvWinBeforeThFt = g['harvard.windowNm'] * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
  const siRef = HARVARD_STRAIGHT_IN;
  const grobSiFinalOutFt = siRef ? siRef.finalOutFt + (g['astra.straightInBaseFt'] - siRef.baseFt) : null;
  const harvSiFinalOutFt = siRef ? siRef.finalOutFt + (g['harvard.straightInBaseFt'] - siRef.baseFt) : null;

  try {
    for (const corner of STAGE0_CORNERS) {
      setFieldTemperature(corner.fieldTempC);
      const cornerIssues = [];
      const cornerFlags = [];

      // Wings-level stabilized final duration check (both fleets, shared core windTriangle + iasToTasKt).
      const grobFinalSec = stabilizedFinalTimeSec({
        windowNm: g['astra.finalRollOutNm'],
        finalTurnKias: g['astra.finalTurnKias'],
        thresholdKias: g['astra.thresholdKias'],
        corner,
      });
      const harvardFinalSec = stabilizedFinalTimeSec({
        windowNm: g['harvard.windowNm'],
        finalTurnKias: g['harvard.finalTurnKias'],
        thresholdKias: g['harvard.thresholdKias'],
        corner,
      });
      if (grobFinalSec < c.minStabilizedFinalSec) {
        cornerIssues.push(`Grob stabilized final ${grobFinalSec.toFixed(1)} s < ${c.minStabilizedFinalSec} s.`);
      }
      if (harvardFinalSec < c.minStabilizedFinalSec) {
        cornerIssues.push(`Harvard stabilized final ${harvardFinalSec.toFixed(1)} s < ${c.minStabilizedFinalSec} s.`);
      }

      const setup = buildScenarioSetup({
        scenarioId: `stage0_${corner.id}`,
        seed: 1,
        track: 'tower_on',
        regime: 'standard_ohb',
        harvards: 0,
        grobs: 0,
        windBucket: corner.id,
        windFromMagDeg: corner.windFromMagDeg,
        windFromDeg: corner.windFromDeg,
        windKt: corner.windKt,
        fieldTempC: corner.fieldTempC,
        tempTag: tempTagFromTempC(corner.fieldTempC),
        durationSec: 60,
        warmupSec: 0,
        deconflict: true,
        proceduresOnly: false,
        astraDesign,
        harvardDesign,
      });
      createSim(setup, { seed: 1, headless: true });
      const opt = Object.freeze({ ...simRouteOptions(setup), frozenRoutes: true, skipDrawnAttitude: true });

      const pat1 = setup.routes.find((r) => r.id === 'PAT1');
      const patAstra = setup.routes.find((r) => r.id === 'PAT_ASTRA');

      // Harvard PAT1 flown circuit build verification.
      const harvPath = pat1 ? routePath(pat1, opt) : null;
      const harvPts = harvPath?.points ?? null;
      if (!harvPts) {
        cornerIssues.push('Harvard PAT1 path failed to build.');
      } else {
        if (harvPts.tight) {
          cornerIssues.push(`Harvard tight turn on ${harvPts.tight.words ?? 'final turn'} (needs ${harvPts.tight.neededBankDeg}° > max ${harvPts.tight.mostBankDeg}°).`);
        }
        if (Number.isFinite(harvPts.missFt) && harvPts.missFt > WINDOW_MISS_LIMIT_FT) {
          cornerIssues.push(`Harvard misses window by ${Math.round(harvPts.missFt)} ft (> ${WINDOW_MISS_LIMIT_FT} ft).`);
        }
        const epErr = checkTrackEndpoints(harvPts, 'Harvard PAT1', c.maxThresholdLatMissFt, c.maxThresholdAltMissFt);
        if (epErr) cornerIssues.push(epErr);
      }

      // Grob PAT_ASTRA flown circuit build verification.
      const astraPath = patAstra ? routePath(patAstra, opt) : null;
      const built = astraPath?.built ?? null;
      if (!built || built.problem) {
        cornerIssues.push(`Grob PAT_ASTRA build problem: ${built?.problem ?? 'no flown build returned'}.`);
      } else {
        if (Array.isArray(built.tightLegs) && built.tightLegs.length > 0) {
          const legs = built.tightLegs.map((t) => `${t.words ?? t.leg} (${t.neededBankDeg}° > ${t.mostBankDeg}°)`).join('; ');
          cornerIssues.push(`Grob tight turn(s): ${legs}.`);
        }
        const missFt = Math.max(built.windowMissFt ?? 0, built.missFt ?? 0);
        if (missFt > WINDOW_MISS_LIMIT_FT) {
          cornerIssues.push(`Grob misses window by ${Math.round(missFt)} ft (> ${WINDOW_MISS_LIMIT_FT} ft).`);
        }
        const lapErr = checkTrackEndpoints(built.track, 'Grob lap', c.maxThresholdLatMissFt, c.maxThresholdAltMissFt);
        if (lapErr) cornerIssues.push(lapErr);
        const ohErr = checkTrackEndpoints(built.fromInitial, 'Grob overhead', c.maxThresholdLatMissFt, c.maxThresholdAltMissFt);
        if (ohErr) cornerIssues.push(ohErr);
      }

      // 3. Gate B (TR-277): Window-vs-Base-Leg clearance using actual flown final_turn/perch aft sweep & corner temp 3 deg SI intercept.
      const harvFinalTurnBackFt = measureFinalTurnBackFt(harvPts, harvWinBeforeThFt);
      const grobFinalTurnBackFt = measureFinalTurnBackFt(built?.fromInitial, grobWinBeforeThFt);
      const grobSiInterceptFt = interceptOutFt(GLIDE_SLOPE_TAN, g['astra.straightInAltFt']);
      const harvSiInterceptFt = interceptOutFt(GLIDE_SLOPE_TAN, g['harvard.straightInAltFt']);

      // Own-fleet OHB 45 & square/base clearance behind flown final-turn sweep.
      if (g['astra.fortyFiveLegMeetsFt'] < grobFinalTurnBackFt + c.minFinalTurnTo45Ft) {
        cornerIssues.push(`Grob OHB 45° join (${Math.round(g['astra.fortyFiveLegMeetsFt'])} ft) conflicts with Grob final-turn sweep (${Math.round(grobFinalTurnBackFt)} ft + ${c.minFinalTurnTo45Ft} ft clearance).`);
      }
      if (g['astra.squareLegFt'] < grobFinalTurnBackFt + c.minFinalTurnToOhbBaseFt) {
        cornerIssues.push(`Grob OHB base/square leg (${Math.round(g['astra.squareLegFt'])} ft) conflicts with Grob final-turn sweep (${Math.round(grobFinalTurnBackFt)} ft + ${c.minFinalTurnToOhbBaseFt} ft clearance).`);
      }
      if (g['harvard.fortyFiveMeetsFt'] < harvFinalTurnBackFt + c.minFinalTurnTo45Ft) {
        cornerIssues.push(`Harvard OHB 45° join (${Math.round(g['harvard.fortyFiveMeetsFt'])} ft) conflicts with Harvard final-turn sweep (${Math.round(harvFinalTurnBackFt)} ft + ${c.minFinalTurnTo45Ft} ft clearance).`);
      }
      if (g['harvard.squareLegFt'] < harvFinalTurnBackFt + c.minFinalTurnToOhbBaseFt) {
        cornerIssues.push(`Harvard OHB base/square leg (${Math.round(g['harvard.squareLegFt'])} ft) conflicts with Harvard final-turn sweep (${Math.round(harvFinalTurnBackFt)} ft + ${c.minFinalTurnToOhbBaseFt} ft clearance).`);
      }

      // Own-fleet SI final rollout clearance behind flown final-turn sweep & Hot/Cold 3 deg glide-path intercept.
      if (grobSiFinalOutFt !== null) {
        if (grobSiFinalOutFt < grobFinalTurnBackFt + c.minFinalTurnToSiFinalFt) {
          cornerIssues.push(`Grob SI final rollout (${Math.round(grobSiFinalOutFt)} ft) conflicts with Grob final-turn sweep (${Math.round(grobFinalTurnBackFt)} ft + ${c.minFinalTurnToSiFinalFt} ft clearance).`);
        }
        if (grobSiFinalOutFt - grobSiInterceptFt < SI_FINAL_GAP_FT) {
          cornerIssues.push(`Grob SI final rollout (${Math.round(grobSiFinalOutFt)} ft) leaves ${Math.round(grobSiFinalOutFt - grobSiInterceptFt)} ft before 3° glidepath intercept (${Math.round(grobSiInterceptFt)} ft, min ${SI_FINAL_GAP_FT} ft).`);
        }
      }
      if (harvSiFinalOutFt !== null) {
        if (harvSiFinalOutFt < harvFinalTurnBackFt + c.minFinalTurnToSiFinalFt) {
          cornerIssues.push(`Harvard SI final rollout (${Math.round(harvSiFinalOutFt)} ft) conflicts with Harvard final-turn sweep (${Math.round(harvFinalTurnBackFt)} ft + ${c.minFinalTurnToSiFinalFt} ft clearance).`);
        }
        if (harvSiFinalOutFt - harvSiInterceptFt < SI_FINAL_GAP_FT) {
          cornerIssues.push(`Harvard SI final rollout (${Math.round(harvSiFinalOutFt)} ft) leaves ${Math.round(harvSiFinalOutFt - harvSiInterceptFt)} ft before 3° glidepath intercept (${Math.round(harvSiInterceptFt)} ft, min ${SI_FINAL_GAP_FT} ft).`);
        }
      }
      if (grobSiInterceptFt < grobWinBeforeThFt + c.minWindowToSiInterceptFt) {
        cornerIssues.push(`Grob 3° SI glidepath intercept (${Math.round(grobSiInterceptFt)} ft) too close to Grob window (${Math.round(grobWinBeforeThFt)} ft + ${c.minWindowToSiInterceptFt} ft clearance).`);
      }
      if (harvSiInterceptFt < harvWinBeforeThFt + c.minWindowToSiInterceptFt) {
        cornerIssues.push(`Harvard 3° SI glidepath intercept (${Math.round(harvSiInterceptFt)} ft) too close to Harvard window (${Math.round(harvWinBeforeThFt)} ft + ${c.minWindowToSiInterceptFt} ft clearance).`);
      }

      // Cross-fleet base-leg clearance behind the other fleet's final-turn sweep.
      if (g['astra.fortyFiveLegMeetsFt'] < harvFinalTurnBackFt + c.minCrossFleetFinalTurnClearanceFt) {
        cornerIssues.push(`Grob OHB 45° join (${Math.round(g['astra.fortyFiveLegMeetsFt'])} ft) conflicts with Harvard final-turn sweep (${Math.round(harvFinalTurnBackFt)} ft + ${c.minCrossFleetFinalTurnClearanceFt} ft cross-fleet clearance).`);
      }
      if (g['astra.squareLegFt'] < harvFinalTurnBackFt + c.minCrossFleetFinalTurnClearanceFt) {
        cornerIssues.push(`Grob OHB base/square leg (${Math.round(g['astra.squareLegFt'])} ft) conflicts with Harvard final-turn sweep (${Math.round(harvFinalTurnBackFt)} ft + ${c.minCrossFleetFinalTurnClearanceFt} ft cross-fleet clearance).`);
      }
      if (grobSiFinalOutFt !== null && grobSiFinalOutFt < harvFinalTurnBackFt + c.minCrossFleetFinalTurnClearanceFt) {
        cornerIssues.push(`Grob SI final rollout (${Math.round(grobSiFinalOutFt)} ft) conflicts with Harvard final-turn sweep (${Math.round(harvFinalTurnBackFt)} ft + ${c.minCrossFleetFinalTurnClearanceFt} ft cross-fleet clearance).`);
      }
      if (g['harvard.fortyFiveMeetsFt'] < grobFinalTurnBackFt + c.minCrossFleetFinalTurnClearanceFt) {
        cornerIssues.push(`Harvard OHB 45° join (${Math.round(g['harvard.fortyFiveMeetsFt'])} ft) conflicts with Grob final-turn sweep (${Math.round(grobFinalTurnBackFt)} ft + ${c.minCrossFleetFinalTurnClearanceFt} ft cross-fleet clearance).`);
      }
      if (g['harvard.squareLegFt'] < grobFinalTurnBackFt + c.minCrossFleetFinalTurnClearanceFt) {
        cornerIssues.push(`Harvard OHB base/square leg (${Math.round(g['harvard.squareLegFt'])} ft) conflicts with Grob final-turn sweep (${Math.round(grobFinalTurnBackFt)} ft + ${c.minCrossFleetFinalTurnClearanceFt} ft cross-fleet clearance).`);
      }
      if (harvSiFinalOutFt !== null && harvSiFinalOutFt < grobFinalTurnBackFt + c.minCrossFleetFinalTurnClearanceFt) {
        cornerIssues.push(`Harvard SI final rollout (${Math.round(harvSiFinalOutFt)} ft) conflicts with Grob final-turn sweep (${Math.round(grobFinalTurnBackFt)} ft + ${c.minCrossFleetFinalTurnClearanceFt} ft cross-fleet clearance).`);
      }

      // 4. Gate C flown-track anti-kink & real square-leg verification across all 6 corners (TR-283).
      // In a 25 kt direct base-leg tailwind (lxw_25), Published CYMJ Grob legitimately blends 90-45 smoothly in one arc,
      // so require a straight square leg on the 5 non-base-tailwind corners and enforce zero S-turn kink on all 6 corners.
      const requireSquareLeg = corner.id !== 'lxw_25';
      const harvKink = harvPts ? measureOuterTrackKinks(harvPts, { expectSquareSrc: 6 }) : null;
      const grobKink = built?.track ? measureOuterTrackKinks(built.track, { expectSquareSrc: 10 }) : null;
      if (harvKink) {
        if (requireSquareLeg && !harvKink.hasSquareLeg) {
          cornerIssues.push('Harvard PAT1 skipped the 90-45 square leg (squeezed corner).');
        }
        if (harvKink.maxRightBankDeg > c.maxOuterRightBankDeg) {
          cornerIssues.push(`Harvard outer pattern S-turn/kink (${harvKink.maxRightBankDeg}° right bank on ${harvKink.maxRightBankPhase} > ${c.maxOuterRightBankDeg}° limit).`);
        }
      }
      if (grobKink) {
        if (requireSquareLeg && !grobKink.hasSquareLeg) {
          cornerIssues.push('Grob PAT_ASTRA skipped the 90-45 square leg (squeezed corner).');
        }
        if (grobKink.maxRightBankDeg > c.maxOuterRightBankDeg) {
          cornerIssues.push(`Grob outer pattern S-turn/kink (${grobKink.maxRightBankDeg}° right bank on ${grobKink.maxRightBankPhase} > ${c.maxOuterRightBankDeg}° limit).`);
        }
      }

      // 5. Steep final-turn air-FPA flag / opt-in gate (TR-284, Decision #1a, est. 12 deg CT-156 idle glide reference).
      const harvFinalTurnAvgAirFpaDeg = harvPts ? measureFinalTurnAvgAirFpaDeg(harvPts, corner.windFromDeg, corner.windKt) : null;
      const grobFinalTurnAvgAirFpaDeg = built?.track ? measureFinalTurnAvgAirFpaDeg(built.track, corner.windFromDeg, corner.windKt) : null;
      if (Number.isFinite(c.maxFinalTurnAvgAirFpaDeg)) {
        if (harvFinalTurnAvgAirFpaDeg !== null && harvFinalTurnAvgAirFpaDeg > c.maxFinalTurnAvgAirFpaDeg) {
          const msg = `Harvard steep final turn (${harvFinalTurnAvgAirFpaDeg}° avg air FPA > ${c.maxFinalTurnAvgAirFpaDeg}° est. idle-glide flag).`;
          cornerFlags.push(msg);
          if (c.enforceSteepFinalTurnGate) cornerIssues.push(msg);
        }
        if (grobFinalTurnAvgAirFpaDeg !== null && grobFinalTurnAvgAirFpaDeg > c.maxFinalTurnAvgAirFpaDeg) {
          const msg = `Grob steep final turn (${grobFinalTurnAvgAirFpaDeg}° avg air FPA > ${c.maxFinalTurnAvgAirFpaDeg}° est. idle-glide flag).`;
          cornerFlags.push(msg);
          if (c.enforceSteepFinalTurnGate) cornerIssues.push(msg);
        }
      }

      // Compute solo OHB lap time & estimated turboprop fuel burn on standard 15 kt headwind corner (TR-283).
      if (corner.id === 'hw_15' && harvPts && built?.track) {
        const hPerf = estimateTrackLapTimeAndFuel(harvPts, { type: 'CT-156', windFromDeg: corner.windFromDeg, windKt: corner.windKt });
        const gPerf = estimateTrackLapTimeAndFuel(built.track, { type: 'CT-102B', windFromDeg: corner.windFromDeg, windKt: corner.windKt });
        soloOhb = {
          harvardLapSec: hPerf.lapSec,
          harvardFuelLb: hPerf.fuelLb,
          harvardAvgFuelPph: hPerf.avgFuelPph,
          grobLapSec: gPerf.lapSec,
          grobFuelLb: gPerf.fuelLb,
          grobAvgFuelPph: gPerf.avgFuelPph,
          est: true,
        };
      }

      cornerResults.push({
        id: corner.id,
        ok: cornerIssues.length === 0,
        grobFinalSec: roundTo(grobFinalSec, 1),
        harvardFinalSec: roundTo(harvardFinalSec, 1),
        grobWindowMissFt: built && !built.problem ? Math.round(built.windowMissFt ?? built.missFt ?? 0) : null,
        harvardWindowMissFt: Number.isFinite(harvPts?.missFt) ? Math.round(harvPts.missFt) : null,
        grobFinalTurnBackFt: Math.round(grobFinalTurnBackFt),
        harvardFinalTurnBackFt: Math.round(harvFinalTurnBackFt),
        harvardMaxRightBankDeg: harvKink?.maxRightBankDeg ?? null,
        grobMaxRightBankDeg: grobKink?.maxRightBankDeg ?? null,
        harvardFinalTurnAvgAirFpaDeg: harvFinalTurnAvgAirFpaDeg,
        grobFinalTurnAvgAirFpaDeg: grobFinalTurnAvgAirFpaDeg,
        steepFinalTurn: cornerFlags.length > 0,
        flags: cornerFlags,
        issues: cornerIssues,
      });
      if (cornerFlags.length > 0) {
        for (const msg of cornerFlags) flags.push(`[${corner.id}] ${msg}`);
      }
      if (cornerIssues.length > 0) {
        for (const msg of cornerIssues) reasons.push(`[${corner.id}] ${msg}`);
      }
    }
  } finally {
    setFieldTemperature(prevTempC);
  }

  return { ok: reasons.length === 0, reasons, flags, corners: cornerResults, glideReach, soloOhb };
}

// ── 4. Pareto Objective & Guardrail Scorer ───────────────────────────────────

const isTowerOnResult = (r) => !r?.scenario?.proceduresOnly && r?.scenario?.towerMode !== 'off';

/** Extracts aggregated safety, workload, radio, and throughput KPIs from a slice of `runMonteCarloScenario` outputs. */
function aggregateScenarioResults(list) {
  let hours = 0;
  let ghPairHours = 0;
  let hhPairHours = 0;
  let ggPairHours = 0;
  let allNmac = 0;
  let collisions = 0;
  let ghNmac = 0;
  let hhNmac = 0;
  let ggNmac = 0;
  let ghRed = 0;
  let towerHitl = 0;
  let yellowAborts = 0;
  let unseqFlyThroughs = 0;
  let unclearedGoArounds = 0;
  let closedUnables = 0;
  let commsBusyWeighted = 0;
  let totalLandings = 0;
  let harvardLandings = 0;
  let grobLandings = 0;
  let completedLaps = 0;
  let lapDurationSumSec = 0;
  let holdShortWaitSumSec = 0;
  let holdShortWaitSamples = 0;
  let spawnFailures = 0;

  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r) continue;
    const m = r.metrics ?? {};
    const h = Number.isFinite(m.durationHours) ? m.durationHours : 0;
    hours += h;
    ghPairHours += Number.isFinite(m.ghPairExpHours) ? m.ghPairExpHours : (Number.isFinite(m.pairExposureHours) ? m.pairExposureHours : 0);
    hhPairHours += Number.isFinite(m.hhPairExpHours) ? m.hhPairExpHours : 0;
    ggPairHours += Number.isFinite(m.ggPairExpHours) ? m.ggPairExpHours : 0;

    const landings = Number.isFinite(m.totalLandings)
      ? m.totalLandings
      : ((m.touchAndGos ?? 0) + (m.fullStops ?? 0));
    totalLandings += landings;
    harvardLandings += m.harvardLandings ?? 0;
    grobLandings += m.grobLandings ?? 0;
    completedLaps += m.completedLaps ?? 0;
    lapDurationSumSec += m.lapDurationSumSec ?? 0;
    holdShortWaitSumSec += m.groundStats?.holdShortWaitSumSec ?? 0;
    holdShortWaitSamples += m.groundStats?.holdShortWaitSamples ?? 0;
    if (typeof m.spawnFailures === 'number') {
      spawnFailures += m.spawnFailures;
    } else if (m.spawnFailures && typeof m.spawnFailures === 'object') {
      spawnFailures += (m.spawnFailures.harvard ?? 0) + (m.spawnFailures.grob ?? 0);
    }
    const rs = m.radioStats ?? {};
    unseqFlyThroughs += rs.unseqFlyThroughs ?? 0;
    unclearedGoArounds += rs.unclearedGoArounds ?? 0;
    closedUnables += rs.closedUnables ?? 0;
    commsBusyWeighted += (rs.commsBusyPct ?? 0) * h;

    const evs = Array.isArray(r.events) ? r.events : [];
    for (let j = 0; j < evs.length; j++) {
      const ev = evs[j];
      if (!ev) continue;
      if (ev.nmac) {
        allNmac++;
        if (ev.pairClass === 'grob_harvard') ghNmac++;
        else if (ev.pairClass === 'harvard_harvard') hhNmac++;
        else if (ev.pairClass === 'grob_grob') ggNmac++;
      }
      if (ev.collision) collisions++;
      if (ev.pairClass === 'grob_harvard' && ev.severity === 'red') ghRed++;
      if (ev.hasTowerHitl) towerHitl++;
      if (ev.maxTier === 1) yellowAborts++;
    }
  }

  return {
    hours,
    ghPairHours,
    hhPairHours,
    ggPairHours,
    allNmacPerHr: hours > 0 ? allNmac / hours : 0,
    collisionsPerHr: hours > 0 ? collisions / hours : 0,
    ghNmacPerHr: hours > 0 ? ghNmac / hours : 0,
    hhNmacPerHr: hours > 0 ? hhNmac / hours : 0,
    ggNmacPerHr: hours > 0 ? ggNmac / hours : 0,
    ghRedPerPairHr: ghPairHours > 0 ? ghRed / ghPairHours : 0,
    towerHitlPerHr: hours > 0 ? towerHitl / hours : 0,
    yellowAbortsPerHr: hours > 0 ? yellowAborts / hours : 0,
    vhfFailuresPerHr: hours > 0 ? (unseqFlyThroughs + unclearedGoArounds + closedUnables) / hours : 0,
    commsBusyPct: hours > 0 ? commsBusyWeighted / hours : 0,
    landingsPerHr: hours > 0 ? totalLandings / hours : 0,
    harvardLandingsPerHr: hours > 0 ? harvardLandings / hours : 0,
    grobLandingsPerHr: hours > 0 ? grobLandings / hours : 0,
    avgLapSec: completedLaps > 0 ? lapDurationSumSec / completedLaps : 0,
    holdShortMeanWaitSec: holdShortWaitSamples > 0 ? holdShortWaitSumSec / holdShortWaitSamples : 0,
    spawnFailures,
  };
}

/**
 * Scores a candidate's Monte Carlo scenario results against `baselineMetrics` into `[J1, J2, J3]` and hard guardrail `cv`.
 * Primary KPIs compute strictly over `Tower ON` runs (falling back to all runs if none are `Tower ON`);
 * `towerOffNmacPerHr` computes over `Tower OFF` (`procedures_only`) runs (`null` if none).
 * `J3` is signed (TR-283): faster laps, lower est. turboprop fuel burn, shorter Alpha waits, and higher landings/hr
 * score negative (beating baseline `0.000`).
 */
export function scoreCandidateResults(results, baselineMetrics = null, scoringCfg = SCORING_DEFAULTS, soloOhb = null) {
  const cfg = { ...SCORING_DEFAULTS, ...(isPlainObject(scoringCfg) ? scoringCfg : {}) };
  const list = Array.isArray(results) ? results : [];
  const towerOn = list.filter(isTowerOnResult);
  const towerOff = list.filter((r) => !isTowerOnResult(r));
  const primary = towerOn.length > 0 ? towerOn : list;

  const agg = aggregateScenarioResults(primary);
  const offAgg = towerOff.length > 0 ? aggregateScenarioResults(towerOff) : null;
  const candSoloOhb = soloOhb ?? results?.soloOhb ?? null;
  const metrics = {
    ...agg,
    towerOffNmacPerHr: offAgg ? offAgg.allNmacPerHr : null,
    ...(candSoloOhb ? { soloOhb: candSoloOhb } : {}),
  };

  const J1 = metrics.allNmacPerHr + cfg.collisionWeight * metrics.collisionsPerHr;
  const J2 = metrics.towerHitlPerHr
    + cfg.yellowAbortWeight * metrics.yellowAbortsPerHr
    + cfg.vhfFailureWeight * metrics.vhfFailuresPerHr;

  let J3 = 0;
  let cv = 0;
  const violations = [];

  if (baselineMetrics) {
    const baseLap = baselineMetrics.avgLapSec ?? 0;
    const baseHold = baselineMetrics.holdShortMeanWaitSec ?? 0;
    const baseLandings = baselineMetrics.landingsPerHr ?? 0;
    const baseHhNmac = baselineMetrics.hhNmacPerHr ?? 0;
    const baseGgNmac = baselineMetrics.ggNmacPerHr ?? 0;
    const baseSpawnFailures = baselineMetrics.spawnFailures ?? 0;

    // Signed efficiency deltas (TR-283): faster laps, lower est. turboprop fuel burn, shorter Alpha waits,
    // and higher landings/hr earn negative (better-than-baseline) J3 instead of clamping at 0.
    const busyLapDelta = baseLap > 0 && metrics.avgLapSec > 0 ? (metrics.avgLapSec - baseLap) / baseLap : 0;
    const holdDelta = Math.max(-0.5, Math.min(2.0, (metrics.holdShortMeanWaitSec - baseHold) / Math.max(60, baseHold)));
    const landingsDelta = baseLandings > 0 ? (baseLandings - metrics.landingsPerHr) / Math.max(1e-6, baseLandings) : 0;
    let soloLapDelta = 0;
    let fuelDelta = 0;
    const baseSolo = baselineMetrics.soloOhb ?? null;
    if (candSoloOhb && baseSolo && baseSolo.harvardLapSec > 0 && baseSolo.grobLapSec > 0) {
      const hW = cfg.harvardFleetWeight ?? 0.70;
      const gW = cfg.grobFleetWeight ?? 0.30;
      soloLapDelta = hW * ((candSoloOhb.harvardLapSec - baseSolo.harvardLapSec) / baseSolo.harvardLapSec)
        + gW * ((candSoloOhb.grobLapSec - baseSolo.grobLapSec) / baseSolo.grobLapSec);
      if (baseSolo.harvardFuelLb > 0 && baseSolo.grobFuelLb > 0) {
        fuelDelta = hW * ((candSoloOhb.harvardFuelLb - baseSolo.harvardFuelLb) / baseSolo.harvardFuelLb)
          + gW * ((candSoloOhb.grobFuelLb - baseSolo.grobFuelLb) / baseSolo.grobFuelLb);
      }
    }
    J3 = (cfg.busyLapWeight ?? 1.0) * busyLapDelta
      + (cfg.soloLapWeight ?? 0.75) * soloLapDelta
      + (cfg.fuelWeight ?? 1.0) * fuelDelta
      + cfg.holdShortWeight * holdDelta
      + cfg.landingsDropWeight * landingsDelta;

    // Hard post-simulation guardrails (TR-275).
    const minLandings = cfg.minLandingsRatio * baseLandings;
    if (baseLandings > 0 && metrics.landingsPerHr < minLandings) {
      const v = (minLandings - metrics.landingsPerHr) / Math.max(1e-6, baseLandings);
      cv += v;
      violations.push(`landingsPerHr ${metrics.landingsPerHr.toFixed(1)} < ${minLandings.toFixed(1)} (${Math.round(cfg.minLandingsRatio * 100)}% of baseline).`);
    }
    if (baseLap > 0 && metrics.avgLapSec > cfg.maxLapRatio * baseLap) {
      const v = (metrics.avgLapSec - cfg.maxLapRatio * baseLap) / baseLap;
      cv += v;
      violations.push(`avgLapSec ${metrics.avgLapSec.toFixed(1)} s > ${(cfg.maxLapRatio * baseLap).toFixed(1)} s (${cfg.maxLapRatio}x baseline).`);
    }
    const hhCap = cfg.maxSameFleetRatio * Math.max(cfg.sameFleetFloorPerHr, baseHhNmac);
    if (metrics.hhNmacPerHr > hhCap) {
      const v = (metrics.hhNmacPerHr - hhCap) / Math.max(1e-6, hhCap);
      cv += v;
      violations.push(`hhNmacPerHr ${metrics.hhNmacPerHr.toFixed(3)} > cap ${hhCap.toFixed(3)}.`);
    }
    const ggCap = cfg.maxSameFleetRatio * Math.max(cfg.sameFleetFloorPerHr, baseGgNmac);
    if (metrics.ggNmacPerHr > ggCap) {
      const v = (metrics.ggNmacPerHr - ggCap) / Math.max(1e-6, ggCap);
      cv += v;
      violations.push(`ggNmacPerHr ${metrics.ggNmacPerHr.toFixed(3)} > cap ${ggCap.toFixed(3)}.`);
    }
    const spawnCap = Math.max(cfg.maxSpawnFailuresFloor, cfg.maxSpawnFailuresRatio * baseSpawnFailures);
    if (metrics.spawnFailures > spawnCap) {
      const v = (metrics.spawnFailures - spawnCap) / Math.max(1, spawnCap);
      cv += v;
      violations.push(`spawnFailures ${metrics.spawnFailures} > cap ${spawnCap}.`);
    }
  }

  return {
    metrics,
    objectives: [J1, J2, J3],
    J1,
    J2,
    J3,
    cv,
    feasible: cv === 0,
    violations,
  };
}

function scenarioPairKey(sc) {
  if (!sc) return '';
  const tempTag = sc.tempTag ?? tempTagFromTempC(sc.fieldTempC);
  const tower = sc.proceduresOnly || sc.towerMode === 'off' ? 'off' : 'on';
  return `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${tempTag}_${tower}_${sc.seed}`;
}

const PAIRED_PRIMARY_KPIS = Object.freeze([
  'allNmacPerHr',
  'collisionsPerHr',
  'ghNmacPerHr',
  'towerHitlPerHr',
  'yellowAbortsPerHr',
  'vhfFailuresPerHr',
  'commsBusyPct',
  'landingsPerHr',
  'avgLapSec',
  'holdShortMeanWaitSec',
  'J1',
  'J2',
  'J3',
]);

/**
 * Computes CRN-paired Student-t 95% confidence intervals (`candidate − baseline`) across matched scenarios.
 */
export function pairedCandidateDelta(candResults, baseResults, scoringCfg = SCORING_DEFAULTS) {
  const baseByKey = new Map();
  for (const r of Array.isArray(baseResults) ? baseResults : []) {
    if (r?.scenario) baseByKey.set(scenarioPairKey(r.scenario), r);
  }
  const pairsOn = [];
  const pairsOff = [];
  const pairsAll = [];
  for (const cand of Array.isArray(candResults) ? candResults : []) {
    if (!cand?.scenario) continue;
    const key = scenarioPairKey(cand.scenario);
    const base = baseByKey.get(key);
    if (!base) continue;
    const pair = { key, cand, base };
    pairsAll.push(pair);
    if (isTowerOnResult(cand)) pairsOn.push(pair);
    else pairsOff.push(pair);
  }

  const primaryPairs = pairsOn.length > 0 ? pairsOn : pairsAll;
  const buckets = Object.fromEntries(PAIRED_PRIMARY_KPIS.map((k) => [k, []]));

  for (const { cand, base } of primaryPairs) {
    const sBase = scoreCandidateResults([base], null, scoringCfg);
    const sCand = scoreCandidateResults([cand], sBase.metrics, scoringCfg);
    const bVals = { ...sBase.metrics, J1: sBase.J1, J2: sBase.J2, J3: sBase.J3 };
    const cVals = { ...sCand.metrics, J1: sCand.J1, J2: sCand.J2, J3: sCand.J3 };
    for (const k of PAIRED_PRIMARY_KPIS) {
      if (Number.isFinite(cVals[k]) && Number.isFinite(bVals[k])) {
        buckets[k].push(cVals[k] - bVals[k]);
      }
    }
  }

  const towerOffDeltas = [];
  for (const { cand, base } of pairsOff) {
    const mBase = aggregateScenarioResults([base]);
    const mCand = aggregateScenarioResults([cand]);
    towerOffDeltas.push(mCand.allNmacPerHr - mBase.allNmacPerHr);
  }

  const kpis = {};
  for (const k of PAIRED_PRIMARY_KPIS) {
    kpis[k] = pairedDiffCI95(buckets[k]);
  }
  kpis.towerOffNmacPerHr = pairedDiffCI95(towerOffDeltas);

  return {
    pairedCount: primaryPairs.length,
    towerOffPairedCount: pairsOff.length,
    kpis,
    ...kpis,
  };
}

// ── 5. Pure ES NSGA-II Multi-Objective Engine ────────────────────────────────

const objectivesOf = (item) => (
  Array.isArray(item?.objectives)
    ? item.objectives
    : [item?.J1 ?? Infinity, item?.J2 ?? Infinity, item?.J3 ?? Infinity]
);

/**
 * Deb's Feasibility-First constrained dominance:
 * feasible dominates infeasible; among infeasible smaller `cv` dominates;
 * among feasible standard Pareto dominance on `[J1, J2, J3]` (`<=` all, `<` at least one).
 */
export function dominates(a, b) {
  const cvA = Number.isFinite(a?.cv) ? Math.max(0, a.cv) : 0;
  const cvB = Number.isFinite(b?.cv) ? Math.max(0, b.cv) : 0;
  if (cvA === 0 && cvB > 0) return true;
  if (cvA > 0 && cvB === 0) return false;
  if (cvA > 0 && cvB > 0) return cvA < cvB - 1e-12;

  const oa = objectivesOf(a);
  const ob = objectivesOf(b);
  let better = false;
  for (let m = 0; m < oa.length; m++) {
    if (oa[m] > ob[m] + 1e-12) return false;
    if (oa[m] < ob[m] - 1e-12) better = true;
  }
  return better;
}

/**
 * Standard Deb et al. (2002) fast non-dominated sort using constrained dominance.
 * Returns `fronts` (array of fronts, Front 0 first), setting `.rank` on extensible items (or shallow-cloning frozen items).
 */
export function fastNonDominatedSort(pop) {
  const list = Array.isArray(pop) ? pop : [];
  const n = list.length;
  if (n === 0) return [];

  const S = Array.from({ length: n }, () => []);
  const domCount = new Int32Array(n);
  const frontIndices = [[]];

  for (let p = 0; p < n; p++) {
    for (let q = 0; q < n; q++) {
      if (p === q) continue;
      if (dominates(list[p], list[q])) S[p].push(q);
      else if (dominates(list[q], list[p])) domCount[p]++;
    }
    if (domCount[p] === 0) frontIndices[0].push(p);
  }

  let f = 0;
  while (frontIndices[f] && frontIndices[f].length > 0) {
    const next = [];
    for (const p of frontIndices[f]) {
      for (const q of S[p]) {
        domCount[q]--;
        if (domCount[q] === 0) next.push(q);
      }
    }
    f++;
    if (next.length > 0) frontIndices.push(next);
  }

  return frontIndices.map((indices, rank) => indices.map((idx) => {
    const item = list[idx];
    if (item && typeof item === 'object' && Object.isExtensible(item) && !Object.isFrozen(item)) {
      item.rank = rank;
      return item;
    }
    return { ...item, rank };
  }));
}

/**
 * Computes NSGA-II crowding distance for every individual in `front`.
 * Sets `.crowding` on each extensible item and returns the parallel array of crowding distances.
 */
export function crowdingDistance(front) {
  const list = Array.isArray(front) ? front : [];
  const n = list.length;
  if (n === 0) return [];
  const dist = new Array(n).fill(0);
  if (n <= 2) {
    for (let i = 0; i < n; i++) {
      dist[i] = Infinity;
      if (list[i] && typeof list[i] === 'object' && Object.isExtensible(list[i]) && !Object.isFrozen(list[i])) {
        list[i].crowding = Infinity;
      }
    }
    return dist;
  }

  const mCount = objectivesOf(list[0]).length;
  for (let m = 0; m < mCount; m++) {
    const order = Array.from({ length: n }, (_, i) => i)
      .sort((i, j) => objectivesOf(list[i])[m] - objectivesOf(list[j])[m]);
    dist[order[0]] = Infinity;
    dist[order[n - 1]] = Infinity;
    const lo = objectivesOf(list[order[0]])[m];
    const hi = objectivesOf(list[order[n - 1]])[m];
    const span = hi - lo;
    if (!(span > 1e-12)) continue;
    for (let k = 1; k < n - 1; k++) {
      if (!Number.isFinite(dist[order[k]])) continue;
      const prevV = objectivesOf(list[order[k - 1]])[m];
      const nextV = objectivesOf(list[order[k + 1]])[m];
      dist[order[k]] += (nextV - prevV) / span;
    }
  }

  for (let i = 0; i < n; i++) {
    if (list[i] && typeof list[i] === 'object' && Object.isExtensible(list[i]) && !Object.isFrozen(list[i])) {
      list[i].crowding = dist[i];
    }
  }
  return dist;
}

/** Samples one discrete value for `spec` from normalized coordinate `u in [0, 1)`. */
function sampleParamFromUnit(spec, u) {
  const clampedU = Math.max(0, Math.min(0.999999999, u));
  if (spec.choices) {
    const idx = Math.floor(clampedU * spec.choices.length);
    return spec.choices[Math.min(spec.choices.length - 1, idx)];
  }
  const hi = spec.designRange ? Math.min(spec.max, spec.designRange[1]) : spec.max;
  const lo = spec.designRange ? Math.max(spec.min, spec.designRange[0]) : spec.min;
  return snapBounded(spec, lo + clampedU * (hi - lo), lo, hi);
}

/**
 * Creates a deterministic seeded NSGA-II search engine (`initialPopulation` + `nextGeneration`).
 */
export function createNsga2Engine(rawConfig, seed = 2000) {
  const validated = rawConfig?.params && Array.isArray(rawConfig.activeKeys)
    ? { ok: true, config: rawConfig, activeKeys: rawConfig.activeKeys }
    : validateStudyConfig(rawConfig ?? {});
  if (!validated.ok) {
    throw new Error(`Invalid study config: ${validated.errors.join(' ')}`);
  }
  const config = validated.config;
  const activeKeys = [...config.activeKeys];
  const rng = createDice(seed);

  const baseGenome = repairGenome(BASELINE_GENOME, config);

  const shuffleInPlace = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };

  function acceptsStage0(genome, stage0Fn) {
    if (typeof stage0Fn !== 'function') return true;
    const res = stage0Fn(genome, config.constraints);
    return typeof res === 'boolean' ? res : Boolean(res?.ok);
  }

  function initialPopulation(popSize = config.nsga2.popSize, { stage0Fn = null } = {}) {
    const target = Math.max(1, Math.floor(popSize));
    const pop = [];
    const seen = new Set();

    const tryAdd = (candidate, origin) => {
      if (pop.length >= target) return false;
      const repaired = repairGenome(candidate, config);
      const key = genomeKey(repaired, activeKeys);
      if (seen.has(key)) return false;
      if (origin !== 'baseline' && !acceptsStage0(repaired, stage0Fn)) return false;
      seen.add(key);
      pop.push({ genome: repaired, key, origin });
      return true;
    };

    // 1. Always seed published CYMJ baseline first.
    tryAdd(baseGenome, 'baseline');

    // 2. Add curated pilot seeds from config.
    for (const seedPatch of config.pilotSeeds) {
      if (pop.length >= target) break;
      const merged = { ...baseGenome, ...seedPatch };
      tryAdd(merged, 'pilot-seed');
    }

    // 3. Fill remaining slots with Latin Hypercube Sampling across active keys.
    const remaining = target - pop.length;
    if (remaining > 0 && activeKeys.length > 0) {
      const lhsN = Math.max(remaining * 2, 16);
      const strata = new Map();
      for (const k of activeKeys) {
        const perm = shuffleInPlace(Array.from({ length: lhsN }, (_, i) => i));
        strata.set(k, perm);
      }
      for (let i = 0; i < lhsN && pop.length < target; i++) {
        const g = { ...baseGenome };
        for (const k of activeKeys) {
          const idx = strata.get(k)[i];
          const u = (idx + rng()) / lhsN;
          g[k] = sampleParamFromUnit(config.params[k], u);
        }
        tryAdd(g, 'lhs');
      }

      // Bounded random retry budget if Stage 0 rejected LHS candidates.
      const maxRetries = Math.max(target * 12, 120);
      for (let attempt = 0; attempt < maxRetries && pop.length < target; attempt++) {
        const g = { ...baseGenome };
        for (const k of activeKeys) {
          g[k] = sampleParamFromUnit(config.params[k], rng());
        }
        tryAdd(g, 'lhs');
      }
    }

    return pop;
  }

  function mutateValue(spec, current) {
    if (spec.choices) {
      if (spec.choices.length <= 1) return current;
      const others = spec.choices.filter((c) => c !== current);
      return others[Math.floor(rng() * others.length)];
    }
    const hi = spec.designRange ? Math.min(spec.max, spec.designRange[1]) : spec.max;
    const lo = spec.designRange ? Math.max(spec.min, spec.designRange[0]) : spec.min;
    const step = spec.step > 0 ? spec.step : 1;
    // 80% local quantized step (+/-1 or +/-2 steps), 20% global jump within bounds.
    if (rng() < 0.8) {
      const dir = rng() < 0.5 ? -1 : 1;
      const mag = rng() < 0.7 ? 1 : 2;
      return snapBounded(spec, current + dir * mag * step, lo, hi);
    }
    return sampleParamFromUnit(spec, rng());
  }

  function crossoverAndMutate(parentA, parentB, crossoverRate, mutationRate) {
    const child = { ...baseGenome };
    const doCross = rng() < crossoverRate;
    for (const k of activeKeys) {
      const spec = config.params[k];
      const vA = parentA[k] ?? spec.baseline;
      const vB = parentB[k] ?? spec.baseline;
      let val;
      if (!doCross) {
        val = vA;
      } else if (spec.choices) {
        val = rng() < 0.5 ? vA : vB;
      } else if (rng() < 0.5) {
        // Discrete SBX-like blend snapped onto briefing increment.
        const u = rng();
        const eta = 2;
        const beta = u <= 0.5 ? Math.pow(2 * u, 1 / (eta + 1)) : Math.pow(1 / (2 * (1 - u)), 1 / (eta + 1));
        const blended = 0.5 * ((1 + beta) * vA + (1 - beta) * vB);
        val = snapParamValue(spec, blended);
      } else {
        val = rng() < 0.5 ? vA : vB;
      }
      if (rng() < mutationRate) {
        val = mutateValue(spec, val);
      }
      child[k] = val;
    }
    return repairGenome(child, config);
  }

  function nextGeneration(
    evaluatedPop,
    popSize = config.nsga2.popSize,
    {
      seenKeys = null,
      stage0Fn = null,
      crossoverRate = config.nsga2.crossoverRate,
      mutationRate = config.nsga2.mutationRate ?? Math.max(1 / Math.max(1, activeKeys.length), 0.15),
    } = {},
  ) {
    const target = Math.max(1, Math.floor(popSize));
    if (!Array.isArray(evaluatedPop) || evaluatedPop.length === 0 || activeKeys.length === 0) return [];

    // Rank & compute crowding distance on shallow clones in canonical key order so tournament()
    // is 100% invariant to parallel worker completion order across fresh vs resumed runs.
    const keyOf = (item) => String(item?.key ?? (item?.genome ? genomeKey(item.genome, activeKeys) : ''));
    const working = evaluatedPop
      .map((item) => ({ ...item }))
      .sort((a, b) => {
        const ka = keyOf(a);
        const kb = keyOf(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    const fronts = fastNonDominatedSort(working);
    for (const front of fronts) crowdingDistance(front);

    const tournament = () => {
      const a = working[Math.floor(rng() * working.length)];
      const b = working[Math.floor(rng() * working.length)];
      if (a.rank !== b.rank) return a.rank < b.rank ? a : b;
      const ca = a.crowding ?? 0;
      const cb = b.crowding ?? 0;
      if (ca !== cb) return ca > cb ? a : b;
      return rng() < 0.5 ? a : b;
    };

    const localSeen = new Set(seenKeys instanceof Set ? seenKeys : []);
    for (const item of working) {
      if (item.genome) localSeen.add(genomeKey(item.genome, activeKeys));
      else if (item.key) localSeen.add(item.key);
    }

    const offspring = [];
    const maxAttempts = Math.max(target * 20, 200);
    for (let attempt = 0; attempt < maxAttempts && offspring.length < target; attempt++) {
      const p1 = tournament();
      const p2 = tournament();
      const g1 = p1.genome ?? baseGenome;
      const g2 = p2.genome ?? baseGenome;
      const child = crossoverAndMutate(g1, g2, crossoverRate, mutationRate);
      const key = genomeKey(child, activeKeys);
      if (localSeen.has(key)) continue;
      if (!acceptsStage0(child, stage0Fn)) continue;
      localSeen.add(key);
      offspring.push({ genome: child, key, origin: 'nsga2' });
    }

    return offspring;
  }

  return {
    config,
    activeKeys,
    baseGenome,
    initialPopulation,
    nextGeneration,
  };
}

/** True when a candidate changes only `policy.*` parameters (zero geometry/altitude/speed edits). */
function isRulesOnlyCandidate(cand) {
  if (cand?.isRulesOnly === true) return true;
  if (!isPlainObject(cand?.genome)) return false;
  const diffs = diffFromBaseline(cand.genome);
  return diffs.length > 0 && diffs.every((d) => d.scope === 'policy');
}

function isBaselineCandidate(cand) {
  if (cand?.origin === 'baseline' || cand?.isBaseline === true) return true;
  if (!isPlainObject(cand?.genome)) return false;
  return diffFromBaseline(cand.genome).length === 0;
}

/**
 * Selects up to `maxFinalists` distinct Pareto-optimal feasible finalists with pilot-meaningful roles:
 * `'safest'` (best J1), `'lowest-workload'` (best J2), `'balanced-knee'` (closest normalized Euclidean distance to utopia),
 * and `'rules-only'` (if a competitive rules-only candidate exists) or `'high-throughput'` (best J3).
 * When `includeEdgeCase: true` (TR-283), appends 1 strictly safer (`J1 <= (1 - edgeCaseMinSafetyGain) * bestFeasibleJ1`)
 * throughput/lap-only infeasible candidate with `role: 'edge-case-safest'` so safety breakthroughs remain visible.
 */
export function selectStage3Finalists(
  evaluatedPop,
  maxFinalists = 4,
  { includeEdgeCase = false, edgeCaseMinSafetyGain = 0.25 } = {},
) {
  const list = Array.isArray(evaluatedPop) ? evaluatedPop : [];
  const cap = Math.max(1, Math.floor(maxFinalists));
  if (list.length === 0) return [];

  const feasible = list.filter((c) => (c?.cv ?? 0) === 0);
  const nonBaseFeasible = feasible.filter((c) => !isBaselineCandidate(c));
  const pool = nonBaseFeasible.length > 0
    ? nonBaseFeasible
    : (feasible.length > 0
      ? feasible
      : [...list].sort((a, b) => (a?.cv ?? Infinity) - (b?.cv ?? Infinity)));

  const working = pool.map((item, idx) => ({ ...item, _poolIdx: idx }));
  const fronts = fastNonDominatedSort(working);
  for (const front of fronts) crowdingDistance(front);
  const front0 = fronts[0] ?? [];
  if (front0.length === 0) return [];

  // Utopia & nadir bounds across Front 0 for normalized knee selection.
  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  for (const item of front0) {
    const o = objectivesOf(item);
    for (let m = 0; m < 3; m++) {
      if (o[m] < mins[m]) mins[m] = o[m];
      if (o[m] > maxs[m]) maxs[m] = o[m];
    }
  }
  const utopiaDist = (item) => {
    const o = objectivesOf(item);
    let s = 0;
    for (let m = 0; m < 3; m++) {
      const span = maxs[m] - mins[m];
      const norm = span > 1e-12 ? (o[m] - mins[m]) / span : 0;
      s += norm * norm;
    }
    return Math.sqrt(s);
  };

  const chosen = [];
  const used = new Set();
  const pick = (candidates, scoreFn, role) => {
    if (chosen.length >= cap) return false;
    const avail = candidates.filter((c) => !used.has(c._poolIdx));
    if (avail.length === 0) return false;
    avail.sort((a, b) => (scoreFn(a) - scoreFn(b)) || (objectivesOf(a)[0] - objectivesOf(b)[0]) || (a._poolIdx - b._poolIdx));
    const best = avail[0];
    used.add(best._poolIdx);
    const { _poolIdx: _drop, ...clean } = best;
    chosen.push({ ...clean, role });
    return true;
  };

  // 1. Safest (min J1)
  pick(front0, (c) => objectivesOf(c)[0], 'safest');
  // 2. Lowest workload (min J2)
  pick(front0, (c) => objectivesOf(c)[1], 'lowest-workload');
  // 3. Balanced knee (closest to Front 0 utopia point)
  pick(front0, utopiaDist, 'balanced-knee');

  // 4. Rules-only (if competitive in Front 0 or within 10% of Front 0 best J1/J2) or High-throughput (min J3)
  if (chosen.length < cap) {
    const rulesPool = front0.filter(isRulesOnlyCandidate);
    if (rulesPool.length > 0) {
      pick(rulesPool, utopiaDist, 'rules-only');
    } else {
      const allRules = working.filter((c) => isRulesOnlyCandidate(c) && (c.cv ?? 0) === 0 && !used.has(c._poolIdx));
      const bestJ1 = mins[0];
      const competitiveRules = allRules.filter((c) => objectivesOf(c)[0] <= bestJ1 * 1.1 + 1e-6);
      if (competitiveRules.length > 0) {
        pick(competitiveRules, utopiaDist, 'rules-only');
      } else {
        pick(front0, (c) => objectivesOf(c)[2], 'high-throughput');
      }
    }
  }

  // 5. Fill any remaining slots (when maxFinalists > 4 or front0 had fewer roles) by crowding distance.
  while (chosen.length < cap) {
    const added = pick(front0, (c) => -(c.crowding ?? 0), 'pareto-diverse');
    if (!added) break;
  }

  // 6. Optional Max-Safety Edge-Case slot (TR-283): surface a strictly safer throughput/lap-only edge case
  // (never one that violates same-fleet NMAC or spawn-failure safety guardrails).
  if (includeEdgeCase && chosen.length > 0) {
    const chosenKeys = new Set(chosen.map((c) => c.key ?? c.id).filter((k) => k != null));
    const bestFeasibleJ1 = Math.min(...chosen.map((c) => objectivesOf(c)[0]));
    const isThroughputOnlyViolation = (c) => {
      const v = Array.isArray(c?.violations) ? c.violations : [];
      return v.length > 0 && v.every((msg) => /landingsPerHr|avgLapSec/i.test(String(msg)));
    };
    const edgePool = list
      .filter((c) => (c?.cv ?? 0) > 0 && !isBaselineCandidate(c) && !chosenKeys.has(c.key ?? c.id) && isThroughputOnlyViolation(c))
      .filter((c) => objectivesOf(c)[0] <= bestFeasibleJ1 * (1 - edgeCaseMinSafetyGain) + 1e-9);
    if (edgePool.length > 0) {
      edgePool.sort((a, b) => (objectivesOf(a)[0] - objectivesOf(b)[0]) || ((a.cv ?? Infinity) - (b.cv ?? Infinity)));
      chosen.push({ ...edgePool[0], role: 'edge-case-safest' });
    }
  }

  return chosen;
}
