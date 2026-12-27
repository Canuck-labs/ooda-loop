// Shared pure Monte Carlo engine for the Moose Jaw Traffic Pattern Hot-Spot Suite (Rev 3, the owner's ruling).
// DOM-free and Node-free so both the multi-core CLI (`tools/traffic-monte-carlo/`) and browser Web Workers (PR B)
// execute the exact same scenario generator, dual-fleet turnover loop, wind envelope, and 4-tier encounter logging.

import { FT_PER_NM, ktToFtps } from '../../core/units.js';
import { legOffsetsFt } from '../../core/geo.js';
import { windTriangle } from '../../core/wind.js';
import { createDice } from './dice.js';
import { createSim } from './sim.js';
import { createHotSpotLog } from './hotspot-log.js';
import { BUILT_IN } from './profile.js';
import { magneticToTrue, THRESHOLD_29L, DEPARTURE_END_29L } from './airfield.js';
import { STANDARD_FIELD_TEMP_C, WEATHER_PRESETS, iasToTasKt, setFieldTemperature } from './weather.js';
import { perfFor } from './types.js';
import { pointDistFt, posOnRoute, routeLengthFt, simRouteOptions } from './route.js';
import { onProfileAltFt } from './nav-plans.js';
import { PILOT_PARAM_VERSION, PILOT_PROFILES, isPilotProfileActive } from './pilot-profiles.js';
import { normalizePolicy, isDefaultPolicy } from './manoeuvres.js';
import {
  FORMATION_MODES,
  buildGulapRunInRoute,
  normalizeFormationShare,
  formationShareIdSuffix,
  pickFormationMode,
} from './formation-recovery.js';

export { FORMATION_MODES, normalizeFormationShare, formationShareIdSuffix };

const normalizePilotProfileId = (profileId) => (
  typeof profileId === 'string' && Object.hasOwn(PILOT_PROFILES, profileId) ? profileId : 'ideal'
);
const normalizePflMode = (mode) => (
  mode === 'realistic' || mode === 'high_tempo' ? mode : 'off'
);

/** Opt-in 10 Mile Lake arrival wave bunching modes (TR-267). */
export const ARRIVAL_WAVE_MODES = Object.freeze(['off', 'realistic', 'surge']);

/** Normalizes `arrivalWaves` (`'off' | 'realistic' | 'surge'`), defaulting to `'off'`. */
export function normalizeArrivalWaves(v) {
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'realistic' || s === 'surge') return s;
  }
  return 'off';
}

/** 10 Mile Lake arrival wave cadence & batch parameters (TR-267; all intervals, batches & staggers est.). */
export const MC_ARRIVAL_WAVES = Object.freeze({
  off: Object.freeze({
    id: 'off',
    label: 'Off',
    minIntervalSec: Infinity,
    maxIntervalSec: Infinity,
    minInterWaveSec: Infinity,
    maxHoldGraceSec: 0,
    minBatch: 0,
    maxBatch: 0,
    minStaggerSec: 0,
    maxStaggerSec: 0,
  }),
  realistic: Object.freeze({
    id: 'realistic',
    label: 'Realistic (8–10m)',
    minIntervalSec: 480,
    maxIntervalSec: 600,
    minInterWaveSec: 360, // est., minimum spacing before early full-batch release
    maxHoldGraceSec: 300, // est., max single-ship hold after window opens before releasing lone arrival
    minBatch: 2,
    maxBatch: 3,
    minStaggerSec: 15,
    maxStaggerSec: 25,
  }),
  surge: Object.freeze({
    id: 'surge',
    label: 'Surge (5–6m)',
    minIntervalSec: 300,
    maxIntervalSec: 360,
    minInterWaveSec: 210, // est., minimum spacing before early full-batch release
    maxHoldGraceSec: 270, // est., max single-ship hold after window opens before releasing lone arrival
    minBatch: 3,
    maxBatch: 4,
    minStaggerSec: 15,
    maxStaggerSec: 25,
  }),
});

const HOT_TEMP_C = WEATHER_PRESETS.find((p) => p.value === 'hot')?.tempC ?? 30;
const COLD_TEMP_C = WEATHER_PRESETS.find((p) => p.value === 'cold')?.tempC ?? -30;

/**
 * Seasonal Runway 29L field temperatures aligned strictly to `WEATHER_PRESETS` (`weather.js`, TR-77, TR-262):
 *   - `std` (`'standard'`): `STANDARD_FIELD_TEMP_C` (~11.3°C ISA at CYMJ 1,892 ft MSL) — default
 *   - `hot` (`'hot'`): +30°C
 *   - `cold` (`'cold'`): -30°C
 */
export const MC_STUDY_TEMPS = Object.freeze({
  std: Object.freeze({
    id: 'std',
    tempTag: 'standard',
    label: `Standard (${Math.round(STANDARD_FIELD_TEMP_C * 10) / 10}°C)`,
    fieldTempC: STANDARD_FIELD_TEMP_C,
  }),
  hot: Object.freeze({
    id: 'hot',
    tempTag: 'hot',
    label: 'Hot (+30°C)',
    fieldTempC: HOT_TEMP_C,
  }),
  cold: Object.freeze({
    id: 'cold',
    tempTag: 'cold',
    label: 'Cold (−30°C)',
    fieldTempC: COLD_TEMP_C,
  }),
});

/** Derives canonical temperature bucket tag (`'standard' | 'hot' | 'cold'`) from a field temperature (°C). */
export function tempTagFromTempC(fieldTempC) {
  if (!Number.isFinite(fieldTempC)) return 'standard';
  if (fieldTempC >= 25) return 'hot';
  if (fieldTempC <= -10) return 'cold';
  return 'standard';
}

/** Normalizes a temperature tag alias (`'std'` -> `'standard'`) with optional numeric temperature fallback. */
export function normalizeTempTag(rawTag, fallbackTempC = STANDARD_FIELD_TEMP_C) {
  if (typeof rawTag === 'string') {
    const s = rawTag.trim().toLowerCase();
    if (s === 'std' || s === 'standard') return 'standard';
    if (s === 'hot') return 'hot';
    if (s === 'cold') return 'cold';
  }
  return tempTagFromTempC(fallbackTempC);
}

/** Opt-in CT-156 Harvard PFL cadence presets (TR-261, WFO:S2.403 para 1d max 1 active; rates/intervals est.). */
export const MC_PFL_MODES = Object.freeze({
  off: Object.freeze({ id: 'off', label: 'Off', meanIntervalSec: Infinity, minIntervalSec: Infinity, maxIntervalSec: Infinity, firstMaxDelaySec: 0 }),
  realistic: Object.freeze({ id: 'realistic', label: 'Realistic (~2.5/hr)', meanIntervalSec: 1440, minIntervalSec: 1080, maxIntervalSec: 1800, firstMaxDelaySec: 420 }),
  high_tempo: Object.freeze({ id: 'high_tempo', label: 'High Tempo (~5.5/hr)', meanIntervalSec: 660, minIntervalSec: 480, maxIntervalSec: 840, firstMaxDelaySec: 180 }),
});

/** Campaign defaults (Stage 0.5 Q5: 0.5 NM / 300 ft spawn clearance, est., so returning rejoin waves interact & sequence). */
export const MC_DEFAULTS = Object.freeze({
  seeds: 50,
  errorSeeds: 20,
  durationSec: 3600,
  matrixDurationSec: 1800,
  warmupSec: 450,
  pflRuns: 20,
  tempPairs: 10,
  baseSeed: 1000,
  chunkSec: 10,
  spawnClearLatFt: 0.5 * FT_PER_NM, // est., relaxed from 1.0 NM so 10 Mile Lake rejoin waves sequence naturally
  spawnClearVertFt: 300,            // est., relaxed from 400 ft (keeps 3,500 ft ENT1 & 3,000 ft ASTRA_OHB decoupled)
});

/**
 * 10 Mile Lake rejoin arrival spread parameters (Stage 0.5 Q5, TR-236; 
 * the owner's ruling). Stabilizes onto published rejoin
 * line, altitude, and speed by 1 NM prior to Entry Gate (WFO S2 art 401 para 7, SMM 4.15 para 35). All spread widths
 * and spawn windows below are estimates (est.).
 */
export const MC_ARRIVAL_SPREAD = Object.freeze({
  lateralHalfFt: 0.75 * FT_PER_NM,  // ±0.75 NM (±4,557 ft, est.) centered on published rejoin line
  ohbAltMaxFt: 1000,                // +0..+1,000 ft above OHB pattern alt, never lower (est.)
  siAltMaxFt: 800,                  // +0..+800 ft above SI alt, never lower (est.)
  harvardKtHalf: 20,                // ±20 KIAS arrival speed spread for CT-156 (est.)
  grobKtHalf: 15,                   // ±15 KIAS arrival speed spread for CT-102B (est.)
  ohbMinBackGateNm: 5.0,            // >= 5.0 NM back from Entry Gate (>= 4.0 NM before 1 NM stabilization gate, est.)
  ohbMaxBackGateNm: 9.2,            // capped to route's maxBackFromGateNm (~7.74 NM on 9.2 NM ENT1, est.)
  siMinBackMidNm: 2.5,              // >= 2.5 NM back from Entry Mid (>= 1.5 NM before 1 NM prior to Entry Mid, est.)
  siMaxBackMidNm: 5.14,             // capped to route's maxBackFromMidNm (~5.14 NM on ENT2/ASTRA_SI, est.)
  stabilizeBeforeGateFt: FT_PER_NM, // stabilized by 1 NM prior to Entry Gate (WFO S2 art 401 para 7, SMM 4.15 para 35)
  minSettleDistFt: 0.5 * FT_PER_NM, // minimum stabilization distance floor (est.)
  minSettleSec: 15,                 // minimum smooth convergence time, s (est.)
  maxSettleSec: 130,                // maximum smooth convergence time, s (est.)
});

/** Default Fleet-Mix Risk Matrix grid axes (H in 0..10 x G in 0..10, excluding 0x0 = 35 cells x 5 winds = 175 runs). */
export const MC_MATRIX_AXES = Object.freeze({
  harvards: Object.freeze([0, 2, 4, 6, 8, 10]),
  grobs: Object.freeze([0, 2, 4, 6, 8, 10]),
});

/** Stratified fleet density tiers covering 2-10 Harvards x 1-6 Grobs (the owner's ruling). */
export const MC_DENSITY_TIERS = Object.freeze([
  Object.freeze({ id: 'light', label: 'Light (2-4H x 1-2G)', weight: 0.25, hMin: 2, hMax: 4, gMin: 1, gMax: 2 }),
  Object.freeze({ id: 'typical', label: 'Typical (4-8H x 2-4G)', weight: 0.45, hMin: 4, hMax: 8, gMin: 2, gMax: 4 }),
  Object.freeze({ id: 'peak', label: 'Peak (8-10H x 4-6G)', weight: 0.30, hMin: 8, hMax: 10, gMin: 4, gMax: 6 }),
]);

/**
 * Stratified operating regimes (the owner's ruling).
 * Harvard downwind SI probability is scaled by P(SI) / (1 - P(closed)) because closed patterns exit on upwind
 * before reaching outer downwind, ensuring realized steady-state OHB / SI / Closed shares match target mixes.
 * Both fleets carry full-stop landing probabilities in Monte Carlo to drive steady rejoin turnover.
 */
export const MC_REGIMES = Object.freeze([
  Object.freeze({
    id: 'standard_ohb',
    label: 'Standard OHB (80/10/10 H, 85/15 G, 15% stop)',
    weight: 0.40,
    odds: Object.freeze({
      upwind: Object.freeze({ carry_on: 0.90, closed_pattern: 0.10, closed_high_key: 0 }),
      downwind: Object.freeze({ carry_on: 1 - 0.10 / 0.90, straight_in: 0.10 / 0.90, high_key: 0 }),
      final: Object.freeze({ touch_and_go: 0.85, full_stop: 0.15, low_approach: 0 }),
      grobDownwind: Object.freeze({ carry_on: 0.85, straight_in: 0.15 }),
      grobFinal: Object.freeze({ touch_and_go: 0.85, full_stop: 0.15 }),
    }),
  }),
  Object.freeze({
    id: 'mixed_si_closed',
    label: 'Mixed SI & Closed (55/25/20 H, 65/35 G, 15% stop)',
    weight: 0.40,
    odds: Object.freeze({
      upwind: Object.freeze({ carry_on: 0.80, closed_pattern: 0.20, closed_high_key: 0 }),
      downwind: Object.freeze({ carry_on: 1 - 0.25 / 0.80, straight_in: 0.25 / 0.80, high_key: 0 }),
      final: Object.freeze({ touch_and_go: 0.85, full_stop: 0.15, low_approach: 0 }),
      grobDownwind: Object.freeze({ carry_on: 0.65, straight_in: 0.35 }),
      grobFinal: Object.freeze({ touch_and_go: 0.85, full_stop: 0.15 }),
    }),
  }),
  Object.freeze({
    id: 'rejoin_surge',
    label: 'Rejoin Surge (65/20/15 H, 75/25 G, 35% stop)',
    weight: 0.20,
    odds: Object.freeze({
      upwind: Object.freeze({ carry_on: 0.85, closed_pattern: 0.15, closed_high_key: 0 }),
      downwind: Object.freeze({ carry_on: 1 - 0.20 / 0.85, straight_in: 0.20 / 0.85, high_key: 0 }),
      final: Object.freeze({ touch_and_go: 0.65, full_stop: 0.35, low_approach: 0 }),
      grobDownwind: Object.freeze({ carry_on: 0.75, straight_in: 0.25 }),
      grobFinal: Object.freeze({ touch_and_go: 0.65, full_stop: 0.35 }),
    }),
  }),
]);

/** Dedicated PFL bucket odds: mixed circuit + High Key / Closed-to-High-Key PFLs + periodic area PFL spawns. */
const PFL_REGIME_ODDS = Object.freeze({
  upwind: Object.freeze({ carry_on: 0.75, closed_pattern: 0.20, closed_high_key: 0.05 }),
  downwind: Object.freeze({ carry_on: 0.62, straight_in: 0.31, high_key: 0.07 }),
  final: Object.freeze({ touch_and_go: 0.85, full_stop: 0.15, low_approach: 0 }),
  grobDownwind: Object.freeze({ carry_on: 0.70, straight_in: 0.30 }),
  grobFinal: Object.freeze({ touch_and_go: 0.85, full_stop: 0.15 }),
});

/**
 * Realistic Runway 29L wind envelope (289 deg M / 298 deg T; TR-208 25 kt crosswind cap).
 * All headings drawn in magnetic degrees (deg M) and converted to true via `magneticToTrue()` for `setup.windFromDeg`.
 */
export const MC_WIND_BUCKETS = Object.freeze([
  Object.freeze({ id: 'calm', label: 'Calm (0-4 kt)', weight: 0.15 }),
  Object.freeze({ id: 'headwind', label: 'Headwind (264-314M, 5-20 kt)', weight: 0.25 }),
  Object.freeze({ id: 'left_xwind', label: 'Left Xwind (200-264M, 8-20 kt)', weight: 0.25 }),
  Object.freeze({ id: 'right_xwind', label: 'Right Xwind (314-019M, 8-20 kt)', weight: 0.20 }),
  Object.freeze({ id: 'strong_xwind', label: 'Strong Xwind (20-25 kt)', weight: 0.15 }),
]);

/**
 * Fixed Runway 29L study winds (Rev 3 TR-226; 29L = 289°M / 298°T, 9°E variation TR-65; exact 90° crosswinds).
 * Each entry carries magnetic heading (`windFromMagDeg`), true heading (`windFromDeg`), and speed (`windKt`).
 */
export const MC_STUDY_WINDS = Object.freeze({
  hw_10: Object.freeze({
    id: 'hw_10',
    label: 'Headwind 289°M / 10 kt',
    windFromMagDeg: 289,
    windFromDeg: magneticToTrue(289),
    windKt: 10,
  }),
  lxw_25: Object.freeze({
    id: 'lxw_25',
    label: '90° Left Xwind 199°M / 25 kt',
    windFromMagDeg: 199,
    windFromDeg: magneticToTrue(199),
    windKt: 25,
  }),
  rxw_25: Object.freeze({
    id: 'rxw_25',
    label: '90° Right Xwind 019°M / 25 kt',
    windFromMagDeg: 19,
    windFromDeg: magneticToTrue(19),
    windKt: 25,
  }),
});

/** Default Rev 3 Study Matrix fleet-mix axes (10 mixes x 3 winds, deduplicating 0G out of Tower OFF -> 54 baseline cells; TR-226). */
export const MC_STUDY_AXES = Object.freeze({
  harvards: Object.freeze([4, 8]),
  grobs: Object.freeze([0, 1, 2, 4, 8]),
});

/**
 * Single source of truth for the unified "Realistic CYMJ Day" preset (TR-269, Spec 4.23):
 * combines all Phase A + Phase B + Phase C realistic operations into one locked preset.
 * `formationShare: 0.20` is an operational estimate (`est.`); all existing Study Matrix
 * defaults stay unchanged when callers invoke `buildStudyMatrixCampaign` directly.
 */
export const REALISTIC_CYMJ_DAY_PRESET = Object.freeze({
  pflMode: 'realistic',
  pilotProfile: 'mixed_wing',
  includePilotArm: true,
  annexJRadio: true,
  vhfClearanceQueue: true,
  groundDepartures: true,
  arrivalWaves: 'realistic',
  formationShare: 0.20, // est.
  studyWinds: Object.freeze(['hw_10', 'lxw_25', 'rxw_25']),
  studyTemps: Object.freeze(['std', 'hot', 'cold']),
});

/**
 * Student Error profiles (Rev 3 TR-225, amended by BUG-07 / TR-228; all `student` values are estimates — est.):
 *   1. Late Look-Out (`reactionDelaySec`: 2 s, est.)
 *   2. Perch Blunder vs. SI (`perchAnywayShare`: 15%, est.)
 *   3. Mixed-Final Closing-Speed Misjudgement (`shortExtendShare`: 15%, `shortExtendTargetFt`: 1,000 ft, est.)
 *   4. Altitude-Hold Wander (`altWanderShare` / `altWanderFt`): parked at 0 (BUG-07; permanent bias distorted
 *      level procedural stacks; realistic temporary wander logged on the design notes).
 */
export const MC_ERROR_PROFILES = Object.freeze({
  none: Object.freeze({
    reactionDelaySec: 0,
    perchAnywayShare: 0,
    shortExtendShare: 0,
    shortExtendTargetFt: 2000,
    altWanderShare: 0,
    altWanderFt: 0,
  }),
  student: Object.freeze({
    reactionDelaySec: 2, // est.
    perchAnywayShare: 0.15, // est.
    shortExtendShare: 0.15, // est.
    shortExtendTargetFt: 1000, // est.
    altWanderShare: 0, // parked (BUG-07)
    altWanderFt: 0, // parked (BUG-07)
  }),
});

/** All known tracks across Phase 1, Rev 2 & Rev 3 campaigns. */
export const MC_TRACKS = Object.freeze([
  'harvard_only',
  'tower_on',
  'procedures_only',
  'geo_off_pure',
  'geo_off_eject',
  'err_0pct',
  'err_10pct',
  'err_25pct',
  'err_delay_2s',
  'fleet_matrix',
  'study_tower_on',
  'study_tower_off',
  'study_error_tower_on',
  'study_error_tower_off',
  'pfl_bucket',
  'temp_hot',
  'temp_cold',
  'single',
]);

const wrapMag = (deg) => {
  const m = ((Math.round(deg) % 360) + 360) % 360;
  return m === 0 ? 360 : m;
};

const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
const randRange = (rng, lo, hi) => lo + rng() * (hi - lo);

/** Draws a Runway 29L wind `{ windBucket, windFromMagDeg, windFromDeg, windKt }` for the named bucket. */
export function drawWindForBucket(bucketId, rng) {
  let windFromMagDeg = 289;
  let windKt = 0;
  switch (bucketId) {
    case 'calm':
      windKt = rng() < 0.5 ? 0 : randInt(rng, 1, 4);
      windFromMagDeg = windKt === 0 ? 289 : randInt(rng, 1, 360);
      break;
    case 'headwind':
      windFromMagDeg = wrapMag(randRange(rng, 264, 314));
      windKt = randInt(rng, 5, 20);
      break;
    case 'left_xwind':
      windFromMagDeg = wrapMag(randRange(rng, 200, 264));
      windKt = randInt(rng, 8, 20);
      break;
    case 'right_xwind':
      // Modular wrap across north: 314M -> 360M -> 019M = [314, 379].
      windFromMagDeg = wrapMag(randRange(rng, 314, 379));
      windKt = randInt(rng, 8, 20);
      break;
    case 'strong_xwind':
      // Crosswind-heavy sectors on either side of 289M, capped at 25 kt (TR-208).
      windFromMagDeg = rng() < 0.55
        ? wrapMag(randRange(rng, 200, 255))
        : wrapMag(randRange(rng, 323, 379));
      windKt = randInt(rng, 20, 25);
      break;
    default:
      windFromMagDeg = 289;
      windKt = 0;
  }
  return {
    windBucket: bucketId,
    windFromMagDeg,
    windFromDeg: magneticToTrue(windFromMagDeg),
    windKt,
  };
}

/** Allocates exact stratified category slots for `n` samples using largest-remainder rounding, then shuffles deterministically. */
function stratifiedList(items, n, rng) {
  if (n <= 0) return [];
  const exact = items.map((it) => ({ item: it, raw: it.weight * n, count: Math.floor(it.weight * n) }));
  let rem = n - exact.reduce((s, e) => s + e.count, 0);
  exact.sort((a, b) => (b.raw - b.count) - (a.raw - a.count));
  for (let i = 0; i < rem; i++) exact[i % exact.length].count++;
  const out = [];
  for (const e of exact) for (let k = 0; k < e.count; k++) out.push(e.item);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Sorts scenario specs by `(fieldTempC, windFromDeg, windKt, seed, track, pilotProfile, scenarioId)` to keep routePath caches hot per worker. */
function sortScenariosForCache(scenarios) {
  return scenarios.sort((a, b) =>
    (a.fieldTempC - b.fieldTempC)
    || (a.windFromDeg - b.windFromDeg)
    || (a.windKt - b.windKt)
    || (a.seed - b.seed)
    || a.track.localeCompare(b.track)
    || (a.pilotProfile ?? 'ideal').localeCompare(b.pilotProfile ?? 'ideal')
    || (a.arrivalWaves ?? 'off').localeCompare(b.arrivalWaves ?? 'off')
    || (normalizeFormationShare(a.formationShare) - normalizeFormationShare(b.formationShare))
    || (a.scenarioId ?? '').localeCompare(b.scenarioId ?? ''));
}

/** Normalizes an optional policy object, returning null when null/empty/all-default so baseline IDs & specs stay untouched. */
const cleanNonDefaultPolicy = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const p = normalizePolicy(raw);
  return isDefaultPolicy(p) ? null : p;
};

/** Draws `seeds` stratified base specs shared across paired tracks. */
function buildBaseSpecs({
  seeds, baseSeed, durationSec, warmupSec, astraDesign = null, harvardDesign = null, policy = null, designLabel = 'rev2',
}) {
  const cleanPolicy = cleanNonDefaultPolicy(policy);
  const policyField = cleanPolicy ? { policy: cleanPolicy } : {};
  const rng = createDice(baseSeed ^ 0x51a7c3);
  const densitySlots = stratifiedList(MC_DENSITY_TIERS, seeds, rng);
  const regimeSlots = stratifiedList(MC_REGIMES, seeds, rng);
  const windSlots = stratifiedList(MC_WIND_BUCKETS, seeds, rng);
  const baseSpecs = [];
  for (let i = 0; i < seeds; i++) {
    const seed = baseSeed + i;
    const drawRng = createDice(seed * 7919 + 17);
    const tier = densitySlots[i];
    const regime = regimeSlots[i];
    const wind = drawWindForBucket(windSlots[i].id, drawRng);
    const harvards = randInt(drawRng, tier.hMin, tier.hMax);
    const grobs = randInt(drawRng, tier.gMin, tier.gMax);
    baseSpecs.push({
      baseIndex: i,
      seed,
      densityTier: tier.id,
      regime: regime.id,
      harvards,
      grobs,
      ...wind,
      fieldTempC: STANDARD_FIELD_TEMP_C,
      tempTag: 'standard',
      durationSec,
      warmupSec,
      astraDesign,
      harvardDesign,
      ...policyField,
      designLabel,
    });
  }
  return { baseSpecs, rng };
}

/** Validates and sanitizes a fleet-matrix axis into unique sorted non-negative integers. */
function sanitizeMatrixAxis(values, fallback) {
  if (!Array.isArray(values)) return [...fallback];
  const seen = new Set();
  for (const raw of values) {
    if (raw === null || raw === undefined || typeof raw === 'boolean') continue;
    if (typeof raw === 'string' && raw.trim() === '') continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) seen.add(n);
  }
  const sorted = [...seen].sort((a, b) => a - b);
  return sorted.length ? sorted : [...fallback];
}

const MATRIX_REGIME_CYCLE = Object.freeze(MC_REGIMES.map((r) => r.id));
const VALID_MATRIX_REGIMES = new Set(MATRIX_REGIME_CYCLE);

/**
 * Builds a Rev 2 experimental campaign by modular preset (Cold-Audit Traps 2-5):
 *   - `'core'` (`4 * seeds`): paired `harvard_only` (`N = H + G`, `0` Grobs), `tower_on` (upgraded Tower SI),
 *     `procedures_only`, `geo_off_pure` at `0%` `perch_anyway`, `0 s` look-out delay, strict SMM (`climbOutRuleBankAway: false`).
 *   - `'error-sweep'` (`4 * errorSeeds`): paired unconfounded arms `err_0pct`, `err_10pct`, `err_25pct`, `err_delay_2s`.
 *   - `'fleet-matrix'` (`cells x 5 wind buckets x matrixRepeats`; default `35 cells x 5 = 175` half-hour runs):
 *     structured `H x G` grid with optional custom axes, multi-repeat wind draws, and fixed or `'all'` regime cycling.
 *   - `'all'`: combines `core` + `error-sweep` + `fleet-matrix`.
 */
export function buildRev2Campaign({
  preset = 'core',
  seeds = MC_DEFAULTS.seeds,
  errorSeeds = MC_DEFAULTS.errorSeeds,
  durationSec = MC_DEFAULTS.durationSec,
  matrixDurationSec = MC_DEFAULTS.matrixDurationSec,
  warmupSec = MC_DEFAULTS.warmupSec,
  baseSeed = MC_DEFAULTS.baseSeed,
  matrixHarvards = MC_MATRIX_AXES.harvards,
  matrixGrobs = MC_MATRIX_AXES.grobs,
  matrixRepeats = 1,
  matrixRegime = 'mixed_si_closed',
  pflMode = 'off',
  groundDepartures = false,
  arrivalWaves = 'off',
  formationShare = 0,
  astraDesign = null,
  harvardDesign = null,
  policy = null,
  designLabel = 'rev2',
} = {}) {
  const cleanPolicy = cleanNonDefaultPolicy(policy);
  const policyField = cleanPolicy ? { policy: cleanPolicy } : {};
  const cleanPflMode = normalizePflMode(pflMode);
  const pflSuffix = cleanPflMode !== 'off' ? `_pfl_${cleanPflMode}` : '';
  const cleanGroundDeps = Boolean(groundDepartures);
  const gdepSuffix = cleanGroundDeps ? '_gdep' : '';
  const gdepField = cleanGroundDeps ? { groundDepartures: true } : {};
  const cleanArrivalWaves = normalizeArrivalWaves(arrivalWaves);
  const wavesSuffix = cleanArrivalWaves !== 'off' ? `_waves_${cleanArrivalWaves}` : '';
  const wavesField = cleanArrivalWaves !== 'off' ? { arrivalWaves: cleanArrivalWaves } : {};
  const cleanFormShare = normalizeFormationShare(formationShare);
  const formSuffix = formationShareIdSuffix(cleanFormShare);
  const formField = cleanFormShare > 0 ? { formationShare: cleanFormShare } : {};
  const scenarios = [];
  const wantCore = preset === 'core' || preset === 'all';
  const wantError = preset === 'error-sweep' || preset === 'all';
  const wantMatrix = preset === 'fleet-matrix' || preset === 'all';

  const coreSeeds = wantCore ? seeds : Math.max(seeds, errorSeeds);
  const { baseSpecs } = buildBaseSpecs({
    seeds: coreSeeds, baseSeed, durationSec, warmupSec, astraDesign, harvardDesign, policy: cleanPolicy, designLabel,
  });

  const rev2StrictDefaults = {
    perchAnywayShare: 0,
    reactionDelaySec: 0,
    climbOutRuleBankAway: false,
    siCatchUpLowApproach: true,
    plannedStackNoMove: true,
    grobInitialMoveOver: true,
    noRunwayBusy: false,
    noEjectOnCollision: false,
    pilotProfile: 'ideal',
    flyingDeviations: false,
    oodaPerception: false,
  };

  if (wantCore) {
    for (const b of baseSpecs.slice(0, seeds)) {
      // Aim 1: Paired Harvard-Only control at equal total aircraft count N = H + G (Trap 3).
      scenarios.push({
        ...b,
        ...rev2StrictDefaults,
        harvards: b.harvards + b.grobs,
        grobs: 0,
        pairedMixedHarvards: b.harvards,
        pairedMixedGrobs: b.grobs,
        scenarioId: `${designLabel}_harvard_only_s${b.seed}${pflSuffix}${gdepSuffix}${wavesSuffix}${formSuffix}`,
        track: 'harvard_only',
        preset: 'core',
        pflMode: cleanPflMode,
        ...gdepField,
        ...wavesField,
        ...formField,
        deconflict: true,
        proceduresOnly: false,
        towerCheckOhbForGrobSi: false,
      });
      // Aim 2 & Aim 3: Mixed fleet with realistic Tower SI approval (RULE-07a) & strict SMM (G2).
      scenarios.push({
        ...b,
        ...rev2StrictDefaults,
        scenarioId: `${designLabel}_tower_on_s${b.seed}${pflSuffix}${gdepSuffix}${wavesSuffix}${formSuffix}`,
        track: 'tower_on',
        preset: 'core',
        pflMode: cleanPflMode,
        ...gdepField,
        ...wavesField,
        ...formField,
        deconflict: true,
        proceduresOnly: false,
        towerCheckOhbForGrobSi: false,
      });
      // Procedures-only mixed fleet (no Tower SI gate).
      scenarios.push({
        ...b,
        ...rev2StrictDefaults,
        scenarioId: `${designLabel}_procedures_only_s${b.seed}${pflSuffix}${gdepSuffix}${wavesSuffix}${formSuffix}`,
        track: 'procedures_only',
        preset: 'core',
        pflMode: cleanPflMode,
        ...gdepField,
        ...wavesField,
        ...formField,
        deconflict: true,
        proceduresOnly: true,
        towerCheckOhbForGrobSi: false,
      });
      // Pure unperturbed geometry (deconfliction off).
      scenarios.push({
        ...b,
        ...rev2StrictDefaults,
        scenarioId: `${designLabel}_geo_off_pure_s${b.seed}${pflSuffix}${gdepSuffix}${wavesSuffix}${formSuffix}`,
        track: 'geo_off_pure',
        preset: 'core',
        pflMode: cleanPflMode,
        ...gdepField,
        ...wavesField,
        ...formField,
        deconflict: false,
        proceduresOnly: true,
        towerCheckOhbForGrobSi: false,
        noRunwayBusy: true,
        noEjectOnCollision: true,
      });
    }
  }

  if (wantError) {
    const errArms = [
      { track: 'err_0pct', perchAnywayShare: 0.00, reactionDelaySec: 0 },
      { track: 'err_10pct', perchAnywayShare: 0.10, reactionDelaySec: 0 },
      { track: 'err_25pct', perchAnywayShare: 0.25, reactionDelaySec: 0 },
      { track: 'err_delay_2s', perchAnywayShare: 0.00, reactionDelaySec: 2 },
    ];
    for (const b of baseSpecs.slice(0, Math.min(errorSeeds, baseSpecs.length))) {
      for (const arm of errArms) {
        scenarios.push({
          ...b,
          ...rev2StrictDefaults,
          ...arm,
          scenarioId: `${designLabel}_${arm.track}_s${b.seed}${pflSuffix}${gdepSuffix}${wavesSuffix}${formSuffix}`,
          track: arm.track,
          preset: 'error-sweep',
          pflMode: cleanPflMode,
          ...gdepField,
          ...wavesField,
          ...formField,
          deconflict: true,
          proceduresOnly: false,
          towerCheckOhbForGrobSi: false,
        });
      }
    }
  }

  if (wantMatrix) {
    const cleanHarvards = sanitizeMatrixAxis(matrixHarvards, MC_MATRIX_AXES.harvards);
    const cleanGrobs = sanitizeMatrixAxis(matrixGrobs, MC_MATRIX_AXES.grobs);
    const rawRep = Number(matrixRepeats);
    const repeats = Number.isFinite(rawRep) && rawRep >= 1 ? Math.floor(rawRep) : 1;
    const cycleAllRegimes = matrixRegime === 'all';
    const fixedRegime = VALID_MATRIX_REGIMES.has(matrixRegime) ? matrixRegime : 'mixed_si_closed';
    const totalCells = cleanHarvards.length * cleanGrobs.length
      - (cleanHarvards.includes(0) && cleanGrobs.includes(0) ? 1 : 0);
    const repStride = Math.max(10_000, totalCells * 10);

    let cellIdx = 0;
    for (const h of cleanHarvards) {
      for (const g of cleanGrobs) {
        if (h === 0 && g === 0) continue;
        const densityTier = (h + g) <= 6 ? 'light' : (h + g) <= 12 ? 'typical' : 'peak';
        for (let rep = 0; rep < repeats; rep++) {
          for (let wIdx = 0; wIdx < MC_WIND_BUCKETS.length; wIdx++) {
            const wb = MC_WIND_BUCKETS[wIdx];
            const seed = baseSeed + 80_000 + rep * repStride + cellIdx * 10 + wIdx;
            const drawRng = createDice(seed * 7919 + 43);
            const wind = drawWindForBucket(wb.id, drawRng);
            const regime = cycleAllRegimes
              ? MATRIX_REGIME_CYCLE[(rep * MC_WIND_BUCKETS.length + wIdx) % MATRIX_REGIME_CYCLE.length]
              : fixedRegime;
            const scenarioId = rep === 0
              ? `${designLabel}_matrix_${h}H_${g}G_${wb.id}${pflSuffix}${gdepSuffix}${wavesSuffix}${formSuffix}_s${seed}`
              : `${designLabel}_matrix_${h}H_${g}G_${wb.id}${pflSuffix}${gdepSuffix}${wavesSuffix}${formSuffix}_r${rep}_s${seed}`;
            scenarios.push({
              baseIndex: cellIdx,
              scenarioId,
              seed,
              track: 'fleet_matrix',
              preset: 'fleet-matrix',
              pflMode: cleanPflMode,
              ...gdepField,
              ...wavesField,
              ...formField,
              densityTier,
              regime,
              harvards: h,
              grobs: g,
              ...wind,
              fieldTempC: STANDARD_FIELD_TEMP_C,
              tempTag: 'standard',
              durationSec: matrixDurationSec,
              warmupSec,
              astraDesign,
              harvardDesign,
              ...policyField,
              designLabel,
              ...rev2StrictDefaults,
              deconflict: true,
              proceduresOnly: false,
              towerCheckOhbForGrobSi: false,
            });
          }
        }
        cellIdx++;
      }
    }
  }

  return sortScenariosForCache(scenarios);
}

/**
 * Builds the Rev 3 Study Matrix campaign (TR-226):
 *   - 3 fixed Runway 29L winds (`hw_10`, `lxw_25`, `rxw_25`) x fleet mixes (default `[4,8] H x [0,1,2,4,8] G`).
 *   - Paired Tower ON (`study_tower_on`) vs Tower OFF (`study_tower_off`, deduplicating `0G` -> 54 baseline cells).
 *   - Optional paired Student Error arm (`includeErrorArm: true`, default `4H x 4G` & `8H x 4G` -> +12 cells)
 *     using `MC_ERROR_PROFILES.student` (est. profile, TR-225; altWander parked at 0 per BUG-07).
 *   - Common Random Numbers (Catch #12): every `(h, g, repeatIdx)` shares ONE seed across all 3 winds, Tower ON/OFF,
 *     and Error ON/OFF, and shares the same stratified 40/40/20 `regimeSchedule[repeatIdx]`.
 */
export function buildStudyMatrixCampaign({
  studyHours = 100,
  durationSec = MC_DEFAULTS.durationSec,
  warmupSec = MC_DEFAULTS.warmupSec,
  baseSeed = MC_DEFAULTS.baseSeed,
  harvards = MC_STUDY_AXES.harvards,
  grobs = MC_STUDY_AXES.grobs,
  fleetPairs = null,
  winds = null,
  studyTemps = null,
  temps = null,
  errorProfile = 'none',
  includeErrorArm = false,
  errorArmCells = [[4, 4], [8, 4]],
  pilotProfile = 'ideal',
  includePilotArm = false,
  flyingDeviations,
  oodaPerception,
  annexJRadio,
  vhfClearanceQueue,
  groundDepartures,
  arrivalWaves,
  formationShare = 0,
  overrides = {},
  pflMode = null,
  astraDesign = null,
  harvardDesign = null,
  policy = null,
  designLabel = 'rev3',
  preset = 'study-matrix',
} = {}) {
  const cleanHarvards = sanitizeMatrixAxis(harvards, MC_STUDY_AXES.harvards);
  const cleanGrobs = sanitizeMatrixAxis(grobs, MC_STUDY_AXES.grobs);
  const rawHours = Number(studyHours);
  const hours = Number.isFinite(rawHours) && rawHours >= 1 ? Math.floor(rawHours) : 1;
  const baseErrKey = Object.prototype.hasOwnProperty.call(MC_ERROR_PROFILES, errorProfile) ? errorProfile : 'none';
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const cleanPolicy = cleanNonDefaultPolicy(policy ?? ov.policy);
  const policyField = cleanPolicy ? { policy: cleanPolicy } : {};
  const cleanPflMode = normalizePflMode(pflMode ?? ov.pflMode);
  const pflSuffix = cleanPflMode !== 'off' ? `_pfl_${cleanPflMode}` : '';
  const cleanArrivalWaves = normalizeArrivalWaves(arrivalWaves ?? ov.arrivalWaves);
  const wavesSuffix = cleanArrivalWaves !== 'off' ? `_waves_${cleanArrivalWaves}` : '';
  const cleanFormShare = normalizeFormationShare(formationShare ?? ov.formationShare);
  const formSuffix = formationShareIdSuffix(cleanFormShare);
  const canonicalWindIds = Object.keys(MC_STUDY_WINDS);
  let studyWinds;
  if (winds == null) {
    studyWinds = canonicalWindIds.map((id) => MC_STUDY_WINDS[id]);
  } else {
    if (!Array.isArray(winds) || winds.length === 0) {
      throw new Error(`Invalid study winds: expected a non-empty array of (${canonicalWindIds.join(', ')})`);
    }
    const requested = new Set();
    for (const raw of winds) {
      const wId = typeof raw === 'string' ? raw.trim() : '';
      if (!Object.prototype.hasOwnProperty.call(MC_STUDY_WINDS, wId)) {
        throw new Error(`Unknown study wind "${raw}". Valid: ${canonicalWindIds.join(', ')}`);
      }
      requested.add(wId);
    }
    studyWinds = canonicalWindIds.filter((id) => requested.has(id)).map((id) => MC_STUDY_WINDS[id]);
  }

  const canonicalTempIds = Object.keys(MC_STUDY_TEMPS);
  const reqTemps = studyTemps ?? temps;
  let tempList;
  if (reqTemps == null) {
    if (Number.isFinite(ov.fieldTempC)) {
      const tag = tempTagFromTempC(ov.fieldTempC);
      const id = tag === 'standard' ? 'std' : tag;
      tempList = [{
        id,
        tempTag: tag,
        label: MC_STUDY_TEMPS[id]?.label ?? `${ov.fieldTempC}°C`,
        fieldTempC: ov.fieldTempC,
      }];
    } else {
      tempList = [MC_STUDY_TEMPS.std];
    }
  } else {
    if (!Array.isArray(reqTemps) || reqTemps.length === 0) {
      throw new Error(`Invalid study temps: expected a non-empty array of (${canonicalTempIds.join(', ')})`);
    }
    const requestedTemps = new Set();
    for (const raw of reqTemps) {
      const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      const id = s === 'standard' ? 'std' : s;
      if (!Object.prototype.hasOwnProperty.call(MC_STUDY_TEMPS, id)) {
        throw new Error(`Unknown study temp "${raw}". Valid: ${canonicalTempIds.join(', ')}`);
      }
      requestedTemps.add(id);
    }
    tempList = canonicalTempIds.filter((id) => requestedTemps.has(id)).map((id) => MC_STUDY_TEMPS[id]);
  }

  const rawPilot = pilotProfile ?? ov.pilotProfile ?? 'ideal';
  if (typeof rawPilot !== 'string' || !Object.hasOwn(PILOT_PROFILES, rawPilot)) {
    throw new Error(`Unknown pilot profile "${rawPilot}". Valid: ${Object.keys(PILOT_PROFILES).join(', ')}`);
  }
  const wantPilotArm = includePilotArm === true;
  if (wantPilotArm && (includeErrorArm === true || baseErrKey !== 'none')) {
    throw new Error('Cannot combine includePilotArm with includeErrorArm or non-none errorProfile');
  }
  const basePilotId = wantPilotArm ? 'ideal' : rawPilot;
  const armPilotId = wantPilotArm ? (isPilotProfileActive(rawPilot) ? rawPilot : 'mixed_wing') : null;
  const basePilotActive = isPilotProfileActive(basePilotId);
  const baseFlyDev = basePilotActive && (flyingDeviations !== undefined ? Boolean(flyingDeviations) : ov.flyingDeviations !== false);
  const baseOodaPerc = basePilotActive && (oodaPerception !== undefined ? Boolean(oodaPerception) : ov.oodaPerception !== false);
  const armFlyDev = armPilotId ? (flyingDeviations !== undefined ? Boolean(flyingDeviations) : ov.flyingDeviations !== false) : false;
  const armOodaPerc = armPilotId ? (oodaPerception !== undefined ? Boolean(oodaPerception) : ov.oodaPerception !== false) : false;

  const regimeSchedule = stratifiedList(MC_REGIMES, hours, createDice(baseSeed ^ 0x73747564));

  const cellList = [];
  if (Array.isArray(fleetPairs) && fleetPairs.length > 0) {
    const seenPairs = new Set();
    for (const pair of fleetPairs) {
      const rawH = Array.isArray(pair) ? pair[0] : pair?.h ?? pair?.harvards;
      const rawG = Array.isArray(pair) ? pair[1] : pair?.g ?? pair?.grobs;
      const h = Number(rawH);
      const g = Number(rawG);
      if (!Number.isInteger(h) || h < 0 || !Number.isInteger(g) || g < 0) {
        throw new Error(`Invalid fleet pair "${JSON.stringify(pair)}": expected non-negative integers (h, g)`);
      }
      if (h === 0 && g === 0) continue;
      const pk = `${h}_${g}`;
      if (seenPairs.has(pk)) continue;
      seenPairs.add(pk);
      cellList.push({ h, g, cellIdx: cellList.length });
    }
    if (cellList.length === 0) {
      throw new Error('Invalid fleetPairs: at least one non-zero (H, G) cell is required');
    }
  } else {
    for (const h of cleanHarvards) {
      for (const g of cleanGrobs) {
        if (h === 0 && g === 0) continue;
        cellList.push({ h, g, cellIdx: cellList.length });
      }
    }
  }
  const totalCells = cellList.length;
  const cellStride = Math.max(1000, totalCells * 4);

  const errorArmSet = new Set();
  if (!wantPilotArm && !basePilotActive && includeErrorArm === true && baseErrKey === 'none' && Array.isArray(errorArmCells)) {
    for (const pair of errorArmCells) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const eh = Number(pair[0]);
      const eg = Number(pair[1]);
      if (Number.isInteger(eh) && Number.isInteger(eg) && eg > 0) errorArmSet.add(`${eh}_${eg}`);
    }
  }

  const makeSpec = ({
    h, g, cellIdx, r, seed, regime, wind, tempEntry, proceduresOnly,
    runErrKey, applyErrorOverrides, runPilotId, runFlyDev, runOodaPerc, isPairedPilotArm,
  }) => {
    const towerMode = proceduresOnly ? 'off' : 'on';
    const cleanRunPilot = normalizePilotProfileId(runPilotId);
    const pilotActive = isPilotProfileActive(cleanRunPilot);
    const flyDev = pilotActive && Boolean(runFlyDev);
    const oodaPerc = pilotActive && Boolean(runOodaPerc);
    const effectiveErrKey = pilotActive ? 'none' : runErrKey;
    const errBase = MC_ERROR_PROFILES[effectiveErrKey] ?? MC_ERROR_PROFILES.none;
    const useErrorTrack = isPairedPilotArm || effectiveErrKey !== 'none';
    const track = !useErrorTrack
      ? (proceduresOnly ? 'study_tower_off' : 'study_tower_on')
      : (proceduresOnly ? 'study_error_tower_off' : 'study_error_tower_on');
    const densityTier = (h + g) <= 6 ? 'light' : (h + g) <= 12 ? 'typical' : 'peak';
    const fieldTempC = tempEntry.fieldTempC;
    const tempTag = tempEntry.tempTag;
    const tempSuffix = tempTag !== 'standard' ? `_t_${tempTag}` : '';
    const profileSuffix = pilotActive ? `_${cleanRunPilot}_${PILOT_PARAM_VERSION}_d${flyDev ? 1 : 0}o${oodaPerc ? 1 : 0}` : '';
    const cleanVhfQueue = vhfClearanceQueue !== undefined ? Boolean(vhfClearanceQueue) : Boolean(ov.vhfClearanceQueue);
    const cleanAnnexJ = (annexJRadio !== undefined ? Boolean(annexJRadio) : Boolean(ov.annexJRadio)) || cleanVhfQueue;
    const cleanGroundDeps = groundDepartures !== undefined ? Boolean(groundDepartures) : Boolean(ov.groundDepartures);
    const radioSuffix = `${cleanAnnexJ ? '_radio' : ''}${cleanVhfQueue ? '_vhfq' : ''}${cleanGroundDeps ? '_gdep' : ''}${wavesSuffix}${formSuffix}`;
    return {
      baseIndex: cellIdx,
      repeatIdx: r,
      scenarioId: `${designLabel}_study_${h}H_${g}G_${wind.id}${tempSuffix}_t${towerMode}_${effectiveErrKey}${profileSuffix}${pflSuffix}${radioSuffix}_r${r}_s${seed}`,
      seed,
      track,
      preset,
      towerMode,
      tempTag,
      errorProfile: effectiveErrKey,
      pflMode: cleanPflMode,
      pilotProfile: cleanRunPilot,
      flyingDeviations: flyDev,
      oodaPerception: oodaPerc,
      annexJRadio: cleanAnnexJ,
      vhfClearanceQueue: cleanVhfQueue,
      groundDepartures: cleanGroundDeps,
      arrivalWaves: cleanArrivalWaves,
      ...(cleanFormShare > 0 ? { formationShare: cleanFormShare } : {}),
      ...(pilotActive ? { pilotParamVersion: PILOT_PARAM_VERSION } : {}),
      densityTier,
      regime,
      harvards: h,
      grobs: g,
      windBucket: wind.id,
      windFromMagDeg: wind.windFromMagDeg,
      windFromDeg: wind.windFromDeg,
      windKt: wind.windKt,
      fieldTempC,
      tempTag,
      durationSec,
      warmupSec,
      astraDesign,
      harvardDesign,
      ...policyField,
      designLabel,
      deconflict: true,
      proceduresOnly,
      // RULE-07a: realistic human Tower checks SI traffic only by default (OHB prediction is opt-in only).
      towerCheckOhbForGrobSi: (ov.towerCheckOhbForGrobSi === true || cleanPolicy?.towerGrobSiPolicy === 'si_plus_ohb_predict') && !proceduresOnly,
      towerFlyThroughStackedBreak: ov.towerFlyThroughStackedBreak !== undefined
        ? Boolean(ov.towerFlyThroughStackedBreak) && !proceduresOnly
        : !proceduresOnly,
      lowWingBlindSpot: pilotActive ? true : (ov.lowWingBlindSpot !== false),
      climbOutRuleBankAway: false,
      perchAnywayShare: pilotActive ? 0 : (applyErrorOverrides && Number.isFinite(ov.perchAnywayShare) ? ov.perchAnywayShare : errBase.perchAnywayShare),
      reactionDelaySec: pilotActive ? 0 : (applyErrorOverrides && Number.isFinite(ov.reactionDelaySec) ? ov.reactionDelaySec : errBase.reactionDelaySec),
      shortExtendShare: pilotActive ? 0 : (applyErrorOverrides && Number.isFinite(ov.shortExtendShare) ? ov.shortExtendShare : errBase.shortExtendShare),
      shortExtendTargetFt: Number.isFinite(ov.shortExtendTargetFt) ? ov.shortExtendTargetFt : errBase.shortExtendTargetFt,
      altWanderShare: pilotActive ? 0 : (applyErrorOverrides && Number.isFinite(ov.altWanderShare) ? ov.altWanderShare : errBase.altWanderShare),
      altWanderFt: pilotActive ? 0 : (applyErrorOverrides && Number.isFinite(ov.altWanderFt) ? ov.altWanderFt : errBase.altWanderFt),
      siCatchUpLowApproach: true,
      plannedStackNoMove: true,
      grobInitialMoveOver: true,
      noRunwayBusy: false,
      noEjectOnCollision: false,
    };
  };

  const scenarios = [];
  for (const { h, g, cellIdx } of cellList) {
    const wantErrorPair = !wantPilotArm && !basePilotActive && g > 0 && errorArmSet.has(`${h}_${g}`);
    for (let r = 0; r < hours; r++) {
      const seed = baseSeed + 200_000 + r * cellStride + cellIdx;
      const regime = regimeSchedule[r].id;
      for (const tempEntry of tempList) {
        for (const wind of studyWinds) {
          scenarios.push(makeSpec({
            h, g, cellIdx, r, seed, regime, wind, tempEntry, proceduresOnly: false,
            runErrKey: baseErrKey, applyErrorOverrides: !includeErrorArm,
            runPilotId: basePilotId, runFlyDev: baseFlyDev, runOodaPerc: baseOodaPerc, isPairedPilotArm: false,
          }));
          if (g > 0) {
            scenarios.push(makeSpec({
              h, g, cellIdx, r, seed, regime, wind, tempEntry, proceduresOnly: true,
              runErrKey: baseErrKey, applyErrorOverrides: !includeErrorArm,
              runPilotId: basePilotId, runFlyDev: baseFlyDev, runOodaPerc: baseOodaPerc, isPairedPilotArm: false,
            }));
          }
          if (wantPilotArm && armPilotId) {
            scenarios.push(makeSpec({
              h, g, cellIdx, r, seed, regime, wind, tempEntry, proceduresOnly: false,
              runErrKey: 'none', applyErrorOverrides: false,
              runPilotId: armPilotId, runFlyDev: armFlyDev, runOodaPerc: armOodaPerc, isPairedPilotArm: true,
            }));
            if (g > 0) {
              scenarios.push(makeSpec({
                h, g, cellIdx, r, seed, regime, wind, tempEntry, proceduresOnly: true,
                runErrKey: 'none', applyErrorOverrides: false,
                runPilotId: armPilotId, runFlyDev: armFlyDev, runOodaPerc: armOodaPerc, isPairedPilotArm: true,
              }));
            }
          } else if (wantErrorPair) {
            scenarios.push(makeSpec({
              h, g, cellIdx, r, seed, regime, wind, tempEntry, proceduresOnly: false,
              runErrKey: 'student', applyErrorOverrides: true,
              runPilotId: 'ideal', runFlyDev: false, runOodaPerc: false, isPairedPilotArm: false,
            }));
            scenarios.push(makeSpec({
              h, g, cellIdx, r, seed, regime, wind, tempEntry, proceduresOnly: true,
              runErrKey: 'student', applyErrorOverrides: true,
              runPilotId: 'ideal', runFlyDev: false, runOodaPerc: false, isPairedPilotArm: false,
            }));
          }
        }
      }
    }
  }

  return sortScenariosForCache(scenarios);
}

/**
 * Builds the unified "Realistic CYMJ Day" campaign (TR-269, Spec 4.23), delegating to
 * `buildStudyMatrixCampaign` with `REALISTIC_CYMJ_DAY_PRESET` locked defaults while honoring
 * any explicit caller overrides (`studyHours`, `durationSec`/`durationMin`, `studyWinds`,
 * `studyTemps`, `harvards`, `grobs`, `fleetPairs`, `includeErrorArm`, etc.).
 */
export function buildRealisticDayCampaign(opts = {}) {
  const raw = opts && typeof opts === 'object' ? opts : {};
  const includeErrorArm = raw.includeErrorArm ?? false;
  const errorProfile = raw.errorProfile ?? 'none';
  const includePilotArm = raw.includePilotArm !== undefined
    ? raw.includePilotArm
    : (includeErrorArm === true || errorProfile !== 'none' ? false : REALISTIC_CYMJ_DAY_PRESET.includePilotArm);
  const durationSec = raw.durationSec !== undefined
    ? raw.durationSec
    : (Number.isFinite(Number(raw.durationMin)) && Number(raw.durationMin) > 0
      ? Math.round(Number(raw.durationMin) * 60)
      : MC_DEFAULTS.durationSec);
  const warmupSec = raw.warmupSec !== undefined
    ? raw.warmupSec
    : (Number.isFinite(Number(raw.warmupMin)) && Number(raw.warmupMin) >= 0
      ? Math.round(Number(raw.warmupMin) * 60)
      : MC_DEFAULTS.warmupSec);
  const harvards = Number.isInteger(raw.harvards) ? [raw.harvards] : raw.harvards;
  const grobs = Number.isInteger(raw.grobs) ? [raw.grobs] : raw.grobs;
  return buildStudyMatrixCampaign({
    ...REALISTIC_CYMJ_DAY_PRESET,
    ...raw,
    preset: raw.preset ?? 'realistic-day',
    includePilotArm,
    durationSec,
    warmupSec,
    ...(harvards !== undefined ? { harvards } : {}),
    ...(grobs !== undefined ? { grobs } : {}),
    winds: raw.winds ?? raw.studyWinds ?? REALISTIC_CYMJ_DAY_PRESET.studyWinds,
    studyTemps: raw.studyTemps ?? raw.temps ?? REALISTIC_CYMJ_DAY_PRESET.studyTemps,
  });
}

/**
 * Builds a single deterministic scenario spec for CLI `--preset single` and PR B browser Web Workers.
 */
export function buildSingleScenarioSpec({
  harvards = 6,
  grobs = 3,
  windFromMagDeg = 289,
  windKt = 10,
  windBucket = 'custom',
  regime = 'mixed_si_closed',
  durationSec = MC_DEFAULTS.durationSec,
  warmupSec = MC_DEFAULTS.warmupSec,
  seed = MC_DEFAULTS.baseSeed,
  fieldTempC = STANDARD_FIELD_TEMP_C,
  deconflict = true,
  proceduresOnly = false,
  towerCheckOhbForGrobSi = false,
  towerFlyThroughStackedBreak = false,
  lowWingBlindSpot = false,
  climbOutRuleBankAway = false,
  errorProfile = 'none',
  perchAnywayShare,
  reactionDelaySec,
  shortExtendShare,
  shortExtendTargetFt,
  altWanderShare,
  altWanderFt,
  siCatchUpLowApproach = true,
  noRunwayBusy = false,
  noEjectOnCollision = false,
  pilotProfile = 'ideal',
  flyingDeviations = false,
  oodaPerception = false,
  annexJRadio = false,
  vhfClearanceQueue = false,
  groundDepartures = false,
  arrivalWaves = 'off',
  formationShare = 0,
  pilotSeed,
  track = 'single',
  pflMode = 'off',
  astraDesign = null,
  harvardDesign = null,
  policy = null,
  designLabel = 'custom',
} = {}) {
  const cleanPolicy = cleanNonDefaultPolicy(policy);
  const policyField = cleanPolicy ? { policy: cleanPolicy } : {};
  const errBase = MC_ERROR_PROFILES[errorProfile] ?? MC_ERROR_PROFILES.none;
  const densityTier = (harvards + grobs) <= 6 ? 'light' : (harvards + grobs) <= 12 ? 'typical' : 'peak';
  const cleanProfile = normalizePilotProfileId(pilotProfile);
  const pilotActive = isPilotProfileActive(cleanProfile);
  const flyDev = pilotActive && Boolean(flyingDeviations);
  const oodaPerc = pilotActive && Boolean(oodaPerception);
  const cleanVhfQueue = Boolean(vhfClearanceQueue);
  const cleanAnnexJ = Boolean(annexJRadio) || cleanVhfQueue;
  const cleanGroundDeps = Boolean(groundDepartures);
  const cleanArrivalWaves = normalizeArrivalWaves(arrivalWaves);
  const wavesSuffix = cleanArrivalWaves !== 'off' ? `_waves_${cleanArrivalWaves}` : '';
  const cleanFormShare = normalizeFormationShare(formationShare);
  const formSuffix = formationShareIdSuffix(cleanFormShare);
  const radioSuffix = `${cleanAnnexJ ? '_radio' : ''}${cleanVhfQueue ? '_vhfq' : ''}${cleanGroundDeps ? '_gdep' : ''}${wavesSuffix}${formSuffix}`;
  const cleanPflMode = normalizePflMode(pflMode);
  const pflSuffix = cleanPflMode !== 'off' ? `_pfl_${cleanPflMode}` : '';
  const tempTag = tempTagFromTempC(fieldTempC);
  const tempSuffix = tempTag !== 'standard' ? `_t_${tempTag}` : '';
  const profileSuffix = pilotActive ? `_${cleanProfile}_${PILOT_PARAM_VERSION}_d${flyDev ? 1 : 0}o${oodaPerc ? 1 : 0}` : '';
  return {
    baseIndex: 0,
    scenarioId: `${designLabel}_${track}_${harvards}H_${grobs}G${tempSuffix}${pflSuffix}_s${seed}${profileSuffix}${radioSuffix}`,
    seed,
    track,
    preset: 'single',
    towerMode: proceduresOnly ? 'off' : 'on',
    errorProfile: pilotActive ? 'none' : (errorProfile ?? 'none'),
    pflMode: cleanPflMode,
    pilotProfile: cleanProfile,
    flyingDeviations: flyDev,
    oodaPerception: oodaPerc,
    annexJRadio: cleanAnnexJ,
    vhfClearanceQueue: cleanVhfQueue,
    groundDepartures: cleanGroundDeps,
    arrivalWaves: cleanArrivalWaves,
    ...(cleanFormShare > 0 ? { formationShare: cleanFormShare } : {}),
    ...(Number.isFinite(pilotSeed) ? { pilotSeed } : {}),
    ...(pilotActive ? { pilotParamVersion: PILOT_PARAM_VERSION } : {}),
    densityTier,
    regime,
    harvards,
    grobs,
    windBucket,
    windFromMagDeg: wrapMag(windFromMagDeg),
    windFromDeg: magneticToTrue(wrapMag(windFromMagDeg)),
    windKt,
    fieldTempC,
    tempTag,
    durationSec,
    warmupSec,
    deconflict,
    proceduresOnly,
    towerCheckOhbForGrobSi: towerCheckOhbForGrobSi || (cleanPolicy?.towerGrobSiPolicy === 'si_plus_ohb_predict' && !proceduresOnly),
    towerFlyThroughStackedBreak: Boolean(towerFlyThroughStackedBreak),
    lowWingBlindSpot: pilotActive ? true : Boolean(lowWingBlindSpot),
    climbOutRuleBankAway,
    perchAnywayShare: pilotActive ? 0 : (Number.isFinite(perchAnywayShare) ? perchAnywayShare : errBase.perchAnywayShare),
    reactionDelaySec: pilotActive ? 0 : (Number.isFinite(reactionDelaySec) ? reactionDelaySec : errBase.reactionDelaySec),
    shortExtendShare: pilotActive ? 0 : (Number.isFinite(shortExtendShare) ? shortExtendShare : errBase.shortExtendShare),
    shortExtendTargetFt: Number.isFinite(shortExtendTargetFt) ? shortExtendTargetFt : errBase.shortExtendTargetFt,
    altWanderShare: pilotActive ? 0 : (Number.isFinite(altWanderShare) ? altWanderShare : errBase.altWanderShare),
    altWanderFt: pilotActive ? 0 : (Number.isFinite(altWanderFt) ? altWanderFt : errBase.altWanderFt),
    siCatchUpLowApproach,
    plannedStackNoMove: true,
    grobInitialMoveOver: true,
    noRunwayBusy,
    noEjectOnCollision,
    astraDesign,
    harvardDesign,
    ...policyField,
    designLabel,
  };
}

/**
 * Builds the Phase 1 legacy campaign list (preserved for backward compatibility).
 */
export function buildCampaign({
  seeds = MC_DEFAULTS.seeds,
  durationSec = MC_DEFAULTS.durationSec,
  warmupSec = MC_DEFAULTS.warmupSec,
  pflRuns = MC_DEFAULTS.pflRuns,
  tempPairs = MC_DEFAULTS.tempPairs,
  baseSeed = MC_DEFAULTS.baseSeed,
  tracks = ['tower_on', 'procedures_only', 'geo_off_pure', 'geo_off_eject'],
  astraDesign = null,
  harvardDesign = null,
  policy = null,
  designLabel = 'baseline',
} = {}) {
  const cleanPolicy = cleanNonDefaultPolicy(policy);
  const policyField = cleanPolicy ? { policy: cleanPolicy } : {};
  const { baseSpecs, rng } = buildBaseSpecs({
    seeds, baseSeed, durationSec, warmupSec, astraDesign, harvardDesign, policy: cleanPolicy, designLabel,
  });

  const scenarios = [];
  for (const b of baseSpecs) {
    for (const track of tracks) {
      const isGeoPure = track === 'geo_off_pure';
      const isGeoEject = track === 'geo_off_eject';
      scenarios.push({
        ...b,
        scenarioId: `${designLabel}_${track}_s${b.seed}`,
        track,
        pflMode: 'off',
        pilotProfile: 'ideal',
        flyingDeviations: false,
        oodaPerception: false,
        deconflict: !(isGeoPure || isGeoEject),
        proceduresOnly: track === 'procedures_only' || isGeoPure || isGeoEject,
        noRunwayBusy: isGeoPure,
        noEjectOnCollision: isGeoPure,
        towerCheckOhbForGrobSi: false,
        climbOutRuleBankAway: true,
        perchAnywayShare: 0.25,
        reactionDelaySec: 0,
        siCatchUpLowApproach: true,
      });
    }
  }

  const actualTempPairs = Math.min(tempPairs, baseSpecs.length);
  for (let i = 0; i < actualTempPairs; i++) {
    const b = baseSpecs[i];
    for (const [track, fieldTempC, tempTag] of [['temp_hot', HOT_TEMP_C, 'hot'], ['temp_cold', COLD_TEMP_C, 'cold']]) {
      scenarios.push({
        ...b,
        scenarioId: `${designLabel}_${track}_s${b.seed}`,
        track,
        pflMode: 'off',
        pilotProfile: 'ideal',
        flyingDeviations: false,
        oodaPerception: false,
        fieldTempC,
        tempTag,
        deconflict: true,
        proceduresOnly: false,
        noRunwayBusy: false,
        noEjectOnCollision: false,
        towerCheckOhbForGrobSi: false,
        climbOutRuleBankAway: true,
        perchAnywayShare: 0.25,
        reactionDelaySec: 0,
        siCatchUpLowApproach: true,
      });
    }
  }

  const pflWindSlots = stratifiedList(MC_WIND_BUCKETS, pflRuns, rng);
  const pflTierSlots = stratifiedList(MC_DENSITY_TIERS, pflRuns, rng);
  for (let i = 0; i < pflRuns; i++) {
    const seed = baseSeed + 50_000 + i;
    const drawRng = createDice(seed * 7919 + 31);
    const tier = pflTierSlots[i];
    const wind = drawWindForBucket(pflWindSlots[i].id, drawRng);
    const harvards = randInt(drawRng, tier.hMin, tier.hMax);
    const grobs = randInt(drawRng, tier.gMin, tier.gMax);
    scenarios.push({
      baseIndex: seeds + i,
      scenarioId: `${designLabel}_pfl_bucket_s${seed}`,
      seed,
      track: 'pfl_bucket',
      pflMode: 'off',
      pilotProfile: 'ideal',
      flyingDeviations: false,
      oodaPerception: false,
      densityTier: tier.id,
      regime: 'pfl_bucket',
      harvards,
      grobs,
      ...wind,
      fieldTempC: STANDARD_FIELD_TEMP_C,
      tempTag: 'standard',
      durationSec,
      warmupSec,
      deconflict: true,
      proceduresOnly: false,
      noRunwayBusy: false,
      noEjectOnCollision: false,
      towerCheckOhbForGrobSi: false,
      climbOutRuleBankAway: true,
      perchAnywayShare: 0.25,
      reactionDelaySec: 0,
      siCatchUpLowApproach: true,
      astraDesign,
      harvardDesign,
      ...policyField,
      designLabel,
    });
  }

  return sortScenariosForCache(scenarios);
}

/** Creates a fresh Moose Jaw setup configured for a Monte Carlo scenario (zero mutation of shared BUILT_IN). */
export function buildScenarioSetup(spec) {
  const baseProfile = BUILT_IN[0].profile;
  const routes = structuredClone(baseProfile.routes);
  if (spec.astraDesign) {
    const astra = routes.find((r) => r.id === 'PAT_ASTRA');
    if (astra) astra.design = structuredClone(spec.astraDesign);
  }
  if (spec.harvardDesign) {
    const pat1 = routes.find((r) => r.id === 'PAT1');
    if (pat1) pat1.design = structuredClone(spec.harvardDesign);
  }
  const regimeDef = MC_REGIMES.find((r) => r.id === spec.regime);
  const randomizeOdds = spec.track === 'pfl_bucket' ? PFL_REGIME_ODDS : (regimeDef?.odds ?? MC_REGIMES[0].odds);
  const cleanProfile = normalizePilotProfileId(spec.pilotProfile);
  const pilotActive = isPilotProfileActive(cleanProfile);
  const hasExplicitPolicy = Boolean(
    spec.policy
    || spec.finalSpacingFt !== undefined
    || spec.dissimilarFinalSpacingFt !== undefined
    || spec.grobStraightInSpacingFt !== undefined
    || spec.harvardLaterBreak !== undefined
    || spec.towerGrobSiPolicy !== undefined
    || spec.towerGrobSiCircuitCap !== undefined
    || spec.grobExtendUnderHarvardFinal !== undefined
    || spec.towerEarlyPflHold !== undefined
    || spec.climbOutOvertakePolicy !== undefined,
  );
  const normPolicy = hasExplicitPolicy
    ? normalizePolicy({
      ...(spec.policy && typeof spec.policy === 'object' ? spec.policy : {}),
      ...(spec.finalSpacingFt !== undefined ? { finalSpacingFt: spec.finalSpacingFt } : {}),
      ...(spec.dissimilarFinalSpacingFt !== undefined ? { dissimilarFinalSpacingFt: spec.dissimilarFinalSpacingFt } : {}),
      ...(spec.grobStraightInSpacingFt !== undefined ? { grobStraightInSpacingFt: spec.grobStraightInSpacingFt } : {}),
      ...(spec.harvardLaterBreak !== undefined ? { harvardLaterBreak: spec.harvardLaterBreak } : {}),
      ...(spec.towerGrobSiPolicy !== undefined ? { towerGrobSiPolicy: spec.towerGrobSiPolicy } : {}),
      ...(spec.towerGrobSiCircuitCap !== undefined ? { towerGrobSiCircuitCap: spec.towerGrobSiCircuitCap } : {}),
      ...(spec.grobExtendUnderHarvardFinal !== undefined ? { grobExtendUnderHarvardFinal: spec.grobExtendUnderHarvardFinal } : {}),
      ...(spec.towerEarlyPflHold !== undefined ? { towerEarlyPflHold: spec.towerEarlyPflHold } : {}),
      ...(spec.climbOutOvertakePolicy !== undefined ? { climbOutOvertakePolicy: spec.climbOutOvertakePolicy } : {}),
    })
    : null;
  const applyPolicy = Boolean(normPolicy && !isDefaultPolicy(normPolicy));
  return {
    name: spec.scenarioId,
    anchor: structuredClone(baseProfile.anchor),
    routes,
    aircraft: [],
    routeOptions: {
      flyRoundedTurns: true,
      radiusFromG: true,
      manualRadiusFt: 1800,
      trueArcs: true,
      straightInTurnsForWind: true,
    },
    conflictLimits: { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 },
    stackedLimits: { latFt: 1500, vertFt: 600 },
    windFromDeg: spec.windFromDeg,
    windKt: spec.windKt,
    fieldTempC: spec.fieldTempC,
    deconflict: spec.deconflict,
    proceduresOnly: spec.proceduresOnly,
    randomize: true,
    randomizeOdds,
    plannedStackNoMove: spec.plannedStackNoMove !== false,
    grobInitialMoveOver: spec.grobInitialMoveOver !== false,
    siCatchUpLowApproach: spec.siCatchUpLowApproach !== false,
    towerCheckOhbForGrobSi: spec.towerCheckOhbForGrobSi === true || (applyPolicy && normPolicy.towerGrobSiPolicy === 'si_plus_ohb_predict' && !spec.proceduresOnly),
    towerFlyThroughStackedBreak: spec.towerFlyThroughStackedBreak === true,
    lowWingBlindSpot: pilotActive ? true : spec.lowWingBlindSpot === true,
    climbOutRuleBankAway: spec.climbOutRuleBankAway !== false,
    perchAnywayShare: pilotActive ? 0 : (Number.isFinite(spec.perchAnywayShare) ? spec.perchAnywayShare : 0.25),
    reactionDelaySec: pilotActive ? 0 : (Number.isFinite(spec.reactionDelaySec) ? spec.reactionDelaySec : 0),
    shortExtendShare: pilotActive ? 0 : (Number.isFinite(spec.shortExtendShare) ? spec.shortExtendShare : 0),
    shortExtendTargetFt: Number.isFinite(spec.shortExtendTargetFt) ? spec.shortExtendTargetFt : 2000,
    altWanderShare: pilotActive ? 0 : (Number.isFinite(spec.altWanderShare) ? spec.altWanderShare : 0),
    altWanderFt: pilotActive ? 0 : (Number.isFinite(spec.altWanderFt) ? spec.altWanderFt : 0),
    harvardLaterBreak: applyPolicy ? normPolicy.harvardLaterBreak : true,
    grobLaterBreakFromRollout: true,
    ...(applyPolicy ? {
      finalSpacingFt: normPolicy.finalSpacingFt,
      dissimilarFinalSpacingFt: normPolicy.dissimilarFinalSpacingFt,
      grobStraightInSpacingFt: normPolicy.grobStraightInSpacingFt,
      towerGrobSiPolicy: normPolicy.towerGrobSiPolicy,
      towerGrobSiCircuitCap: normPolicy.towerGrobSiCircuitCap,
      grobExtendUnderHarvardFinal: normPolicy.grobExtendUnderHarvardFinal,
      towerEarlyPflHold: normPolicy.towerEarlyPflHold,
      climbOutOvertakePolicy: normPolicy.climbOutOvertakePolicy,
    } : {}),
    pilotProfile: cleanProfile,
    flyingDeviations: pilotActive && Boolean(spec.flyingDeviations),
    oodaPerception: pilotActive && Boolean(spec.oodaPerception),
    vhfClearanceQueue: Boolean(spec.vhfClearanceQueue),
    annexJRadio: Boolean(spec.annexJRadio) || Boolean(spec.vhfClearanceQueue),
    groundDepartures: Boolean(spec.groundDepartures),
    arrivalWaves: normalizeArrivalWaves(spec.arrivalWaves),
    formationShare: normalizeFormationShare(spec.formationShare),
    pilotSeed: Number.isFinite(spec.pilotSeed) ? spec.pilotSeed : spec.seed,
    settings: { closedPatternBankDeg: 50 },
  };
}

/**
 * Checks if spawning at candidate `{ x, y, alt }` has at least `clearLatFt` (0.5 NM, est.) lateral OR `clearVertFt`
 * (300 ft, est.) vertical clearance from every airborne aircraft.
 */
function hasSpawnClearance(pos, airborne, clearLatFt = MC_DEFAULTS.spawnClearLatFt, clearVertFt = MC_DEFAULTS.spawnClearVertFt) {
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return false;
  const alt = pos.alt ?? 2500;
  for (let i = 0; i < airborne.length; i++) {
    const other = airborne[i];
    if (!Number.isFinite(other.x) || !Number.isFinite(other.y)) continue;
    const vert = Math.abs(alt - (other.alt ?? alt));
    if (vert >= clearVertFt) continue;
    if (Math.hypot(pos.x - other.x, pos.y - other.y) < clearLatFt) return false;
  }
  return true;
}

/**
 * Shared 10 s turnover driver used verbatim by both `runMonteCarloScenario` and `runMonteCarloUntil` (Catch #15).
 * Ensures deterministic 3D/Cockpit replay reproduces every replacement spawn/removal at identical 10 s boundaries.
 */
function runMonteCarloDriver(spec, stopAtSec, {
  hotSpotLog = null,
  headless = true,
  onChunk = null,
  onProgress = null,
} = {}) {
  const setup = buildScenarioSetup(spec);
  const sim = createSim(setup, {
    seed: spec.seed,
    headless,
    hotSpotLog,
    noRunwayBusy: Boolean(spec.noRunwayBusy),
    noEjectOnCollision: Boolean(spec.noEjectOnCollision),
  });

  const opt = Object.freeze({ ...simRouteOptions(setup), frozenRoutes: true, skipDrawnAttitude: true });
  const ent1 = setup.routes.find((r) => r.id === 'ENT1');
  const ent2 = setup.routes.find((r) => r.id === 'ENT2');
  const pat1 = setup.routes.find((r) => r.id === 'PAT1');
  const patAstra = setup.routes.find((r) => r.id === 'PAT_ASTRA');
  const astraOhb = sim.astraOhbRejoinRoute('PAT_ASTRA');
  const astraSi = sim.astraStraightInRoute('PAT_ASTRA');

  const gateDistOf = (route) => {
    const gi = route.points.findIndex((p) => p?.label === 'Entry Gate');
    const idx = gi >= 0 ? gi : Math.max(0, route.points.length - 2);
    return pointDistFt(route, idx, opt);
  };
  const siGeometry = (route) => {
    if (!route) return null;
    const lastIdx = route.points.length - 1;
    const endDist = pointDistFt(route, lastIdx, opt);
    const midDist = pointDistFt(route, 1, opt);
    const gateDist = gateDistOf(route);
    return {
      route,
      totalFt: routeLengthFt(route, opt),
      endDist,
      gateDist,
      beyondFt: Math.max(0, endDist - midDist),
      maxBackFromMidNm: Math.max(0.5, midDist / FT_PER_NM - 0.1),
    };
  };
  const ohbGeometry = (route) => {
    if (!route) return null;
    const lastIdx = route.points.length - 1;
    const endDist = pointDistFt(route, lastIdx, opt);
    const gateDist = gateDistOf(route);
    const totalFt = routeLengthFt(route, opt);
    return {
      route,
      totalFt,
      endDist,
      gateDist,
      beyondGateFt: Math.max(0, endDist - gateDist),
      maxBackNm: Math.max(0.5, totalFt / FT_PER_NM - 0.1),
      maxBackFromGateNm: Math.max(0.5, gateDist / FT_PER_NM - 0.1),
    };
  };

  const hOhbGeo = ohbGeometry(ent1);
  const hSiGeo = siGeometry(ent2);
  const gOhbGeo = ohbGeometry(astraOhb);
  const gSiGeo = siGeometry(astraSi);

  // Separate per-fleet spawn RNG streams (Trap 2 fix) so Harvard spawns stay decoupled from Grob count.
  const waveRng = createDice((spec.seed * 2654435761) >>> 0);
  const spawnRngH = createDice(((spec.seed * 2654435761) ^ 0x11a3b5) >>> 0);
  const spawnRngG = createDice(((spec.seed * 2654435761) ^ 0x77c9e1) >>> 0);
  const spawnRngPfl = createDice(((spec.seed * 2654435761) ^ 0x9e3779b9) >>> 0);
  const groundDepartures = Boolean(spec.groundDepartures);
  const spawnRngAlpha = groundDepartures ? createDice(((spec.seed * 2654435761) ^ 0x51a7f3) >>> 0) : null;
  const arrivalWaves = normalizeArrivalWaves(spec.arrivalWaves);
  const waveCfg = MC_ARRIVAL_WAVES[arrivalWaves] ?? MC_ARRIVAL_WAVES.off;
  const wavesEnabled = arrivalWaves !== 'off';
  const spawnRngWaves = wavesEnabled ? createDice(((spec.seed * 2654435761) ^ 0x3c6ef372) >>> 0) : null;
  const formationShare = normalizeFormationShare(spec.formationShare);
  const formationsEnabled = formationShare > 0 && spec.harvards >= 2;
  const spawnRngFormation = formationsEnabled ? createDice(((spec.seed * 2654435761) ^ 0x6b2f9e15) >>> 0) : null;
  let hSeq = 0;
  let gSeq = 0;
  const nextHarvardId = () => `H${++hSeq}`;
  const nextGrobId = () => `G${++gSeq}`;

  const cleanPflMode = normalizePflMode(spec.pflMode);
  const pflModeCfg = MC_PFL_MODES[cleanPflMode] ?? MC_PFL_MODES.off;
  const pflEnabled = cleanPflMode !== 'off';

  const spawns = {
    hOhbRejoin: 0,
    hSiRejoin: 0,
    hDepart: 0,
    gOhbRejoin: 0,
    gSiRejoin: 0,
    gDepart: 0,
    pflArea: 0,
    ...(pflEnabled ? { pflDownwindHk: 0, pflClosedHk: 0, pflInPattern: 0 } : {}),
  };
  const spawnFailures = { harvard: 0, grob: 0 };

  /**
   * Draws deterministic 10 Mile Lake arrival spread (`{ crossFt, altOffsetFt, ktOffset, settleSec }`) and real 3D
   * offset spawn coordinate from the fleet's RNG stream (Q5, TR-236). Always stabilizes on the published rejoin line,
   * altitude (>= pattern alt, never lower), and speed by 1 NM prior to Entry Gate (WFO S2 art 401 para 7, SMM 4.15 para 35).
   */
  function makeArrivalSpread(route, d, gateDistFt, type, channel, rng) {
    const p = posOnRoute(route, d, opt);
    const crossFt = Math.round(randRange(rng, -MC_ARRIVAL_SPREAD.lateralHalfFt, MC_ARRIVAL_SPREAD.lateralHalfFt));
    const altMaxFt = channel === 'ohb' ? MC_ARRIVAL_SPREAD.ohbAltMaxFt : MC_ARRIVAL_SPREAD.siAltMaxFt;
    const altOffsetFt = Math.round(randRange(rng, 0, altMaxFt)); // strictly >= 0 (never below pattern/SI alt)
    const ktHalf = type === 'CT-102B' ? MC_ARRIVAL_SPREAD.grobKtHalf : MC_ARRIVAL_SPREAD.harvardKtHalf;
    const rawKtOffset = randRange(rng, -ktHalf, ktHalf);
    const routeKt = Number.isFinite(p.kt) ? p.kt : (type === 'CT-102B' ? 180 : 220);
    const limits = perfFor(type).limits;
    const clampedKt = Math.max(limits.stallKias + 20, Math.min(limits.vmoKias - 10, routeKt + rawKtOffset));
    const ktOffset = Math.round((clampedKt - routeKt) * 10) / 10;

    const distToGateFt = Math.max(0, gateDistFt - d);
    const settleDistFt = Math.max(MC_ARRIVAL_SPREAD.minSettleDistFt, distToGateFt - MC_ARRIVAL_SPREAD.stabilizeBeforeGateFt);
    // Use wind- and temperature-adjusted ground speed (shared core helpers) so tailwinds never carry stabilization past 1 NM before Entry Gate.
    const estKias = routeKt + Math.max(0, ktOffset);
    const estTasKt = iasToTasKt(estKias, (p.alt ?? 3000) + altOffsetFt * 0.5);
    const wt = windTriangle(p.headingDeg ?? 0, estTasKt, setup.windFromDeg ?? 360, setup.windKt ?? 0);
    const nomGsKt = wt.canHoldTrack ? Math.max(60, wt.groundSpeedKt) : Math.max(60, routeKt);
    const settleSec = Math.round(
      Math.max(
        MC_ARRIVAL_SPREAD.minSettleSec,
        Math.min(MC_ARRIVAL_SPREAD.maxSettleSec, settleDistFt / ktToFtps(nomGsKt)),
      ) * 10,
    ) / 10;

    // Right-hand normal to compass track (matches core/geo.js legOffsetsFt: crossFt > 0 right of track).
    const hdgRad = (p.headingDeg ?? 0) * Math.PI / 180;
    const nx = Math.cos(hdgRad), ny = -Math.sin(hdgRad);
    const pos = {
      ...p,
      x: p.x + nx * crossFt,
      y: p.y + ny * crossFt,
      alt: (p.alt ?? 3000) + altOffsetFt,
    };
    return { arrivalSpread: { crossFt, altOffsetFt, ktOffset, settleSec }, pos };
  }

  /** Builds a spawn candidate for a specific channel (`'ohb' | 'si' | 'depart'`). */
  function candidateForChannel(fleet, channel, rng) {
    if (fleet === 'harvard') {
      if (channel === 'ohb' && hOhbGeo) {
        const capNm = Math.min(hOhbGeo.maxBackNm, hOhbGeo.maxBackFromGateNm);
        const nm = randRange(rng, Math.min(MC_ARRIVAL_SPREAD.ohbMinBackGateNm, capNm), Math.min(MC_ARRIVAL_SPREAD.ohbMaxBackGateNm, capNm));
        const backFt = hOhbGeo.beyondGateFt + nm * FT_PER_NM;
        const d = Math.max(0, hOhbGeo.endDist - backFt);
        const { arrivalSpread, pos } = makeArrivalSpread(hOhbGeo.route, d, hOhbGeo.gateDist, 'CT-156', 'ohb', rng);
        return { kind: 'hOhbRejoin', channel: 'ohb', spec: { type: 'CT-156', routeId: 'ENT1', startPoint: 1, backFt, arrivalSpread }, pos };
      }
      if (channel === 'si' && hSiGeo) {
        const nm = randRange(rng, Math.min(MC_ARRIVAL_SPREAD.siMinBackMidNm, hSiGeo.maxBackFromMidNm), Math.min(MC_ARRIVAL_SPREAD.siMaxBackMidNm, hSiGeo.maxBackFromMidNm));
        const backFt = hSiGeo.beyondFt + nm * FT_PER_NM;
        const d = Math.max(0, hSiGeo.endDist - backFt);
        const { arrivalSpread, pos } = makeArrivalSpread(hSiGeo.route, d, hSiGeo.gateDist, 'CT-156', 'si', rng);
        return { kind: 'hSiRejoin', channel: 'si', spec: { type: 'CT-156', routeId: 'ENT2', startPoint: 1, backFt, arrivalSpread }, pos };
      }
      // 29L departure MUST use startPoint: 1 (startPoint: 2 on PAT1 triggers Closed Pattern at sim.js:265); never receives arrivalSpread.
      return { kind: 'hDepart', channel: 'depart', spec: { type: 'CT-156', routeId: 'PAT1', startPoint: 1 }, pos: pat1.points[0] };
    }
    // Grob (CT-102B Astra II)
    if (channel === 'ohb' && gOhbGeo) {
      const capNm = Math.min(gOhbGeo.maxBackNm, gOhbGeo.maxBackFromGateNm);
      const nm = randRange(rng, Math.min(MC_ARRIVAL_SPREAD.ohbMinBackGateNm, capNm), Math.min(MC_ARRIVAL_SPREAD.ohbMaxBackGateNm, capNm));
      const backFt = gOhbGeo.beyondGateFt + nm * FT_PER_NM;
      const d = Math.max(0, gOhbGeo.endDist - backFt);
      const { arrivalSpread, pos } = makeArrivalSpread(gOhbGeo.route, d, gOhbGeo.gateDist, 'CT-102B', 'ohb', rng);
      return { kind: 'gOhbRejoin', channel: 'ohb', spec: { type: 'CT-102B', routeId: gOhbGeo.route.id, startPoint: 1, backFt, arrivalSpread }, pos };
    }
    if (channel === 'si' && gSiGeo) {
      const nm = randRange(rng, Math.min(MC_ARRIVAL_SPREAD.siMinBackMidNm, gSiGeo.maxBackFromMidNm), Math.min(MC_ARRIVAL_SPREAD.siMaxBackMidNm, gSiGeo.maxBackFromMidNm));
      const backFt = gSiGeo.beyondFt + nm * FT_PER_NM;
      const d = Math.max(0, gSiGeo.endDist - backFt);
      const { arrivalSpread, pos } = makeArrivalSpread(gSiGeo.route, d, gSiGeo.gateDist, 'CT-102B', 'si', rng);
      return { kind: 'gSiRejoin', channel: 'si', spec: { type: 'CT-102B', routeId: gSiGeo.route.id, startPoint: 1, backFt, arrivalSpread }, pos };
    }
    return { kind: 'gDepart', channel: 'depart', spec: { type: 'CT-102B', routeId: 'PAT_ASTRA', startPoint: 1 }, pos: patAstra.points[0] };
  }

  function makeCandidate(fleet, forceInitial = false, forcedChannel = null, waveOnly = false) {
    const rng = fleet === 'harvard' ? spawnRngH : spawnRngG;
    if (forcedChannel) return candidateForChannel(fleet, forcedChannel, rng);
    const u = rng();
    if (waveOnly) {
      // 10 Mile Lake arrival waves enter on the OHB/SI rejoin corridor (preserving the 50:30 OHB:SI share).
      const ch = u < 0.625 ? 'ohb' : 'si';
      return candidateForChannel(fleet, ch, rng);
    }
    // Replacements: 50% OHB Rejoin, 30% SI Rejoin, 20% 29L Departure (initial wave: 40/25/35 for rapid warm-up).
    const ohbCut = forceInitial ? 0.40 : 0.50;
    const siCut = forceInitial ? 0.65 : 0.80;
    const ch = u < ohbCut ? 'ohb' : u < siCut ? 'si' : 'depart';
    return candidateForChannel(fleet, ch, rng);
  }

  /**
   * Spawns one aircraft onto a clear entry point (with cross-channel fallback when primary channel is saturated;
   * Trap 2 fix) and explicitly sets pattern='ohb' so randomizeTick governs laps.
   */
  const queuedWave = [];
  let activeChunkSpawns = null;
  function trySpawn(fleet, airborne, delaySec = 0, forceInitial = false, waveOnly = false) {
    const fallbackOrder = ['ohb', 'si', 'depart'];
    const totalAttempts = 8;
    const clearLatFt = !forceInitial && delaySec > 0
      ? MC_DEFAULTS.spawnClearLatFt + delaySec * 450
      : MC_DEFAULTS.spawnClearLatFt;
    for (let k = 0; k < totalAttempts; k++) {
      const forcedChannel = k >= 5 ? fallbackOrder[k - 5] : null;
      const cand = makeCandidate(fleet, forceInitial, forcedChannel, waveOnly);
      let clear = true;
      if (forceInitial) {
        // Trap 2 fix: enforce clearance against already-queued initial-wave launches at similar delaySec.
        const nearby = queuedWave.filter((q) => {
          if (cand.channel === 'depart' && q.channel === 'depart') return Math.abs(q.delaySec - delaySec) < 25;
          return Math.abs(q.delaySec - delaySec) <= 20;
        }).map((q) => q.pos);
        clear = hasSpawnClearance(cand.pos, nearby);
      } else {
        clear = hasSpawnClearance(cand.pos, airborne, clearLatFt);
      }
      if (clear) {
        const id = fleet === 'harvard' ? nextHarvardId() : nextGrobId();
        const spawnSpec = { ...cand.spec, id, delaySec };
        sim.spawn(spawnSpec);
        sim.setPattern(id, 'ohb');
        if (activeChunkSpawns) activeChunkSpawns.push({ ...spawnSpec, pattern: 'ohb' });
        spawns[cand.kind]++;
        if (forceInitial) queuedWave.push({ delaySec, pos: cand.pos, channel: cand.channel });
        else airborne.push({ id, x: cand.pos.x, y: cand.pos.y, alt: cand.pos.alt ?? 2500 });
        return true;
      }
    }
    spawnFailures[fleet]++;
    return false;
  }

  // Initial staggered launch wave across 0..240 s so traffic streams organically during the 7.5-min warm-up.
  const initialTotal = spec.harvards + spec.grobs;
  const spacingSec = Math.max(8, Math.min(28, Math.floor(240 / Math.max(1, initialTotal))));
  const initialQueue = [];
  for (let i = 0; i < spec.harvards; i++) initialQueue.push('harvard');
  for (let i = 0; i < spec.grobs; i++) initialQueue.push('grob');
  for (let i = initialQueue.length - 1; i > 0; i--) {
    const j = Math.floor(waveRng() * (i + 1));
    [initialQueue[i], initialQueue[j]] = [initialQueue[j], initialQueue[i]];
  }
  for (let i = 0; i < initialQueue.length; i++) {
    const delaySec = i * spacingSec + Math.floor(waveRng() * 6);
    trySpawn(initialQueue[i], [], delaySec, true);
  }

  const chunkSec = MC_DEFAULTS.chunkSec;
  const warmupSec = Number.isFinite(spec.warmupSec) ? spec.warmupSec : MC_DEFAULTS.warmupSec;
  const durationSec = Number.isFinite(spec.durationSec) ? spec.durationSec : MC_DEFAULTS.durationSec;
  const totalHorizonSec = warmupSec + durationSec;
  const targetStopSec = Number.isFinite(stopAtSec) ? Math.max(0, stopAtSec) : totalHorizonSec;

  const rwyLenFt = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const pflWind = { windFromDeg: setup.windFromDeg ?? 360, windKt: setup.windKt ?? 0 };
  const pflSettings = setup.settings;
  const pickPflPath = (rng) => {
    const u = rng();
    if (u < 0.45) return 'area';
    if (u < 0.70) return 'downwind_hk';
    if (u < 0.90) return 'closed_hk';
    return 'in_pattern';
  };
  const pickReachableAreaPflSpec = (id, intent) => {
    setFieldTemperature(setup.fieldTempC ?? STANDARD_FIELD_TEMP_C);
    const rawRadial = randInt(spawnRngPfl, 140, 260);
    const rawDistNm = Math.round(randRange(spawnRngPfl, 10.0, 12.0) * 10) / 10;
    let res = onProfileAltFt(rawRadial, rawDistNm, pflWind, pflSettings);
    if (Number.isFinite(res?.altFt)) {
      return { id, type: 'CT-156', radialDeg: rawRadial, distNm: rawDistNm, altFt: res.altFt, intent };
    }
    res = onProfileAltFt(rawRadial, 10.0, pflWind, pflSettings);
    if (Number.isFinite(res?.altFt)) {
      return { id, type: 'CT-156', radialDeg: rawRadial, distNm: 10.0, altFt: res.altFt, intent };
    }
    const windwardRadial = wrapMag(Math.round(setup.windFromDeg ?? 298));
    res = onProfileAltFt(windwardRadial, 10.0, pflWind, pflSettings);
    if (Number.isFinite(res?.altFt)) {
      return { id, type: 'CT-156', radialDeg: windwardRadial, distNm: 10.0, altFt: res.altFt, intent };
    }
    return { id, type: 'CT-156', radialDeg: rawRadial, distNm: 10.0, altFt: 14500, intent };
  };
  const isHarvardPflCandidate = (a) => (
    a.type === 'CT-156' && !a.isPfl && !a.pendingClosedToHighKey && !a.flownKind && !a.hasDeconflict
  );
  const firstPflWinSec = Math.max(40, Math.min(pflModeCfg.firstMaxDelaySec, Math.max(60, durationSec * 0.25)));
  let nextPflAt = pflEnabled
    ? warmupSec + randRange(spawnRngPfl, 20, firstPflWinSec)
    : Math.max(60, warmupSec - 30);
  let nextPflPath = pflEnabled ? pickPflPath(spawnRngPfl) : null;
  let pendingAreaPfl = false;
  let areaPflLockId = null;
  let pflWaitStartSec = null;
  let lastTargetT = 0;

  let waveTargetBatch = wavesEnabled ? randInt(spawnRngWaves, waveCfg.minBatch, waveCfg.maxBatch) : 0;
  let lastWaveT = warmupSec;
  let nextWaveT = wavesEnabled
    ? warmupSec + randRange(spawnRngWaves, waveCfg.minIntervalSec, waveCfg.maxIntervalSec)
    : Infinity;
  let nextWaveSeq = 0;
  let waveHoldStartT = Infinity;
  const waveHeldOrder = [];
  const waveLaunchQueue = [];
  const waveLaunchedById = new Map();
  let holdingFormationPair = false;
  let formationHoldStartT = Infinity;
  let soloHPostWarmup = 0;
  let pairHPostWarmup = 0;

  function getWaveStats() {
    let waveCount = 0;
    let waveAircraftCount = 0;
    for (const count of waveLaunchedById.values()) {
      if (count >= 2) {
        waveCount++;
        waveAircraftCount += count;
      }
    }
    return { waveCount, waveAircraftCount };
  }

  /** Executes the exact 10 s turnover step (clearFinished + replacement spawns + optional PFL) and optionally records it. */
  function runTurnoverAt(targetT, recordActionList = null) {
    const step = sim.steps;
    const cleared = sim.clearFinished();
    const roster = sim.activeRoster();
    const chunkSpawns = recordActionList ? [] : null;
    const chunkPflSpawns = recordActionList ? [] : null;
    const chunkAlphaSpawns = (recordActionList && groundDepartures) ? [] : null;
    const chunkFormationSpawns = (recordActionList && formationsEnabled) ? [] : null;
    const chunkIntents = (recordActionList && pflEnabled) ? [] : null;
    const chunkCommands = (recordActionList && pflEnabled) ? [] : null;
    activeChunkSpawns = chunkSpawns;
    const rwyLenFt = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
    const gulapRoute = buildGulapRunInRoute({ th: THRESHOLD_29L, up: DEPARTURE_END_29L, len: rwyLenFt });
    const gulapGeo = gulapRoute ? {
      route: gulapRoute,
      endDist: pointDistFt(gulapRoute, gulapRoute.points.length - 1, opt) - rwyLenFt,
      maxBackNm: 10.0,
    } : null;
    const trySpawnFormationTwoShip = (airborneList, delaySec = 0) => {
      if (!formationsEnabled || !spawnRngFormation || typeof sim.spawnTwoShip !== 'function') return false;
      const primaryMode = pickFormationMode(spawnRngFormation());
      const modeCandidates = primaryMode === 'ohb_stream' ? ['ohb_stream'] : [primaryMode, 'ohb_stream'];
      for (const mode of modeCandidates) {
        const isOhb = mode === 'ohb_stream';
        const isGulap = mode === 'gulap' || mode === 'gulap_closed';
        const geo = isOhb ? hOhbGeo : (isGulap ? gulapGeo : hSiGeo);
        if (!geo?.route) continue;
        const capNm = Number.isFinite(geo.maxBackNm)
          ? geo.maxBackNm
          : Math.max(0.5, (geo.endDist ?? geo.totalFt ?? (6 * FT_PER_NM)) / FT_PER_NM - 0.1);
        const minNm = isGulap ? Math.min(8.5, capNm) : (isOhb ? Math.min(2.5, capNm) : Math.min(3.5, capNm));
        const maxNm = isGulap ? Math.min(10.0, capNm) : (isOhb ? Math.min(8.5, capNm) : Math.min(9.5, capNm));
        const clearLatFt = delaySec > 0 ? MC_DEFAULTS.spawnClearLatFt + delaySec * 450 : MC_DEFAULTS.spawnClearLatFt;
        for (let attempt = 0; attempt < 12; attempt++) {
          const nm = Math.round(randRange(spawnRngFormation, Math.min(minNm, maxNm), Math.max(minNm, maxNm)) * 10) / 10;
          const d = Math.max(0, geo.endDist - nm * FT_PER_NM);
          const pos = posOnRoute(geo.route, d, opt);
          if (!hasSpawnClearance(pos, airborneList, clearLatFt, MC_DEFAULTS.spawnClearVertFt)) continue;
          const leadId = nextHarvardId();
          const wingId = nextHarvardId();
          const intent = mode === 'si_wing_landing'
            ? 'full_stop'
            : (mode === 'ohb_stream' && spawnRngFormation() < 0.25 ? 'full_stop' : 'touch_and_go');
          sim.spawnTwoShip({ mode, milesBack: nm, delaySec, intent, leadId, wingId });
          airborneList.push({ x: pos.x, y: pos.y, alt: pos.alt });
          spawns[isOhb ? 'hOhbRejoin' : 'hSiRejoin'] += 2;
          pairHPostWarmup++;
          if (chunkFormationSpawns) {
            chunkFormationSpawns.push({ leadId, wingId, mode, milesBack: nm, delaySec, intent });
          }
          return true;
        }
      }
      return false;
    };
    const trySpawnAlphaOnly = (fleet) => {
      if (groundDepartures && spawnRngAlpha && typeof sim.alphaSlotsFree === 'function'
        && sim.alphaSlotsFree() > 0 && spawnRngAlpha() < 0.35) {
        const id = fleet === 'harvard' ? nextHarvardId() : nextGrobId();
        const type = fleet === 'harvard' ? 'CT-156' : 'CT-102B';
        const pattern = 'ohb';
        const intent = 'touch_and_go';
        sim.spawnAtAlpha({ id, type, pattern, intent });
        const slotIdx = sim.state().aircraft.find((x) => x.id === id)?.groundSlot ?? 0;
        if (chunkAlphaSpawns) chunkAlphaSpawns.push({ id, type, pattern, intent, slotIdx });
        spawns[fleet === 'harvard' ? 'hDepart' : 'gDepart']++;
        return true;
      }
      return false;
    };
    const trySpawnReplacement = (fleet, airborneList, allowAlpha = true) => {
      if (allowAlpha && trySpawnAlphaOnly(fleet)) return true;
      return trySpawn(fleet, airborneList, 0, false, false);
    };
    const dispatchReplacements = (needH, needG, allowAlphaH, airborneList) => {
      if (!wavesEnabled || targetT < warmupSec - 1e-6) {
        let remH = needH;
        if (formationsEnabled && targetT >= warmupSec - 1e-6) {
          const maxHoldSec = spec.harvards >= 6 ? 420 : (spec.harvards >= 4 ? 300 : 180);
          const holdProb = Math.max(0, Math.min(1, (soloHPostWarmup + 2.5) * formationShare - 2 * pairHPostWarmup));
          if (holdingFormationPair) {
            if (remH >= 2) {
              holdingFormationPair = false;
              if (trySpawnFormationTwoShip(airborneList, 0)) remH -= 2;
            } else if (remH === 1 && (targetT - formationHoldStartT) < maxHoldSec) {
              remH = 0;
            } else {
              holdingFormationPair = false;
            }
          } else if (remH === 1 && spawnRngFormation() < holdProb) {
            holdingFormationPair = true;
            formationHoldStartT = targetT;
            remH = 0;
          }
          while (remH >= 2) {
            const pairProb = Math.max(0, Math.min(1, (soloHPostWarmup + 2.5) * formationShare - 2 * pairHPostWarmup));
            if (spawnRngFormation() < pairProb && trySpawnFormationTwoShip(airborneList, 0)) remH -= 2;
            else break;
          }
        }
        for (let k = 0; k < remH; k++) {
          if (trySpawnReplacement('harvard', airborneList, allowAlphaH) && targetT >= warmupSec - 1e-6) {
            soloHPostWarmup++;
          }
        }
        for (let k = 0; k < needG; k++) trySpawnReplacement('grob', airborneList, true);
        return;
      }

      // 1. Launch any scheduled staggered wave ships whose launchT falls inside [targetT, targetT + chunkSec).
      let launchedFromQueueH = 0;
      let launchedFromQueueG = 0;
      for (let i = 0; i < waveLaunchQueue.length; ) {
        const item = waveLaunchQueue[i];
        if (item.launchT < targetT + chunkSec - 1e-6) {
          waveLaunchQueue.splice(i, 1);
          const delaySec = Math.max(0, Math.round((item.launchT - targetT) * 20) / 20);
          if (item.fleet === 'harvard_pair') {
            if (trySpawnFormationTwoShip(airborneList, delaySec)) {
              launchedFromQueueH += 2;
              if (item.isWaveBatch && item.launchT >= warmupSec - 1e-6 && item.launchT < totalHorizonSec - 1e-6) {
                waveLaunchedById.set(item.waveId, (waveLaunchedById.get(item.waveId) ?? 0) + 2);
              }
            } else {
              for (let k = 0; k < 2; k++) {
                if (trySpawn('harvard', airborneList, delaySec, false, true)) {
                  launchedFromQueueH++;
                  if (targetT >= warmupSec - 1e-6) soloHPostWarmup++;
                  if (item.isWaveBatch && item.launchT >= warmupSec - 1e-6 && item.launchT < totalHorizonSec - 1e-6) {
                    waveLaunchedById.set(item.waveId, (waveLaunchedById.get(item.waveId) ?? 0) + 1);
                  }
                }
              }
            }
          } else {
            const launched = trySpawn(item.fleet, airborneList, delaySec, false, true);
            if (launched) {
              if (item.fleet === 'harvard') {
                launchedFromQueueH++;
                if (targetT >= warmupSec - 1e-6) soloHPostWarmup++;
              } else {
                launchedFromQueueG++;
              }
              if (item.isWaveBatch && item.launchT >= warmupSec - 1e-6 && item.launchT < totalHorizonSec - 1e-6) {
                waveLaunchedById.set(item.waveId, (waveLaunchedById.get(item.waveId) ?? 0) + 1);
              }
            }
          }
        } else {
          i++;
        }
      }

      let remCommittedH = 0;
      let remCommittedG = 0;
      for (let i = 0; i < waveLaunchQueue.length; i++) {
        if (waveLaunchQueue[i].fleet === 'harvard_pair') remCommittedH += 2;
        else if (waveLaunchQueue[i].fleet === 'harvard') remCommittedH++;
        else remCommittedG++;
      }

      const uncommittedH = Math.max(0, needH - launchedFromQueueH - remCommittedH);
      const uncommittedG = Math.max(0, needG - launchedFromQueueG - remCommittedG);

      // 2. Reconcile held wave buffer with uncommitted deficit (e.g., if an Area PFL claimed a Harvard slot).
      let heldH = 0;
      let heldG = 0;
      for (let i = 0; i < waveHeldOrder.length; i++) {
        if (waveHeldOrder[i] === 'harvard') heldH++;
        else heldG++;
      }
      for (let i = waveHeldOrder.length - 1; i >= 0 && (heldH > uncommittedH || heldG > uncommittedG); i--) {
        if (waveHeldOrder[i] === 'harvard' && heldH > uncommittedH) {
          waveHeldOrder.splice(i, 1);
          heldH--;
        } else if (waveHeldOrder[i] === 'grob' && heldG > uncommittedG) {
          waveHeldOrder.splice(i, 1);
          heldG--;
        }
      }
      if (waveHeldOrder.length === 0) waveHoldStartT = Infinity;

      const newH = Math.max(0, uncommittedH - heldH);
      const newG = Math.max(0, uncommittedG - heldG);
      if (newH > 0 || newG > 0) {
        let remWaveH = newH;
        while (formationsEnabled && targetT >= warmupSec - 1e-6 && remWaveH >= 2) {
          const pairProb = Math.max(0, Math.min(1, (soloHPostWarmup + 2.5) * formationShare - 2 * pairHPostWarmup));
          if (spawnRngFormation() < pairProb && trySpawnFormationTwoShip(airborneList, 0)) remWaveH -= 2;
          else break;
        }
        const newArrivals = [];
        for (let k = 0; k < remWaveH; k++) newArrivals.push('harvard');
        for (let k = 0; k < newG; k++) newArrivals.push('grob');
        if (newH > 0 && newG > 0 && newArrivals.length > 1) {
          for (let i = newArrivals.length - 1; i > 0; i--) {
            const j = Math.floor(spawnRngWaves() * (i + 1));
            [newArrivals[i], newArrivals[j]] = [newArrivals[j], newArrivals[i]];
          }
        }
        for (let i = 0; i < newArrivals.length; i++) {
          const fleet = newArrivals[i];
          const allowAlpha = fleet === 'harvard' ? allowAlphaH : true;
          if (allowAlpha && trySpawnAlphaOnly(fleet)) continue;
          if (waveHeldOrder.length < waveTargetBatch) {
            if (waveHeldOrder.length === 0) waveHoldStartT = targetT;
            waveHeldOrder.push(fleet);
          } else {
            // Cap held deficit at waveTargetBatch so excess deficits launch normally and keep realized fleet healthy.
            if (trySpawn(fleet, airborneList, 0, false, false) && fleet === 'harvard' && targetT >= warmupSec - 1e-6) {
              soloHPostWarmup++;
            }
          }
        }
      }

      // 3. Release a bunched 10 Mile Lake arrival wave when the wave window opens or target batch fills after min spacing.
      if (waveLaunchQueue.length === 0 && waveHeldOrder.length > 0) {
        const windowOpen = targetT >= nextWaveT - 1e-6;
        const earlyFullBatch = waveHeldOrder.length >= waveTargetBatch && (targetT - lastWaveT) >= waveCfg.minInterWaveSec - 1e-6;
        const readyForWave = waveHeldOrder.length >= 2 && (windowOpen || earlyFullBatch);
        const heldElapsedSec = targetT - waveHoldStartT;
        const starveRelease = windowOpen && heldElapsedSec >= waveCfg.maxHoldGraceSec - 1e-6 && waveHeldOrder.length >= 1;
        if (readyForWave || starveRelease) {
          const batch = waveHeldOrder.splice(0, waveTargetBatch);
          waveHoldStartT = waveHeldOrder.length > 0 ? targetT : Infinity;
          if (batch.length > 1) {
            for (let i = batch.length - 1; i > 0; i--) {
              const j = Math.floor(spawnRngWaves() * (i + 1));
              [batch[i], batch[j]] = [batch[j], batch[i]];
            }
          }
          const isWaveBatch = batch.length >= 2;
          const waveId = isWaveBatch ? ++nextWaveSeq : 0;
          if (formationsEnabled && targetT >= warmupSec - 1e-6) {
            let projectedPairs = pairHPostWarmup;
            let projectedSolos = soloHPostWarmup;
            for (let pass = 0; pass < batch.length; pass++) {
              const firstH = batch.indexOf('harvard');
              const secondH = firstH >= 0 ? batch.indexOf('harvard', firstH + 1) : -1;
              if (firstH < 0 || secondH < 0) break;
              const pairProb = Math.max(0, Math.min(1, (projectedSolos + 2.5) * formationShare - 2 * projectedPairs));
              if (spawnRngFormation() >= pairProb) {
                projectedSolos++;
                continue;
              }
              batch[firstH] = 'harvard_pair';
              batch.splice(secondH, 1);
              projectedPairs++;
            }
          }
          let schedT = targetT;
          for (let i = 0; i < batch.length; i++) {
            if (i === 0) {
              if (batch[i] === 'harvard_pair') {
                if (trySpawnFormationTwoShip(airborneList, 0)) {
                  if (isWaveBatch && schedT >= warmupSec - 1e-6 && schedT < totalHorizonSec - 1e-6) {
                    waveLaunchedById.set(waveId, (waveLaunchedById.get(waveId) ?? 0) + 2);
                  }
                } else {
                  for (let k = 0; k < 2; k++) {
                    if (trySpawn('harvard', airborneList, 0, false, true)) {
                      if (targetT >= warmupSec - 1e-6) soloHPostWarmup++;
                      if (isWaveBatch && schedT >= warmupSec - 1e-6 && schedT < totalHorizonSec - 1e-6) {
                        waveLaunchedById.set(waveId, (waveLaunchedById.get(waveId) ?? 0) + 1);
                      }
                    }
                  }
                }
              } else {
                const launched = trySpawn(batch[i], airborneList, 0, false, true);
                if (launched) {
                  if (batch[i] === 'harvard' && targetT >= warmupSec - 1e-6) soloHPostWarmup++;
                  if (isWaveBatch && schedT >= warmupSec - 1e-6 && schedT < totalHorizonSec - 1e-6) {
                    waveLaunchedById.set(waveId, (waveLaunchedById.get(waveId) ?? 0) + 1);
                  }
                }
              }
            } else {
              const stagger = randRange(spawnRngWaves, waveCfg.minStaggerSec, waveCfg.maxStaggerSec);
              schedT = Math.round((schedT + stagger) * 20) / 20;
              waveLaunchQueue.push({ fleet: batch[i], launchT: schedT, waveId, isWaveBatch });
            }
          }
          if (isWaveBatch) {
            lastWaveT = targetT;
            waveTargetBatch = randInt(spawnRngWaves, waveCfg.minBatch, waveCfg.maxBatch);
            nextWaveT = targetT + randRange(spawnRngWaves, waveCfg.minIntervalSec, waveCfg.maxIntervalSec);
          }
        }
      }
    };
    try {
      const airborneList = roster.airborne.slice();
      if (pflEnabled) {
        const rawNeedH = Math.max(0, spec.harvards - (roster.harvardsAirborne + roster.harvardsWaiting + (roster.harvardsGround ?? 0)));
        let committedWaveH = 0;
        if (wavesEnabled) {
          for (let i = 0; i < waveLaunchQueue.length; i++) {
            if (waveLaunchQueue[i].fleet === 'harvard_pair') committedWaveH += 2;
            else if (waveLaunchQueue[i].fleet === 'harvard') committedWaveH++;
          }
        }
        const availableNeedHForPfl = Math.max(0, rawNeedH - committedWaveH);
        const noActivePfl = roster.pflAirborne === 0 && (roster.pflPending ?? 0) === 0;
        let spawnAreaPflNow = false;

        if (spec.harvards > 0 && noActivePfl && (pendingAreaPfl || targetT >= nextPflAt)) {
          if (pendingAreaPfl || nextPflPath === 'area') {
            if (availableNeedHForPfl >= 1) {
              spawnAreaPflNow = true;
            } else {
              pendingAreaPfl = true;
              const lockAlive = areaPflLockId && roster.airborne.some((a) => a.id === areaPflLockId);
              if (!lockAlive) {
                areaPflLockId = null;
                const lockPool = roster.airborne.filter((a) => (
                  isHarvardPflCandidate(a)
                  && a.routeId === 'PAT1'
                  && (a.phase === 'outer_downwind' || a.phase === 'downwind')
                  && a.intent !== 'full_stop'
                ));
                if (lockPool.length > 0) {
                  const lockTarget = lockPool[Math.floor(spawnRngPfl() * lockPool.length)];
                  sim.setIntent(lockTarget.id, 'full_stop', { lock: true });
                  if (chunkIntents) chunkIntents.push({ id: lockTarget.id, intent: 'full_stop', lock: true });
                  areaPflLockId = lockTarget.id;
                }
              }
            }
          } else {
            const pickCmdForPath = (pathKind) => {
              if (pathKind === 'downwind_hk') {
                const pool = roster.airborne.filter((a) => (
                  isHarvardPflCandidate(a) && a.routeId === 'PAT1' && a.phase === 'outer_downwind'
                ));
                if (pool.length > 0) {
                  const target = pool[Math.floor(spawnRngPfl() * pool.length)];
                  return { id: target.id, action: 'climb_high_key', statKey: 'pflDownwindHk' };
                }
              } else if (pathKind === 'closed_hk') {
                const pool = roster.airborne.filter((a) => {
                  if (!isHarvardPflCandidate(a) || (a.routeId !== 'PAT1' && a.routeId !== 'ENT2') || a.intent === 'full_stop') return false;
                  if (a.phase === 'touch_and_go') return true;
                  const { alongFt, acrossFt } = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a);
                  if (Math.abs(acrossFt) > 2000) return false;
                  if (a.phase === 'final') return alongFt > -2.5 * FT_PER_NM && alongFt < rwyLenFt;
                  if (a.phase === 'climb' || a.phase === 'climb_out' || a.phase === 'upwind') {
                    return alongFt >= 0 && alongFt <= rwyLenFt + 1.0 * FT_PER_NM;
                  }
                  return false;
                });
                if (pool.length > 0) {
                  const target = pool[Math.floor(spawnRngPfl() * pool.length)];
                  return { id: target.id, action: 'closed_pattern', options: { toHighKey: true }, statKey: 'pflClosedHk' };
                }
              } else if (pathKind === 'in_pattern') {
                const pool = roster.airborne.filter((a) => (
                  isHarvardPflCandidate(a)
                  && a.routeId === 'PAT1'
                  && (
                    a.phase === 'downwind'
                    || a.phase === 'outer_downwind'
                    || ((a.phase === 'climb' || a.phase === 'climb_out' || a.phase === 'upwind' || a.phase === 'initial') && (a.alt ?? 0) >= 2900)
                  )
                ));
                if (pool.length > 0) {
                  const target = pool[Math.floor(spawnRngPfl() * pool.length)];
                  return { id: target.id, action: 'pfl_current', statKey: 'pflInPattern' };
                }
              }
              return null;
            };

            let cmdSpec = pickCmdForPath(nextPflPath);
            if (!cmdSpec) {
              if (pflWaitStartSec === null) pflWaitStartSec = targetT;
              if (targetT - pflWaitStartSec >= 90) {
                for (const altPath of ['downwind_hk', 'closed_hk', 'in_pattern']) {
                  if (altPath === nextPflPath) continue;
                  cmdSpec = pickCmdForPath(altPath);
                  if (cmdSpec) break;
                }
              }
            }

            if (cmdSpec) {
              sim.command(cmdSpec.id, cmdSpec.action, cmdSpec.options);
              if (chunkCommands) {
                chunkCommands.push({
                  id: cmdSpec.id,
                  action: cmdSpec.action,
                  ...(cmdSpec.options ? { options: cmdSpec.options } : {}),
                });
              }
              spawns[cmdSpec.statKey]++;
              pflWaitStartSec = null;
              nextPflPath = pickPflPath(spawnRngPfl);
              nextPflAt = Math.max(targetT + 180, nextPflAt + randRange(spawnRngPfl, pflModeCfg.minIntervalSec, pflModeCfg.maxIntervalSec));
            } else if (targetT - pflWaitStartSec >= 180) {
              // Safety fallback only after 3 full minutes with zero mid-run candidates anywhere in pattern.
              nextPflPath = 'area';
              pflWaitStartSec = null;
            }
          }
        }

        const needH = Math.max(0, rawNeedH - (spawnAreaPflNow ? 1 : 0));
        const needG = Math.max(0, spec.grobs - (roster.grobsAirborne + roster.grobsWaiting + (roster.grobsGround ?? 0)));
        dispatchReplacements(needH, needG, !pendingAreaPfl, airborneList);

        if (spawnAreaPflNow) {
          const areaIntent = spawnRngPfl() < 0.85 ? 'touch_and_go' : 'full_stop';
          const pflSpec = pickReachableAreaPflSpec(nextHarvardId(), areaIntent);
          sim.spawnPflFromArea(pflSpec);
          if (chunkPflSpawns) chunkPflSpawns.push(pflSpec);
          spawns.pflArea++;
          pendingAreaPfl = false;
          areaPflLockId = null;
          pflWaitStartSec = null;
          nextPflPath = pickPflPath(spawnRngPfl);
          nextPflAt = Math.max(targetT + 180, nextPflAt + randRange(spawnRngPfl, pflModeCfg.minIntervalSec, pflModeCfg.maxIntervalSec));
        }
      } else {
        const circuitHarvards = spec.track === 'pfl_bucket' ? Math.max(0, roster.harvardsAirborne - roster.pflAirborne) : roster.harvardsAirborne;
        const needH = Math.max(0, spec.harvards - (circuitHarvards + roster.harvardsWaiting + (roster.harvardsGround ?? 0)));
        const needG = Math.max(0, spec.grobs - (roster.grobsAirborne + roster.grobsWaiting + (roster.grobsGround ?? 0)));
        dispatchReplacements(needH, needG, true, airborneList);

        if (spec.track === 'pfl_bucket' && targetT >= nextPflAt && roster.pflAirborne === 0) {
          const radialDeg = randRange(spawnRngPfl, 140, 260);
          const distNm = randRange(spawnRngPfl, 4.0, 6.0);
          const altFt = randRange(spawnRngPfl, 7000, 8000);
          const pflSpec = { id: nextHarvardId(), type: 'CT-156', radialDeg, distNm, altFt };
          sim.spawnPflFromArea(pflSpec);
          if (chunkPflSpawns) chunkPflSpawns.push(pflSpec);
          spawns.pflArea++;
          nextPflAt = targetT + 300 + spawnRngPfl() * 180;
        }
      }
    } finally {
      activeChunkSpawns = null;
    }
    if (recordActionList && (
      cleared > 0
      || chunkSpawns.length > 0
      || chunkPflSpawns.length > 0
      || (chunkAlphaSpawns && chunkAlphaSpawns.length > 0)
      || (chunkFormationSpawns && chunkFormationSpawns.length > 0)
      || (chunkIntents && chunkIntents.length > 0)
      || (chunkCommands && chunkCommands.length > 0)
    )) {
      recordActionList.push({
        step,
        tSec: Math.round(targetT * 20) / 20,
        clearFinished: cleared > 0,
        ...(chunkIntents && chunkIntents.length ? { intents: chunkIntents } : {}),
        ...(chunkCommands && chunkCommands.length ? { commands: chunkCommands } : {}),
        ...(chunkSpawns.length ? { spawns: chunkSpawns } : {}),
        ...(chunkPflSpawns.length ? { pflSpawns: chunkPflSpawns } : {}),
        ...(chunkAlphaSpawns && chunkAlphaSpawns.length ? { alphaSpawns: chunkAlphaSpawns } : {}),
        ...(chunkFormationSpawns && chunkFormationSpawns.length ? { formationSpawns: chunkFormationSpawns } : {}),
      });
    }
    return roster;
  }

  for (let nextT = chunkSec; nextT <= targetStopSec + 1e-6; nextT += chunkSec) {
    const targetT = Math.min(targetStopSec, nextT);
    const dt = targetT - sim.t;
    sim.stepTo(targetT);
    const roster = runTurnoverAt(targetT, null);
    lastTargetT = targetT;

    if (onChunk) onChunk(targetT, dt, roster, sim);

    if (typeof onProgress === 'function') {
      onProgress({ t: sim.t, targetSec: targetStopSec, fraction: targetStopSec > 0 ? Math.min(1, sim.t / targetStopSec) : 1 });
    }
  }

  // Advance cleanly through any trailing partial sub-chunk (e.g. root-cause replay startSec) without off-cadence turnover.
  if (targetStopSec > lastTargetT + 1e-6) {
    const dt = targetStopSec - sim.t;
    sim.stepTo(targetStopSec);
    if (onChunk) onChunk(targetStopSec, dt, sim.activeRoster(), sim);
    if (typeof onProgress === 'function') {
      onProgress({ t: sim.t, targetSec: targetStopSec, fraction: 1 });
    }
  } else if (targetStopSec === 0 && typeof onProgress === 'function') {
    onProgress({ t: sim.t, targetSec: 0, fraction: 1 });
  }

  return { sim, setup, spawns, spawnFailures, hSeq, gSeq, getWaveStats, runTurnoverAt, chunkSec };
}

/** Evaluates pair separation & collision match against logged event metadata over a window around `cpaT`. */
function evaluateCpaVerification(tracker, specInfo) {
  const { idA, idB, cpaT, loggedLatFt, loggedVertFt, loggedCollision } = specInfo;
  if (!tracker.seenPair) {
    return {
      status: 'drifted',
      reason: 'pair_missing',
      cpaT,
      actualLatFt: null,
      actualVertFt: null,
      actualCollided: false,
      loggedLatFt: Number.isFinite(loggedLatFt) ? Math.round(loggedLatFt) : null,
      loggedVertFt: Number.isFinite(loggedVertFt) ? Math.round(loggedVertFt) : null,
      loggedCollision: Boolean(loggedCollision),
    };
  }
  const actualLatFt = Number.isFinite(tracker.minLatFt) ? Math.round(tracker.minLatFt) : null;
  const actualVertFt = Number.isFinite(tracker.minVertFt) ? Math.round(tracker.minVertFt) : null;
  const actualCollided = Boolean(tracker.collided);
  let matched = true;
  if (loggedCollision) {
    matched = actualCollided || (Number.isFinite(actualLatFt) && actualLatFt <= 80 && Number.isFinite(actualVertFt) && actualVertFt <= 60);
  } else if (Number.isFinite(loggedLatFt) && Number.isFinite(actualLatFt)) {
    const latTol = Math.max(350, loggedLatFt * 0.5);
    const vertTol = Number.isFinite(loggedVertFt) ? Math.max(150, loggedVertFt * 0.5) : Infinity;
    matched = Math.abs(actualLatFt - loggedLatFt) <= latTol
      && (!Number.isFinite(actualVertFt) || !Number.isFinite(loggedVertFt) || Math.abs(actualVertFt - loggedVertFt) <= vertTol);
  }
  return {
    status: matched ? 'verified' : 'drifted',
    reason: matched ? null : (loggedCollision ? 'collision_not_reproduced' : 'separation_mismatch'),
    cpaT,
    actualLatFt,
    actualVertFt,
    actualCollided,
    loggedLatFt: Number.isFinite(loggedLatFt) ? Math.round(loggedLatFt) : null,
    loggedVertFt: Number.isFinite(loggedVertFt) ? Math.round(loggedVertFt) : null,
    loggedCollision: Boolean(loggedCollision),
    idA,
    idB,
  };
}

export const SYNTHETIC_ACTOR_IDS = new Set(['CH3_VHF', 'TOWER_TRAFFIC', 'RWY_BUSY']);

/** Samples `sim` across `[fromSec, toSec]` with fine checks around any active CPA verification trackers. */
function stepCheckingTrackers(sim, fromSec, toSec, trackers) {
  if (!(toSec > fromSec + 1e-6)) return;
  const active = trackers.filter((tr) => tr.winStart <= toSec + 1e-6 && tr.winEnd >= fromSec - 1e-6);
  if (active.length === 0) {
    sim.stepTo(toSec);
    return;
  }
  const stepSample = 0.05;
  let cur = fromSec;
  while (cur < toSec - 1e-6) {
    const inside = active.some((tr) => cur >= tr.winStart - stepSample && cur <= tr.winEnd + stepSample);
    let next;
    if (inside) {
      next = Math.min(toSec, cur + stepSample);
    } else {
      let nextWin = toSec;
      for (const tr of active) {
        if (tr.winStart > cur && tr.winStart < nextWin) nextWin = tr.winStart;
      }
      next = nextWin;
    }
    sim.stepTo(next);
    cur = next;
    const st = inside ? sim.state() : null;
    if (st) {
      for (const tr of active) {
        if (cur < tr.winStart - 1e-6 || cur > tr.winEnd + 1e-6) continue;
        if (SYNTHETIC_ACTOR_IDS.has(tr.idB) || SYNTHETIC_ACTOR_IDS.has(tr.idA)) {
          const realId = SYNTHETIC_ACTOR_IDS.has(tr.idB) ? tr.idA : tr.idB;
          const aa = st.aircraft.find((x) => x.id === realId);
          if (!aa || !aa.active || !Number.isFinite(aa.x)) continue;
          tr.seenPair = true;
          tr.min3dFt = 0;
          tr.minLatFt = 0;
          tr.minVertFt = 0;
          continue;
        }
        const aa = st.aircraft.find((x) => x.id === tr.idA);
        const bb = st.aircraft.find((x) => x.id === tr.idB);
        if (!aa || !bb) continue;
        tr.seenPair = true;
        if (aa.collided || bb.collided) tr.collided = true;
        if (Number.isFinite(aa.x) && Number.isFinite(bb.x)) {
          const lat = Math.hypot(aa.x - bb.x, aa.y - bb.y);
          const vert = Math.abs((aa.alt ?? 0) - (bb.alt ?? 0));
          const d3 = Math.hypot(lat, vert);
          if (d3 < tr.min3dFt) {
            tr.min3dFt = d3;
            tr.minLatFt = lat;
            tr.minVertFt = vert;
          }
        }
      }
    }
  }
}

/**
 * Replays a Monte Carlo scenario headlessly using the exact 10 s turnover loop up to `stopAtSec` and returns
 * `{ sim, setup, snapshot, elapsedSec, spawns, spawnFailures, replayActions, verification }`.
 * When `recordActionsUntilSec > stopAtSec`, continues stepping in memory to record exact 10 s replacement spawns
 * (`replayActions`) and optionally verify CPA match (`verifyCpa`) so live browser playback never drops turnover traffic.
 */
export function runMonteCarloUntil(spec, stopAtSec, {
  onProgress = null,
  hotSpotLog = null,
  headless = true,
  recordActionsUntilSec = null,
  verifyCpa = null,
} = {}) {
  const { sim, setup, spawns, spawnFailures, runTurnoverAt, chunkSec } = runMonteCarloDriver(spec, stopAtSec, {
    hotSpotLog,
    headless,
    onProgress,
  });
  const snapshot = typeof sim.snapshot === 'function' ? sim.snapshot() : null;
  const cleanArrivalWaves = normalizeArrivalWaves(spec.arrivalWaves);
  if (snapshot && cleanArrivalWaves !== 'off') snapshot.arrivalWaves = cleanArrivalWaves;
  const cleanFormShare = normalizeFormationShare(spec.formationShare);
  if (snapshot && cleanFormShare > 0) snapshot.formationShare = cleanFormShare;
  const elapsedSec = sim.t;
  const replayActions = [];
  let verification = null;

  const verifyEnd = verifyCpa && Number.isFinite(verifyCpa.cpaT) ? (verifyCpa.cpaT + 3) : 0;
  const tailEndSec = Math.max(
    Number.isFinite(recordActionsUntilSec) ? recordActionsUntilSec : 0,
    verifyEnd,
  );
  if (tailEndSec > elapsedSec + 1e-6) {
    const trackers = [];
    if (verifyCpa && verifyCpa.idA && verifyCpa.idB && Number.isFinite(verifyCpa.cpaT)) {
      trackers.push({
        idA: verifyCpa.idA,
        idB: verifyCpa.idB,
        winStart: Math.max(elapsedSec, verifyCpa.cpaT - 3),
        winEnd: verifyCpa.cpaT + 3,
        seenPair: false,
        collided: false,
        min3dFt: Infinity,
        minLatFt: Infinity,
        minVertFt: Infinity,
      });
    }
    const firstNextBoundary = Math.floor(elapsedSec / chunkSec + 1e-6) * chunkSec + chunkSec;
    let curT = elapsedSec;
    for (let nextT = firstNextBoundary; nextT <= tailEndSec + 1e-6; nextT += chunkSec) {
      stepCheckingTrackers(sim, curT, nextT, trackers);
      runTurnoverAt(nextT, replayActions);
      curT = nextT;
    }
    if (tailEndSec > curT + 1e-6) {
      stepCheckingTrackers(sim, curT, tailEndSec, trackers);
    }
    if (trackers.length) {
      verification = evaluateCpaVerification(trackers[0], verifyCpa);
    }
  }

  return {
    sim,
    setup,
    snapshot,
    elapsedSec,
    spawns,
    spawnFailures,
    replayActions,
    verification,
  };
}

/**
 * Runs one Monte Carlo scenario a single time to capture pre-baked root-cause replay snapshots + exact 10 s
 * `replayActions` + CPA verification for one or more target events in that scenario.
 *
 * @param {Record<string, any>} spec
 * @param {Array<{ key: string, startSec: number, endSec: number, idA: string, idB: string, tTriggerSec: number, tCpaSec: number | null, loggedLatFt?: number | null, loggedVertFt?: number | null, loggedCollision?: boolean }>} requests
 */
export function captureScenarioReplaySnapshots(spec, requests = []) {
  if (!Array.isArray(requests) || requests.length === 0) return [];
  const normalized = requests
    .filter((r) => r && typeof r.key === 'string' && Number.isFinite(r.startSec) && r.startSec >= 0)
    .map((r) => {
      const startSec = Math.max(0, Math.round(r.startSec * 20) / 20);
      const baseEnd = Number.isFinite(r.endSec) ? r.endSec : ((r.tCpaSec ?? r.tTriggerSec ?? startSec) + 30);
      const endSec = Math.max(startSec + 10, Math.round(baseEnd * 20) / 20);
      const cpaT = Number.isFinite(r.tCpaSec) ? r.tCpaSec : (Number.isFinite(r.tTriggerSec) ? r.tTriggerSec : null);
      return { ...r, startSec, endSec, cpaT };
    })
    .sort((a, b) => a.startSec - b.startSec);
  if (!normalized.length) return [];

  const minStart = normalized[0].startSec;
  const maxEnd = Math.max(...normalized.map((r) => Math.max(r.endSec, Number.isFinite(r.cpaT) ? r.cpaT + 3 : r.endSec)));

  const { sim, runTurnoverAt, chunkSec } = runMonteCarloDriver(spec, minStart, { headless: true });
  const cleanArrivalWaves = normalizeArrivalWaves(spec.arrivalWaves);
  const cleanFormShare = normalizeFormationShare(spec.formationShare);
  const snapshotsByKey = new Map();
  const pendingStarts = normalized.slice();
  const snapAtCurrent = (tNow) => {
    while (pendingStarts.length && pendingStarts[0].startSec <= tNow + 1e-6) {
      const req = pendingStarts.shift();
      const snap = sim.snapshot();
      if (snap && cleanArrivalWaves !== 'off') snap.arrivalWaves = cleanArrivalWaves;
      if (snap && cleanFormShare > 0) snap.formationShare = cleanFormShare;
      snapshotsByKey.set(req.key, snap);
    }
  };
  snapAtCurrent(minStart);

  const trackersByKey = new Map();
  const trackers = [];
  for (const r of normalized) {
    if (r.idA && r.idB && Number.isFinite(r.cpaT)) {
      const tr = {
        key: r.key,
        idA: r.idA,
        idB: r.idB,
        winStart: Math.max(r.startSec, r.cpaT - 3),
        winEnd: r.cpaT + 3,
        seenPair: false,
        collided: false,
        min3dFt: Infinity,
        minLatFt: Infinity,
        minVertFt: Infinity,
      };
      trackers.push(tr);
      trackersByKey.set(r.key, tr);
    }
  }

  const allActions = [];
  let curT = minStart;
  let nextBoundary = Math.floor(minStart / chunkSec + 1e-6) * chunkSec + chunkSec;

  while (curT < maxEnd - 1e-6) {
    const nextStart = pendingStarts.length ? pendingStarts[0].startSec : Infinity;
    const nextStop = Math.min(maxEnd, nextBoundary, nextStart);
    stepCheckingTrackers(sim, curT, nextStop, trackers);
    curT = nextStop;
    const hitBoundary = Math.abs(curT - nextBoundary) <= 1e-6;
    if (hitBoundary) {
      runTurnoverAt(nextBoundary, allActions);
      nextBoundary += chunkSec;
    }
    snapAtCurrent(curT);
  }

  return normalized.map((r) => {
    const snap = snapshotsByKey.get(r.key) ?? null;
    const startStep = snap?.steps ?? Math.round(r.startSec * 20);
    const endStep = Math.round(r.endSec * 20);
    const actions = allActions.filter((act) => act.step > startStep && act.step <= endStep);
    const tr = trackersByKey.get(r.key);
    const verification = tr
      ? evaluateCpaVerification(tr, {
        idA: r.idA,
        idB: r.idB,
        cpaT: r.cpaT,
        loggedLatFt: r.loggedLatFt,
        loggedVertFt: r.loggedVertFt,
        loggedCollision: r.loggedCollision,
      })
      : null;
    return {
      key: r.key,
      startSec: r.startSec,
      endSec: r.endSec,
      tTriggerSec: r.tTriggerSec,
      tCpaSec: r.tCpaSec,
      snapshot: snap,
      replayActions: actions,
      verification,
    };
  });
}

/**
 * Executes a single Monte Carlo scenario headlessly and returns compact metrics + post-warmup encounters.
 * Shared verbatim by Node CLI workers (PR A) and browser Web Workers (PR B).
 */
export function runMonteCarloScenario(spec) {
  const isGeo = spec.track === 'geo_off_pure' || spec.track === 'geo_off_eject';
  const hotSpotLog = createHotSpotLog({
    warmupSec: spec.warmupSec,
    mode: isGeo ? 'geometric' : 'operational',
  });

  const totalSec = spec.warmupSec + spec.durationSec;
  let ghPairExpSec = 0;
  let hhPairExpSec = 0;
  let ggPairExpSec = 0;
  let harvardAirborneSec = 0;
  let grobAirborneSec = 0;
  let measuredSec = 0;
  let tpAtWarmup = null;
  let pilotAtWarmup = null;
  let radioAtWarmup = null;
  let pflAtWarmup = null;
  let groundAtWarmup = null;
  let formationAtWarmup = null;
  const cleanProfilePre = normalizePilotProfileId(spec.pilotProfile);
  const pilotActivePre = isPilotProfileActive(cleanProfilePre);
  const radioActivePre = pilotActivePre || Boolean(spec.annexJRadio) || Boolean(spec.vhfClearanceQueue);
  const cleanPflModePre = normalizePflMode(spec.pflMode);
  const trackPflStats = cleanPflModePre !== 'off' || spec.track === 'pfl_bucket';
  const trackGroundStats = Boolean(spec.groundDepartures);
  const cleanArrivalWavesPre = normalizeArrivalWaves(spec.arrivalWaves);
  const cleanFormSharePre = normalizeFormationShare(spec.formationShare);
  const trackFormationStats = cleanFormSharePre > 0;

  const { sim, spawns, spawnFailures, hSeq, gSeq, getWaveStats } = runMonteCarloDriver(spec, totalSec, {
    hotSpotLog,
    headless: true,
    onChunk(targetT, dt, roster, liveSim) {
      if (tpAtWarmup === null && targetT >= spec.warmupSec) {
        tpAtWarmup = liveSim.throughput();
        if (pilotActivePre) {
          pilotAtWarmup = liveSim.pilotStats?.() ?? null;
        }
        if (radioActivePre) {
          radioAtWarmup = liveSim.radioStats?.() ?? null;
        }
        if (trackPflStats) {
          pflAtWarmup = liveSim.pflStats?.() ?? null;
        }
        if (trackGroundStats) {
          liveSim.resetGroundMaxWait?.();
          groundAtWarmup = liveSim.groundStats?.() ?? null;
        }
        if (trackFormationStats) {
          formationAtWarmup = liveSim.formationStats?.() ?? null;
        }
      }
      if (targetT > spec.warmupSec) {
        const mDt = Math.min(dt, targetT - spec.warmupSec);
        const h = roster.harvardsAirborne;
        const g = roster.grobsAirborne;
        ghPairExpSec += h * g * mDt;
        hhPairExpSec += (h * Math.max(0, h - 1) * 0.5) * mDt;
        ggPairExpSec += (g * Math.max(0, g - 1) * 0.5) * mDt;
        harvardAirborneSec += h * mDt;
        grobAirborneSec += g * mDt;
        measuredSec += mDt;
      }
    },
  });

  hotSpotLog.flush();
  const events = hotSpotLog.getEvents();
  const logStats = hotSpotLog.getStats();
  const durationHours = measuredSec / 3600;
  const ghPairExpHours = ghPairExpSec / 3600;
  const hhPairExpHours = hhPairExpSec / 3600;
  const ggPairExpHours = ggPairExpSec / 3600;
  const allPairExpHours = ghPairExpHours + hhPairExpHours + ggPairExpHours;
  const finalState = sim.state();
  const tpEnd = sim.throughput();
  const tpStart = tpAtWarmup ?? { touchAndGos: 0, fullStops: 0, completedLaps: 0, lapDurationSumSec: 0, harvardLandings: 0, grobLandings: 0 };
  const touchAndGos = Math.max(0, tpEnd.touchAndGos - tpStart.touchAndGos);
  const fullStops = Math.max(0, tpEnd.fullStops - tpStart.fullStops);
  const totalLandings = touchAndGos + fullStops;
  const completedLaps = Math.max(0, tpEnd.completedLaps - tpStart.completedLaps);
  const lapDurationSumSec = Math.max(0, tpEnd.lapDurationSumSec - tpStart.lapDurationSumSec);
  const harvardLandings = Math.max(0, tpEnd.harvardLandings - tpStart.harvardLandings);
  const grobLandings = Math.max(0, tpEnd.grobLandings - tpStart.grobLandings);
  const realizedH = measuredSec > 0 ? harvardAirborneSec / measuredSec : 0;
  const realizedG = measuredSec > 0 ? grobAirborneSec / measuredSec : 0;
  const cleanProfile = normalizePilotProfileId(spec.pilotProfile);
  const pilotActive = isPilotProfileActive(cleanProfile);
  const radioActive = pilotActive || Boolean(spec.annexJRadio) || Boolean(spec.vhfClearanceQueue);
  let towerTrafficCalls = 0;
  if (radioActive) {
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.primaryKind === 'tower_traffic_call' || (Array.isArray(ev.towerHitlKinds) && ev.towerHitlKinds.includes('tower_traffic_call'))) {
        towerTrafficCalls++;
      }
    }
  }
  const pEnd = pilotActive ? (sim.pilotStats?.() ?? null) : null;
  const rEnd = radioActive ? (sim.radioStats?.() ?? null) : null;
  const unstableGoArounds = pEnd ? Math.max(0, (pEnd.unstableGoArounds ?? 0) - (pilotAtWarmup?.unstableGoArounds ?? 0)) : 0;
  const altRmsFt = pEnd && Number.isFinite(pEnd.altRmsFt) ? Math.round(pEnd.altRmsFt * 10) / 10 : 0;
  const perchSpreadFt = pEnd && Number.isFinite(pEnd.perchSpreadFt) ? Math.round(pEnd.perchSpreadFt * 10) / 10 : 0;
  const unstableGoAroundsPerHr = durationHours > 0 ? unstableGoArounds / durationHours : 0;
  const callCount = rEnd ? Math.max(0, (rEnd.callCount ?? 0) - (radioAtWarmup?.callCount ?? 0)) : 0;
  const steppedOnCount = rEnd ? Math.max(0, (rEnd.steppedOnCount ?? 0) - (radioAtWarmup?.steppedOnCount ?? 0)) : 0;
  const closedExtends = rEnd ? Math.max(0, (rEnd.closedExtends ?? 0) - (radioAtWarmup?.closedExtends ?? 0)) : 0;
  const closedUnables = rEnd ? Math.max(0, (rEnd.closedUnables ?? 0) - (radioAtWarmup?.closedUnables ?? 0)) : 0;
  const queueWaitSumSec = rEnd ? Math.max(0, (rEnd.queueWaitSumSec ?? 0) - (radioAtWarmup?.queueWaitSumSec ?? 0)) : 0;
  const queueWaitCount = rEnd ? Math.max(0, (rEnd.queueWaitCount ?? 0) - (radioAtWarmup?.queueWaitCount ?? 0)) : 0;
  const meanQueueWaitSec = queueWaitCount > 0 ? Math.round((queueWaitSumSec / queueWaitCount) * 100) / 100 : 0;
  const maxQueueWaitSec = rEnd ? Math.round((rEnd.maxQueueWaitSec ?? 0) * 100) / 100 : 0;
  const unseqFlyThroughs = rEnd ? Math.max(0, (rEnd.unseqFlyThroughs ?? 0) - (radioAtWarmup?.unseqFlyThroughs ?? 0)) : 0;
  const unclearedGoArounds = rEnd ? Math.max(0, (rEnd.unclearedGoArounds ?? 0) - (radioAtWarmup?.unclearedGoArounds ?? 0)) : 0;
  const pflDelays = rEnd ? Math.max(0, (rEnd.pflDelays ?? 0) - (radioAtWarmup?.pflDelays ?? 0)) : 0;
  const busySecDelta = rEnd ? Math.max(0, (rEnd.busySec ?? 0) - (radioAtWarmup?.busySec ?? 0)) : 0;
  const commsBusyPct = measuredSec > 0 ? Math.min(100, Math.round((busySecDelta / measuredSec) * 1000) / 10) : 0;
  const steppedOnPerHr = durationHours > 0 ? steppedOnCount / durationHours : 0;
  const pflEnd = trackPflStats ? (sim.pflStats?.() ?? null) : null;
  const pflCount = pflEnd ? Math.max(0, (pflEnd.pflStarted ?? 0) - (pflAtWarmup?.pflStarted ?? 0)) : 0;
  const pflLanded = pflEnd ? Math.max(0, (pflEnd.pflLanded ?? 0) - (pflAtWarmup?.pflLanded ?? 0)) : 0;
  const pflGoAround = pflEnd ? Math.max(0, (pflEnd.pflGoAround ?? 0) - (pflAtWarmup?.pflGoAround ?? 0)) : 0;
  const pflEjected = pflEnd ? Math.max(0, (pflEnd.pflEjected ?? 0) - (pflAtWarmup?.pflEjected ?? 0)) : 0;
  const pflPerHr = durationHours > 0 ? pflCount / durationHours : 0;
  const gEnd = trackGroundStats ? (sim.groundStats?.() ?? null) : null;
  const groundDepartureCount = gEnd ? Math.max(0, (gEnd.groundDepartureCount ?? 0) - (groundAtWarmup?.groundDepartureCount ?? 0)) : 0;
  const holdShortWaitSumSec = gEnd ? Math.max(0, (gEnd.holdShortWaitSumSec ?? 0) - (groundAtWarmup?.holdShortWaitSumSec ?? 0)) : 0;
  const holdShortWaitSamples = gEnd ? Math.max(0, (gEnd.holdShortWaitSamples ?? 0) - (groundAtWarmup?.holdShortWaitSamples ?? 0)) : 0;
  const holdShortMeanWaitSec = holdShortWaitSamples > 0 ? Math.round((holdShortWaitSumSec / holdShortWaitSamples) * 100) / 100 : 0;
  const holdShortMaxWaitSec = holdShortWaitSamples > 0 && gEnd ? Math.round((gEnd.holdShortMaxWaitSec ?? 0) * 100) / 100 : 0;
  const lineUpWaitCount = gEnd ? Math.max(0, (gEnd.lineUpWaitCount ?? 0) - (groundAtWarmup?.lineUpWaitCount ?? 0)) : 0;
  const waveStats = cleanArrivalWavesPre !== 'off' ? getWaveStats() : { waveCount: 0, waveAircraftCount: 0 };
  const fEnd = (trackFormationStats && measuredSec > 0) ? (sim.formationStats?.() ?? null) : null;
  const formationStatsOut = {
    formationPairCount: fEnd ? Math.max(0, (fEnd.formationPairCount ?? 0) - (formationAtWarmup?.formationPairCount ?? 0)) : 0,
    ohbStreamCount: fEnd ? Math.max(0, (fEnd.ohbStreamCount ?? 0) - (formationAtWarmup?.ohbStreamCount ?? 0)) : 0,
    gulapCount: fEnd ? Math.max(0, (fEnd.gulapCount ?? 0) - (formationAtWarmup?.gulapCount ?? 0)) : 0,
    gulapClosedCount: fEnd ? Math.max(0, (fEnd.gulapClosedCount ?? 0) - (formationAtWarmup?.gulapClosedCount ?? 0)) : 0,
    siWingLandCount: fEnd ? Math.max(0, (fEnd.siWingLandCount ?? 0) - (formationAtWarmup?.siWingLandCount ?? 0)) : 0,
  };

  return {
    scenario: {
      scenarioId: spec.scenarioId,
      baseIndex: spec.baseIndex,
      ...(Number.isInteger(spec.repeatIdx) ? { repeatIdx: spec.repeatIdx } : {}),
      seed: spec.seed,
      track: spec.track,
      preset: spec.preset ?? 'legacy',
      ...(spec.towerMode ? { towerMode: spec.towerMode } : {}),
      ...(spec.errorProfile ? { errorProfile: spec.errorProfile } : {}),
      pflMode: cleanPflModePre,
      pilotProfile: cleanProfile,
      flyingDeviations: pilotActive && Boolean(spec.flyingDeviations),
      oodaPerception: pilotActive && Boolean(spec.oodaPerception),
      annexJRadio: Boolean(spec.annexJRadio) || Boolean(spec.vhfClearanceQueue),
      vhfClearanceQueue: Boolean(spec.vhfClearanceQueue),
      groundDepartures: Boolean(spec.groundDepartures),
      arrivalWaves: cleanArrivalWavesPre,
      formationShare: cleanFormSharePre,
      ...(Number.isFinite(spec.pilotSeed) ? { pilotSeed: spec.pilotSeed } : {}),
      ...(pilotActive ? { pilotParamVersion: spec.pilotParamVersion ?? PILOT_PARAM_VERSION } : {}),
      densityTier: spec.densityTier,
      regime: spec.regime,
      harvards: spec.harvards,
      grobs: spec.grobs,
      ...(Number.isFinite(spec.pairedMixedHarvards) ? { pairedMixedHarvards: spec.pairedMixedHarvards, pairedMixedGrobs: spec.pairedMixedGrobs } : {}),
      windBucket: spec.windBucket,
      windFromMagDeg: spec.windFromMagDeg,
      windFromDeg: spec.windFromDeg,
      windKt: spec.windKt,
      fieldTempC: spec.fieldTempC,
      tempTag: spec.tempTag ?? tempTagFromTempC(spec.fieldTempC),
      durationSec: spec.durationSec,
      warmupSec: spec.warmupSec,
      designLabel: spec.designLabel,
      // Full deterministic replay knobs for PR B "Replay in 3D" (Trap 5 / Rev 3 TR-222, TR-225):
      deconflict: Boolean(spec.deconflict),
      proceduresOnly: Boolean(spec.proceduresOnly),
      towerCheckOhbForGrobSi: spec.towerCheckOhbForGrobSi === true,
      towerFlyThroughStackedBreak: spec.towerFlyThroughStackedBreak === true,
      lowWingBlindSpot: pilotActive ? true : spec.lowWingBlindSpot === true,
      climbOutRuleBankAway: spec.climbOutRuleBankAway !== false,
      perchAnywayShare: pilotActive ? 0 : (Number.isFinite(spec.perchAnywayShare) ? spec.perchAnywayShare : 0.25),
      reactionDelaySec: pilotActive ? 0 : (Number.isFinite(spec.reactionDelaySec) ? spec.reactionDelaySec : 0),
      shortExtendShare: pilotActive ? 0 : (Number.isFinite(spec.shortExtendShare) ? spec.shortExtendShare : 0),
      shortExtendTargetFt: Number.isFinite(spec.shortExtendTargetFt) ? spec.shortExtendTargetFt : 2000,
      altWanderShare: pilotActive ? 0 : (Number.isFinite(spec.altWanderShare) ? spec.altWanderShare : 0),
      altWanderFt: pilotActive ? 0 : (Number.isFinite(spec.altWanderFt) ? spec.altWanderFt : 0),
      siCatchUpLowApproach: spec.siCatchUpLowApproach !== false,
      noRunwayBusy: Boolean(spec.noRunwayBusy),
      noEjectOnCollision: Boolean(spec.noEjectOnCollision),
      ...(cleanNonDefaultPolicy(spec.policy) ? { policy: cleanNonDefaultPolicy(spec.policy) } : {}),
    },
    metrics: {
      durationHours,
      pairExposureHours: ghPairExpHours, // v1 alias
      ghPairExpHours,
      hhPairExpHours,
      ggPairExpHours,
      allPairExpHours,
      avgHarvardsAirborne: realizedH,
      avgGrobsAirborne: realizedG,
      realizedH,
      realizedG,
      spawns,
      spawnFailures,
      totalSpawns: hSeq + gSeq,
      touchAndGos,
      fullStops,
      totalLandings,
      harvardLandings,
      grobLandings,
      landingsPerHr: durationHours > 0 ? totalLandings / durationHours : 0,
      completedLaps,
      lapDurationSumSec,
      avgLapSec: completedLaps > 0 ? lapDurationSumSec / completedLaps : null,
      tally: finalState.tally,
      warmupDiscarded: logStats.warmupDiscarded,
      pilotStats: {
        unstableGoArounds,
        altRmsFt,
        perchSpreadFt,
        unstableGoAroundsPerHr,
      },
      radioStats: {
        commsBusyPct,
        callCount,
        steppedOnCount,
        steppedOnPerHr,
        towerTrafficCalls,
        ...(closedExtends > 0 ? { closedExtends } : {}),
        ...(closedUnables > 0 ? { closedUnables } : {}),
        ...(Boolean(spec.vhfClearanceQueue) || queueWaitCount > 0 || maxQueueWaitSec > 0 ? {
          meanQueueWaitSec,
          maxQueueWaitSec,
          queueWaitSumSec: Math.round(queueWaitSumSec * 100) / 100,
          queueWaitCount,
        } : {}),
        ...(unseqFlyThroughs > 0 ? { unseqFlyThroughs } : {}),
        ...(unclearedGoArounds > 0 ? { unclearedGoArounds } : {}),
        ...(pflDelays > 0 ? { pflDelays } : {}),
      },
      pflStats: {
        pflCount,
        pflLanded,
        pflGoAround,
        pflEjected,
        pflPerHr,
      },
      groundStats: {
        groundDepartureCount,
        holdShortMeanWaitSec,
        holdShortMaxWaitSec,
        holdShortWaitSumSec: Math.round(holdShortWaitSumSec * 100) / 100,
        holdShortWaitSamples,
        lineUpWaitCount,
      },
      waveStats: {
        waveCount: waveStats.waveCount,
        waveAircraftCount: waveStats.waveAircraftCount,
      },
      formationStats: formationStatsOut,
    },
    events,
  };
}
