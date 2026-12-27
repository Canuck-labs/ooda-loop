// Dedicated browser ES-module Web Worker & pure analysis engine for the Traffic Hot-Spot Workspace (PR B, Rev 3).
// Reuses the shared pure flight & statistics core (`monte-carlo.js`, `hotspot-log.js`, `hotspot-aggregate.js`, `airfield.js`,
// `weather.js`) with zero duplicate flight math. Also exports its pure processing functions so Node verification runs
// the exact same code.

import {
  runMonteCarloScenario,
  runMonteCarloUntil,
  captureScenarioReplaySnapshots,
  buildSingleScenarioSpec,
  MC_DEFAULTS,
  MC_STUDY_WINDS,
  MC_ERROR_PROFILES,
  normalizeFormationShare,
  SYNTHETIC_ACTOR_IDS,
} from './monte-carlo.js';
import {
  buildReplaySpec,
  computeReplayWindow,
  replaySnapshotKey,
  serializeSnapshotForJson,
} from './hotspot-replay.js';
import { pairClassOf } from './hotspot-log.js';
import {
  toRunway29LFrame,
  poissonRateCI95,
  pairedDiffCI95,
  computeKde2D,
  computeVerticalProfile,
  clusterHotSpots3D,
  aggregateCampaign,
} from './hotspot-aggregate.js';
import {
  HOTSPOT_SCHEMA_VERSION,
  FULL_GRID_SPEC,
  ZOOM_GRID_SPEC,
  ALTITUDE_BANDS,
  MAX_SHELF_RUNS,
  HOTSPOT_LIMITS,
  FORBIDDEN_KEYS,
  hasForbiddenOwnKey,
  TIER_NAMES,
  ACTIVE_2A_KINDS,
  ROUTINE_SPACING_KINDS,
  VALID_PAIR_CLASSES,
  PAIR_SORT_ORDER,
  PILOT_PROFILE_SORT_ORDER,
  TEMP_TAG_SORT_ORDER,
  PFL_MODES,
  ARRIVAL_WAVE_MODES,
  WIND_SORT_ORDER,
  DELTA_KPI_KEYS,
  tCrit95,
  normalizePflMode,
  normalizeArrivalWaves,
  normalizeTempTag,
  normalizeOptionalPolicy,
  resolveTowerModeFromScenario,
  isScenarioErrorOn,
  isOuterZoneEvent,
  isGreenEvent,
  isYellowEvent,
  isPurpleEvent,
  isRedEvent,
  matchesActiveOoda,
  scenarioOpsKey,
  computeSharedOpsMask,
  extractScenarioReplayOpsFlags,
  createOpsKpiAccumulator,
  accumulateScenarioOpsKpis,
  accumulateEventOpsKpis,
  finalizeOpsKpis,
} from './hotspot-schema.js';
import { magneticToTrue, trueToMagnetic } from './airfield.js';
import { STANDARD_FIELD_TEMP_C } from './weather.js';
import { PILOT_PROFILES, PILOT_PARAM_VERSION, isPilotProfileActive } from './pilot-profiles.js';

export { MAX_SHELF_RUNS, HOTSPOT_LIMITS, isScenarioErrorOn, isOuterZoneEvent };

const HAS_OWN = Object.prototype.hasOwnProperty;

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const cleanStr = (v, fallback = '', maxLen = 200) => {
  if (typeof v !== 'string') return fallback;
  const s = v.trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
};
const finiteOr = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const finiteIntOr = (v, fallback) => (typeof v === 'number' && Number.isInteger(v) ? v : fallback);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Recursively asserts that an untrusted JSON tree contains no prototype-pollution property names. */
function assertNoForbiddenKeys(root, { skipRootKeys = null, maxNodes = 2_500_000 } = {}) {
  if (!root || typeof root !== 'object') return;
  const stack = [{ val: root, isRoot: true }];
  let visited = 0;
  while (stack.length > 0) {
    const { val, isRoot } = stack.pop();
    if (!val || typeof val !== 'object') continue;
    visited++;
    if (visited > maxNodes) {
      throw new Error('Rejected file: JSON structure is too deeply or broadly nested to validate safely.');
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const item = val[i];
        if (item && typeof item === 'object') stack.push({ val: item, isRoot: false });
      }
      continue;
    }
    if (hasForbiddenOwnKey(val)) {
      throw new Error('Rejected file: contains forbidden property name ("__proto__", "constructor", or "prototype").');
    }
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (isRoot && skipRootKeys && skipRootKeys.has(k)) continue;
      if (k === 'valuesQ16' && Array.isArray(val[k])) {
        // Large quantized KDE grids are pure numeric arrays; verify none are objects without pushing onto stack.
        const q = val[k];
        for (let j = 0; j < q.length; j++) {
          if (q[j] && typeof q[j] === 'object') {
            throw new Error('Rejected file: malformed grid payload.');
          }
        }
        continue;
      }
      const child = val[k];
      if (child && typeof child === 'object') stack.push({ val: child, isRoot: false });
    }
  }
}

/** Safely clones a small untrusted plain object/array tree (e.g. custom Grob/Harvard pattern design), stripping unsafe keys. */
function sanitizePlainTree(val, depth = 0) {
  if (depth > 8 || val === null || val === undefined) return null;
  const t = typeof val;
  if (t === 'number') return Number.isFinite(val) ? val : null;
  if (t === 'boolean') return val;
  if (t === 'string') return val.length > 500 ? val.slice(0, 500) : val;
  if (Array.isArray(val)) {
    const lim = Math.min(val.length, 500);
    const out = new Array(lim);
    for (let i = 0; i < lim; i++) out[i] = sanitizePlainTree(val[i], depth + 1);
    return out;
  }
  if (t === 'object') {
    if (hasForbiddenOwnKey(val)) {
      throw new Error('Rejected file: contains forbidden property name ("__proto__", "constructor", or "prototype").');
    }
    const out = {};
    const keys = Object.keys(val);
    const lim = Math.min(keys.length, 200);
    for (let i = 0; i < lim; i++) {
      const k = keys[i];
      if (FORBIDDEN_KEYS.includes(k)) continue;
      out[k] = sanitizePlainTree(val[k], depth + 1);
    }
    return out;
  }
  return null;
}

/**
 * Decodes an untrusted `.hotspot.json` or `.hotspot.json.gz` ArrayBuffer/Uint8Array safely with gzip-bomb protection.
 * Uses browser-native `DecompressionStream('gzip')` when gzip magic bytes (`0x1f 0x8b`) or `.gz` filename suffix are present.
 */
export async function parseMaybeGzipBuffer(buffer, fileName = '') {
  let bytes;
  if (buffer instanceof Uint8Array) {
    bytes = buffer;
  } else if (ArrayBuffer.isView(buffer)) {
    bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } else if (buffer instanceof ArrayBuffer) {
    bytes = new Uint8Array(buffer);
  } else {
    throw new Error('Could not read file: expected binary buffer data.');
  }

  if (bytes.byteLength === 0) {
    throw new Error('The selected file is empty.');
  }
  if (bytes.byteLength > HOTSPOT_LIMITS.maxInputBytes) {
    const limMb = Math.round(HOTSPOT_LIMITS.maxInputBytes / (1024 * 1024));
    throw new Error(`The selected file is too large (exceeds the ${limMb} MB safety limit).`);
  }

  const hasGzipMagic = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const hasGzSuffix = typeof fileName === 'string' && /\.gz$/i.test(fileName.trim());
  const isGzip = hasGzipMagic || hasGzSuffix;

  let jsonText;
  if (isGzip) {
    if (typeof DecompressionStream !== 'function' || typeof ReadableStream !== 'function') {
      throw new Error(
        'This browser cannot open .gz files directly (DecompressionStream is unavailable). Please unzip the file to .hotspot.json and load it again.',
      );
    }
    const FEED_CHUNK = 1024 * 1024;
    let feedOffset = 0;
    const sourceStream = new ReadableStream({
      pull(controller) {
        if (feedOffset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(bytes.byteLength, feedOffset + FEED_CHUNK);
        controller.enqueue(bytes.subarray(feedOffset, end));
        feedOffset = end;
      },
    });
    const ds = new DecompressionStream('gzip');
    const reader = sourceStream.pipeThrough(ds).getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const parts = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > HOTSPOT_LIMITS.maxDecompressedBytes) {
          await reader.cancel('Decompressed size limit exceeded').catch(() => {});
          const limMb = Math.round(HOTSPOT_LIMITS.maxDecompressedBytes / (1024 * 1024));
          throw new Error(`Decompressed file exceeds the ${limMb} MB safety limit and was aborted.`);
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
    } catch (err) {
      await reader.cancel().catch(() => {});
      if (err instanceof Error && err.message.includes('safety limit')) throw err;
      const label = fileName ? ` (${cleanStr(fileName, '', 120)})` : '';
      throw new Error(`Could not decompress gzip file${label}: the file appears corrupt or is not valid gzip data.`);
    }
    jsonText = parts.join('');
  } else {
    try {
      jsonText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('Could not decode file as UTF-8 text. If this is a compressed file, rename it to end in .gz.');
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Could not parse JSON file: ${err?.message ?? 'malformed JSON'}.`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Invalid hot-spot file: expected a JSON object at the root.');
  }
  return parsed;
}

/** Derives canonical errorProfile ('none' | 'student' | string) from a raw scenario object. */
function resolveErrorProfile(rawSc, track) {
  const ep = cleanStr(rawSc.errorProfile, '', 64);
  if (ep) return ep;
  if (track === 'study_error_tower_on' || track === 'study_error_tower_off') return 'student';
  if (track.startsWith('err_') && track !== 'err_0pct') return track;
  return 'none';
}

/**
 * Validates and normalizes an untrusted v1, v2, or Rev 3 `.hotspot.json` object into clean plain objects.
 * Never trusts raw properties, rejects prototype-pollution keys, caps scenario/event counts, and drops invalid coords.
 */
export function validateAndNormalizeDataset(raw, fileName = '') {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid hot-spot dataset: expected a JSON object at the root.');
  }
  assertNoForbiddenKeys(raw, { skipRootKeys: new Set(['scenarios', 'events']) });

  if (!Array.isArray(raw.scenarios) || !Array.isArray(raw.events)) {
    throw new Error('Invalid hot-spot dataset: missing required "scenarios" and "events" arrays.');
  }
  if (raw.scenarios.length > HOTSPOT_LIMITS.maxScenarios) {
    throw new Error(`Hot-spot dataset has ${raw.scenarios.length} scenarios (exceeds ${HOTSPOT_LIMITS.maxScenarios.toLocaleString('en-US')} limit).`);
  }
  if (raw.events.length > HOTSPOT_LIMITS.maxEvents) {
    throw new Error(`Hot-spot dataset has ${raw.events.length} events (exceeds ${HOTSPOT_LIMITS.maxEvents.toLocaleString('en-US')} limit).`);
  }

  const schemaVersion = finiteIntOr(raw.schemaVersion, HOTSPOT_SCHEMA_VERSION);
  const generatedAt = cleanStr(raw.generatedAt, '', 64) || null;
  const rawMeta = isPlainObject(raw.meta) ? raw.meta : {};
  const designLabel = cleanStr(rawMeta.designLabel, '', 120) || cleanStr(raw.designLabel, '', 120) || 'campaign';
  const astraDesign = isPlainObject(rawMeta.astraDesign)
    ? sanitizePlainTree(rawMeta.astraDesign)
    : (isPlainObject(raw.astraDesign) ? sanitizePlainTree(raw.astraDesign) : null);
  const harvardDesign = isPlainObject(rawMeta.harvardDesign)
    ? sanitizePlainTree(rawMeta.harvardDesign)
    : (isPlainObject(raw.harvardDesign) ? sanitizePlainTree(raw.harvardDesign) : null);
  const rawMetaPolicy = isPlainObject(rawMeta.policy)
    ? rawMeta.policy
    : (isPlainObject(raw.policy) ? raw.policy : null);
  if (rawMetaPolicy && hasForbiddenOwnKey(rawMetaPolicy)) {
    throw new Error('Rejected file: policy contains forbidden property name ("__proto__", "constructor", or "prototype").');
  }
  const metaPolicy = normalizeOptionalPolicy(rawMetaPolicy);

  const scenarios = [];
  const oldSIdxToNew = new Map();
  for (let i = 0; i < raw.scenarios.length; i++) {
    const rs = raw.scenarios[i];
    if (!isPlainObject(rs)) continue;
    if (hasForbiddenOwnKey(rs)) {
      throw new Error('Rejected file: scenario contains forbidden property name ("__proto__", "constructor", or "prototype").');
    }
    const newIdx = scenarios.length;
    const oldSIdx = finiteIntOr(rs.sIdx, i);
    oldSIdxToNew.set(oldSIdx, newIdx);
    if (!oldSIdxToNew.has(i)) oldSIdxToNew.set(i, newIdx);

    const track = cleanStr(rs.track, 'unknown', 64) || 'unknown';
    const preset = cleanStr(rs.preset, 'legacy', 64) || 'legacy';
    const towerMode = resolveTowerModeFromScenario(rs, track);
    const proceduresOnly = typeof rs.proceduresOnly === 'boolean' ? rs.proceduresOnly : towerMode === 'off';
    const errorProfile = resolveErrorProfile(rs, track);
    const errBase = HAS_OWN.call(MC_ERROR_PROFILES, errorProfile) ? MC_ERROR_PROFILES[errorProfile] : MC_ERROR_PROFILES.none;

    const harvards = clamp(Math.round(finiteOr(rs.harvards, 0)), 0, 100);
    const grobs = clamp(Math.round(finiteOr(rs.grobs, 0)), 0, 100);
    const fleetMixKey = `${harvards}H_${grobs}G`;
    const windBucket = cleanStr(rs.windBucket, 'custom', 64) || 'custom';
    const studyWind = HAS_OWN.call(MC_STUDY_WINDS, windBucket) ? MC_STUDY_WINDS[windBucket] : null;
    const rawMag = finiteOr(rs.windFromMagDeg, NaN);
    const rawTrue = finiteOr(rs.windFromDeg, NaN);
    const windFromMagDeg = Number.isFinite(rawMag)
      ? rawMag
      : (studyWind ? studyWind.windFromMagDeg : (Number.isFinite(rawTrue) ? trueToMagnetic(rawTrue) : 289));
    const windFromDeg = Number.isFinite(rawTrue)
      ? rawTrue
      : (studyWind ? studyWind.windFromDeg : magneticToTrue(windFromMagDeg));
    const windKt = clamp(finiteOr(rs.windKt, studyWind ? studyWind.windKt : 0), 0, 120);
    const fieldTempC = clamp(finiteOr(rs.fieldTempC, STANDARD_FIELD_TEMP_C), -60, 60);
    const tempTag = normalizeTempTag(cleanStr(rs.tempTag, '', 32), fieldTempC);
    const scDesignLabel = cleanStr(rs.designLabel, '', 120) || designLabel;

    const durationSec = Math.max(0, finiteOr(rs.durationSec, MC_DEFAULTS.durationSec));
    const warmupSec = Math.max(0, finiteOr(rs.warmupSec, MC_DEFAULTS.warmupSec));
    const durationHours = Math.max(0, finiteOr(rs.durationHours, durationSec / 3600));
    const ghPairExpHours = Math.max(0, finiteOr(rs.ghPairExpHours, finiteOr(rs.pairExposureHours, 0)));
    const hhPairExpHours = Math.max(0, finiteOr(rs.hhPairExpHours, 0));
    const ggPairExpHours = Math.max(0, finiteOr(rs.ggPairExpHours, 0));
    const allPairExpHours = Math.max(0, finiteOr(rs.allPairExpHours, ghPairExpHours + hhPairExpHours + ggPairExpHours));

    const touchAndGos = Math.max(0, Math.round(finiteOr(rs.touchAndGos, 0)));
    const fullStops = Math.max(0, Math.round(finiteOr(rs.fullStops, 0)));
    const totalLandings = Math.max(0, Math.round(finiteOr(rs.totalLandings, touchAndGos + fullStops)));
    const landingsPerHr = Math.max(
      0,
      finiteOr(rs.landingsPerHr, durationHours > 0 ? totalLandings / durationHours : 0),
    );
    const realizedH = Math.max(0, finiteOr(rs.realizedH, finiteOr(rs.avgHarvardsAirborne, harvards)));
    const realizedG = Math.max(0, finiteOr(rs.realizedG, finiteOr(rs.avgGrobsAirborne, grobs)));

    const repeatIdx = finiteIntOr(rs.repeatIdx, null);
    const hasExplicitSeed = typeof rs.seed === 'number' && Number.isFinite(rs.seed);
    const seed = finiteIntOr(rs.seed, finiteOr(rs.seed, newIdx + 1));
    const densityTier = cleanStr(rs.densityTier, '', 32)
      || ((harvards + grobs) <= 6 ? 'light' : (harvards + grobs) <= 12 ? 'typical' : 'peak');
    const regime = cleanStr(rs.regime, 'mixed_si_closed', 64) || 'mixed_si_closed';

    // Validate optional Pilot OODA profile & KPI sub-objects safely (FPO-S8 / the rule book untrusted input).
    const rawPilotProf = cleanStr(rs.pilotProfile, 'ideal', 32);
    const pilotProfile = HAS_OWN.call(PILOT_PROFILES, rawPilotProf) ? rawPilotProf : 'ideal';
    const pilotActive = isPilotProfileActive(pilotProfile);
    const flyingDeviations = pilotActive && Boolean(rs.flyingDeviations);
    const oodaPerception = pilotActive && Boolean(rs.oodaPerception);
    const vhfClearanceQueue = Boolean(rs.vhfClearanceQueue);
    const annexJRadio = Boolean(rs.annexJRadio) || vhfClearanceQueue;
    const groundDepartures = Boolean(rs.groundDepartures);
    const arrivalWaves = normalizeArrivalWaves(rs.arrivalWaves);
    const formationShare = normalizeFormationShare(rs.formationShare);
    const pilotSeed = typeof rs.pilotSeed === 'number' && Number.isFinite(rs.pilotSeed) ? rs.pilotSeed : null;
    const pilotParamVersion = pilotActive ? (cleanStr(rs.pilotParamVersion, PILOT_PARAM_VERSION, 16) || PILOT_PARAM_VERSION) : null;
    const pStats = isPlainObject(rs.pilotStats) ? rs.pilotStats : null;
    const rStats = isPlainObject(rs.radioStats) ? rs.radioStats : null;
    const pfStats = isPlainObject(rs.pflStats) ? rs.pflStats : null;
    const gStats = isPlainObject(rs.groundStats) ? rs.groundStats : null;
    const wStats = isPlainObject(rs.waveStats) ? rs.waveStats : null;
    const fStats = isPlainObject(rs.formationStats) ? rs.formationStats : null;
    if ((pStats && hasForbiddenOwnKey(pStats)) || (rStats && hasForbiddenOwnKey(rStats)) || (pfStats && hasForbiddenOwnKey(pfStats)) || (gStats && hasForbiddenOwnKey(gStats)) || (wStats && hasForbiddenOwnKey(wStats)) || (fStats && hasForbiddenOwnKey(fStats))) {
      throw new Error('Rejected file: scenario pilot/radio/pfl/ground/wave/formation stats contain forbidden property name.');
    }
    const pflMode = normalizePflMode(cleanStr(rs.pflMode, 'off', 32));
    const unstableGoArounds = Math.max(0, Math.round(finiteOr(pStats?.unstableGoArounds, finiteOr(rs.unstableGoArounds, 0))));
    const altRmsFt = clamp(finiteOr(pStats?.altRmsFt, finiteOr(rs.altRmsFt, 0)), 0, 5000);
    const perchSpreadFt = clamp(finiteOr(pStats?.perchSpreadFt, finiteOr(rs.perchSpreadFt, 0)), 0, 10000);
    const commsBusyPct = clamp(finiteOr(rStats?.commsBusyPct, finiteOr(rs.commsBusyPct, 0)), 0, 100);
    const callCount = Math.max(0, Math.round(finiteOr(rStats?.callCount, finiteOr(rs.callCount, 0))));
    const steppedOnCount = Math.max(0, Math.round(finiteOr(rStats?.steppedOnCount, finiteOr(rs.steppedOnCount, 0))));
    const towerTrafficCalls = Math.max(0, Math.round(finiteOr(rStats?.towerTrafficCalls, finiteOr(rs.towerTrafficCalls, 0))));
    const closedExtends = Math.max(0, Math.round(finiteOr(rStats?.closedExtends, finiteOr(rs.closedExtends, 0))));
    const closedUnables = Math.max(0, Math.round(finiteOr(rStats?.closedUnables, finiteOr(rs.closedUnables, 0))));
    const queueWaitSumSec = clamp(finiteOr(rStats?.queueWaitSumSec, finiteOr(rs.queueWaitSumSec, 0)), 0, 1e8);
    const queueWaitCount = Math.max(0, Math.round(finiteOr(rStats?.queueWaitCount, finiteOr(rs.queueWaitCount, 0))));
    const meanQueueWaitSec = clamp(finiteOr(rStats?.meanQueueWaitSec, finiteOr(rs.meanQueueWaitSec, queueWaitCount > 0 ? queueWaitSumSec / queueWaitCount : 0)), 0, 3600);
    const maxQueueWaitSec = clamp(finiteOr(rStats?.maxQueueWaitSec, finiteOr(rs.maxQueueWaitSec, 0)), 0, 3600);
    const unseqFlyThroughs = Math.max(0, Math.round(finiteOr(rStats?.unseqFlyThroughs, finiteOr(rs.unseqFlyThroughs, 0))));
    const unclearedGoArounds = Math.max(0, Math.round(finiteOr(rStats?.unclearedGoArounds, finiteOr(rs.unclearedGoArounds, 0))));
    const pflDelays = Math.max(0, Math.round(finiteOr(rStats?.pflDelays, finiteOr(rs.pflDelays, 0))));
    const pflCount = Math.max(0, Math.round(finiteOr(pfStats?.pflCount, finiteOr(rs.pflCount, 0))));
    const pflLanded = Math.max(0, Math.round(finiteOr(pfStats?.pflLanded, finiteOr(rs.pflLanded, 0))));
    const pflGoAround = Math.max(0, Math.round(finiteOr(pfStats?.pflGoAround, finiteOr(rs.pflGoAround, 0))));
    const pflEjected = Math.max(0, Math.round(finiteOr(pfStats?.pflEjected, finiteOr(rs.pflEjected, 0))));
    const groundDepartureCount = Math.max(0, Math.round(finiteOr(gStats?.groundDepartureCount, finiteOr(rs.groundDepartureCount, 0))));
    const rawWaitSamples = Math.max(0, Math.round(finiteOr(gStats?.holdShortWaitSamples, finiteOr(rs.holdShortWaitSamples, 0))));
    const rawMeanWaitSec = clamp(finiteOr(gStats?.holdShortMeanWaitSec, finiteOr(rs.holdShortMeanWaitSec, 0)), 0, 86400);
    const holdShortWaitSamples = rawWaitSamples > 0 ? rawWaitSamples : (rawMeanWaitSec > 0 ? Math.max(1, groundDepartureCount) : 0);
    const holdShortWaitSumSec = clamp(finiteOr(gStats?.holdShortWaitSumSec, finiteOr(rs.holdShortWaitSumSec, rawMeanWaitSec * holdShortWaitSamples)), 0, 1e9);
    const holdShortMeanWaitSec = holdShortWaitSamples > 0 ? clamp(holdShortWaitSumSec / holdShortWaitSamples, 0, 86400) : rawMeanWaitSec;
    const holdShortMaxWaitSec = clamp(finiteOr(gStats?.holdShortMaxWaitSec, finiteOr(rs.holdShortMaxWaitSec, 0)), 0, 86400);
    const lineUpWaitCount = Math.max(0, Math.round(finiteOr(gStats?.lineUpWaitCount, finiteOr(rs.lineUpWaitCount, 0))));
    const waveCount = Math.max(0, Math.round(finiteOr(wStats?.waveCount, finiteOr(rs.waveCount, 0))));
    const waveAircraftCount = Math.max(0, Math.round(finiteOr(wStats?.waveAircraftCount, finiteOr(rs.waveAircraftCount, 0))));
    const formationPairCount = Math.max(0, Math.round(finiteOr(fStats?.formationPairCount, finiteOr(rs.formationPairCount, 0))));
    const ohbStreamCount = Math.max(0, Math.round(finiteOr(fStats?.ohbStreamCount, finiteOr(rs.ohbStreamCount, 0))));
    const gulapCount = Math.max(0, Math.round(finiteOr(fStats?.gulapCount, finiteOr(rs.gulapCount, 0))));
    const gulapClosedCount = Math.max(0, Math.round(finiteOr(fStats?.gulapClosedCount, finiteOr(rs.gulapClosedCount, 0))));
    const siWingLandCount = Math.max(0, Math.round(finiteOr(fStats?.siWingLandCount, finiteOr(rs.siWingLandCount, 0))));

    let scPolicy = null;
    if (isPlainObject(rs.policy)) {
      if (hasForbiddenOwnKey(rs.policy)) {
        throw new Error('Rejected file: scenario policy contains forbidden property name ("__proto__", "constructor", or "prototype").');
      }
      scPolicy = normalizeOptionalPolicy(rs.policy);
    }

    scenarios.push({
      sIdx: newIdx,
      scenarioId: cleanStr(rs.scenarioId, `scenario_${newIdx}`, 160) || `scenario_${newIdx}`,
      designLabel: scDesignLabel,
      seed,
      hasExplicitSeed,
      track,
      preset,
      towerMode,
      errorProfile,
      pflMode,
      pilotProfile,
      flyingDeviations,
      oodaPerception,
      annexJRadio,
      vhfClearanceQueue,
      groundDepartures,
      arrivalWaves,
      formationShare,
      ...(pilotSeed !== null ? { pilotSeed } : {}),
      ...(pilotParamVersion ? { pilotParamVersion } : {}),
      unstableGoArounds,
      altRmsFt,
      perchSpreadFt,
      commsBusyPct,
      callCount,
      steppedOnCount,
      towerTrafficCalls,
      closedExtends,
      closedUnables,
      queueWaitSumSec,
      queueWaitCount,
      meanQueueWaitSec,
      maxQueueWaitSec,
      unseqFlyThroughs,
      unclearedGoArounds,
      pflDelays,
      pflCount,
      pflLanded,
      pflGoAround,
      pflEjected,
      groundDepartureCount,
      holdShortWaitSumSec,
      holdShortWaitSamples,
      holdShortMeanWaitSec,
      holdShortMaxWaitSec,
      lineUpWaitCount,
      waveCount,
      waveAircraftCount,
      formationPairCount,
      ohbStreamCount,
      gulapCount,
      gulapClosedCount,
      siWingLandCount,
      repeatIdx,
      densityTier,
      regime,
      harvards,
      grobs,
      fleetMixKey,
      windBucket,
      windFromMagDeg,
      windFromDeg,
      windKt,
      fieldTempC,
      tempTag,
      durationSec,
      warmupSec,
      durationHours,
      ghPairExpHours,
      hhPairExpHours,
      ggPairExpHours,
      allPairExpHours,
      totalLandings,
      landingsPerHr,
      realizedH,
      realizedG,
      // Full Rev 3 deterministic replay knobs:
      deconflict: rs.deconflict !== undefined ? Boolean(rs.deconflict) : !(track === 'geo_off_pure' || track === 'geo_off_eject'),
      proceduresOnly,
      towerCheckOhbForGrobSi: rs.towerCheckOhbForGrobSi !== undefined ? Boolean(rs.towerCheckOhbForGrobSi) : false,
      towerFlyThroughStackedBreak: rs.towerFlyThroughStackedBreak !== undefined
        ? Boolean(rs.towerFlyThroughStackedBreak)
        : (track.startsWith('study_') && !proceduresOnly),
      lowWingBlindSpot: rs.lowWingBlindSpot !== undefined ? Boolean(rs.lowWingBlindSpot) : track.startsWith('study_'),
      climbOutRuleBankAway: rs.climbOutRuleBankAway !== undefined ? Boolean(rs.climbOutRuleBankAway) : !track.startsWith('study_'),
      perchAnywayShare: clamp(finiteOr(rs.perchAnywayShare, errBase.perchAnywayShare), 0, 1),
      reactionDelaySec: clamp(finiteOr(rs.reactionDelaySec, errBase.reactionDelaySec), 0, 30),
      shortExtendShare: clamp(finiteOr(rs.shortExtendShare, errBase.shortExtendShare), 0, 1),
      shortExtendTargetFt: clamp(finiteOr(rs.shortExtendTargetFt, errBase.shortExtendTargetFt), 0, 20000),
      altWanderShare: clamp(finiteOr(rs.altWanderShare, errBase.altWanderShare), 0, 1),
      altWanderFt: clamp(finiteOr(rs.altWanderFt, errBase.altWanderFt), 0, 2000),
      siCatchUpLowApproach: rs.siCatchUpLowApproach !== false,
      plannedStackNoMove: rs.plannedStackNoMove !== false,
      grobInitialMoveOver: rs.grobInitialMoveOver !== false,
      noRunwayBusy: rs.noRunwayBusy !== undefined ? Boolean(rs.noRunwayBusy) : track === 'geo_off_pure',
      noEjectOnCollision: rs.noEjectOnCollision !== undefined ? Boolean(rs.noEjectOnCollision) : track === 'geo_off_pure',
      ...(scPolicy ? { policy: scPolicy } : {}),
    });
  }

  const MAX_COORD_FT = 1e7;
  const isBoundedXY = (x, y) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= MAX_COORD_FT && Math.abs(y) <= MAX_COORD_FT;
  const isBoundedAlt = (z) => Number.isFinite(z) && z >= -2000 && z <= 100_000;
  const events = [];
  let droppedInvalidEvents = 0;

  for (let i = 0; i < raw.events.length; i++) {
    const re = raw.events[i];
    if (!isPlainObject(re)) {
      droppedInvalidEvents++;
      continue;
    }
    if (hasForbiddenOwnKey(re)) {
      throw new Error('Rejected file: event contains forbidden property name ("__proto__", "constructor", or "prototype").');
    }
    const trig = isPlainObject(re.trigger) ? re.trigger : null;
    const cpaObj = isPlainObject(re.cpa) ? re.cpa : null;
    if ((trig && hasForbiddenOwnKey(trig)) || (cpaObj && hasForbiddenOwnKey(cpaObj))) {
      throw new Error('Rejected file: event sub-object contains forbidden property name.');
    }

    const tx = finiteOr(re.tx, trig ? finiteOr(trig.x, NaN) : NaN);
    const ty = finiteOr(re.ty, trig ? finiteOr(trig.y, NaN) : NaN);
    const tAlt = finiteOr(re.tAlt, trig ? finiteOr(trig.alt, NaN) : NaN);
    if (!isBoundedXY(tx, ty) || !isBoundedAlt(tAlt)) {
      droppedInvalidEvents++;
      continue;
    }

    const rawCx = finiteOr(re.cx, cpaObj ? finiteOr(cpaObj.x, NaN) : NaN);
    const rawCy = finiteOr(re.cy, cpaObj ? finiteOr(cpaObj.y, NaN) : NaN);
    const rawCAlt = finiteOr(re.cAlt, cpaObj ? finiteOr(cpaObj.alt, NaN) : NaN);
    const hasCpa = isBoundedXY(rawCx, rawCy) && isBoundedAlt(rawCAlt);
    const cx = hasCpa ? rawCx : null;
    const cy = hasCpa ? rawCy : null;
    const cAlt = hasCpa ? rawCAlt : null;

    const rawSIdx = finiteIntOr(re.sIdx, -1);
    const mappedSIdx = oldSIdxToNew.has(rawSIdx) ? oldSIdxToNew.get(rawSIdx) : -1;
    if (scenarios.length > 0 && mappedSIdx < 0) {
      droppedInvalidEvents++;
      continue;
    }
    const sc = mappedSIdx >= 0 ? scenarios[mappedSIdx] : null;

    const primaryKind = cleanStr(re.primaryKind, '', 64) || cleanStr(trig?.kind, 'unknown', 64) || 'unknown';
    const cause = cleanStr(re.cause, '', 64) || null;
    const rule = cleanStr(re.rule, '', 240) || null;
    const hasRunwayBusy = Boolean(re.hasRunwayBusy || cause === 'runway_busy' || primaryKind === 'runway_busy');
    const collision = Boolean(re.collision);
    const nmac = Boolean(re.nmac || collision);

    const towerHitlKinds = [];
    if (Array.isArray(re.towerHitlKinds)) {
      const lim = Math.min(re.towerHitlKinds.length, 16);
      for (let k = 0; k < lim; k++) {
        const hk = cleanStr(re.towerHitlKinds[k], '', 64);
        if (hk) towerHitlKinds.push(hk);
      }
    }

    let maxTier;
    if (Number.isInteger(re.maxTier) && re.maxTier >= 0 && re.maxTier <= 3) {
      maxTier = re.maxTier;
    } else if (collision || nmac || re.severity === 'red') {
      maxTier = 3;
    } else if (
      re.hasTowerHitl
      || re.tier === 'tower_hitl'
      || towerHitlKinds.length > 0
      || ACTIVE_2A_KINDS.has(primaryKind)
    ) {
      maxTier = 2;
    } else if (
      re.tier === 'routine_smm'
      || hasRunwayBusy
      || ROUTINE_SPACING_KINDS.has(primaryKind)
    ) {
      maxTier = 0;
    } else {
      maxTier = 1;
    }

    const severity = (maxTier === 3 || re.severity === 'red' || nmac || collision) ? 'red' : 'amber';
    const tier = TIER_NAMES[maxTier] ?? 'pilot_abort';
    const hasTowerHitl = Boolean(re.hasTowerHitl || maxTier === 2 || towerHitlKinds.length > 0);
    if (hasTowerHitl && towerHitlKinds.length === 0 && primaryKind) towerHitlKinds.push(primaryKind);
    const hasRoutineSpacing = re.hasRoutineSpacing !== undefined ? Boolean(re.hasRoutineSpacing) : maxTier === 0;
    const hasPilotAbort = re.hasPilotAbort !== undefined ? Boolean(re.hasPilotAbort) : maxTier === 1;
    const hasPilotError = Boolean(
      re.hasPilotError || primaryKind === 'perch_anyway' || primaryKind === 'short_extend' || cause === 'short_extend',
    );

    const typeA = cleanStr(re.typeA, 'CT-156', 32) || 'CT-156';
    const typeB = cleanStr(re.typeB, 'CT-156', 32) || 'CT-156';
    const pairClass = VALID_PAIR_CLASSES.has(re.pairClass) ? re.pairClass : pairClassOf(typeA, typeB);

    let alongFt = finiteOr(re.alongFt, NaN);
    let crossFt = finiteOr(re.crossFt, NaN);
    if (!Number.isFinite(alongFt) || !Number.isFinite(crossFt)) {
      const frame = toRunway29LFrame(cx ?? tx, cy ?? ty);
      alongFt = Math.round(frame.alongFt);
      crossFt = Math.round(frame.crossFt);
    }

    const moves = [];
    if (Array.isArray(re.moves)) {
      const lim = Math.min(re.moves.length, 16);
      for (let k = 0; k < lim; k++) {
        const mv = cleanStr(re.moves[k], '', 64);
        if (mv) moves.push(mv);
      }
    }

    const tSec = finiteOr(re.t, trig ? finiteOr(trig.t, NaN) : NaN);
    const cpaTSec = finiteOr(re.cpaT, cpaObj ? finiteOr(cpaObj.t, NaN) : NaN);
    const latFt = finiteOr(re.latFt, cpaObj ? finiteOr(cpaObj.latFt, NaN) : (trig ? finiteOr(trig.latFt, NaN) : NaN));
    const vertFt = finiteOr(re.vertFt, cpaObj ? finiteOr(cpaObj.vertFt, NaN) : (trig ? finiteOr(trig.vertFt, NaN) : NaN));

    events.push({
      sIdx: mappedSIdx,
      track: sc ? sc.track : (cleanStr(re.track, 'unknown', 64) || 'unknown'),
      regime: sc ? sc.regime : (cleanStr(re.regime, 'unknown', 64) || 'unknown'),
      fleetMixKey: sc ? sc.fleetMixKey : (cleanStr(re.fleetMixKey, 'unknown', 32) || 'unknown'),
      towerMode: (re.towerMode === 'on' || re.towerMode === 'off') ? re.towerMode : (sc?.towerMode ?? 'on'),
      errorProfile: cleanStr(re.errorProfile, '', 64) || (sc?.errorProfile ?? 'none'),
      pilotProfile: sc ? sc.pilotProfile : (cleanStr(re.pilotProfile, '', 32) || 'ideal'),
      tempTag: sc ? sc.tempTag : normalizeTempTag(cleanStr(re.tempTag, '', 32), STANDARD_FIELD_TEMP_C),
      windBucket: cleanStr(re.windBucket, '', 64) || (sc?.windBucket ?? 'custom'),
      pairClass,
      severity,
      maxTier,
      tier,
      hasRoutineSpacing,
      hasPilotAbort,
      hasTowerHitl,
      towerHitlKinds,
      hasRunwayBusy,
      hasPilotError,
      nmac,
      collision,
      primaryKind,
      cause,
      rule,
      moves,
      idA: cleanStr(re.idA, '', 32) || 'A',
      idB: cleanStr(re.idB, '', 32) || 'B',
      typeA,
      typeB,
      phaseA: cleanStr(re.phaseA, '', 48) || cleanStr(cpaObj?.phaseA, '', 48) || cleanStr(trig?.phaseA, 'unknown', 48) || 'unknown',
      phaseB: cleanStr(re.phaseB, '', 48) || cleanStr(cpaObj?.phaseB, '', 48) || cleanStr(trig?.phaseB, 'unknown', 48) || 'unknown',
      t: Number.isFinite(tSec) ? tSec : null,
      cpaT: Number.isFinite(cpaTSec) ? cpaTSec : null,
      tx,
      ty,
      tAlt,
      cx,
      cy,
      cAlt,
      latFt: Number.isFinite(latFt) ? latFt : null,
      vertFt: Number.isFinite(vertFt) ? vertFt : null,
      alongFt,
      crossFt,
    });
  }

  if (scenarios.length === 0 && events.length === 0) {
    throw new Error('The file contains no valid scenarios or hot-spot events.');
  }

  const replaySnapshots = {};
  if (isPlainObject(raw.replaySnapshots)) {
    if (hasForbiddenOwnKey(raw.replaySnapshots)) {
      throw new Error('Rejected file: replaySnapshots contains forbidden property name.');
    }
    const keys = Object.keys(raw.replaySnapshots);
    const maxSnaps = Math.min(keys.length, HOTSPOT_LIMITS.maxReplaySnapshots);
    const checkSafeTree = (node, depth = 0) => {
      if (depth > 16 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let j = 0; j < node.length; j++) checkSafeTree(node[j], depth + 1);
        return;
      }
      if (hasForbiddenOwnKey(node)) {
        throw new Error('Rejected file: replaySnapshots entry contains forbidden property name.');
      }
      const ks = Object.keys(node);
      for (let j = 0; j < ks.length; j++) checkSafeTree(node[ks[j]], depth + 1);
    };
    for (let i = 0; i < maxSnaps; i++) {
      const key = cleanStr(keys[i], '', 240);
      if (!key || FORBIDDEN_KEYS.includes(key)) continue;
      const entry = raw.replaySnapshots[keys[i]];
      if (!isPlainObject(entry) || !isPlainObject(entry.snapshot)) continue;
      const snap = entry.snapshot;
      if (!Array.isArray(snap.aircraft) || !Number.isInteger(snap.steps) || !Number.isFinite(snap.t)) continue;
      checkSafeTree(entry, 0);
      replaySnapshots[key] = {
        key,
        startSec: finiteOr(entry.startSec, snap.t),
        tTriggerSec: finiteOr(entry.tTriggerSec, null),
        tCpaSec: finiteOr(entry.tCpaSec, null),
        snapshot: snap,
        replayActions: Array.isArray(entry.replayActions) ? entry.replayActions : [],
        verification: isPlainObject(entry.verification) ? entry.verification : null,
      };
    }
  }

  return {
    schemaVersion,
    generatedAt,
    fileName: cleanStr(fileName, '', 200),
    meta: {
      designLabel,
      preset: cleanStr(rawMeta.preset, '', 64) || null,
      totalRuns: scenarios.length,
      totalMeasuredHours: r3(scenarios.reduce((s, sc) => s + sc.durationHours, 0)),
      astraDesign,
      harvardDesign,
      ...(metaPolicy ? { policy: metaPolicy } : {}),
    },
    scenarios,
    events,
    replaySnapshots,
    droppedInvalidEvents,
  };
}

/**
 * Pre-bakes OS- and browser-independent root-cause `sim.snapshot()` + exact 10 s `replayActions` entries for
 * collisions and Top-N representative examples in a dataset, running each needed scenario once on the host engine.
 * Shared verbatim by CLI `run.mjs` / `bake-snapshots.mjs` and browser sweeps (`aggregateSweepToShelf`).
 */
export function bakeReplaySnapshotsForDataset(dataset, {
  maxSnapshots = 48,
  includeCollisions = true,
  includeTopN = true,
  maxTopNClusters = 10,
  maxExamplesPerCluster = 1,
  onProgress = null,
} = {}) {
  const scenarios = Array.isArray(dataset?.scenarios) ? dataset.scenarios : [];
  const events = Array.isArray(dataset?.events) ? dataset.events : [];
  if (!scenarios.length || !events.length) return {};

  const scByIdx = new Map();
  const scById = new Map();
  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    if (!sc) continue;
    const idx = Number.isInteger(sc.sIdx) ? sc.sIdx : i;
    scByIdx.set(idx, sc);
    if (!scByIdx.has(i)) scByIdx.set(i, sc);
    if (sc.scenarioId) scById.set(sc.scenarioId, sc);
  }
  const datasetPolicy = normalizeOptionalPolicy(dataset?.meta?.policy);
  const designs = {
    astraDesign: dataset?.meta?.astraDesign ?? null,
    harvardDesign: dataset?.meta?.harvardDesign ?? null,
    ...(datasetPolicy ? { policy: datasetPolicy } : {}),
  };

  /** @type {Map<string, { sc: any, reqs: any[] }>} */
  const byScenario = new Map();
  const seenKeys = new Set();
  const limit = Math.max(1, Math.min(HOTSPOT_LIMITS.maxReplaySnapshots, maxSnapshots));

  const queueEvent = (ev, scHint = null) => {
    if (seenKeys.size >= limit || !ev) return;
    const sc = scHint
      ?? (Number.isInteger(ev.sIdx) ? scByIdx.get(ev.sIdx) : null)
      ?? (ev.scenarioId ? scById.get(ev.scenarioId) : null)
      ?? (ev.scenario?.scenarioId ? scById.get(ev.scenario.scenarioId) : null);
    if (!sc || !Number.isFinite(sc.seed)) return;
    const key = replaySnapshotKey(ev, sc);
    if (!key || seenKeys.has(key)) return;
    let win;
    try {
      win = computeReplayWindow(ev);
    } catch {
      return;
    }
    seenKeys.add(key);
    let bucket = byScenario.get(sc.scenarioId);
    if (!bucket) {
      bucket = { sc, reqs: [] };
      byScenario.set(sc.scenarioId, bucket);
    }
    const rawLat = ev.minLatFt ?? ev.latFt ?? ev.cpa?.latFt;
    const rawVert = ev.minVertFt ?? ev.vertFt ?? ev.cpa?.vertFt;
    bucket.reqs.push({
      key,
      startSec: win.stopAtSec,
      endSec: win.recordUntilSec,
      idA: ev.idA,
      idB: ev.idB,
      tTriggerSec: win.tTriggerSec,
      tCpaSec: win.tCpaSec,
      loggedLatFt: Number.isFinite(rawLat) ? rawLat : null,
      loggedVertFt: Number.isFinite(rawVert) ? rawVert : null,
      loggedCollision: Boolean(ev.collision || ev.primaryKind === 'collision'),
    });
  };

  if (includeCollisions) {
    for (let i = 0; i < events.length; i++) {
      if (events[i]?.collision || events[i]?.primaryKind === 'collision') queueEvent(events[i]);
    }
  }

  if (includeTopN && seenKeys.size < limit) {
    const clusterGroups = [];
    if (dataset?.clusters && isPlainObject(dataset.clusters)) {
      for (const list of Object.values(dataset.clusters)) {
        if (Array.isArray(list)) clusterGroups.push(list);
      }
    }
    for (const list of clusterGroups) {
      const cap = Math.min(list.length, maxTopNClusters);
      for (let c = 0; c < cap && seenKeys.size < limit; c++) {
        const exs = Array.isArray(list[c]?.replayExamples) ? list[c].replayExamples : [];
        const exCap = Math.min(exs.length, maxExamplesPerCluster);
        for (let k = 0; k < exCap && seenKeys.size < limit; k++) {
          queueEvent(exs[k]);
        }
      }
    }
  }

  const out = {};
  const groups = [...byScenario.values()];
  for (let i = 0; i < groups.length; i++) {
    const { sc, reqs } = groups[i];
    if (!reqs.length) continue;
    let spec;
    try {
      spec = buildReplaySpec({ t: reqs[0].tTriggerSec, idA: reqs[0].idA, idB: reqs[0].idB }, sc, designs).spec;
    } catch {
      continue;
    }
    const captured = captureScenarioReplaySnapshots(spec, reqs);
    for (const item of captured) {
      const jsonSnap = serializeSnapshotForJson(item.snapshot);
      if (!jsonSnap) continue;
      out[item.key] = {
        key: item.key,
        startSec: item.startSec,
        tTriggerSec: item.tTriggerSec,
        tCpaSec: item.tCpaSec,
        snapshot: jsonSnap,
        replayActions: item.replayActions,
        verification: item.verification,
      };
    }
    if (typeof onProgress === 'function') {
      onProgress({ done: i + 1, total: groups.length, bakedCount: Object.keys(out).length });
    }
  }
  return out;
}

/** Sorts fleet mix keys like "4H_2G" numerically by Harvards then Grobs. */
function sortFleetMixKeys(keys) {
  const parseMix = (k) => {
    const m = /^(\d+)H_(\d+)G$/.exec(k);
    return m ? [Number(m[1]), Number(m[2])] : [9999, 9999];
  };
  return [...keys].sort((a, b) => {
    const [ha, ga] = parseMix(a);
    const [hb, gb] = parseMix(b);
    return (ha - hb) || (ga - gb) || a.localeCompare(b);
  });
}

/** Sorts wind bucket identifiers with study winds first, then envelope winds, then custom alphabetically. */
function sortWindBuckets(keys) {
  const rank = (k) => {
    const idx = WIND_SORT_ORDER.indexOf(k);
    return idx >= 0 ? idx : 999;
  };
  return [...keys].sort((a, b) => (rank(a) - rank(b)) || a.localeCompare(b));
}

/**
 * Summarizes normalized dataset metadata, available filter facets, and supported delta presets.
 */
export function summarizeDatasetMeta(dataset, fileName = '', { hasPinnedA = false, hasComparePair } = {}) {
  const scenarios = dataset?.scenarios ?? [];
  const events = dataset?.events ?? [];
  const fleetSet = new Set();
  const windSet = new Set();
  const towerSet = new Set();
  const tempSet = new Set();
  const errSet = new Set();
  const pilotSet = new Set();
  const pflSet = new Set();
  const waveSet = new Set();
  const formSet = new Set();
  const pairSet = new Set();

  let hasTowerOnMixed = false;
  let hasTowerOffMixed = false;
  let hasMixed = false;
  let hasHarvardOnly = false;
  const studentErrCells = new Set();
  const noneErrCells = new Set();
  let totalMeasuredHours = 0;

  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    totalMeasuredHours += sc.durationHours;
    const tTag = normalizeTempTag(sc.tempTag, sc.fieldTempC);
    fleetSet.add(sc.fleetMixKey);
    windSet.add(sc.windBucket);
    towerSet.add(sc.towerMode);
    tempSet.add(tTag);
    errSet.add(sc.errorProfile);
    pilotSet.add(sc.pilotProfile ?? 'ideal');
    pflSet.add(sc.pflMode ?? 'off');
    const wMode = normalizeArrivalWaves(sc.arrivalWaves);
    waveSet.add(wMode);
    const fShare = normalizeFormationShare(sc.formationShare);
    formSet.add(fShare);
    if (sc.grobs > 0) {
      hasMixed = true;
      if (sc.towerMode === 'on') hasTowerOnMixed = true;
      else if (sc.towerMode === 'off') hasTowerOffMixed = true;
    } else {
      hasHarvardOnly = true;
    }
    const cellKey = `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${sc.towerMode}_${scenarioOpsKey(sc, { exclude: ['pilotProfile'] })}`;
    if (isScenarioErrorOn(sc)) studentErrCells.add(cellKey);
    else noneErrCells.add(cellKey);
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.pairClass) pairSet.add(ev.pairClass);
    if (scenarios.length === 0) {
      if (ev.fleetMixKey) fleetSet.add(ev.fleetMixKey);
      if (ev.windBucket) windSet.add(ev.windBucket);
      if (ev.towerMode) towerSet.add(ev.towerMode);
      if (ev.tempTag) tempSet.add(normalizeTempTag(ev.tempTag));
      if (ev.errorProfile) errSet.add(ev.errorProfile);
      if (ev.pilotProfile) pilotSet.add(ev.pilotProfile);
    }
  }

  let hasOverlappingErrorCells = false;
  for (const ck of studentErrCells) {
    if (noneErrCells.has(ck)) {
      hasOverlappingErrorCells = true;
      break;
    }
  }

  const availableDeltaPresets = [];
  if (hasTowerOnMixed && hasTowerOffMixed) availableDeltaPresets.push('tower_on_minus_off');
  if ((windSet.has('rxw_25') && windSet.has('hw_10')) || (windSet.has('right_xwind') && windSet.has('headwind'))) {
    availableDeltaPresets.push('rxw_minus_hw');
  }
  if ((windSet.has('lxw_25') && windSet.has('hw_10')) || (windSet.has('left_xwind') && windSet.has('headwind'))) {
    availableDeltaPresets.push('lxw_minus_hw');
  }
  const effectiveCompare = Boolean(hasComparePair ?? hasPinnedA) || Boolean(hasPinnedA);
  if (hasOverlappingErrorCells) availableDeltaPresets.push('error_on_minus_off');
  if (hasMixed && hasHarvardOnly) availableDeltaPresets.push('mixed_minus_harvard_only');
  if (effectiveCompare) availableDeltaPresets.push('design_b_minus_a');

  const towerModes = [...towerSet].sort((a, b) => (a === 'on' ? 0 : 1) - (b === 'on' ? 0 : 1));
  const tempTags = [...tempSet].sort((a, b) => {
    const ia = TEMP_TAG_SORT_ORDER.indexOf(a);
    const ib = TEMP_TAG_SORT_ORDER.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });
  const errorProfiles = [...errSet].sort((a, b) => {
    const ra = a === 'none' ? 0 : a === 'student' ? 1 : 2;
    const rb = b === 'none' ? 0 : b === 'student' ? 1 : 2;
    return (ra - rb) || a.localeCompare(b);
  });
  const pilotProfiles = [...pilotSet].sort((a, b) => {
    const ia = PILOT_PROFILE_SORT_ORDER.indexOf(a);
    const ib = PILOT_PROFILE_SORT_ORDER.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });
  const pflModes = [...pflSet].sort((a, b) => {
    const ia = PFL_MODES.indexOf(a);
    const ib = PFL_MODES.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });
  const arrivalWavesModes = [...waveSet].sort((a, b) => {
    const ia = ARRIVAL_WAVE_MODES.indexOf(a);
    const ib = ARRIVAL_WAVE_MODES.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });
  const formationShares = [...formSet].sort((a, b) => a - b);
  const pairClasses = [...pairSet].sort((a, b) => {
    const ia = PAIR_SORT_ORDER.indexOf(a);
    const ib = PAIR_SORT_ORDER.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });

  const activePolicy = normalizeOptionalPolicy(dataset?.meta?.policy);
  return {
    fileName: cleanStr(fileName || dataset?.fileName || '', '', 200),
    schemaVersion: dataset?.schemaVersion ?? HOTSPOT_SCHEMA_VERSION,
    designLabel: dataset?.meta?.designLabel ?? 'campaign',
    preset: cleanStr(dataset?.meta?.preset || '', '', 64) || null,
    generatedAt: dataset?.generatedAt ?? null,
    totalRuns: scenarios.length,
    totalMeasuredHours: r3(totalMeasuredHours),
    totalEvents: events.length,
    droppedInvalidEvents: dataset?.droppedInvalidEvents ?? 0,
    bakedSnapshotCount: isPlainObject(dataset?.replaySnapshots) ? Object.keys(dataset.replaySnapshots).length : 0,
    facets: {
      fleetMixes: sortFleetMixKeys(fleetSet),
      winds: sortWindBuckets(windSet),
      towerModes,
      tempTags,
      errorProfiles,
      pilotProfiles,
      pflModes,
      arrivalWavesModes,
      formationShares,
      pairClasses,
      altBands: ALTITUDE_BANDS.map((b) => ({ id: b.id, label: b.label, minFt: b.minFt, maxFt: b.maxFt })),
    },
    availableDeltaPresets,
    hasPinnedA: Boolean(hasPinnedA),
    hasComparePair: effectiveCompare,
    designs: {
      astraDesign: dataset?.meta?.astraDesign ?? null,
      harvardDesign: dataset?.meta?.harvardDesign ?? null,
      ...(activePolicy ? { policy: activePolicy } : {}),
    },
    ...(activePolicy ? { policy: activePolicy } : {}),
  };
}

/** Normalizes filter values, treating '', null, undefined, 'all' as unrestricted wildcards. */
function normalizeFilter(filter = {}) {
  const f = isPlainObject(filter) ? filter : {};
  const wild = (v) => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return (!s || s.toLowerCase() === 'all') ? null : s;
  };
  const wildTemp = (v) => {
    const w = wild(v);
    if (!w) return null;
    const low = w.toLowerCase();
    if (low === 'std' || low === 'standard') return 'standard';
    if (low === 'hot' || low === 'cold') return low;
    return w;
  };
  let tiers;
  if (isPlainObject(f.tiers)) {
    tiers = {
      green: Boolean(f.tiers.green),
      yellow: Boolean(f.tiers.yellow),
      purple: Boolean(f.tiers.purple),
      red: Boolean(f.tiers.red),
    };
  } else if (isPlainObject(f.activeTiers)) {
    tiers = {
      green: Boolean(f.activeTiers.green),
      yellow: Boolean(f.activeTiers.yellow),
      purple: Boolean(f.activeTiers.purple),
      red: Boolean(f.activeTiers.red),
    };
  } else if (Array.isArray(f.tiers) || Array.isArray(f.activeTiers)) {
    const arr = Array.isArray(f.tiers) ? f.tiers : f.activeTiers;
    tiers = { green: false, yellow: false, purple: false, red: false };
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (item === 0 || item === 'green' || item === 'routine_smm') tiers.green = true;
      else if (item === 1 || item === 'yellow' || item === 'pilot_abort') tiers.yellow = true;
      else if (item === 2 || item === 'purple' || item === 'tower_hitl') tiers.purple = true;
      else if (item === 3 || item === 'red' || item === 'nmac_critical') tiers.red = true;
    }
  } else {
    tiers = { green: true, yellow: true, purple: true, red: true };
  }
  const rawSpatial = typeof f.spatialMode === 'string' ? f.spatialMode.trim().toLowerCase() : 'cpa';
  const spatialMode = rawSpatial === 'trigger' || rawSpatial === 'flow' ? rawSpatial : 'cpa';
  const altBandId = wild(f.altBand);
  const altBandDef = altBandId ? (ALTITUDE_BANDS.find((b) => b.id === altBandId) ?? null) : null;
  const rawZone = typeof f.patternZone === 'string' ? f.patternZone.trim().toLowerCase() : '';
  const patternZone = rawZone === 'inner' || rawZone === 'outer' ? rawZone : null;
  return {
    tiers,
    includeRunwayBusy: Boolean(f.includeRunwayBusy),
    spatialMode,
    fleetMix: wild(f.fleetMix),
    wind: wild(f.wind),
    tower: wild(f.tower ?? f.towerMode),
    tempTag: wildTemp(f.tempTag ?? f.temp),
    errorProfile: wild(f.errorProfile),
    pilotProfile: wild(f.pilotProfile),
    pairClass: wild(f.pairClass),
    altBand: altBandDef ? altBandDef.id : null,
    altBandDef,
    patternZone,
  };
}

function matchesEventFacetExtras(ev, nf) {
  if (nf.pairClass && ev.pairClass !== nf.pairClass) return false;
  if (nf.altBandDef) {
    const z = ev.cAlt ?? ev.tAlt;
    if (!(z >= nf.altBandDef.minFt && z < nf.altBandDef.maxFt)) return false;
  }
  if (nf.patternZone === 'inner' && isOuterZoneEvent(ev)) return false;
  if (nf.patternZone === 'outer' && !isOuterZoneEvent(ev)) return false;
  return true;
}

function scenarioMatchesFacets(sc, { fleetMix, wind, tower, tempTag, errorProfile, pilotProfile }) {
  if (fleetMix && sc.fleetMixKey !== fleetMix) return false;
  if (wind && sc.windBucket !== wind) return false;
  if (tower && sc.towerMode !== tower) return false;
  if (tempTag && normalizeTempTag(sc.tempTag, sc.fieldTempC) !== tempTag) return false;
  if (errorProfile && sc.errorProfile !== errorProfile) return false;
  if (pilotProfile && (sc.pilotProfile ?? 'ideal') !== pilotProfile) return false;
  return true;
}

function eventPointForSpatialMode(ev, spatialMode) {
  if (spatialMode === 'trigger') return { x: ev.tx, y: ev.ty };
  return { x: ev.cx ?? ev.tx, y: ev.cy ?? ev.ty };
}

/** Calls shared `computeKde2D` and dequantizes into a compact transferable `Float32Array` grid (zero duplicate KDE math). */
function kdeToFloat32Grid(points, gridSpec, denom) {
  const kde = computeKde2D(points, gridSpec, denom);
  const len = kde.nx * kde.ny;
  const values = new Float32Array(len);
  if (kde.maxVal > 0 && Array.isArray(kde.valuesQ16)) {
    const scale = kde.maxVal / 65535;
    for (let i = 0; i < len; i++) values[i] = kde.valuesQ16[i] * scale;
  }
  return {
    nx: kde.nx,
    ny: kde.ny,
    xMin: kde.xMin,
    xMax: kde.xMax,
    yMin: kde.yMin,
    yMax: kde.yMax,
    maxVal: kde.maxVal,
    count: kde.count,
    values,
  };
}

/** Slim replay-complete scenario snapshot attached to sampled events and collision markers for click-to-replay. */
function slimScenarioForReplay(sc) {
  if (!sc) return null;
  return {
    sIdx: sc.sIdx,
    scenarioId: sc.scenarioId,
    ...(sc.designLabel ? { designLabel: sc.designLabel } : {}),
    seed: sc.seed,
    track: sc.track,
    preset: sc.preset,
    towerMode: sc.towerMode,
    errorProfile: sc.errorProfile,
    repeatIdx: sc.repeatIdx,
    regime: sc.regime,
    harvards: sc.harvards,
    grobs: sc.grobs,
    fleetMixKey: sc.fleetMixKey,
    windBucket: sc.windBucket,
    windFromMagDeg: sc.windFromMagDeg,
    windFromDeg: sc.windFromDeg,
    windKt: sc.windKt,
    fieldTempC: sc.fieldTempC,
    tempTag: normalizeTempTag(sc.tempTag, sc.fieldTempC),
    durationSec: sc.durationSec,
    warmupSec: sc.warmupSec,
    deconflict: sc.deconflict,
    proceduresOnly: sc.proceduresOnly,
    towerCheckOhbForGrobSi: sc.towerCheckOhbForGrobSi,
    towerFlyThroughStackedBreak: sc.towerFlyThroughStackedBreak,
    lowWingBlindSpot: sc.lowWingBlindSpot,
    climbOutRuleBankAway: sc.climbOutRuleBankAway,
    perchAnywayShare: sc.perchAnywayShare,
    reactionDelaySec: sc.reactionDelaySec,
    shortExtendShare: sc.shortExtendShare,
    shortExtendTargetFt: sc.shortExtendTargetFt,
    altWanderShare: sc.altWanderShare,
    altWanderFt: sc.altWanderFt,
    siCatchUpLowApproach: sc.siCatchUpLowApproach,
    plannedStackNoMove: sc.plannedStackNoMove,
    grobInitialMoveOver: sc.grobInitialMoveOver,
    noRunwayBusy: sc.noRunwayBusy,
    noEjectOnCollision: sc.noEjectOnCollision,
    ...extractScenarioReplayOpsFlags(sc),
  };
}

function serializeEventForUI(ev, idx, slimByIdx) {
  return {
    idx,
    sIdx: ev.sIdx,
    idA: ev.idA,
    idB: ev.idB,
    typeA: ev.typeA,
    typeB: ev.typeB,
    pairClass: ev.pairClass,
    phaseA: ev.phaseA,
    phaseB: ev.phaseB,
    x: ev.cx ?? ev.tx,
    y: ev.cy ?? ev.ty,
    alt: ev.cAlt ?? ev.tAlt,
    tx: ev.tx,
    ty: ev.ty,
    tAlt: ev.tAlt,
    cx: ev.cx,
    cy: ev.cy,
    cAlt: ev.cAlt,
    alongFt: ev.alongFt,
    crossFt: ev.crossFt,
    t: ev.t,
    cpaT: Number.isFinite(ev.cpaT) ? ev.cpaT : null,
    latFt: ev.latFt,
    vertFt: ev.vertFt,
    primaryKind: ev.primaryKind,
    cause: ev.cause,
    rule: ev.rule,
    severity: ev.severity,
    maxTier: ev.maxTier,
    tier: ev.tier,
    hasTowerHitl: ev.hasTowerHitl,
    towerHitlKinds: ev.towerHitlKinds,
    hasRunwayBusy: ev.hasRunwayBusy,
    hasPilotError: ev.hasPilotError,
    nmac: ev.nmac,
    collision: ev.collision,
    scenario: ev.sIdx >= 0 ? (slimByIdx[ev.sIdx] ?? null) : null,
  };
}

/** Enriches `clusterHotSpots3D`'s `replayExamples` with parent scenario replay fields and event `cpaT` / `tCpaSec`. */
function enrichClustersForReplay(clusters, scenarios, sourceEvents = null) {
  if (!Array.isArray(clusters) || !clusters.length || !scenarios.length) return clusters;
  const byId = new Map();
  for (let i = 0; i < scenarios.length; i++) byId.set(scenarios[i].scenarioId, scenarios[i]);
  let cpaByKey = null;
  if (Array.isArray(sourceEvents) && sourceEvents.length > 0) {
    cpaByKey = new Map();
    for (let i = 0; i < sourceEvents.length; i++) {
      const ev = sourceEvents[i];
      if (!ev || !Number.isFinite(ev.cpaT)) continue;
      const key = `${ev.sIdx}_${Math.round((ev.t || 0) * 10)}_${ev.idA || ''}_${ev.idB || ''}`;
      if (!cpaByKey.has(key)) cpaByKey.set(key, ev.cpaT);
    }
  }
  for (let c = 0; c < clusters.length; c++) {
    const exs = clusters[c]?.replayExamples;
    if (!Array.isArray(exs)) continue;
    for (let j = 0; j < exs.length; j++) {
      const ex = exs[j];
      const sc = ex?.scenarioId ? byId.get(ex.scenarioId) : null;
      if (!sc) continue;
      ex.sIdx = sc.sIdx;
      ex.windBucket = sc.windBucket;
      ex.windFromDeg = sc.windFromDeg;
      ex.warmupSec = sc.warmupSec;
      ex.durationSec = sc.durationSec;
      ex.plannedStackNoMove = sc.plannedStackNoMove;
      ex.grobInitialMoveOver = sc.grobInitialMoveOver;
      Object.assign(ex, extractScenarioReplayOpsFlags(sc));
      if (cpaByKey && ex.cpaT == null && ex.tCpaSec == null) {
        const key = `${sc.sIdx}_${Math.round((Number(ex.tTriggerSec ?? ex.t) || 0) * 10)}_${ex.idA || ''}_${ex.idB || ''}`;
        const cpaT = cpaByKey.get(key);
        if (Number.isFinite(cpaT)) {
          ex.cpaT = cpaT;
          ex.tCpaSec = cpaT;
        }
      }
    }
  }
  return clusters;
}

/** Evenly samples up to `limit` items from an array without mutating it. */
function evenlyStridedSample(items, limit) {
  if (limit <= 0 || items.length === 0) return [];
  if (items.length <= limit) return items.slice();
  const out = new Array(limit);
  const step = items.length / limit;
  for (let i = 0; i < limit; i++) {
    out[i] = items[Math.min(items.length - 1, Math.floor(i * step))];
  }
  return out;
}

/**
 * Filters a normalized dataset by 4-color OODA pills and slice facets, computing per-tier KDE grids,
 * 3D hot-spot clusters, two-corridor vertical profiles, unthinned collisions, strided sample events,
 * fleet-mix matrix, and Poisson 95% CI KPIs.
 */
export function querySliceData(dataset, filter = {}, opts = {}) {
  const nf = normalizeFilter(filter);
  const gridKind = opts?.gridKind === 'zoom' ? 'zoom' : 'full';
  const gridSpec = gridKind === 'zoom' ? ZOOM_GRID_SPEC : FULL_GRID_SPEC;
  const scenarios = dataset?.scenarios ?? [];
  const events = dataset?.events ?? [];

  const matchedScenarioMask = new Uint8Array(scenarios.length);
  const matrixScenarioMask = new Uint8Array(scenarios.length);
  const matrixCellByKey = new Map();
  const matrixHSet = new Set();
  const matrixGSet = new Set();

  let runs = 0;
  let hours = 0;
  let ghPairHours = 0;
  let allPairHours = 0;
  let landingsWeighted = 0;
  let realizedHSum = 0;
  let realizedGSum = 0;
  const opsAcc = createOpsKpiAccumulator();

  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    if (scenarioMatchesFacets(sc, { fleetMix: null, wind: nf.wind, tower: nf.tower, tempTag: nf.tempTag, errorProfile: nf.errorProfile, pilotProfile: nf.pilotProfile })) {
      matrixScenarioMask[i] = 1;
      matrixHSet.add(sc.harvards);
      matrixGSet.add(sc.grobs);
      const mk = `${sc.harvards}_${sc.grobs}`;
      let cell = matrixCellByKey.get(mk);
      if (!cell) {
        cell = {
          h: sc.harvards,
          g: sc.grobs,
          hours: 0,
          runs: 0,
          landingsWeighted: 0,
          realizedHSum: 0,
          realizedGSum: 0,
          activeCount: 0,
          nmacCount: 0,
          redCount: 0,
          hitlCount: 0,
          abortCount: 0,
          routineCount: 0,
        };
        matrixCellByKey.set(mk, cell);
      }
      cell.hours += sc.durationHours;
      cell.runs++;
      cell.landingsWeighted += sc.totalLandings > 0 ? sc.totalLandings : (sc.landingsPerHr * sc.durationHours);
      cell.realizedHSum += sc.realizedH;
      cell.realizedGSum += sc.realizedG;
    }

    if (scenarioMatchesFacets(sc, nf)) {
      matchedScenarioMask[i] = 1;
      runs++;
      hours += sc.durationHours;
      ghPairHours += sc.ghPairExpHours;
      allPairHours += sc.allPairExpHours;
      landingsWeighted += sc.totalLandings > 0 ? sc.totalLandings : (sc.landingsPerHr * sc.durationHours);
      realizedHSum += sc.realizedH;
      realizedGSum += sc.realizedG;
      accumulateScenarioOpsKpis(opsAcc, sc);
    }
  }

  const matchedEvents = [];
  const matchedIndices = [];
  const greenPts = [];
  const yellowPts = [];
  const purplePts = [];
  const redPts = [];

  let greenCount = 0;
  let yellowCount = 0;
  let purpleCount = 0;
  let redCount = 0;
  let nmacCount = 0;
  let collisionCount = 0;

  const hasScenarios = scenarios.length > 0;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!matchesEventFacetExtras(ev, nf)) continue;

    // Update Fleet-Mix Matrix counts for events belonging to wind/tower/errorProfile-matched scenarios.
    if (hasScenarios && ev.sIdx >= 0 && matrixScenarioMask[ev.sIdx] === 1) {
      const sc = scenarios[ev.sIdx];
      const cell = matrixCellByKey.get(`${sc.harvards}_${sc.grobs}`);
      if (cell) {
        if (matchesActiveOoda(ev, nf.tiers, nf.includeRunwayBusy)) cell.activeCount++;
        if (ev.nmac) cell.nmacCount++;
        if (isRedEvent(ev)) cell.redCount++;
        if (ev.hasTowerHitl) cell.hitlCount++;
        if (isYellowEvent(ev)) cell.abortCount++;
        if (isGreenEvent(ev, nf.includeRunwayBusy)) cell.routineCount++;
      }
    }

    let inSlice;
    if (hasScenarios && ev.sIdx >= 0) {
      inSlice = matchedScenarioMask[ev.sIdx] === 1;
    } else {
      inSlice = (!nf.fleetMix || ev.fleetMixKey === nf.fleetMix)
        && (!nf.wind || ev.windBucket === nf.wind)
        && (!nf.tower || ev.towerMode === nf.tower)
        && (!nf.tempTag || normalizeTempTag(ev.tempTag) === nf.tempTag)
        && (!nf.errorProfile || ev.errorProfile === nf.errorProfile)
        && (!nf.pilotProfile || (ev.pilotProfile ?? 'ideal') === nf.pilotProfile);
    }
    if (!inSlice) continue;

    const gMatch = isGreenEvent(ev, nf.includeRunwayBusy);
    const yMatch = isYellowEvent(ev);
    const pMatch = isPurpleEvent(ev);
    const rMatch = isRedEvent(ev);

    if (gMatch) greenCount++;
    if (yMatch) yellowCount++;
    if (pMatch) purpleCount++;
    if (rMatch) redCount++;
    if (ev.nmac) nmacCount++;
    if (ev.collision) collisionCount++;
    accumulateEventOpsKpis(opsAcc, ev);

    const active = (nf.tiers.green && gMatch)
      || (nf.tiers.yellow && yMatch)
      || (nf.tiers.purple && pMatch)
      || (nf.tiers.red && rMatch);
    if (!active) continue;

    matchedEvents.push(ev);
    matchedIndices.push(i);
    const pt = eventPointForSpatialMode(ev, nf.spatialMode);
    if (nf.tiers.green && gMatch) greenPts.push(pt);
    if (nf.tiers.yellow && yMatch) yellowPts.push(pt);
    if (nf.tiers.purple && pMatch) purplePts.push(pt);
    if (nf.tiers.red && rMatch) redPts.push(pt);
  }

  const kdeDenom = hours > 0 ? hours : (matchedEvents.length > 0 && !hasScenarios ? 1 : 0);
  const tierGrids = {};
  if (nf.tiers.green) tierGrids.green = kdeToFloat32Grid(greenPts, gridSpec, kdeDenom);
  if (nf.tiers.yellow) tierGrids.yellow = kdeToFloat32Grid(yellowPts, gridSpec, kdeDenom);
  if (nf.tiers.purple) tierGrids.purple = kdeToFloat32Grid(purplePts, gridSpec, kdeDenom);
  if (nf.tiers.red) tierGrids.red = kdeToFloat32Grid(redPts, gridSpec, kdeDenom);

  const clusters = enrichClustersForReplay(
    clusterHotSpots3D(matchedEvents, scenarios, {
      topN: 10,
      denomHours: hours,
      denomPairHours: allPairHours,
      coordMode: nf.spatialMode === 'trigger' ? 'trigger' : 'cpa_or_trigger',
    }),
    scenarios,
    matchedEvents,
  );

  const vertical = computeVerticalProfile(matchedEvents, kdeDenom);

  // Prepare cached slim scenarios for UI-facing collisions & sampleEvents.
  const slimByIdx = new Array(scenarios.length);
  for (let i = 0; i < scenarios.length; i++) {
    if (matchedScenarioMask[i] === 1) slimByIdx[i] = slimScenarioForReplay(scenarios[i]);
  }

  const collisionPairs = [];
  const redNonColPairs = [];
  const otherPairs = [];
  for (let i = 0; i < matchedEvents.length; i++) {
    const ev = matchedEvents[i];
    const entry = { ev, idx: matchedIndices[i] };
    if (ev.collision) collisionPairs.push(entry);
    else if (isRedEvent(ev)) redNonColPairs.push(entry);
    else otherPairs.push(entry);
  }

  const collisions = collisionPairs.map(({ ev, idx }) => serializeEventForUI(ev, idx, slimByIdx));
  const redSampleLimit = Math.max(0, Math.min(HOTSPOT_LIMITS.maxRedSampleEvents, HOTSPOT_LIMITS.maxSampleEvents - collisionPairs.length));
  const sampledRed = evenlyStridedSample(redNonColPairs, redSampleLimit);
  const remainderLimit = Math.max(0, HOTSPOT_LIMITS.maxSampleEvents - collisionPairs.length - sampledRed.length);
  const sampledOther = evenlyStridedSample(otherPairs, remainderLimit);
  const sampleEvents = [
    ...collisions,
    ...sampledRed.map(({ ev, idx }) => serializeEventForUI(ev, idx, slimByIdx)),
    ...sampledOther.map(({ ev, idx }) => serializeEventForUI(ev, idx, slimByIdx)),
  ];

  const matrixCells = {};
  const matrixCellList = [];
  for (const [mk, c] of matrixCellByKey.entries()) {
    const activePerHr = c.hours > 0 ? r3(c.activeCount / c.hours) : 0;
    const nmacPerHr = c.hours > 0 ? r3(c.nmacCount / c.hours) : 0;
    const redPerHr = c.hours > 0 ? r3(c.redCount / c.hours) : 0;
    const hitlPerHr = c.hours > 0 ? r3(c.hitlCount / c.hours) : 0;
    const abortPerHr = c.hours > 0 ? r3(c.abortCount / c.hours) : 0;
    const routinePerHr = c.hours > 0 ? r3(c.routineCount / c.hours) : 0;
    const cellLandingsPerHr = c.hours > 0 ? r3(c.landingsWeighted / c.hours) : 0;
    const cellObj = {
      h: c.h,
      g: c.g,
      harvards: c.h,
      grobs: c.g,
      hours: r3(c.hours),
      runs: c.runs,
      activeCount: c.activeCount,
      activePerHr,
      nmacPerHr,
      nmacCriticalPerHr: redPerHr,
      redPerHr,
      hitlPerHr,
      towerHitlPerHr: hitlPerHr,
      abortPerHr,
      pilotAbortPerHr: abortPerHr,
      routinePerHr,
      routineSmmPerHr: routinePerHr,
      landingsPerHr: cellLandingsPerHr,
      realizedH: c.runs > 0 ? r1(c.realizedHSum / c.runs) : 0,
      realizedG: c.runs > 0 ? r1(c.realizedGSum / c.runs) : 0,
    };
    matrixCells[mk] = cellObj;
    matrixCellList.push(cellObj);
  }
  matrixCellList.sort((a, b) => (a.h - b.h) || (a.g - b.g));

  const sortedH = [...matrixHSet].sort((a, b) => a - b);
  const sortedG = [...matrixGSet].sort((a, b) => a - b);
  const fleetMatrix = {
    harvards: sortedH,
    grobs: sortedG,
    axes: { harvards: sortedH, grobs: sortedG },
    cells: matrixCells,
    cellList: matrixCellList,
  };

  const landingsPerHr = hours > 0 ? r3(landingsWeighted / hours) : 0;
  const greenCI = poissonRateCI95(greenCount, hours);
  const yellowCI = poissonRateCI95(yellowCount, hours);
  const purpleCI = poissonRateCI95(purpleCount, hours);
  const redCI = poissonRateCI95(redCount, hours);
  const nmacCI = poissonRateCI95(nmacCount, hours);
  const collisionCI = poissonRateCI95(collisionCount, hours);
  const kpis = {
    runs,
    hours: r3(hours),
    ghPairHours: r3(ghPairHours),
    allPairHours: r3(allPairHours),
    realizedH: runs > 0 ? r1(realizedHSum / runs) : 0,
    realizedG: runs > 0 ? r1(realizedGSum / runs) : 0,
    landingsPerHr,
    activeCount: matchedEvents.length,
    activeRate: poissonRateCI95(matchedEvents.length, hours),
    tierCounts: [greenCount, yellowCount, purpleCount, redCount],
    routineSmmPerHr: greenCI.rate,
    pilotAbortPerHr: yellowCI.rate,
    towerHitlPerHr: purpleCI.rate,
    nmacCriticalPerHr: redCI.rate,
    nmacPerHr: nmacCI.rate,
    green: { count: greenCount, ...greenCI },
    yellow: { count: yellowCount, ...yellowCI },
    purple: { count: purpleCount, ...purpleCI },
    red: { count: redCount, ...redCI },
    nmac: { count: nmacCount, ...nmacCI },
    collisions: { count: collisionCount, ...collisionCI },
    ...finalizeOpsKpis(opsAcc, hours),
  };

  return {
    gridSpec: {
      id: gridSpec.id,
      xMin: gridSpec.xMin,
      xMax: gridSpec.xMax,
      yMin: gridSpec.yMin,
      yMax: gridSpec.yMax,
      cellFt: gridSpec.cellFt,
      sigmaFt: gridSpec.sigmaFt,
    },
    tierGrids,
    clusters,
    vertical,
    collisions,
    sampleEvents,
    fleetMatrix,
    kpis,
    filter: {
      tiers: nf.tiers,
      includeRunwayBusy: nf.includeRunwayBusy,
      spatialMode: nf.spatialMode,
      fleetMix: nf.fleetMix ?? 'all',
      wind: nf.wind ?? 'all',
      tower: nf.tower ?? 'all',
      tempTag: nf.tempTag ?? 'all',
      errorProfile: nf.errorProfile ?? 'all',
      pilotProfile: nf.pilotProfile ?? 'all',
      pairClass: nf.pairClass ?? 'all',
      altBand: nf.altBand ?? 'all',
      patternZone: nf.patternZone ?? 'all',
    },
  };
}

/** Summarizes per-scenario rates & slice totals for one side of a delta comparison. */
function buildDeltaSide(dataset, scenarioList, nf) {
  const scenarios = dataset?.scenarios ?? [];
  const events = dataset?.events ?? [];
  const mask = new Uint8Array(scenarios.length);
  let hours = 0;
  let allPairHours = 0;
  let landingsWeighted = 0;
  const opsAcc = createOpsKpiAccumulator();
  for (let i = 0; i < scenarioList.length; i++) {
    const sc = scenarioList[i];
    mask[sc.sIdx] = 1;
    hours += sc.durationHours;
    allPairHours += sc.allPairExpHours;
    landingsWeighted += sc.totalLandings > 0 ? sc.totalLandings : (sc.landingsPerHr * sc.durationHours);
    accumulateScenarioOpsKpis(opsAcc, sc);
  }

  const perScenarioCounts = new Map();
  for (let i = 0; i < scenarioList.length; i++) {
    perScenarioCounts.set(scenarioList[i].sIdx, {
      nmac: 0, nmacCritical: 0, hitl: 0, abort: 0, routine: 0, active: 0, collisions: 0,
    });
  }

  const activeEvents = [];
  const activeIndices = [];
  const activePts = [];
  let nmacTotal = 0;
  let nmacCritTotal = 0;
  let hitlTotal = 0;
  let abortTotal = 0;
  let routineTotal = 0;
  let collisionTotal = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.sIdx < 0 || mask[ev.sIdx] !== 1) continue;
    if (!matchesEventFacetExtras(ev, nf)) continue;

    const bucket = perScenarioCounts.get(ev.sIdx);
    const gMatch = isGreenEvent(ev, nf.includeRunwayBusy);
    const yMatch = isYellowEvent(ev);
    const pMatch = isPurpleEvent(ev);
    const rMatch = isRedEvent(ev);
    const act = (nf.tiers.green && gMatch)
      || (nf.tiers.yellow && yMatch)
      || (nf.tiers.purple && pMatch)
      || (nf.tiers.red && rMatch);

    if (ev.nmac) { nmacTotal++; bucket.nmac++; }
    if (rMatch) { nmacCritTotal++; bucket.nmacCritical++; }
    if (pMatch) { hitlTotal++; bucket.hitl++; }
    if (yMatch) { abortTotal++; bucket.abort++; }
    if (gMatch) { routineTotal++; bucket.routine++; }
    if (ev.collision) { collisionTotal++; bucket.collisions++; }
    accumulateEventOpsKpis(opsAcc, ev);
    if (act) {
      bucket.active++;
      activeEvents.push(ev);
      activeIndices.push(i);
      activePts.push(eventPointForSpatialMode(ev, nf.spatialMode));
    }
  }

  const scenarioMetrics = (sc) => {
    const hrs = sc.durationHours > 0 ? sc.durationHours : 0;
    const c = perScenarioCounts.get(sc.sIdx);
    if (!(hrs > 0) || !c) return null;
    const landings = sc.totalLandings > 0 ? sc.totalLandings / hrs : sc.landingsPerHr;
    return {
      nmacPerHr: c.nmac / hrs,
      nmacCriticalPerHr: c.nmacCritical / hrs,
      towerHitlPerHr: c.hitl / hrs,
      pilotAbortPerHr: c.abort / hrs,
      routineSmmPerHr: c.routine / hrs,
      landingsPerHr: landings,
      activePerHr: c.active / hrs,
      collisionsPerHr: c.collisions / hrs,
    };
  };

  const summary = {
    runs: scenarioList.length,
    hours: r3(hours),
    allPairHours: r3(allPairHours),
    landingsPerHr: hours > 0 ? r3(landingsWeighted / hours) : 0,
    tierCounts: [routineTotal, abortTotal, hitlTotal, nmacCritTotal],
    nmacPerHr: poissonRateCI95(nmacTotal, hours),
    nmacCriticalPerHr: poissonRateCI95(nmacCritTotal, hours),
    towerHitlPerHr: poissonRateCI95(hitlTotal, hours),
    pilotAbortPerHr: poissonRateCI95(abortTotal, hours),
    routineSmmPerHr: poissonRateCI95(routineTotal, hours),
    activePerHr: poissonRateCI95(activeEvents.length, hours),
    collisionsPerHr: poissonRateCI95(collisionTotal, hours),
    ...finalizeOpsKpis(opsAcc, hours),
  };

  return {
    scenarios: scenarioList,
    hours,
    allPairHours,
    activeEvents,
    activeIndices,
    activePts,
    scenarioMetrics,
    summary,
  };
}

/**
 * Two-sample Welch's t 95% confidence interval for `mean(valsA) - mean(valsB)` using Welch-Satterthwaite
 * degrees of freedom and the same Student-t critical lookup as `hotspot-aggregate.js`.
 */
export function welchDiffCI95(valsA, valsB) {
  const a = Array.isArray(valsA) ? valsA.filter(Number.isFinite) : [];
  const b = Array.isArray(valsB) ? valsB.filter(Number.isFinite) : [];
  const nA = a.length;
  const nB = b.length;
  if (nA === 0 || nB === 0) {
    return {
      n: 0, nA, nB, df: 0, mean: 0, meanA: 0, meanB: 0, sdA: 0, sdB: 0, se: 0, lo: 0, hi: 0, ciKind: 'welch_unpaired',
    };
  }
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < nA; i++) sumA += a[i];
  for (let i = 0; i < nB; i++) sumB += b[i];
  const meanA = sumA / nA;
  const meanB = sumB / nB;
  const mean = meanA - meanB;
  if (nA < 2 || nB < 2) {
    return {
      n: Math.min(nA, nB),
      nA,
      nB,
      df: 0,
      mean: r3(mean),
      meanA: r3(meanA),
      meanB: r3(meanB),
      sdA: 0,
      sdB: 0,
      se: 0,
      lo: r3(mean),
      hi: r3(mean),
      ciKind: 'welch_unpaired',
    };
  }
  let ssA = 0;
  let ssB = 0;
  for (let i = 0; i < nA; i++) {
    const d = a[i] - meanA;
    ssA += d * d;
  }
  for (let i = 0; i < nB; i++) {
    const d = b[i] - meanB;
    ssB += d * d;
  }
  const varA = ssA / (nA - 1);
  const varB = ssB / (nB - 1);
  const vA = varA / nA;
  const vB = varB / nB;
  const vSum = vA + vB;
  const se = Math.sqrt(vSum);
  let df;
  if (vSum <= 0) {
    df = nA + nB - 2;
  } else {
    const denom = (vA * vA) / (nA - 1) + (vB * vB) / (nB - 1);
    df = denom > 0 ? (vSum * vSum) / denom : (nA + nB - 2);
  }
  const half = se > 0 ? tCrit95(df) * se : 0;
  return {
    n: Math.min(nA, nB),
    nA,
    nB,
    df: r1(df),
    mean: r3(mean),
    meanA: r3(meanA),
    meanB: r3(meanB),
    sdA: r3(Math.sqrt(varA)),
    sdB: r3(Math.sqrt(varB)),
    se: r3(se),
    lo: r3(mean - half),
    hi: r3(mean + half),
    ciKind: 'welch_unpaired',
  };
}

/**
 * Resolves paired delta slices `(sliceA, sliceB)` and computes a signed KDE difference grid (`valA - valB`)
 * plus paired 95% Student-t CI KPI deltas (`pairedDiffCI95`), Welch two-sample 95% CI fallback (`welchDiffCI95`),
 * and top-8 clusters for Slice A.
 *
 * `datasetA` is the minuend (primary dataset; for `design_b_minus_a`, the Candidate / Treatment B dataset) and
 * `datasetB` is the optional subtrahend (Baseline Design A / Shelf A for `design_b_minus_a`).
 */
export function computeDeltaSlice(datasetA, datasetB, filter = {}, deltaPreset = 'tower_on_minus_off', opts = {}) {
  if (!datasetA || !Array.isArray(datasetA.scenarios)) {
    throw new Error('Cannot compute delta comparison: primary dataset is missing.');
  }
  const canonicalPreset = deltaPreset === 'shelf_b_minus_a' ? 'design_b_minus_a' : deltaPreset;
  const nf = normalizeFilter(filter);
  const gridKind = opts?.gridKind === 'zoom' ? 'zoom' : 'full';
  const gridSpec = gridKind === 'zoom' ? ZOOM_GRID_SPEC : FULL_GRID_SPEC;
  const repOf = (sc) => (Number.isInteger(sc.repeatIdx) ? sc.repeatIdx : sc.seed);
  const seedOrRep = (sc) => (Number.isFinite(sc.seed) ? sc.seed : repOf(sc));
  const wavesOf = (sc) => normalizeArrivalWaves(sc.arrivalWaves);
  const formOf = (sc) => normalizeFormationShare(sc.formationShare);

  const srcA = datasetA;
  let srcB = datasetA;
  let listA = [];
  let listB = [];
  let labelA = 'Slice A';
  let labelB = 'Slice B';
  let pairKeyFn = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${sc.towerMode}_${sc.errorProfile}_${scenarioOpsKey(sc)}_${repOf(sc)}`;
  let fallbackKeyFn = null;

  const scAAll = srcA.scenarios;

  if (canonicalPreset === 'tower_on_minus_off') {
    labelA = 'Tower ON';
    labelB = 'Tower OFF';
    const base = scAAll.filter(
      (sc) => sc.grobs > 0 && scenarioMatchesFacets(sc, { fleetMix: nf.fleetMix, wind: nf.wind, tower: null, tempTag: nf.tempTag, errorProfile: nf.errorProfile, pilotProfile: nf.pilotProfile }),
    );
    listA = base.filter((sc) => sc.towerMode === 'on');
    listB = base.filter((sc) => sc.towerMode === 'off');
    pairKeyFn = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${sc.errorProfile}_${scenarioOpsKey(sc)}_${repOf(sc)}`;
  } else if (canonicalPreset === 'rxw_minus_hw' || canonicalPreset === 'lxw_minus_hw') {
    const isRxw = canonicalPreset === 'rxw_minus_hw';
    const hasStudyPair = scAAll.some((sc) => sc.windBucket === (isRxw ? 'rxw_25' : 'lxw_25'))
      && scAAll.some((sc) => sc.windBucket === 'hw_10');
    const windA = hasStudyPair ? (isRxw ? 'rxw_25' : 'lxw_25') : (isRxw ? 'right_xwind' : 'left_xwind');
    const windB = hasStudyPair ? 'hw_10' : 'headwind';
    labelA = hasStudyPair
      ? (isRxw ? 'Right Xwind (019°M / 25 kt)' : 'Left Xwind (199°M / 25 kt)')
      : (isRxw ? 'Right Xwind' : 'Left Xwind');
    labelB = hasStudyPair ? 'Headwind (289°M / 10 kt)' : 'Headwind';
    const base = scAAll.filter(
      (sc) => scenarioMatchesFacets(sc, { fleetMix: nf.fleetMix, wind: null, tower: nf.tower, tempTag: nf.tempTag, errorProfile: nf.errorProfile, pilotProfile: nf.pilotProfile }),
    );
    listA = base.filter((sc) => sc.windBucket === windA);
    listB = base.filter((sc) => sc.windBucket === windB);
    pairKeyFn = (sc) => `${sc.harvards}_${sc.grobs}_${sc.towerMode}_${sc.errorProfile}_${scenarioOpsKey(sc)}_${repOf(sc)}`;
  } else if (canonicalPreset === 'error_on_minus_off') {
    labelA = 'Student Error (est.)';
    labelB = 'Procedural (No Error)';
    const base = scAAll.filter(
      (sc) => scenarioMatchesFacets(sc, { fleetMix: nf.fleetMix, wind: nf.wind, tower: nf.tower, tempTag: nf.tempTag, errorProfile: null, pilotProfile: null }),
    );
    const candA = base.filter(isScenarioErrorOn);
    const candB = base.filter((sc) => !isScenarioErrorOn(sc));
    const cellKey = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${sc.towerMode}_${scenarioOpsKey(sc, { exclude: ['pilotProfile'] })}`;
    const cellsA = new Set(candA.map(cellKey));
    const cellsB = new Set(candB.map(cellKey));
    listA = candA.filter((sc) => cellsB.has(cellKey(sc)));
    listB = candB.filter((sc) => cellsA.has(cellKey(sc)));
    const activePilotProfilesA = [...new Set(listA.map((sc) => sc.pilotProfile).filter(isPilotProfileActive))];
    if (activePilotProfilesA.length > 0) {
      const hasLegacyOnlyA = listA.some((sc) => !isPilotProfileActive(sc.pilotProfile));
      labelA = activePilotProfilesA.length === 1 && !hasLegacyOnlyA
        ? `${PILOT_PROFILES[activePilotProfilesA[0]]?.label ?? activePilotProfilesA[0]} (est.)`
        : 'Pilot Error / OODA (est.)';
    }
    pairKeyFn = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${sc.towerMode}_${scenarioOpsKey(sc, { exclude: ['pilotProfile'] })}_${repOf(sc)}`;
  } else if (canonicalPreset === 'mixed_minus_harvard_only') {
    labelA = 'Mixed Fleet (H + G)';
    labelB = 'Harvards-Only (0G)';
    const towerTarget = nf.tower === 'off' ? 'off' : 'on';
    const hasTowerOff0G = scAAll.some((sc) => sc.grobs === 0 && sc.towerMode === 'off');
    const effTower = towerTarget === 'off' && !hasTowerOff0G ? 'on' : towerTarget;
    const base = scAAll.filter(
      (sc) => sc.towerMode === effTower && scenarioMatchesFacets(sc, { fleetMix: null, wind: nf.wind, tower: null, tempTag: nf.tempTag, errorProfile: nf.errorProfile, pilotProfile: nf.pilotProfile }),
    );
    const wantMix = nf.fleetMix && !/_0G$/.test(nf.fleetMix) ? nf.fleetMix : null;
    const candA = base.filter((sc) => sc.grobs > 0 && (!wantMix || sc.fleetMixKey === wantMix));
    const candB = base.filter((sc) => sc.grobs === 0);
    const hSetA = new Set(candA.map((sc) => sc.harvards));
    const hSetB = new Set(candB.map((sc) => sc.harvards));
    const hasMatchingH = [...hSetA].some((h) => hSetB.has(h));
    if (hasMatchingH) {
      listA = candA.filter((sc) => hSetB.has(sc.harvards));
      listB = candB.filter((sc) => hSetA.has(sc.harvards));
      pairKeyFn = (sc) => `${sc.harvards}_${sc.windBucket}_${sc.errorProfile}_${scenarioOpsKey(sc)}_${repOf(sc)}`;
    } else {
      // Legacy Rev 2 `core` fallback where harvard_only has N = H + G sharing the exact same seed.
      listA = candA;
      listB = candB;
      pairKeyFn = (sc) => `${wavesOf(sc)}_${formOf(sc)}_${sc.seed}`;
    }
  } else if (canonicalPreset === 'design_b_minus_a') {
    if (!datasetB || !Array.isArray(datasetB.scenarios)) {
      throw new Error('Cannot compute Design B − A delta: no pinned Baseline (A) dataset is loaded.');
    }
    srcB = datasetB;
    labelA = cleanStr(opts?.labelA, '', 120) || srcA.meta?.designLabel || srcA.fileName || 'Design B (Current)';
    labelB = cleanStr(opts?.labelB, '', 120) || srcB.meta?.designLabel || srcB.fileName || 'Design A (Pinned)';
    listA = srcA.scenarios.filter((sc) => scenarioMatchesFacets(sc, nf));
    listB = srcB.scenarios.filter((sc) => scenarioMatchesFacets(sc, nf));
    const sharedMask = computeSharedOpsMask(listA, listB);
    const opTags = (sc) => scenarioOpsKey(sc, { mask: sharedMask });
    // Require exact RNG seed match for cross-run CRN pairing (plus matching tempTag/pilotProfile/pflMode when overlapping so multi-arm runs never collapse CRN keys).
    pairKeyFn = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${sc.windFromMagDeg}_${sc.windKt}_${sc.towerMode}_${sc.errorProfile}_${opTags(sc)}_${seedOrRep(sc)}`;
    fallbackKeyFn = (sc) => `${sc.harvards}_${sc.grobs}_${sc.towerMode}_${sc.errorProfile}_${opTags(sc)}_${sc.seed}`;
  } else {
    throw new Error(`Unknown delta comparison preset "${String(deltaPreset)}".`);
  }

  const sideA = buildDeltaSide(srcA, listA, nf);
  const sideB = buildDeltaSide(srcB, listB, nf);

  // Pair scenario metrics by pairKeyFn (grouping multi-G mixed scenarios per control key to keep observations independent).
  const groupMetrics = (list, metricsFn, keyFn) => {
    const grouped = new Map();
    for (let i = 0; i < list.length; i++) {
      const sc = list[i];
      const m = metricsFn(sc);
      if (!m) continue;
      const key = keyFn(sc);
      let arr = grouped.get(key);
      if (!arr) { arr = []; grouped.set(key, arr); }
      arr.push(m);
    }
    const meanByKey = new Map();
    for (const [key, arr] of grouped.entries()) {
      if (arr.length === 1) {
        meanByKey.set(key, arr[0]);
      } else {
        const avg = {};
        for (const k of DELTA_KPI_KEYS) {
          let sum = 0;
          for (let j = 0; j < arr.length; j++) sum += arr[j][k];
          avg[k] = sum / arr.length;
        }
        meanByKey.set(key, avg);
      }
    }
    return meanByKey;
  };

  const crnListA = canonicalPreset === 'design_b_minus_a'
    ? sideA.scenarios.filter((sc) => sc.hasExplicitSeed !== false)
    : sideA.scenarios;
  const crnListB = canonicalPreset === 'design_b_minus_a'
    ? sideB.scenarios.filter((sc) => sc.hasExplicitSeed !== false)
    : sideB.scenarios;

  let mapA = groupMetrics(crnListA, sideA.scenarioMetrics, pairKeyFn);
  let mapB = groupMetrics(crnListB, sideB.scenarioMetrics, pairKeyFn);
  // Secondary seed-only pairing fallback for design_b_minus_a if wind labels differ slightly between sweeps.
  if (canonicalPreset === 'design_b_minus_a') {
    let overlap = 0;
    for (const k of mapA.keys()) if (mapB.has(k)) overlap++;
    if (overlap === 0 && crnListA.length > 0 && crnListB.length > 0 && fallbackKeyFn) {
      mapA = groupMetrics(crnListA, sideA.scenarioMetrics, fallbackKeyFn);
      mapB = groupMetrics(crnListB, sideB.scenarioMetrics, fallbackKeyFn);
    }
  }

  const deltaBuckets = Object.fromEntries(DELTA_KPI_KEYS.map((k) => [k, []]));
  let pairedSeeds = 0;
  for (const [key, mA] of mapA.entries()) {
    const mB = mapB.get(key);
    if (!mB) continue;
    pairedSeeds++;
    for (const k of DELTA_KPI_KEYS) {
      if (Number.isFinite(mA[k]) && Number.isFinite(mB[k])) {
        deltaBuckets[k].push(mA[k] - mB[k]);
      }
    }
  }

  const pairedKpis = {};
  for (const k of DELTA_KPI_KEYS) pairedKpis[k] = pairedDiffCI95(deltaBuckets[k]);

  // Compute Welch two-sample unpaired 95% t-CIs from per-scenario rates of sideA and sideB.
  const valsAByKey = Object.fromEntries(DELTA_KPI_KEYS.map((k) => [k, []]));
  const valsBByKey = Object.fromEntries(DELTA_KPI_KEYS.map((k) => [k, []]));
  let validNA = 0;
  let validNB = 0;
  for (let i = 0; i < sideA.scenarios.length; i++) {
    const m = sideA.scenarioMetrics(sideA.scenarios[i]);
    if (!m) continue;
    validNA++;
    for (const k of DELTA_KPI_KEYS) {
      if (Number.isFinite(m[k])) valsAByKey[k].push(m[k]);
    }
  }
  for (let i = 0; i < sideB.scenarios.length; i++) {
    const m = sideB.scenarioMetrics(sideB.scenarios[i]);
    if (!m) continue;
    validNB++;
    for (const k of DELTA_KPI_KEYS) {
      if (Number.isFinite(m[k])) valsBByKey[k].push(m[k]);
    }
  }
  const welchKpis = {};
  for (const k of DELTA_KPI_KEYS) {
    welchKpis[k] = welchDiffCI95(valsAByKey[k], valsBByKey[k]);
  }

  const hasWelch = validNA >= 2 && validNB >= 2;
  const ciKind = pairedSeeds >= 2 ? 'paired_crn' : (hasWelch ? 'welch_unpaired' : 'none');
  const kpis = pairedSeeds >= 2 ? pairedKpis : (hasWelch ? welchKpis : pairedKpis);

  const unpairedDiffs = {
    nmacPerHr: r3(sideA.summary.nmacPerHr.rate - sideB.summary.nmacPerHr.rate),
    nmacCriticalPerHr: r3(sideA.summary.nmacCriticalPerHr.rate - sideB.summary.nmacCriticalPerHr.rate),
    towerHitlPerHr: r3(sideA.summary.towerHitlPerHr.rate - sideB.summary.towerHitlPerHr.rate),
    pilotAbortPerHr: r3(sideA.summary.pilotAbortPerHr.rate - sideB.summary.pilotAbortPerHr.rate),
    routineSmmPerHr: r3(sideA.summary.routineSmmPerHr.rate - sideB.summary.routineSmmPerHr.rate),
    landingsPerHr: r3(sideA.summary.landingsPerHr - sideB.summary.landingsPerHr),
    activePerHr: r3(sideA.summary.activePerHr.rate - sideB.summary.activePerHr.rate),
    collisionsPerHr: r3(sideA.summary.collisionsPerHr.rate - sideB.summary.collisionsPerHr.rate),
  };

  const gridA = kdeToFloat32Grid(sideA.activePts, gridSpec, sideA.hours);
  const gridB = kdeToFloat32Grid(sideB.activePts, gridSpec, sideB.hours);
  const len = gridA.values.length;
  const values = new Float32Array(len);
  let maxAbsVal = 0;
  for (let i = 0; i < len; i++) {
    const d = gridA.values[i] - gridB.values[i];
    values[i] = d;
    const absD = d < 0 ? -d : d;
    if (absD > maxAbsVal) maxAbsVal = absD;
  }

  const deltaGrid = {
    nx: gridA.nx,
    ny: gridA.ny,
    xMin: gridA.xMin,
    xMax: gridA.xMax,
    yMin: gridA.yMin,
    yMax: gridA.yMax,
    maxAbsVal: Math.round(maxAbsVal * 1e6) / 1e6,
    countA: gridA.count,
    countB: gridB.count,
    hoursA: r3(sideA.hours),
    hoursB: r3(sideB.hours),
    values,
  };

  const clustersA = enrichClustersForReplay(
    clusterHotSpots3D(sideA.activeEvents, srcA.scenarios, {
      topN: 8,
      denomHours: sideA.hours,
      denomPairHours: sideA.allPairHours,
      coordMode: nf.spatialMode === 'trigger' ? 'trigger' : 'cpa_or_trigger',
    }),
    srcA.scenarios,
    sideA.activeEvents,
  );
  // Sample local signed delta density at each cluster anchor so Delta badges/arrows reflect Blue (-Δ) vs Orange (+Δ) accurately.
  for (let i = 0; i < clustersA.length; i++) {
    const cl = clustersA[i];
    const pt = nf.spatialMode === 'trigger'
      ? (cl.meanTrigger ?? cl.centroid)
      : (cl.meanCpa ?? cl.centroid ?? cl.meanTrigger);
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      const gx = Math.floor(((pt.x - deltaGrid.xMin) / (deltaGrid.xMax - deltaGrid.xMin)) * deltaGrid.nx);
      const gy = Math.floor(((pt.y - deltaGrid.yMin) / (deltaGrid.yMax - deltaGrid.yMin)) * deltaGrid.ny);
      if (gx >= 0 && gx < deltaGrid.nx && gy >= 0 && gy < deltaGrid.ny) {
        cl.deltaDensity = deltaGrid.values[gy * deltaGrid.nx + gx];
      }
    }
  }

  const slimByIdxA = new Array(srcA.scenarios.length);
  for (let i = 0; i < sideA.scenarios.length; i++) {
    const sc = sideA.scenarios[i];
    slimByIdxA[sc.sIdx] = slimScenarioForReplay(sc);
  }
  const collisionsA = [];
  const nonColPairsA = [];
  for (let i = 0; i < sideA.activeEvents.length; i++) {
    const ev = sideA.activeEvents[i];
    const idx = sideA.activeIndices[i];
    if (ev.collision) collisionsA.push(serializeEventForUI(ev, idx, slimByIdxA));
    else nonColPairsA.push({ ev, idx });
  }
  const sampleLimitA = Math.max(0, 800 - collisionsA.length);
  const sampleEventsA = [
    ...collisionsA,
    ...evenlyStridedSample(nonColPairsA, sampleLimitA).map(({ ev, idx }) => serializeEventForUI(ev, idx, slimByIdxA)),
  ];

  // Compute true signed Vertical Delta grids (Slice A minus Slice B) for both corridors (Must-Fix #5).
  const vertA = computeVerticalProfile(sideA.activeEvents, sideA.hours);
  const vertB = computeVerticalProfile(sideB.activeEvents, sideB.hours);
  const diffVerticalCorridor = (gA, gB) => {
    const n = (gA?.nx ?? 0) * (gA?.ny ?? 0);
    const outVals = new Float32Array(n);
    const qA = gA?.valuesQ16 ?? [];
    const qB = gB?.valuesQ16 ?? [];
    const sA = (gA?.maxVal ?? 0) > 0 ? gA.maxVal / 65535 : 0;
    const sB = (gB?.maxVal ?? 0) > 0 ? gB.maxVal / 65535 : 0;
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const d = (qA[i] ?? 0) * sA - (qB[i] ?? 0) * sB;
      outVals[i] = d;
      const ad = d < 0 ? -d : d;
      if (ad > peak) peak = ad;
    }
    const totalCountA = gA.corridorCount ?? gA.count ?? 0;
    const totalCountB = gB.corridorCount ?? gB.count ?? 0;
    const rateA = sideA.hours > 0 ? r3(totalCountA / sideA.hours) : 0;
    const rateB = sideB.hours > 0 ? r3(totalCountB / sideB.hours) : 0;
    return {
      nx: gA.nx,
      ny: gA.ny,
      xMin: gA.xMin,
      xMax: gA.xMax,
      yMin: gA.yMin,
      yMax: gA.yMax,
      countA: gA.count ?? 0,
      countB: gB.count ?? 0,
      totalCountA,
      totalCountB,
      hoursA: r3(sideA.hours),
      hoursB: r3(sideB.hours),
      rateA,
      rateB,
      deltaRate: r3(rateA - rateB),
      maxAbsVal: Math.round(peak * 1e6) / 1e6,
      values: outVals,
    };
  };
  const vertical = {
    isDelta: true,
    runwayCorridor: diffVerticalCorridor(vertA.runwayCorridor, vertB.runwayCorridor),
    downwindCorridor: diffVerticalCorridor(vertA.downwindCorridor, vertB.downwindCorridor),
    northCountA: vertA.northCount ?? 0,
    northCountB: vertB.northCount ?? 0,
    hoursA: r3(sideA.hours),
    hoursB: r3(sideB.hours),
  };

  return {
    preset: canonicalPreset,
    labelA,
    labelB,
    gridSpec: {
      id: gridSpec.id,
      xMin: gridSpec.xMin,
      xMax: gridSpec.xMax,
      yMin: gridSpec.yMin,
      yMax: gridSpec.yMax,
      cellFt: gridSpec.cellFt,
      sigmaFt: gridSpec.sigmaFt,
    },
    deltaGrid,
    pairedSeeds,
    isPaired: pairedSeeds >= 2,
    ciKind,
    nA: validNA,
    nB: validNB,
    kpis,
    pairedKpis,
    welchKpis,
    sliceA: sideA.summary,
    sliceB: sideB.summary,
    kpisA: sideA.summary,
    kpisB: sideB.summary,
    unpairedDiffs,
    clustersA,
    clusters: clustersA,
    collisionsA,
    collisions: collisionsA,
    sampleEventsA,
    vertical,
  };
}

const SHELF_HEADLINE_CACHE = new WeakMap();

/** Ensures shelf tracking fields exist on a worker state object (defensive for legacy callers). */
function ensureShelfState(state) {
  if (!Array.isArray(state.shelf)) state.shelf = [];
  if (!Number.isInteger(state.nextShelfSeq) || state.nextShelfSeq < 1) state.nextShelfSeq = 1;
  if (state.activeId === undefined) state.activeId = null;
  if (state.compareAId === undefined) state.compareAId = null;
  if (state.compareBId === undefined) state.compareBId = null;
  return state;
}

function findShelfEntry(state, runId) {
  if (!runId || !Array.isArray(state?.shelf)) return null;
  for (let i = 0; i < state.shelf.length; i++) {
    if (state.shelf[i].id === runId) return state.shelf[i];
  }
  return null;
}

function deriveShelfLabel(explicitLabel, dataset, fileName) {
  const explicit = cleanStr(explicitLabel, '', 60);
  if (explicit) return explicit;
  const dl = cleanStr(dataset?.meta?.designLabel, '', 60);
  const strippedFile = cleanStr(fileName || dataset?.fileName || '', '', 160)
    .replace(/\.hotspot\.json(?:\.gz)?$/i, '')
    .replace(/\.json(?:\.gz)?$/i, '')
    .replace(/\.gz$/i, '')
    .trim()
    .slice(0, 60);
  if (dl && dl.toLowerCase() !== 'campaign') return dl;
  if (strippedFile) return strippedFile;
  return dl || 'Run';
}

function computeHasComparePair(state) {
  if (!state) return false;
  const hasShelfPair = Boolean(
    state.compareAId
    && state.compareBId
    && state.compareAId !== state.compareBId
    && findShelfEntry(state, state.compareAId)
    && findShelfEntry(state, state.compareBId),
  );
  return hasShelfPair || Boolean(state.pinnedA);
}

function metaFlagsFromState(state) {
  return {
    hasPinnedA: Boolean(state?.pinnedA),
    hasComparePair: computeHasComparePair(state),
  };
}

function activeMetaFromState(state) {
  const active = findShelfEntry(state, state?.activeId);
  if (active) {
    return summarizeDatasetMeta(active.dataset, active.fileName, metaFlagsFromState(state));
  }
  if (state?.main) {
    return summarizeDatasetMeta(state.main, state.main.fileName, metaFlagsFromState(state));
  }
  return null;
}

/** Computes & caches lightweight headline metrics and facet lists across ALL scenarios of an immutable dataset. */
function computeDatasetHeadlineSummary(dataset) {
  if (dataset && typeof dataset === 'object' && SHELF_HEADLINE_CACHE.has(dataset)) {
    return SHELF_HEADLINE_CACHE.get(dataset);
  }
  const scenarios = dataset?.scenarios ?? [];
  const events = dataset?.events ?? [];
  const fleetSet = new Set();
  const windSet = new Set();
  const towerSet = new Set();
  const tempSet = new Set();
  const errSet = new Set();
  const pilotSet = new Set();
  const pflSet = new Set();
  const waveSet = new Set();
  const formSet = new Set();

  let hours = 0;
  let landingsWeighted = 0;
  const opsAcc = createOpsKpiAccumulator();
  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    hours += sc.durationHours;
    landingsWeighted += sc.totalLandings > 0 ? sc.totalLandings : (sc.landingsPerHr * sc.durationHours);
    accumulateScenarioOpsKpis(opsAcc, sc);
    fleetSet.add(sc.fleetMixKey);
    windSet.add(sc.windBucket);
    towerSet.add(sc.towerMode);
    tempSet.add(normalizeTempTag(sc.tempTag, sc.fieldTempC));
    errSet.add(sc.errorProfile);
    pilotSet.add(sc.pilotProfile ?? 'ideal');
    pflSet.add(sc.pflMode ?? 'off');
    waveSet.add(normalizeArrivalWaves(sc.arrivalWaves));
    formSet.add(normalizeFormationShare(sc.formationShare));
  }

  let redCount = 0;
  let nmacCount = 0;
  let hitlCount = 0;
  let abortCount = 0;
  let routineCount = 0;
  let collisions = 0;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (isRedEvent(ev)) redCount++;
    if (ev.nmac) nmacCount++;
    if (isPurpleEvent(ev)) hitlCount++;
    if (isYellowEvent(ev)) abortCount++;
    if (isGreenEvent(ev, false)) routineCount++;
    if (ev.collision) collisions++;
    accumulateEventOpsKpis(opsAcc, ev);
    if (scenarios.length === 0) {
      if (ev.fleetMixKey) fleetSet.add(ev.fleetMixKey);
      if (ev.windBucket) windSet.add(ev.windBucket);
      if (ev.towerMode) towerSet.add(ev.towerMode);
      if (ev.tempTag) tempSet.add(normalizeTempTag(ev.tempTag));
      if (ev.errorProfile) errSet.add(ev.errorProfile);
      if (ev.pilotProfile) pilotSet.add(ev.pilotProfile);
    }
  }

  const rate = (cnt) => (hours > 0 ? r3(cnt / hours) : 0);
  const towerModes = [...towerSet].sort((a, b) => (a === 'on' ? 0 : 1) - (b === 'on' ? 0 : 1));
  const tempTags = [...tempSet].sort((a, b) => {
    const ia = TEMP_TAG_SORT_ORDER.indexOf(a);
    const ib = TEMP_TAG_SORT_ORDER.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });
  const errorProfiles = [...errSet].sort((a, b) => {
    const ra = a === 'none' ? 0 : a === 'student' ? 1 : 2;
    const rb = b === 'none' ? 0 : b === 'student' ? 1 : 2;
    return (ra - rb) || a.localeCompare(b);
  });
  const pilotProfiles = [...pilotSet].sort((a, b) => {
    const ia = PILOT_PROFILE_SORT_ORDER.indexOf(a);
    const ib = PILOT_PROFILE_SORT_ORDER.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });

  const pflModes = [...pflSet].sort((a, b) => {
    const ia = PFL_MODES.indexOf(a);
    const ib = PFL_MODES.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });
  const arrivalWavesModes = [...waveSet].sort((a, b) => {
    const ia = ARRIVAL_WAVE_MODES.indexOf(a);
    const ib = ARRIVAL_WAVE_MODES.indexOf(b);
    return ((ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)) || a.localeCompare(b);
  });
  const formationShares = [...formSet].sort((a, b) => a - b);

  const computed = {
    schemaVersion: dataset?.schemaVersion ?? HOTSPOT_SCHEMA_VERSION,
    totalRuns: scenarios.length,
    totalMeasuredHours: r3(hours),
    totalEvents: events.length,
    headline: {
      nmacCriticalPerHr: rate(redCount),
      nmacPerHr: rate(nmacCount),
      towerHitlPerHr: rate(hitlCount),
      pilotAbortPerHr: rate(abortCount),
      routineSmmPerHr: rate(routineCount),
      landingsPerHr: hours > 0 ? r3(landingsWeighted / hours) : 0,
      collisions,
      ...finalizeOpsKpis(opsAcc, hours),
    },
    winds: sortWindBuckets(windSet),
    fleetMixes: sortFleetMixKeys(fleetSet),
    towerModes,
    tempTags,
    errorProfiles,
    pilotProfiles,
    pflModes,
    arrivalWavesModes,
    formationShares,
  };
  if (dataset && typeof dataset === 'object') {
    SHELF_HEADLINE_CACHE.set(dataset, computed);
  }
  return computed;
}

/** Summarizes a single shelf run entry with lightweight headline rates across all scenarios. */
export function summarizeShelfEntry(entry, state = null) {
  const base = computeDatasetHeadlineSummary(entry?.dataset);
  return {
    id: entry?.id ?? '',
    label: entry?.label ?? '',
    preset: cleanStr(entry?.dataset?.meta?.preset || '', '', 64) || null,
    fileName: cleanStr(entry?.fileName || entry?.dataset?.fileName || '', '', 200),
    schemaVersion: base.schemaVersion,
    totalRuns: base.totalRuns,
    totalMeasuredHours: base.totalMeasuredHours,
    totalEvents: base.totalEvents,
    headline: { ...base.headline },
    isActive: Boolean(state && state.activeId === entry?.id),
    isCompareA: Boolean(state && state.compareAId === entry?.id),
    isCompareB: Boolean(state && state.compareBId === entry?.id),
    winds: base.winds.slice(),
    fleetMixes: base.fleetMixes.slice(),
    towerModes: base.towerModes.slice(),
    tempTags: (base.tempTags ?? []).slice(),
    errorProfiles: base.errorProfiles.slice(),
    pilotProfiles: base.pilotProfiles.slice(),
    pflModes: base.pflModes.slice(),
    arrivalWavesModes: (base.arrivalWavesModes ?? []).slice(),
    formationShares: (base.formationShares ?? []).slice(),
  };
}

/** Summarizes the entire Multi-Run Comparison Shelf state. */
export function summarizeShelf(state) {
  const shelf = Array.isArray(state?.shelf) ? state.shelf : [];
  return {
    maxRuns: MAX_SHELF_RUNS,
    activeId: state?.activeId ?? null,
    compareAId: state?.compareAId ?? null,
    compareBId: state?.compareBId ?? null,
    runs: shelf.map((entry) => summarizeShelfEntry(entry, state)),
  };
}

/**
 * Syncs legacy single-slot fields (`main`, `mainExtra`, `pinnedA`) from the Comparison Shelf so all
 * existing callers stay 100% backward-compatible.
 */
export function syncLegacySlotsFromShelf(state) {
  if (!state || typeof state !== 'object') return;
  const shelf = Array.isArray(state.shelf) ? state.shelf : [];
  const active = findShelfEntry(state, state.activeId);
  state.main = active ? active.dataset : null;
  state.mainExtra = active ? (active.extra ?? null) : null;
  const entryA = findShelfEntry(state, state.compareAId);
  const entryB = findShelfEntry(state, state.compareBId);
  if (entryA && entryB && entryA.id !== entryB.id) {
    state.pinnedA = entryA.dataset;
  } else {
    state.pinnedA = null;
  }
}

/** Appends a normalized dataset onto the shelf, updates active & smart A/B compare pointers, and syncs legacy slots. */
function appendEntryToShelf(state, { dataset, extra = null, fileName = '', label = '', makeActive = true }) {
  ensureShelfState(state);
  const id = `run_${state.nextShelfSeq++}`;
  const entry = {
    id,
    label: deriveShelfLabel(label, dataset, fileName),
    fileName: cleanStr(fileName || dataset?.fileName || '', '', 200),
    dataset,
    extra: extra ?? null,
    loadedAt: Date.now(),
  };
  state.shelf.push(entry);

  if (makeActive !== false || !findShelfEntry(state, state.activeId)) {
    state.activeId = entry.id;
  }
  if (state.shelf.length === 1) {
    state.compareAId = entry.id;
    state.compareBId = null;
  } else {
    if (!findShelfEntry(state, state.compareAId) || state.compareAId === entry.id) {
      const other = state.shelf.find((e) => e.id !== entry.id);
      state.compareAId = other ? other.id : entry.id;
    }
    state.compareBId = entry.id;
  }

  syncLegacySlotsFromShelf(state);
  return entry;
}

/** Serializes a normalized dataset (+ optional aggregate extra) into a transferable UTF-8 JSON ArrayBuffer. */
function buildExportJsonPayload(ds, extra = null, labelFallback = '') {
  const payload = {
    schemaVersion: ds.schemaVersion ?? HOTSPOT_SCHEMA_VERSION,
    generatedAt: ds.generatedAt ?? new Date().toISOString(),
    meta: ds.meta,
    ...(extra ? {
      geometry: extra.geometry,
      summary: extra.summary,
      fleetMatrix: extra.fleetMatrix,
      studyMatrix: extra.studyMatrix,
      clusters: extra.clusters,
    } : {}),
    scenarios: ds.scenarios,
    events: ds.events,
    ...(isPlainObject(ds.replaySnapshots) && Object.keys(ds.replaySnapshots).length > 0
      ? { replaySnapshots: ds.replaySnapshots }
      : {}),
  };
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
  const baseName = cleanStr(ds.fileName, '', 160).replace(/\.gz$/i, '');
  const safeFallback = cleanStr(labelFallback, '', 80).replace(/[^a-zA-Z0-9._-]+/g, '_');
  const fileName = baseName && /\.hotspot\.json$/i.test(baseName)
    ? baseName
    : `${safeFallback || cleanStr(ds.meta?.designLabel, 'hotspot', 80) || 'hotspot'}.hotspot.json`;
  return { buffer, fileName };
}

/** Creates an isolated worker state store holding legacy slots plus the Multi-Run Comparison Shelf. */
export function createWorkerState() {
  return {
    main: null,
    mainExtra: null,
    pinnedA: null,
    shelf: [],
    nextShelfSeq: 1,
    activeId: null,
    compareAId: null,
    compareBId: null,
  };
}

/**
 * Pure message dispatcher for all Hot-Spot Worker commands.
 * Used identically inside the browser Web Worker and in Node verification scripts.
 */
export async function handleWorkerMessage(state, msg, { postProgress = null } = {}) {
  ensureShelfState(state);
  const m = isPlainObject(msg) ? msg : {};
  const cmd = m.cmd ?? m.type ?? m.action;
  const resolveSlot = (slot) => (slot === 'pinnedA' ? 'pinnedA' : 'main');

  try {
    switch (cmd) {
      case 'loadFile': {
        const slot = resolveSlot(m.slot);
        const fileName = cleanStr(m.fileName, '', 200);
        const parsed = await parseMaybeGzipBuffer(m.buffer, fileName);
        const ds = validateAndNormalizeDataset(parsed, fileName);
        state[slot] = ds;
        if (slot === 'main') state.mainExtra = null;
        return {
          ok: true,
          slot,
          meta: summarizeDatasetMeta(ds, fileName, metaFlagsFromState(state)),
        };
      }

      case 'loadDataset': {
        const slot = resolveSlot(m.slot);
        const fileName = cleanStr(m.fileName, '', 200);
        const ds = validateAndNormalizeDataset(m.dataset, fileName);
        state[slot] = ds;
        if (slot === 'main') state.mainExtra = null;
        return {
          ok: true,
          slot,
          meta: summarizeDatasetMeta(ds, fileName, metaFlagsFromState(state)),
        };
      }

      case 'loadToShelf': {
        if (state.shelf.length >= MAX_SHELF_RUNS) {
          return {
            ok: false,
            error: `Shelf is full (${MAX_SHELF_RUNS} runs max). Remove a run before loading another.`,
          };
        }
        const fileName = cleanStr(m.fileName, '', 200);
        const parsed = await parseMaybeGzipBuffer(m.buffer, fileName);
        const ds = validateAndNormalizeDataset(parsed, fileName);
        const entry = appendEntryToShelf(state, {
          dataset: ds,
          extra: null,
          fileName,
          label: m.label,
          makeActive: m.makeActive !== false,
        });
        return {
          ok: true,
          runId: entry.id,
          shelf: summarizeShelf(state),
          meta: activeMetaFromState(state),
        };
      }

      case 'aggregateSweepToShelf': {
        if (!Array.isArray(m.results) || m.results.length === 0) {
          return { ok: false, error: 'No completed sweep runs to aggregate.' };
        }
        if (state.shelf.length >= MAX_SHELF_RUNS) {
          return {
            ok: false,
            error: `Shelf is full (${MAX_SHELF_RUNS} runs max). Remove a run before loading another.`,
          };
        }
        const sweepMeta = isPlainObject(m.meta) ? m.meta : {};
        const rawDataset = aggregateCampaign(m.results, sweepMeta);
        if (m.bakeSnapshots !== false) {
          try {
            rawDataset.replaySnapshots = bakeReplaySnapshotsForDataset(rawDataset, {
              maxSnapshots: 12,
              includeCollisions: true,
              includeTopN: true,
              maxTopNClusters: 6,
              maxExamplesPerCluster: 1,
            });
          } catch {
            // Non-fatal: browser sweep remains usable via live re-sim fallback
          }
        }
        const rawBase = cleanStr(sweepMeta.designLabel, '', 80) || cleanStr(m.label, '', 60) || 'browser_sweep';
        const fileName = `${rawBase}.hotspot.json`;
        const ds = validateAndNormalizeDataset(rawDataset, fileName);
        const extra = {
          geometry: rawDataset.geometry,
          summary: rawDataset.summary,
          fleetMatrix: rawDataset.fleetMatrix,
          studyMatrix: rawDataset.studyMatrix,
          clusters: rawDataset.clusters,
        };
        const entry = appendEntryToShelf(state, {
          dataset: ds,
          extra,
          fileName,
          label: m.label,
          makeActive: m.makeActive !== false,
        });
        return {
          ok: true,
          runId: entry.id,
          shelf: summarizeShelf(state),
          meta: activeMetaFromState(state),
        };
      }

      case 'selectShelfRun': {
        const runId = cleanStr(m.runId, '', 40);
        const entry = findShelfEntry(state, runId);
        if (!entry) {
          return { ok: false, error: `Shelf run "${runId}" was not found.` };
        }
        state.activeId = entry.id;
        syncLegacySlotsFromShelf(state);
        return {
          ok: true,
          runId: entry.id,
          shelf: summarizeShelf(state),
          meta: summarizeDatasetMeta(entry.dataset, entry.fileName, metaFlagsFromState(state)),
        };
      }

      case 'renameShelfRun': {
        const runId = cleanStr(m.runId, '', 40);
        const entry = findShelfEntry(state, runId);
        if (!entry) {
          return { ok: false, error: `Shelf run "${runId}" was not found.` };
        }
        const nextLabel = cleanStr(m.label, entry.label, 60) || entry.label;
        entry.label = nextLabel;
        return {
          ok: true,
          shelf: summarizeShelf(state),
        };
      }

      case 'setComparePair': {
        const resolveNullableRunId = (raw, fieldName) => {
          if (raw === null || raw === undefined || raw === '') return null;
          const id = cleanStr(raw, '', 40);
          if (!id) return null;
          if (!findShelfEntry(state, id)) {
            throw new Error(`Shelf run "${id}" (${fieldName}) was not found.`);
          }
          return id;
        };
        const nextA = HAS_OWN.call(m, 'compareAId') ? resolveNullableRunId(m.compareAId, 'compareAId') : state.compareAId;
        const nextB = HAS_OWN.call(m, 'compareBId') ? resolveNullableRunId(m.compareBId, 'compareBId') : state.compareBId;
        if (nextA && nextB && nextA === nextB) {
          return { ok: false, error: 'Baseline A and Candidate B must be two different shelf runs.' };
        }
        state.compareAId = nextA;
        state.compareBId = nextB;
        syncLegacySlotsFromShelf(state);
        return {
          ok: true,
          shelf: summarizeShelf(state),
          meta: activeMetaFromState(state),
        };
      }

      case 'removeShelfRun': {
        const runId = cleanStr(m.runId, '', 40);
        const idx = state.shelf.findIndex((e) => e.id === runId);
        if (idx < 0) {
          return { ok: false, error: `Shelf run "${runId}" was not found.` };
        }
        const wasCompareA = state.compareAId === runId;
        const wasCompareB = state.compareBId === runId;
        state.shelf.splice(idx, 1);

        if (state.activeId === runId || !findShelfEntry(state, state.activeId)) {
          state.activeId = state.shelf.length > 0 ? state.shelf[state.shelf.length - 1].id : null;
        }
        if (wasCompareA || !findShelfEntry(state, state.compareAId)) state.compareAId = null;
        if (wasCompareB || !findShelfEntry(state, state.compareBId)) state.compareBId = null;

        if (state.shelf.length === 0) {
          state.compareAId = null;
          state.compareBId = null;
        } else if (state.shelf.length === 1) {
          state.compareAId = state.shelf[0].id;
          state.compareBId = null;
        } else {
          if (!state.compareAId) {
            const candA = state.shelf.find((e) => e.id !== state.compareBId) ?? state.shelf[0];
            state.compareAId = candA.id;
          }
          if (wasCompareB && state.compareAId) {
            const rev = [...state.shelf].reverse();
            const candB = rev.find((e) => e.id !== state.compareAId) ?? null;
            state.compareBId = candB ? candB.id : null;
          }
          if (state.compareAId && state.compareAId === state.compareBId) {
            const rev = [...state.shelf].reverse();
            const candB = rev.find((e) => e.id !== state.compareAId) ?? null;
            state.compareBId = candB ? candB.id : null;
          }
        }

        syncLegacySlotsFromShelf(state);
        return {
          ok: true,
          shelf: summarizeShelf(state),
          meta: activeMetaFromState(state),
        };
      }

      case 'exportShelfRunJson': {
        const reqId = cleanStr(m.runId, '', 40);
        let entry = null;
        if (reqId) {
          entry = findShelfEntry(state, reqId);
          if (!entry) {
            return { ok: false, error: `Shelf run "${reqId}" was not found.` };
          }
        } else if (state.activeId) {
          entry = findShelfEntry(state, state.activeId);
        }
        const ds = entry ? entry.dataset : state.main;
        const extra = entry ? entry.extra : state.mainExtra;
        if (!ds) {
          return { ok: false, error: 'No hot-spot dataset is loaded to export.' };
        }
        const { buffer, fileName } = buildExportJsonPayload(ds, extra, entry?.label || '');
        return { ok: true, buffer, fileName };
      }

      case 'getShelf': {
        return {
          ok: true,
          shelf: summarizeShelf(state),
        };
      }

      case 'pinMainAsA': {
        if (!state.main) {
          return { ok: false, error: 'No hot-spot dataset is currently loaded to pin as Baseline (A).' };
        }
        state.pinnedA = state.main;
        const flags = metaFlagsFromState(state);
        const pinnedSummary = summarizeDatasetMeta(state.pinnedA, state.pinnedA.fileName, flags);
        return {
          ok: true,
          meta: summarizeDatasetMeta(state.main, state.main.fileName, flags),
          pinnedAMeta: pinnedSummary,
          pinnedMeta: pinnedSummary,
        };
      }

      case 'clearPinnedA': {
        state.pinnedA = null;
        if (state.shelf.length > 0) {
          state.compareAId = null;
          state.compareBId = null;
        }
        return {
          ok: true,
          meta: state.main ? summarizeDatasetMeta(state.main, state.main.fileName, metaFlagsFromState(state)) : null,
        };
      }

      case 'exportMainJson': {
        if (!state.main) {
          return { ok: false, error: 'No hot-spot dataset is loaded to export.' };
        }
        const { buffer, fileName } = buildExportJsonPayload(state.main, state.mainExtra);
        return { ok: true, buffer, fileName };
      }

      case 'querySlice': {
        const slot = resolveSlot(m.slot);
        const mode = m.mode === 'delta' ? 'delta' : 'map';
        const gridKind = m.gridKind === 'zoom' ? 'zoom' : 'full';
        const isCrossRunDelta = mode === 'delta'
          && (m.deltaPreset === 'design_b_minus_a' || m.deltaPreset === 'shelf_b_minus_a');

        if (isCrossRunDelta) {
          const explicitA = cleanStr(m.compareAId, '', 40);
          const explicitB = cleanStr(m.compareBId, '', 40);
          if (explicitA && !findShelfEntry(state, explicitA)) {
            return { ok: false, error: `Shelf run "${explicitA}" (compareAId) was not found.` };
          }
          if (explicitB && !findShelfEntry(state, explicitB)) {
            return { ok: false, error: `Shelf run "${explicitB}" (compareBId) was not found.` };
          }
          const effAId = explicitA || state.compareAId;
          const effBId = explicitB || state.compareBId;
          const entryA = findShelfEntry(state, effAId);
          const entryB = findShelfEntry(state, effBId);

          let minuendDs;
          let subtrahendDs;
          let minuendLabel;
          let subtrahendLabel;

          if (entryA && entryB) {
            // Delta = B - A: Treatment/Candidate B is minuend (datasetA in computeDeltaSlice), Baseline A is subtrahend (datasetB).
            minuendDs = entryB.dataset;
            subtrahendDs = entryA.dataset;
            minuendLabel = entryB.label;
            subtrahendLabel = entryA.label;
          } else {
            const ds = state[slot];
            if (!ds) {
              return { ok: false, error: 'No hot-spot dataset is loaded.' };
            }
            if (!state.pinnedA) {
              return {
                ok: false,
                error: 'Select two runs on the Shelf (A and B) or pin a Baseline (A) dataset before running B − A comparison.',
              };
            }
            minuendDs = ds;
            subtrahendDs = state.pinnedA;
          }

          const delta = computeDeltaSlice(
            minuendDs,
            subtrahendDs,
            m.filter,
            m.deltaPreset,
            { gridKind, labelA: minuendLabel, labelB: subtrahendLabel },
          );
          return { ok: true, mode: 'delta', ...delta };
        }

        const ds = state[slot];
        if (!ds) {
          return { ok: false, error: 'No hot-spot dataset is loaded.' };
        }
        if (mode === 'delta' && m.deltaPreset) {
          const delta = computeDeltaSlice(ds, null, m.filter, m.deltaPreset, { gridKind });
          return { ok: true, mode: 'delta', ...delta };
        }
        const slice = querySliceData(ds, m.filter, { gridKind });
        return { ok: true, mode: 'map', ...slice };
      }

      case 'runSweepScenario': {
        if (!isPlainObject(m.spec)) {
          return { ok: false, error: 'Missing scenario specification for browser sweep.' };
        }
        const spec = Number.isFinite(m.spec.windFromDeg) ? m.spec : buildSingleScenarioSpec(m.spec);
        const result = runMonteCarloScenario(spec);
        return { ok: true, result };
      }

      case 'aggregateSweep': {
        if (!Array.isArray(m.results) || m.results.length === 0) {
          return { ok: false, error: 'No completed sweep runs to aggregate.' };
        }
        const slot = resolveSlot(m.slot);
        const meta = isPlainObject(m.meta) ? m.meta : {};
        const rawDataset = aggregateCampaign(m.results, meta);
        const fileName = `${cleanStr(meta.designLabel, 'browser_sweep', 80) || 'browser_sweep'}.hotspot.json`;
        const ds = validateAndNormalizeDataset(rawDataset, fileName);
        state[slot] = ds;
        if (slot === 'main') {
          state.mainExtra = {
            geometry: rawDataset.geometry,
            summary: rawDataset.summary,
            fleetMatrix: rawDataset.fleetMatrix,
            studyMatrix: rawDataset.studyMatrix,
            clusters: rawDataset.clusters,
          };
        }
        return {
          ok: true,
          slot,
          meta: summarizeDatasetMeta(ds, fileName, metaFlagsFromState(state)),
        };
      }

      case 'getReplaySnapshot': {
        const key = cleanStr(m.key, '', 240);
        if (!key) return { ok: true, entry: null };
        const reqRunId = cleanStr(m.runId, '', 40);
        const candidates = [];
        if (reqRunId) {
          const entry = findShelfEntry(state, reqRunId);
          if (entry?.dataset) candidates.push(entry.dataset);
        }
        if (state.activeId) {
          const entry = findShelfEntry(state, state.activeId);
          if (entry?.dataset && !candidates.includes(entry.dataset)) candidates.push(entry.dataset);
        }
        if (state.main && !candidates.includes(state.main)) candidates.push(state.main);
        if (state.pinnedA && !candidates.includes(state.pinnedA)) candidates.push(state.pinnedA);
        for (const s of state.shelf) {
          if (s?.dataset && !candidates.includes(s.dataset)) candidates.push(s.dataset);
        }
        for (const ds of candidates) {
          const map = ds?.replaySnapshots;
          if (isPlainObject(map) && HAS_OWN.call(map, key)) {
            return { ok: true, entry: map[key] };
          }
        }
        return { ok: true, entry: null };
      }

      case 'replayUntil': {
        if (!isPlainObject(m.spec)) {
          return { ok: false, error: 'Missing scenario specification for replay.' };
        }
        const stopAtSec = Number(m.stopAtSec);
        if (!Number.isFinite(stopAtSec) || stopAtSec < 0) {
          return { ok: false, error: 'Replay target time must be a non-negative number of seconds.' };
        }
        let lastPostMs = -Infinity;
        const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now());
        const onProgress = typeof postProgress === 'function'
          ? (prog) => {
            const now = nowMs();
            if (now - lastPostMs >= HOTSPOT_LIMITS.progressThrottleMs || prog.fraction >= 1) {
              lastPostMs = now;
              postProgress({
                t: prog.t,
                targetSec: prog.targetSec,
                fraction: prog.fraction,
              });
            }
          }
          : null;
        const requireIds = Array.isArray(m.requireIds)
          ? m.requireIds.filter((id) => typeof id === 'string' && id.length > 0 && !SYNTHETIC_ACTOR_IDS.has(id))
          : [];
        const tTriggerSec = Number(m.tTriggerSec);
        const recordActionsUntilSec = Number.isFinite(Number(m.recordActionsUntilSec))
          ? Number(m.recordActionsUntilSec)
          : (Number.isFinite(Number(m.tCpaSec)) ? Number(m.tCpaSec) + 30 : (Number.isFinite(tTriggerSec) ? tTriggerSec + 30 : null));
        const verifyCpa = isPlainObject(m.verifyCpa) ? m.verifyCpa : null;
        let out = runMonteCarloUntil(m.spec, stopAtSec, {
          headless: true,
          onProgress,
          recordActionsUntilSec,
          verifyCpa,
        });
        if (requireIds.length > 0 && Number.isFinite(tTriggerSec) && tTriggerSec > stopAtSec) {
          // Keep the full root-cause lead-in when a required aircraft spawns cleanly inside `replayActions` before trigger.
          const hasAll = (snap, actions) => {
            const ids = new Set((snap?.aircraft ?? []).map((a) => a.id));
            if (Array.isArray(actions)) {
              for (const act of actions) {
                if (act.tSec > tTriggerSec + 1e-6) continue;
                if (Array.isArray(act.spawns)) for (const sp of act.spawns) if (sp?.id) ids.add(sp.id);
                if (Array.isArray(act.pflSpawns)) for (const pf of act.pflSpawns) if (pf?.id) ids.add(pf.id);
              }
            }
            return requireIds.every((id) => ids.has(id));
          };
          if (!hasAll(out.snapshot, out.replayActions)) {
            const nextBoundary = Math.min(tTriggerSec, Math.ceil((stopAtSec + 0.05) / 10) * 10 + 0.05);
            const fallbackTimes = [nextBoundary, Math.max(stopAtSec, tTriggerSec - 2), tTriggerSec];
            for (const tryT of fallbackTimes) {
              if (tryT <= out.elapsedSec) continue;
              out = runMonteCarloUntil(m.spec, tryT, {
                headless: true,
                recordActionsUntilSec,
                verifyCpa,
              });
              if (hasAll(out.snapshot, out.replayActions)) break;
            }
          }
        }
        return {
          ok: true,
          setup: out.setup,
          snapshot: out.snapshot,
          elapsedSec: out.elapsedSec,
          spawns: out.spawns,
          spawnFailures: out.spawnFailures,
          replayActions: out.replayActions ?? [],
          verification: out.verification ?? null,
        };
      }

      default:
        return { ok: false, error: `Unknown worker command "${String(cmd ?? '')}".` };
    }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

/** Collects freshly allocated transferable `ArrayBuffer`s from a worker reply without duplicates. */
function collectTransferables(response) {
  if (!response || typeof response !== 'object' || !response.ok) return [];
  const buffers = new Set();
  if (response.buffer instanceof ArrayBuffer) buffers.add(response.buffer);
  if (response.tierGrids && typeof response.tierGrids === 'object') {
    for (const grid of Object.values(response.tierGrids)) {
      if (grid?.values instanceof Float32Array && grid.values.buffer instanceof ArrayBuffer) {
        buffers.add(grid.values.buffer);
      }
    }
  }
  if (response.deltaGrid?.values instanceof Float32Array && response.deltaGrid.values.buffer instanceof ArrayBuffer) {
    buffers.add(response.deltaGrid.values.buffer);
  }
  if (response.vertical && typeof response.vertical === 'object') {
    for (const corr of [response.vertical.runwayCorridor, response.vertical.downwindCorridor]) {
      if (corr?.values instanceof Float32Array && corr.values.buffer instanceof ArrayBuffer) {
        buffers.add(corr.values.buffer);
      }
    }
  }
  if (response.snapshot && Array.isArray(response.snapshot.aircraft)) {
    for (let i = 0; i < response.snapshot.aircraft.length; i++) {
      const tr = response.snapshot.aircraft[i]?.trail;
      if (ArrayBuffer.isView(tr) && tr.buffer instanceof ArrayBuffer) buffers.add(tr.buffer);
    }
  }
  return [...buffers];
}

// Dedicated browser Web Worker listener (never attaches on main thread or in Node verification imports).
if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  const scope = /** @type {any} */ (self);
  const workerState = createWorkerState();
  scope.onmessage = async (event) => {
    const msg = event?.data ?? {};
    const id = msg.id;
    const postProgress = (progress) => {
      try {
        scope.postMessage({ id, type: 'progress', ...progress });
      } catch {
        // Worker shutting down
      }
    };
    try {
      const response = await handleWorkerMessage(workerState, msg, { postProgress });
      const transfer = collectTransferables(response);
      const payload = { id, ...response };
      if (transfer.length > 0) scope.postMessage(payload, transfer);
      else scope.postMessage(payload);
    } catch (err) {
      scope.postMessage({ id, ok: false, error: String(err?.message ?? err) });
    }
  };
}
