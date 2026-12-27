// Pure Canvas 2D Hot-Spot Map Overlay Renderer for the Traffic Pattern Sim (PR B, Step 5g item 2).
// Drawn inside map2d.js between the satellite/route layer and aircraft symbols when Hot-Spot mode is active.
//
// Zero external libraries, zero UI DOM creation, and zero main-thread flight-engine imports.
// World coordinates are Moose Jaw map feet (x east, y north); raster row `ry = ny - 1 - gy` maps world
// `(xMin, yMax)` to top-left pixel `(0, 0)` so KDE heat maps align directly with CYMJ runways on map2d.js.
//
// Non-muddy multi-tier compositing rule (Rev 3):
//   - Single active tier: perceptual power ramp `t = (val / maxVal) ^ 0.72` with clean alpha ceiling 218.
//   - Multi-tier (2+ active): strict priority ownership `red > purple > yellow > green` per pixel above 0.08
//     normalized density (never averaging RGB across tiers into brown mud), plus crisp iso-contours at 0.35 & 0.70.
//   - Delta mode (`A - B`): signed diverging Blue (-Delta reduced risk) to Red/Orange (+Delta new pinch point).

import { THRESHOLD_29L, DEPARTURE_END_29L } from '../../airfields/cymj-runways.js';
import { FT_PER_NM } from '../../core/units.js';

/** Default Moose Jaw full-domain fallback bounds (mirrors FULL_GRID_SPEC in hotspot-aggregate.js). */
const DEFAULT_DOMAIN = Object.freeze({
  xMin: -28000,
  xMax: 24000,
  yMin: -68000,
  yMax: 12000,
});

const RWY_29L_DX = DEPARTURE_END_29L.x - THRESHOLD_29L.x;
const RWY_29L_DY = DEPARTURE_END_29L.y - THRESHOLD_29L.y;
const RWY_29L_LEN_FT = Math.hypot(RWY_29L_DX, RWY_29L_DY);
const RWY_29L_UX = RWY_29L_DX / RWY_29L_LEN_FT;
const RWY_29L_UY = RWY_29L_DY / RWY_29L_LEN_FT;

/** Exact inverse of `legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, p)`: crossFt > 0 is NNE (29R), crossFt < 0 is SSW (circuit). */
export function rwy29LToWorld(alongFt, crossFt) {
  return {
    x: THRESHOLD_29L.x + alongFt * RWY_29L_UX + crossFt * RWY_29L_UY,
    y: THRESHOLD_29L.y + alongFt * RWY_29L_UY - crossFt * RWY_29L_UX,
  };
}

const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const DARK_HALO = 'rgba(2, 10, 16, 0.9)';
const MAX_SAMPLE_EVENT_MARKERS = 260;

/** Strict multi-tier ownership priority order (highest severity wins per pixel). */
const TIER_PRIORITY_ORDER = Object.freeze(['red', 'purple', 'yellow', 'green']);

/** 4-Color OODA Tier metadata matching the Rev 3 5-Slide Wing Briefing Deck. */
export const OODA_TIERS = Object.freeze({
  green: Object.freeze({
    id: 'green',
    tierIndex: 0,
    lutName: 'emerald_green',
    label: 'Routine Flow',
    shortLabel: 'Routine',
    hex: '#10b981',
    priority: 0,
  }),
  yellow: Object.freeze({
    id: 'yellow',
    tierIndex: 1,
    lutName: 'amber_gold',
    label: 'Breakouts',
    shortLabel: 'Breakouts',
    hex: '#f59e0b',
    priority: 1,
  }),
  purple: Object.freeze({
    id: 'purple',
    tierIndex: 2,
    lutName: 'violet_purple',
    label: 'Tower HITL',
    shortLabel: 'HITL',
    hex: '#a855f7',
    priority: 2,
  }),
  red: Object.freeze({
    id: 'red',
    tierIndex: 3,
    lutName: 'red_hot',
    label: 'NMAC / Critical',
    shortLabel: 'NMAC',
    hex: '#ef4444',
    priority: 3,
  }),
});

const TIER_BY_INDEX = Object.freeze([
  OODA_TIERS.green,
  OODA_TIERS.yellow,
  OODA_TIERS.purple,
  OODA_TIERS.red,
]);

const TIER_GRID_ALIASES = Object.freeze({
  green: ['green', 'routine_smm', 'emerald_green', '0'],
  yellow: ['yellow', 'pilot_abort', 'amber_gold', '1'],
  purple: ['purple', 'tower_hitl', 'violet_purple', '2'],
  red: ['red', 'nmac_critical', 'red_hot', '3'],
});

const KIND_LABELS = Object.freeze({
  extend_downwind: 'Extend Downwind',
  break_later: 'Break Later',
  runway_busy: 'Runway Busy',
  short_extend: 'Short Extend (Err)',
  perch_anyway: 'Perch Anyway',
  si_refused: 'SI Refused (2a)',
  si_approved_busy: 'SI Busy Clear (2a)',
  tower_fly_through: 'Stacked Break Fly-Through',
  tower_offset_rejoin: 'Hold Offset Past Dep End',
  tower_left_of_left: 'Low Approach Left of Left',
  tower_move_over: 'Move-Over Between Runways',
  tower_low_approach: 'Low Approach (Rwy Busy)',
  tower_traffic_call: 'Tower Traffic Call',
  tower_closed_extend: 'Tower Closed Extend',
  tower_closed_unable: 'Tower Closed Unable Rejoin',
  vhf_unseq_fly_through: 'Unsequenced Initial Fly-Through',
  vhf_uncleared_go_around: 'Uncleared Final Go-Around',
  climb_out_overtake: 'Climb-Out Overtake',
  stacked_downwind_tie: 'Stacked Downwind Tie',
  mixed_final_catchup: 'Mixed Final Catch-Up',
  low_approach: 'Low Approach',
  go_around: 'Go-Around',
  planned_breakout: 'Planned Breakout',
  breakout: 'Breakout',
  breakout_row: 'Breakout Right-of-Way',
  move_over: 'Move Over',
  move_over_break: 'Move-Over Break',
  fly_through: 'Fly Through',
  rules_bank_away: 'Rules Bank-Away',
  rules_climb_breakout: 'Climb Breakout',
  unplanned_caution: 'Unplanned Caution',
  flinch: 'Skill Flinch',
  skill_bank_away: 'Skill Bank-Away',
  skill_breakout: 'Skill Breakout',
  skill_go_around: 'Skill Go-Around',
  red_bubble: 'Red Bubble (<200 ft)',
  aviation_nmac: 'Aviation NMAC',
  collision: 'Mid-Air Collision',
  geo_caution: 'Geo Caution',
  geo_red: 'Geo Red',
  geo_nmac: 'Geo NMAC',
  geo_collision: 'Geo Collision',
  si_deny: 'SI Denied',
  si_delay: 'SI Hold / Delay',
});

/** Formats a raw hot-spot encounter kind key into concise pilot-readable English. */
export function formatKindLabel(kind) {
  if (!kind || typeof kind !== 'string') return 'Encounter';
  const key = kind.trim();
  if (!key) return 'Encounter';
  if (Object.prototype.hasOwnProperty.call(KIND_LABELS, key)) return KIND_LABELS[key];
  return key
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

// ---------------------------------------------------------------------------
// Color Palettes & 256-entry RGBA Lookup Tables

/** RGBA color ramp stops: `[position 0..1, r, g, b, a]`. Peak alpha capped at 218 for satellite readability. */
const PALETTE_STOPS = Object.freeze({
  emerald_green: Object.freeze([
    [0.00, 6, 95, 70, 0],       // transparent
    [0.14, 6, 95, 70, 96],      // #065f46 deep emerald
    [0.48, 16, 185, 129, 168],  // #10b981 emerald
    [0.80, 110, 231, 183, 202], // #6ee7b7 bright mint
    [1.00, 236, 253, 245, 218], // #ecfdf5 luminous mint
  ]),
  amber_gold: Object.freeze([
    [0.00, 120, 53, 15, 0],     // transparent
    [0.14, 120, 53, 15, 98],    // #78350f deep amber
    [0.48, 245, 158, 11, 172],  // #f59e0b amber gold
    [0.80, 253, 224, 71, 204],  // #fde047 bright yellow
    [1.00, 254, 252, 232, 218], // #fefce8 pale gold
  ]),
  violet_purple: Object.freeze([
    [0.00, 76, 29, 149, 0],     // transparent
    [0.14, 76, 29, 149, 102],   // #4c1d95 deep violet
    [0.48, 139, 92, 246, 174],  // #8b5cf6 vivid violet
    [0.78, 196, 181, 253, 204], // #c4b5fd lavender
    [1.00, 245, 243, 255, 218], // #f5f3ff pale violet
  ]),
  red_hot: Object.freeze([
    [0.00, 127, 29, 29, 0],     // transparent
    [0.14, 127, 29, 29, 106],   // #7f1d1d deep crimson
    [0.45, 220, 38, 38, 176],   // #dc2626 strong red
    [0.78, 251, 146, 60, 206],  // #fb923c hot orange
    [1.00, 254, 240, 138, 218], // #fef08a incandescent core
  ]),
  // Diverging signed [-1, +1] mapped to [0, 1]: -1 strong cyan-blue -> 0 transparent -> +1 hot orange-red.
  blue_red_delta: Object.freeze([
    [0.00, 56, 189, 248, 218],  // -1.00 #38bdf8 strong cyan-blue (reduced risk)
    [0.22, 2, 132, 199, 176],   // -0.56 #0284c7 rich sky blue
    [0.44, 3, 105, 161, 82],    // -0.12 #0369a1 soft blue edge
    [0.475, 12, 74, 110, 0],    // -0.05 deadzone transparent
    [0.50, 15, 23, 42, 0],      //  0.00 transparent
    [0.525, 127, 29, 29, 0],    // +0.05 deadzone transparent
    [0.56, 153, 27, 27, 82],    // +0.12 #991b1b soft crimson edge
    [0.78, 239, 68, 68, 180],   // +0.56 #ef4444 strong red
    [1.00, 249, 115, 22, 218],  // +1.00 #f97316 hot orange-red (new pinch point)
  ]),
});

const PALETTE_NAME_ALIASES = Object.freeze({
  green: 'emerald_green',
  emerald_green: 'emerald_green',
  routine_smm: 'emerald_green',
  yellow: 'amber_gold',
  amber_gold: 'amber_gold',
  pilot_abort: 'amber_gold',
  purple: 'violet_purple',
  violet_purple: 'violet_purple',
  tower_hitl: 'violet_purple',
  red: 'red_hot',
  red_hot: 'red_hot',
  nmac_critical: 'red_hot',
  delta: 'blue_red_delta',
  blue_red_delta: 'blue_red_delta',
});

const INTERNAL_LUT_CACHE = new Map();

function getCachedLut(name) {
  const canonical = PALETTE_NAME_ALIASES[name] ?? 'red_hot';
  let lut = INTERNAL_LUT_CACHE.get(canonical);
  if (lut) return lut;
  const stops = PALETTE_STOPS[canonical];
  lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let a = stops[0];
    let b = stops[stops.length - 1];
    for (let s = 1; s < stops.length; s++) {
      if (t <= stops[s][0]) {
        a = stops[s - 1];
        b = stops[s];
        break;
      }
    }
    const span = b[0] - a[0];
    const f = span > 1e-9 ? (t - a[0]) / span : 0;
    const o = i * 4;
    lut[o] = Math.round(a[1] + (b[1] - a[1]) * f);
    lut[o + 1] = Math.round(a[2] + (b[2] - a[2]) * f);
    lut[o + 2] = Math.round(a[3] + (b[3] - a[3]) * f);
    lut[o + 3] = Math.round(a[4] + (b[4] - a[4]) * f);
  }
  INTERNAL_LUT_CACHE.set(canonical, lut);
  return lut;
}

/**
 * Builds a 256-entry RGBA lookup table (`Uint8ClampedArray(1024)`) for any OODA tier or diverging delta palette.
 * Accepts `'green' | 'emerald_green'`, `'yellow' | 'amber_gold'`, `'purple' | 'violet_purple'`,
 * `'red' | 'red_hot'`, or `'delta' | 'blue_red_delta'`.
 */
export function buildPaletteLut(name) {
  return new Uint8ClampedArray(getCachedLut(name));
}

// ---------------------------------------------------------------------------
// Pure Helpers (Data Extraction, Formatting, Theme)

const whole = (n) => (Math.round(n) || 0).toLocaleString('en-US');

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function fmtRate(v) {
  if (!Number.isFinite(v)) return '0';
  const abs = Math.abs(v);
  if (abs >= 100) return String(Math.round(v));
  if (abs >= 10) return v.toFixed(1);
  if (abs >= 0.05) return v.toFixed(1);
  if (abs > 0) return v.toFixed(2);
  return '0';
}

function fmtPeakDensity(v) {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 100) return String(Math.round(v));
  if (v >= 10) return v.toFixed(1);
  if (v >= 1) return v.toFixed(2);
  if (v >= 0.01) return v.toFixed(2);
  return v.toExponential(1);
}

/** Normalizes `activeTiers` (Array, Set, or `{ green, yellow, purple, red }` map) into priority order. */
function normalizeActiveTiers(activeTiers) {
  if (!activeTiers) return [...TIER_PRIORITY_ORDER];
  const picked = new Set();
  if (activeTiers instanceof Set) {
    for (const k of activeTiers) {
      if (Object.prototype.hasOwnProperty.call(OODA_TIERS, k)) picked.add(k);
    }
  } else if (Array.isArray(activeTiers)) {
    for (const k of activeTiers) {
      if (Object.prototype.hasOwnProperty.call(OODA_TIERS, k)) picked.add(k);
    }
  } else if (typeof activeTiers === 'object') {
    for (const id of TIER_PRIORITY_ORDER) {
      if (activeTiers[id]) picked.add(id);
    }
  }
  return TIER_PRIORITY_ORDER.filter((id) => picked.has(id));
}

/** Resolves a tier grid from `tierGrids` supporting canonical names and numeric/taxonomy aliases. */
function pickTierGrid(tierGrids, tierId) {
  if (!tierGrids || typeof tierGrids !== 'object') return null;
  for (const alias of TIER_GRID_ALIASES[tierId] ?? [tierId]) {
    const g = tierGrids[alias];
    if (g && g.nx > 0 && g.ny > 0) return g;
  }
  return null;
}

function computeArrayMax(arr, len, abs = false) {
  let m = 0;
  for (let i = 0; i < len; i++) {
    const v = abs ? Math.abs(arr[i]) : arr[i];
    if (Number.isFinite(v) && v > m) m = v;
  }
  return m;
}

/** Extracts normalized cell reader `normAt(gx, gy) -> [0..1]` for either Float32 `values`/`data` or Q16 grids. */
function resolveTierGridReader(grid) {
  if (!grid || !(grid.nx > 0) || !(grid.ny > 0)) return null;
  const nx = grid.nx | 0;
  const ny = grid.ny | 0;
  const len = nx * ny;
  const xMin = Number.isFinite(grid.xMin) ? grid.xMin : DEFAULT_DOMAIN.xMin;
  const xMax = Number.isFinite(grid.xMax) ? grid.xMax : DEFAULT_DOMAIN.xMax;
  const yMin = Number.isFinite(grid.yMin) ? grid.yMin : DEFAULT_DOMAIN.yMin;
  const yMax = Number.isFinite(grid.yMax) ? grid.yMax : DEFAULT_DOMAIN.yMax;

  const floatArr = (grid.values && grid.values.length >= len)
    ? grid.values
    : ((grid.data && grid.data.length >= len) ? grid.data : null);

  if (floatArr) {
    const maxVal = Number.isFinite(grid.maxVal) && grid.maxVal > 0 ? grid.maxVal : computeArrayMax(floatArr, len, false);
    const inv = maxVal > 0 ? 1 / maxVal : 0;
    return {
      nx, ny, xMin, xMax, yMin, yMax, maxVal,
      normIdx: (idx) => {
        if (!(inv > 0)) return 0;
        const v = floatArr[idx];
        return v > 0 ? (v * inv > 1 ? 1 : v * inv) : 0;
      },
    };
  }

  if (grid.valuesQ16 && grid.valuesQ16.length >= len) {
    const q = grid.valuesQ16;
    const maxVal = Number.isFinite(grid.maxVal) ? grid.maxVal : 0;
    const inv = maxVal > 0 ? 1 / 65535 : 0;
    return {
      nx, ny, xMin, xMax, yMin, yMax, maxVal,
      normIdx: (idx) => {
        if (!(inv > 0)) return 0;
        const v = q[idx];
        return v > 0 ? (v * inv > 1 ? 1 : v * inv) : 0;
      },
    };
  }
  return null;
}

function tierInfoOfCluster(cl) {
  if (!cl) return OODA_TIERS.yellow;
  if (typeof cl.dominantTier === 'string' && Object.prototype.hasOwnProperty.call(OODA_TIERS, cl.dominantTier)) {
    return OODA_TIERS[cl.dominantTier];
  }
  if (Number.isFinite(cl.dominantTier)) {
    return TIER_BY_INDEX[clamp(Math.round(cl.dominantTier), 0, 3)];
  }
  if ((cl.redCount ?? 0) > 0 || (cl.nmacCount ?? 0) > 0 || (cl.collisionCount ?? 0) > 0) return OODA_TIERS.red;
  if ((cl.towerHitlCount ?? 0) > 0) return OODA_TIERS.purple;
  return OODA_TIERS.yellow;
}

function tierInfoOfEvent(ev) {
  if (!ev) return OODA_TIERS.yellow;
  if (ev.collision || ev.nmac || ev.maxTier === 3 || ev.severity === 'red') return OODA_TIERS.red;
  if (ev.maxTier === 2 || ev.hasTowerHitl) return OODA_TIERS.purple;
  if (ev.maxTier === 0 || (ev.hasRoutineSpacing && !ev.hasPilotAbort)) return OODA_TIERS.green;
  return OODA_TIERS.yellow;
}

/** Orthogonal active-tier matching (aligned with hotspot-worker.js: Purple HITL stays visible when Red is off). */
function displayTierOfEvent(ev, activeTierList) {
  if (!ev || !Array.isArray(activeTierList) || !activeTierList.length) return null;
  const isRed = Boolean(ev.collision || ev.nmac || ev.maxTier === 3 || ev.severity === 'red');
  if (isRed && activeTierList.includes('red')) return OODA_TIERS.red;
  const isPurple = Boolean(ev.hasTowerHitl || ev.maxTier === 2);
  if (isPurple && activeTierList.includes('purple')) return OODA_TIERS.purple;
  const isYellow = ev.maxTier === 1 || (!isRed && !isPurple && ev.maxTier !== 0 && !ev.hasRoutineSpacing);
  if (isYellow && activeTierList.includes('yellow')) return OODA_TIERS.yellow;
  const isGreen = ev.maxTier === 0 || (!isRed && !isPurple && ev.hasRoutineSpacing && !ev.hasPilotAbort);
  if (isGreen && activeTierList.includes('green')) return OODA_TIERS.green;
  return null;
}

function deltaAccentForCluster(cl, fallbackHex) {
  if (Number.isFinite(cl?.deltaRatePerHr)) {
    if (cl.deltaRatePerHr < -1e-6) return '#38bdf8';
    if (cl.deltaRatePerHr > 1e-6) return '#f97316';
    return fallbackHex;
  }
  if (Number.isFinite(cl?.deltaDensity)) {
    if (cl.deltaDensity < -1e-6) return '#38bdf8';
    if (cl.deltaDensity > 1e-6) return '#f97316';
    return fallbackHex;
  }
  return fallbackHex;
}

function displayKindOfEvent(ev) {
  if (!ev) return 'unknown';
  const mt = Number.isFinite(ev.maxTier) ? ev.maxTier : (ev.severity === 'red' ? 3 : 1);
  if (ev.primaryKind === 'go_around' && (ev.hasRunwayBusy || ev.cause === 'runway_busy') && mt === 0 && !ev.hasPilotAbort) {
    return 'runway_busy';
  }
  return ev.primaryKind ?? ev.kind ?? 'unknown';
}

function eventCoords(ev) {
  if (!ev) return { tx: NaN, ty: NaN, cx: NaN, cy: NaN };
  const tx = Number.isFinite(ev.tx) ? ev.tx : (Number.isFinite(ev.trigger?.x) ? ev.trigger.x : NaN);
  const ty = Number.isFinite(ev.ty) ? ev.ty : (Number.isFinite(ev.trigger?.y) ? ev.trigger.y : NaN);
  const cx = Number.isFinite(ev.cx) ? ev.cx : (Number.isFinite(ev.cpa?.x) ? ev.cpa.x : NaN);
  const cy = Number.isFinite(ev.cy) ? ev.cy : (Number.isFinite(ev.cpa?.y) ? ev.cpa.y : NaN);
  return { tx, ty, cx, cy };
}

function eventPoint(ev, spatialMode) {
  const { tx, ty, cx, cy } = eventCoords(ev);
  const hasT = Number.isFinite(tx) && Number.isFinite(ty);
  const hasC = Number.isFinite(cx) && Number.isFinite(cy);
  if (spatialMode === 'trigger') {
    if (hasT) return { x: tx, y: ty, which: 'trigger' };
    if (hasC) return { x: cx, y: cy, which: 'cpa' };
    return null;
  }
  if (hasC) return { x: cx, y: cy, which: 'cpa' };
  if (hasT) return { x: tx, y: ty, which: 'trigger' };
  return null;
}

function clusterAnchorPoint(cl, spatialMode) {
  if (!cl) return null;
  if (spatialMode === 'trigger') {
    if (Number.isFinite(cl.meanTrigger?.x) && Number.isFinite(cl.meanTrigger?.y)) return cl.meanTrigger;
    if (Number.isFinite(cl.centroid?.x) && Number.isFinite(cl.centroid?.y)) return cl.centroid;
    return null;
  }
  if (Number.isFinite(cl.meanCpa?.x) && Number.isFinite(cl.meanCpa?.y)) return cl.meanCpa;
  if (Number.isFinite(cl.centroid?.x) && Number.isFinite(cl.centroid?.y)) return cl.centroid;
  if (Number.isFinite(cl.meanTrigger?.x) && Number.isFinite(cl.meanTrigger?.y)) return cl.meanTrigger;
  return null;
}

function eventKey(ev) {
  if (!ev) return '';
  const { tx, ty } = eventCoords(ev);
  return `${ev.sIdx ?? ''}:${ev.t ?? ev.trigger?.t ?? ''}:${ev.idA ?? ''}:${ev.idB ?? ''}:${ev.primaryKind ?? ''}:${Number.isFinite(tx) ? Math.round(tx) : ''}:${Number.isFinite(ty) ? Math.round(ty) : ''}`;
}

function parseColorLuminance(color) {
  if (typeof color !== 'string') return 0.05;
  const s = color.trim();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    if (full.length >= 6) {
      const r = parseInt(full.slice(0, 2), 16) / 255;
      const g = parseInt(full.slice(2, 4), 16) / 255;
      const b = parseInt(full.slice(4, 6), 16) / 255;
      if (Number.isFinite(r + g + b)) return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
  }
  const m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (m) {
    return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
  }
  return 0.05;
}

function resolveOverlayTheme(palette) {
  const isLight = parseColorLuminance(palette?.halo) > 0.55;
  return isLight
    ? {
        isLight: true,
        glassBg: 'rgba(248, 250, 252, 0.93)',
        glassBorder: 'rgba(15, 23, 42, 0.24)',
        glassActiveBorder: '#0f172a',
        textPrimary: '#0f172a',
        textMuted: '#475569',
        pillBg: 'rgba(15, 23, 42, 0.88)',
        pillText: '#f8fafc',
        shadow: 'rgba(15, 23, 42, 0.22)',
      }
    : {
        isLight: false,
        glassBg: 'rgba(6, 13, 24, 0.89)',
        glassBorder: 'rgba(148, 163, 184, 0.34)',
        glassActiveBorder: '#ffffff',
        textPrimary: '#f1f5f9',
        textMuted: '#94a3b8',
        pillBg: 'rgba(6, 13, 24, 0.90)',
        pillText: '#f8fafc',
        shadow: 'rgba(0, 0, 0, 0.55)',
      };
}

// ---------------------------------------------------------------------------
// Non-Muddy Priority-Layered & Delta Rasterizer (Pure, DOM-Free)

const SINGLE_TIER_FLOOR = 0.03;
const MULTI_TIER_FLOOR = 0.08;
const DELTA_FLOOR = 0.05;
const ISO_LOW = 0.35;
const ISO_HIGH = 0.70;
const ISO_DELTA = 0.50;

/**
 * Rasterizes KDE tier grids or a signed delta grid into a top-down RGBA byte buffer (`ry = ny - 1 - gy`).
 *
 * - `mode === 'map'` with 1 active tier: perceptual ramp `t = (val / maxVal) ^ 0.72`, floor 0.03, peak alpha 218.
 * - `mode === 'map'` with 2+ active tiers: strict priority ownership `red > purple > yellow > green` above 0.08
 *   (never averages RGB across tiers), plus crisp iso-band contour accents at 0.35 and 0.70.
 * - `mode === 'delta'`: signed `[-1, +1]` diverging Blue (-Delta) / Red-Orange (+Delta) LUT with 0.05 deadzone.
 *
 * @param {{ mode?: 'map' | 'delta', activeTiers?: any, tierGrids?: any, deltaGrid?: any }} [opts]
 * @returns {{ width: number, height: number, xMin: number, xMax: number, yMin: number, yMax: number, rgba: Uint8ClampedArray, hasData: boolean }}
 */
export function rasterizeHotSpotToRgba({ mode = 'map', activeTiers, tierGrids, deltaGrid } = {}) {
  const empty = {
    width: 0,
    height: 0,
    xMin: DEFAULT_DOMAIN.xMin,
    xMax: DEFAULT_DOMAIN.xMax,
    yMin: DEFAULT_DOMAIN.yMin,
    yMax: DEFAULT_DOMAIN.yMax,
    rgba: new Uint8ClampedArray(0),
    hasData: false,
  };

  if (mode === 'delta') {
    if (!deltaGrid || !(deltaGrid.nx > 0) || !(deltaGrid.ny > 0)) return empty;
    const nx = deltaGrid.nx | 0;
    const ny = deltaGrid.ny | 0;
    const len = nx * ny;
    const vals = (deltaGrid.values && deltaGrid.values.length >= len)
      ? deltaGrid.values
      : ((deltaGrid.data && deltaGrid.data.length >= len) ? deltaGrid.data : null);
    if (!vals) return empty;
    const maxAbs = Number.isFinite(deltaGrid.maxAbsVal) && deltaGrid.maxAbsVal > 0
      ? deltaGrid.maxAbsVal
      : computeArrayMax(vals, len, true);
    const xMin = Number.isFinite(deltaGrid.xMin) ? deltaGrid.xMin : DEFAULT_DOMAIN.xMin;
    const xMax = Number.isFinite(deltaGrid.xMax) ? deltaGrid.xMax : DEFAULT_DOMAIN.xMax;
    const yMin = Number.isFinite(deltaGrid.yMin) ? deltaGrid.yMin : DEFAULT_DOMAIN.yMin;
    const yMax = Number.isFinite(deltaGrid.yMax) ? deltaGrid.yMax : DEFAULT_DOMAIN.yMax;
    const rgba = new Uint8ClampedArray(len * 4);
    if (!(maxAbs > 0)) {
      return { width: nx, height: ny, xMin, xMax, yMin, yMax, rgba, hasData: false };
    }

    const lut = getCachedLut('blue_red_delta');
    const inv = 1 / maxAbs;
    let hasData = false;

    for (let gy = 0; gy < ny; gy++) {
      const srcRow = gy * nx;
      const dstRow = (ny - 1 - gy) * nx * 4;
      for (let gx = 0; gx < nx; gx++) {
        const idx = srcRow + gx;
        const v = vals[idx];
        if (!Number.isFinite(v)) continue;
        const s = clamp(v * inv, -1, 1);
        const absS = Math.abs(s);
        if (absS < DELTA_FLOOR) continue;

        const mag = Math.pow(absS, 0.76);
        const signedMag = s < 0 ? -mag : mag;
        const lutIdx = clamp(Math.round((signedMag + 1) * 0.5 * 255), 0, 255) * 4;
        let r = lut[lutIdx];
        let g = lut[lutIdx + 1];
        let b = lut[lutIdx + 2];
        let a = lut[lutIdx + 3];

        // Crisp 1-cell iso-contour accent at |s| = 0.50 so strong +/-delta cores read clearly.
        if (absS >= ISO_DELTA) {
          const sign = s < 0 ? -1 : 1;
          const isEdge =
            (gx > 0 && vals[idx - 1] * inv * sign < ISO_DELTA)
            || (gx + 1 < nx && vals[idx + 1] * inv * sign < ISO_DELTA)
            || (gy > 0 && vals[idx - nx] * inv * sign < ISO_DELTA)
            || (gy + 1 < ny && vals[idx + nx] * inv * sign < ISO_DELTA);
          if (isEdge) {
            r = Math.min(255, Math.round(r + (255 - r) * 0.34));
            g = Math.min(255, Math.round(g + (255 - g) * 0.34));
            b = Math.min(255, Math.round(b + (255 - b) * 0.34));
            a = Math.min(238, a + 28);
          }
        }

        const p = dstRow + gx * 4;
        rgba[p] = r;
        rgba[p + 1] = g;
        rgba[p + 2] = b;
        rgba[p + 3] = a;
        if (a > 0) hasData = true;
      }
    }

    return { width: nx, height: ny, xMin, xMax, yMin, yMax, rgba, hasData };
  }

  // Map mode (1 active tier or priority-layered multi-tier)
  const tiers = normalizeActiveTiers(activeTiers);
  const layers = [];
  for (const id of tiers) {
    const reader = resolveTierGridReader(pickTierGrid(tierGrids, id));
    if (reader && reader.maxVal > 0) {
      layers.push({
        id,
        tier: OODA_TIERS[id],
        lut: getCachedLut(OODA_TIERS[id].lutName),
        reader,
      });
    }
  }
  if (!layers.length) return empty;

  const ref = layers[0].reader;
  const { nx, ny, xMin, xMax, yMin, yMax } = ref;
  const len = nx * ny;
  const rgba = new Uint8ClampedArray(len * 4);
  const multi = layers.length >= 2;
  const floor = multi ? MULTI_TIER_FLOOR : SINGLE_TIER_FLOOR;

  // Build uniform normalized Float32 arrays aligned to reference (nx, ny) for fast O(1) neighbor contour tests.
  const alignedNorms = layers.map(({ reader }) => {
    const arr = new Float32Array(len);
    if (!(reader.maxVal > 0)) return { arr, hasAny: false };
    let hasAny = false;
    const sameDims = reader.nx === nx && reader.ny === ny
      && reader.xMin === xMin && reader.xMax === xMax
      && reader.yMin === yMin && reader.yMax === yMax;
    if (sameDims) {
      for (let i = 0; i < len; i++) {
        const n = reader.normIdx(i);
        arr[i] = n;
        if (n >= floor) hasAny = true;
      }
    } else {
      const dx = (xMax - xMin) / nx;
      const dy = (yMax - yMin) / ny;
      const rSpanX = reader.xMax - reader.xMin;
      const rSpanY = reader.yMax - reader.yMin;
      for (let gy = 0; gy < ny; gy++) {
        const wy = yMin + (gy + 0.5) * dy;
        const rgy = Math.floor(((wy - reader.yMin) / rSpanY) * reader.ny);
        if (rgy < 0 || rgy >= reader.ny) continue;
        const rowOut = gy * nx;
        const rowIn = rgy * reader.nx;
        for (let gx = 0; gx < nx; gx++) {
          const wx = xMin + (gx + 0.5) * dx;
          const rgx = Math.floor(((wx - reader.xMin) / rSpanX) * reader.nx);
          if (rgx < 0 || rgx >= reader.nx) continue;
          const n = reader.normIdx(rowIn + rgx);
          arr[rowOut + gx] = n;
          if (n >= floor) hasAny = true;
        }
      }
    }
    return { arr, hasAny };
  });

  if (!alignedNorms.some((a) => a.hasAny)) {
    return { width: nx, height: ny, xMin, xMax, yMin, yMax, rgba, hasData: false };
  }

  let hasData = false;
  const layerCount = layers.length;

  for (let gy = 0; gy < ny; gy++) {
    const srcRow = gy * nx;
    const dstRow = (ny - 1 - gy) * nx * 4;
    for (let gx = 0; gx < nx; gx++) {
      const idx = srcRow + gx;

      // Strict priority ownership: first active tier in `red -> purple -> yellow -> green` above threshold owns pixel.
      let winIdx = -1;
      let winNorm = 0;
      for (let li = 0; li < layerCount; li++) {
        const n = alignedNorms[li].arr[idx];
        if (n >= floor) {
          winIdx = li;
          winNorm = n;
          break;
        }
      }
      if (winIdx < 0) continue;

      const lut = layers[winIdx].lut;
      const normArr = alignedNorms[winIdx].arr;
      const t = Math.pow(clamp(winNorm, 0, 1), 0.72);
      const lutOffset = clamp(Math.round(t * 255), 0, 255) * 4;
      let r = lut[lutOffset];
      let g = lut[lutOffset + 1];
      let b = lut[lutOffset + 2];
      let a = lut[lutOffset + 3];

      // Crisp iso-band contour accents at 0.35 and 0.70 (1-cell 4-connected boundary in the owning tier).
      let contourBoost = 0;
      if (winNorm >= ISO_HIGH) {
        const highEdge =
          (gx > 0 && normArr[idx - 1] < ISO_HIGH)
          || (gx + 1 < nx && normArr[idx + 1] < ISO_HIGH)
          || (gy > 0 && normArr[idx - nx] < ISO_HIGH)
          || (gy + 1 < ny && normArr[idx + nx] < ISO_HIGH);
        if (highEdge) contourBoost = 2;
      } else if (winNorm >= ISO_LOW) {
        const lowEdge =
          (gx > 0 && normArr[idx - 1] < ISO_LOW)
          || (gx + 1 < nx && normArr[idx + 1] < ISO_LOW)
          || (gy > 0 && normArr[idx - nx] < ISO_LOW)
          || (gy + 1 < ny && normArr[idx + nx] < ISO_LOW);
        if (lowEdge) contourBoost = 1;
      } else if (multi && winIdx < layerCount - 1) {
        // Subtle crisp outline where a higher-severity tier steps cleanly over a lower-severity tier.
        const stepEdge =
          (gx > 0 && normArr[idx - 1] < floor)
          || (gx + 1 < nx && normArr[idx + 1] < floor)
          || (gy > 0 && normArr[idx - nx] < floor)
          || (gy + 1 < ny && normArr[idx + nx] < floor);
        if (stepEdge) a = Math.min(226, a + 16);
      }

      if (contourBoost === 2) {
        r = Math.min(255, Math.round(r + (255 - r) * 0.42));
        g = Math.min(255, Math.round(g + (255 - g) * 0.42));
        b = Math.min(255, Math.round(b + (255 - b) * 0.42));
        a = Math.min(242, a + 34);
      } else if (contourBoost === 1) {
        r = Math.min(255, Math.round(r + (255 - r) * 0.22));
        g = Math.min(255, Math.round(g + (255 - g) * 0.22));
        b = Math.min(255, Math.round(b + (255 - b) * 0.22));
        a = Math.min(232, a + 22);
      }

      const p = dstRow + gx * 4;
      rgba[p] = r;
      rgba[p + 1] = g;
      rgba[p + 2] = b;
      rgba[p + 3] = a;
      if (a > 0) hasData = true;
    }
  }

  return { width: nx, height: ny, xMin, xMax, yMin, yMax, rgba, hasData };
}

// ---------------------------------------------------------------------------
// Canvas Drawing Primitives (No DOM, Safari-safe)

function makeOffscreenCanvas(width, height) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  return null;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawDiamond(ctx, x, y, r, fill, stroke = DARK_HALO, lineWidth = 2.8) {
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = stroke;
  ctx.stroke();
  ctx.fillStyle = fill;
  ctx.fill();
}

function drawHollowCircle(ctx, x, y, r, color, lineWidth = 2.2) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(2, 10, 16, 0.55)';
  ctx.fill();
  ctx.lineWidth = lineWidth + 2.2;
  ctx.strokeStyle = DARK_HALO;
  ctx.stroke();
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function drawArrowHead(ctx, tipX, tipY, angleRad, len, halfW, color) {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const bx = tipX - cos * len;
  const by = tipY - sin * len;
  const lx = bx - sin * halfW;
  const ly = by + cos * halfW;
  const rx = bx + sin * halfW;
  const ry = by - cos * halfW;
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(lx, ly);
  ctx.lineTo(rx, ry);
  ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 2.6;
  ctx.strokeStyle = DARK_HALO;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fill();
}

function drawCollisionMark(ctx, x, y, highlighted) {
  const arm = highlighted ? 7.2 : 5.8;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x - arm, y - arm);
  ctx.lineTo(x + arm, y + arm);
  ctx.moveTo(x + arm, y - arm);
  ctx.lineTo(x - arm, y + arm);
  ctx.lineWidth = highlighted ? 5.6 : 4.6;
  ctx.strokeStyle = DARK_HALO;
  ctx.stroke();
  ctx.lineWidth = highlighted ? 2.8 : 2.2;
  ctx.strokeStyle = highlighted ? '#fef08a' : '#ff3b3b';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, 1.5, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();
}

function rectOverlapArea(a, b, pad = 0) {
  const ox = Math.min(a.x + a.w + pad, b.x + b.w + pad) - Math.max(a.x - pad, b.x - pad);
  if (ox <= 0) return 0;
  const oy = Math.min(a.y + a.h + pad, b.y + b.h + pad) - Math.max(a.y - pad, b.y - pad);
  return oy > 0 ? ox * oy : 0;
}

function nearestPointOnRect(px, py, r) {
  return [clamp(px, r.x, r.x + r.w), clamp(py, r.y, r.y + r.h)];
}

/** Top-right Surface Wind Barb HUD card bounds in map2d.js (x = width - 246, y = 16, 230x84 + shadow). */
function computeWindBarbRect(width) {
  return { x: Math.max(0, width - 252), y: 10, w: 246, h: 98 };
}

/** Sanitizes an optional active-run badge string into a clean single-line caption. */
function sanitizeRunText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 120);
}

/** Greedy radial screen-space de-overlapper for Top-N cluster callout pills. */
function layoutClusterBadges(items, bounds, obstacles) {
  const placed = [];
  const calloutPad = 6; // >= 12 px minimum separation between callout pill bounding boxes
  const obstaclePad = 5;
  const rings = [
    { dist: 24, steps: 10 },
    { dist: 48, steps: 14 },
    { dist: 76, steps: 18 },
    { dist: 108, steps: 20 },
    { dist: 144, steps: 22 },
    { dist: 184, steps: 24 },
    { dist: 228, steps: 24 },
  ];

  // Anchor cloud center so badges bias outward from crowded clusters.
  let meanAx = 0;
  let meanAy = 0;
  for (const it of items) {
    meanAx += it.ax;
    meanAy += it.ay;
  }
  if (items.length > 0) {
    meanAx /= items.length;
    meanAy /= items.length;
  }

  const maxBoundsX = (w) => Math.max(bounds.minX, bounds.maxX - w);
  const maxBoundsY = (h) => Math.max(bounds.minY, bounds.maxY - h);

  const scoreCandidate = (it, cand) => {
    let hardOverlap = 0;
    let padOverlap = 0;
    for (const p of placed) {
      const touch = rectOverlapArea(cand, p, 1);
      if (touch > 0) hardOverlap += touch + 500;
      padOverlap += rectOverlapArea(cand, p, calloutPad);
    }
    for (const ob of obstacles) {
      const touch = rectOverlapArea(cand, ob, 1);
      if (touch > 0) hardOverlap += touch * 1.4 + 400;
      padOverlap += rectOverlapArea(cand, ob, obstaclePad) * 1.4;
    }
    // Softly discourage covering any cluster anchor dot without ever overriding pill separation.
    let anchorPenalty = 0;
    for (const other of items) {
      if (other.ax >= cand.x - 7 && other.ax <= cand.x + cand.w + 7 && other.ay >= cand.y - 7 && other.ay <= cand.y + cand.h + 7) {
        anchorPenalty += 180;
      }
    }
    const [nx, ny] = nearestPointOnRect(it.ax, it.ay, cand);
    const leaderLen = Math.hypot(nx - it.ax, ny - it.ay);
    const cost = hardOverlap * 1000 + padOverlap * 120 + anchorPenalty + leaderLen;
    return { cost, hardOverlap, padOverlap, anchorPenalty, leaderLen };
  };

  for (const it of items) {
    const outAngle = Math.hypot(it.ax - meanAx, it.ay - meanAy) > 4
      ? Math.atan2(it.ay - meanAy, it.ax - meanAx)
      : -Math.PI * 0.25;

    let best = null;
    let bestCost = Infinity;
    let bestClear = false;
    let bestHard = Infinity;

    for (const ring of rings) {
      for (let s = 0; s < ring.steps; s++) {
        // Alternate clockwise/counter-clockwise around the outward bias angle.
        const stepOff = s === 0 ? 0 : (s % 2 === 1 ? Math.ceil(s / 2) : -Math.ceil(s / 2));
        const ang = outAngle + (stepOff * (Math.PI * 2)) / ring.steps;
        const cx = it.ax + Math.cos(ang) * (ring.dist + it.w * 0.36);
        const cy = it.ay + Math.sin(ang) * (ring.dist + it.h * 0.56);
        const rx = clamp(cx - it.w * 0.5, bounds.minX, maxBoundsX(it.w));
        const ry = clamp(cy - it.h * 0.5, bounds.minY, maxBoundsY(it.h));
        const cand = { x: rx, y: ry, w: it.w, h: it.h };

        const ev = scoreCandidate(it, cand);
        if (ev.cost < bestCost) {
          bestCost = ev.cost;
          bestHard = ev.hardOverlap;
          bestClear = ev.hardOverlap === 0 && ev.padOverlap === 0 && ev.anchorPenalty === 0;
          best = cand;
          if (bestClear && ev.leaderLen <= ring.dist + 22) break;
        }
      }
      if (best && bestClear) break;
    }

    // Fallback vertical strip scan inside bounds if all radial rings hit an overlap (e.g. 8 dense clusters).
    if (bestHard > 0 || !bestClear) {
      const stepY = it.h + calloutPad * 2;
      const colXs = [
        clamp(it.ax - it.w * 0.5, bounds.minX, maxBoundsX(it.w)),
        bounds.minX,
        maxBoundsX(it.w),
        clamp((bounds.minX + maxBoundsX(it.w)) * 0.5, bounds.minX, maxBoundsX(it.w)),
      ];
      const maxY = maxBoundsY(it.h);
      for (const x of colXs) {
        for (let y = bounds.minY; y <= maxY; y += stepY) {
          const cand = { x, y, w: it.w, h: it.h };
          const ev = scoreCandidate(it, cand);
          if (ev.cost < bestCost) {
            bestCost = ev.cost;
            bestHard = ev.hardOverlap;
            bestClear = ev.hardOverlap === 0 && ev.padOverlap === 0 && ev.anchorPenalty === 0;
            best = cand;
          }
        }
      }
    }

    if (best) {
      placed.push({ ...it, x: best.x, y: best.y });
    }
  }
  return placed;
}

// ---------------------------------------------------------------------------
// Stateful Overlay Renderer Factory

const DEFAULT_STATE = Object.freeze({
  visible: false,
  mode: 'map',
  spatialMode: 'trigger',
  activeTiers: Object.freeze(['red', 'purple', 'yellow', 'green']),
  tierGrids: null,
  deltaGrid: null,
  deltaLabel: '',
  activeRunText: '',
  clusters: Object.freeze([]),
  deltaClusters: Object.freeze([]),
  sampleEvents: Object.freeze([]),
  collisions: Object.freeze([]),
  opacity: 0.78,
  showCallouts: true,
  showEvents: true,
  showLegend: true,
  selectedClusterRank: null,
  selectedEvent: null,
  verticalGuide: null,
  replayPair: null,
  topInsetPx: 92,
  bottomInsetPx: 24,
  leftInsetPx: 12,
  rightInsetPx: 12,
  unitLabel: 'events/hr/NM²',
  revision: 0,
});

function gridEntrySignature(g) {
  if (!g) return null;
  return {
    g,
    buf: g.values ?? g.data ?? g.valuesQ16 ?? null,
    peak: g.maxAbsVal ?? g.maxVal ?? 0,
    nx: g.nx ?? 0,
    ny: g.ny ?? 0,
  };
}

function sameGridEntry(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.g === b.g && a.buf === b.buf && a.peak === b.peak && a.nx === b.nx && a.ny === b.ny;
}

function buildTierGridSignature(tierGrids, activeTierList) {
  if (!tierGrids || typeof tierGrids !== 'object') return null;
  return activeTierList.map((id) => gridEntrySignature(pickTierGrid(tierGrids, id)));
}

function sameTierGridRefs(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameGridEntry(a[i], b[i])) return false;
  }
  return true;
}

function hasAnyValidTierGrid(tierGrids, activeTierList) {
  if (!tierGrids || typeof tierGrids !== 'object') return false;
  for (const id of activeTierList) {
    const g = pickTierGrid(tierGrids, id);
    if (g && g.nx > 0 && g.ny > 0 && (g.values || g.data || g.valuesQ16)) return true;
  }
  return false;
}

function hasValidDeltaGrid(deltaGrid) {
  return Boolean(deltaGrid && deltaGrid.nx > 0 && deltaGrid.ny > 0 && (deltaGrid.values || deltaGrid.data));
}

function hitIdentityOf(hit) {
  if (!hit) return '';
  if (hit.kind === 'cluster') return `cluster:${hit.rank ?? hit.cluster?.rank ?? ''}`;
  if (hit.kind === 'event') return `event:${eventKey(hit.event)}`;
  return '';
}

function fitTextToWidth(ctx, str, maxW) {
  if (!str || !(maxW > 12)) return '';
  if (ctx.measureText(str).width <= maxW) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(`${str.slice(0, mid).trimEnd()}…`).width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${str.slice(0, lo).trimEnd()}…` : '…';
}

/**
 * Creates a reusable Canvas 2D Hot-Spot Overlay instance with offscreen raster caching,
 * non-muddy priority compositing, Flow arrows, non-overlapping Top-N callouts, single-event
 * inspection vectors, corner colorbar legend, and interactive hit-testing.
 */
export function createHotSpotOverlay(initialState = {}) {
  let state = { ...DEFAULT_STATE };
  let activeTierList = normalizeActiveTiers(state.activeTiers);
  let activeGridRefs = null;
  let activeDeltaSig = null;

  let rasterDirty = true;
  let rasterCache = null; // { width, height, xMin, xMax, yMin, yMax, hasData }
  let offscreenCanvas = null;
  let offscreenCtx = null;

  let hoveredHit = null;
  let hoveredKey = '';
  let placedBadges = []; // updated on draw() for exact pill bounding-box hit-testing
  let mergedCollisions = [];

  function rebuildCollisionsCache() {
    const out = [];
    const seen = new Set();
    const pushIf = (ev) => {
      if (!ev) return;
      const k = eventKey(ev);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(ev);
    };
    if (Array.isArray(state.collisions)) {
      for (const ev of state.collisions) pushIf(ev);
    }
    if (Array.isArray(state.sampleEvents)) {
      for (const ev of state.sampleEvents) {
        if (ev && ev.collision) pushIf(ev);
      }
    }
    mergedCollisions = out;
  }

  function setState(patch) {
    if (!patch || typeof patch !== 'object') return;
    const prevMode = state.mode;
    const prevTierKey = activeTierList.join(',');
    const prevGridRefs = activeGridRefs;
    const prevDeltaSig = activeDeltaSig;
    const prevRevision = state.revision;
    const prevCollisions = state.collisions;
    const prevSampleEvents = state.sampleEvents;

    state = { ...state, ...patch };
    if (Object.prototype.hasOwnProperty.call(patch, 'activeRunText')) {
      state.activeRunText = sanitizeRunText(patch.activeRunText);
    }
    activeTierList = normalizeActiveTiers(state.activeTiers);
    activeGridRefs = buildTierGridSignature(state.tierGrids, activeTierList);
    activeDeltaSig = gridEntrySignature(state.deltaGrid);

    const tierKey = activeTierList.join(',');
    if (
      state.mode !== prevMode
      || tierKey !== prevTierKey
      || !sameTierGridRefs(activeGridRefs, prevGridRefs)
      || !sameGridEntry(activeDeltaSig, prevDeltaSig)
      || state.revision !== prevRevision
    ) {
      rasterDirty = true;
    }

    if (state.collisions !== prevCollisions || state.sampleEvents !== prevSampleEvents) {
      rebuildCollisionsCache();
    }
  }

  if (initialState && Object.keys(initialState).length > 0) {
    setState(initialState);
  }

  function ensureRaster() {
    if (!rasterDirty) return;
    rasterDirty = false;
    const res = rasterizeHotSpotToRgba({
      mode: state.mode,
      activeTiers: activeTierList,
      tierGrids: state.tierGrids,
      deltaGrid: state.deltaGrid,
    });
    rasterCache = {
      width: res.width,
      height: res.height,
      xMin: res.xMin,
      xMax: res.xMax,
      yMin: res.yMin,
      yMax: res.yMax,
      hasData: res.hasData,
    };

    if (!res.hasData || res.width <= 0 || res.height <= 0) {
      return;
    }

    if (!offscreenCanvas || offscreenCanvas.width !== res.width || offscreenCanvas.height !== res.height) {
      offscreenCanvas = makeOffscreenCanvas(res.width, res.height);
      offscreenCtx = offscreenCanvas ? offscreenCanvas.getContext('2d') : null;
    }
    if (!offscreenCtx) return;

    const img = offscreenCtx.createImageData(res.width, res.height);
    img.data.set(res.rgba);
    offscreenCtx.putImageData(img, 0, 0);
  }

  function isVisible() {
    if (!state.visible) return false;
    const hasTierGrids = hasAnyValidTierGrid(state.tierGrids, activeTierList);
    const hasDelta = hasValidDeltaGrid(state.deltaGrid);
    const hasClusters = (Array.isArray(state.clusters) && state.clusters.length > 0)
      || (Array.isArray(state.deltaClusters) && state.deltaClusters.length > 0);
    const hasEvents = mergedCollisions.length > 0
      || (Array.isArray(state.sampleEvents) && state.sampleEvents.length > 0)
      || Boolean(state.selectedEvent);
    return Boolean(hasTierGrids || hasDelta || hasClusters || hasEvents);
  }

  function activeClusterList() {
    if (state.mode === 'delta') {
      const src = Array.isArray(state.deltaClusters) && state.deltaClusters.length > 0
        ? state.deltaClusters
        : (Array.isArray(state.clusters) ? state.clusters : []);
      return src.slice(0, 5);
    }
    return Array.isArray(state.clusters) ? state.clusters.slice(0, 8) : [];
  }

  function drawRasterLayer(ctx, map) {
    ensureRaster();
    if (!rasterCache?.hasData || !offscreenCanvas) return;
    const [sx0, sy0] = map.worldToScreen(rasterCache.xMin, rasterCache.yMax);
    const [sx1, sy1] = map.worldToScreen(rasterCache.xMax, rasterCache.yMin);
    const dw = sx1 - sx0;
    const dh = sy1 - sy0;
    if (!Number.isFinite(dw) || !Number.isFinite(dh) || dw <= 0 || dh <= 0) return;

    const baseAlpha = clamp(Number.isFinite(state.opacity) ? state.opacity : 0.78, 0, 1);
    const alpha = state.replayPair ? Math.min(baseAlpha, 0.34) : baseAlpha;
    if (alpha <= 0) return;

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.globalAlpha = alpha;
    ctx.drawImage(offscreenCanvas, sx0, sy0, dw, dh);
    ctx.restore();
  }

  function drawSampleEventsAndCollisions(ctx, map) {
    if (state.showEvents === false) return;
    const { width, height } = map.size;
    const redActive = activeTierList.includes('red');
    const selectedKey = eventKey(state.selectedEvent);
    const hoverEvKey = hoveredHit?.kind === 'event' ? eventKey(hoveredHit.event) : '';

    // Subtle clickable dots for sample events (kept low-alpha so KDE contours stay clear).
    if (state.mode === 'map' && !state.replayPair && Array.isArray(state.sampleEvents) && state.sampleEvents.length > 0) {
      const limit = Math.min(state.sampleEvents.length, MAX_SAMPLE_EVENT_MARKERS);
      ctx.save();
      for (let i = 0; i < limit; i++) {
        const ev = state.sampleEvents[i];
        if (!ev || ev.collision) continue;
        const k = eventKey(ev);
        if (k === selectedKey || k === hoverEvKey) continue;
        const tier = displayTierOfEvent(ev, activeTierList);
        if (!tier) continue;
        const pt = eventPoint(ev, state.spatialMode);
        if (!pt) continue;
        const [sx, sy] = map.worldToScreen(pt.x, pt.y);
        if (sx < -8 || sy < -8 || sx > width + 8 || sy > height + 8) continue;

        ctx.beginPath();
        ctx.arc(sx, sy, tier.id === 'red' ? 3.1 : 2.3, 0, Math.PI * 2);
        ctx.globalAlpha = tier.id === 'red' ? 0.62 : 0.36;
        ctx.fillStyle = tier.hex;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(2, 10, 16, 0.72)';
        ctx.stroke();
      }
      ctx.restore();
    }

    // Prominent collision X markers whenever Red is active (or in Delta mode if provided).
    if ((redActive || state.mode === 'delta') && mergedCollisions.length > 0) {
      ctx.save();
      if (state.replayPair) ctx.globalAlpha = 0.45;
      for (let i = 0; i < mergedCollisions.length; i++) {
        const ev = mergedCollisions[i];
        const pt = eventPoint(ev, state.spatialMode === 'trigger' ? 'trigger' : 'cpa');
        if (!pt) continue;
        const [sx, sy] = map.worldToScreen(pt.x, pt.y);
        if (sx < -16 || sy < -16 || sx > width + 16 || sy > height + 16) continue;
        const k = eventKey(ev);
        drawCollisionMark(ctx, sx, sy, k === selectedKey || k === hoverEvKey);
      }
      ctx.restore();
    }
  }

  function drawFlowArrows(ctx, map, theme) {
    if (state.spatialMode !== 'flow' || state.replayPair) return;
    const clusters = activeClusterList();
    if (!clusters.length) return;
    const { width, height } = map.size;
    const hoverRank = hoveredHit?.kind === 'cluster' ? (hoveredHit.rank ?? hoveredHit.cluster?.rank) : null;

    ctx.save();
    for (let i = 0; i < clusters.length; i++) {
      const cl = clusters[i];
      const tr = cl?.meanTrigger;
      const cp = cl?.meanCpa;
      if (!tr || !cp || !Number.isFinite(tr.x) || !Number.isFinite(tr.y) || !Number.isFinite(cp.x) || !Number.isFinite(cp.y)) {
        continue;
      }
      const [tx, ty] = map.worldToScreen(tr.x, tr.y);
      const [cx, cy] = map.worldToScreen(cp.x, cp.y);
      if (
        (tx < -40 && cx < -40) || (tx > width + 40 && cx > width + 40)
        || (ty < -40 && cy < -40) || (ty > height + 40 && cy > height + 40)
      ) {
        continue;
      }

      const rank = cl.rank ?? (i + 1);
      const active = rank === state.selectedClusterRank || rank === hoverRank;
      const tier = tierInfoOfCluster(cl);
      const color = state.mode === 'delta'
        ? deltaAccentForCluster(cl, tier.hex)
        : tier.hex;

      const dx = cx - tx;
      const dy = cy - ty;
      const pxLen = Math.hypot(dx, dy);
      const shiftFt = Number.isFinite(cl.meanShiftFt)
        ? cl.meanShiftFt
        : Math.hypot(cp.x - tr.x, cp.y - tr.y);

      if (pxLen >= 6) {
        const ux = dx / pxLen;
        const uy = dy / pxLen;
        // Pull shaft tip back slightly so arrowhead lands cleanly against the CPA diamond edge.
        const endPull = Math.min(7.5, pxLen * 0.35);
        const ex = cx - ux * endPull;
        const ey = cy - uy * endPull;
        const bend = pxLen >= 22 ? Math.min(18, pxLen * 0.14) : 0;
        const ctrlX = (tx + ex) * 0.5 - uy * bend;
        const ctrlY = (ty + ey) * 0.5 + ux * bend;

        ctx.beginPath();
        ctx.moveTo(tx, ty);
        if (bend > 0) ctx.quadraticCurveTo(ctrlX, ctrlY, ex, ey);
        else ctx.lineTo(ex, ey);
        ctx.lineCap = 'round';
        ctx.lineWidth = active ? 6.8 : 5.4;
        ctx.strokeStyle = DARK_HALO;
        ctx.stroke();

        ctx.lineWidth = active ? 3.5 : 2.5;
        ctx.strokeStyle = color;
        ctx.stroke();

        // Tangent at t = 1 of quadratic Bezier points from control point to end point.
        const headAng = bend > 0 ? Math.atan2(ey - ctrlY, ex - ctrlX) : Math.atan2(dy, dx);
        drawArrowHead(ctx, ex, ey, headAng, active ? 10.5 : 9.2, active ? 5.2 : 4.5, color);

        // Compact distance pill near midpoint when shift >= 400 ft and arrow is legible on screen.
        if (shiftFt >= 400 && pxLen >= 34) {
          const midX = bend > 0 ? (0.25 * tx + 0.5 * ctrlX + 0.25 * ex) : (tx + ex) * 0.5;
          const midY = bend > 0 ? (0.25 * ty + 0.5 * ctrlY + 0.25 * ey) : (ty + ey) * 0.5;
          const distText = `${whole(shiftFt)} ft`;
          ctx.font = `700 9.5px ${FONT}`;
          const pw = ctx.measureText(distText).width + 10;
          const ph = 16;
          const px = midX - pw * 0.5;
          const py = midY - ph * 0.5;
          roundRectPath(ctx, px, py, pw, ph, 4);
          ctx.fillStyle = theme.pillBg;
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = color;
          ctx.stroke();
          ctx.fillStyle = theme.pillText;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(distText, midX, midY + 0.5);
        }
      }

      // Start pin: hollow Trigger circle (r = 5.5)
      drawHollowCircle(ctx, tx, ty, active ? 6.2 : 5.5, color, active ? 2.6 : 2.2);

      // End pin: filled CPA diamond
      drawDiamond(ctx, cx, cy, active ? 7.2 : 6.0, color, DARK_HALO, 3.0);
      ctx.beginPath();
      ctx.arc(cx, cy, 1.6, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
    }
    ctx.restore();
  }

  function drawCalloutBadges(ctx, map, theme, legendRect, activeRunRect) {
    placedBadges = [];
    if (state.showCallouts === false || state.replayPair) return;
    const clusters = activeClusterList();
    if (!clusters.length) return;

    const { width, height } = map.size;
    if (width < 220 || height < 140) return;

    const leftInset = Math.max(10, Number.isFinite(state.leftInsetPx) ? state.leftInsetPx : 12);
    const rightInset = Math.max(10, Number.isFinite(state.rightInsetPx) ? state.rightInsetPx : 12);
    const topInset = Math.max(10, Number.isFinite(state.topInsetPx) ? state.topInsetPx : 92);
    const bottomInset = Math.max(16, Number.isFinite(state.bottomInsetPx) ? state.bottomInsetPx : 24);
    const bounds = {
      minX: leftInset,
      maxX: Math.max(leftInset + 80, width - rightInset),
      minY: topInset,
      maxY: Math.max(topInset + 30, height - bottomInset),
    };

    const obstacles = [
      // Reserve top-right Wind Barb HUD card area in map2d.js so badges never sit under it.
      computeWindBarbRect(width),
    ];
    if (legendRect) obstacles.push(legendRect);
    if (activeRunRect) obstacles.push(activeRunRect);

    const items = [];
    ctx.save();
    for (let i = 0; i < clusters.length; i++) {
      const cl = clusters[i];
      const anchor = clusterAnchorPoint(cl, state.spatialMode);
      if (!anchor) continue;
      const [ax, ay] = map.worldToScreen(anchor.x, anchor.y);
      if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
      if (ax < -24 || ay < -24 || ax > width + 24 || ay > height + 24) continue;

      const rank = cl.rank ?? (i + 1);
      const tier = tierInfoOfCluster(cl);
      const accent = state.mode === 'delta'
        ? deltaAccentForCluster(cl, tier.hex)
        : tier.hex;
      const rankText = `#${rank}`;
      const rawTitle = cl.label || formatKindLabel(cl.dominantKinds?.[0]?.key) || cl.location || 'Hot Spot';
      const title = rawTitle.length > 26 ? `${rawTitle.slice(0, 25).trimEnd()}…` : rawTitle;
      let rateText = '';
      if (state.mode === 'delta' && Number.isFinite(cl.deltaRatePerHr)) {
        rateText = ` · ${cl.deltaRatePerHr >= 0 ? '+' : ''}${fmtRate(cl.deltaRatePerHr)}/hr`;
      } else if (Number.isFinite(cl.ratePerHr)) {
        rateText = ` · ${fmtRate(cl.ratePerHr)}/hr`;
      } else if (Number.isFinite(cl.count)) {
        rateText = ` · ${whole(cl.count)}`;
      }

      ctx.font = `800 11px ${FONT}`;
      const rankW = ctx.measureText(rankText).width;
      ctx.font = `600 11px ${FONT}`;
      const titleW = ctx.measureText(title).width;
      ctx.font = `700 10.5px ${FONT}`;
      const rateW = rateText ? ctx.measureText(rateText).width : 0;

      const w = Math.ceil(10 + rankW + 5 + titleW + rateW + 9);
      const h = 24;
      items.push({ cluster: cl, rank, ax, ay, w, h, accent, rankText, rankW, title, titleW, rateText });
    }

    placedBadges = layoutClusterBadges(items, bounds, obstacles);
    const hoverRank = hoveredHit?.kind === 'cluster' ? (hoveredHit.rank ?? hoveredHit.cluster?.rank) : null;

    // Pass 1: Leader lines & centroid dots (under all pills)
    for (const b of placedBadges) {
      const active = b.rank === state.selectedClusterRank || b.rank === hoverRank;
      const [lx, ly] = nearestPointOnRect(b.ax, b.ay, b);
      ctx.beginPath();
      ctx.moveTo(b.ax, b.ay);
      ctx.lineTo(lx, ly);
      ctx.lineWidth = active ? 3.2 : 2.4;
      ctx.strokeStyle = DARK_HALO;
      ctx.stroke();
      ctx.lineWidth = active ? 1.8 : 1.2;
      ctx.strokeStyle = b.accent;
      ctx.stroke();

      // In Flow mode, meanCpa already has a prominent diamond; otherwise draw a crisp centroid dot.
      if (state.spatialMode !== 'flow' || !b.cluster.meanTrigger || !b.cluster.meanCpa) {
        ctx.beginPath();
        ctx.arc(b.ax, b.ay, active ? 5.2 : 4.0, 0, Math.PI * 2);
        ctx.fillStyle = b.accent;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = DARK_HALO;
        ctx.stroke();
      }
    }

    // Pass 2: Glass callout pills (non-active first, active on top)
    const ordered = placedBadges.slice().sort((a, b) => {
      const aAct = (a.rank === state.selectedClusterRank || a.rank === hoverRank) ? 1 : 0;
      const bAct = (b.rank === state.selectedClusterRank || b.rank === hoverRank) ? 1 : 0;
      return aAct - bAct;
    });

    for (const b of ordered) {
      const active = b.rank === state.selectedClusterRank || b.rank === hoverRank;
      ctx.save();
      ctx.shadowColor = theme.shadow;
      ctx.shadowBlur = active ? 12 : 6;
      ctx.shadowOffsetY = 2;
      roundRectPath(ctx, b.x, b.y, b.w, b.h, 5);
      ctx.fillStyle = theme.glassBg;
      ctx.fill();
      ctx.restore();

      // Colored left accent bar clipped cleanly inside pill radius
      ctx.save();
      roundRectPath(ctx, b.x, b.y, b.w, b.h, 5);
      ctx.clip();
      ctx.fillStyle = b.accent;
      ctx.fillRect(b.x, b.y, 4, b.h);
      ctx.restore();

      roundRectPath(ctx, b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1, 5);
      ctx.lineWidth = active ? 1.8 : 1;
      ctx.strokeStyle = active ? theme.glassActiveBorder : theme.glassBorder;
      ctx.stroke();

      const textY = b.y + b.h * 0.5 + 0.5;
      let cursorX = b.x + 10;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';

      ctx.font = `800 11px ${FONT}`;
      ctx.fillStyle = b.accent;
      ctx.fillText(b.rankText, cursorX, textY);
      cursorX += b.rankW + 5;

      ctx.font = `600 11px ${FONT}`;
      ctx.fillStyle = theme.textPrimary;
      ctx.fillText(b.title, cursorX, textY);
      cursorX += b.titleW;

      if (b.rateText) {
        ctx.font = `700 10.5px ${FONT}`;
        ctx.fillStyle = theme.textMuted;
        ctx.fillText(b.rateText, cursorX, textY);
      }
    }
    ctx.restore();
  }

  function drawSingleEventVector(ctx, map, theme, ev, isPrimary) {
    if (!ev) return;
    const { tx, ty, cx, cy } = eventCoords(ev);
    const hasT = Number.isFinite(tx) && Number.isFinite(ty);
    const hasC = Number.isFinite(cx) && Number.isFinite(cy);
    if (!hasT && !hasC) return;

    const tier = tierInfoOfEvent(ev);
    const color = tier.hex;
    const [stx, sty] = hasT ? map.worldToScreen(tx, ty) : map.worldToScreen(cx, cy);
    const [scx, scy] = hasC ? map.worldToScreen(cx, cy) : [stx, sty];
    const shiftFt = hasT && hasC ? Math.hypot(cx - tx, cy - ty) : 0;

    ctx.save();
    if (hasT && hasC) {
      const pxLen = Math.hypot(scx - stx, scy - sty);
      if (pxLen >= 4) {
        // High-contrast dashed Trigger -> CPA connector
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(stx, sty);
        ctx.lineTo(scx, scy);
        ctx.setLineDash([7, 5]);
        ctx.lineWidth = 4.6;
        ctx.strokeStyle = DARK_HALO;
        ctx.stroke();

        ctx.lineWidth = 2.2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
        ctx.setLineDash([]);

        if (pxLen >= 16) {
          const ux = (scx - stx) / pxLen;
          const uy = (scy - sty) / pxLen;
          const ang = Math.atan2(scy - sty, scx - stx);
          drawArrowHead(ctx, scx - ux * 8, scy - uy * 8, ang, 10, 4.8, color);
        }
      }

      // Start pin: hollow Trigger circle
      drawHollowCircle(ctx, stx, sty, 6.2, '#ffffff', 2.4);
      ctx.beginPath();
      ctx.arc(stx, sty, 4.0, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // End pin: CPA filled diamond (or collision X)
      if (ev.collision) {
        drawCollisionMark(ctx, scx, scy, true);
      } else {
        drawDiamond(ctx, scx, scy, 7.6, color, DARK_HALO, 3.2);
        ctx.beginPath();
        ctx.arc(scx, scy, 2.0, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }
    } else {
      // Trigger-only event (e.g. Tower 2a SI refusal or fly-through)
      ctx.beginPath();
      ctx.arc(stx, sty, 10.5, 0, Math.PI * 2);
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = DARK_HALO;
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      drawHollowCircle(ctx, stx, sty, 6.2, color, 2.4);
    }

    // Crisp floating readout pill
    if (isPrimary) {
      const pair = `${ev.idA ?? '?'} vs ${ev.idB ?? '?'}`;
      const kindStr = formatKindLabel(displayKindOfEvent(ev));
      const parts = [pair, kindStr];
      if (Number.isFinite(ev.latFt) && Number.isFinite(ev.vertFt)) {
        parts.push(`${whole(ev.latFt)} ft lat / ${whole(ev.vertFt)} ft vert`);
      } else if (Number.isFinite(ev.latFt)) {
        parts.push(`${whole(ev.latFt)} ft lat`);
      }
      if (hasT && hasC) {
        parts.push(`Trigger → CPA ${whole(shiftFt)} ft`);
      }

      const fullLine = parts.join(' · ');
      const { width, height } = map.size;
      const leftInset = Math.max(10, Number.isFinite(state.leftInsetPx) ? state.leftInsetPx : 12);
      const rightInset = Math.max(10, Number.isFinite(state.rightInsetPx) ? state.rightInsetPx : 12);
      const maxPillW = Math.max(200, width - leftInset - rightInset - 8);
      ctx.font = `700 11px ${FONT}`;
      let lines;
      if (ctx.measureText(fullLine).width + 22 <= maxPillW) {
        lines = [fullLine];
      } else {
        lines = [
          parts.slice(0, 2).join(' · '),
          parts.slice(2).join(' · '),
        ].filter(Boolean);
      }

      const lineWidths = lines.map((ln) => ctx.measureText(ln).width);
      const pillW = Math.min(maxPillW, Math.ceil(Math.max(...lineWidths) + 22));
      const pillH = lines.length === 1 ? 26 : 42;
      const anchorX = hasT && hasC ? (stx + scx) * 0.5 : stx;
      const anchorY = hasT && hasC ? Math.min(sty, scy) : sty;

      const topInset = Math.max(10, Number.isFinite(state.topInsetPx) ? state.topInsetPx : 92);
      const bottomInset = Math.max(16, Number.isFinite(state.bottomInsetPx) ? state.bottomInsetPx : 24);
      const px = clamp(anchorX - pillW * 0.5, leftInset, Math.max(leftInset, width - rightInset - pillW));
      let py = anchorY - pillH - 16;
      if (py < topInset) py = anchorY + 18;
      py = clamp(py, topInset, Math.max(topInset, height - bottomInset - pillH));

      ctx.save();
      ctx.shadowColor = theme.shadow;
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 3;
      roundRectPath(ctx, px, py, pillW, pillH, 6);
      ctx.fillStyle = theme.glassBg;
      ctx.fill();
      ctx.restore();

      ctx.save();
      roundRectPath(ctx, px, py, pillW, pillH, 6);
      ctx.clip();
      ctx.fillStyle = color;
      ctx.fillRect(px, py, 4, pillH);
      ctx.restore();

      roundRectPath(ctx, px + 0.5, py + 0.5, pillW - 1, pillH - 1, 6);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color;
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (let li = 0; li < lines.length; li++) {
        ctx.font = li === 0 ? `700 11px ${FONT}` : `600 10.5px ${FONT}`;
        ctx.fillStyle = li === 0 ? theme.textPrimary : theme.textMuted;
        const ly = lines.length === 1 ? (py + pillH * 0.5 + 0.5) : (py + 13 + li * 16);
        ctx.fillText(lines[li], px + 11, ly);
      }
    }
    ctx.restore();
  }

  function computeLegendRect(map) {
    if (state.showLegend === false || state.replayPair) return null;
    const { width, height } = map.size;
    if (width < 280 || height < 200) return null;

    const leftInset = Math.max(12, Number.isFinite(state.leftInsetPx) ? state.leftInsetPx : 12);
    const rightInset = Math.max(12, Number.isFinite(state.rightInsetPx) ? state.rightInsetPx : 12);
    const topInset = Math.max(12, Number.isFinite(state.topInsetPx) ? state.topInsetPx : 92);
    const bottomInset = Math.max(20, Number.isFinite(state.bottomInsetPx) ? state.bottomInsetPx : 24);
    const placeLegend = (w, h) => {
      const maxX = Math.max(12, width - rightInset - w);
      const x = Math.min(leftInset, maxX);
      const y = Math.max(topInset, height - bottomInset - h);
      return { x, y, w, h };
    };

    if (state.mode === 'delta') {
      if (!hasValidDeltaGrid(state.deltaGrid)) return null;
      return placeLegend(224, 58);
    }

    const activeValid = activeTierList.filter((id) => {
      const r = resolveTierGridReader(pickTierGrid(state.tierGrids, id));
      return Boolean(r && r.maxVal > 0);
    });
    if (!activeValid.length) return null;

    if (activeValid.length === 1) {
      return placeLegend(224, 58);
    }

    return placeLegend(232, 24 + activeValid.length * 18 + 16);
  }

  function drawGradientBar(ctx, x, y, w, h, lutName, isDelta = false) {
    const grad = ctx.createLinearGradient(x, 0, x + w, 0);
    const stops = PALETTE_STOPS[PALETTE_NAME_ALIASES[lutName] ?? 'red_hot'];
    for (const [pos, r, g, b, a] of stops) {
      // Display bar at full saturation (slightly boosted alpha so low-end hue is readable in legend).
      const visAlpha = isDelta
        ? (a === 0 ? 0.08 : Math.min(1, (a / 218) * 0.95))
        : (pos === 0 ? 0.12 : Math.min(1, (a / 218) * 0.95));
      grad.addColorStop(pos, `rgba(${r}, ${g}, ${b}, ${visAlpha.toFixed(3)})`);
    }
    roundRectPath(ctx, x, y, w, h, 3);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.stroke();

    if (isDelta) {
      // Zero midpoint hairline tick
      const midX = x + w * 0.5;
      ctx.beginPath();
      ctx.moveTo(midX, y - 1);
      ctx.lineTo(midX, y + h + 1);
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.75)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  function drawCornerLegend(ctx, map, theme, rect) {
    if (!rect) return;
    const unit = state.unitLabel || 'events/hr/NM²';

    ctx.save();
    ctx.shadowColor = theme.shadow;
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 2;
    roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, 7);
    ctx.fillStyle = theme.glassBg;
    ctx.fill();
    ctx.restore();

    ctx.save();
    roundRectPath(ctx, rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1, 7);
    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.glassBorder;
    ctx.stroke();

    const padX = rect.x + 10;
    const innerW = rect.w - 20;

    if (state.mode === 'delta') {
      const dg = state.deltaGrid;
      const vals = dg?.values ?? dg?.data;
      const maxAbs = Number.isFinite(dg?.maxAbsVal) && dg.maxAbsVal > 0
        ? dg.maxAbsVal
        : (vals ? computeArrayMax(vals, dg.nx * dg.ny, true) : 0);

      const rawTitle = state.deltaLabel ? `Delta · ${state.deltaLabel}` : 'Delta Density (A − B)';
      ctx.font = `500 8.5px ${FONT}`;
      const unitW = ctx.measureText(unit).width;
      ctx.fillStyle = theme.textMuted;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(unit, padX + innerW, rect.y + 15);

      ctx.font = `700 10px ${FONT}`;
      ctx.fillStyle = theme.textPrimary;
      ctx.textAlign = 'left';
      ctx.fillText(fitTextToWidth(ctx, rawTitle, innerW - unitW - 8), padX, rect.y + 15);

      drawGradientBar(ctx, padX, rect.y + 22, innerW, 10, 'blue_red_delta', true);

      const peakStr = fmtPeakDensity(maxAbs);
      ctx.font = `700 9.5px ${FONT}`;
      ctx.fillStyle = '#38bdf8';
      ctx.textAlign = 'left';
      ctx.fillText(`−${peakStr} (−Δ)`, padX, rect.y + 46);
      ctx.fillStyle = theme.textMuted;
      ctx.textAlign = 'center';
      ctx.fillText('0', padX + innerW * 0.5, rect.y + 46);
      ctx.fillStyle = '#fb923c';
      ctx.textAlign = 'right';
      ctx.fillText(`+${peakStr} (+Δ)`, padX + innerW, rect.y + 46);
      ctx.restore();
      return;
    }

    const activeReaders = [];
    for (const id of activeTierList) {
      const reader = resolveTierGridReader(pickTierGrid(state.tierGrids, id));
      if (reader && reader.maxVal > 0) activeReaders.push({ tier: OODA_TIERS[id], reader });
    }
    if (!activeReaders.length) {
      ctx.restore();
      return;
    }

    if (activeReaders.length === 1) {
      const { tier, reader } = activeReaders[0];
      ctx.beginPath();
      ctx.arc(padX + 4, rect.y + 12, 4, 0, Math.PI * 2);
      ctx.fillStyle = tier.hex;
      ctx.fill();

      ctx.font = `600 9px ${FONT}`;
      const unitW = ctx.measureText(unit).width;
      ctx.fillStyle = theme.textMuted;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(unit, padX + innerW, rect.y + 15.5);

      ctx.font = `700 10.5px ${FONT}`;
      ctx.fillStyle = theme.textPrimary;
      ctx.textAlign = 'left';
      ctx.fillText(fitTextToWidth(ctx, tier.label, innerW - unitW - 20), padX + 13, rect.y + 15.5);

      drawGradientBar(ctx, padX, rect.y + 22, innerW, 10, tier.lutName, false);

      ctx.font = `600 9.5px ${FONT}`;
      ctx.fillStyle = theme.textMuted;
      ctx.textAlign = 'left';
      ctx.fillText('0', padX, rect.y + 47);
      ctx.textAlign = 'center';
      ctx.fillText(fmtPeakDensity(reader.maxVal * 0.5), padX + innerW * 0.5, rect.y + 47);
      ctx.fillStyle = theme.textPrimary;
      ctx.textAlign = 'right';
      ctx.fillText(`${fmtPeakDensity(reader.maxVal)} peak`, padX + innerW, rect.y + 47);
      ctx.restore();
      return;
    }

    // Multi-tier priority legend
    ctx.font = `700 10px ${FONT}`;
    ctx.fillStyle = theme.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('Priority Contours', padX, rect.y + 15);
    ctx.font = `600 8.5px ${FONT}`;
    ctx.fillStyle = theme.textMuted;
    ctx.textAlign = 'right';
    ctx.fillText(`peak ${unit}`, padX + innerW, rect.y + 15);

    for (let i = 0; i < activeReaders.length; i++) {
      const { tier, reader } = activeReaders[i];
      const rowY = rect.y + 24 + i * 18;
      drawGradientBar(ctx, padX, rowY + 3, 56, 8, tier.lutName, false);

      ctx.font = `700 10px ${FONT}`;
      ctx.fillStyle = theme.textPrimary;
      ctx.textAlign = 'left';
      ctx.fillText(tier.shortLabel, padX + 64, rowY + 11);

      ctx.font = `600 9.5px ${FONT}`;
      ctx.fillStyle = theme.textMuted;
      ctx.textAlign = 'right';
      ctx.fillText(fmtPeakDensity(reader.maxVal), padX + innerW, rowY + 11);
    }

    const footY = rect.y + rect.h - 6;
    ctx.font = `500 8.5px ${FONT}`;
    ctx.fillStyle = theme.textMuted;
    ctx.textAlign = 'left';
    ctx.fillText('Top tier wins per cell (iso 35% / 70%)', padX, footY);
    ctx.restore();
  }

  function computeActiveRunBadgeRect(ctx, map, legendRect) {
    if (state.replayPair) return null;
    const text = state.activeRunText;
    if (!text) return null;
    const { width, height } = map.size;
    if (width < 260 || height < 170) return null;

    const leftInset = Math.max(12, Number.isFinite(state.leftInsetPx) ? state.leftInsetPx : 12);
    const rightInset = Math.max(12, Number.isFinite(state.rightInsetPx) ? state.rightInsetPx : 12);
    const topInset = Math.max(12, Number.isFinite(state.topInsetPx) ? state.topInsetPx : 92);
    const bottomInset = Math.max(24, Number.isFinite(state.bottomInsetPx) ? state.bottomInsetPx : 24);
    const windBarbRect = computeWindBarbRect(width);

    const rightEdge = width - rightInset;
    const fullAvailW = rightEdge - leftInset;
    if (fullAvailW < 96) return null;

    const h = 24;
    const textOverhead = 29; // left dot + padding (19 px) + right padding (10 px)
    const maxW = Math.min(360, fullAvailW);

    ctx.save();
    ctx.font = `600 10.5px ${FONT}`;

    const bottomY = height - bottomInset - h;
    const legendConflictBand = Boolean(
      legendRect
      && bottomY < legendRect.y + legendRect.h + 8
      && bottomY + h > legendRect.y - 8,
    );
    const nextToLegendW = legendConflictBand
      ? rightEdge - (legendRect.x + legendRect.w + 12)
      : fullAvailW;

    const tryCandidate = (availW, yPos, anchorRightX = rightEdge) => {
      const capW = Math.min(maxW, availW);
      if (capW < 84) return null;
      const fitted = fitTextToWidth(ctx, text, capW - textOverhead);
      if (!fitted) return null;
      const w = Math.min(capW, Math.ceil(ctx.measureText(fitted).width + textOverhead));
      const x = Math.max(leftInset, anchorRightX - w);
      if (x < leftInset - 1 || x + w > width - 6 || yPos < 6 || yPos + h > height - 6) return null;
      const rect = { x, y: yPos, w, h, text: fitted };
      if (rectOverlapArea(rect, windBarbRect, 4) > 0) return null;
      if (legendRect && rectOverlapArea(rect, legendRect, 4) > 0) return null;
      return rect;
    };

    let placed = null;
    // 1. Primary anchor: bottom-right inset corner opposite the bottom-left Legend.
    if (nextToLegendW >= 96 && bottomY >= topInset) {
      placed = tryCandidate(nextToLegendW, bottomY, rightEdge);
    }
    // 2. If bottom-right overlaps Wind Barb HUD (short canvas), anchor cleanly left of Wind Barb HUD.
    if (!placed && bottomY >= topInset) {
      const leftOfWindX = windBarbRect.x - 10;
      const availLeftOfWind = legendConflictBand
        ? leftOfWindX - (legendRect.x + legendRect.w + 12)
        : leftOfWindX - leftInset;
      if (availLeftOfWind >= 96) {
        placed = tryCandidate(availLeftOfWind, bottomY, leftOfWindX);
      }
    }
    // 3. Narrow map fallback: stack cleanly on the right above the legend band.
    if (!placed && legendRect) {
      const aboveLegendY = legendRect.y - h - 8;
      if (aboveLegendY >= topInset) {
        placed = tryCandidate(fullAvailW, aboveLegendY, rightEdge);
      }
    }
    // 4. Short-map fallback: directly below Wind Barb HUD on the right edge if room remains.
    if (!placed) {
      const belowWindY = windBarbRect.y + windBarbRect.h + 8;
      if (belowWindY + h <= height - bottomInset) {
        placed = tryCandidate(fullAvailW, belowWindY, rightEdge);
      }
    }
    ctx.restore();
    return placed;
  }

  function drawActiveRunBadge(ctx, theme, rect) {
    if (!rect || !rect.text) return;
    const accent = state.mode === 'delta' ? '#fb923c' : '#38bdf8';

    ctx.save();
    ctx.shadowColor = theme.shadow;
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;
    roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, 999);
    ctx.fillStyle = theme.glassBg;
    ctx.fill();
    ctx.restore();

    ctx.save();
    roundRectPath(ctx, rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1, 999);
    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.glassBorder;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(rect.x + 11, rect.y + rect.h * 0.5, 3, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();

    ctx.font = `600 10.5px ${FONT}`;
    ctx.fillStyle = theme.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(rect.text, rect.x + 19, rect.y + rect.h * 0.5 + 0.5);
    ctx.restore();
  }

  function drawGuidePill(ctx, theme, sx, sy, text, accentColor) {
    if (!text) return;
    ctx.save();
    ctx.font = `700 9.5px ${FONT}`;
    const tw = ctx.measureText(text).width;
    const h = 18;
    const w = Math.ceil(tw + 14);
    const x = Math.round(sx - w * 0.5);
    const y = Math.round(sy - h * 0.5);
    roundRectPath(ctx, x, y, w, h, 999);
    ctx.fillStyle = theme.glassBg;
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = accentColor;
    ctx.stroke();
    ctx.fillStyle = theme.textPrimary;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, sx, sy + 0.5);
    ctx.restore();
  }

  function drawVerticalCorridorGuide(ctx, map, theme) {
    const vg = state.verticalGuide;
    if (!vg?.active || state.replayPair) return;

    const alongMin = Number.isFinite(vg.alongMin) ? vg.alongMin : -24000;
    const alongMax = Number.isFinite(vg.alongMax) ? vg.alongMax : 18000;
    const hoveredCorridor = vg.hoveredCorridor ?? null;
    const hoveredAlongFt = vg.hoveredAlongFt;
    const hoveredAltFt = vg.hoveredAltFt;
    const pinnedCorridor = vg.pinnedCorridor ?? null;
    const pinnedAlongFt = vg.pinnedAlongFt;

    const ptScreen = (alongFt, crossFt) => {
      const w = rwy29LToWorld(alongFt, crossFt);
      return map.worldToScreen(w.x, w.y);
    };

    const drawCorridorBox = (crossLo, crossHi, rgb, isHovered, openSouth) => {
      const c0 = ptScreen(alongMin, crossLo);
      const c1 = ptScreen(alongMax, crossLo);
      const c2 = ptScreen(alongMax, crossHi);
      const c3 = ptScreen(alongMin, crossHi);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(c0[0], c0[1]);
      ctx.lineTo(c1[0], c1[1]);
      ctx.lineTo(c2[0], c2[1]);
      ctx.lineTo(c3[0], c3[1]);
      ctx.closePath();
      ctx.fillStyle = `rgba(${rgb}, ${isHovered ? (openSouth ? 0.11 : 0.13) : (openSouth ? 0.035 : 0.045)})`;
      ctx.fill();

      ctx.lineWidth = isHovered ? 1.8 : 1.1;
      ctx.setLineDash([6, 4]);
      if (openSouth) {
        // Draw north boundary and along-axis ends crisply; keep outer south boundary softer to indicate open south side.
        ctx.strokeStyle = `rgba(${rgb}, ${isHovered ? 0.82 : 0.42})`;
        ctx.beginPath();
        ctx.moveTo(c0[0], c0[1]);
        ctx.lineTo(c3[0], c3[1]);
        ctx.lineTo(c2[0], c2[1]);
        ctx.lineTo(c1[0], c1[1]);
        ctx.stroke();

        ctx.strokeStyle = `rgba(${rgb}, ${isHovered ? 0.35 : 0.18})`;
        ctx.setLineDash([3, 6]);
        ctx.beginPath();
        ctx.moveTo(c0[0], c0[1]);
        ctx.lineTo(c1[0], c1[1]);
        ctx.stroke();
      } else {
        ctx.strokeStyle = `rgba(${rgb}, ${isHovered ? 0.85 : 0.45})`;
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.restore();
    };

    // Cross-track corridor bounds matching VERTICAL_CIRCUIT_NORTH_FT / VERTICAL_CIRCUIT_SOUTH_FT in hotspot-aggregate.js (the owner's ruling)
    const CIRCUIT_NORTH = 2000;
    const CIRCUIT_SOUTH = -6500;
    const OUTER_SOUTH = -22000;

    // 1. Runway & Circuit Corridor (-6,500 <= crossFt <= +2,000 ft)
    drawCorridorBox(CIRCUIT_SOUTH, CIRCUIT_NORTH, '56, 189, 248', hoveredCorridor === 'runway', false);
    // 2. South Pattern & Breakouts Corridor (crossFt < -6,500 ft; visual guide to -22,000 ft)
    drawCorridorBox(OUTER_SOUTH, CIRCUIT_SOUTH, '52, 211, 153', hoveredCorridor === 'downwind', true);

    // Subtle corridor name pills
    const rwyTagPos = ptScreen(alongMax - 1600, 2600);
    drawGuidePill(ctx, theme, rwyTagPos[0], rwyTagPos[1], 'RWY & CIRCUIT', hoveredCorridor === 'runway' ? '#38bdf8' : 'rgba(56, 189, 248, 0.65)');
    const dwTagPos = ptScreen(alongMax - 1600, -14000);
    drawGuidePill(ctx, theme, dwTagPos[0], dwTagPos[1], 'SOUTH PATTERN & BO', hoveredCorridor === 'downwind' ? '#34d399' : 'rgba(52, 211, 153, 0.65)');

    // Optional pinned click anchor line
    if ((pinnedCorridor === 'runway' || pinnedCorridor === 'downwind') && Number.isFinite(pinnedAlongFt)) {
      const cA = pinnedCorridor === 'runway' ? CIRCUIT_SOUTH : OUTER_SOUTH;
      const cB = pinnedCorridor === 'runway' ? CIRCUIT_NORTH : CIRCUIT_SOUTH;
      const pA = ptScreen(pinnedAlongFt, cA);
      const pB = ptScreen(pinnedAlongFt, cB);
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = 'rgba(2, 10, 16, 0.65)';
      ctx.beginPath();
      ctx.moveTo(pA[0], pA[1]);
      ctx.lineTo(pB[0], pB[1]);
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = pinnedCorridor === 'runway' ? 'rgba(56, 189, 248, 0.78)' : 'rgba(52, 211, 153, 0.78)';
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Live hover cross-line + label pill
    if ((hoveredCorridor === 'runway' || hoveredCorridor === 'downwind') && Number.isFinite(hoveredAlongFt)) {
      const isRwy = hoveredCorridor === 'runway';
      const cA = isRwy ? CIRCUIT_SOUTH : OUTER_SOUTH;
      const cB = isRwy ? CIRCUIT_NORTH : CIRCUIT_SOUTH;
      const pA = ptScreen(hoveredAlongFt, cA);
      const pB = ptScreen(hoveredAlongFt, cB);
      const pMid = ptScreen(hoveredAlongFt, isRwy ? 0 : -12180);
      const pPill = ptScreen(hoveredAlongFt, isRwy ? 2800 : -14500);
      const strokeColor = isRwy ? '#7dd3fc' : '#6ee7b7';

      ctx.save();
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(pA[0], pA[1]);
      ctx.lineTo(pB[0], pB[1]);
      ctx.lineWidth = 4.4;
      ctx.strokeStyle = 'rgba(2, 10, 16, 0.85)';
      ctx.stroke();
      ctx.lineWidth = 2.0;
      ctx.strokeStyle = strokeColor;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(pMid[0], pMid[1], 4.2, 0, Math.PI * 2);
      ctx.fillStyle = strokeColor;
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = 'rgba(2, 10, 16, 0.9)';
      ctx.stroke();
      ctx.restore();

      const nm = hoveredAlongFt / FT_PER_NM;
      const distStr = Math.abs(hoveredAlongFt) < 180
        ? 'TH'
        : `${nm > 0 ? '+' : '\u2212'}${Math.abs(nm).toFixed(1)} NM`;
      const altStr = Number.isFinite(hoveredAltFt)
        ? `${whole(Math.round(hoveredAltFt / 10) * 10)}'`
        : '';
      const label = altStr ? `${distStr} \u00b7 ${altStr}` : distStr;
      drawGuidePill(ctx, theme, pPill[0], pPill[1], label, strokeColor);
    }
  }

  function draw(ctx, map, palette) {
    if (!ctx || !map || !isVisible()) {
      placedBadges = [];
      return;
    }
    const theme = resolveOverlayTheme(palette);
    const legendRect = computeLegendRect(map);
    const activeRunRect = computeActiveRunBadgeRect(ctx, map, legendRect);

    drawRasterLayer(ctx, map);
    drawVerticalCorridorGuide(ctx, map, theme);
    drawSampleEventsAndCollisions(ctx, map);
    drawFlowArrows(ctx, map, theme);
    drawCalloutBadges(ctx, map, theme, legendRect, activeRunRect);

    const hoverEv = hoveredHit?.kind === 'event' ? hoveredHit.event : null;
    const selEv = state.selectedEvent;
    if (selEv && eventKey(selEv) !== eventKey(hoverEv)) {
      drawSingleEventVector(ctx, map, theme, selEv, !hoverEv);
    }
    if (hoverEv) {
      drawSingleEventVector(ctx, map, theme, hoverEv, true);
    }

    drawCornerLegend(ctx, map, theme, legendRect);
    drawActiveRunBadge(ctx, theme, activeRunRect);
  }

  function hitTest(sx, sy, map) {
    if (!isVisible() || !map || !Number.isFinite(sx) || !Number.isFinite(sy)) return null;

    // 1a. Rendered Top-N callout pill bounding boxes (rank priority)
    for (let i = 0; i < placedBadges.length; i++) {
      const b = placedBadges[i];
      if (sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h) {
        return { kind: 'cluster', cluster: b.cluster, rank: b.rank, screenX: b.ax, screenY: b.ay, hitArea: 'badge' };
      }
    }

    // 1b. Cluster centroids (radius = 16 px; in flow mode check both meanCpa & meanTrigger)
    if (!state.replayPair) {
      const clusters = activeClusterList();
      let bestCluster = null;
      let bestClusterD = 16;
      for (let i = 0; i < clusters.length; i++) {
        const cl = clusters[i];
        const rank = cl?.rank ?? (i + 1);
        const pts = [];
        const anchor = clusterAnchorPoint(cl, state.spatialMode);
        if (anchor) pts.push(anchor);
        if (state.spatialMode === 'flow') {
          if (Number.isFinite(cl?.meanTrigger?.x) && Number.isFinite(cl?.meanTrigger?.y)) pts.push(cl.meanTrigger);
          if (Number.isFinite(cl?.meanCpa?.x) && Number.isFinite(cl?.meanCpa?.y)) pts.push(cl.meanCpa);
        }
        for (const p of pts) {
          const [px, py] = map.worldToScreen(p.x, p.y);
          const d = Math.hypot(px - sx, py - sy);
          if (d <= bestClusterD) {
            bestClusterD = d;
            bestCluster = { kind: 'cluster', cluster: cl, rank, screenX: px, screenY: py, hitArea: 'centroid' };
          }
        }
      }
      if (bestCluster) return bestCluster;
    }

    // 2. Collision X markers (radius = 14 px)
    const redActive = activeTierList.includes('red');
    if ((redActive || state.mode === 'delta') && mergedCollisions.length > 0 && state.showEvents !== false) {
      let bestCol = null;
      let bestColD = 14;
      for (let i = 0; i < mergedCollisions.length; i++) {
        const ev = mergedCollisions[i];
        const pt = eventPoint(ev, state.spatialMode === 'trigger' ? 'trigger' : 'cpa');
        if (!pt) continue;
        const [px, py] = map.worldToScreen(pt.x, pt.y);
        const d = Math.hypot(px - sx, py - sy);
        if (d <= bestColD) {
          bestColD = d;
          bestCol = { kind: 'event', event: ev, screenX: px, screenY: py, isCollision: true };
        }
      }
      if (bestCol) return bestCol;
    }

    // 3. Sample events (radius = 11 px at current spatial mode coord)
    if (state.mode === 'map' && !state.replayPair && state.showEvents !== false && Array.isArray(state.sampleEvents) && state.sampleEvents.length > 0) {
      let bestEv = null;
      let bestEvD = 11;
      const limit = Math.min(state.sampleEvents.length, MAX_SAMPLE_EVENT_MARKERS);
      for (let i = 0; i < limit; i++) {
        const ev = state.sampleEvents[i];
        if (!ev) continue;
        const tier = displayTierOfEvent(ev, activeTierList);
        if (!tier) continue;
        const pt = eventPoint(ev, state.spatialMode);
        if (!pt) continue;
        const [px, py] = map.worldToScreen(pt.x, pt.y);
        const d = Math.hypot(px - sx, py - sy);
        if (d <= bestEvD) {
          bestEvD = d;
          bestEv = { kind: 'event', event: ev, screenX: px, screenY: py, isCollision: Boolean(ev.collision) };
        }
      }
      if (bestEv) return bestEv;
    }

    return null;
  }

  function setHover(hit) {
    const next = hit ?? null;
    const nextKey = hitIdentityOf(next);
    const changed = nextKey !== hoveredKey;
    hoveredHit = next;
    hoveredKey = nextKey;
    return changed;
  }

  function setVerticalGuide(guide) {
    state = { ...state, verticalGuide: guide ?? null };
  }

  function getState() {
    return {
      ...state,
      activeTiers: [...activeTierList],
      hoveredHit,
    };
  }

  function dispose() {
    if (offscreenCanvas) {
      offscreenCanvas.width = 0;
      offscreenCanvas.height = 0;
    }
    offscreenCanvas = null;
    offscreenCtx = null;
    rasterCache = null;
    rasterDirty = true;
    hoveredHit = null;
    hoveredKey = '';
    placedBadges = [];
    mergedCollisions = [];
    state = { ...DEFAULT_STATE };
    activeTierList = normalizeActiveTiers(state.activeTiers);
    activeGridRefs = null;
    activeDeltaSig = null;
  }

  return {
    setState,
    setVerticalGuide,
    getState,
    isVisible,
    draw,
    hitTest,
    setHover,
    dispose,
  };
}
