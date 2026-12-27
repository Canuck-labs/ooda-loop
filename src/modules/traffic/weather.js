// The day's weather for the Traffic Sim (the owner's ruling; card "Temperature, full" 06:48Z; TR-77): the
// temperature at the field. The circuit is flown on the altimeter with the local setting, so the sim's heights stay
// indicated (3,500 ft is 3,500 ft on the altimeter), while the air's temperature changes:
//  - true airspeed for an indicated airspeed (density), so turns, climbs, zooms and glides change with it;
//  - true height above the field, which is the indicated height above the field times the mean temperature of the
//    air below over the standard one (both in kelvin): hot days fly higher, cold days lower.
// Pressure is taken as standard (a correct altimeter setting cancels it); humidity is left out (a few feet).
// The temperature is one value for the whole run, set by the sim from its setup before each step.

import { isaTempK, densityRatio } from '../../core/atmosphere.js';
import { iasToTasKt as coreIasToTasKt, tasToIasKt as coreTasToIasKt } from '../../core/t6-performance.js';
import { FT_PER_NM } from '../../core/units.js';
import { FIELD_ELEV_FT, THRESHOLD_29L, DEPARTURE_END_29L, THRESHOLD_DATA_ELEV_FT, NUMBER_BASE_PAST_THRESHOLD_FT, FLARE_FROM_FT, TOUCHDOWN_PAST_NUMBERS_FT } from './airfield.js';

/** The standard day's temperature at Moose Jaw's field elevation, °C: about 11°C. */
export const STANDARD_FIELD_TEMP_C = Math.round((isaTempK(FIELD_ELEV_FT) - 273.15) * 10) / 10;

/** The Weather drop-down's choices: the field temperature each sets, or null for "set your own". */
export const WEATHER_PRESETS = Object.freeze([
  Object.freeze({ value: 'standard', label: `Standard day (${Math.round(STANDARD_FIELD_TEMP_C)}°C)`, tempC: STANDARD_FIELD_TEMP_C }),
  Object.freeze({ value: 'hot', label: 'Hot day (30°C)', tempC: 30 }),
  Object.freeze({ value: 'cold', label: 'Cold day (−30°C)', tempC: -30 }),
  Object.freeze({ value: 'custom', label: 'Set the temperature', tempC: null }),
]);

/** The field temperature for a Weather choice and the custom temperature box, °C. */
export function fieldTempFor(weather, customTempC) {
  const preset = WEATHER_PRESETS.find((p) => p.value === weather) ?? WEATHER_PRESETS[0];
  return preset.tempC ?? (Number.isFinite(customTempC) ? customTempC : STANDARD_FIELD_TEMP_C);
}

let deviationC = 0; // today's temperature minus the standard day's, the same at every height
const intDensityCache = new Map();
let lastAltFt = NaN;
let lastRho = NaN;

function cachedDensityRatio(altFt) {
  if (altFt === lastAltFt) return lastRho;
  if ((altFt | 0) === altFt) {
    let rho = intDensityCache.get(altFt);
    if (rho !== undefined) { lastAltFt = altFt; lastRho = rho; return rho; }
    rho = densityRatio(altFt, deviationC);
    if (intDensityCache.size < 1024) intDensityCache.set(altFt, rho);
    lastAltFt = altFt; lastRho = rho;
    return rho;
  }
  const rho = densityRatio(altFt, deviationC);
  lastAltFt = altFt; lastRho = rho;
  return rho;
}

/** Sets the day from the field temperature, °C (anything not a number: the standard day). */
export function setFieldTemperature(tempC) {
  const next = Number.isFinite(tempC) ? tempC - STANDARD_FIELD_TEMP_C : 0;
  if (!Object.is(next, deviationC)) {
    deviationC = next;
    intDensityCache.clear();
    lastAltFt = NaN;
  }
}

/** Today's temperature as a key for anything worked out once and kept (paths, turn times): changes when the day does. */
export function temperatureKey() {
  return deviationC;
}

/** Today's air density ratio (ρ ÷ ρ₀) at indicated altFt, cached for performance. */
export function densityRatioAt(altFt) {
  return cachedDensityRatio(altFt);
}

/** True airspeed from indicated with today's temperature: core iasToTasKt with the day's density. */
export function iasToTasKt(kias, altFt) {
  return coreIasToTasKt(kias, altFt, cachedDensityRatio(altFt));
}

/** Indicated airspeed from true with today's temperature: core tasToIasKt with the day's density. */
export function tasToIasKt(ktas, altFt) {
  return coreTasToIasKt(ktas, altFt, cachedDensityRatio(altFt));
}

/** True height ÷ indicated height above the field, for the air between the field and altFt. 1 on a standard day. */
export function heightFactor(altFt) {
  const t = isaTempK((FIELD_ELEV_FT + altFt) / 2);
  return (t + deviationC) / t;
}

/** The true height above sea level of an aircraft whose altimeter (on the local setting) reads altFt. */
export function trueAltFt(altFt) {
  return FIELD_ELEV_FT + (altFt - FIELD_ELEV_FT) * heightFactor(altFt);
}

/** Default CYMJ Window distance before the base of the numbers, NM (SMM 4.7 para 12, TR-180). */
export const DEFAULT_WINDOW_NM = 0.75;
/** Default CYMJ Window distance before Runway 29L threshold, ft (`0.75 NM - NUMBER_BASE_PAST_THRESHOLD_FT`, ~4,350 ft). */
export const DEFAULT_WINDOW_OUT_FT = DEFAULT_WINDOW_NM * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
const DEFAULT_GLIDE_TAN = Math.tan(3 * Math.PI / 180);
const DEFAULT_WINDOW_ALT_FT = 2131;

const RWY_OUT_VEC = (() => {
  const th = THRESHOLD_29L;
  const len = Math.hypot(DEPARTURE_END_29L.x - th.x, DEPARTURE_END_29L.y - th.y);
  return Object.freeze({ ux: (th.x - DEPARTURE_END_29L.x) / len, uy: (th.y - DEPARTURE_END_29L.y) / len });
})();

/**
 * Single source of truth for a route's final-approach Window (TR-284): `{ pt, outFt, windowNm, altFt }`.
 * Resolves from the route's `'Window'` waypoint (`tag === 'window' || label === 'Window'`, or `PAT1` `points[12]`),
 * falling back to its custom design (`windowNm` / `finalRollOutNm`), then published `0.75 NM` (`DEFAULT_WINDOW_OUT_FT`).
 * Snaps `outFt` within 10 ft of `DEFAULT_WINDOW_OUT_FT` to `DEFAULT_WINDOW_OUT_FT` for Published CYMJ parity.
 */
export function windowOf(route) {
  const th = THRESHOLD_29L;
  const { ux, uy } = RWY_OUT_VEC;
  const pts = Array.isArray(route?.points) ? route.points : null;
  let pt = pts ? (pts.find((p) => p?.tag === 'window' || p?.label === 'Window') ?? null) : null;
  if (!pt && route?.id === 'PAT1' && pts && pts.length > 12) pt = pts[12];
  if (!pt && (route?.id === 'PAT_ASTRA' || route?.flown === 'astra') && pts && pts.length > 4 && pts.length <= 20) pt = pts[4];
  if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
    const rawOutFt = (pt.x - th.x) * ux + (pt.y - th.y) * uy;
    if (rawOutFt > 0) {
      const snapped = Math.abs(rawOutFt - DEFAULT_WINDOW_OUT_FT) < 10;
      const outFt = snapped ? DEFAULT_WINDOW_OUT_FT : rawOutFt;
      const windowNm = snapped ? DEFAULT_WINDOW_NM : (outFt + NUMBER_BASE_PAST_THRESHOLD_FT) / FT_PER_NM;
      const altFt = Number.isFinite(pt.alt)
        ? pt.alt
        : Math.round((THRESHOLD_DATA_ELEV_FT + (outFt + NUMBER_BASE_PAST_THRESHOLD_FT) * DEFAULT_GLIDE_TAN) * 10) / 10;
      return { pt, outFt, windowNm, altFt };
    }
  }
  const designNm = route?.design?.inputs?.windowNm?.value ?? route?.design?.inputs?.finalRollOutNm?.value;
  if (Number.isFinite(designNm) && designNm > 0) {
    const rawOutFt = designNm * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
    const snapped = Math.abs(rawOutFt - DEFAULT_WINDOW_OUT_FT) < 10;
    const outFt = snapped ? DEFAULT_WINDOW_OUT_FT : rawOutFt;
    const windowNm = snapped ? DEFAULT_WINDOW_NM : designNm;
    const altFt = Math.round((THRESHOLD_DATA_ELEV_FT + (outFt + NUMBER_BASE_PAST_THRESHOLD_FT) * DEFAULT_GLIDE_TAN) * 10) / 10;
    return { pt: null, outFt, windowNm, altFt };
  }
  return { pt: null, outFt: DEFAULT_WINDOW_OUT_FT, windowNm: DEFAULT_WINDOW_NM, altFt: DEFAULT_WINDOW_ALT_FT };
}

/**
 * Half-length (ft) and segment count of the smooth vertical push-over curve at the straight-in 3° Glide path intercept
 * (F-07, TR-284, est.): 440 ft total (~2.1 s at 120 KIAS / ~2.5 s at 100 KIAS) gives a gentle ~0.16–0.25 G parabolic
 * pitch-over tangent to level flight at `outFt + halfL` and tangent to the 3° glide path at `outFt - halfL`.
 */
const SI_PUSHOVER_HALF_FT = 220;
const SI_PUSHOVER_STEPS = 5;

/**
 * Splices a smooth parabolic push-over curve at `points[glideIdx]` (`'Glide path'`) so the straight-in pitches gently
 * (~0.16–0.25 G over ~2 s, est.; F-07) from level flight onto the 3° glide path toward `Window` instead of hitting a
 * single 3–5 G vertical corner. Strips any prior `tag === 'pushover'` points first so repeated calls are idempotent.
 */
export function spliceStraightInPushOver(points, { th, ux, uy, glideIdx, outFt, winOutFt, winAlt, finalOutFt = Infinity }) {
  if (!Array.isArray(points) || glideIdx < 0 || !points[glideIdx] || !Number.isFinite(outFt)) return;
  const glidePt = points[glideIdx];
  const levelAltFt = glidePt.alt;
  if (!Number.isFinite(levelAltFt) || !Number.isFinite(winOutFt) || !Number.isFinite(winAlt) || outFt <= winOutFt + 1) return;
  const indSlope = (levelAltFt - winAlt) / (outFt - winOutFt);
  if (!(indSlope > 0)) return;
  const halfL = Math.min(SI_PUSHOVER_HALF_FT, Math.max(0, finalOutFt - outFt - 100), Math.max(0, outFt - winOutFt - 100));
  if (halfL < 40) {
    glidePt.x = Math.round((th.x + ux * outFt) * 10) / 10;
    glidePt.y = Math.round((th.y + uy * outFt) * 10) / 10;
    return;
  }
  const outStart = outFt + halfL;
  glidePt.x = Math.round((th.x + ux * outStart) * 10) / 10;
  glidePt.y = Math.round((th.y + uy * outStart) * 10) / 10;
  const arc = [];
  for (let k = 1; k <= SI_PUSHOVER_STEPS; k++) {
    const u = k / SI_PUSHOVER_STEPS;
    const dOut = outStart - u * 2 * halfL;
    arc.push({
      x: Math.round((th.x + ux * dOut) * 10) / 10,
      y: Math.round((th.y + uy * dOut) * 10) / 10,
      alt: Math.round((levelAltFt - indSlope * halfL * u * u) * 10) / 10,
      kt: glidePt.kt,
      g: glidePt.g,
      phase: glidePt.phase ?? 'final',
      tag: 'pushover',
    });
  }
  points.splice(glideIdx + 1, 0, ...arc);
}

/**
 * The 29L approach: { ux, uy } the unit vector out from the threshold (away from the departure end), windowOutFt how far
 * out the window is (via `windowOf(pattern)`), and slope the sim's own glide path through the window to the base of the
 * numbers, rise per foot (about 3°, SMM 4.7 para 12; 3° without a pattern; aim point TR-93). `pattern` is Pattern 1's route or null.
 */
export function approachLine(pattern) {
  const th = THRESHOLD_29L;
  const { ux, uy } = RWY_OUT_VEC;
  const w = windowOf(pattern);
  const windowOutFt = w.pt ? (w.pt.x - th.x) * ux + (w.pt.y - th.y) * uy : w.outFt;
  const slope = w.pt && windowOutFt > 0 && w.altFt > THRESHOLD_DATA_ELEV_FT
    ? (w.altFt - THRESHOLD_DATA_ELEV_FT) / (windowOutFt + NUMBER_BASE_PAST_THRESHOLD_FT)
    : DEFAULT_GLIDE_TAN;
  return { ux, uy, windowOutFt, slope };
}

/**
 * How far out from the 29L threshold, ft, a straight-in level at levelAltFt on the altimeter meets the 3° line to the
 * base of the numbers: where the line reaches its true height today, so further out on a hot day and closer in on a cold one.
 */
export function interceptOutFt(slope, levelAltFt) {
  return interceptOutAtTrueAltFt(slope, trueAltFt(levelAltFt));
}

/** The same 3° intercept for a true height, ft: on a standard day the true height is the altimeter's (astra-design.js's design check). */
export function interceptOutAtTrueAltFt(slope, trueHeightFt) {
  return (trueHeightFt - THRESHOLD_DATA_ELEV_FT) / slope - NUMBER_BASE_PAST_THRESHOLD_FT;
}

/**
 * The straight-in starts down at the 3° intercept (the owner's ruling; TR-80): moves the
 * SI Rejoin's (ENT2) "Glide path" point along the centreline to today's intercept, so it flies a true 3° to the runway.
 * There is no limit on where it goes (the owner's ruling): the aircraft fly indicated altitude,
 * set for pressure, not temperature, so a hotter day puts them higher and the 3° point further back, as a training aid.
 * Over the setup's temperature range (-50 to 50°C) it runs from about 11,900 to 17,300 ft out, between the window
 * (4,350 ft) and the Final point. Its last point moves from the threshold to the touchdown point past the numbers, after a flare. `routes` is the
 * setup's routes, changed in place.
 */
export function placeStraightInDescent(routes) {
  const ent2 = routes?.find((r) => r?.id === 'ENT2');
  if (!Array.isArray(ent2?.points)) return;
  for (let k = ent2.points.length - 1; k >= 0; k--) {
    if (ent2.points[k]?.tag === 'pushover') ent2.points.splice(k, 1);
  }
  const i = ent2.points.findIndex((p) => p?.label === 'Glide path');
  if (i < 1) return;
  const pat1 = routes.find((r) => r?.id === 'PAT1');
  const { ux, uy, windowOutFt, slope } = approachLine(pat1);
  const th = THRESHOLD_29L, p = ent2.points[i];
  const outFt = interceptOutFt(slope, p.alt);
  if (!Number.isFinite(outFt)) return;
  const x = Math.round((th.x + ux * outFt) * 10) / 10, y = Math.round((th.y + uy * outFt) * 10) / 10;
  if (p.x !== x) p.x = x;
  if (p.y !== y) p.y = y;
  p.kt = 120;

  // Final waypoint maintains 120 kt
  const finalPt = ent2.points.find((pt) => pt?.label === 'Final');
  if (finalPt) finalPt.kt = 120;
  const finalOutFt = finalPt ? (finalPt.x - th.x) * ux + (finalPt.y - th.y) * uy : Infinity;

  // Window waypoint: matches the final turn rollout window (via windowOf(pat1))
  const patWinInfo = windowOf(pat1);
  const patWin = patWinInfo.pt;
  const winAlt = patWinInfo.altFt;
  const winX = patWin?.x ?? Math.round((th.x + ux * windowOutFt) * 10) / 10;
  const winY = patWin?.y ?? Math.round((th.y + uy * windowOutFt) * 10) / 10;
  const winOutFt = (winX - th.x) * ux + (winY - th.y) * uy;
  let winIdx = ent2.points.findIndex((pt) => pt?.label === 'Window');
  if (winIdx < 0) {
    const winPt = { label: 'Window', x: winX, y: winY, alt: winAlt, kt: 120, g: 1.4142 };
    ent2.points.splice(i + 1, 0, winPt);
  } else {
    const winPt = ent2.points[winIdx];
    winPt.x = winX;
    winPt.y = winY;
    winPt.alt = winAlt;
    winPt.kt = 120;
  }

  // Smooth ~0.16–0.25 G / ~2 s parabolic vertical push-over curve at the 3° Glide path intercept (F-07).
  spliceStraightInPushOver(ent2.points, { th, ux, uy, glideIdx: i, outFt, winOutFt, winAlt, finalOutFt });

  // Its last point, at the threshold, moves to the touchdown point past the numbers, with the flare before it: from
  // FLARE_FROM_FT on the 3° line to the numbers, through the flare's middle, onto the runway (TR-93, TR-96). Once only.
  const end = ent2.points[ent2.points.length - 1];
  if (end && Math.hypot(end.x - th.x, end.y - th.y) < 1) {
    // The owner's ruling (TR-243): 80–90 KIAS CT-156 touchdown band midpoint (matches circuit.js CIRCUIT.touchdownKias without circular import).
    const tdKias = 85;
    const at = (pastFt, alt, kt, label, extra = {}) => ({ ...end, label, alt, kt, ...extra,
      x: Math.round((th.x - ux * pastFt) * 10) / 10, y: Math.round((th.y - uy * pastFt) * 10) / 10 });
    // Start round-out at the runway threshold (~15 ft AGL on 3° path to mid-numbers, SMM 4.9 para 15), matching circuit.js.
    const flareFromFt = 0;
    const roundOutAlt = Math.round((THRESHOLD_DATA_ELEV_FT + Math.min(FLARE_FROM_FT, (NUMBER_BASE_PAST_THRESHOLD_FT + 80) * slope)) * 10) / 10;
    const touchFt = NUMBER_BASE_PAST_THRESHOLD_FT + TOUCHDOWN_PAST_NUMBERS_FT;
    // Hold-off halfway at ~2.0 ft AGL bleeding from threshold speed (100 kt) toward touchdown speed (85 kt), then touch down.
    const mid = at((flareFromFt + touchFt) / 2, THRESHOLD_DATA_ELEV_FT + 2.0, Math.round((end.kt + tdKias) / 2), 'Flare', { tag: 'flare' });
    ent2.points.splice(ent2.points.length - 1, 1,
      at(flareFromFt, roundOutAlt, end.kt ?? 100, 'Round-out'),
      mid,
      at(touchFt, THRESHOLD_DATA_ELEV_FT, tdKias, end.label ?? 'Merge', { tag: 'touchdown' }));
  }
}
