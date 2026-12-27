// Real Formation Sim physics bridge for Traffic Sim 2-ship CT-156 Harvard formations (TR-272).
// Reuses src/modules/turn-sim/live/ (stepWingman, stepFwWingman, stepLead, stationChange, rejoinPlaces)
// at the shared STEP_SEC = 0.05 s step size via an exact Galilean air-mass wind transform and
// Non-ISA density-altitude bridge (weather.js / core/t6-performance.js), keeping a.formation 100%
// flat primitives while storing nested Formation Sim runtime state in a.formPhys.
import { G_FTPS2, KT_TO_FTPS, FT_PER_NM, ktToFtps, ftpsToKt } from '../../core/units.js';
import { DEG, compassDegFromVector, wrapDeg180, wrapDeg360 } from '../../core/angles.js';
import { windVectorFtps, windTriangle } from '../../core/wind.js';
import { T6A_PERFORMANCE, attitudeDegFromClimb, iasToTasKt as isaIasToTasKt } from '../../core/t6-performance.js';
import { leadStateOf, stepLead } from '../turn-sim/live/fluid-lead.js';
import { torquePct, throttleAtTorque, throttleFor } from '../turn-sim/live/power.js';
import { telegraphRoll } from '../turn-sim/live/rates.js';
import { pairSlot } from '../turn-sim/live/slots.js';
import { startFrom, withChange, withPlace, stepWingman } from '../turn-sim/live/wingman/wingman.js';
import { stationChange, rejoinPlaces } from '../turn-sim/live/wingman/supervisor.js';
import { startFwWing, withFwRejoin, stepFwWingman } from '../turn-sim/live/wingman/fighting-wing.js';
import { add3, sub3, scale3, len3, dot3, unit3, cross3, poseOf3d } from '../turn-sim/live/attitude.js';
import { STEP_SEC } from '../turn-sim/live/flight.js';
import { FIELD_ELEV_FT, THRESHOLD_DATA_ELEV_FT, FLARE_FROM_FT, RUNWAY_29L_HDG_DEG, runwayFrameFt } from './airfield.js';
import { CONFIG } from './behaviour.js';
import { FLOWN_ID } from './manoeuvres.js';
import { routePath, posOnResolvedPath, isClosedRoute } from './route.js';
import { resolveAircraftConfig, sideStepAt } from './path-follower.js';
import { FORMATION_DEFAULTS, computeWingLandingBlend, isWingLandingXwindExceeded } from './formation-recovery.js';

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function smoothstep(edge0, edge1, x) {
  if (edge1 === edge0) return x >= edge1 ? 1 : 0;
  const u = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return u * u * (3 - 2 * u);
}

/** Maps Traffic Sim display CONFIG string to Turn Sim aerodynamic config key. */
export function trafficConfigToTurnSim(config) {
  if (!config || config === CONFIG.clean) return 'clean';
  if (config === CONFIG.gearLandingFlap) return 'landing';
  if (config === CONFIG.gearTakeOffFlap) return 'flapsTakeoff';
  if (config === CONFIG.gearOnly) return 'gearDown';
  return 'clean';
}

/** Deep-clones nested Formation Sim physics state for rewind snapshots and Replay (`structuredClone`). */
export function cloneFormPhys(fp) {
  if (!fp) return null;
  return structuredClone(fp);
}

/** Computes Non-ISA density-altitude offset (dAlt - altFt) using Traffic Sim's densityAltitudeFt callback. */
function densityOffsetOf(altFt, env) {
  if (!env?.tempDevC || !env?.densityAltitudeFt) return 0;
  return env.densityAltitudeFt(altFt, env.tempDevC) - altFt;
}

function clampStateAlt(st, minAltFt, forceFlat = false) {
  let changed = false;
  if (st.pm.z < minAltFt) {
    st.pm.z = minAltFt;
    if (st.pm.vz < 0) { st.pm.vz = 0; changed = true; }
  } else if (forceFlat && st.pm.z <= minAltFt + 3) {
    // Smooth wheel contact settle (TR-284): avoid 1-tick 28-38 G vertical snap when entering T&G ground roll.
    // 2.5 ft/s settle rate is an estimate (gentle wheel contact); vz is the true height change so it agrees with z.
    const z0 = st.pm.z;
    const nextZ = Math.max(minAltFt, z0 - 2.5 * STEP_SEC);
    if (nextZ !== z0) {
      st.pm.z = nextZ;
      st.pm.vz = (nextZ - z0) / STEP_SEC;
      changed = true;
    } else if (st.pm.vz < 0) {
      st.pm.vz = 0;
      changed = true;
    }
  }
  if (changed) {
    st.vel = { x: st.pm.vx, y: st.pm.vy, z: st.pm.vz };
    st.V = len3(st.vel);
    st.nose = scale3(st.vel, 1 / Math.max(st.V, 1e-6));
  }
}

/** Converts a Traffic Sim aircraft record into a Turn Sim `st` state in air-mass coordinates. */
export function trafficAircraftToTurnSimState(ac, windShift, densityAltOffsetFt = 0, windVec = null) {
  const altFt = Number.isFinite(ac?.alt) ? ac.alt : FIELD_ELEV_FT + 500;
  const iasKt = Math.max(40, Number.isFinite(ac?.iasKt) ? ac.iasKt : 140);
  const dAlt = altFt + densityAltOffsetFt;
  const tasFromIasFtps = ktToFtps(isaIasToTasKt(iasKt, dAlt));
  let tasFtps = tasFromIasFtps;
  const hdgDeg = Number.isFinite(ac?.headingDeg) ? ac.headingDeg : (ac?.trackDeg ?? RUNWAY_29L_HDG_DEG);
  let headingRad = (90 - hdgDeg) * DEG;
  const bankDegRight = Number.isFinite(ac?.bankDeg) ? ac.bankDeg : 0;
  const climbFtps = Number.isFinite(ac?.climbFtps) ? clamp(ac.climbFtps, -tasFromIasFtps * 0.5, tasFromIasFtps * 0.5) : 0;
  if (windVec && Number.isFinite(ac?.gsKt) && ac.gsKt > 35 && Number.isFinite(ac?.trackDeg)) {
    const gFtps = ktToFtps(ac.gsKt);
    const avx = gFtps * Math.sin(ac.trackDeg * DEG) - windVec.x;
    const avy = gFtps * Math.cos(ac.trackDeg * DEG) - windVec.y;
    const airHoriz = Math.hypot(avx, avy);
    if (airHoriz > 40) {
      tasFtps = clamp(Math.hypot(airHoriz, climbFtps), tasFromIasFtps * 0.72, tasFromIasFtps * 1.28);
      headingRad = Math.atan2(avy, avx);
    }
  }
  const gEst = Math.max(0.5, 1 / Math.max(0.18, Math.cos(bankDegRight * DEG)));
  // leadStateOf expects Turn Sim's aircraft shape where bankDeg is left-wing-down positive (so negate Traffic right-positive bank).
  return leadStateOf(
    {
      xFt: (ac?.x ?? 0) - (windShift?.x ?? 0),
      yFt: (ac?.y ?? 0) - (windShift?.y ?? 0),
      altAboveFt: altFt,
      headingRad,
      tasFtps,
      climbFtps,
      bankDeg: -bankDegRight,
      rollRateDps: -(ac?.rollRateDps ?? 0),
      g: gEst,
      power: null,
    },
    0,
    densityAltOffsetFt,
  );
}

/** Converts a Turn Sim `st` air-mass state back into Traffic Sim ENU ground coordinates and flight telemetry. */
export function turnSimStateToTrafficPose(st, windShift, windVec, { config = CONFIG.clean, densityAltOffsetFt = 0, boards = false } = {}) {
  const x = st.pm.x + (windShift?.x ?? 0);
  const y = st.pm.y + (windShift?.y ?? 0);
  const alt = st.pm.z;
  const wx = windVec?.x ?? 0;
  const wy = windVec?.y ?? 0;
  const gvx = st.pm.vx + wx;
  const gvy = st.pm.vy + wy;
  const gsFtps = Math.hypot(gvx, gvy);
  const airHoriz = Math.hypot(st.pm.vx, st.pm.vy);
  const headingDeg = airHoriz > 1e-3 ? compassDegFromVector(st.pm.vx, st.pm.vy) : RUNWAY_29L_HDG_DEG;
  const trackDeg = gsFtps > 1e-3 ? compassDegFromVector(gvx, gvy) : headingDeg;
  const crabDeg = wrapDeg180(headingDeg - trackDeg);
  const pose = poseOf3d({
    x: st.pm.x,
    y: st.pm.y,
    altAbove: alt,
    vel: st.vel,
    up: st.bodyUp,
    kias: st.kias,
    g: st.g,
    rollDps: -st.rollRate,
  });
  // pose.bank is left-wing-down positive; Traffic Sim uses right-wing-down positive.
  const bankDeg = -pose.bank;
  const dAlt = alt + densityAltOffsetFt;
  const pitchDeg = attitudeDegFromClimb(st.pm.vz, Math.max(st.V, 1), Math.max(st.kias, 40), st.g, config, 0, bankDeg);
  const tq = st.eng?.thr != null ? Math.round(torquePct(st.eng.thr, Math.max(st.kias, 40), dAlt) * 10) / 10 : null;
  const gsKt = Math.max(0, ftpsToKt(gsFtps));
  return {
    x,
    y,
    alt,
    headingDeg,
    trackDeg,
    crabDeg,
    bankDeg,
    rollRateDps: st.rollRate,
    pitchDeg,
    climbFtps: st.pm.vz,
    iasKt: Math.max(35, st.kias),
    tasKt: ftpsToKt(st.V),
    gsKt,
    groundSpeedKt: gsKt,
    torquePct: tq,
    actualG: Math.round(st.g * 100) / 100,
    boards: Boolean(boards),
  };
}

/** Advances the Galilean windShift without discontinuities even if the user moves the live wind slider mid-flight. */
function advanceWindShift(fp, windVec, dt) {
  if (!fp.windShift) fp.windShift = { x: 0, y: 0 };
  fp.lastWx = windVec.x;
  fp.lastWy = windVec.y;
  if (dt > 0) {
    fp.windShift.x += windVec.x * dt;
    fp.windShift.y += windVec.y * dt;
  }
  return fp.windShift;
}

/** Computes Lead's exact 3D banked/pitched wing-plane slot position in Traffic ENU ground coordinates. */
export function exactBankedSlotPose(lead, slot, windVec, densityAltOffsetFt = 0, leadStOverride = null) {
  const zeroShift = { x: 0, y: 0 };
  const leadSt = leadStOverride ?? trafficAircraftToTurnSimState(lead, zeroShift, densityAltOffsetFt, windVec);
  const nose = leadSt.nose;
  const up = leadSt.bodyUp;
  const left = unit3(cross3(up, nose));
  const offset = add3(add3(scale3(nose, slot.fwd), scale3(left, slot.left)), scale3(up, slot.alt));
  const pos = add3({ x: leadSt.pm.x, y: leadSt.pm.y, z: leadSt.pm.z }, offset);
  const wingSt = {
    ...leadSt,
    pm: { ...leadSt.pm, x: pos.x, y: pos.y, z: pos.z },
  };
  return { leadSt, wingSt };
}

/** Monotonic local-window forward projection onto a resolved Traffic route (handles closed-pattern lap wrap). */
function projectForwardOnPath(rp, len, curDistFt, gx, gy, isClosed, maxBackFt = 150, maxFwdFt = 1800) {
  const { segs, startFt } = rp;
  if (!segs?.length || !(len > 0)) return { distFt: curDistFt, crossErrFt: 0 };
  const minD = isClosed ? (curDistFt - maxBackFt) : Math.max(0, curDistFt - maxBackFt);
  const maxD = isClosed ? (curDistFt + maxFwdFt) : Math.min(len, curDistFt + maxFwdFt);
  const lapStart = isClosed ? Math.floor(minD / len) : 0;
  const lapEnd = isClosed ? Math.floor(maxD / len) : 0;
  let bestD = Infinity;
  let bestDist = curDistFt;
  for (let lap = lapStart; lap <= lapEnd; lap++) {
    const baseOff = lap * len;
    const loLocal = Math.max(0, minD - baseOff);
    const hiLocal = Math.min(len, maxD - baseOff);
    if (hiLocal < loLocal) continue;
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (startFt[mid + 1] >= loLocal) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo; i < segs.length; i++) {
      const segStart = startFt[i];
      if (segStart > hiLocal) break;
      const s = segs[i];
      const vx = s.b.x - s.a.x;
      const vy = s.b.y - s.a.y;
      const l2 = vx * vx + vy * vy;
      let u = l2 > 1e-9 ? clamp(((gx - s.a.x) * vx + (gy - s.a.y) * vy) / l2, 0, 1) : 0;
      const candDist = baseOff + segStart + s.len * u;
      if (candDist < minD || candDist > maxD) {
        const clampedLocal = clamp(candDist, minD, maxD) - baseOff - segStart;
        u = s.len > 1e-9 ? clamp(clampedLocal / s.len, 0, 1) : 0;
      }
      const px = s.a.x + vx * u;
      const py = s.a.y + vy * u;
      const d = Math.hypot(gx - px, gy - py);
      if (d < bestD) {
        bestD = d;
        bestDist = baseOff + segStart + s.len * u;
      }
    }
  }
  return { distFt: Math.max(curDistFt, bestDist), crossErrFt: Number.isFinite(bestD) ? bestD : 0 };
}

/**
 * Seeds coupled Lead's Formation Sim `stepLead` point-mass state (`lead.formPhys`, `kind: 'coupled_lead'`)
 * with exact wind-crabbed air velocity and steady-state trimmed engine throttle (or seamlessly preserves
 * an existing `leadSt` + `windShift` when transitioning from `rejoin_lead` / `coupled_climb_lead`; TR-274).
 */
export function initCoupledLeadPhysics(lead, route, rwy, env, routeOpt, { leadSt = null, windShift = null } = {}) {
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const shift = windShift ? { x: windShift.x, y: windShift.y } : { x: 0, y: 0 };
  const isFlown = Boolean(lead?.flown?.kind === 'move' && lead.flown.route?.points?.length >= 2);
  const activeRoute = isFlown ? lead.flown.route : route;
  const activePathKey = activeRoute
    ? (isFlown ? `flown:${activeRoute.id}:${activeRoute.points.length}` : `route:${activeRoute.id}`)
    : 'none';
  const f = lead.formation;

  let finalLeadSt = leadSt;
  let leadCfg = lead?.config ?? CONFIG.clean;
  let dOff = densityOffsetOf(lead?.alt ?? FIELD_ELEV_FT, env);

  if (!finalLeadSt) {
    const rp = activeRoute?.points?.length ? routePath(activeRoute, routeOpt) : null;
    const pts = activeRoute?.points ?? [];
    const len = rp?.lengthFt ?? 0;
    const dist0 = Number.isFinite(lead?.distFt) ? lead.distFt : 0;
    const p0 = rp ? posOnResolvedPath(rp, pts, dist0) : null;
    const closed = activeRoute ? (!isFlown && isClosedRoute(activeRoute)) : false;
    const pAhead = rp ? posOnResolvedPath(rp, pts, closed ? dist0 + 200 : Math.min(len, dist0 + 200)) : null;

    const trackDeg = Number.isFinite(p0?.headingDeg)
      ? p0.headingDeg
      : (Number.isFinite(lead?.trackDeg) ? lead.trackDeg : (lead?.headingDeg ?? RUNWAY_29L_HDG_DEG));
    const alt = Number.isFinite(lead?.alt) ? lead.alt : (p0?.alt ?? FIELD_ELEV_FT + 500);
    const iasKt = Math.max(55, Number.isFinite(lead?.iasKt) ? lead.iasKt : (p0?.kt ?? 140));
    dOff = densityOffsetOf(alt, env);
    const dAlt = alt + dOff;
    const tasKt = isaIasToTasKt(iasKt, dAlt);
    const tasFtps = ktToFtps(tasKt);
    const wt = windTriangle(trackDeg, tasKt, env?.windFromDeg ?? 360, env?.windKt ?? 0);
    const headingRad = (90 - wt.headingDeg) * DEG;
    const gsKt = Math.max(40, wt.canHoldTrack ? wt.groundSpeedKt : tasKt);
    const dS = p0 && pAhead ? Math.hypot(pAhead.x - p0.x, pAhead.y - p0.y) : 0;
    const climbFtps = dS > 1
      ? clamp(((pAhead.alt ?? alt) - (p0.alt ?? alt)) * (ktToFtps(gsKt) / dS), -tasFtps * 0.25, tasFtps * 0.25)
      : (Number.isFinite(lead?.climbFtps) ? clamp(lead.climbFtps, -tasFtps * 0.25, tasFtps * 0.25) : 0);

    let x0 = Number.isFinite(lead?.x) ? lead.x : (p0?.x ?? 0);
    let y0 = Number.isFinite(lead?.y) ? lead.y : (p0?.y ?? 0);
    if (f?.mode === 'si_wing_landing' && !isFlown && rwy?.th && rwy?.up && rwy.len > 0) {
      const rwyUx = (rwy.up.x - rwy.th.x) / rwy.len;
      const rwyUy = (rwy.up.y - rwy.th.y) / rwy.len;
      const rwyTrackDeg = compassDegFromVector(rwyUx, rwyUy);
      if (!isWingLandingXwindExceeded(env?.windFromDeg ?? 360, env?.windKt ?? 0, rwyTrackDeg)) {
        const b = computeWingLandingBlend({ x: x0, y: y0, alt, phase: lead.phase }, f, rwy);
        if (Math.abs(b.leadLatTargetFt) > 0.1) {
          x0 += rwyUy * b.leadLatTargetFt;
          y0 += -rwyUx * b.leadLatTargetFt;
        }
      }
      f.appliedLeadLatFt = 0;
      f.prevAppliedLeadLatFt = 0;
    }

    if (p0?.phase && !lead.phase) lead.phase = p0.phase;
    leadCfg = activeRoute && p0 ? resolveAircraftConfig(lead, p0, activeRoute, iasKt) : (lead?.config ?? CONFIG.clean);
    const tsCfg = trafficConfigToTurnSim(leadCfg);
    const bankDegRight = Number.isFinite(lead?.bankDeg) ? clamp(lead.bankDeg, -45, 45) : 0;
    const gEst = Math.max(0.5, 1 / Math.max(0.18, Math.cos(bankDegRight * DEG)));
    const isGulap = Boolean((f?.mode === 'gulap' || f?.mode === 'gulap_closed') && !isFlown);
    const thr0 = isGulap
      ? clamp(throttleAtTorque(90, iasKt, dAlt), 0.15, 0.96)
      : clamp(throttleFor(0, iasKt, dAlt, gEst, climbFtps, null, tsCfg), 0.08, 0.92);

    finalLeadSt = leadStateOf(
      {
        xFt: x0 - shift.x,
        yFt: y0 - shift.y,
        altAboveFt: alt,
        headingRad,
        tasFtps,
        climbFtps,
        bankDeg: -bankDegRight,
        rollRateDps: -(lead?.rollRateDps ?? 0),
        g: gEst,
        power: { eng: { thr: thr0, lowSec: 0, lagSec: 0 } },
      },
      0,
      dOff,
    );
  } else {
    dOff = densityOffsetOf(finalLeadSt.pm.z, env);
  }

  lead.formPhys = {
    kind: 'coupled_lead',
    windShift: shift,
    lastWx: windVec.x,
    lastWy: windVec.y,
    leadSt: finalLeadSt,
    distFt: Number.isFinite(lead?.distFt) ? lead.distFt : 0,
    activePathKey,
    decrab: 0,
    elapsedSec: 0,
  };

  const pose = turnSimStateToTrafficPose(finalLeadSt, shift, windVec, {
    config: leadCfg,
    densityAltOffsetFt: dOff,
    boards: false,
  });
  Object.assign(lead, {
    x: pose.x,
    y: pose.y,
    alt: Math.max(THRESHOLD_DATA_ELEV_FT, pose.alt),
    headingDeg: pose.headingDeg,
    drawHeadingDeg: pose.headingDeg,
    drawBankDeg: pose.bankDeg,
    drawOf: pose.headingDeg,
    trackDeg: pose.trackDeg,
    crabDeg: pose.crabDeg,
    bankDeg: pose.bankDeg,
    rollRateDps: pose.rollRateDps,
    pitchDeg: pose.pitchDeg,
    climbFtps: pose.climbFtps,
    iasKt: pose.iasKt,
    kt: pose.iasKt,
    tasKt: pose.tasKt,
    gsKt: pose.gsKt,
    groundSpeedKt: pose.groundSpeedKt,
    config: leadCfg,
  });
  if (f) {
    f.torquePct = pose.torquePct;
    f.actualG = pose.actualG;
  }
  return pose;
}

/**
 * Advances coupled formation Lead along its active Traffic route or flown manoeuvre using Formation Sim's
 * `stepLead` point-mass physics with Galilean wind-exact pure pursuit (`<= 45 deg` bank, `<= 22 deg/s` roll
 * rate, `0.2 s` roll onset, critically damped vertical G, and smooth SI Wing Landing lane + flare; TR-274).
 */
export function stepCoupledLeadPhysics(lead, route, rwy, env, routeOpt, dt = STEP_SEC) {
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  if (!lead.formPhys || lead.formPhys.kind !== 'coupled_lead') {
    initCoupledLeadPhysics(lead, route, rwy, env, routeOpt);
  }
  let fp = lead.formPhys;
  if (
    fp.elapsedSec === 0
    && (Math.abs(windVec.x - (fp.lastWx ?? windVec.x)) > 1e-4 || Math.abs(windVec.y - (fp.lastWy ?? windVec.y)) > 1e-4)
  ) {
    initCoupledLeadPhysics(lead, route, rwy, env, routeOpt);
    fp = lead.formPhys;
  }

  const f = lead.formation;
  const isFlown = Boolean(lead.flown?.kind === 'move' && lead.flown.route?.points?.length >= 2);
  const activeRoute = isFlown ? lead.flown.route : route;
  if (!activeRoute?.points?.length) {
    return { pose: null, reachedEnd: false, isFlown: false, routeLen: 0 };
  }
  const isClosed = !isFlown && isClosedRoute(activeRoute);
  const pFirst = activeRoute.points[0];
  const pLast = activeRoute.points[activeRoute.points.length - 1];
  const pathKey = isFlown
    ? `flown:${activeRoute.id}:${activeRoute.points.length}:${Math.round(pFirst?.x ?? 0)}:${Math.round(pFirst?.y ?? 0)}:${Math.round(pLast?.x ?? 0)}`
    : `route:${activeRoute.id}`;
  if (fp.activePathKey !== pathKey) {
    fp.activePathKey = pathKey;
    fp.distFt = isFlown ? 0 : (Number.isFinite(lead.distFt) ? lead.distFt : 0);
  }

  const prevShift = { x: fp.windShift?.x ?? 0, y: fp.windShift?.y ?? 0 };
  const shift = advanceWindShift(fp, windVec, dt);
  fp.elapsedSec += dt;

  const st = fp.leadSt;
  const dOff = densityOffsetOf(st.pm.z, env);
  const dAlt = st.pm.z + dOff;
  const gx = st.pm.x + prevShift.x;
  const gy = st.pm.y + prevShift.y;
  const gvx = st.pm.vx + windVec.x;
  const gvy = st.pm.vy + windVec.y;
  const gsFtps = Math.max(40, Math.hypot(gvx, gvy));
  const curTrackDeg = compassDegFromVector(gvx, gvy);
  const curHdgDeg = compassDegFromVector(st.pm.vx, st.pm.vy);

  const rp = routePath(activeRoute, routeOpt);
  const pts = activeRoute.points;
  const len = rp.lengthFt;

  const proj = projectForwardOnPath(rp, len, fp.distFt, gx, gy, isClosed, 150, Math.max(1800, gsFtps * dt * 25));
  let distNow = proj.distFt;
  if (distNow <= fp.distFt + 1e-6 && len > 0) {
    const pCur = posOnResolvedPath(rp, pts, fp.distFt);
    const legRad = (pCur.headingDeg ?? curTrackDeg) * DEG;
    const fwdDot = gvx * Math.sin(legRad) + gvy * Math.cos(legRad);
    if (fwdDot > 0) {
      distNow = isClosed ? fp.distFt + 0.25 * gsFtps * dt : Math.min(len, fp.distFt + 0.25 * gsFtps * dt);
    }
  }
  fp.distFt = distNow;
  lead.distFt = distNow;

  const pNow = posOnResolvedPath(rp, pts, distNow);
  if (pNow.phase) lead.phase = pNow.phase;
  if (pNow.tag) lead.tag = pNow.tag;
  else if (rp.points?.[pNow.seg]?.tag) lead.tag = rp.points[pNow.seg].tag;

  // Optional deconfliction sideStep offset smoothly blended into the pure-pursuit target.
  let ssDx = 0;
  let ssDy = 0;
  if (lead.sideStep) {
    const ss = lead.sideStep;
    ss.t += dt;
    if (ss.holdUntilClear && !ss.returning && ss.t >= ss.outSec) {
      ss.heldSec = (ss.heldSec ?? 0) + (ss.t - ss.outSec);
      ss.t = ss.outSec;
    }
    const ssStep = sideStepAt(ss);
    ssDx = ss.ux * ssStep.d;
    ssDy = ss.uy * ssStep.d;
    if ((!ss.holdUntilClear || ss.returning) && ss.t >= ss.outSec + ss.backSec) delete lead.sideStep;
  }

  const hasRwy = Boolean(rwy?.th && rwy?.up && rwy.len > 0);
  const rwyUx = hasRwy ? (rwy.up.x - rwy.th.x) / rwy.len : Math.sin(RUNWAY_29L_HDG_DEG * DEG);
  const rwyUy = hasRwy ? (rwy.up.y - rwy.th.y) / rwy.len : Math.cos(RUNWAY_29L_HDG_DEG * DEG);
  const rwyTrackDeg = compassDegFromVector(rwyUx, rwyUy);
  const fr = hasRwy ? runwayFrameFt(gx, gy, rwy.th, rwyUx, rwyUy) : null;
  const xwindExceeded = f?.mode === 'si_wing_landing'
    ? Boolean(f.xwindLowApproach || isWingLandingXwindExceeded(env?.windFromDeg ?? 360, env?.windKt ?? 0, rwyTrackDeg))
    : false;
  const isSiWingActive = Boolean(f?.mode === 'si_wing_landing' && !xwindExceeded && !isFlown && hasRwy);

  // Pure-pursuit lookahead target along the active route: T_L/2 matches the 22 deg/s roll-out time (~2.25 s from 45 deg)
  // so high-speed turns roll out dead-on centerline with zero overshoot or S-turn limit cycles (TR-274).
  let lookFt;
  if (isSiWingActive && fr && fr.alongFt > -15000) {
    lookFt = clamp(gsFtps * 3.2, 480, 850);
  } else if (st.kias < 170) {
    lookFt = clamp(gsFtps * 4.0, 600, 1200);
  } else {
    lookFt = clamp(gsFtps * 5.2, 1400, 2600);
  }
  if (proj.crossErrFt > 200) {
    lookFt = Math.max(lookFt, clamp(proj.crossErrFt * 1.8, lookFt, 3500));
  }

  const targetDist = distNow + lookFt;
  let tx;
  let ty;
  const pTargetRaw = (!isClosed && targetDist > len) ? null : posOnResolvedPath(rp, pts, targetDist);
  const isInitialBreakRoute = (!isFlown && activeRoute.id === 'PAT1')
    || (isFlown && (activeRoute.id === FLOWN_ID.BREAK_LATER || activeRoute.id === FLOWN_ID.MOVE_OVER_BREAK));
  const holdInitialBeforeBreak = Boolean(
    f?.mode === 'ohb_stream'
    && !f.splitDone
    && isInitialBreakRoute
    && lead.phase === 'initial'
    && pTargetRaw
    && (pTargetRaw.phase === 'break' || pTargetRaw.phase === 'downwind'),
  );
  if (holdInitialBeforeBreak) {
    // Stay wings-level straight down initial centerline right up to the OHB break point (never anticipate the break turn early).
    const legRad = (pNow.headingDeg ?? curTrackDeg) * DEG;
    tx = pNow.x + Math.sin(legRad) * lookFt;
    ty = pNow.y + Math.cos(legRad) * lookFt;
  } else if (!isClosed && targetDist > len) {
    const pEnd = posOnResolvedPath(rp, pts, len);
    const extra = targetDist - len;
    const extUx = (isSiWingActive && activeRoute.id === 'ENT2') ? rwyUx : Math.sin((pEnd.headingDeg ?? curTrackDeg) * DEG);
    const extUy = (isSiWingActive && activeRoute.id === 'ENT2') ? rwyUy : Math.cos((pEnd.headingDeg ?? curTrackDeg) * DEG);
    tx = pEnd.x + extUx * extra;
    ty = pEnd.y + extUy * extra;
  } else {
    tx = pTargetRaw.x;
    ty = pTargetRaw.y;
  }
  tx += ssDx;
  ty += ssDy;

  let landBlend = 0;
  if (isSiWingActive) {
    const blend = computeWingLandingBlend({ x: gx, y: gy, alt: st.pm.z, phase: lead.phase }, f, rwy);
    landBlend = blend.landBlend;
    tx += rwyUy * blend.leadLatTargetFt;
    ty += -rwyUx * blend.leadLatTargetFt;
    f.appliedLeadLatFt = 0;
    f.prevAppliedLeadLatFt = 0;
  }

  // Exact Galilean wind-compensated pure-pursuit bank (+ right turn, - left turn).
  const bearingDeg = compassDegFromVector(tx - gx, ty - gy);
  const etaRad = wrapDeg180(bearingDeg - curTrackDeg) * DEG;
  const sinEta = Math.abs(etaRad) >= Math.PI * 0.5 ? Math.sign(etaRad) : Math.sin(etaRad);
  const dtDist = Math.max(120, Math.hypot(tx - gx, ty - gy));
  const crabRad = wrapDeg180(curHdgDeg - curTrackDeg) * DEG;
  const tanBank = (2 * gsFtps * gsFtps * sinEta) / (G_FTPS2 * dtDist * Math.max(0.7, Math.cos(crabRad)));
  const wantBank = clamp(Math.atan(tanBank) / DEG, -45, 45);

  // Critically damped vertical G command + smooth SI Wing Landing flare.
  const dVert = clamp(gsFtps * 1.5, 250, 750);
  const distV = isClosed ? distNow + dVert : Math.min(len, distNow + dVert);
  const dActualV = distV - distNow;
  const pAheadV = posOnResolvedPath(rp, pts, distV);
  const ffVz = dActualV > 10 ? ((pAheadV.alt ?? st.pm.z) - (pNow.alt ?? st.pm.z)) * (gsFtps / dActualV) : 0;
  let targetAlt = pNow.alt ?? st.pm.z;

  const isGulapCorridor = Boolean(
    (f?.mode === 'gulap' || f?.mode === 'gulap_closed')
    && fr && fr.alongFt >= -1500 && fr.alongFt <= rwy.len + 1500,
  );
  if (isGulapCorridor) {
    targetAlt = Math.max(FIELD_ELEV_FT + FORMATION_DEFAULTS.gulapMinAglFt, targetAlt);
  }
  const isLowAppFloor = Boolean(
    isFlown
    && (activeRoute.id === 'LOW_APPROACH_FLOWN' || activeRoute.id === 'MOVE_OVER_FLOWN')
    && (pNow.alt ?? 0) >= THRESHOLD_DATA_ELEV_FT + 185,
  );
  if (isLowAppFloor) {
    targetAlt = Math.max(THRESHOLD_DATA_ELEV_FT + 195, targetAlt);
  }

  const hAgl = Math.max(0, st.pm.z - THRESHOLD_DATA_ELEV_FT);
  const inFlare = Boolean(
    isSiWingActive
    && activeRoute.id === 'ENT2'
    && fr && fr.alongFt > -1500
    && hAgl <= 40
    && (ffVz < -1 || distNow >= len - 800),
  );
  const wantVz = inFlare
    ? clamp(-Math.max(1.8, hAgl * 0.28), Math.min(ffVz, -2), -1.5)
    : clamp(ffVz + (targetAlt - st.pm.z) / 3.2, -25, 28);
  const vzErr = wantVz - st.pm.vz;
  const cosFactor = Math.max(0.55, Math.cos(st.bank * DEG) * Math.cos(st.gammaRad ?? 0));
  const wantG = clamp((1 + clamp(vzErr / (1.0 * G_FTPS2), -0.35, 0.45)) / cosFactor, 0.65, 2.0);

  // Config & power management (90% TQ clean on GULAP per the owner's ruling; 15-85% TQ normal formation so Lead never
  // pulls below #2's 10% CLOSE_WING.boardsBelowPct floor when dirty speedbrakes are locked out, TR-284 Decision #6).
  const leadCfg = resolveAircraftConfig(lead, pNow, activeRoute, st.kias);
  const tsCfg = trafficConfigToTurnSim(leadCfg);
  const isGulapClean = Boolean(
    (f?.mode === 'gulap' || f?.mode === 'gulap_closed')
    && (
      Boolean(lead.flown?.gulapClean)
      || (!isFlown && (activeRoute.id === 'ENT_GULAP' || lead.phase === 'gulap'))
    ),
  );
  let gulapThr = null;
  let targetKias = Math.max(75, pNow.kt ?? st.kias);
  const torqueBand = { minTorquePct: 15, maxTorquePct: 85 };
  if (isGulapClean) {
    gulapThr = clamp(throttleAtTorque(90, st.kias, dAlt), 0.15, 0.96);
  } else {
    const dSpd = clamp(gsFtps * 2.0, 200, 800);
    const pAheadS = posOnResolvedPath(rp, pts, isClosed ? distNow + dSpd : Math.min(len, distNow + dSpd));
    targetKias = Math.max(75, 0.5 * (pNow.kt ?? st.kias) + 0.5 * (pAheadS.kt ?? pNow.kt ?? st.kias));
  }

  const nextSt = stepLead(st, {
    bank: wantBank,
    g: wantG,
    ...(gulapThr != null ? { throttle: gulapThr } : { holdKias: targetKias, torqueBand }),
    roll: { maxRateDps: 15, maxAccelDps2: 28 },
    rollOnsetSec: 0.25,
    gOnset: 1.8,
    config: tsCfg,
    densityAltOffsetFt: dOff,
  });

  let minAlt = FIELD_ELEV_FT + 50;
  if (isSiWingActive) {
    minAlt = THRESHOLD_DATA_ELEV_FT;
  } else if (isGulapCorridor) {
    minAlt = FIELD_ELEV_FT + FORMATION_DEFAULTS.gulapMinAglFt;
  } else if (isLowAppFloor) {
    minAlt = THRESHOLD_DATA_ELEV_FT + 185;
  }
  clampStateAlt(nextSt, minAlt, false);
  fp.leadSt = nextSt;

  const pose = turnSimStateToTrafficPose(nextSt, shift, windVec, {
    config: leadCfg,
    densityAltOffsetFt: dOff,
    boards: false,
  });

  let drawHeadingDeg = pose.headingDeg;
  const drawBankDeg = pose.bankDeg;
  if (isSiWingActive) {
    const postAgl = Math.max(0, pose.alt - THRESHOLD_DATA_ELEV_FT);
    const decrabTarget = (postAgl <= 90 && (pose.climbFtps ?? 0) <= 2 && landBlend > 0.5) ? 1 : 0;
    const decrabStep = dt > 0 ? dt / 2.5 : 1;
    const prevDecrab = Number.isFinite(fp.decrab) ? fp.decrab : decrabTarget;
    fp.decrab = clamp(prevDecrab + clamp(decrabTarget - prevDecrab, -decrabStep, decrabStep), 0, 1);
    const d = fp.decrab * fp.decrab * (3 - 2 * fp.decrab);
    if (d > 0) {
      drawHeadingDeg = wrapDeg360(pose.headingDeg + wrapDeg180(rwyTrackDeg - pose.headingDeg) * d);
    }
  } else {
    fp.decrab = 0;
  }

  Object.assign(lead, {
    x: pose.x,
    y: pose.y,
    alt: pose.alt,
    headingDeg: pose.headingDeg,
    drawHeadingDeg,
    drawBankDeg,
    drawOf: pose.headingDeg,
    trackDeg: pose.trackDeg,
    crabDeg: pose.crabDeg,
    bankDeg: pose.bankDeg,
    rollRateDps: pose.rollRateDps,
    pitchDeg: pose.pitchDeg,
    climbFtps: pose.climbFtps,
    iasKt: pose.iasKt,
    kt: pose.iasKt,
    tasKt: pose.tasKt,
    gsKt: pose.gsKt,
    groundSpeedKt: pose.groundSpeedKt,
    config: leadCfg,
  });
  if (f) {
    f.torquePct = pose.torquePct;
    f.actualG = pose.actualG;
  }

  const frPost = hasRwy ? runwayFrameFt(pose.x, pose.y, rwy.th, rwyUx, rwyUy) : null;
  let reachedEnd = false;
  if (isFlown) {
    reachedEnd = fp.distFt >= len - Math.max(80, gsFtps * 0.4);
  } else if (!isClosed && isSiWingActive && activeRoute.id === 'ENT2') {
    reachedEnd = Boolean((frPost && frPost.alongFt >= -30 && pose.alt <= THRESHOLD_DATA_ELEV_FT + 1.5) || (frPost && frPost.alongFt >= 650));
  } else if (!isClosed) {
    reachedEnd = fp.distFt >= len - 20;
  }

  return { pose, reachedEnd, isFlown, routeLen: len };
}

/** Computes target close-formation slot for coupled #2, smoothly blending into rudder-hinge SI Wing Landing slot on final. */
function targetCoupledSlot(lead, f, rwy) {
  const side = f.side === 1 ? 1 : -1;
  const spacingFt = f.spacingFt ?? FORMATION_DEFAULTS.spacingFt;
  const baseSlot = pairSlot('echelon', side, spacingFt);
  if (f.mode !== 'si_wing_landing' || f.xwindLowApproach) {
    return { slot: baseSlot, landBlend: 0, wingDecrab: 0 };
  }
  const leadAlt = Number.isFinite(lead?.alt) ? lead.alt : FIELD_ELEV_FT;
  const leadAgl = Math.max(0, leadAlt - FIELD_ELEV_FT);
  const isGround = Boolean(lead?.landed || lead?.taxi || lead?.phase === 'rollout' || lead?.phase === 'taxi' || lead?.phase === 'touch_and_go');
  // During coupled T&G climb-out past 100 ft AGL, blend cleanly back from wing-landing slot to Echelon Right.
  const isClimbOut = lead?.phase === 'climb' || lead?.phase === 'climb_out' || lead?.phase === 'crosswind' || lead?.phase === 'outer_downwind';
  let landBlend = 0;
  let leadLat = 0;
  let wingLat = 0;
  if (isClimbOut) {
    const climbFrac = 1 - smoothstep(40, 220, leadAgl);
    const halfOff = Math.abs(f.wingLatOffFt ?? FORMATION_DEFAULTS.wingLandHalfWidthFt);
    landBlend = climbFrac;
    leadLat = (side === -1 ? -halfOff : halfOff) * climbFrac;
    wingLat = (side === -1 ? halfOff : -halfOff) * climbFrac;
  } else if (isGround) {
    const halfOff = Math.abs(f.wingLatOffFt ?? FORMATION_DEFAULTS.wingLandHalfWidthFt);
    landBlend = 1;
    leadLat = side === -1 ? -halfOff : halfOff;
    wingLat = side === -1 ? halfOff : -halfOff;
  } else {
    const b = computeWingLandingBlend(lead, f, rwy);
    landBlend = b.landBlend;
    leadLat = b.leadLatTargetFt;
    wingLat = b.wingLatTargetFt;
  }
  if (!(landBlend > 1e-4)) {
    return { slot: baseSlot, landBlend: 0, wingDecrab: 0 };
  }
  const staggerFt = Math.abs(f.staggerFt ?? FORMATION_DEFAULTS.wingLandStaggerFt);
  const fwd = baseSlot.fwd + (-staggerFt - baseSlot.fwd) * landBlend;
  const desiredRelLeft = -(wingLat - leadLat);
  const left = baseSlot.left + (desiredRelLeft - baseSlot.left) * landBlend;
  const altFrac = isGround ? 0 : smoothstep(FLARE_FROM_FT, FORMATION_DEFAULTS.flareTaperStartAglFt, leadAgl);
  const alt = baseSlot.alt * (1 - landBlend + landBlend * altFrac);
  const wingDecrab = isGround ? 1 : (landBlend > 0.5 ? (1 - smoothstep(2, 55, leadAgl)) : 0);
  return {
    slot: { fwd, left, alt },
    landBlend,
    wingDecrab,
  };
}

/**
 * Seeds `#2`'s Formation Sim close-formation state (`wing.formPhys`) cleanly on Lead's banked 3D slot
 * with zero startup transient, writing initial pose & flat telemetry onto `wing`.
 */
export function initCoupledWingmanPhysics(lead, wing, rwy, env) {
  const f = wing.formation;
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const dOff = densityOffsetOf(lead?.alt ?? FIELD_ELEV_FT, env);
  const { slot } = targetCoupledSlot(lead, f, rwy);
  const shift = lead?.formPhys?.windShift
    ? { x: lead.formPhys.windShift.x, y: lead.formPhys.windShift.y }
    : { x: 0, y: 0 };
  const { leadSt, wingSt } = exactBankedSlotPose(lead, slot, windVec, dOff, lead?.formPhys?.leadSt ?? null);
  const tsCfg = trafficConfigToTurnSim(lead?.config);
  const side = f.side === 1 ? 1 : -1;
  let wm = startFrom({}, leadSt, {
    blockFt: 0,
    key: 'echelon',
    side,
    st: wingSt,
    config: tsCfg,
    densityAltOffsetFt: dOff,
  });
  if (Math.abs(slot.fwd - wm.place.fwd) > 0.5 || Math.abs(slot.left - wm.place.left) > 0.5 || Math.abs(slot.alt - wm.place.alt) > 0.2) {
    wm = withPlace(wm, slot);
  }
  wing.formPhys = {
    kind: 'close',
    windShift: shift,
    lastWx: windVec.x,
    lastWy: windVec.y,
    wing: wm,
    fw: null,
    rejoinSub: null,
  };
  const pose = turnSimStateToTrafficPose(wm.st, wing.formPhys.windShift, windVec, {
    config: lead?.config ?? CONFIG.clean,
    densityAltOffsetFt: dOff,
    boards: false,
  });
  Object.assign(wing, {
    x: pose.x,
    y: pose.y,
    alt: Math.max(THRESHOLD_DATA_ELEV_FT, pose.alt),
    headingDeg: pose.headingDeg,
    drawHeadingDeg: pose.headingDeg,
    drawBankDeg: pose.bankDeg,
    drawOf: pose.headingDeg,
    trackDeg: pose.trackDeg,
    crabDeg: pose.crabDeg,
    bankDeg: pose.bankDeg,
    rollRateDps: pose.rollRateDps,
    pitchDeg: pose.pitchDeg,
    climbFtps: pose.climbFtps,
    iasKt: pose.iasKt,
    kt: pose.iasKt,
    tasKt: pose.tasKt,
    gsKt: pose.gsKt,
    groundSpeedKt: pose.groundSpeedKt,
    phase: lead?.phase ?? 'initial',
    ...(lead?.config !== undefined ? { config: lead.config } : {}),
    ...(lead?.tag !== undefined ? { tag: lead.tag } : {}),
  });
  f.phase = 'coupled';
  f.stationSide = side;
  f.torquePct = pose.torquePct;
  f.actualG = pose.actualG;
  f.boards = false;
  f.curFwdFt = slot.fwd;
  f.curLeftFt = slot.left;
  f.curAltFt = slot.alt;
  return pose;
}

/**
 * Steps coupled `#2` (including active `stationChange` or `si_wing_landing` physical flare & T&G rollout)
 * using Formation Sim's `stepWingman` in exact Galilean air-mass coordinates.
 * Receives Lead's pre-step state (`preLead` at timestamp `t`) to preserve Turn Sim's exact synchronous step contract.
 */
export function stepCoupledWingmanPhysics(lead, wing, rwy, env, dt = STEP_SEC, preLead = null) {
  const f = wing.formation;
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  if (!wing.formPhys?.wing) {
    initCoupledWingmanPhysics(lead, wing, rwy, env);
  }
  const fp = wing.formPhys;
  const prevShift = { x: fp.windShift?.x ?? 0, y: fp.windShift?.y ?? 0 };
  // Share Lead's windShift if Lead is also driven by formPhys.
  const leadShift = lead.formPhys?.windShift;
  let shift;
  if (leadShift) {
    shift = { x: leadShift.x, y: leadShift.y };
    fp.windShift = shift;
  } else {
    shift = advanceWindShift(fp, windVec, dt);
  }

  const dOff = densityOffsetOf(lead?.alt ?? FIELD_ELEV_FT, env);
  const leadPostSt = lead.formPhys?.leadSt ?? trafficAircraftToTurnSimState(lead, shift, dOff, windVec);
  const leadPreSt = preLead?.preSt
    ?? (preLead?.prePose
      ? trafficAircraftToTurnSimState(preLead.prePose, preLead.preShift ?? prevShift, dOff, windVec)
      : leadPostSt);
  const leadCfg = lead?.config ?? CONFIG.clean;
  const tsCfg = trafficConfigToTurnSim(leadCfg);

  // Update target slot when blending SI Wing Landing (without clobbering an active stationChange route).
  const { slot, landBlend } = targetCoupledSlot(lead, f, rwy);
  if (!fp.wing.route && f.mode === 'si_wing_landing' && !f.xwindLowApproach) {
    if (
      Math.abs(slot.fwd - fp.wing.place.fwd) > 0.25
      || Math.abs(slot.left - fp.wing.place.left) > 0.25
      || Math.abs(slot.alt - fp.wing.place.alt) > 0.1
    ) {
      fp.wing = withPlace(fp.wing, slot);
    }
  } else if (!fp.wing.route && fp.wing.homePlace && f.mode !== 'si_wing_landing') {
    const stdSlot = pairSlot('echelon', fp.wing.side || -1, f.spacingFt ?? FORMATION_DEFAULTS.spacingFt);
    fp.wing = withPlace(fp.wing, stdSlot);
  }

  // Ground-roll coupled SI Wing Landing touch-and-go: roll smoothly on 29L wheels beside Lead until Lead rotates/lifts off.
  const leadOnTgRoll = Boolean(
    f.mode === 'si_wing_landing'
    && !f.xwindLowApproach
    && lead.intent !== 'full_stop'
    && (lead.phase === 'touch_and_go' || (lead.alt <= THRESHOLD_DATA_ELEV_FT + 3 && (lead.climbFtps ?? 0) <= 2)),
  );

  const boardsWanted = Boolean(fp.wing.flags?.boards && tsCfg === 'clean');
  const { w: nextW, trace } = stepWingman(fp.wing, leadPreSt, {
    config: tsCfg,
    densityAltOffsetFt: dOff,
    boards: boardsWanted,
  });
  fp.wing = nextW;

  // Enforce physical runway floor during SI Wing Landing flare & T&G roll, or GULAP 300 ft AGL floor.
  let minAlt = FIELD_ELEV_FT + 50;
  if (f.mode === 'si_wing_landing' && !f.xwindLowApproach) {
    minAlt = THRESHOLD_DATA_ELEV_FT;
  } else if (f.mode === 'gulap' || f.mode === 'gulap_closed') {
    let overRwy = false;
    if (rwy?.th && rwy?.up && rwy.len > 0) {
      const ux = (rwy.up.x - rwy.th.x) / rwy.len;
      const uy = (rwy.up.y - rwy.th.y) / rwy.len;
      const gx = nextW.st.pm.x + shift.x;
      const gy = nextW.st.pm.y + shift.y;
      const fr = runwayFrameFt(gx, gy, rwy.th, ux, uy);
      overRwy = fr.alongFt >= -1500 && fr.alongFt <= rwy.len + 1500;
    }
    minAlt = overRwy ? (FIELD_ELEV_FT + FORMATION_DEFAULTS.gulapMinAglFt) : (FIELD_ELEV_FT + 50);
  }

  clampStateAlt(nextW.st, minAlt, leadOnTgRoll);

  const pose = turnSimStateToTrafficPose(nextW.st, shift, windVec, {
    config: leadCfg,
    densityAltOffsetFt: dOff,
    boards: Boolean(trace?.flags?.boards || boardsWanted),
  });

  // When rolling on wheels or flaring in SI Wing Landing, smoothly de-crab toward runway heading (no touchdown snap).
  const onWheels = f.mode === 'si_wing_landing' && !f.xwindLowApproach && pose.alt <= THRESHOLD_DATA_ELEV_FT + 1.2;
  if (f.mode === 'si_wing_landing' && !f.xwindLowApproach && rwy?.th && rwy?.up && rwy.len > 0) {
    const rwyUx = (rwy.up.x - rwy.th.x) / rwy.len;
    const rwyUy = (rwy.up.y - rwy.th.y) / rwy.len;
    const rwyTrackDeg = compassDegFromVector(rwyUx, rwyUy);
    const hAgl = Math.max(0, pose.alt - THRESHOLD_DATA_ELEV_FT);
    const decrabTarget = (onWheels || (hAgl <= 90 && (pose.climbFtps ?? 0) <= 2 && landBlend > 0.5)) ? 1 : 0;
    const decrabStep = dt > 0 ? dt / 2.5 : 1;
    const prevDecrab = Number.isFinite(fp.decrab) ? fp.decrab : decrabTarget;
    fp.decrab = clamp(prevDecrab + clamp(decrabTarget - prevDecrab, -decrabStep, decrabStep), 0, 1);
    const d = fp.decrab * fp.decrab * (3 - 2 * fp.decrab);
    if (d > 0) {
      pose.headingDeg = wrapDeg360(pose.headingDeg + wrapDeg180(rwyTrackDeg - pose.headingDeg) * d);
      pose.crabDeg = wrapDeg180(pose.headingDeg - pose.trackDeg);
    }
  } else {
    fp.decrab = 0;
  }
  if (onWheels) {
    pose.bankDeg = 0;
    pose.pitchDeg = Math.max(T6A_PERFORMANCE.pitch?.onGearDeg ?? 2.5, Math.min(8, pose.pitchDeg));
  }

  Object.assign(wing, {
    x: pose.x,
    y: pose.y,
    alt: pose.alt,
    headingDeg: pose.headingDeg,
    drawHeadingDeg: pose.headingDeg,
    drawBankDeg: pose.bankDeg,
    drawOf: pose.headingDeg,
    trackDeg: pose.trackDeg,
    crabDeg: pose.crabDeg,
    bankDeg: pose.bankDeg,
    rollRateDps: pose.rollRateDps,
    pitchDeg: pose.pitchDeg,
    climbFtps: pose.climbFtps,
    iasKt: pose.iasKt,
    kt: pose.iasKt,
    tasKt: pose.tasKt,
    gsKt: pose.gsKt,
    groundSpeedKt: pose.groundSpeedKt,
    // #2 keeps its own routeId/distFt; Layer 1 predicts a coupled #2 along Lead's path in sim.js pathOf (TR-284, the review P2 #18).
    phase: leadOnTgRoll && onWheels ? 'touch_and_go' : (lead?.phase ?? wing.phase),
    config: leadCfg,
    ...(lead?.tag !== undefined ? { tag: lead.tag } : {}),
  });

  const sep3dFt = Math.hypot(wing.x - lead.x, wing.y - lead.y, wing.alt - lead.alt);
  const relAir = sub3({ x: nextW.st.pm.x, y: nextW.st.pm.y, z: nextW.st.pm.z }, { x: leadPostSt.pm.x, y: leadPostSt.pm.y, z: leadPostSt.pm.z });
  const leadLeft = unit3(cross3(leadPostSt.bodyUp, leadPostSt.nose));
  f.curFwdFt = Math.round(dot3(relAir, leadPostSt.nose) * 10) / 10;
  f.curLeftFt = Math.round(dot3(relAir, leadLeft) * 10) / 10;
  f.curAltFt = Math.round(dot3(relAir, leadPostSt.bodyUp) * 10) / 10;
  f.sep3dFt = Math.round(sep3dFt * 10) / 10;
  f.torquePct = Number.isFinite(trace?.torquePct) ? Math.round(trace.torquePct * 10) / 10 : pose.torquePct;
  f.actualG = pose.actualG;
  f.boards = pose.boards;
  f.side = nextW.side || f.side;
  f.stationSide = f.side;
  if (lead?.formation) {
    lead.formation.actualG = Math.round(leadPostSt.g * 100) / 100;
  }

  // Detect natural wheel touchdown for Full-Stop SI Wing Landing (Lead landed/rolling and #2 wheels reach runway).
  let touchedDown = false;
  if (f.mode === 'si_wing_landing' && !f.xwindLowApproach && lead.intent === 'full_stop' && (lead.landed || lead.taxi)) {
    const rwyAlong = rwy?.th && rwy?.up && rwy.len > 0
      ? runwayFrameFt(wing.x, wing.y, rwy.th, (rwy.up.x - rwy.th.x) / rwy.len, (rwy.up.y - rwy.th.y) / rwy.len).alongFt
      : 0;
    const leadAlong = rwy?.th && rwy?.up && rwy.len > 0
      ? runwayFrameFt(lead.x, lead.y, rwy.th, (rwy.up.x - rwy.th.x) / rwy.len, (rwy.up.y - rwy.th.y) / rwy.len).alongFt
      : 0;
    if (pose.alt <= THRESHOLD_DATA_ELEV_FT + 1.2 || (rwyAlong >= 150 && rwyAlong >= leadAlong - 6 && pose.alt <= THRESHOLD_DATA_ELEV_FT + 8)) {
      touchedDown = true;
    }
  }

  const stationChangeDone = Boolean(fp.rejoinSub === 'station_change' && !nextW.route);
  return { pose, touchedDown, stationChangeDone, landBlend };
}

// ── Post-T&G 200 KIAS / 30-40° Bank Circuit Rejoin + Live Station Change (TR-272) ───────

/**
 * Starts Lead's `stepLead`-driven post-T&G circuit rejoin (`200 KIAS` at `~85%` tq honoring the
 * `<= 2,500 ft MSL` departure-end cap, wind-aware `30°–40°` left turn with `< 1.6 NM` southerly
 * crosswind guard onto `PAT1` `2.0 NM` outer downwind at `3,500 ft`).
 */
export function initRejoinLeadPhysics(lead, rwy, env, { targetAltFt = 3500, downwindDistFt = 12180 } = {}) {
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const dOff = densityOffsetOf(lead?.alt ?? FIELD_ELEV_FT, env);
  const windShift = { x: 0, y: 0 };
  const leadSt = trafficAircraftToTurnSimState(lead, windShift, dOff, windVec);
  const rwyUx = rwy?.len > 0 ? (rwy.up.x - rwy.th.x) / rwy.len : Math.sin(RUNWAY_29L_HDG_DEG * DEG);
  const rwyUy = rwy?.len > 0 ? (rwy.up.y - rwy.th.y) / rwy.len : Math.cos(RUNWAY_29L_HDG_DEG * DEG);
  const rwyTrackDeg = compassDegFromVector(rwyUx, rwyUy);
  // Left crosswind component pushing aircraft toward 29L (southerly wind on 29L): positive when blowing from left (south).
  const leftNx = -rwyUy;
  const leftNy = rwyUx;
  const windTowardLeftFtps = windVec.x * leftNx + windVec.y * leftNy; // + means northerly blowing toward south downwind; - means southerly pushing north
  // Wind-aware bank inside 30-40°: shallower 30° when southerly wind shrinks turn radius south, steeper 40° when northerly pushes wide.
  const bankMag = clamp(
    FORMATION_DEFAULTS.rejoinBankNomDeg + (windTowardLeftFtps / KT_TO_FTPS) * 0.25,
    FORMATION_DEFAULTS.rejoinBankMinDeg,
    FORMATION_DEFAULTS.rejoinBankMaxDeg,
  );
  lead.formPhys = {
    kind: 'rejoin_lead',
    windShift,
    lastWx: windVec.x,
    lastWy: windVec.y,
    leadSt,
    stage: 'climb_accel',
    rwyTrackDeg,
    downwindTrackDeg: wrapDeg360(rwyTrackDeg + 180),
    crosswindTrackDeg: wrapDeg360(rwyTrackDeg - 90),
    turnBankDeg: -bankMag, // left turn = negative bank in Traffic & stepLead right-positive convention
    targetAltFt,
    downwindDistFt,
    elapsedSec: 0,
    done: false,
  };
  if (lead.formation) {
    lead.formation.phase = 'rejoining';
    lead.formation.rejoinPhase = 'lead_climb_accel';
    lead.formation.coupled = false;
    lead.formation.splitCleared = false;
  }
  return lead.formPhys;
}

/** The bank the rejoin's telegraphed roll is timed on: the most the outer downwind hold asks for. */
const ROLL_FOR_WINGMAN_DEG = 25;

/**
 * Advances Lead's `stepLead` post-T&G `200 KIAS` / `30°–40°` bank circuit rejoin.
 * Returns `{ pose, done, stage }`.
 */
export function stepRejoinLeadPhysics(lead, wing, rwy, env, dt = STEP_SEC) {
  const fp = lead.formPhys;
  if (!fp || fp.kind !== 'rejoin_lead') return { pose: null, done: true, stage: 'none' };
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const shift = advanceWindShift(fp, windVec, dt);
  fp.elapsedSec += dt;

  const st = fp.leadSt;
  const dOff = densityOffsetOf(st.pm.z, env);
  const dAlt = st.pm.z + dOff;
  const gx = st.pm.x + shift.x;
  const gy = st.pm.y + shift.y;
  const rwyLen = rwy?.len ?? 7250;
  const ux = rwy?.len > 0 ? (rwy.up.x - rwy.th.x) / rwyLen : Math.sin(RUNWAY_29L_HDG_DEG * DEG);
  const uy = rwy?.len > 0 ? (rwy.up.y - rwy.th.y) / rwyLen : Math.cos(RUNWAY_29L_HDG_DEG * DEG);
  const th = rwy?.th ?? { x: 0, y: 0 };
  const fr = runwayFrameFt(gx, gy, th, ux, uy);
  // Compute signed cross-track directly (runwayFrameFt.acrossFt is unsigned Math.abs!).
  const dx = gx - th.x;
  const dy = gy - th.y;
  const signedRightFt = dx * uy - dy * ux; // + right/north of 29L, - left/south of 29L
  const southFt = -signedRightFt;          // + south/left of 29L (PAT1 outer downwind = +12,180 ft)
  const curTrackDeg = compassDegFromVector(st.pm.vx + windVec.x, st.pm.vy + windVec.y);
  const curHdgDeg = compassDegFromVector(st.pm.vx, st.pm.vy);
  const tasFtps = Math.max(120, st.V);
  const kias = Math.max(70, st.kias);
  // Signed remaining left-turn angle to downwindTrackDeg (+180..0 while turning left, negative on slight overshoot; avoids ±180° branch cut).
  const rawLeft = wrapDeg360(curTrackDeg - fp.downwindTrackDeg);
  const leftRemDeg = rawLeft > 300 ? rawLeft - 360 : rawLeft;

  // Determine active stage transitions.
  const depCapAlt = 2500;
  if (fp.stage === 'climb_accel') {
    const pastDep = fr.alongFt >= rwyLen - 200;
    if (pastDep && kias >= 190 && st.pm.z >= 2400) {
      fp.stage = 'turn_left';
    }
  } else if (fp.stage === 'turn_left') {
    const hdgFromRwy = wrapDeg180(curTrackDeg - fp.rwyTrackDeg);
    // Crossing crosswind (~-90° from runway track): evaluate southerly crosswind guard (< 1.6 NM projected rollout).
    const passedCrosswind = hdgFromRwy <= -75 && hdgFromRwy >= -125;
    if (passedCrosswind && !fp.xwindChecked) {
      fp.xwindChecked = true;
      const bankRad = Math.abs(fp.turnBankDeg) * DEG;
      const turnRadiusFt = (tasFtps * tasFtps) / (G_FTPS2 * Math.tan(bankRad));
      const quarterTurnSec = (Math.PI * 0.5 * tasFtps) / (G_FTPS2 * Math.tan(bankRad));
      const leftNx = -uy;
      const leftNy = ux;
      const windSouthFtps = windVec.x * leftNx + windVec.y * leftNy;
      const projectedSouthFt = southFt + turnRadiusFt + windSouthFtps * quarterTurnSec;
      if (projectedSouthFt < FORMATION_DEFAULTS.rejoinMinDownwindNm * FT_PER_NM) {
        fp.stage = 'crosswind_guard';
        fp.crosswindGoalSouthFt = Math.max(
          2000,
          fp.downwindDistFt - turnRadiusFt - windSouthFtps * quarterTurnSec,
        );
      }
    }
    if (fp.stage === 'turn_left' && leftRemDeg <= 10 && leftRemDeg >= -60) {
      fp.stage = 'downwind_hold';
    }
  } else if (fp.stage === 'crosswind_guard') {
    if (southFt >= (fp.crosswindGoalSouthFt ?? (fp.downwindDistFt * 0.55))) {
      fp.stage = 'turn_left_2';
    }
  } else if (fp.stage === 'turn_left_2') {
    if (leftRemDeg <= 10 && leftRemDeg >= -60) {
      fp.stage = 'downwind_hold';
    }
  }

  // Compute desired bank, climb rate, and power for stepLead.
  let wantBank = 0;
  let wantAltFt = fp.targetAltFt;
  let maxClimbFtps = 22; // ~1,320 fpm smooth formation climb
  let holdKias = fp.accelToPattern ? 220 : FORMATION_DEFAULTS.rejoinKias;
  let throttle = null;
  let torqueBand = { minTorquePct: 20, maxTorquePct: 85 };

  if (fp.stage === 'climb_accel') {
    // Track runway centerline extended at 85% formation power honoring <= 2,500 ft MSL before departure end.
    const desiredTrack = wrapDeg360(fp.rwyTrackDeg + clamp(-signedRightFt * 0.015, -15, 15));
    const wt = windTriangle(desiredTrack, ftpsToKt(tasFtps), env?.windFromDeg ?? 360, env?.windKt ?? 0);
    const hdgErr = wrapDeg180(wt.headingDeg - curHdgDeg);
    wantBank = clamp(hdgErr * 1.2, -20, 20);
    wantAltFt = fr.alongFt < rwyLen ? Math.min(depCapAlt, fp.targetAltFt) : fp.targetAltFt;
    // Prioritize accelerating cleanly to 200 KIAS with gentle ~900 fpm climb until 185 KIAS.
    maxClimbFtps = kias < 185 ? 15 : 22;
    if (kias < 195) {
      throttle = clamp(throttleAtTorque(85, kias, dAlt), 0.1, 0.92);
    }
  } else if (fp.stage === 'turn_left' || fp.stage === 'turn_left_2') {
    const rollOutScale = leftRemDeg < 22 ? smoothstep(2, 22, Math.max(0, leftRemDeg)) : 1;
    wantBank = fp.turnBankDeg * rollOutScale;
    wantAltFt = fp.targetAltFt;
    maxClimbFtps = 20;
  } else if (fp.stage === 'crosswind_guard') {
    const wt = windTriangle(fp.crosswindTrackDeg, ftpsToKt(tasFtps), env?.windFromDeg ?? 360, env?.windKt ?? 0);
    const hdgErr = wrapDeg180(wt.headingDeg - curHdgDeg);
    wantBank = clamp(hdgErr * 1.2, -20, 20);
    wantAltFt = fp.targetAltFt;
    maxClimbFtps = 20;
  } else {
    // downwind_hold: track PAT1 outer downwind (2.0 NM south of 29L) smoothly at 3,500 ft / 200 KIAS.
    const latErrFt = fp.downwindDistFt - southFt; // + means need to drift further south (+ compass angle from 118° ESE)
    const interceptDeg = clamp(latErrFt * 0.008, -20, 20);
    const correctedTrack = wrapDeg360(fp.downwindTrackDeg + interceptDeg);
    const wt = windTriangle(correctedTrack, ftpsToKt(tasFtps), env?.windFromDeg ?? 360, env?.windKt ?? 0);
    const hdgErr = wrapDeg180(wt.headingDeg - curHdgDeg);
    wantBank = clamp(hdgErr * 1.4, -25, 25);
    wantAltFt = fp.targetAltFt;
    maxClimbFtps = 18;
  }

  // Vertical G command: smoothly achieve target climb rate -> target altitude without sharp pull-ups.
  const altErr = wantAltFt - st.pm.z;
  const wantVz = clamp(altErr / 3.5, -18, maxClimbFtps);
  const vzErr = wantVz - st.pm.vz;
  const cosBank = Math.max(0.45, Math.cos(st.bank * DEG));
  const wantG = clamp((1 + clamp(vzErr / (1.0 * G_FTPS2), -0.35, 0.45)) / cosBank, 0.7, 2.2);

  // With #2 already in close (sliding into echelon or changing sides), Lead rolls onto the outer downwind line at the
  // close-formation telegraph (TS-209, rates.js). At the solo rate that re-bank threw #2 up past Lead's height at 83° of bank
  // and over 7 G. A roll already quicker than the telegraph is first slowed at the solo rate, so it can't run on past the bank
  // he wants.
  const soloRoll = { maxRateDps: 22, maxAccelDps2: 45 };
  const wingClose = ['capture_left', 'station_change'].includes(wing?.formPhys?.rejoinSub) || Boolean(wing?.formation?.coupled);
  const gentleRoll = telegraphRoll(ROLL_FOR_WINGMAN_DEG);
  const leadRoll = !(fp.stage === 'downwind_hold' && wingClose) ? soloRoll
    : Math.abs(st.rollRate ?? 0) > gentleRoll.maxRateDps + 0.01 ? { ...gentleRoll, maxAccelDps2: soloRoll.maxAccelDps2 } : gentleRoll;
  const leadCfg = kias < 110 && st.pm.z < THRESHOLD_DATA_ELEV_FT + 120 ? CONFIG.gearTakeOffFlap : CONFIG.clean;
  const tsCfg = trafficConfigToTurnSim(leadCfg);

  const nextSt = stepLead(st, {
    bank: wantBank,
    g: wantG,
    ...(throttle != null ? { throttle } : { holdKias, torqueBand }),
    roll: leadRoll,
    gOnset: 2.0,
    config: tsCfg,
    densityAltOffsetFt: dOff,
  });
  fp.leadSt = nextSt;

  const pose = turnSimStateToTrafficPose(nextSt, shift, windVec, {
    config: leadCfg,
    densityAltOffsetFt: dOff,
    boards: false,
  });

  Object.assign(lead, {
    x: pose.x,
    y: pose.y,
    alt: Math.max(THRESHOLD_DATA_ELEV_FT, pose.alt),
    headingDeg: pose.headingDeg,
    drawHeadingDeg: pose.headingDeg,
    drawBankDeg: pose.bankDeg,
    drawOf: pose.headingDeg,
    trackDeg: pose.trackDeg,
    crabDeg: pose.crabDeg,
    bankDeg: pose.bankDeg,
    rollRateDps: pose.rollRateDps,
    pitchDeg: pose.pitchDeg,
    climbFtps: pose.climbFtps,
    iasKt: pose.iasKt,
    kt: pose.iasKt,
    tasKt: pose.tasKt,
    gsKt: pose.gsKt,
    groundSpeedKt: pose.groundSpeedKt,
    phase: fp.stage === 'climb_accel' ? 'climb' : (fp.stage === 'downwind_hold' ? 'outer_downwind' : 'crosswind'),
    config: leadCfg,
    tag: 'rejoin',
  });

  if (lead.formation) {
    lead.formation.torquePct = pose.torquePct;
    lead.formation.actualG = pose.actualG;
    lead.formation.rejoinPhase = `lead_${fp.stage}`;
  }

  // Done when on downwind_hold AND (#2 finished Station Change to Echelon Right AND Lead smoothly reached ~216 KIAS at 85% tq) OR safety max-extend reached.
  const wingCoupledRight = Boolean(wing?.formation?.coupled && wing.formation.phase === 'coupled' && (wing.formation.side ?? -1) === -1);
  if (fp.stage === 'downwind_hold' && wingCoupledRight) {
    // Smoothly accelerate from 200 KIAS rejoin speed to 220 KIAS pattern speed at <= 85% formation power before PAT1 handoff.
    fp.accelToPattern = true;
  }
  const pastMaxExtend = fp.stage === 'downwind_hold' && (fr.alongFt <= -6.5 * FT_PER_NM || fp.elapsedSec >= 260);
  const partnerGone = !wing || !wing.active || wing.landed || wing.status === 'ejected';
  const readyToHandOff = fp.stage === 'downwind_hold' && ((wingCoupledRight && kias >= 215 && fr.alongFt <= -6000) || pastMaxExtend || partnerGone);
  if (readyToHandOff) fp.done = true;

  return { pose, done: fp.done, stage: fp.stage, southFt, alongFt: fr.alongFt };
}

/**
 * Starts Lead's `stepLead`-driven coupled formation climb-out after an SI Wing Landing Touch-and-Go (TR-272):
 * rolls and lifts off at ~85% formation power (giving #2 15% power margin to stay locked on wing), honours
 * <= 2,500 ft MSL departure-end cap (WFO:S2.308 para 4), and climbs smoothly to 3,500 ft / 220 KIAS before
 * handing back onto PAT1. Preserves `#2`'s existing `windShift` so the Galilean frame never jumps at liftoff.
 */
export function initCoupledClimbLeadPhysics(lead, rwy, env, { targetAltFt = 3500, windShift = null, leadSt = null } = {}) {
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const dOff = densityOffsetOf(lead?.alt ?? FIELD_ELEV_FT, env);
  const shift = windShift ? { x: windShift.x, y: windShift.y } : { x: 0, y: 0 };
  const initSt = leadSt ?? trafficAircraftToTurnSimState(lead, shift, dOff, windVec);
  const rwyUx = rwy?.len > 0 ? (rwy.up.x - rwy.th.x) / rwy.len : Math.sin(RUNWAY_29L_HDG_DEG * DEG);
  const rwyUy = rwy?.len > 0 ? (rwy.up.y - rwy.th.y) / rwy.len : Math.cos(RUNWAY_29L_HDG_DEG * DEG);
  const rwyTrackDeg = compassDegFromVector(rwyUx, rwyUy);
  lead.formPhys = {
    kind: 'coupled_climb_lead',
    windShift: shift,
    lastWx: windVec.x,
    lastWy: windVec.y,
    leadSt: initSt,
    stage: 'climb',
    rwyTrackDeg,
    downwindTrackDeg: wrapDeg360(rwyTrackDeg + 180),
    targetAltFt,
    elapsedSec: 0,
    done: false,
  };
  return lead.formPhys;
}

/** Advances coupled SI Wing Landing T&G Lead climb-out at ~85% formation power onto PAT1 outer downwind. */
export function stepCoupledClimbLeadPhysics(lead, rwy, env, dt = STEP_SEC) {
  const fp = lead.formPhys;
  if (!fp || fp.kind !== 'coupled_climb_lead') return { pose: null, done: true };
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const shift = advanceWindShift(fp, windVec, dt);
  fp.elapsedSec += dt;

  const st = fp.leadSt;
  const dOff = densityOffsetOf(st.pm.z, env);
  const dAlt = st.pm.z + dOff;
  const gx = st.pm.x + shift.x;
  const gy = st.pm.y + shift.y;
  const rwyLen = rwy?.len ?? 7250;
  const th = rwy?.th ?? { x: 0, y: 0 };
  const ux = rwy?.len > 0 ? (rwy.up.x - th.x) / rwyLen : Math.sin(RUNWAY_29L_HDG_DEG * DEG);
  const uy = rwy?.len > 0 ? (rwy.up.y - th.y) / rwyLen : Math.cos(RUNWAY_29L_HDG_DEG * DEG);
  const fr = runwayFrameFt(gx, gy, th, ux, uy);
  const signedRightFt = (gx - th.x) * uy - (gy - th.y) * ux;
  const curTrackDeg = compassDegFromVector(st.pm.vx + windVec.x, st.pm.vy + windVec.y);
  const curHdgDeg = compassDegFromVector(st.pm.vx, st.pm.vy);
  const tasFtps = Math.max(100, st.V);
  const kias = Math.max(60, st.kias);
  const rawLeft = wrapDeg360(curTrackDeg - fp.downwindTrackDeg);
  const leftRemDeg = rawLeft > 300 ? rawLeft - 360 : rawLeft;

  const onGroundRoll = fp.elapsedSec < 3.0 || (st.pm.z <= THRESHOLD_DATA_ELEV_FT + 1.5 && kias < 102);
  if (fp.stage === 'climb' && !onGroundRoll && fr.alongFt >= rwyLen - 200 && st.pm.z >= 2450 && kias >= 180) {
    fp.stage = 'turn_left';
  } else if (fp.stage === 'turn_left' && leftRemDeg <= 10 && leftRemDeg >= -60) {
    fp.stage = 'downwind';
  }

  let wantBank = 0;
  if (onGroundRoll) {
    wantBank = 0;
  } else if (fp.stage === 'climb') {
    const desiredTrack = wrapDeg360(fp.rwyTrackDeg + clamp(-signedRightFt * 0.015, -15, 15));
    const wt = windTriangle(desiredTrack, ftpsToKt(tasFtps), env?.windFromDeg ?? 360, env?.windKt ?? 0);
    wantBank = clamp(wrapDeg180(wt.headingDeg - curHdgDeg) * 1.2, -20, 20);
  } else if (fp.stage === 'turn_left') {
    const rollOutScale = leftRemDeg < 22 ? smoothstep(2, 22, Math.max(0, leftRemDeg)) : 1;
    wantBank = -30 * rollOutScale;
  } else {
    const wt = windTriangle(fp.downwindTrackDeg, ftpsToKt(tasFtps), env?.windFromDeg ?? 360, env?.windKt ?? 0);
    wantBank = clamp(wrapDeg180(wt.headingDeg - curHdgDeg) * 1.2, -20, 20);
  }
  const wantAltFt = onGroundRoll
    ? THRESHOLD_DATA_ELEV_FT
    : (fr.alongFt < rwyLen ? Math.min(2500, fp.targetAltFt) : fp.targetAltFt);
  const maxClimbFtps = onGroundRoll ? 0 : (kias < 130 ? 14 : 22);
  const altErr = wantAltFt - st.pm.z;
  const wantVz = onGroundRoll ? 0 : clamp(altErr / 3.5, -10, maxClimbFtps);
  const vzErr = wantVz - st.pm.vz;
  const cosBank = Math.max(0.5, Math.cos(st.bank * DEG));
  const wantG = onGroundRoll ? 1.0 : clamp((1 + clamp(vzErr / (1.0 * G_FTPS2), -0.3, 0.4)) / cosBank, 0.75, 1.8);

  const leadCfg = onGroundRoll || (kias < 110 && st.pm.z < THRESHOLD_DATA_ELEV_FT + 80) ? CONFIG.gearTakeOffFlap : CONFIG.clean;
  const tsCfg = trafficConfigToTurnSim(leadCfg);
  // Smooth formation PCL advance (<= 16% TQ/s up to 80% LEAD_POWER) so #2 stays locked on wing through T&G liftoff (TR-274).
  const curTq = st.eng?.thr != null ? torquePct(st.eng.thr, Math.max(kias, 40), dAlt) : 35;
  const prevCmdTq = Number.isFinite(fp.cmdTqPct) ? fp.cmdTqPct : curTq;
  let thr = null;
  if (kias < 218) {
    const nextTq = clamp(prevCmdTq + clamp(80 - prevCmdTq, -16 * dt, 16 * dt), 20, 80);
    fp.cmdTqPct = nextTq;
    thr = clamp(throttleAtTorque(nextTq, kias, dAlt), 0.15, 0.90);
  } else {
    fp.cmdTqPct = curTq;
  }

  const nextSt = stepLead(st, {
    bank: wantBank,
    g: wantG,
    ...(thr != null ? { throttle: thr } : { holdKias: 220, torqueBand: { minTorquePct: 20, maxTorquePct: 80 } }),
    roll: { maxRateDps: 15, maxAccelDps2: 28 },
    rollOnsetSec: 0.25,
    gOnset: 1.8,
    config: tsCfg,
    densityAltOffsetFt: dOff,
  });
  clampStateAlt(nextSt, THRESHOLD_DATA_ELEV_FT, onGroundRoll);
  fp.leadSt = nextSt;

  const pose = turnSimStateToTrafficPose(nextSt, shift, windVec, {
    config: leadCfg,
    densityAltOffsetFt: dOff,
    boards: false,
  });
  if (onGroundRoll) {
    pose.bankDeg = 0;
    pose.pitchDeg = T6A_PERFORMANCE.pitch?.onGearDeg ?? 2.5;
  }

  const outPhase = onGroundRoll ? 'touch_and_go' : (fp.stage === 'climb' ? 'climb' : fp.stage === 'turn_left' ? 'crosswind' : 'outer_downwind');
  Object.assign(lead, {
    x: pose.x,
    y: pose.y,
    alt: pose.alt,
    headingDeg: pose.headingDeg,
    drawHeadingDeg: pose.headingDeg,
    drawBankDeg: pose.bankDeg,
    drawOf: pose.headingDeg,
    trackDeg: pose.trackDeg,
    crabDeg: pose.crabDeg,
    bankDeg: pose.bankDeg,
    rollRateDps: pose.rollRateDps,
    pitchDeg: pose.pitchDeg,
    climbFtps: pose.climbFtps,
    iasKt: pose.iasKt,
    kt: pose.iasKt,
    tasKt: pose.tasKt,
    gsKt: pose.gsKt,
    groundSpeedKt: pose.groundSpeedKt,
    phase: outPhase,
    config: leadCfg,
    tag: outPhase,
  });
  if (lead.formation) {
    lead.formation.torquePct = pose.torquePct;
    lead.formation.actualG = pose.actualG;
  }

  // Hand back smoothly to PAT1 outer downwind once rolled out at pattern altitude (~3,450+ ft) & pattern speed (~215+ KIAS).
  if ((fp.stage === 'downwind' && pose.alt >= fp.targetAltFt - 60 && pose.iasKt >= 214) || fp.elapsedSec >= 160) {
    fp.done = true;
  }
  return { pose, done: fp.done };
}

/**
 * Steps `#2` through the full post-T&G rejoin sequence:
 *  1) Climb straight through `>= 350 ft AGL` (`2,242 ft MSL`, est.) terrain gate at max power.
 *  2) Engage Formation Sim `TRJ` (`decisionFt = 100 ft`, `minAltFt` terrain floor) onto inside of Lead's left turn (`Echelon Left`).
 *  3) Switch immediately `TRJ -> SARJ` if Lead rolls wings-level while `d3 > 150 ft` (prevents forward-quadrant overshoot).
 *  4) Capture `Echelon Left` via `rejoinPlaces` + `withChange(..., { rejoin: true })`.
 *  5) Fly live `stationChange('echelon', +1, 'echelon', -1)` -> `Echelon Right` on outer downwind -> `phase = 'coupled'`.
 */
export function stepRejoinWingmanPhysics(lead, wing, rwy, env, dt = STEP_SEC, preLead = null) {
  const f = wing.formation;
  const windVec = windVectorFtps(env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const shift = lead.formPhys?.windShift ?? (wing.formPhys?.windShift ?? { x: 0, y: 0 });
  const dOff = densityOffsetOf(wing?.alt ?? FIELD_ELEV_FT, env);
  const leadPostSt = lead.formPhys?.leadSt ?? trafficAircraftToTurnSimState(lead, shift, dOff, windVec);
  const leadPreSt = preLead?.preSt
    ?? (preLead?.prePose
      ? trafficAircraftToTurnSimState(preLead.prePose, preLead.preShift ?? shift, dOff, windVec)
      : leadPostSt);
  const minAltFt = FIELD_ELEV_FT + 180;

  // Initialize wingman rejoin container on first tick after #2 clears >= 350 ft AGL terrain gate.
  if (!wing.formPhys || wing.formPhys.kind !== 'rejoin_wing') {
    const wingAgl = (wing.alt ?? FIELD_ELEV_FT) - FIELD_ELEV_FT;
    if (wingAgl < FORMATION_DEFAULTS.rejoinWingMinAglFt) {
      f.rejoinPhase = 'wing_climb_gate';
      return { active: false, joined: false };
    }
    const wingSt = trafficAircraftToTurnSimState(wing, preLead?.preShift ?? shift, dOff, windVec);
    const fw0 = startFwWing({}, leadPreSt, { blockFt: 0, targetSide: 1, st: wingSt });
    const leadTurningLeft = (leadPreSt.bank ?? 0) < -8;
    const initialKind = leadTurningLeft ? 'trj' : 'sarj';
    const fw = withFwRejoin(fw0, initialKind === 'trj'
      ? { kind: 'trj', to: 'echelon', sTo: 1, turnSide: 1, decisionFt: 100, minAltFt }
      : { kind: 'sarj', to: 'echelon', sTo: 1, fromSide: 1, minAltFt });
    wing.formPhys = {
      kind: 'rejoin_wing',
      windShift: { x: shift.x, y: shift.y },
      lastWx: windVec.x,
      lastWy: windVec.y,
      fw,
      wing: null,
      rejoinSub: initialKind,
    };
    f.phase = 'rejoining';
    f.rejoinPhase = initialKind;
    f.coupled = false;
    f.splitCleared = false;
  }

  const fp = wing.formPhys;
  fp.windShift = { x: shift.x, y: shift.y };

  // Phase 1: Far/mid rejoin via Formation Sim TRJ / SARJ (stepFwWingman).
  if (fp.rejoinSub === 'trj' || fp.rejoinSub === 'sarj') {
    const d3Now = len3(sub3(
      { x: fp.fw.st.pm.x, y: fp.fw.st.pm.y, z: fp.fw.st.pm.z },
      { x: leadPreSt.pm.x, y: leadPreSt.pm.y, z: leadPreSt.pm.z },
    ));
    // Verified guard: switch TRJ -> SARJ immediately when Lead rolls wings-level with d3 > 150 ft.
    if (fp.rejoinSub === 'trj' && Math.abs(leadPreSt.bank ?? 0) < 5 && d3Now > 150) {
      fp.fw = withFwRejoin(fp.fw, { kind: 'sarj', to: 'echelon', sTo: 1, fromSide: 1, minAltFt });
      fp.rejoinSub = 'sarj';
      f.rejoinPhase = 'sarj';
    } else if (fp.rejoinSub === 'sarj' && (leadPreSt.bank ?? 0) < -18 && d3Now > 600) {
      // If Lead enters the left turn while #2 is still far back in SARJ, switch smoothly into TRJ.
      fp.fw = withFwRejoin(fp.fw, { kind: 'trj', to: 'echelon', sTo: 1, turnSide: 1, decisionFt: 100, minAltFt });
      fp.rejoinSub = 'trj';
      f.rejoinPhase = 'trj';
    }

    const { w: nextFw } = stepFwWingman(fp.fw, leadPreSt, { densityAltOffsetFt: dOff });
    fp.fw = nextFw;
    clampStateAlt(nextFw.st, minAltFt, false);

    // Check close-capture gate (TRJ / SARJ ready, or close aft within 125 ft) against post-step Lead at t + dt.
    const rel = sub3(
      { x: nextFw.st.pm.x, y: nextFw.st.pm.y, z: nextFw.st.pm.z },
      { x: leadPostSt.pm.x, y: leadPostSt.pm.y, z: leadPostSt.pm.z },
    );
    const leadLeft = unit3(cross3(leadPostSt.bodyUp, leadPostSt.nose));
    const captureRel = {
      fwd: dot3(rel, leadPostSt.nose),
      left: dot3(rel, leadLeft),
      up: dot3(rel, leadPostSt.bodyUp),
    };
    const d3After = len3(rel);
    const closeAftReady = captureRel.fwd < -15 && Math.abs(captureRel.left) <= 145 && d3After <= 165;
    if (nextFw.rejoinCaptureReady || closeAftReady) {
      const places = rejoinPlaces('echelon', 1, 1, fp.rejoinSub, captureRel);
      const wm0 = startFrom({}, leadPostSt, {
        blockFt: 0,
        key: 'echelon',
        side: 1,
        st: nextFw.st,
        config: 'clean',
        densityAltOffsetFt: dOff,
      });
      const wm = withChange(wm0, places, 'echelon', {
        rejoin: true,
        fromLift: scale3(nextFw.st.bodyUp, nextFw.st.g),
        fromThrottle: nextFw.st.eng?.thr ?? null,
      });
      fp.wing = wm;
      fp.fw = null;
      fp.rejoinSub = 'capture_left';
      f.phase = 'rejoining';
      f.rejoinPhase = 'capture_left';
      f.stationSide = 1;
      f.side = 1;
    }

    const activeSt = fp.wing ? fp.wing.st : fp.fw.st;
    const pose = turnSimStateToTrafficPose(activeSt, shift, windVec, {
      config: CONFIG.clean,
      densityAltOffsetFt: dOff,
      boards: Boolean(fp.fw?.boards),
    });
    Object.assign(wing, {
      x: pose.x,
      y: pose.y,
      alt: pose.alt,
      headingDeg: pose.headingDeg,
      drawHeadingDeg: pose.headingDeg,
      drawBankDeg: pose.bankDeg,
      drawOf: pose.headingDeg,
      trackDeg: pose.trackDeg,
      crabDeg: pose.crabDeg,
      bankDeg: pose.bankDeg,
      rollRateDps: pose.rollRateDps,
      pitchDeg: pose.pitchDeg,
      climbFtps: pose.climbFtps,
      iasKt: pose.iasKt,
      kt: pose.iasKt,
      tasKt: pose.tasKt,
      gsKt: pose.gsKt,
      groundSpeedKt: pose.groundSpeedKt,
      phase: 'rejoin',
      config: CONFIG.clean,
      tag: 'rejoin',
    });
    f.sep3dFt = Math.round(d3After * 10) / 10;
    f.torquePct = pose.torquePct;
    f.actualG = pose.actualG;
    f.boards = pose.boards;
    return { active: true, joined: false, sub: fp.rejoinSub };
  }

  // Phase 2: Close capture into Echelon Left -> automatic live Station Change to Echelon Right!
  const { w: nextW, trace } = stepWingman(fp.wing, leadPreSt, {
    config: 'clean',
    densityAltOffsetFt: dOff,
    boards: Boolean(fp.wing.flags?.boards),
  });
  fp.wing = nextW;

  let joinedRight = false;
  if (fp.rejoinSub === 'capture_left' && !nextW.route) {
    // Captured Echelon Left! Immediately fly live Station Change -> Echelon Right for next left OHB break.
    const scPlaces = stationChange('echelon', 1, 'echelon', -1);
    fp.wing = withChange(fp.wing, scPlaces, 'echelon');
    fp.rejoinSub = 'station_change';
    f.phase = 'station_change';
    f.rejoinPhase = 'station_change';
    if (lead.formation) {
      lead.formation.phase = 'station_change';
      lead.formation.rejoinPhase = 'station_change';
    }
  } else if (fp.rejoinSub === 'station_change' && !nextW.route) {
    // Station Change to Echelon Right complete -> flight is fully coupled again!
    fp.kind = 'close';
    fp.rejoinSub = null;
    joinedRight = true;
    f.coupled = true;
    f.phase = 'coupled';
    f.rejoinPhase = 'coupled';
    f.side = -1;
    f.stationSide = -1;
    f.splitDone = false;
    f.splitCleared = false;
    f.splitAtT = -1;
    f.decoupledAtT = -1;
    f.pendingPullUp = false;
    f.gulapClosedGate = false;
    f.flight90Done = false;
    if (lead.formation) {
      lead.formation.coupled = true;
      lead.formation.phase = 'coupled';
      lead.formation.rejoinPhase = 'coupled';
      lead.formation.side = -1;
      lead.formation.stationSide = -1;
      lead.formation.splitDone = false;
      lead.formation.splitCleared = false;
      lead.formation.splitAtT = -1;
      lead.formation.decoupledAtT = -1;
      lead.formation.gulapClosedGate = false;
      lead.formation.flight90Done = false;
    }
  }

  const pose = turnSimStateToTrafficPose(fp.wing.st, shift, windVec, {
    config: CONFIG.clean,
    densityAltOffsetFt: dOff,
    boards: Boolean(trace?.flags?.boards),
  });
  Object.assign(wing, {
    x: pose.x,
    y: pose.y,
    alt: Math.max(minAltFt, pose.alt),
    headingDeg: pose.headingDeg,
    drawHeadingDeg: pose.headingDeg,
    drawBankDeg: pose.bankDeg,
    drawOf: pose.headingDeg,
    trackDeg: pose.trackDeg,
    crabDeg: pose.crabDeg,
    bankDeg: pose.bankDeg,
    rollRateDps: pose.rollRateDps,
    pitchDeg: pose.pitchDeg,
    climbFtps: pose.climbFtps,
    iasKt: pose.iasKt,
    kt: pose.iasKt,
    tasKt: pose.tasKt,
    gsKt: pose.gsKt,
    groundSpeedKt: pose.groundSpeedKt,
    phase: joinedRight ? (lead?.phase ?? 'outer_downwind') : 'rejoin',
    config: CONFIG.clean,
    tag: fp.rejoinSub === 'station_change' ? 'station_change' : 'rejoin',
  });
  const d3 = Math.hypot(wing.x - lead.x, wing.y - lead.y, wing.alt - lead.alt);
  f.sep3dFt = Math.round(d3 * 10) / 10;
  f.torquePct = Number.isFinite(trace?.torquePct) ? Math.round(trace.torquePct * 10) / 10 : pose.torquePct;
  f.actualG = pose.actualG;
  f.boards = pose.boards;
  f.stationSide = fp.wing.side || f.stationSide;
  return { active: true, joined: joinedRight, sub: fp.rejoinSub };
}
