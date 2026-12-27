// Pure formatting, label, KPI normalization, and delta-preset resolution helpers for the Hot-Spot Workspace UI.
// Zero DOM creation and zero mutable module-level state; shared across hotspot-panel*.js sub-modules.

import { FT_PER_NM } from '../../core/units.js';
import { STANDARD_FIELD_TEMP_C } from './weather.js';
import { formatKindLabel, OODA_TIERS } from './hotspot-overlay.js';
import { cameraStateForReplay } from './hotspot-replay.js';
import {
  ALTITUDE_BANDS,
  UI_TIERS,
  DELTA_PRESETS,
  HOTSPOT_FALLBACK_KIND_LABELS,
} from './hotspot-schema.js';

/** Default overlay opacity percentage (30-100%). */
export const DEFAULT_OPACITY_PCT = 78;

export function clampNum(val, lo, hi, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

export function fmtInt(n) {
  return Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '\u2014';
}

export function fmtCompactCount(n) {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 100000) return `${Math.round(n / 1000)}k`;
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
  return Math.round(n).toLocaleString('en-US');
}

export function fmtRate(v) {
  if (!Number.isFinite(v)) return '\u2014';
  if (Math.abs(v) >= 100) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

export function fmtSigned(v) {
  if (!Number.isFinite(v)) return '\u2014';
  if (Math.abs(v) < 0.005) return '0.00';
  return `${v > 0 ? '+' : '\u2212'}${fmtRate(Math.abs(v))}`;
}

export function fmtClock(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const total = Math.round(sec);
  const hPart = Math.floor(total / 3600);
  const mPart = Math.floor((total % 3600) / 60);
  const sPart = total % 60;
  const mm = String(mPart).padStart(2, '0');
  const ss = String(sPart).padStart(2, '0');
  return hPart > 0 ? `${hPart}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function fmtHours(hr) {
  if (!Number.isFinite(hr)) return '0 hr';
  const rounded = hr >= 10 ? Math.round(hr).toLocaleString('en-US') : hr.toFixed(1);
  return `${rounded} hr`;
}

/** Formats distance along Runway 29L relative to threshold (positive = NW past TH, negative = SE final). */
export function fmtAlong29L(alongFt) {
  if (!Number.isFinite(alongFt)) return '\u2014';
  if (Math.abs(alongFt) < 180) return 'At 29L TH';
  const nm = alongFt / FT_PER_NM;
  if (nm > 0) return `+${nm.toFixed(1)} NM past TH`;
  return `${Math.abs(nm).toFixed(1)} NM final`;
}

export function diffOrNull(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
}

export function safeKindLabel(kind) {
  if (!kind) return 'Encounter';
  const raw = String(kind);
  if (typeof formatKindLabel === 'function') {
    try {
      const formatted = formatKindLabel(raw);
      if (formatted && typeof formatted === 'string' && formatted !== raw) return formatted;
    } catch {
      // fall through to local map
    }
  }
  if (Object.prototype.hasOwnProperty.call(HOTSPOT_FALLBACK_KIND_LABELS, raw)) {
    return HOTSPOT_FALLBACK_KIND_LABELS[raw];
  }
  return raw
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function formatWindLabel(id) {
  switch (id) {
    case 'hw_10': return '289\u00b0M/10 HW';
    case 'lxw_25': return '199\u00b0M/25 LXW';
    case 'rxw_25': return '019\u00b0M/25 RXW';
    case 'calm': return 'Calm (0\u20134 kt)';
    case 'headwind': return 'Headwind (5\u201320 kt)';
    case 'left_xwind': return 'Left Xwind';
    case 'right_xwind': return 'Right Xwind';
    case 'strong_xwind': return 'Strong Xwind (20\u201325)';
    case 'custom': return 'Current Wind';
    default: return String(id || 'All');
  }
}

export function formatFleetMixLabel(id) {
  const m = /^(\d+)H_(\d+)G$/i.exec(String(id || ''));
  if (m) return `${m[1]}H \u00d7 ${m[2]}G`;
  return String(id || 'All');
}

export function formatPairClassLabel(id) {
  switch (id) {
    case 'grob_harvard': return 'Grob\u2013Harvard';
    case 'harvard_harvard': return 'Harvard\u2013Harvard';
    case 'grob_grob': return 'Grob\u2013Grob';
    default: return String(id || 'All');
  }
}

export function formatTowerLabel(id) {
  if (id === 'on') return 'Tower ON';
  if (id === 'off') return 'Tower OFF';
  return String(id || 'All');
}

export function formatTempTagLabel(id) {
  if (id === 'standard' || id === 'std') return `Std (${Math.round(STANDARD_FIELD_TEMP_C)}\u00b0C)`;
  if (id === 'hot') return 'Hot (+30\u00b0C)';
  if (id === 'cold') return 'Cold (\u221230\u00b0C)';
  return String(id || 'All');
}

export function formatErrorLabel(id) {
  if (id === 'none') return 'Procedural';
  if (id === 'student') return 'Student Error';
  if (id === 'custom') return 'Custom (est.)';
  return String(id || 'All');
}

export function formatPilotProfileLabel(id) {
  if (id === 'ideal') return 'Ideal [OFF]';
  if (id === 'phase2_solo') return 'Phase 2 Solo (P2)';
  if (id === 'phase3_solo') return 'Phase 3 Solo (P3)';
  if (id === 'new_ip') return 'New IP (IP-N)';
  if (id === 'exp_ip') return 'Experienced IP (IP-E)';
  if (id === 'mixed_wing') return 'Mixed Wing';
  return String(id || 'All');
}

export function formatAltBandLabel(id) {
  switch (id) {
    case 'low_final': return '< 2,400 ft';
    case 'si_climb': return '2,400\u20132,850 ft';
    case 'grob_pattern': return '2,850\u20133,250 ft';
    case 'harvard_high': return '\u2265 3,250 ft';
    default: {
      const band = ALTITUDE_BANDS.find((b) => b.id === id);
      return band ? band.label : String(id || 'All');
    }
  }
}

/** Slice filter dropdown definitions shared by Filters Popover, badge counters, and mode sync. */
export const SLICE_DEFS = Object.freeze([
  Object.freeze({ key: 'fleetMix', label: 'Fleet Mix', aria: 'Filter by fleet mix', fmt: formatFleetMixLabel }),
  Object.freeze({ key: 'wind', label: 'Wind', aria: 'Filter by wind', fmt: formatWindLabel }),
  Object.freeze({ key: 'towerMode', label: 'Tower', aria: 'Filter by tower mode', fmt: formatTowerLabel }),
  Object.freeze({ key: 'tempTag', label: 'Temp', aria: 'Filter by field temperature', fmt: formatTempTagLabel }),
  Object.freeze({ key: 'errorProfile', label: 'Error Profile', aria: 'Filter by error profile', fmt: formatErrorLabel }),
  Object.freeze({ key: 'pilotProfile', label: 'Pilot Skill', aria: 'Filter by pilot skill profile', fmt: formatPilotProfileLabel }),
  Object.freeze({ key: 'pairClass', label: 'Pair Class', aria: 'Filter by aircraft pair class', fmt: formatPairClassLabel }),
  Object.freeze({ key: 'altBand', label: 'Alt Band', aria: 'Filter by altitude band', fmt: formatAltBandLabel }),
]);

export function tierInfoFor(tierVal) {
  if (tierVal === 3 || tierVal === 'red' || tierVal === 'nmac_critical') return UI_TIERS[0];
  if (tierVal === 2 || tierVal === 'purple' || tierVal === 'tower_hitl') return UI_TIERS[1];
  if (tierVal === 1 || tierVal === 'yellow' || tierVal === 'pilot_abort') return UI_TIERS[2];
  return UI_TIERS[3];
}

export function tierColorHex(tierVal) {
  const info = tierInfoFor(tierVal);
  return info?.color || '#f59e0b';
}

export function sanitizeDownloadName(name) {
  const base = String(name || 'hotspot-campaign')
    .replace(/\.gz$/i, '')
    .replace(/\.hotspot\.json$/i, '')
    .replace(/\.json$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'hotspot-campaign';
  return `${base}.hotspot.json`;
}

export function plainErrorText(err, fallback = 'Operation failed.') {
  const msg = typeof err === 'string' ? err : err?.message;
  if (!msg || typeof msg !== 'string') return fallback;
  const firstLine = msg.split(/\r?\n/)[0].trim();
  return firstLine.slice(0, 240) || fallback;
}

export function readRateVal(entry) {
  if (typeof entry === 'number' && Number.isFinite(entry)) return entry;
  if (entry && typeof entry === 'object') {
    if (Number.isFinite(entry.rate)) return entry.rate;
    if (Number.isFinite(entry.perHr)) return entry.perHr;
    if (entry.perHr && Number.isFinite(entry.perHr.rate)) return entry.perHr.rate;
    if (Number.isFinite(entry.mean)) return entry.mean;
  }
  return null;
}

/** Normalizes KPI summary objects from hotspot-worker.js map/delta slices or summarizeSlice() nested shape. */
export function normalizeMapKpis(kpis) {
  if (!kpis || typeof kpis !== 'object') {
    return {
      hours: 0,
      nmacPerHr: null,
      hitlPerHr: null,
      abortsPerHr: null,
      routinePerHr: null,
      landingsPerHr: null,
      tierCounts: [0, 0, 0, 0],
    };
  }
  const nmacPerHr = readRateVal(kpis.red)
    ?? readRateVal(kpis.nmacCriticalPerHr)
    ?? readRateVal(kpis.nmac)
    ?? readRateVal(kpis.nmacPerHr)
    ?? readRateVal(kpis.redPerHr)
    ?? readRateVal(kpis.tiers?.nmac_critical?.perHr)
    ?? readRateVal(kpis.orthogonal?.nmac?.perHr);
  const hitlPerHr = readRateVal(kpis.purple)
    ?? readRateVal(kpis.towerHitlPerHr)
    ?? readRateVal(kpis.hitlPerHr)
    ?? readRateVal(kpis.purplePerHr)
    ?? readRateVal(kpis.orthogonal?.towerHitl?.perHr)
    ?? readRateVal(kpis.tiers?.tower_hitl?.perHr);
  const abortsPerHr = readRateVal(kpis.yellow)
    ?? readRateVal(kpis.pilotAbortPerHr)
    ?? readRateVal(kpis.abortsPerHr)
    ?? readRateVal(kpis.yellowPerHr)
    ?? readRateVal(kpis.tiers?.pilot_abort?.perHr);
  const routinePerHr = readRateVal(kpis.green)
    ?? readRateVal(kpis.routineSmmPerHr)
    ?? readRateVal(kpis.routinePerHr)
    ?? readRateVal(kpis.greenPerHr)
    ?? readRateVal(kpis.tiers?.routine_smm?.perHr);
  const landingsPerHr = readRateVal(kpis.landingsPerHr)
    ?? readRateVal(kpis.throughput?.landingsPerHr);

  let tierCounts = [0, 0, 0, 0];
  if (Array.isArray(kpis.tierCounts) && kpis.tierCounts.length >= 4) {
    tierCounts = [
      Number(kpis.tierCounts[0]) || 0,
      Number(kpis.tierCounts[1]) || 0,
      Number(kpis.tierCounts[2]) || 0,
      Number(kpis.tierCounts[3]) || 0,
    ];
  } else if (kpis.green && typeof kpis.green === 'object' && 'count' in kpis.green) {
    tierCounts = [
      Number(kpis.green?.count) || 0,
      Number(kpis.yellow?.count) || 0,
      Number(kpis.purple?.count) || 0,
      Number(kpis.red?.count) || 0,
    ];
  } else if (kpis.counts && typeof kpis.counts === 'object') {
    tierCounts = [
      Number(kpis.counts.green ?? kpis.counts.routine ?? kpis.counts[0]) || 0,
      Number(kpis.counts.yellow ?? kpis.counts.aborts ?? kpis.counts[1]) || 0,
      Number(kpis.counts.purple ?? kpis.counts.hitl ?? kpis.counts[2]) || 0,
      Number(kpis.counts.red ?? kpis.counts.nmac ?? kpis.counts[3]) || 0,
    ];
  } else {
    tierCounts = [
      Number(kpis.routineCount ?? kpis.tiers?.routine_smm?.count) || 0,
      Number(kpis.abortCount ?? kpis.pilotAbortCount ?? kpis.tiers?.pilot_abort?.count) || 0,
      Number(kpis.hitlCount ?? kpis.towerHitlCount ?? kpis.orthogonal?.towerHitl?.count ?? kpis.tiers?.tower_hitl?.count) || 0,
      Number(kpis.nmacCriticalCount ?? kpis.nmacCount ?? kpis.redCount ?? kpis.tiers?.nmac_critical?.count) || 0,
    ];
  }

  return {
    hours: Number(kpis.hours ?? kpis.measuredHours) || 0,
    nmacPerHr,
    hitlPerHr,
    abortsPerHr,
    routinePerHr,
    landingsPerHr,
    tierCounts,
  };
}

/** Extracts a CI entry `{ mean, lo, hi, n }` from pairedKpis or welchKpis using candidate property names. */
export function pickCiEntry(ciMap, keys) {
  if (!ciMap || typeof ciMap !== 'object') return null;
  for (const k of keys) {
    const v = ciMap[k];
    if (v && typeof v === 'object' && Number.isFinite(v.mean)) return v;
  }
  return null;
}

/** Resolves available Delta presets from worker `meta.availableDeltaPresets` and shelf compare pair state. */
export function resolvePresetAvailability(meta, shelf) {
  const raw = meta?.availableDeltaPresets;
  const hasShelfPair = Boolean(
    shelf?.compareAId
    && shelf?.compareBId
    && shelf.compareAId !== shelf.compareBId,
  );
  const hasCrossRun = hasShelfPair || Boolean(meta?.hasComparePair) || Boolean(meta?.hasPinnedA);
  const resolved = new Map();

  for (const def of DELTA_PRESETS) {
    let available = false;
    let workerId = def.id;
    let reason = def.missingTip;

    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') {
          if (item === def.id || def.aliases.includes(item)) {
            available = true;
            workerId = item;
            break;
          }
        } else if (item && typeof item === 'object') {
          const id = String(item.id ?? item.preset ?? '');
          if (id === def.id || def.aliases.includes(id)) {
            workerId = id;
            available = item.available !== false;
            if (typeof item.reason === 'string' && item.reason) reason = item.reason;
            break;
          }
        }
      }
    } else if (raw && typeof raw === 'object') {
      const candidates = [def.id, ...def.aliases];
      for (const c of candidates) {
        if (Object.prototype.hasOwnProperty.call(raw, c)) {
          workerId = c;
          const v = raw[c];
          available = typeof v === 'object' && v !== null ? v.available !== false : Boolean(v);
          if (v && typeof v.reason === 'string' && v.reason) reason = v.reason;
          break;
        }
      }
    }

    if (def.id === 'design_b_minus_a') {
      available = hasCrossRun;
      workerId = hasShelfPair ? 'shelf_b_minus_a' : 'design_b_minus_a';
    }

    resolved.set(def.id, { def, available, workerId, reason });
  }
  return resolved;
}

/** Builds plain `{ green, yellow, purple, red }` active-tier payload matching both hotspot-overlay.js and hotspot-worker.js. */
export function buildActiveTiersPayload(tierFlags) {
  if (Array.isArray(OODA_TIERS) && OODA_TIERS.length > 0 && typeof OODA_TIERS[0] === 'number') {
    return UI_TIERS.filter((t) => tierFlags[t.id]).map((t) => t.tier);
  }
  return {
    green: Boolean(tierFlags.green),
    yellow: Boolean(tierFlags.yellow),
    purple: Boolean(tierFlags.purple),
    red: Boolean(tierFlags.red),
  };
}

/** Converts replay viewMode (`'2d' | '3d-chase' | '3d-tower' | '3d-cockpit'`) via `cameraStateForReplay`. */
export function resolveReplayCamera(viewMode) {
  if (typeof cameraStateForReplay === 'function') {
    try {
      const res = cameraStateForReplay(viewMode);
      if (res) return res;
    } catch {
      // fall through to standard cameraState shape
    }
  }
  switch (viewMode) {
    case '3d-chase': return { view: '3d', camera: { mount: 'chase', aim: 'boresight', seat: 'front' } };
    case '3d-tower': return { view: '3d', camera: { mount: 'tower', aim: 'track', seat: 'front' } };
    case '3d-cockpit': return { view: '3d', camera: { mount: 'cockpit', aim: 'boresight', seat: 'front' } };
    default: return { view: '2d', camera: null };
  }
}

/** Builds compact operational KPI chips for a single Shelf run's expandable Details drawer. */
export function buildRunPilotKpiParts(hl) {
  const parts = [];
  if (!hl) return parts;
  if ((hl.unstableGoAroundsPerHr ?? 0) > 0) parts.push(`Unstable GA/hr ${fmtRate(hl.unstableGoAroundsPerHr)}`);
  if ((hl.altRmsFt ?? 0) > 0) parts.push(`Alt RMS ${Math.round(hl.altRmsFt)} ft`);
  if ((hl.perchSpreadFt ?? 0) > 0) parts.push(`Perch spread ${Math.round(hl.perchSpreadFt)} ft`);
  if ((hl.commsBusyPct ?? 0) > 0) parts.push(`VHF busy ${Math.round(hl.commsBusyPct)}%`);
  if ((hl.steppedOnPerHr ?? 0) > 0) parts.push(`Stepped-on/hr ${fmtRate(hl.steppedOnPerHr)}`);
  if ((hl.towerTrafficCallsPerHr ?? 0) > 0) parts.push(`Tower calls/hr ${fmtRate(hl.towerTrafficCallsPerHr)}`);
  if ((hl.closedExtendsPerHr ?? 0) > 0) parts.push(`Closed ext/hr ${fmtRate(hl.closedExtendsPerHr)}`);
  if ((hl.closedUnablesPerHr ?? 0) > 0) parts.push(`Closed unable/hr ${fmtRate(hl.closedUnablesPerHr)}`);
  if ((hl.meanQueueWaitSec ?? 0) > 0 || (hl.maxQueueWaitSec ?? 0) > 0) {
    parts.push(`Wait ${(hl.meanQueueWaitSec ?? 0).toFixed(1)}s (max ${(hl.maxQueueWaitSec ?? 0).toFixed(1)}s)`);
  }
  if ((hl.unseqFlyThroughs ?? 0) > 0) parts.push(`Unseq F/T ${hl.unseqFlyThroughs} (${fmtRate(hl.unseqFlyThroughsPerHr)}/hr)`);
  if ((hl.unclearedGoArounds ?? 0) > 0) parts.push(`Uncleared G/A ${hl.unclearedGoArounds} (${fmtRate(hl.unclearedGoAroundsPerHr)}/hr)`);
  if ((hl.pflDelays ?? 0) > 0) parts.push(`PFL delays ${hl.pflDelays}`);
  if ((hl.pflCount ?? 0) > 0) {
    const ejectStr = (hl.pflEjected ?? 0) > 0 ? `, ${hl.pflEjected} eject` : '';
    parts.push(`PFLs ${hl.pflCount} (${fmtRate(hl.pflPerHr)}/hr: ${hl.pflLanded ?? 0} ldg, ${hl.pflGoAround ?? 0} GA${ejectStr})`);
  }
  if ((hl.groundDepartureCount ?? 0) > 0) {
    parts.push(
      `Ground Deps ${hl.groundDepartureCount} (${fmtRate(hl.groundDeparturesPerHr)}/hr \u00b7 Hold Mean/Max ${(hl.holdShortMeanWaitSec ?? 0).toFixed(1)}/${(hl.holdShortMaxWaitSec ?? 0).toFixed(1)}s \u00b7 LUAW ${hl.lineUpWaitCount ?? 0})`,
    );
  }
  if ((hl.waveCount ?? 0) > 0) {
    parts.push(`Waves ${hl.waveCount} (${fmtRate(hl.wavesPerHr)}/hr \u00b7 ${hl.waveAircraftCount ?? 0} acft)`);
  }
  if ((hl.formationPairCount ?? 0) > 0) {
    parts.push(
      `2-Ships ${hl.formationPairCount} (${fmtRate(hl.formationPairsPerHr)}/hr \u00b7 OHB ${hl.ohbStreamCount ?? 0} \u00b7 GULAP ${(hl.gulapCount ?? 0) + (hl.gulapClosedCount ?? 0)} \u00b7 Wing ${hl.siWingLandCount ?? 0})`,
    );
  }
  return parts;
}

/** Builds side-by-side operational KPI contrast chips for the Delta tab footer. */
export function buildDeltaPilotKpiParts(rawA, rawB) {
  const parts = [];
  const ugaA = Number(rawA?.unstableGoAroundsPerHr) || 0;
  const ugaB = Number(rawB?.unstableGoAroundsPerHr) || 0;
  const altRmsA = Number(rawA?.altRmsFt) || 0;
  const altRmsB = Number(rawB?.altRmsFt) || 0;
  const perchA = Number(rawA?.perchSpreadFt) || 0;
  const perchB = Number(rawB?.perchSpreadFt) || 0;
  const busyA = Number(rawA?.commsBusyPct) || 0;
  const busyB = Number(rawB?.commsBusyPct) || 0;
  const stepA = Number(rawA?.steppedOnPerHr) || 0;
  const stepB = Number(rawB?.steppedOnPerHr) || 0;
  const tcA = Number(rawA?.towerTrafficCallsPerHr) || 0;
  const tcB = Number(rawB?.towerTrafficCallsPerHr) || 0;
  const ceA = Number(rawA?.closedExtendsPerHr) || 0;
  const ceB = Number(rawB?.closedExtendsPerHr) || 0;
  const cuA = Number(rawA?.closedUnablesPerHr) || 0;
  const cuB = Number(rawB?.closedUnablesPerHr) || 0;
  const mqA = Number(rawA?.meanQueueWaitSec) || 0;
  const mqB = Number(rawB?.meanQueueWaitSec) || 0;
  const uftA = Number(rawA?.unseqFlyThroughsPerHr) || 0;
  const uftB = Number(rawB?.unseqFlyThroughsPerHr) || 0;
  const ugaVhfA = Number(rawA?.unclearedGoAroundsPerHr) || 0;
  const ugaVhfB = Number(rawB?.unclearedGoAroundsPerHr) || 0;
  const pdA = Number(rawA?.pflDelays) || 0;
  const pdB = Number(rawB?.pflDelays) || 0;
  const pflA = Number(rawA?.pflCount) || 0;
  const pflB = Number(rawB?.pflCount) || 0;
  const pflHrA = Number(rawA?.pflPerHr) || 0;
  const pflHrB = Number(rawB?.pflPerHr) || 0;
  const gdA = Number(rawA?.groundDepartureCount) || 0;
  const gdB = Number(rawB?.groundDepartureCount) || 0;
  const gdHrA = Number(rawA?.groundDeparturesPerHr) || 0;
  const gdHrB = Number(rawB?.groundDeparturesPerHr) || 0;
  const gMeanA = Number(rawA?.holdShortMeanWaitSec) || 0;
  const gMeanB = Number(rawB?.holdShortMeanWaitSec) || 0;
  const gMaxA = Number(rawA?.holdShortMaxWaitSec) || 0;
  const gMaxB = Number(rawB?.holdShortMaxWaitSec) || 0;
  const luawA = Number(rawA?.lineUpWaitCount) || 0;
  const luawB = Number(rawB?.lineUpWaitCount) || 0;
  const wvA = Number(rawA?.waveCount) || 0;
  const wvB = Number(rawB?.waveCount) || 0;
  const wvAcftA = Number(rawA?.waveAircraftCount) || 0;
  const wvAcftB = Number(rawB?.waveAircraftCount) || 0;
  const wvHrA = Number(rawA?.wavesPerHr) || 0;
  const wvHrB = Number(rawB?.wavesPerHr) || 0;
  const formA = Number(rawA?.formationPairCount) || 0;
  const formB = Number(rawB?.formationPairCount) || 0;
  const formHrA = Number(rawA?.formationPairsPerHr) || 0;
  const formHrB = Number(rawB?.formationPairsPerHr) || 0;

  if (ugaA > 0 || ugaB > 0) parts.push(`Unstable GA/hr ${fmtRate(ugaA)} vs ${fmtRate(ugaB)}`);
  if (altRmsA > 0 || altRmsB > 0) parts.push(`Alt RMS ${Math.round(altRmsA)} vs ${Math.round(altRmsB)} ft`);
  if (perchA > 0 || perchB > 0) parts.push(`Perch spread ${Math.round(perchA)} vs ${Math.round(perchB)} ft`);
  if (busyA > 0 || busyB > 0) parts.push(`VHF busy ${Math.round(busyA)}% vs ${Math.round(busyB)}%`);
  if (stepA > 0 || stepB > 0) parts.push(`Stepped-on/hr ${fmtRate(stepA)} vs ${fmtRate(stepB)}`);
  if (tcA > 0 || tcB > 0) parts.push(`Tower calls/hr ${fmtRate(tcA)} vs ${fmtRate(tcB)}`);
  if (ceA > 0 || ceB > 0) parts.push(`Closed ext/hr ${fmtRate(ceA)} vs ${fmtRate(ceB)}`);
  if (cuA > 0 || cuB > 0) parts.push(`Closed unable/hr ${fmtRate(cuA)} vs ${fmtRate(cuB)}`);
  if (mqA > 0 || mqB > 0) parts.push(`Mean wait ${mqA.toFixed(1)}s vs ${mqB.toFixed(1)}s`);
  if (uftA > 0 || uftB > 0) parts.push(`Unseq F/T/hr ${fmtRate(uftA)} vs ${fmtRate(uftB)}`);
  if (ugaVhfA > 0 || ugaVhfB > 0) parts.push(`Uncleared G/A/hr ${fmtRate(ugaVhfA)} vs ${fmtRate(ugaVhfB)}`);
  if (pdA > 0 || pdB > 0) parts.push(`PFL delays ${pdA} vs ${pdB}`);
  if (pflA > 0 || pflB > 0) parts.push(`PFLs/hr ${fmtRate(pflHrA)} (${pflA}) vs ${fmtRate(pflHrB)} (${pflB})`);
  if (gdA > 0 || gdB > 0) {
    parts.push(
      `Ground Deps/hr ${fmtRate(gdHrA)} (${gdA}) vs ${fmtRate(gdHrB)} (${gdB}) \u00b7 Hold Mean/Max ${gMeanA.toFixed(1)}/${gMaxA.toFixed(1)}s vs ${gMeanB.toFixed(1)}/${gMaxB.toFixed(1)}s \u00b7 LUAW ${luawA} vs ${luawB}`,
    );
  }
  if (wvA > 0 || wvB > 0) {
    parts.push(
      `Waves/hr ${fmtRate(wvHrA)} (${wvA}/${wvAcftA} acft) vs ${fmtRate(wvHrB)} (${wvB}/${wvAcftB} acft)`,
    );
  }
  if (formA > 0 || formB > 0) {
    parts.push(
      `2-Ships/hr ${fmtRate(formHrA)} (${formA}) vs ${fmtRate(formHrB)} (${formB})`,
    );
  }
  return parts;
}
