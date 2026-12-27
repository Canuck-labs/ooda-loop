// Single source of truth for the Traffic Pattern Sim Hot-Spot Analysis pipeline (Step 5k.2, PR 2B).
// Pure, DOM-free, Node-free, Three-free ES module (Web Worker safe) shared across:
//   - hotspot-log.js (4-tier encounter logger)
//   - hotspot-aggregate.js (KDE grids, 3D clustering, study matrix, .hotspot.json v2 builder)
//   - hotspot-worker.js (browser Web Worker & untrusted-JSON validator / slicer / delta engine)
//   - hotspot-replay.js (deterministic 2D/3D/Cockpit replay bridge & snapshot serialization)
//   - hotspot-panel.js + hotspot-panel-*.js (Hot-Spot Analysis Workspace UI)
//   - tools/traffic-monte-carlo/render-report.mjs (Markdown report generator)

import { normalizePolicy, isDefaultPolicy } from './manoeuvres.js';
import { PILOT_PROFILES, PILOT_PROFILE_IDS, isPilotProfileActive } from './pilot-profiles.js';
import { STANDARD_FIELD_TEMP_C } from './weather.js';
import { normalizeFormationShare } from './formation-recovery.js';

const HAS_OWN = Object.prototype.hasOwnProperty;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0);

// ---------------------------------------------------------------------------
// Schema Version, Separation Thresholds & Untrusted-Input Safety Limits
// ---------------------------------------------------------------------------

/** Portable `.hotspot.json` schema version (Rev 2 / Rev 3). */
export const HOTSPOT_SCHEMA_VERSION = 2;

/** Lateral separation (ft) past which an inactive open encounter closes (matches TR-192 stacked limit). */
export const HOTSPOT_CLOSE_LAT_FT = 1500;

/** Standard Aviation Near Mid-Air Collision thresholds (ft): < 500 ft lateral AND < 100 ft vertical (Rev 2 Q5). */
export const NMAC_LAT_FT = 500;
export const NMAC_VERT_FT = 100;

/** Maximum concurrent runs held on the Multi-Run Comparison Shelf (PR 2 / BUG-08). */
export const MAX_SHELF_RUNS = 4;

/** Hard safety limits for untrusted `.hotspot.json` and `.hotspot.json.gz` files (the rule book). */
export const HOTSPOT_LIMITS = Object.freeze({
  maxInputBytes: 512 * 1024 * 1024,
  maxDecompressedBytes: 600 * 1024 * 1024,
  maxEvents: 2_000_000,
  maxScenarios: 100_000,
  maxSampleEvents: 2500,
  maxRedSampleEvents: 1000,
  maxReplaySnapshots: 128,
  progressThrottleMs: 200,
  maxShelfRuns: MAX_SHELF_RUNS,
  MAX_SHELF_RUNS,
});

/** Prototype-pollution keys rejected in untrusted `.hotspot.json` and replay snapshots. */
export const FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
export const FORBIDDEN_KEY_SET = Object.freeze(new Set(FORBIDDEN_KEYS));

/** True when `obj` has an own prototype-pollution property name (`__proto__`, `constructor`, `prototype`). */
export function hasForbiddenOwnKey(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (let i = 0; i < FORBIDDEN_KEYS.length; i++) {
    if (HAS_OWN.call(obj, FORBIDDEN_KEYS[i])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 4-Color OODA Taxonomy, Tiers, HITL 2a/2b & Occurrence Kind Whitelists
// ---------------------------------------------------------------------------

/** Ordered 4-tier taxonomy names indexed by `maxTier` (0..3). */
export const TIER_NAMES = Object.freeze(['routine_smm', 'pilot_abort', 'tower_hitl', 'nmac_critical']);

/** Compact report labels indexed by `maxTier` (0..3). */
export const TIER_LABELS = Object.freeze(['T0 Green', 'T1 Yellow', 'T2 Purple', 'T3 Red']);

/** 4-Color OODA UI tier definitions (ordered Red > Purple > Yellow > Green). */
export const UI_TIERS = Object.freeze([
  Object.freeze({ id: 'red', tier: 3, label: 'Red NMAC', shortLabel: 'NMAC', cls: 'hs-tier-red', color: '#ef4444' }),
  Object.freeze({ id: 'purple', tier: 2, label: 'Purple HITL', shortLabel: 'HITL', cls: 'hs-tier-purple', color: '#a78bfa' }),
  Object.freeze({ id: 'yellow', tier: 1, label: 'Yellow Breakouts', shortLabel: 'Breakouts', cls: 'hs-tier-yellow', color: '#f59e0b', tip: 'Tier 1: Breakouts and airborne pilot deconfliction aborts (excludes runway-busy)' }),
  Object.freeze({ id: 'green', tier: 0, label: 'Green Routine', shortLabel: 'Routine', cls: 'hs-tier-green', color: '#34d399' }),
]);

/** Tier 2a Active Tower Judgement kinds (Rev 2 Aim 2 + Rev 3 TR-222/233-235/240/255/263). */
export const ACTIVE_2A_KINDS = Object.freeze(new Set([
  'si_refused',
  'si_approved_busy',
  'tower_fly_through',
  'tower_offset_rejoin',
  'tower_left_of_left',
  'tower_move_over',
  'tower_low_approach',
  'tower_traffic_call',
  'tower_closed_extend',
  'tower_closed_unable',
]));

/** Tier 2b Ad-Hoc Tower HITL Demand kinds (Rev 2 Aim 2 / Q3 / G2). */
export const ADHOC_2B_KINDS = Object.freeze(new Set([
  'climb_out_overtake',
  'stacked_downwind_tie',
  'mixed_final_catchup',
]));

/** Tier 0 Routine SMM spacing & runway-busy event kinds (TR-224, TR-225). */
export const ROUTINE_SPACING_KINDS = Object.freeze(new Set([
  'extend_downwind',
  'break_later',
  'runway_busy',
  'short_extend',
]));

/** Tier 1 CH 3 VHF saturation queue-induced pilot abort kinds (TR-264). */
export const VHF_ABORT_KINDS = Object.freeze(new Set([
  'vhf_unseq_fly_through',
  'vhf_uncleared_go_around',
]));

/** Actor-centric trigger events whose chart position is the acting aircraft's location (not distant pair midpoint). */
export const ACTOR_POSITION_KINDS = Object.freeze(new Set([
  ...ROUTINE_SPACING_KINDS,
  'perch_anyway',
  ...ACTIVE_2A_KINDS,
  ...VHF_ABORT_KINDS,
]));

/** Repeating passive/advisory kinds deduplicated across an encounter so ep.moves[16] never truncates real Tier 3 moves (BUG-27). */
export const PASSIVE_REPEATING_KINDS = Object.freeze(new Set([
  'unplanned_caution',
  'geo_caution',
  ...ADHOC_2B_KINDS,
]));

/** Classifies spacing event kinds into their Rev 3 tier (0 = routine SMM / runway-busy, 1 = pilot abort, 2 = tower HITL). */
export function tierOfSpacingKind(kind) {
  if (ROUTINE_SPACING_KINDS.has(kind)) return 0;
  if (ACTIVE_2A_KINDS.has(kind)) return 2;
  return 1; // perch_anyway
}

/** Human-readable occurrence kind labels shared across aggregate reports & Hot-Spot UI (TR-259, TR-263). */
export const HOTSPOT_KIND_LABELS = Object.freeze({
  si_refused: 'SI Refused',
  si_approved_busy: 'SI Busy Clear (2a)',
  tower_fly_through: 'Stacked Break Fly-Through',
  tower_offset_rejoin: 'Hold Offset Past Dep End',
  tower_left_of_left: 'Low Approach Left of Left',
  tower_move_over: 'Move-Over Between Runways',
  tower_low_approach: 'Low Approach (Rwy Busy)',
  tower_traffic_call: 'Tower Traffic Call',
  tower_closed_extend: 'Tower Closed Extend',
  tower_closed_unable: 'Tower Closed Unable Rejoin',
  climb_out_overtake: 'Climb-Out Overtake',
  stacked_downwind_tie: 'Stacked Downwind Tie',
  mixed_final_catchup: 'Mixed Final Catch-Up',
  vhf_unseq_fly_through: 'Unsequenced Initial Fly-Through',
  vhf_uncleared_go_around: 'Uncleared Final Go-Around',
});

/** Extended human-readable fallback occurrence labels for the Hot-Spot Inspector UI. */
export const HOTSPOT_FALLBACK_KIND_LABELS = Object.freeze({
  ...HOTSPOT_KIND_LABELS,
  si_refused: 'Grob SI Refused',
  si_approved_busy: 'Grob SI Busy Approval',
  extend_downwind: 'Extend Downwind',
  break_later: 'Break Later',
  runway_busy: 'Runway Busy Go-Around',
  short_extend: 'Short Extend (Error)',
  perch_anyway: 'Perch Blunder (Error)',
  planned_breakout: 'Breakout',
  breakout_row: 'Breakout Right-of-Way',
  low_approach: 'Low Approach',
  move_over: 'Move-Over',
  move_over_break: 'Move-Over Break',
  fly_through: 'Fly-Through',
  rules_bank_away: 'Rules Bank-Away',
  rules_climb_breakout: 'Climb Breakout',
  go_around: 'Go-Around',
  flinch: 'Skill Flinch',
  skill_bank_away: 'Skill Bank-Away',
  skill_breakout: 'Skill Breakout',
  skill_go_around: 'Skill Go-Around',
  nmac: 'Aviation NMAC',
  collision: 'Mid-Air Collision',
});

/** Tier 2a HITL report category labels (used by Markdown report generator). */
export const HITL_2A_CATEGORY_LABELS = Object.freeze({
  tower_fly_through: '2a Active Stacked-Break Fly-Through',
  tower_offset_rejoin: '2a Active Offset-Hold Rejoin',
  tower_left_of_left: '2a Active Left-of-Left Low Approach',
  tower_move_over: '2a Active Move-Over Between Runways',
  tower_low_approach: '2a Active Low Approach (Rwy Busy)',
  tower_traffic_call: '2a Active Tower Traffic Call',
  tower_closed_extend: '2a Active Closed Extend',
  tower_closed_unable: '2a Active Closed Unable Rejoin',
});

/** Maps a HITL mechanism kind to its Tier 2a / 2b Markdown report category label. */
export function hitlCategoryLabel(kind) {
  if (typeof kind === 'string' && HAS_OWN.call(HITL_2A_CATEGORY_LABELS, kind)) {
    return HITL_2A_CATEGORY_LABELS[kind];
  }
  if (ACTIVE_2A_KINDS.has(kind)) return '2a Active SI Judgement';
  return '2b Ad-Hoc HITL Demand';
}

// 4-Color OODA Tier Membership Predicates (exact Rev 3 TR-224 rules):
export const isGreenEvent = (ev, includeRunwayBusy) => ev.maxTier === 0 && (includeRunwayBusy || !ev.hasRunwayBusy);
export const isYellowEvent = (ev) => ev.maxTier === 1;
export const isPurpleEvent = (ev) => ev.hasTowerHitl === true;
export const isRedEvent = (ev) => ev.maxTier === 3 || ev.severity === 'red' || ev.nmac === true || ev.collision === true;

export function matchesActiveOoda(ev, tiers, includeRunwayBusy) {
  return (tiers.green && isGreenEvent(ev, includeRunwayBusy))
    || (tiers.yellow && isYellowEvent(ev))
    || (tiers.purple && isPurpleEvent(ev))
    || (tiers.red && isRedEvent(ev));
}

/** Flight phases classified as Outer / Rejoin zone vs. Inner Circuit (A3-10). */
export const OUTER_REJOIN_PHASES = Object.freeze(new Set([
  'outer_downwind',
  'crosswind',
  'entry',
  'route',
  'breakout',
  'rejoin',
  'straight_in',
]));

/**
 * Classifies an event as outer/rejoin zone vs inner circuit zone (A3-10).
 * Uses aircraft phases when present (ignoring `'unknown'`), with geometry fallback for legacy v1 events.
 */
export function isOuterZoneEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const rawA = typeof ev.phaseA === 'string' ? ev.phaseA.trim().toLowerCase() : '';
  const rawB = typeof ev.phaseB === 'string' ? ev.phaseB.trim().toLowerCase() : '';
  const pA = rawA && rawA !== 'unknown' ? rawA : '';
  const pB = rawB && rawB !== 'unknown' ? rawB : '';
  if (pA || pB) {
    return (Boolean(pA) && OUTER_REJOIN_PHASES.has(pA))
      || (Boolean(pB) && OUTER_REJOIN_PHASES.has(pB));
  }
  const cross = Number.isFinite(ev.crossFt) ? ev.crossFt : 0;
  const along = Number.isFinite(ev.alongFt) ? ev.alongFt : 0;
  return Math.abs(cross) > 6500 || along < -18000;
}

// ---------------------------------------------------------------------------
// Spatial Grids, Altitude Bands, Sort Orders & Canonical Operational Modes
// ---------------------------------------------------------------------------

/** Full Moose Jaw pattern + 10 Mile Lake rejoin domain (ft, map x east / y north; ny = 400 exact at cellFt = 200). */
export const FULL_GRID_SPEC = Object.freeze({
  id: 'full',
  xMin: -28000, xMax: 24000,
  yMin: -68000, yMax: 12000,
  cellFt: 200,
  sigmaFt: 600,
});

/** Inner circuit zoom: threshold, departure end, initial, break, perches, final turns, and SI final/base (ft). */
export const ZOOM_GRID_SPEC = Object.freeze({
  id: 'zoom',
  xMin: -12000, xMax: 22000,
  yMin: -20000, yMax: 8000,
  cellFt: 100,
  sigmaFt: 350,
});

/** Two-corridor vertical profile domain: along-runway (ft from 29L threshold) vs altitude (ft MSL). */
export const VERTICAL_GRID_SPEC = Object.freeze({
  id: 'vertical',
  alongMin: -24000, alongMax: 18000, cellAlongFt: 300, sigmaAlongFt: 600,
  altMin: 1800, altMax: 5200, cellAltFt: 50, sigmaAltFt: 100,
});

/**
 * Two-corridor vertical cross-track split (ft relative to 29L centerline; crossFt < 0 is south/circuit side;
 * the owner's ruling). `-6,500 ft` (~1.1 NM south) sits in the natural empty valley between the inner circuit
 * downwind (~-0.6 NM) and outer south pattern / breakout corridors (1.5-3.5 NM south).
 */
export const VERTICAL_CIRCUIT_NORTH_FT = 2000;
export const VERTICAL_CIRCUIT_SOUTH_FT = -6500;

/** Altitude-band slices for Fig 5 plan views and Hot-Spot filters (ft MSL). */
export const ALTITUDE_BANDS = Object.freeze([
  Object.freeze({ id: 'low_final', label: '< 2,400 ft (Final / Flare / T&G)', minFt: 0, maxFt: 2400 }),
  Object.freeze({ id: 'si_climb', label: '2,400-2,850 ft (2,500 Climb / 2,700 SI)', minFt: 2400, maxFt: 2850 }),
  Object.freeze({ id: 'grob_pattern', label: '2,850-3,250 ft (3,000 Grob Pattern / OHB)', minFt: 2850, maxFt: 3250 }),
  Object.freeze({ id: 'harvard_high', label: '>= 3,250 ft (3,500 Harvard & Breakouts)', minFt: 3250, maxFt: 20000 }),
]);

/** Canonical pair-class sort order & validation whitelist. */
export const PAIR_SORT_ORDER = Object.freeze(['grob_harvard', 'harvard_harvard', 'grob_grob']);
export const VALID_PAIR_CLASSES = Object.freeze(new Set(PAIR_SORT_ORDER));

/** Canonical Pilot OODA profile sort order (aligned with `pilot-profiles.js`). */
export const PILOT_PROFILE_SORT_ORDER = PILOT_PROFILE_IDS;

/** Canonical seasonal temperature tag order. */
export const TEMP_TAG_SORT_ORDER = Object.freeze(['standard', 'hot', 'cold']);

/** Canonical PFL cadence modes (TR-261). */
export const PFL_MODES = Object.freeze(['off', 'realistic', 'high_tempo']);

/** Normalizes `pflMode` (`'off' | 'realistic' | 'high_tempo'`), defaulting to `'off'`. */
export function normalizePflMode(mode) {
  return mode === 'realistic' || mode === 'high_tempo' ? mode : 'off';
}

/** Canonical 10 Mile Lake arrival wave modes (TR-267). */
export const ARRIVAL_WAVE_MODES = Object.freeze(['off', 'realistic', 'surge']);

/** Normalizes `arrivalWaves` (`'off' | 'realistic' | 'surge'`), defaulting to `'off'`. */
export function normalizeArrivalWaves(v) {
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'realistic' || s === 'surge') return s;
  }
  return 'off';
}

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

/** Markdown-report seasonal temperature label (`11.3°C` / `+30°C` / `−30°C`). */
export function formatTempBucketLabel(tTag) {
  if (tTag === 'hot') return 'Hot (+30°C)';
  if (tTag === 'cold') return 'Cold (−30°C)';
  return 'Std (11.3°C)';
}

/** Canonical wind bucket lists & sort orders. */
export const ENVELOPE_WIND_BUCKETS = Object.freeze(['calm', 'headwind', 'left_xwind', 'right_xwind', 'strong_xwind']);
export const WIND_SORT_ORDER = Object.freeze(['hw_10', 'lxw_25', 'rxw_25', ...ENVELOPE_WIND_BUCKETS]);

/** Canonical operating regime and fleet density tier lists. */
export const REGIME_ORDER = Object.freeze(['standard_ohb', 'mixed_si_closed', 'rejoin_surge']);
export const DENSITY_TIERS = Object.freeze(['light', 'typical', 'peak']);

/** Preferred Markdown report ordering of campaign track names. */
export const PREFERRED_TRACK_ORDER = Object.freeze([
  'study_tower_on', 'study_tower_off', 'study_error_tower_on', 'study_error_tower_off',
  'harvard_only', 'tower_on', 'procedures_only', 'geo_off_pure', 'geo_off_eject',
  'err_0pct', 'err_10pct', 'err_25pct', 'err_delay_2s', 'fleet_matrix',
  'pfl_bucket', 'temp_hot', 'temp_cold', 'single',
]);

/** Tracks that imply `proceduresOnly: true` / `towerMode: 'off'` when explicit flags are absent. */
export const TOWER_OFF_TRACKS = Object.freeze(new Set([
  'procedures_only',
  'study_tower_off',
  'study_error_tower_off',
  'geo_off_pure',
  'geo_off_eject',
]));

/** Derives canonical `towerMode` (`'on' | 'off'`) from a raw v1/v2/Rev 3 scenario object and track. */
export function resolveTowerModeFromScenario(rawSc, track = '') {
  if (rawSc?.towerMode === 'on' || rawSc?.towerMode === 'off') return rawSc.towerMode;
  if (typeof rawSc?.proceduresOnly === 'boolean') return rawSc.proceduresOnly ? 'off' : 'on';
  if (TOWER_OFF_TRACKS.has(track)) return 'off';
  return 'on';
}

/**
 * True when a scenario enables pilot errors — either the legacy Student Error profile
 * (`errorProfile === 'student'`) or an active named Pilot OODA preset (`pilotProfile !== 'ideal'`
 * with flying deviations or OODA perception enabled) (TR-259).
 */
export function isScenarioErrorOn(sc) {
  if (!sc) return false;
  if (sc.errorProfile === 'student') return true;
  return Boolean(
    isPilotProfileActive(sc.pilotProfile)
    && (sc.flyingDeviations !== false || sc.oodaPerception !== false),
  );
}

// ---------------------------------------------------------------------------
// Shared Two-Sided 95% Student-t Critical Lookup
// ---------------------------------------------------------------------------

/** Two-sided 95% Student-t critical values by degrees of freedom (`df = 1..30`, normal asymptotic > 30). */
export const T_CRIT_95 = Object.freeze([
  0, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
  2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042,
]);

/** Returns two-sided 95% Student-t critical value for integer or Welch-Satterthwaite fractional `df`. */
export function tCrit95(df) {
  if (!(df > 0) || !Number.isFinite(df)) return 0;
  const d = Math.max(1, Math.floor(df));
  if (d <= 30) return T_CRIT_95[d];
  if (d <= 60) return 2.000;
  return 1.960;
}

// ---------------------------------------------------------------------------
// Shared Scenario / Policy / Replay Whitelists & CRN Pairing Keys
// ---------------------------------------------------------------------------

/** Optional policy override fields copied onto/cleared from live `setup` during deterministic replay (TR-275). */
export const POLICY_SETUP_FIELDS = Object.freeze([
  Object.freeze({ key: 'finalSpacingFt', kind: 'finite' }),
  Object.freeze({ key: 'dissimilarFinalSpacingFt', kind: 'finite' }),
  Object.freeze({ key: 'towerGrobSiPolicy', kind: 'string' }),
  Object.freeze({ key: 'towerGrobSiCircuitCap', kind: 'int' }),
  Object.freeze({ key: 'grobExtendUnderHarvardFinal', kind: 'string' }),
  Object.freeze({ key: 'towerEarlyPflHold', kind: 'string' }),
  Object.freeze({ key: 'climbOutOvertakePolicy', kind: 'string' }),
]);

/** Opt-in Monte Carlo study & policy keys deleted when returning to normal Traffic scenarios. */
export const REPLAY_STUDY_DELETE_KEYS = Object.freeze([
  'randomizeOdds',
  'towerCheckOhbForGrobSi',
  'towerFlyThroughStackedBreak',
  'lowWingBlindSpot',
  'climbOutRuleBankAway',
  'perchAnywayShare',
  'reactionDelaySec',
  'shortExtendShare',
  'shortExtendTargetFt',
  'altWanderShare',
  'altWanderFt',
  'noRunwayBusy',
  'noEjectOnCollision',
  'tempTag',
  'designLabel',
  'groundDepartures',
  'pilotSeed',
  'pilotOverrides',
  'pflMode',
  'arrivalWaves',
  'formationShare',
  ...POLICY_SETUP_FIELDS.map((f) => f.key),
]);

/** Returns a normalized non-default policy object, or `null` when raw is missing/default. */
export function normalizeOptionalPolicy(raw) {
  if (!isPlainObject(raw)) return null;
  const np = normalizePolicy(raw);
  return isDefaultPolicy(np) ? null : np;
}

/**
 * Extracts the canonical optional metadata/policy/ops fields shared by
 * `serializeSnapshotForJson` and `hydrateSnapshotFromJson` (`hotspot-replay.js`).
 */
export function extractSnapshotMetaFields(raw) {
  if (!isPlainObject(raw)) return {};
  const formShare = normalizeFormationShare(raw.formationShare);
  const policy = normalizeOptionalPolicy(raw.policy);
  return {
    ...(Number.isFinite(raw.fieldTempC) ? { fieldTempC: raw.fieldTempC } : {}),
    ...(typeof raw.tempTag === 'string' && raw.tempTag.trim() ? { tempTag: normalizeTempTag(raw.tempTag, raw.fieldTempC) } : {}),
    ...(typeof raw.designLabel === 'string' && raw.designLabel.trim() ? { designLabel: raw.designLabel.trim().slice(0, 120) } : {}),
    ...(typeof raw.pilotProfile === 'string' && HAS_OWN.call(PILOT_PROFILES, raw.pilotProfile) ? { pilotProfile: raw.pilotProfile } : {}),
    ...(typeof raw.annexJRadio === 'boolean' ? { annexJRadio: raw.annexJRadio } : {}),
    ...(typeof raw.vhfClearanceQueue === 'boolean' ? { vhfClearanceQueue: raw.vhfClearanceQueue } : {}),
    ...(typeof raw.groundDepartures === 'boolean' ? { groundDepartures: raw.groundDepartures } : {}),
    ...(raw.pflMode === 'realistic' || raw.pflMode === 'high_tempo' || raw.pflMode === 'off' ? { pflMode: raw.pflMode } : {}),
    ...(raw.arrivalWaves === 'realistic' || raw.arrivalWaves === 'surge' || raw.arrivalWaves === 'off' ? { arrivalWaves: raw.arrivalWaves } : {}),
    ...(formShare > 0 ? { formationShare: formShare } : {}),
    ...(policy ? { policy } : {}),
  };
}

/** Copies or deletes the 7 optional policy override fields onto a live `setup` object in-place. */
export function applyPolicySetupFields(setup, sourceSetup) {
  for (let i = 0; i < POLICY_SETUP_FIELDS.length; i++) {
    const { key, kind } = POLICY_SETUP_FIELDS[i];
    const v = sourceSetup?.[key];
    const valid = kind === 'finite'
      ? Number.isFinite(v)
      : kind === 'int'
        ? Number.isInteger(v)
        : typeof v === 'string';
    if (valid) setup[key] = v;
    else delete setup[key];
  }
}

/**
 * Canonical operational dimensions that partition cells and CRN-paired comparisons across
 * `hotspot-aggregate.js` (`aggregateStudyMatrix`, `byTempPaired`) and `hotspot-worker.js`
 * (`summarizeDatasetMeta`, `computeDeltaSlice`).
 */
export const SCENARIO_OPS_DIMENSIONS = Object.freeze([
  'tempTag',
  'pilotProfile',
  'annexJRadio',
  'vhfClearanceQueue',
  'pflMode',
  'groundDepartures',
  'arrivalWaves',
  'formationShare',
]);

/** Extracts canonical normalized operational dimension values from a scenario object. */
export function extractScenarioOpsValues(sc) {
  const vhf = Boolean(sc?.vhfClearanceQueue);
  return {
    tempTag: normalizeTempTag(sc?.tempTag, sc?.fieldTempC),
    pilotProfile: typeof sc?.pilotProfile === 'string' && sc.pilotProfile ? sc.pilotProfile : 'ideal',
    annexJRadio: Boolean(sc?.annexJRadio || vhf) ? 1 : 0,
    vhfClearanceQueue: vhf ? 1 : 0,
    pflMode: normalizePflMode(sc?.pflMode),
    groundDepartures: sc?.groundDepartures ? 1 : 0,
    arrivalWaves: normalizeArrivalWaves(sc?.arrivalWaves),
    formationShare: normalizeFormationShare(sc?.formationShare),
  };
}

/**
 * Builds the canonical operational-dimension suffix for CRN pairing / cell keys.
 * Supports excluding a contrast dimension (e.g. `['pilotProfile']` or `['tempTag']`) or
 * applying a shared-overlap mask for cross-run `design_b_minus_a` pairing.
 */
export function scenarioOpsKey(sc, { exclude = null, mask = null } = {}) {
  const vals = extractScenarioOpsValues(sc);
  const parts = [];
  for (let i = 0; i < SCENARIO_OPS_DIMENSIONS.length; i++) {
    const dim = SCENARIO_OPS_DIMENSIONS[i];
    if (exclude && exclude.includes(dim)) continue;
    if (mask) parts.push(mask[dim] ? String(vals[dim]) : '');
    else parts.push(String(vals[dim]));
  }
  return parts.join('_');
}

/** Computes which operational dimensions overlap between two scenario lists (for cross-run CRN pairing). */
export function computeSharedOpsMask(listA, listB) {
  const setsA = {};
  const setsB = {};
  for (let i = 0; i < SCENARIO_OPS_DIMENSIONS.length; i++) {
    const dim = SCENARIO_OPS_DIMENSIONS[i];
    setsA[dim] = new Set();
    setsB[dim] = new Set();
  }
  for (let i = 0; i < listA.length; i++) {
    const vals = extractScenarioOpsValues(listA[i]);
    for (let d = 0; d < SCENARIO_OPS_DIMENSIONS.length; d++) {
      const dim = SCENARIO_OPS_DIMENSIONS[d];
      setsA[dim].add(vals[dim]);
    }
  }
  for (let i = 0; i < listB.length; i++) {
    const vals = extractScenarioOpsValues(listB[i]);
    for (let d = 0; d < SCENARIO_OPS_DIMENSIONS.length; d++) {
      const dim = SCENARIO_OPS_DIMENSIONS[d];
      setsB[dim].add(vals[dim]);
    }
  }
  const mask = {};
  for (let i = 0; i < SCENARIO_OPS_DIMENSIONS.length; i++) {
    const dim = SCENARIO_OPS_DIMENSIONS[i];
    let overlap = false;
    for (const v of setsA[dim]) {
      if (setsB[dim].has(v)) {
        overlap = true;
        break;
      }
    }
    mask[dim] = overlap;
  }
  return mask;
}

/**
 * Extracts the common operational/replay flags from a normalized scenario for replay examples,
 * slim UI scenario snapshots, and cluster enrichment (`hotspot-aggregate.js` & `hotspot-worker.js`).
 */
export function extractScenarioReplayOpsFlags(sc, { omitDefaults = false } = {}) {
  const vhf = Boolean(sc?.vhfClearanceQueue);
  const annexJ = Boolean(sc?.annexJRadio || vhf);
  const gdep = Boolean(sc?.groundDepartures);
  const pflMode = normalizePflMode(sc?.pflMode);
  const arrivalWaves = normalizeArrivalWaves(sc?.arrivalWaves);
  const formationShare = normalizeFormationShare(sc?.formationShare);
  const policy = normalizeOptionalPolicy(sc?.policy);
  const base = {
    pilotProfile: sc?.pilotProfile ?? 'ideal',
    flyingDeviations: Boolean(sc?.flyingDeviations),
    oodaPerception: Boolean(sc?.oodaPerception),
    annexJRadio: annexJ,
    vhfClearanceQueue: vhf,
    groundDepartures: gdep,
    ...(Number.isFinite(sc?.pilotSeed) ? { pilotSeed: sc.pilotSeed } : {}),
    ...(sc?.pilotParamVersion ? { pilotParamVersion: sc.pilotParamVersion } : {}),
  };
  if (omitDefaults) {
    return {
      ...base,
      ...(pflMode !== 'off' ? { pflMode } : {}),
      ...(arrivalWaves !== 'off' ? { arrivalWaves } : {}),
      ...(formationShare > 0 ? { formationShare } : {}),
      ...(policy ? { policy } : {}),
    };
  }
  return {
    ...base,
    arrivalWaves,
    formationShare,
    pflMode,
    ...(policy ? { policy } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shared KPI Whitelists, UI Definitions & Operational KPI Accumulator
// ---------------------------------------------------------------------------

/** Paired study-matrix KPI metric keys (`hotspot-aggregate.js`). */
export const STUDY_PAIR_METRICS = Object.freeze([
  'nmacCriticalPerHr',
  'nmacPerHr',
  'towerHitlPerHr',
  'pilotAbortPerHr',
  'routineSmmPerHr',
  'routineSpacingPerHr',
  'routineRunwayBusyPerHr',
  'collisionsPerHr',
  'landingsPerHr',
]);

/** Delta comparison KPI metric keys (`hotspot-worker.js`). */
export const DELTA_KPI_KEYS = Object.freeze([
  'nmacPerHr',
  'nmacCriticalPerHr',
  'towerHitlPerHr',
  'pilotAbortPerHr',
  'routineSmmPerHr',
  'landingsPerHr',
  'activePerHr',
  'collisionsPerHr',
]);

/** Pattern Zone options (A3-10). */
export const PATTERN_ZONES = Object.freeze([
  Object.freeze({ id: 'all', label: 'All' }),
  Object.freeze({ id: 'inner', label: 'Inner Circuit' }),
  Object.freeze({ id: 'outer', label: 'Outer / Rejoin' }),
]);

/** One-click Delta comparison presets shared across worker metadata & Hot-Spot Inspector UI. */
export const DELTA_PRESETS = Object.freeze([
  Object.freeze({
    id: 'tower_on_minus_off',
    aliases: Object.freeze(['towerOnMinusOff', 'tower_on_off', 'tower']),
    label: 'Tower ON \u2212 OFF',
    contrastFacet: 'towerMode',
    missingTip: 'Dataset needs both Tower ON and Tower OFF runs.',
  }),
  Object.freeze({
    id: 'rxw_minus_hw',
    aliases: Object.freeze(['rxwMinusHw', 'rxw_hw']),
    label: 'RXW \u2212 HW',
    contrastFacet: 'wind',
    missingTip: 'Dataset needs both 019\u00b0M/25 RXW and 289\u00b0M/10 HW runs.',
  }),
  Object.freeze({
    id: 'lxw_minus_hw',
    aliases: Object.freeze(['lxwMinusHw', 'lxw_hw']),
    label: 'LXW \u2212 HW',
    contrastFacet: 'wind',
    missingTip: 'Dataset needs both 199\u00b0M/25 LXW and 289\u00b0M/10 HW runs.',
  }),
  Object.freeze({
    id: 'error_on_minus_off',
    aliases: Object.freeze(['errorOnMinusOff', 'student_minus_none', 'error']),
    label: 'Error ON \u2212 OFF',
    contrastFacet: 'errorProfile',
    missingTip: 'Dataset needs both Procedural and Student Error runs.',
  }),
  Object.freeze({
    id: 'mixed_minus_honly',
    aliases: Object.freeze(['mixed_minus_harvard_only', 'mixedMinusHarvardOnly', 'mixed_honly']),
    label: 'Mixed \u2212 H-Only',
    contrastFacet: 'fleetMix',
    missingTip: 'Dataset needs both Mixed (G > 0) and Harvards-Only (0G) runs.',
  }),
  Object.freeze({
    id: 'design_b_minus_a',
    aliases: Object.freeze(['shelf_b_minus_a', 'designBMinusA', 'b_minus_a', 'pinned']),
    label: 'Shelf B \u2212 A',
    contrastFacet: null,
    missingTip: 'Load two runs on the Shelf and select [A] and [B] to compare B \u2212 A.',
  }),
]);

/** Fleet-Mix Matrix selectable rate metrics. */
export const MATRIX_METRICS = Object.freeze([
  Object.freeze({ id: 'nmac', label: 'NMAC/Crit', keys: Object.freeze(['nmacCriticalPerHr', 'redPerHr', 'nmacPerHr']), accent: '#ef4444' }),
  Object.freeze({ id: 'nmac_strict', label: 'Strict NMAC', keys: Object.freeze(['nmacPerHr']), accent: '#f43f5e' }),
  Object.freeze({ id: 'hitl', label: 'HITL', keys: Object.freeze(['towerHitlPerHr', 'hitlPerHr']), accent: '#a78bfa' }),
  Object.freeze({ id: 'aborts', label: 'Breakouts', keys: Object.freeze(['abortPerHr', 'pilotAbortPerHr', 'abortsPerHr']), accent: '#f59e0b' }),
  Object.freeze({ id: 'routine', label: 'Routine', keys: Object.freeze(['routinePerHr', 'routineSmmPerHr']), accent: '#34d399' }),
  Object.freeze({ id: 'landings', label: 'Ldg/hr', keys: Object.freeze(['landingsPerHr']), accent: '#38bdf8' }),
]);

/** Right-Inspector tab definitions (5 tabs). */
export const INSPECTOR_TABS = Object.freeze([
  Object.freeze({ id: 'runs', label: 'Runs' }),
  Object.freeze({ id: 'topn', label: 'Top-N' }),
  Object.freeze({ id: 'delta', label: 'Delta' }),
  Object.freeze({ id: 'vertical', label: 'Vert' }),
  Object.freeze({ id: 'matrix', label: 'Matrix' }),
]);

/** Replay HUD pill camera switchers. */
export const REPLAY_VIEWS = Object.freeze([
  Object.freeze({ id: '2d', label: '2D' }),
  Object.freeze({ id: '3d-chase', label: '3D Chase' }),
  Object.freeze({ id: '3d-tower', label: 'Tower' }),
  Object.freeze({ id: '3d-cockpit', label: 'Cockpit' }),
]);

/** Stratified 40/40/20 operating regime cycle for browser sweeps (matches Rev 3 MC_REGIMES weights). */
export const SWEEP_REGIME_CYCLE = Object.freeze([
  'standard_ohb',
  'mixed_si_closed',
  'standard_ohb',
  'mixed_si_closed',
  'rejoin_surge',
]);

/** On-demand Clean Baseline preset (TR-236, updated to V2.680 300-hr hw_10; excluded from SW precache -> 0 kB initial load). */
export const CLEAN_BASELINE_PRESET = Object.freeze({
  url: './data/traffic-hotspots/study_v2680_10h10g_hw10_300h.hotspot.json.gz',
  fileName: 'study_v2680_10h10g_hw10_300h.hotspot.json.gz',
  label: 'Clean Baseline (V2.680 \u00b7 10H\u00d710G \u00b7 HW 300 hr)',
});

/**
 * Creates a fresh zeroed accumulator for Pilot OODA, CH 3 VHF Radio/Queue, PFL, Hold-Short Alpha,
 * Arrival Waves, and 2-Ship Formation KPIs (single source of truth across `querySliceData`,
 * `buildDeltaSide`, and `computeDatasetHeadlineSummary` in `hotspot-worker.js`).
 */
export function createOpsKpiAccumulator() {
  return {
    unstableGoAroundsTotal: 0,
    altRmsSqWeighted: 0,
    altRmsWeight: 0,
    perchSpreadSqWeighted: 0,
    perchSpreadWeight: 0,
    commsBusyWeighted: 0,
    steppedOnTotal: 0,
    scTowerCallsTotal: 0,
    scClosedExtendsTotal: 0,
    scClosedUnablesTotal: 0,
    scQueueWaitSumSec: 0,
    scQueueWaitCount: 0,
    scMaxQueueWaitSec: 0,
    scUnseqFlyThroughsTotal: 0,
    scUnclearedGoAroundsTotal: 0,
    scPflDelaysTotal: 0,
    pflCountTotal: 0,
    pflLandedTotal: 0,
    pflGoAroundTotal: 0,
    pflEjectedTotal: 0,
    groundDepartureCountTotal: 0,
    holdShortWaitSumTotal: 0,
    holdShortWaitSamplesTotal: 0,
    holdShortMaxWaitMax: 0,
    lineUpWaitCountTotal: 0,
    waveCountTotal: 0,
    waveAircraftCountTotal: 0,
    formationPairCountTotal: 0,
    ohbStreamCountTotal: 0,
    gulapCountTotal: 0,
    gulapClosedCountTotal: 0,
    siWingLandCountTotal: 0,
    evTowerCallsCount: 0,
    evClosedExtendsCount: 0,
    evClosedUnablesCount: 0,
    evUnseqFlyThroughsCount: 0,
    evUnclearedGoAroundsCount: 0,
  };
}

/** Accumulates one normalized scenario's operational KPIs into `acc`. */
export function accumulateScenarioOpsKpis(acc, sc) {
  acc.unstableGoAroundsTotal += sc.unstableGoArounds ?? 0;
  const rmsW = sc.durationHours > 0 ? sc.durationHours : 1;
  if ((sc.altRmsFt ?? 0) > 0) {
    acc.altRmsSqWeighted += rmsW * sc.altRmsFt * sc.altRmsFt;
    acc.altRmsWeight += rmsW;
  }
  if ((sc.perchSpreadFt ?? 0) > 0) {
    acc.perchSpreadSqWeighted += rmsW * sc.perchSpreadFt * sc.perchSpreadFt;
    acc.perchSpreadWeight += rmsW;
  }
  acc.commsBusyWeighted += (sc.commsBusyPct ?? 0) * sc.durationHours;
  acc.steppedOnTotal += sc.steppedOnCount ?? 0;
  acc.scTowerCallsTotal += sc.towerTrafficCalls ?? 0;
  acc.scClosedExtendsTotal += sc.closedExtends ?? 0;
  acc.scClosedUnablesTotal += sc.closedUnables ?? 0;
  acc.scQueueWaitSumSec += sc.queueWaitSumSec ?? 0;
  acc.scQueueWaitCount += sc.queueWaitCount ?? 0;
  acc.scMaxQueueWaitSec = Math.max(acc.scMaxQueueWaitSec, sc.maxQueueWaitSec ?? 0);
  acc.scUnseqFlyThroughsTotal += sc.unseqFlyThroughs ?? 0;
  acc.scUnclearedGoAroundsTotal += sc.unclearedGoArounds ?? 0;
  acc.scPflDelaysTotal += sc.pflDelays ?? 0;
  acc.pflCountTotal += sc.pflCount ?? 0;
  acc.pflLandedTotal += sc.pflLanded ?? 0;
  acc.pflGoAroundTotal += sc.pflGoAround ?? 0;
  acc.pflEjectedTotal += sc.pflEjected ?? 0;
  acc.groundDepartureCountTotal += sc.groundDepartureCount ?? 0;
  acc.holdShortWaitSumTotal += sc.holdShortWaitSumSec ?? 0;
  acc.holdShortWaitSamplesTotal += sc.holdShortWaitSamples ?? 0;
  acc.holdShortMaxWaitMax = Math.max(acc.holdShortMaxWaitMax, sc.holdShortMaxWaitSec ?? 0);
  acc.lineUpWaitCountTotal += sc.lineUpWaitCount ?? 0;
  acc.waveCountTotal += sc.waveCount ?? 0;
  acc.waveAircraftCountTotal += sc.waveAircraftCount ?? 0;
  acc.formationPairCountTotal += sc.formationPairCount ?? 0;
  acc.ohbStreamCountTotal += sc.ohbStreamCount ?? 0;
  acc.gulapCountTotal += sc.gulapCount ?? 0;
  acc.gulapClosedCountTotal += sc.gulapClosedCount ?? 0;
  acc.siWingLandCountTotal += sc.siWingLandCount ?? 0;
}

/** Accumulates event-level CH 3 / Tower HITL counters into `acc`. */
export function accumulateEventOpsKpis(acc, ev) {
  const hks = Array.isArray(ev.towerHitlKinds) ? ev.towerHitlKinds : null;
  if (ev.primaryKind === 'tower_traffic_call' || (hks && hks.includes('tower_traffic_call'))) {
    acc.evTowerCallsCount++;
  }
  if (ev.primaryKind === 'tower_closed_extend' || (hks && hks.includes('tower_closed_extend'))) {
    acc.evClosedExtendsCount++;
  }
  if (ev.primaryKind === 'tower_closed_unable' || (hks && hks.includes('tower_closed_unable'))) {
    acc.evClosedUnablesCount++;
  }
  if (ev.primaryKind === 'vhf_unseq_fly_through') acc.evUnseqFlyThroughsCount++;
  if (ev.primaryKind === 'vhf_uncleared_go_around') acc.evUnclearedGoAroundsCount++;
}

/** Finalizes the 35 operational KPI summary fields from `acc` and `hours`. */
export function finalizeOpsKpis(acc, hours) {
  const rate = (cnt) => (hours > 0 ? r3(cnt / hours) : 0);
  const towerCalls = Math.max(acc.scTowerCallsTotal, acc.evTowerCallsCount);
  const closedExtends = Math.max(acc.scClosedExtendsTotal, acc.evClosedExtendsCount);
  const closedUnables = Math.max(acc.scClosedUnablesTotal, acc.evClosedUnablesCount);
  const unseqFlyThroughs = Math.max(acc.scUnseqFlyThroughsTotal, acc.evUnseqFlyThroughsCount);
  const unclearedGoArounds = Math.max(acc.scUnclearedGoAroundsTotal, acc.evUnclearedGoAroundsCount);
  return {
    unstableGoAroundsPerHr: rate(acc.unstableGoAroundsTotal),
    altRmsFt: acc.altRmsWeight > 0 ? r1(Math.sqrt(acc.altRmsSqWeighted / acc.altRmsWeight)) : 0,
    perchSpreadFt: acc.perchSpreadWeight > 0 ? r1(Math.sqrt(acc.perchSpreadSqWeighted / acc.perchSpreadWeight)) : 0,
    commsBusyPct: hours > 0 ? r1(acc.commsBusyWeighted / hours) : 0,
    steppedOnPerHr: rate(acc.steppedOnTotal),
    towerTrafficCallsPerHr: rate(towerCalls),
    closedExtendsPerHr: rate(closedExtends),
    closedUnablesPerHr: rate(closedUnables),
    meanQueueWaitSec: acc.scQueueWaitCount > 0 ? r2(acc.scQueueWaitSumSec / acc.scQueueWaitCount) : 0,
    maxQueueWaitSec: r2(acc.scMaxQueueWaitSec),
    unseqFlyThroughs,
    unclearedGoArounds,
    pflDelays: acc.scPflDelaysTotal,
    unseqFlyThroughsPerHr: rate(unseqFlyThroughs),
    unclearedGoAroundsPerHr: rate(unclearedGoArounds),
    pflDelaysPerHr: rate(acc.scPflDelaysTotal),
    pflCount: acc.pflCountTotal,
    pflLanded: acc.pflLandedTotal,
    pflGoAround: acc.pflGoAroundTotal,
    pflEjected: acc.pflEjectedTotal,
    pflPerHr: rate(acc.pflCountTotal),
    groundDepartureCount: acc.groundDepartureCountTotal,
    groundDeparturesPerHr: rate(acc.groundDepartureCountTotal),
    holdShortMeanWaitSec: acc.holdShortWaitSamplesTotal > 0 ? r2(acc.holdShortWaitSumTotal / acc.holdShortWaitSamplesTotal) : 0,
    holdShortMaxWaitSec: r2(acc.holdShortMaxWaitMax),
    lineUpWaitCount: acc.lineUpWaitCountTotal,
    waveCount: acc.waveCountTotal,
    waveAircraftCount: acc.waveAircraftCountTotal,
    wavesPerHr: rate(acc.waveCountTotal),
    formationPairCount: acc.formationPairCountTotal,
    ohbStreamCount: acc.ohbStreamCountTotal,
    gulapCount: acc.gulapCountTotal,
    gulapClosedCount: acc.gulapClosedCountTotal,
    siWingLandCount: acc.siWingLandCountTotal,
    formationPairsPerHr: rate(acc.formationPairCountTotal),
  };
}

/** Fallback Phase C operational KPI rollup from `summary.byTrack` values (for legacy datasets missing `summary.phaseC`). */
export function summarizePhaseCFromTracks(trackSummaries) {
  let hrs = 0, gd = 0, gSum = 0, gSamples = 0, gMax = 0, luaw = 0;
  let wv = 0, wvAc = 0, fp = 0, commsW = 0, pflC = 0;
  for (const s of trackSummaries) {
    const sh = s?.hours ?? 0;
    hrs += sh;
    if (s?.groundStats) {
      gd += s.groundStats.groundDepartureCount ?? 0;
      gSum += s.groundStats.holdShortWaitSumSec ?? 0;
      gSamples += s.groundStats.holdShortWaitSamples ?? 0;
      gMax = Math.max(gMax, s.groundStats.holdShortMaxWaitSec ?? 0);
      luaw += s.groundStats.lineUpWaitCount ?? 0;
    }
    if (s?.waveStats) {
      wv += s.waveStats.waveCount ?? 0;
      wvAc += s.waveStats.waveAircraftCount ?? 0;
    }
    if (s?.formationStats) {
      fp += s.formationStats.formationPairCount ?? 0;
    }
    if (s?.pilotComms?.commsBusyPct > 0 && sh > 0) commsW += s.pilotComms.commsBusyPct * sh;
    if (s?.pflStats) pflC += s.pflStats.pflCount ?? 0;
  }
  return {
    hours: hrs,
    groundDepartureCount: gd,
    groundDeparturesPerHr: hrs > 0 ? gd / hrs : 0,
    holdShortMeanWaitSec: gSamples > 0 ? gSum / gSamples : 0,
    holdShortMaxWaitSec: gMax,
    lineUpWaitCount: luaw,
    waveCount: wv,
    waveAircraftCount: wvAc,
    wavesPerHr: hrs > 0 ? wv / hrs : 0,
    formationPairCount: fp,
    formationPairsPerHr: hrs > 0 ? fp / hrs : 0,
    commsBusyPct: hrs > 0 ? commsW / hrs : 0,
    pflCount: pflC,
    pflPerHr: hrs > 0 ? pflC / hrs : 0,
  };
}
