// Lightweight human OODA (Observe-Orient-Decide-Act) breakout-area avoidance for the Traffic Sim (TR-241,
// the owner's ruling): strictly scoped to active `FLOWN_ID.BREAKOUT` aircraft inside the orders' 3,500-4,500 ft
// breakout area. Applies all four CAR 602.19 right-of-way rules (lower has right of way, overtaking alters right,
// converging yields to traffic on the right, head-on both alter right) using pure linear velocity-vector CBDR
// sight-line geometry, human visual range / FOV / optional low-wing blind cone, and reaction latency.
//
// Pure, DOM-free ES module: reads aircraft state, mutates nothing, and returns deterministic actions + pruned
// immutable `seenById` sighting maps so rewind / replay stays bit-exact. Every constant is an estimate until
// calibrated by the owner.
import { closestApproach } from '../../core/closest-approach.js';
import { compassDegToHeadingRad, headingCrossAngleDeg, relativeBearingDeg, wrapDeg360, degToRad } from '../../core/angles.js';
import { legOffsetsFt } from '../../core/geo.js';
import { FT_PER_NM, ktToFtps } from '../../core/units.js';
import { THRESHOLD_29L, DEPARTURE_END_29L } from './airfield.js';
import { isAstraRoute, astraFor } from './astra-design.js';
import { isHarvardRoute, harvardFor } from './harvard-design.js';
import { typeProfile } from './types.js';
import { FLOWN_ID } from './manoeuvres.js';
import { isOccludedByLowWing } from './deconflict.js';
import { PILOT_PROFILES, PILOT_SHARED } from './pilot-profiles.js';
import { STREAM_ID, hashCallsign, keyedUniform } from './pilot-brain.js';

/** Default human OODA parameters for breakout-area & rejoin CAR 602.19 avoidance (all est., TR-241 & TR-242). */
export const BREAKOUT_OODA = Object.freeze({
  /** Human visual acquisition range in the breakout area, ft (2 NM, est.). */
  visualRangeFt: 2 * FT_PER_NM,
  /** Forward/side visual scan half-angle off the nose, deg (blind in ±30° 6 o'clock cone, est.). */
  maxFovDeg: 150,
  /** Human Observe -> Decide reaction latency before acting on non-imminent traffic, s (est.). */
  decideDelaySec: 2.0,
  /** Imminent CPA threshold bypassing reaction latency and low-wing occlusion, s (est.). */
  emergencyCpaSec: 6.0,
  /** Human CBDR linear velocity-vector look-ahead horizon, s (est.; TR-242 widened from 15 s for earlier smooth right turns). */
  lookAheadSec: 22,
  /** Horizontal miss distance triggering CAR 602.19 avoidance, ft (est.; TR-242 widened from 500 ft). */
  conflictLatFt: 700,
  /** Vertical miss distance triggering CAR 602.19 avoidance, ft (est.). */
  conflictVertFt: 250,
  /** Minimum altitude difference for CAR 602.19 lower-has-right-of-way rule, ft (est.). */
  higherByFt: 100,
  /** Minimum breakout/rejoin altitude MSL, ft (est.; TR-242 lowered to 2,900 ft to cover 3,000 ft Grob rejoins). */
  minAltFt: 2900,
  /** Maximum breakout-area altitude MSL, ft (est.; 4,500 ft AIF ceiling plus 100 ft overshoot allowance). */
  maxAltFt: 4600,
  /** PFL-style right-hand heading alteration off the old rail, deg (est., TR-242 Option A). */
  alterRightDeg: 30,
  /** Duration holding the altered clear heading before turning onto a fresh rejoin from the new position, s (est., TR-242). */
  holdClearSec: 16,
  /** Non-emergency cooldown between consecutive OODA breakout re-plans on the same aircraft, s (est., TR-242). */
  replanCooldownSec: 8,
  /** Legacy side-step reference fields kept for diagnostic callers (no longer used for rubber-band snap-back, TR-242). */
  offsetFt: 450,
  outSec: 11.0,
  backSec: 16.0,
});

/** Extracts an aircraft's previous `{ [otherId]: firstSeenT }` map (supports both `a.ooda.seen` and flat `a.ooda`). */
function prevSeenMap(a) {
  const raw = a?.ooda;
  if (!raw || typeof raw !== 'object') return null;
  if (raw.seen && typeof raw.seen === 'object') return raw.seen;
  return raw;
}

/**
 * True when an entry-route aircraft (`!a.flown && a.phase === 'rejoin'`) is still SOUTH of its own fleet's Outer Downwind
 * T-intersection (`-12,180 ft` Harvard, `-9,142 ft` Grob, tracking custom designs via `patternOf`; TR-242).
 * Aircraft north of the T-intersection are established pattern aircraft and must NOT be hijacked by rejoin OODA.
 */
function isSouthOfOuterDownwindT(a, patternOf) {
  const pattern = patternOf?.(a) ?? null;
  const th = pattern?.points?.[0] ?? THRESHOLD_29L;
  const dep = pattern?.points?.[1] ?? DEPARTURE_END_29L;
  if (!Number.isFinite(th?.x) || !Number.isFinite(dep?.x) || Math.hypot(dep.x - th.x, dep.y - th.y) <= 0) return false;
  let ownOuterOutFt;
  if (pattern && isAstraRoute(pattern)) {
    ownOuterOutFt = astraFor(pattern).values.patternDownwindOutFt;
  } else if (pattern?.points?.[5]) {
    ownOuterOutFt = Math.abs(legOffsetsFt(th, dep, pattern.points[5]).crossFt);
  } else {
    ownOuterOutFt = typeProfile(a.type).patternRouteId === 'PAT1' ? 12180 : 9142;
  }
  const rwyOff = legOffsetsFt(th, dep, a);
  return Number.isFinite(rwyOff?.crossFt) && rwyOff.crossFt < -ownOuterOutFt + 150;
}

/** Precomputed circuit awareness squared range and visual scan constants (`FPO-D6`). */
const CIRCUIT_RANGE_FT = (PILOT_SHARED.visRangeNm ?? 2) * FT_PER_NM;
const CIRCUIT_RANGE_SQ = CIRCUIT_RANGE_FT * CIRCUIT_RANGE_FT;
const CIRCUIT_MAX_FOV_DEG = PILOT_SHARED.visFovHalfDeg ?? 150;
const CIRCUIT_BLIND_CONE_DEG = PILOT_SHARED.lowWingBlindConeDeg ?? 22;
const CIRCUIT_FAR_DIST_FT = (PILOT_SHARED.visFarNm ?? 1) * FT_PER_NM;
const CIRCUIT_FAR_ACQ_MULT = PILOT_SHARED.visFarAcqMult ?? 0.5;
const CIRCUIT_OFF_AXIS_DEG = PILOT_SHARED.visOffAxisDeg ?? 60;
const CIRCUIT_OFF_AXIS_ACQ_MULT = PILOT_SHARED.visOffAxisAcqMult ?? 0.5;
const CIRCUIT_DIST_ACQ_MULT = PILOT_SHARED.distractedAcqMult ?? 0.25;

function profileOodaOf(obs) {
  const sid = obs?.pilot?.skillId;
  if (typeof sid !== 'string' || !Object.hasOwn(PILOT_PROFILES, sid)) return null;
  return PILOT_PROFILES[sid]?.ooda ?? null;
}

/**
 * True when `obs` currently holds an active or coasting track on `tgtId` (`FPO-D6`).
 * Reads flat primitive timestamp maps `obs.seenFirst` / `obs.seenLast` (`FPO-F20`/`FPO-F21`).
 */
export function isPilotTracked(obs, tgtId, t) {
  const ooda = profileOodaOf(obs);
  if (!ooda || !tgtId || !Number.isFinite(t)) return false;
  const first = obs.seenFirst?.[tgtId];
  const last = obs.seenLast?.[tgtId];
  return Number.isFinite(first) && Number.isFinite(last) && (t - last) <= ooda.coastSec;
}

/** True when `obs` holds a tracked target past skill-based observe->decide latency (`FPO-D6`, Layer 1 visual gate). */
export function isPilotAwareL1(obs, tgtId, t) {
  if (!isPilotTracked(obs, tgtId, t)) return false;
  const ooda = PILOT_PROFILES[obs.pilot.skillId].ooda;
  const decideDelay = ooda.decideSec + (obs.pilot.distracted ? ooda.distAddSec : 0);
  return (t - obs.seenFirst[tgtId]) >= decideDelay;
}

/**
 * True when `obs` either holds a tracked target (sight/coast/radio/Tower cue) OR has maintained
 * unobstructed geometric visibility of `tgtId` for at least `startleSec` (`FPO-F14`, Layer 2 visual gate).
 */
export function isPilotAwareL2(obs, tgtId, t) {
  const ooda = profileOodaOf(obs);
  if (!ooda || !tgtId || !Number.isFinite(t)) return false;
  if (isPilotTracked(obs, tgtId, t)) return true;
  const visT = obs.visSince?.[tgtId];
  return Number.isFinite(visT) && (t - visT) >= ooda.startleSec;
}

/** Stamps a VHF radio or Tower traffic cue onto `obs` for `tgtId` at finite time `t` (`FPO-D4`, `FPO-D5`). */
export function stampPilotCue(obs, tgtId, t) {
  if (!obs?.pilot || !tgtId || !Number.isFinite(t) || t < 0) return;
  const wasTracked = isPilotTracked(obs, tgtId, t);
  if (!obs.seenFirst || typeof obs.seenFirst !== 'object') obs.seenFirst = {};
  if (!obs.seenLast || typeof obs.seenLast !== 'object') obs.seenLast = {};
  obs.seenFirst[tgtId] = (wasTracked && Number.isFinite(obs.seenFirst[tgtId])) ? obs.seenFirst[tgtId] : t;
  obs.seenLast[tgtId] = t;
}

/**
 * Updates per-pair flat awareness maps (`seenFirst`, `seenLast`, `visSince`) across all active airborne
 * aircraft using zero-Map flat arrays, range-squared early reject, Padé [1/1] acquisition, and skill-based
 * track coast through temporary low-wing/FOV occlusion (`FPO-D6`, `FPO-F13`, `FPO-F25`).
 */
export function updateCircuitAwareness(aircraft, t, dtTick, tickIndex, seed) {
  if (!Array.isArray(aircraft) || !Number.isFinite(t) || t < 0) return;
  const acRef = [];
  const ids = [];
  const callHash = [];
  const xs = [];
  const ys = [];
  const alts = [];
  const hdgs = [];
  const banks = [];
  const noseRads = [];
  const pilots = [];
  const prevFirsts = [];
  const prevLasts = [];
  const prevViss = [];

  for (let i = 0; i < aircraft.length; i++) {
    const a = aircraft[i];
    if (!a || !a.active || a.landed || a.taxi || a.status === 'waiting'
      || (Number.isFinite(a.startsAt) && t < a.startsAt)
      || ![a.x, a.y, a.alt].every(Number.isFinite)) {
      if (a) {
        if (a.seenFirst !== undefined) delete a.seenFirst;
        if (a.seenLast !== undefined) delete a.seenLast;
        if (a.visSince !== undefined) delete a.visSince;
      }
      continue;
    }
    const hdg = Number.isFinite(a.headingDeg) ? a.headingDeg : (Number.isFinite(a.trackDeg) ? a.trackDeg : 0);
    const bank = Number.isFinite(a.bankDeg) ? a.bankDeg : 0;
    const pilot = a.pilot ?? null;
    if (!pilot) {
      if (a.seenFirst !== undefined) delete a.seenFirst;
      if (a.seenLast !== undefined) delete a.seenLast;
      if (a.visSince !== undefined) delete a.visSince;
    }
    acRef.push(a);
    ids.push(a.id);
    callHash.push(pilot?.callHash ?? hashCallsign(a.id));
    xs.push(a.x);
    ys.push(a.y);
    alts.push(a.alt);
    hdgs.push(hdg);
    banks.push(bank);
    noseRads.push(compassDegToHeadingRad(hdg));
    pilots.push(pilot);
    prevFirsts.push(a.seenFirst ?? null);
    prevLasts.push(a.seenLast ?? null);
    prevViss.push(a.visSince ?? null);
  }

  const n = acRef.length;
  const obsView = { x: 0, y: 0, alt: 0, headingDeg: 0, bankDeg: 0, hdg: 0 };
  const tgtView = { x: 0, y: 0, alt: 0 };

  for (let i = 0; i < n; i++) {
    const obsPilot = pilots[i];
    if (!obsPilot) continue;
    const prof = Object.hasOwn(PILOT_PROFILES, obsPilot.skillId) ? PILOT_PROFILES[obsPilot.skillId] : null;
    if (!prof?.ooda) continue;
    const ooda = prof.ooda;
    const obsHash = callHash[i];
    const ox = xs[i], oy = ys[i];
    const pfMap = prevFirsts[i];
    const plMap = prevLasts[i];
    const pvMap = prevViss[i];

    obsView.x = ox;
    obsView.y = oy;
    obsView.alt = alts[i];
    obsView.headingDeg = hdgs[i];
    obsView.bankDeg = banks[i];
    obsView.hdg = noseRads[i];

    const nextFirst = {};
    const nextLast = {};
    const nextVis = {};

    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const tx = xs[j], ty = ys[j];
      const dx = tx - ox, dy = ty - oy;
      const distSq = dx * dx + dy * dy;
      const tgtId = ids[j];

      let visible = false;
      let fovDeg = 180;
      if (distSq <= CIRCUIT_RANGE_SQ) {
        tgtView.x = tx;
        tgtView.y = ty;
        tgtView.alt = alts[j];
        fovDeg = Math.abs(relativeBearingDeg(obsView, tgtView));
        if (fovDeg <= CIRCUIT_MAX_FOV_DEG && !isOccludedByLowWing(obsView, tgtView, CIRCUIT_BLIND_CONE_DEG)) {
          visible = true;
        }
      }

      if (visible) {
        const pv = pvMap?.[tgtId];
        nextVis[tgtId] = Number.isFinite(pv) ? pv : t;
        const pf = pfMap?.[tgtId];
        const pl = plMap?.[tgtId];
        if (Number.isFinite(pf) && Number.isFinite(pl) && (t - pl) <= ooda.coastSec) {
          nextFirst[tgtId] = pf;
          nextLast[tgtId] = t;
        } else {
          const distFt = Math.sqrt(distSq);
          let effMean = ooda.acqMeanSec;
          if (distFt > CIRCUIT_FAR_DIST_FT) effMean /= CIRCUIT_FAR_ACQ_MULT;
          if (fovDeg > CIRCUIT_OFF_AXIS_DEG) effMean /= CIRCUIT_OFF_AXIS_ACQ_MULT;
          if (obsPilot.distracted) effMean /= CIRCUIT_DIST_ACQ_MULT;
          // Algebraic Padé [1/1] per-tick acquisition probability (zero Math.exp cross-engine drift, FPO-F25).
          const pAcq = dtTick / (effMean + 0.5 * dtTick);
          const pairHash = (Math.imul(obsHash ^ 0x9e3779b9, 0x85ebca6b) ^ callHash[j]) >>> 0;
          if (keyedUniform(seed, pairHash, STREAM_ID.ACQ, tickIndex) < pAcq) {
            nextFirst[tgtId] = t;
            nextLast[tgtId] = t;
          }
        }
      } else {
        const pf = pfMap?.[tgtId];
        const pl = plMap?.[tgtId];
        if (Number.isFinite(pf) && Number.isFinite(pl) && (t - pl) <= ooda.coastSec) {
          nextFirst[tgtId] = pf;
          nextLast[tgtId] = pl;
        }
      }
    }

    acRef[i].seenFirst = nextFirst;
    acRef[i].seenLast = nextLast;
    acRef[i].visSince = nextVis;
  }
}

/** True for active airborne aircraft flying `FLOWN_ID.BREAKOUT` or on a rejoin line south of its fleet's Outer Downwind T-intersection (TR-242, TR-284). */
function isActiveBreakout(a, t, cfg, patternOf) {
  if (!a || !a.active || a.landed || a.taxi || a.status === 'waiting') return false;
  if (Number.isFinite(a.startsAt) && t < a.startsAt) return false;
  if (a.formPhys && a.formPhys.kind !== 'coupled_lead') return false;
  const isBreakoutFlown = a.flown?.kind === 'move' && a.flown?.route?.id === FLOWN_ID.BREAKOUT
    && (a.phase !== 'rejoin' || isSouthOfOuterDownwindT(a, patternOf));
  const isEntryRejoin = !a.flown && !a.formPhys && a.phase === 'rejoin' && isSouthOfOuterDownwindT(a, patternOf);
  if (!isBreakoutFlown && !isEntryRejoin) return false;
  const trackDeg = a.trackDeg ?? a.headingDeg;
  const gsKt = a.gsKt ?? a.groundSpeedKt ?? a.iasKt;
  if (![a.x, a.y, a.alt, trackDeg, gsKt].every(Number.isFinite)) return false;
  const b = a.altBiasCurrentFt;
  const nomA = (Number.isFinite(b) && b !== 0) ? a.alt - b : a.alt;
  // Dynamic breakout ceiling (TR-284): honor custom high-altitude pattern breakout ceilings (e.g. M3.F3 5,000 ft).
  let maxAltFt = cfg.maxAltFt;
  const pat = patternOf?.(a) ?? null;
  if (pat) {
    const boAlt = isAstraRoute(pat)
      ? astraFor(pat).numbers?.breakoutAltFt
      : (isHarvardRoute(pat) ? harvardFor(pat).numbers?.breakoutAltFt : null);
    if (Number.isFinite(boAlt)) maxAltFt = Math.max(maxAltFt, boAlt + 200);
  }
  return nomA >= cfg.minAltFt && nomA <= maxAltFt;
}

/** Snapshot of linear kinematics and visual frame for one active breakout/rejoin aircraft. */
function snapshotBreakout(a) {
  const trackDeg = a.trackDeg ?? a.headingDeg;
  const headingDeg = Number.isFinite(a.headingDeg) ? a.headingDeg : trackDeg;
  const bankDeg = Number.isFinite(a.bankDeg) ? a.bankDeg : 0;
  const gsFtps = ktToFtps(a.gsKt ?? a.groundSpeedKt ?? a.iasKt ?? 0);
  const trkRad = degToRad(trackDeg);
  return {
    id: a.id,
    src: a,
    x: a.x,
    y: a.y,
    alt: a.alt,
    altBiasCurrentFt: a.altBiasCurrentFt,
    trackDeg,
    headingDeg,
    bankDeg,
    noseHdgRad: compassDegToHeadingRad(headingDeg),
    trackHdgRad: compassDegToHeadingRad(trackDeg),
    vx: gsFtps * Math.sin(trkRad),
    vy: gsFtps * Math.cos(trkRad),
    vz: Number.isFinite(a.climbFtps) ? a.climbFtps : 0,
    hasSideStep: Boolean(a.sideStep),
    cooldownUntilT: Number.isFinite(a.spacing?.oodaReplanUntilT) ? a.spacing.oodaReplanUntilT : -Infinity,
    prevSeen: prevSeenMap(a),
  };
}

/** Visual acquisition check for `obs` looking at `tgt`: 2D range, forward/side FOV, and optional low-wing occlusion. */
function observePair(obs, tgt, cfg, lowWingBlindSpot) {
  const dist2d = Math.hypot(tgt.x - obs.x, tgt.y - obs.y);
  if (dist2d > cfg.visualRangeFt) return { inRangeFov: false, visible: false };
  const fovDeg = Math.abs(relativeBearingDeg({ x: obs.x, y: obs.y, hdg: obs.noseHdgRad }, tgt));
  if (fovDeg > cfg.maxFovDeg) return { inRangeFov: false, visible: false };
  const occluded = lowWingBlindSpot && isOccludedByLowWing(obs, tgt);
  return { inRangeFov: true, visible: !occluded };
}

/**
 * Applies all four CAR 602.19 right-of-way rules between two breakout aircraft `p` and `q`:
 *  1. Lower has right of way (`|dz| >= higherByFt`): higher aircraft alters right.
 *  2. Overtaking (`HCA < 70°`): trailing aircraft alters right; aircraft ahead holds course.
 *  3. Converging (`70° <= HCA < 150°`): aircraft with the other on its right alters right.
 *  4. Head-on (`HCA >= 150°`): both aircraft alter right.
 * Returns array of `{ actor, other, rule }`.
 */
function car60219Givers(p, q, higherByFt) {
  const nomAlt = (ac) => {
    const b = ac.altBiasCurrentFt;
    return (Number.isFinite(b) && b !== 0) ? ac.alt - b : ac.alt;
  };
  const dz = nomAlt(p) - nomAlt(q);
  if (Math.abs(dz) >= higherByFt) {
    const [hi, lo] = dz > 0 ? [p, q] : [q, p];
    return [{ actor: hi, other: lo, rule: 'CAR 602.19: lower aircraft has right of way' }];
  }
  const hca = headingCrossAngleDeg(p.trackHdgRad, q.trackHdgRad);
  if (Number.isFinite(hca) && hca < 70) {
    const qAheadOfP = Math.abs(relativeBearingDeg({ x: p.x, y: p.y, hdg: p.trackHdgRad }, q)) < 90;
    const pAheadOfQ = Math.abs(relativeBearingDeg({ x: q.x, y: q.y, hdg: q.trackHdgRad }, p)) < 90;
    if (qAheadOfP !== pAheadOfQ) {
      const [trailer, leader] = qAheadOfP ? [p, q] : [q, p];
      return [{ actor: trailer, other: leader, rule: 'CAR 602.19: overtaking aircraft alters right' }];
    }
  }
  if (Number.isFinite(hca) && hca < 150) {
    // relativeBearingDeg is positive to the LEFT (math CCW); negate for compass right-of-track positive.
    const qRelRight = -relativeBearingDeg({ x: p.x, y: p.y, hdg: p.trackHdgRad }, q);
    const pRelRight = -relativeBearingDeg({ x: q.x, y: q.y, hdg: q.trackHdgRad }, p);
    const qOnRightOfP = qRelRight > 0 && qRelRight < 180;
    const pOnRightOfQ = pRelRight > 0 && pRelRight < 180;
    if (qOnRightOfP !== pOnRightOfQ) {
      const [giver, holder] = qOnRightOfP ? [p, q] : [q, p];
      return [{ actor: giver, other: holder, rule: 'CAR 602.19: converging — aircraft on the right has right of way' }];
    }
  }
  return [
    { actor: p, other: q, rule: 'CAR 602.19: head-on — both alter heading right' },
    { actor: q, other: p, rule: 'CAR 602.19: head-on — both alter heading right' },
  ];
}

/**
 * Assesses breakout-area & rejoin-line CAR 602.19 right-of-way conflicts via human Observe -> Orient -> Decide (TR-241 & TR-242).
 *
 * Scoped to pairs where BOTH aircraft are active `FLOWN_ID.BREAKOUT` or on an entry rejoin line south of their fleet's
 * Outer Downwind T-intersection (`2,900–4,600 ft`, est.). Mutates nothing; returns `{ actions, seenById }`:
 *  - `seenById`: `Map<aircraftId, Object>` of pruned, plain `{ [otherId]: firstSeenT }` maps for active breakout/rejoin aircraft.
 *  - `actions`: `Array<{ actorId, otherId, alterRightDeg, holdClearSec, dirDeg, peakFt, outSec, backSec, rule }>`, at most one per aircraft, earliest CPA first.
 */
export function assessBreakoutOoda(aircraft, t, options = {}) {
  const cfg = options.config ? { ...BREAKOUT_OODA, ...options.config } : BREAKOUT_OODA;
  const lowWingBlindSpot = options.lowWingBlindSpot === true;
  const oodaPerception = options.oodaPerception === true;
  const patternOf = typeof options.patternOf === 'function' ? options.patternOf : null;
  const active = [];
  for (const a of aircraft ?? []) {
    if (isActiveBreakout(a, t, cfg, patternOf)) active.push(snapshotBreakout(a));
  }
  active.sort((p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));

  // 1. Observe: build fresh, pruned sighting maps and cache per-ordered-pair visual checks when legacy OODA is active
  //    (or for any Ideal-overridden aircraft without `pilot`).
  const seenById = new Map();
  const obsMatrix = new Map();
  for (const p of active) {
    if (oodaPerception && p.src?.pilot) continue;
    seenById.set(p.id, {});
    obsMatrix.set(p.id, new Map());
  }
  for (let i = 0; i < active.length; i++) {
    const p = active[i];
    if (oodaPerception && p.src?.pilot) continue;
    const pSeen = seenById.get(p.id);
    const pObs = obsMatrix.get(p.id);
    for (let j = 0; j < active.length; j++) {
      if (i === j) continue;
      const q = active[j];
      const vis = observePair(p, q, cfg, lowWingBlindSpot);
      pObs.set(q.id, vis);
      if (vis.visible) {
        const prev = p.prevSeen?.[q.id];
        pSeen[q.id] = Number.isFinite(prev) ? prev : t;
      }
    }
  }

  // 2. Orient & 3. Decide: linear velocity-vector CPA and CAR 602.19 right-of-way rules.
  const candidates = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const p = active[i], q = active[j];
      const cpa = closestApproach(
        { x: p.x, y: p.y, z: p.alt, vx: p.vx, vy: p.vy, vz: p.vz },
        { x: q.x, y: q.y, z: q.alt, vx: q.vx, vy: q.vy, vz: q.vz },
      );
      if (!cpa.closing || !(cpa.tcpaSec > 0)) continue;
      const tCheck = Math.min(cpa.tcpaSec, cfg.lookAheadSec);
      const missLatFt = Math.hypot((q.x + q.vx * tCheck) - (p.x + p.vx * tCheck), (q.y + q.vy * tCheck) - (p.y + p.vy * tCheck));
      const missVertFt = Math.abs((q.alt + q.vz * tCheck) - (p.alt + p.vz * tCheck));
      if (!(missLatFt < cfg.conflictLatFt && missVertFt < cfg.conflictVertFt)) continue;

      const isEmergency = cpa.tcpaSec <= cfg.emergencyCpaSec;
      const givers = car60219Givers(p, q, cfg.higherByFt);
      for (const { actor, other, rule } of givers) {
        if (!isEmergency && t < actor.cooldownUntilT) continue;
        if (isEmergency && t < actor.cooldownUntilT - Math.max(0, cfg.replanCooldownSec - 4)) continue;
        if (oodaPerception && actor.src?.pilot) {
          const aware = isEmergency
            ? isPilotAwareL2(actor.src, other.id, t)
            : isPilotAwareL1(actor.src, other.id, t);
          if (!aware) continue;
        } else {
          const vis = obsMatrix.get(actor.id)?.get(other.id);
          if (!vis?.inRangeFov) continue;
          if (!isEmergency) {
            if (!vis.visible) continue;
            const firstSeenT = seenById.get(actor.id)?.[other.id];
            if (!Number.isFinite(firstSeenT) || (t - firstSeenT) < cfg.decideDelaySec) continue;
          }
        }
        candidates.push({
          tcpaSec: cpa.tcpaSec,
          actorId: actor.id,
          otherId: other.id,
          alterRightDeg: cfg.alterRightDeg,
          holdClearSec: cfg.holdClearSec,
          dirDeg: wrapDeg360(actor.trackDeg + 90),
          peakFt: cfg.offsetFt,
          outSec: cfg.outSec,
          backSec: cfg.backSec,
          rule,
        });
      }
    }
  }

  // Deterministic selection: earliest CPA first, at most one action per aircraft per tick.
  candidates.sort((a, b) => (
    a.tcpaSec - b.tcpaSec
    || (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0)
    || (a.otherId < b.otherId ? -1 : a.otherId > b.otherId ? 1 : 0)
  ));
  const chosen = new Set();
  const actions = [];
  for (const c of candidates) {
    if (chosen.has(c.actorId)) continue;
    chosen.add(c.actorId);
    const { tcpaSec: _tcpa, ...act } = c;
    actions.push(act);
  }
  return { actions, seenById };
}
