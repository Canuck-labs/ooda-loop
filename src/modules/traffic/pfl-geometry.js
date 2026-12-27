// The PFL's numbers, its geometry and the chain it flies (Traffic spec 4.5): the PFL table, the circle and its keys,
// the zoom (one model for the plan and the flight), the chain of turns and straights, and the height sums along it.
// The joins (pfl-joins.js) and the flight (pfl-flight.js) build on these; pfl.js puts the flight into the sim.
//
// References: SMM chapter 13; EFIG p.402, 406, 408 (zoom); the review's review (F1-F16, Q1-Q7); the owner's
// rulings as cited on each number.

import { ktToFtps, KT_TO_FTPS, G_FTPS2, FT_PER_NM } from '../../core/units.js';
import { DEG, wrapDeg180, wrapDeg360, compassDegFromVector } from '../../core/angles.js';
import { gFromBankDeg, bankDegFromG, turnRadiusFromBankFt, turnRateFromBankRadPerSec, easeValue, dampedClimbG } from '../../core/flight-math.js';
import { glideDragPerWeight, glideRatio, energyHeightFt, T6A_LIMITS, T6A_PERFORMANCE } from '../../core/t6-performance.js';
import { distance } from '../../core/geo.js';
import { iasToTasKt, heightFactor } from './weather.js';
import { windTriangle, windVectorFtps } from '../../core/wind.js';
import { makePilot, bankFor, PILOT_DT, PFL_ROLL } from './circuit.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, RUNWAY_29L_HDG_DEG, PFL_CIRCLE_RADIUS_FT, FIELD_ELEV_FT } from './airfield.js';

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const dist = distance;
export const bearing = (a, b) => compassDegFromVector(b.x - a.x, b.y - a.y);

// ── PFL Constants & Settings ──────────────────────────────────────────────────

/** The PFL's flying numbers, each with its source. */
export const PFL = Object.freeze({
  /** Zoom only above 150 KIAS (the owner, 4440; card C7 06:35Z); at or below it, hold height and slow to glide speed. */
  zoomAboveKias: 150,
  /** The zoom: 2 G pull, push over through 140 KIAS, capture 125 KIAS (EFIG p.408). */
  zoomPullG: 2,
  pushOverG: 0.3, // the least G in the push-over at the top of the zoom and in the glide (an estimate: what takes 20° nose-up at pushOverKias to the glide at about 125 KIAS)
  /** Most G the glide may pull to move the nose, never past the stall line (TR-51; the owner's ruling). */
  glideMaxG: 2,
  /** How fast G builds or eases: G/s and G/s² (TR-51). */
  gOnsetGps: 2,
  gOnsetGps2: 8,
  pushOverKias: 140,
  /** Steepest climb attitude during zoom (20° nose up: the owner's flying, 27 Dec 2026). */
  zoomMaxClimbDeg: 20,
  /** Most bank while zooming, so the zoom still gains height while turning toward the join. */
  zoomMaxBankDeg: 30,
  /** Glide speeds: 125 KIAS clean until gear is down, then 120 (SMM 13.5 para 8, 13.14 para 26). */
  glideCleanKias: 125,
  glideGearKias: 120,
  /** Direct speed trade floor: down to 80 KIAS, but never closer to stall than stallMarginKt. */
  minTradeKias: 80,
  /** Stall speed at 1 G, KIAS, by configuration [clean, gearDown, flapsTakeoff, landing]: core's, and 76 with landing flap (SMM 5.8 para 29). */
  stallKias: [T6A_LIMITS.stallKias, T6A_LIMITS.stallKias, T6A_LIMITS.stallKias, 76],
  /** Speed trade margin above 1 G stall: stick shaker 5–10 kt (SMM 5.5 para 15). */
  stallMarginKt: 5,
  /** Maximum bank angle allowed during forced landings (the owner's ruling). */
  maxBankDeg: 60,
  /** Bank past this near the ground is flagged (SMM 13.14 warning). */
  gateFlagBankDeg: 45,
  /** Orbit to lose height is flown at 30° bank (SMM 13.5 para 11, p. 46). */
  orbitBankDeg: 30,
  /** Height margin carried round at keys rather than taking early flap. */
  keysCarryHighFt: 100,
  /** High Key window, ft MSL (WFO S2 art 403 para 1a; the owner C4 06:30Z). */
  highKeyMinFt: 5000,
  highKeyMaxFt: 6000,
  /** Within this distance of High Key, a PFL starts at High Key. */
  atHighKeyFt: 1500,
  /** Keys move into wind from 15 kt: High Key full, Low Key half, ~1,000 ft per 10 kt (EFIG p. 402, 406). */
  keyShiftFromKt: 15,
  keyShiftFtPer10Kt: 1000,
  /** Drag step taken before planned point needs margin to cover it plus this buffer. */
  dragBufferFt: 100,
  /** Down to this far below profile still counts as on profile. */
  onProfileFt: 50,
  /** The 2,100 ft gate: 120 KIAS, within 35° of runway heading (TR-R14). */
  gateAltFt: 2100,
  gateTrackDeg: 35,
  gateKias: 120,
  /** SMM 13.10 two-stage round-out: pre-flare at 200 ft AGL checks descent to 3° path. */
  preFlareFt: 200,
  preFlareDeg: 3,
  thresholdKias: [110, 110, 105, 100],
  /** Flare begins at ~15 ft AGL, easing sink rate to touchdown. */
  flareFromFt: 15,
  flareTauSec: 2,
  flareTouchSinkFtps: 2,
  roundOutTrackDeg: 30,
  /** What the flare itself stretches the glide by, as height, ft (est.; TR-215). */
  flareStretchFt: 45,
  /** Touchdown aim: threshold for glide, pre-flare & flare carry wheels to first 1,000 ft. */
  aimFractionOfRunway: 0,
  /** Touch down within the first 1,000 ft (SMM 13.9 para 18, 13.10 para 19; TR-47, TR-106, TR-110). */
  touchdownFt: 1000,
  stopMarginFt: 2000,
  joinStepDeg: 5,
  lastJoinDeg: 270,
  fitsExtraTurnDeg: 90,
  highJoinRoomDeg: 225,
  directMinBankDeg: 15,
  directPastRollOutFt: 300,
  /** Re-planning grace period: 5 s before plan may be given up unless critically short. */
  planGraceSec: 5,
  planGraceUnlessShortFt: 300,
  inTurnBankDeg: 10,
  earlyGearWithinFt: 5 * FT_PER_NM,
  interceptOntoDeg: 120,
  joinLeadFt: 1500,
  highKeyRunInFt: 3000,
  directFinalFt: 2000,
  widenAboveFt: 100,
  maxWidenFt: 6000,
  holdBankSec: 1,
  maxAccelG: 0.1,
  obviousShortRingFactor: 1.5,
  ejectDecideSec: 5,
  /** AGL (ft) below which an unable non-climbout PFL ejects immediately without zooming or waiting 5 s (est.; the owner's ruling). */
  lowAltImmediateEjectAglFt: 500,
  /** Positive vertical speed (ft/s, ~90 fpm) classifying an active climbout at engine failure (est.; the owner's ruling). */
  climbingThresholdFtps: 1.5,
  /** Staged drag spacing: minimum 5 s between configuration changes (the review F6). */
  minConfigIntervalSec: 5,
  /** Square-off when high (TR-113): the base corner is labelled 240° round, an estimate between Low Key and Final Key; looked at again at most every 10 s (an estimate). */
  squareBaseDeg: 240,
  squareEverySec: 10,
  /** On the way to the join, a square-off is looked at only within this of the threshold (an estimate: the circuit, not the area). */
  squareWithinFt: 3 * FT_PER_NM,
});

/** Configurations in order: 0=clean, 1=gearDown, 2=flapsTakeoff, 3=landing. */
export const PFL_CONFIGS = Object.freeze(['clean', 'gearDown', 'flapsTakeoff', 'landing']);
export const PFL_CONFIG_LABELS = Object.freeze(['Clean', 'Gear', 'Gear + T/O flap', 'Gear + landing flap']);
export const PFL_ROUTE_OPTIONS = Object.freeze({ flyRoundedTurns: false, radiusFromG: true, manualRadiusFt: 1800 });
/** SMM flap schedule (the owner's ruling): Gear at High Key (0°), T/O flap at Low Key (180°), Landing flap at Final Key (270°). */
const PLAN_DEG = [-Infinity, 0, 180, 270];

// ── Shared Aerodynamic & Frame Helpers ────────────────────────────────────────

export function glideKias(cfg) {
  return cfg > 0 ? PFL.glideGearKias : PFL.glideCleanKias;
}

export function flownGlideRatio(cfg, altFt) {
  const c = PFL_CONFIGS[cfg] ?? 'clean';
  return 1 / glideDragPerWeight(c, glideKias(cfg), altFt, 1);
}

/** Max glide G with 5 kt stick-shaker margin above stall for `cfg` (core T6A_PERFORMANCE.shakerG; TR-52, TR-51). */
export function stallG(kias, cfg) {
  return T6A_PERFORMANCE.shakerG(kias, {
    stallKias: PFL.stallKias[cfg] ?? T6A_LIMITS.stallKias,
    marginKt: PFL.stallMarginKt,
    maxG: PFL.glideMaxG,
  });
}

export function tradeFloorKias(cfg) {
  const stallK = PFL.stallKias[cfg] ?? T6A_LIMITS.stallKias;
  return Math.max(PFL.minTradeKias, stallK + PFL.stallMarginKt);
}

/** Signed energy-height difference between `kias` and `toKias`, altimeter feet (core energyHeightFt). */
function signedSpeedHeightFt(kias, toKias, altFt) {
  return (energyHeightFt(altFt, iasToTasKt(kias, altFt)) - energyHeightFt(altFt, iasToTasKt(toKias, altFt))) / heightFactor(altFt);
}

export function speedTradeFt(kias, altFt, cfg) {
  return Math.max(0, signedSpeedHeightFt(kias, tradeFloorKias(cfg), altFt));
}

/** Ground turn radius at downwind worst-case ground speed (TAS + wind) for `bankDeg` (est. 38° normal). */
export function windTurnRadiusFt(kias, altFt, windKt = 0, bankDeg = 38) {
  const vGroundFtps = ktToFtps(iasToTasKt(kias, altFt) + Math.max(0, windKt));
  return turnRadiusFromBankFt(vGroundFtps, bankDeg);
}

export function directTurnRadiusFt(altFt = 2500, windKt = 0, bankDeg = 38) {
  return windTurnRadiusFt(PFL.glideGearKias, altFt, windKt, bankDeg);
}

export function glideJoinMinRadiusFt(altFt = 3500, windKt = 0, kias = PFL.glideCleanKias, cfg = 0) {
  const stallBankDeg = bankDegFromG(Math.max(stallG(kias, cfg), 1.0001));
  const capDeg = altFt > PFL.gateAltFt + 120 ? 55 : PFL.gateFlagBankDeg;
  return windTurnRadiusFt(kias, altFt, windKt, Math.min(capDeg, stallBankDeg));
}

export function orbitRadiusFt(altFt = 4000) {
  return turnRadiusFromBankFt(ktToFtps(iasToTasKt(PFL.glideGearKias, altFt)), PFL.orbitBankDeg);
}

/**
 * Maximum allowable PFL bank angle, degrees (the owner's ruling; SMM 13.14 warning, TR-52, spec 4.5 item 13):
 *  - zoom: capped at PFL.zoomMaxBankDeg (30°);
 *  - aerodynamic wall: 5 kt stick-shaker margin (stallG);
 *  - above 2,100 ft MSL (smoothly tapering 2,200→2,120 ft so roll lag stays inside the gate): up to 60°;
 *  - at/below 2,100 ft MSL: SMM 45° strictly enforced, smoothly tapering below 120 ft AGL → 15° at 50 ft AGL → 5° by 15 ft AGL (est.).
 */
export function pflMaxBankDeg(altFt, groundFt, kias, cfg, state = 'glide') {
  const stallBank = bankDegFromG(Math.max(stallG(kias, cfg), 1.0001));
  if (state === 'zoom') return Math.min(PFL.zoomMaxBankDeg, stallBank);
  const hAgl = altFt - groundFt;
  let cap;
  if (altFt >= PFL.gateAltFt + 120) {
    cap = PFL.maxBankDeg;
  } else if (altFt > PFL.gateAltFt + 40) {
    cap = PFL.gateFlagBankDeg + (PFL.maxBankDeg - PFL.gateFlagBankDeg) * (altFt - (PFL.gateAltFt + 40)) / 80;
  } else if (hAgl >= 120) {
    cap = PFL.gateFlagBankDeg;
  } else if (hAgl > 50) {
    cap = 15 + (PFL.gateFlagBankDeg - 15) * (hAgl - 50) / 70;
  } else if (hAgl > 15) {
    cap = 5 + 10 * (hAgl - 15) / 35;
  } else {
    cap = 5;
  }
  return Math.min(cap, stallBank);
}

// ── PFL Airfield & Geometry ───────────────────────────────────────────────────

/** Osculating radius of curvature from first and second derivatives, clamped to [1,200, 12,000] ft. */
function osculatingRadiusFt(xp, yp, xpp, ypp) {
  const speed2 = xp * xp + yp * yp;
  const denom = Math.abs(xp * ypp - yp * xpp);
  if (denom < 1e-6 || speed2 < 1e-6) return 12000;
  return clamp((speed2 ** 1.5) / denom, 1200, 12000);
}

export function pflGeometry(windFromDeg = 360, windKt = 0, settings = {}) {
  const th = THRESHOLD_29L, dep = DEPARTURE_END_29L;
  const lenFt = dist(th, dep);
  const u = { x: (dep.x - th.x) / lenFt, y: (dep.y - th.y) / lenFt };
  const rwyDeg = compassDegFromVector(u.x, u.y);
  const r = PFL_CIRCLE_RADIUS_FT;
  const left = { x: -u.y, y: u.x };
  const centre = { x: th.x + left.x * r, y: th.y + left.y * r };
  const thBearing = bearing(centre, th);
  const shiftOn = (settings.pflKeysIntoWind ?? true) && windKt >= PFL.keyShiftFromKt;
  const shiftFt = shiftOn ? PFL.keyShiftFtPer10Kt * windKt / 10 : 0;
  const up = { x: Math.sin(windFromDeg * DEG), y: Math.cos(windFromDeg * DEG) };

  // Smooth C-infinity cosine shift: k(0)=shiftFt, k'(0)=0; k(180)=0.5*shiftFt; k(360)=0, k'(360)=0.
  const derivAt = (theta) => {
    const t = clamp(theta, 0, 360);
    const alpha = t * DEG;
    const b = (thBearing - t) * DEG;
    const sinB = Math.sin(b), cosB = Math.cos(b);
    const inRange = theta >= 0 && theta <= 360;
    const k = shiftFt * 0.5 * (1 + Math.cos(alpha / 2));
    const kp = inRange ? -shiftFt * 0.25 * Math.sin(alpha / 2) : 0;
    const kpp = inRange ? -shiftFt * 0.125 * Math.cos(alpha / 2) : 0;
    return {
      x: centre.x + r * sinB + up.x * k,
      y: centre.y + r * cosB + up.y * k,
      xp: -r * cosB + up.x * kp,
      yp: r * sinB + up.y * kp,
      xpp: -r * sinB + up.x * kpp,
      ypp: -r * cosB + up.y * kpp,
    };
  };

  const at = (theta) => {
    const d = derivAt(theta);
    return { x: d.x, y: d.y };
  };
  const trackAt = (theta) => {
    const d = derivAt(theta);
    return compassDegFromVector(d.xp, d.yp);
  };
  const radiusAt = (theta) => {
    const d = derivAt(theta);
    return osculatingRadiusFt(d.xp, d.yp, d.xpp, d.ypp);
  };
  const along = (ft) => ({ x: th.x + u.x * ft, y: th.y + u.y * ft });

  return {
    th, dep, u, lenFt, rwyDeg, r, centre, at, trackAt, radiusAt, along, derivAt,
    shiftFt, shiftOn, windFromDeg, windKt,
    highKey: at(0), lowKey: at(180), finalKey: at(270),
    aimAlongFt: lenFt * PFL.aimFractionOfRunway,
  };
}

/**
 * Smoothly blends an offset starting point `startPt` onto `geo`'s circle over `[thetaStart, 180]` via a cosine
 * transition so at(thetaStart) === startPt, trackAt(thetaStart) === geo.trackAt(thetaStart) (rwyDeg at 0), and
 * at(180) === geo.lowKey — zero dogleg or reversal when starting off the wind-shifted High Key.
 */
export function startBlendedCircle(geo, startPt, thetaStart = 0) {
  const ref = geo.at(thetaStart);
  const dx = startPt.x - ref.x, dy = startPt.y - ref.y;
  const span = 180 - thetaStart;
  if (Math.hypot(dx, dy) < 1e-3 || span <= 1e-3) return geo;
  const spanRad = span * DEG;

  const derivAt = (theta) => {
    const base = geo.derivAt ? geo.derivAt(theta) : { ...geo.at(theta), xp: 0, yp: 0, xpp: 0, ypp: 0 };
    let w = 0, dw = 0, d2w = 0;
    if (theta <= thetaStart) {
      w = 1;
    } else if (theta < 180) {
      const u = (theta - thetaStart) / span;
      w = 0.5 * (1 + Math.cos(Math.PI * u));
      dw = -0.5 * (Math.PI / spanRad) * Math.sin(Math.PI * u);
      d2w = -0.5 * ((Math.PI / spanRad) ** 2) * Math.cos(Math.PI * u);
    }
    return {
      x: base.x + dx * w,
      y: base.y + dy * w,
      xp: base.xp + dx * dw,
      yp: base.yp + dy * dw,
      xpp: base.xpp + dx * d2w,
      ypp: base.ypp + dy * d2w,
    };
  };

  const at = (theta) => { const d = derivAt(theta); return { x: d.x, y: d.y }; };
  const trackAt = (theta) => {
    if (!geo.derivAt) return bearing(at(theta - 0.5), at(theta + 0.5));
    const d = derivAt(theta);
    return compassDegFromVector(d.xp, d.yp);
  };
  const radiusAt = (theta) => {
    if (!geo.derivAt) return geo.r;
    const d = derivAt(theta);
    return osculatingRadiusFt(d.xp, d.yp, d.xpp, d.ypp);
  };

  return {
    ...geo,
    at, trackAt, radiusAt, derivAt,
    highKey: at(0), lowKey: at(180), finalKey: at(270),
  };
}

function glideFootprint(a, windFromDeg = 360, windKt = 0) {
  const alt = Number.isFinite(a?.alt) ? a.alt : FIELD_ELEV_FT;
  const altDiff = Math.max(0, alt - FIELD_ELEV_FT) * heightFactor(alt);
  const cfgIndex = Math.max(0, PFL_CONFIG_LABELS.indexOf(a?.config ?? ''));
  const rGlide = altDiff * flownGlideRatio(cfgIndex, alt);
  const kias = cfgIndex > 0 ? PFL.glideGearKias : PFL.glideCleanKias;
  const tasFtps = ktToFtps(iasToTasKt(kias, (alt + FIELD_ELEV_FT) / 2));
  const tGlide = rGlide / tasFtps;

  const fromDeg = Number.isFinite(windFromDeg) ? windFromDeg : 360;
  const kt = Number.isFinite(windKt) && windKt > 0 ? windKt : 0;
  const { x: wxFtps, y: wyFtps } = windVectorFtps(fromDeg % 360, kt);

  const ax = Number.isFinite(a?.x) ? a.x : 0;
  const ay = Number.isFinite(a?.y) ? a.y : 0;
  const cx = ax + wxFtps * tGlide;
  const cy = ay + wyFtps * tGlide;
  const driftFt = Math.hypot(wxFtps * tGlide, wyFtps * tGlide);

  return { cx, cy, rGlide, tGlide, altDiff, driftFt, wxFtps, wyFtps };
}

export { glideFootprint as calculateGlideFootprint };

export function obviouslyShort(geo, s, cfg, wind) {
  const ring = glideFootprint({ x: s.x, y: s.y, alt: s.alt, config: PFL_CONFIG_LABELS[cfg] }, wind.windFromDeg, wind.windKt);
  const ux = geo.dep.x - geo.th.x, uy = geo.dep.y - geo.th.y, len2 = ux * ux + uy * uy || 1;
  const k = Math.max(0, Math.min(1, ((ring.cx - geo.th.x) * ux + (ring.cy - geo.th.y) * uy) / len2));
  const missFt = Math.hypot(ring.cx - (geo.th.x + k * ux), ring.cy - (geo.th.y + k * uy));
  return missFt > PFL.obviousShortRingFactor * ring.rGlide;
}

// ── The zoom: one model for the plan and the flight ───────────────────────────

/** Initial flight path angle (rad) from climb rate (ft/s) and TAS (ft/s), bounded for numeric safety. */
export function initialClimbRad(climbFtps, tasFtps) {
  return clamp(Math.asin(clamp((climbFtps ?? 0) / Math.max(tasFtps, 1), -0.45, 0.45)), -20 * DEG, 30 * DEG);
}

/**
 * makePilot step options for the PFL (F-02, TR-284): the zoom and glide pitch model here (zoomPitchStep, pfl-flight.js
 * pitchNow) already holds G to TR-51's 2 G at 2 G/s and its own stall line, so the circuit pilot adds no limit of its own
 * (its routine 0.5 G step pinned the zoom near 0.5 G and let the flown and modelled flight paths part).
 */
export const PFL_STEP = Object.freeze({ maxPullG: Infinity, maxClimbG: Infinity });

/** Shared zoom pitch-state initializer so flyZoomPlan and startRun match exactly. */
export function initZoomState(gamma0) {
  return { gamma: gamma0, gamma0, holdClimbRad: Math.max(gamma0, 2 * DEG), nz: Math.cos(gamma0), nzRate: 0, pullDone: false };
}

/**
 * One step of the zoom's nose (spec 4.5 item 5, the owner's ruling):
 *  - mode === 'zoom': 2 G pull up to max(20°, gamma0), hold to 140 KIAS, then ease over to capture 125 KIAS (EFIG p.408).
 *  - mode === 'climb_bleed': smoothly carry initial climb angle max(gamma0, 2°) until ~133 KIAS (est.), then ease onto
 *    the clean glide path as speed captures 125 KIAS.
 * G builds and eases at TR-51's rates. `z` carries the flight path angle and G between steps.
 */
export function zoomPitchStep(z, s, tasFtps, dt, mode = 'zoom') {
  const glideGamma = -Math.atan(1 / glideRatio('clean'));
  let nLoad;
  if (mode === 'climb_bleed') {
    const hold = z.holdClimbRad ?? Math.max(z.gamma0 ?? 0, 2 * DEG);
    if (!z.pullDone && s.ias > PFL.glideCleanKias + 8) {
      nLoad = clamp(dampedClimbG(z.gamma, hold, tasFtps, 0.8), PFL.pushOverG, PFL.zoomPullG);
    } else {
      z.pullDone = true;
      const fHi = clamp((s.ias - (PFL.glideCleanKias + 3)) / 5, 0, 1);
      const fLo = clamp((s.ias - PFL.glideCleanKias) / 3, 0, 1);
      const want = s.ias > PFL.glideCleanKias + 3 ? hold * fHi : glideGamma * (1 - fLo);
      nLoad = clamp(dampedClimbG(z.gamma, want, tasFtps, 0.9), PFL.pushOverG, PFL.zoomPullG);
    }
  } else {
    const maxClimbRad = Math.max(PFL.zoomMaxClimbDeg * DEG, z.gamma0 ?? 0);
    if (!z.pullDone && s.ias > PFL.pushOverKias) {
      nLoad = z.gamma < maxClimbRad ? PFL.zoomPullG : Math.cos(z.gamma);
    } else {
      z.pullDone = true;
      const f = clamp((s.ias - PFL.glideCleanKias) / (PFL.pushOverKias - PFL.glideCleanKias), 0, 1);
      // Keep pushover at or above a gentle speed-bleed floor until ~131 KIAS so shallow zooms (151-165 KIAS) never dive away before slowing to 125.
      const fCap = clamp((s.ias - PFL.glideCleanKias) / 6, 0, 1);
      const bleedFloor = glideGamma * (1 - fCap);
      const pushWant = glideGamma + (Math.max(z.gamma, glideGamma) - glideGamma) * f * 0.6;
      const want = Math.max(pushWant, bleedFloor);
      nLoad = clamp(dampedClimbG(z.gamma, want, tasFtps), PFL.pushOverG, PFL.zoomPullG);
    }
  }
  const eased = easeValue(z.nz, z.nzRate, nLoad * Math.cos(s.bank * DEG), dt, { maxRateDps: PFL.gOnsetGps, maxAccelDps2: PFL.gOnsetGps2 });
  z.nz = eased.bankDeg;
  z.nzRate = eased.rollRateDps;
  const dw = glideDragPerWeight('clean', s.ias, s.alt, Math.max(z.nz / Math.cos(s.bank * DEG), 0.5));
  z.gamma += G_FTPS2 * (z.nz - Math.cos(z.gamma)) / tasFtps * dt;
  // Over once speed captures 125 KIAS, or both speed and flight path have settled onto the clean glide.
  const done = z.pullDone && (s.ias <= PFL.glideCleanKias + 1.5 || (z.gamma <= glideGamma + 0.25 * DEG && s.ias <= PFL.glideCleanKias + 4));
  return { climb: tasFtps * Math.sin(z.gamma), accel: -G_FTPS2 * (dw + Math.sin(z.gamma)), done };
}

/** The zoom's bank: the bank it has for the first second (no snap at the hand-over), then a turn of up to 30° onto the planned track. */
export function zoomBank(pilot, n, trackDeg) {
  if (n * PILOT_DT < PFL.holdBankSec) return pilot.s.bank;
  return bankFor(pilot.headingFor(trackDeg), pilot.s, PFL.zoomMaxBankDeg);
}

/** The zoom flown ahead of time from `start`, turning onto `trackDeg`: where it ends, how high, how fast, which way. */
export function flyZoomPlan(start, wind, trackDeg, mode = 'zoom') {
  const pilot = makePilot({ x: start.x, y: start.y, alt: start.alt, ias: start.kias, hdg: start.headingDeg ?? RUNWAY_29L_HDG_DEG, src: 0, phase: 'pfl_zoom' }, wind);
  pilot.s.rollLimits = PFL_ROLL;
  pilot.s.bank = Number.isFinite(start.bankDeg) ? start.bankDeg : 0;
  pilot.s.rollRate = Number.isFinite(start.rollRateDps) ? start.rollRateDps : 0;
  pilot.s.rollAccel = Number.isFinite(start.rollAccelDps2) ? start.rollAccelDps2 : 0;
  const tas0 = ktToFtps(iasToTasKt(start.kias, start.alt));
  const z = initZoomState(initialClimbRad(start.climbFtps, tas0));
  pilot.s.climb = tas0 * Math.sin(z.gamma0); // starts on the pitch model's own flight path (F-02)
  for (let n = 0; n < 2000; n++) {
    const tas = ktToFtps(iasToTasKt(pilot.s.ias, pilot.s.alt));
    const bank = zoomBank(pilot, n, trackDeg);
    const st = zoomPitchStep(z, pilot.s, tas, PILOT_DT, mode);
    pilot.step(bank, st.climb, st.accel, PFL_ROLL, PFL_STEP);
    if (st.done) break;
  }
  const s = pilot.s;
  return { x: s.x, y: s.y, alt: s.alt, kias: s.ias, headingDeg: s.hdg, bankDeg: s.bank, trackDeg: pilot.trackDeg() };
}

/** Height worth of the speed above `toKias`, in altimeter feet: what slowing to it gives back (none if already slower). */
export function speedAboveFt(kias, toKias, altFt) {
  return Math.max(0, signedSpeedHeightFt(kias, toKias, altFt));
}

// ── The chain: the planned path as the turns and straights the aircraft flies ──
//
// A plan is a list of points (joins, the circle, the direct, the square-off). The chain turns it into what is flown:
// every corner becomes a turn at its planned radius (a point's own `arc` radius, else the 45° radius at 120 KIAS),
// joined to the straights at a tangent. The height needed is summed along the chain, and the aircraft flies the
// same chain, so the plan and the flight are one path (the review F9, F16).

export const FILLET_MIN_DEG = 0.5;
const CHAIN_STEP_FT = 250;
/** Feed-forward preview window along the chain, seconds (est.: ~half a PFL_ROLL roll-in/out window). */
const CHAIN_PREVIEW_SEC = 1.4;
const CHAIN_PREVIEW_FRACS = [0, 0.25, 0.5, 0.75, 1.0];
const CHAIN_PREVIEW_WEIGHTS = [0.15, 0.25, 0.25, 0.20, 0.15];
/** Off the line: calmer track correction per foot and max intercept (est.). */
const CHAIN_TRACK_PER_FT = 0.025;
const CHAIN_TRACK_MAX_DEG = 25;
/** Bank per degree of track error and rollout rate lead damping (est., matching circuit.js). */
const CHAIN_BANK_PER_DEG = 1.8;
const CHAIN_RATE_LEAD_SEC = 0.9;

/**
 * The chain for `pts`. Pieces in order, each on the path's segment `owner` (owner → owner + 1):
 * { kind: 'line', ax, ay, trk, len, owner } or { kind: 'arc', cx, cy, r, side, b0, trk0, len, owner }
 * (side +1 right, −1 left; b0 = bearing from the centre to the piece's start; trk0 = track at its start).
 * Consecutive vertices sharing the same `arc.curveId` emit direct continuous circular arc pieces using
 * their local curvature radius with zero intermediate straight chords and zero radius crushing.
 * If `minFlyableR > 0` and any non-curve corner fillet is crushed below `minFlyableR` (or reverses > 179°),
 * returns `{ pieces, crushed: true }`.
 */
export function buildChain(pts, defaultR = directTurnRadiusFt(), minFlyableR = 0) {
  const n = pts.length;
  const pieces = [];
  if (n < 2) return { pieces, crushed: false };
  const len = [], trk = [];
  for (let i = 0; i < n - 1; i++) {
    len.push(dist(pts[i], pts[i + 1]));
    trk.push(len[i] > 1e-6 ? bearing(pts[i], pts[i + 1]) : (trk[i - 1] ?? 0));
  }
  const isCurveEdge = (i) => Boolean(
    i >= 0 && i < n - 1 &&
    len[i] > 0.5 &&
    pts[i].arc?.curveId &&
    pts[i + 1].arc?.curveId === pts[i].arc.curveId
  );

  let crushed = false;
  const T = new Array(n).fill(0), turn = new Array(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    if (isCurveEdge(i - 1) || isCurveEdge(i)) continue;
    if (len[i - 1] < 1 || len[i] < 1) continue;
    const d = wrapDeg180(trk[i] - trk[i - 1]);
    if (Math.abs(d) > 179) {
      if (minFlyableR > 0) crushed = true;
      continue;
    }
    if (Math.abs(d) < FILLET_MIN_DEG) continue;
    const own = pts[i].arc;
    const r = own?.r > 0 ? own.r : defaultR;
    turn[i] = d;
    T[i] = r * Math.tan(Math.abs(d) * DEG / 2);
  }
  for (let i = 0; i < n - 1; i++) {
    if (isCurveEdge(i)) continue;
    const want = T[i] + T[i + 1];
    if (want > len[i] && want > 0) {
      const k = len[i] / want;
      T[i] *= k;
      T[i + 1] *= k;
    }
  }
  const along = (i, ft) => ({ x: pts[i].x + Math.sin(trk[i] * DEG) * ft, y: pts[i].y + Math.cos(trk[i] * DEG) * ft });
  for (let i = 0; i < n - 1; i++) {
    if (isCurveEdge(i)) {
      const L = len[i];
      const side = pts[i].arc.side ?? -1;
      const rA = pts[i].arc.r > 0 ? pts[i].arc.r : defaultR;
      const rB = pts[i + 1].arc.r > 0 ? pts[i + 1].arc.r : rA;
      const r = Math.max(L / 2 + 1e-3, (rA + rB) / 2);
      const halfSweep = Math.asin(clamp(L / (2 * r), 0, 1));
      const sweepRad = 2 * halfSweep;
      const sweepDeg = sweepRad / DEG;
      const mx = (pts[i].x + pts[i + 1].x) / 2;
      const my = (pts[i].y + pts[i + 1].y) / 2;
      const ex = (pts[i + 1].x - pts[i].x) / L;
      const ey = (pts[i + 1].y - pts[i].y) / L;
      const h = Math.sqrt(Math.max(0, r * r - (L / 2) * (L / 2)));
      const cx = mx + side * ey * h;
      const cy = my - side * ex * h;
      const b0 = bearing({ x: cx, y: cy }, pts[i]);
      const trk0 = wrapDeg360(b0 + side * 90);
      pieces.push({ kind: 'arc', cx, cy, r, side, b0, trk0, len: r * sweepRad, sweep: sweepDeg, owner: i });
      continue;
    }
    const lineLen = len[i] - T[i] - T[i + 1];
    if (lineLen > 0.5) {
      const a = along(i, T[i]);
      pieces.push({ kind: 'line', ax: a.x, ay: a.y, trk: trk[i], len: lineLen, owner: i });
    }
    const j = i + 1;
    if (j < n - 1 && !isCurveEdge(j)) {
      if (T[j] > 0.01) {
        const d = turn[j], side = d > 0 ? 1 : -1, sweep = Math.abs(d);
        const r = T[j] / Math.tan(sweep * DEG / 2);
        if (minFlyableR > 0 && r < minFlyableR) crushed = true;
        const a = along(i, len[i] - T[j]);
        const c = { x: a.x + r * Math.sin((trk[i] + side * 90) * DEG), y: a.y + r * Math.cos((trk[i] + side * 90) * DEG) };
        const b0 = wrapDeg360(trk[i] - side * 90);
        const half = sweep / 2;
        pieces.push({ kind: 'arc', cx: c.x, cy: c.y, r, side, b0, trk0: trk[i], len: r * half * DEG, sweep: half, owner: i });
        pieces.push({ kind: 'arc', cx: c.x, cy: c.y, r, side, b0: wrapDeg360(b0 + side * half), trk0: wrapDeg360(trk[i] + side * half), len: r * half * DEG, sweep: half, owner: j });
      } else if (minFlyableR > 0 && Math.abs(turn[j]) >= 15) {
        crushed = true;
      }
    }
  }
  if (minFlyableR > 0 && !crushed) {
    for (let k = 1; k < pieces.length; k++) {
      const prev = pieces[k - 1], curr = pieces[k];
      const endTrk = prev.kind === 'line' ? prev.trk : wrapDeg360(prev.trk0 + prev.side * prev.sweep);
      const startTrk = curr.kind === 'line' ? curr.trk : curr.trk0;
      if (Math.abs(wrapDeg180(startTrk - endTrk)) > 15) {
        crushed = true;
        break;
      }
    }
  }
  return { pieces, crushed };
}

/** Where `ft` along piece `pc` is, and its track there. */
function piecePoint(pc, ft) {
  if (pc.kind === 'line') return { x: pc.ax + Math.sin(pc.trk * DEG) * ft, y: pc.ay + Math.cos(pc.trk * DEG) * ft, trk: pc.trk };
  const phi = (ft / pc.r) / DEG;
  const b = (pc.b0 + pc.side * phi) * DEG;
  return { x: pc.cx + pc.r * Math.sin(b), y: pc.cy + pc.r * Math.cos(b), trk: wrapDeg360(pc.trk0 + pc.side * phi) };
}

/** `p` against piece `pc`: feet along it (not clamped) and feet left of it. */
function pieceOffsets(pc, p) {
  if (pc.kind === 'line') {
    const t = { x: Math.sin(pc.trk * DEG), y: Math.cos(pc.trk * DEG) };
    const dx = p.x - pc.ax, dy = p.y - pc.ay;
    return { along: dx * t.x + dy * t.y, left: -dx * t.y + dy * t.x };
  }
  const phi = pc.side * wrapDeg180(bearing({ x: pc.cx, y: pc.cy }, p) - pc.b0);
  return { along: pc.r * phi * DEG, left: pc.side * (Math.hypot(p.x - pc.cx, p.y - pc.cy) - pc.r) };
}

/** Where the aircraft is on the chain, searching forward from piece `idx`: never back, never more than a few pieces on. */
export function chainLocate(chain, idx, p) {
  const ps = chain.pieces;
  if (!ps.length) return { idx: 0, along: 0, left: 0, trk: 0, pt: { x: p.x, y: p.y } };
  let k = clamp(idx, 0, ps.length - 1);
  let o = pieceOffsets(ps[k], p);
  for (let step = 0; step < 6 && k < ps.length - 1 && o.along > ps[k].len; step++) {
    const next = pieceOffsets(ps[k + 1], p);
    k++;
    o = next;
  }
  const along = clamp(o.along, 0, ps[k].len);
  const at = piecePoint(ps[k], along);
  return { idx: k, along, left: o.left, trk: at.trk, pt: { x: at.x, y: at.y } };
}

/** The piece and feet along it, `ft` further on from (idx, along). */
function chainAhead(chain, idx, along, ft) {
  const ps = chain.pieces;
  let k = idx, a = along + ft;
  while (k < ps.length - 1 && a > ps[k].len) { a -= ps[k].len; k++; }
  return { pc: ps[k], along: Math.min(a, ps[k]?.len ?? 0) };
}

/** Bank that holds a turn of radius r over the ground at this ground speed, crabbed for the wind (r = Vg² / (g tan φ cos crab)). */
function heldBankDeg(gsFtps, r, crabDeg) {
  return Math.atan(gsFtps * gsFtps / (G_FTPS2 * r * Math.max(Math.cos(crabDeg * DEG), 0.5))) / DEG;
}

/** The bank that flies the chain: smooth preview-weighted feed-forward bank plus damped track/cross-track correction. */
export function chainBank(chain, loc, pilot, wind, bankMax) {
  const gs = pilot.groundSpeedFtps();
  const tasKt = pilot.tasKt();
  const tasFtps = Math.max(ktToFtps(tasKt), 1);
  const wFrom = wind?.windFromDeg ?? 360;
  const wKt = wind?.windKt ?? 0;

  let ff = 0;
  let curFf = 0;
  for (let j = 0; j < CHAIN_PREVIEW_FRACS.length; j++) {
    const { pc, along: aFt } = chainAhead(chain, loc.idx, loc.along, gs * CHAIN_PREVIEW_SEC * CHAIN_PREVIEW_FRACS[j]);
    if (pc?.kind === 'arc') {
      const t = piecePoint(pc, aFt).trk;
      const wt = windTriangle(t, tasKt, wFrom, wKt);
      const gsArcFtps = ktToFtps(wt.canHoldTrack ? Math.max(wt.groundSpeedKt, 20) : Math.max(gs / KT_TO_FTPS, 20));
      const crab = wt.canHoldTrack ? (wt.crabDeg ?? 0) : wrapDeg180(pilot.headingFor(t) - t);
      const b = pc.side * heldBankDeg(gsArcFtps, pc.r, crab);
      ff += CHAIN_PREVIEW_WEIGHTS[j] * b;
      if (j === 0) curFf = b;
    }
  }

  const rateDeg = turnRateFromBankRadPerSec(tasFtps, pilot.s.bank) * 180 / Math.PI;
  const curRateDeg = turnRateFromBankRadPerSec(tasFtps, clamp(curFf, -bankMax, bankMax)) * 180 / Math.PI;
  const want = loc.trk + clamp(loc.left * CHAIN_TRACK_PER_FT, -CHAIN_TRACK_MAX_DEG, CHAIN_TRACK_MAX_DEG);
  const err = wrapDeg180(want - pilot.trackDeg());
  return clamp(ff + CHAIN_BANK_PER_DEG * (err - (rateDeg - curRateDeg) * CHAIN_RATE_LEAD_SEC), -bankMax, bankMax);
}

/**
 * Height needed (altimeter feet) to fly the chain from (idx, along) to the end of segment stopOwner − 1: each piece at
 * the glide speed of the drag planned for it (planOf(owner)), at that piece's bank for its radius over the ground in the
 * wind (bounded by pflMaxBankDeg), at the glide drag for that G. Handles both positive and negative speed energy
 * difference from kiasNow and credits the 125 → 120 KIAS transition once on gear extension.
 */
export function chainSum(chain, planOf, idx, along, altFt, wind, { base = 0, maxPlan = 3, stopOwner = Infinity, kiasNow = null, groundFt = FIELD_ELEV_FT } = {}) {
  const ps = chain.pieces;
  let need = 0, alt = altFt;
  let cfgSoFar = base;
  let curKias = Number.isFinite(kiasNow) ? kiasNow : null;
  for (let k = idx; k < ps.length; k++) {
    const pc = ps[k];
    if (pc.owner >= stopOwner) break;
    cfgSoFar = Math.max(cfgSoFar, Math.min(maxPlan, planOf(pc.owner) ?? 0));
    const cfg = cfgSoFar;
    const kias = glideKias(cfg);
    if (curKias === null) curKias = kias;
    else if (curKias !== kias) {
      need -= signedSpeedHeightFt(curKias, kias, alt);
      curKias = kias;
    }
    const start = k === idx ? along : 0;
    for (let a = start; a < pc.len - 1e-6;) {
      const ds = Math.min(CHAIN_STEP_FT, pc.len - a);
      const trk = piecePoint(pc, a + ds / 2).trk;
      const tas = iasToTasKt(kias, alt);
      const wt = windTriangle(trk, tas, wind.windFromDeg ?? 360, wind.windKt ?? 0);
      const gs = wt.canHoldTrack ? Math.max(wt.groundSpeedKt, 20) : 20;
      let g = 1;
      if (pc.kind === 'arc') {
        const bMax = pflMaxBankDeg(alt, groundFt, kias, cfg, 'glide');
        const bank = Math.min(heldBankDeg(ktToFtps(gs), pc.r, wt.crabDeg ?? 0), bMax);
        g = Math.min(PFL.glideMaxG, gFromBankDeg(bank));
      }
      const dh = ds * (tas / gs) * glideDragPerWeight(PFL_CONFIGS[cfg], kias, alt, g) / heightFactor(alt);
      need += dh;
      alt -= dh;
      a += ds;
    }
  }
  return need;
}

/** Feet along the chain from (idx, along) to the end of segment stopOwner − 1. */
export function chainFtTo(chain, idx, along, stopOwner) {
  let ft = 0;
  for (let k = idx; k < chain.pieces.length && chain.pieces[k].owner < stopOwner; k++) ft += chain.pieces[k].len - (k === idx ? along : 0);
  return ft;
}

// ── Path Generation & Geometric Solvers ────────────────────────────────────────

export function planAt(theta) {
  let k = 0;
  for (let i = 1; i < PLAN_DEG.length; i++) if (theta >= PLAN_DEG[i]) k = i;
  return k;
}

function keyAt(theta) {
  if (Math.abs(theta) < 1e-6) return 'high_key';
  if (Math.abs(theta - 180) < 1e-6) return 'low_key';
  if (Math.abs(theta - 270) < 1e-6) return 'final_key';
  return undefined;
}

export function finalToAim(geo, aimAlongFt) {
  const aim = geo.along(aimAlongFt);
  const beyond = geo.along(Math.min(geo.lenFt, aimAlongFt + 3000));
  const td = geo.along(PFL.touchdownFt);
  const first = aimAlongFt > PFL.touchdownFt + 1 && aimAlongFt <= geo.aimAlongFt + 1 ? [{ x: td.x, y: td.y, plan: 3, key: 'touchdown' }] : [];
  return [...first, { x: aim.x, y: aim.y, plan: 3, key: 'aim' }, { x: beyond.x, y: beyond.y, plan: 3, key: 'rollout' }];
}

export function arcToAim(circle, theta0, extra = {}) {
  const pts = [];
  // Spec 4.5 item 13 ("Wings level before the threshold"): smoothly shift the final 90° (270°->360°) along -u so
  // the turn finishes tangent on centerline ~350 ft before the threshold, giving a short wings-level final leg.
  const ROLLOUT_LEAD_FT = 350;
  const ptAt = (th) => {
    if (th <= 270) return { pt: circle.at(th), r: circle.radiusAt ? circle.radiusAt(th) : circle.r };
    const phi = 2 * (th - 270) * DEG; // 0 at 270°, pi at 360°
    const s = 0.5 * (1 - Math.cos(phi));
    const d = circle.derivAt ? circle.derivAt(th) : { ...circle.at(th), xp: 0, yp: 0, xpp: 0, ypp: 0 };
    const pt = { x: d.x - circle.u.x * ROLLOUT_LEAD_FT * s, y: d.y - circle.u.y * ROLLOUT_LEAD_FT * s };
    let r = circle.radiusAt ? circle.radiusAt(th) : circle.r;
    if (circle.derivAt) {
      const ds = Math.sin(phi); // d/d(theta_rad) of s
      const d2s = 2 * Math.cos(phi); // d2/d(theta_rad)^2 of s
      r = osculatingRadiusFt(
        d.xp - circle.u.x * ROLLOUT_LEAD_FT * ds,
        d.yp - circle.u.y * ROLLOUT_LEAD_FT * ds,
        d.xpp - circle.u.x * ROLLOUT_LEAD_FT * d2s,
        d.ypp - circle.u.y * ROLLOUT_LEAD_FT * d2s
      );
    }
    return { pt, r };
  };
  for (let th = theta0; th < 360 - 1e-6; th += PFL.joinStepDeg) {
    const { pt: p, r } = ptAt(th);
    const arc = { curveId: 'pfl_circle', r, side: -1 };
    pts.push({ x: p.x, y: p.y, theta: th, plan: planAt(th), key: keyAt(th), arc, ...extra });
    if (th + PFL.joinStepDeg > 360 - 1e-6) break;
    const next = th + PFL.joinStepDeg;
    for (const kd of [180, 270]) if (th < kd && next > kd) {
      const { pt: q, r: rq } = ptAt(kd);
      pts.push({ x: q.x, y: q.y, theta: kd, plan: planAt(kd), key: keyAt(kd), arc: { curveId: 'pfl_circle', r: rq, side: -1 }, ...extra });
    }
  }
  const { pt: rollPt, r: rollR } = ptAt(360);
  pts.push({ x: rollPt.x, y: rollPt.y, theta: 360, plan: 3, key: 'lined_up', arc: { curveId: 'pfl_circle', r: rollR, side: -1 } });
  pts.push({ x: circle.th.x, y: circle.th.y, theta: 360, plan: 3, key: 'threshold' });
  return [...pts, ...finalToAim(circle, circle.aimAlongFt)];
}

// ── Height sums on a path ─────────────────────────────────────────────────────

/**
 * Height needed (altimeter feet) from `pos` on segment `seg` of `path` to the point keyed `stopAtKey` (the aim point,
 * unless told), summed on the chain of that path from where the aircraft is, flying the planned drag from here on
 * (never less than cfgNow; one step more with takeNext; never more than maxPlan).
 */
export function neededFt(path, seg, pos, altFt, cfgNow, wind, takeNext = false, stopAtKey = 'aim', maxPlan = 3, kiasNow = null) {
  const stop = path.findIndex((p) => p.key === stopAtKey);
  if (stop >= 0 && stop <= seg) return 0;
  const pts = [{ ...path[seg], x: pos.x, y: pos.y }, ...path.slice(seg + 1)];
  const chain = buildChain(pts, directTurnRadiusFt(altFt, wind?.windKt ?? 0));
  const base = takeNext ? Math.min(3, cfgNow + 1) : cfgNow;
  return chainSum(chain, (o) => path[seg + o]?.plan ?? 0, 0, 0, altFt, wind, { base, maxPlan, stopOwner: stop >= 0 ? stop - seg : Infinity, kiasNow });
}

/** Height needed in configuration `cfgNow` from `from` to point toIdx of `path` (the join). */
export function neededTo(path, toIdx, from, altFt, wind, cfgNow = 0, kiasNow = null) {
  const pts = [{ ...path[0], x: from.x, y: from.y }, ...path.slice(1)];
  const chain = buildChain(pts, directTurnRadiusFt(altFt, wind?.windKt ?? 0));
  return chainSum(chain, () => cfgNow, 0, 0, altFt, wind, { base: cfgNow, maxPlan: cfgNow, stopOwner: toIdx, kiasNow });
}

export function minDragPlan(path) {
  const direct = path[0]?.key === 'direct';
  if (direct) return path.map((p) => ({ ...p, plan: 0 }));
  const fk = path.findIndex((p) => p.key === 'final_key' || p.key === 'lined_up' || (p.theta ?? 0) >= 270);
  return path.map((p, i) => ({ ...p, plan: fk >= 0 && i >= fk ? 1 : 0 }));
}

export function project(path, seg, p) {
  let best = { seg, u: 0, d: Infinity, pt: path[seg] };
  for (let i = seg; i < Math.min(path.length - 1, seg + 6); i++) {
    const a = path[i], b = path[i + 1];
    const vx = b.x - a.x, vy = b.y - a.y, l2 = vx * vx + vy * vy;
    const u = l2 ? clamp(((p.x - a.x) * vx + (p.y - a.y) * vy) / l2, 0, 1) : 0;
    const pt = { x: a.x + vx * u, y: a.y + vy * u };
    const d = dist(pt, p);
    if (d <= best.d + 1e-4) best = { seg: i, u, d, pt };
  }
  return best;
}
