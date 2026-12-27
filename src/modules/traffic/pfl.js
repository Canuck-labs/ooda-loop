// The PFL: an engine failure (or a practice from High Key) flown to the runway (Traffic spec 4.5). This file puts the
// flight into the sim: it starts it from the aircraft, resumes it mid-glide, and draws the path flown before it.
//
// How it flies (spec 4.5 item 3, TR-113): the zoom or level slow-down is planned first and flown by the same code;
// the join is chosen from where it ends. The plan is a list of points (the join, the wind-shaped circle, the direct);
// the chain turns it into the turns and straights the aircraft flies, every corner a turn at its planned radius. The
// height needed is summed along that chain, and the aircraft flies the same chain: one path, one sum (the review F9, F16).
// Re-plans come at the keys, when the margin is more than 300 ft short, and when the drag no longer fits. A pattern
// PFL still high with all the drag out squares off: a wide Low Key, then square turns to base and final, Final Key
// staying where it is. Drag goes out a step at a time, at least 5 s apart (the review F6); the round-out and flare are
// TR-110's.
//
// The parts: pfl-geometry.js (the PFL table, the circle, the zoom, the chain and its height sums), pfl-joins.js (the
// joins, the direct, the square-off and the choosers), pfl-flight.js (flyPfl).

import { ktToFtps } from '../../core/units.js';
import { DEG, RAD, wrapDeg180, wrapDeg360, compassDegFromVector } from '../../core/angles.js';
import { turnRateFromBankRadPerSec } from '../../core/flight-math.js';
import { iasToTasKt } from './weather.js';
import { windVectorFtps } from '../../core/wind.js';
import { startJoin, setFlown, flownOf, groupOf } from './path-follower.js';
import { routeLengthFt } from './route.js';
import { RUNWAY_29L_HDG_DEG } from './airfield.js';
import { PFL, PFL_CONFIG_LABELS, PFL_ROUTE_OPTIONS, dist, project } from './pfl-geometry.js';
import { flyPfl } from './pfl-flight.js';

export { PFL, PFL_CONFIGS, PFL_CONFIG_LABELS, PFL_ROUTE_OPTIONS, pflGeometry, calculateGlideFootprint, flownGlideRatio } from './pfl-geometry.js';
export { flyPfl } from './pfl-flight.js';

// ── Into the sim ──────────────────────────────────────────────────────────────

/**
 * The PFL configuration index for the configuration the aircraft is in when the engine fails ('Clean', 'T/O flap',
 * 'Gear + T/O flap', 'Gear + landing flap', as behaviour.js names them). Flap with the gear up has no glide row of its
 * own, so it glides as gear and T/O flap (an estimate: a little more drag than it has).
 */
function startCfgIndex(config) {
  if (config === 'T/O flap') return 2;
  return Math.max(0, PFL_CONFIG_LABELS.indexOf(config ?? ''));
}

/** True when `a` sits wings-level directly on `p0` (< 1 ft) with matching ground velocity within 5 ft/s. */
function matchesFlightStart(a, flight, wind) {
  const p0 = flight?.points?.[0];
  if (!p0 || !Number.isFinite(a?.x) || !Number.isFinite(a?.y)) return false;
  if (Math.abs(a.bankDeg ?? 0) >= 0.5 || Math.abs(a.rollRateDps ?? 0) >= 1) return false;
  if (dist(a, p0) >= 1) return false;
  if (Number.isFinite(a.alt) && Math.abs(a.alt - p0.alt) >= 2) return false;
  const w = windVectorFtps(wind?.windFromDeg ?? 360, wind?.windKt ?? 0);
  const tasA = ktToFtps(iasToTasKt(a.iasKt ?? a.kt ?? 125, a.alt ?? p0.alt ?? 3500));
  const hA = (a.headingDeg ?? RUNWAY_29L_HDG_DEG) * DEG;
  const vxA = tasA * Math.sin(hA) + w.x, vyA = tasA * Math.cos(hA) + w.y;
  const tas0 = ktToFtps(iasToTasKt(p0.kt ?? 125, p0.alt ?? 3500));
  const h0 = (p0.headingDeg ?? RUNWAY_29L_HDG_DEG) * DEG;
  const vx0 = tas0 * Math.sin(h0) + w.x, vy0 = tas0 * Math.cos(h0) + w.y;
  if (Math.hypot(vxA - vx0, vyA - vy0) > 5) return false;
  const p1 = flight.points[1];
  if (p1 && dist(p0, p1) > 1) {
    const trkChord = compassDegFromVector(p1.x - p0.x, p1.y - p0.y);
    const trkA = compassDegFromVector(vxA, vyA);
    if (Math.abs(wrapDeg180(trkChord - trkA)) > 5) return false;
  }
  return true;
}

export function startPflFlight(a, wind, options = {}) {
  const flight = flyPfl(
    {
      x: Number.isFinite(a.x) ? a.x : 0,
      y: Number.isFinite(a.y) ? a.y : 0,
      alt: Number.isFinite(a.alt) ? a.alt : 3500,
      kias: a.iasKt ?? a.kt ?? 125,
      headingDeg: a.headingDeg ?? RUNWAY_29L_HDG_DEG,
      bankDeg: a.bankDeg,
      rollRateDps: a.rollRateDps,
      rollAccelDps2: a.rollAccelDps2,
      climbFtps: Number.isFinite(a.climbFtps) ? a.climbFtps : 0,
      cfgIndex: startCfgIndex(options.startConfig),
    },
    wind,
    { ...options, fromArea: Boolean(options.fromArea) }
  );

  const windFromDeg = wind?.windFromDeg ?? 360;
  const windKt = wind?.windKt ?? 0;
  const pflKeysIntoWind = options.settings?.pflKeysIntoWind ?? true;

  const fl = setFlown(a, 'pfl', { id: 'PFL_FLOWN', kind: 'pfl', name: 'Engine-out glide', points: flight.points }, {
    outcome: flight.outcome,
    touchdown: flight.touchdown,
    eject: flight.eject,
    gate: flight.gate,
    pastLowKey: flight.pastLowKey,
    roundOut: flight.roundOut,
    lowKeyChecked: flight.lowKeyChecked,
    practice: Boolean(options.practice),
    fromArea: Boolean(options.fromArea),
    patternPfl: flight.patternPfl,
    planLog: flight.planLog,
    windFromDeg,
    windKt,
    pflKeysIntoWind,
  });

  const behind = flownBehind(a, flight.points[0], wind);
  fl.behindCount = behind.length;
  fl.route.points = [...behind, ...flight.points];

  const startDistFt = routeLengthFt({ points: [...behind, flight.points[0]] }, PFL_ROUTE_OPTIONS);
  if (matchesFlightStart(a, flight, wind)) {
    delete a.sideStep;
    a.distFt = startDistFt;
    delete a.joinOffset;
  } else {
    startJoin(a, fl.route, startDistFt, wind, PFL_ROUTE_OPTIONS);
  }

  a.engineFailed = true;
  a.landed = false;
  a.active = true;
  const pf = groupOf(a, 'pfl');
  pf.decision = flight.points[0]?.decision ?? '';
  a.config = flight.points[0]?.config ?? PFL_CONFIG_LABELS[0];
  a.phase = flight.points[0]?.phase ?? 'pfl';
  pf.segment = flight.points[0]?.segmentType ?? flight.points[0]?.segment ?? flight.points[0]?.phase ?? 'pfl';
  pf.marginFt = flight.points[0]?.marginFt ?? null;
  pf.marginTag = flight.points[0]?.marginTag ?? null;

  delete a.navPlan;
  delete a._blendStart;
  delete a._blendTarget;
  delete a._blendTimer;

  return fl;
}

/** Find the current point index and cumulative distance along `pts` for `distFt`. */
function progressOnPoints(pts, distFt) {
  let i = 0, d = 0;
  while (i < pts.length - 1 && d + dist(pts[i], pts[i + 1]) <= distFt) {
    d += dist(pts[i], pts[i + 1]);
    i++;
  }
  return { idx: i, distAtIdx: d };
}

/** Cumulative chord distance along `pts` from index 0 to `targetIdx`. */
function cumDistAt(pts, targetIdx) {
  let d = 0;
  const hi = Math.min(targetIdx, pts.length - 1);
  for (let i = 0; i < hi; i++) d += dist(pts[i], pts[i + 1]);
  return d;
}

/** Derive the aircraft's live PFL state at its current index along `prev` (never restoring end-of-flight flare early). */
function midStateAt(a, prev, curIdx) {
  const pts = prev?.route?.points ?? [];
  const pt = pts[curIdx] ?? null;
  const pastLowKey = Boolean(pt?.pastLowKey) || pts.slice(prev?.behindCount ?? 0, curIdx + 1).some((p) => p.tag === 'low_key');
  const lowKeyChecked = Boolean(pt?.lowKeyChecked);
  const segType = pt?.segmentType;
  const roundOut = segType === 'flare' ? { flare: true } : segType === 'roundout' ? { flare: false } : null;
  const altNow = Number.isFinite(a.alt) ? a.alt : (pt?.alt ?? Infinity);
  const gate = prev?.gate && (altNow <= PFL.gateAltFt || pts.slice(prev?.behindCount ?? 0, curIdx + 1).some((p) => p.alt <= PFL.gateAltFt))
    ? prev.gate
    : null;
  return { pastLowKey, lowKeyChecked, roundOut, gate };
}

export function resumePflFlight(a, wind, settings = undefined) {
  const prev = flownOf(a, 'pfl');
  const cfgIndex = Math.max(0, PFL_CONFIG_LABELS.indexOf(a.config ?? PFL_CONFIG_LABELS[0]));
  const pts = prev?.route?.points ?? [];
  const { idx } = progressOnPoints(pts, a.distFt ?? 0);
  const { pastLowKey, lowKeyChecked, roundOut, gate } = midStateAt(a, prev, idx);

  const newWindFrom = wind?.windFromDeg ?? 360;
  const newWindKt = wind?.windKt ?? 0;
  const newShift = settings?.pflKeysIntoWind ?? true;
  const envChanged = !prev
    || prev.windFromDeg !== newWindFrom
    || prev.windKt !== newWindKt
    || (prev.pflKeysIntoWind ?? true) !== newShift;

  return startPflFlight(a, wind, {
    practice: prev?.practice,
    fromArea: Boolean(prev?.fromArea || a.area),
    settings,
    midGlide: {
      cfgIndex,
      patternPfl: prev?.patternPfl,
      plan: envChanged ? null : planNow(a, prev, idx),
      decision: a.pfl?.decision,
      pastLowKey,
      gate,
      roundOut,
      lowKeyChecked,
      skipHoldBank: true,
    },
  });
}

function planNow(a, flight, curIdx = null) {
  const log = flight?.planLog;
  const pts = flight?.route?.points;
  if (!log?.length || !pts?.length) return null;
  const i = curIdx ?? progressOnPoints(pts, a.distFt ?? 0).idx;
  const behind = flight.behindCount ?? 0;
  const at = i - behind;
  const entry = [...log].reverse().find((e) => e.at <= at) ?? log[0];
  const path = entry?.plan?.path;
  if (!path || path.length < 2) return null;

  // Estimate current segment index along `path` from distance flown since this plan began, then search locally (±8 segments)
  // so 360° loops/orbits never snap across the circle to the wrong side.
  const planStartDist = cumDistAt(pts, behind + Math.max(0, entry.at));
  const flownSincePlan = Math.max(0, (a.distFt ?? planStartDist) - planStartDist);
  let estSeg = 0, pathD = 0;
  while (estSeg < path.length - 2 && pathD + dist(path[estSeg], path[estSeg + 1]) < flownSincePlan) {
    pathD += dist(path[estSeg], path[estSeg + 1]);
    estSeg++;
  }
  const lo = Math.max(0, estSeg - 8);
  const hi = Math.min(path.length - 2, estSeg + 8);
  let seg = estSeg;
  for (let k = lo, best = Infinity; k <= hi; k++) {
    const p = project(path, k, a);
    if (p.seg === k && p.d < best) { best = p.d; seg = k; }
  }
  return { ...entry.plan, path: [{ ...path[seg], x: a.x, y: a.y, key: undefined, highKeyCheck: undefined }, ...path.slice(seg + 1)] };
}

function flownBehind(a, first, wind) {
  const alt = Number.isFinite(a.alt) ? a.alt : 3500;
  const tasFtps = ktToFtps(iasToTasKt(a.iasKt ?? a.kt ?? 125, alt));
  const omegaDeg = Number.isFinite(a.bankDeg) ? turnRateFromBankRadPerSec(Math.max(tasFtps, 1), a.bankDeg) * RAD : 0;
  const w = windVectorFtps(wind?.windFromDeg ?? 360, wind?.windKt ?? 0);
  const pts = [];
  let x = Number.isFinite(a.x) ? a.x : 0, y = Number.isFinite(a.y) ? a.y : 0, hdg = a.headingDeg ?? RUNWAY_29L_HDG_DEG;
  const dt = 0.4;
  for (let k = 0; k < 8; k++) {
    const hMid = hdg - omegaDeg * dt * 0.5;
    hdg -= omegaDeg * dt;
    x -= (tasFtps * Math.sin(hMid * DEG) + w.x) * dt;
    y -= (tasFtps * Math.cos(hMid * DEG) + w.y) * dt;
    pts.unshift({ ...first, x, y, headingDeg: wrapDeg360(hdg) });
  }
  return pts;
}
