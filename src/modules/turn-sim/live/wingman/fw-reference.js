// Fighting wing's reference record and scalar loop-input blender (B08, Spec 7e §7.8, §7.10; TS-233, TS-234, TS-250; the review D1, D5, D21).
// Where it fits: sits between the planners (B05 normal follower writing S25, B06 active technique writing S26, B04 picker
// writing blend weight S23, and B12 guard writing urgency S36) and the control loops (B09 steering, B10 vertical, B11 power,
// B13 lift composer, B14 shaper).
// Exports: makeFwReference, blendFwReferences, stepFwBlendWeight, profileRateC1, heightRateProfile, levelRelOf, chiFromPsi, pullBehindAim, turnInCoastPass, reversalCaptureAim.
// Does not: run any feedback loop, write stick/throttle/speed-brake commands directly, or blend unlike path geometries (D5).
import { DEG, wrapDeg180 as wrapDeg } from '../../../../core/angles.js';
import { turnRateFromBankRadPerSec } from '../../../../core/flight-math.js';
import { stallLimitG } from '../../../../core/t6-performance.js';
import { G_FTPS2 } from '../../../../core/units.js';
import { STEP_SEC } from '../flight.js';
import { ROLL } from '../rates.js';
import { FW_WING } from '../wing-moves.js';
import { add3, sub3, scale3, cross3, unit3, perp3, dot3, len3 } from '../attitude.js';
import { aheadOnTurn } from './perception.js';

const Z = Object.freeze({ x: 0, y: 0, z: 1 });
const REF_PREV = Symbol('fwRefPrev');
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

/** Converts a desired horizontal world heading `psiWant` (rad) into S27a `chiWantedDeg` in the active steering plane. */
export function chiFromPsi(psiWant, seen) {
  const out = seen.planeOut ?? Z;
  const flatL = perp3(seen.lead.v, out);
  const nLIn = len3(flatL) > 1e-6 ? unit3(flatL) : { x: 1, y: 0, z: 0 };
  const uH = { x: Math.cos(psiWant), y: Math.sin(psiWant), z: 0 };
  const flatU = perp3(uH, out);
  const uIn = len3(flatU) > 1e-6 ? unit3(flatU) : uH;
  return Math.atan2(dot3(cross3(nLIn, uIn), out), dot3(nLIn, uIn)) / DEG;
}

/**
 * Horizontal-frame geometry of #2 relative to Lead's ground-track heading, immune to Lead's bank angle (TS-250).
 * Returns { behindFt (+ aft of 3/9), levelLeftFt (+ left of Lead's path), levelSweepDeg (deg behind 3/9), nose, left }.
 */
export function levelRelOf(seen) {
  const v = seen.lead?.v ?? { x: 1, y: 0, z: 0 };
  const horiz = { x: v.x, y: v.y, z: 0 };
  const nose = len3(horiz) > 1e-6 ? unit3(horiz) : unit3(v);
  const left = unit3(cross3(Z, nose));
  if (seen.behindFt != null && seen.crossFt != null) {
    return {
      behindFt: seen.behindFt,
      levelLeftFt: seen.crossFt,
      levelSweepDeg: Math.atan2(seen.behindFt, Math.abs(seen.crossFt)) / DEG,
      nose,
      left,
    };
  }
  const r = sub3(seen.own.p, seen.lead.p);
  const behindFt = -dot3(r, nose);
  const levelLeftFt = dot3(r, left);
  return {
    behindFt,
    levelLeftFt,
    levelSweepDeg: Math.atan2(behindFt, Math.abs(levelLeftFt)) / DEG,
    nose,
    left,
  };
}

/**
 * Geometric course angle (up to ±115° off nLIn) and lag turn-rate feed-forward toward a target point behind and outside
 * Lead's tail in Lead's level frame (TS-250), so tight turn-ins pull #2's velocity decisively behind Lead instead of
 * saturating at 68°-78° off nLIn.
 */
export function pullBehindAim(
  seen,
  turnDir,
  {
    aftFt = FW_WING.miss.pullBehindAftFt ?? 380,
    outFt = FW_WING.miss.pullBehindOutFt ?? 220,
    minPullDeg = 38,
    maxPullDeg = FW_WING.miss.pullBehindDeg ?? 115,
    needPullShare = 0,
  } = {},
) {
  const dir = turnDir >= 0 ? 1 : -1;
  const level = levelRelOf(seen);
  const out = seen?.planeOut ?? Z;
  const flat = (v) => perp3(v, out);
  const fLead = flat(seen?.lead?.v ?? level.nose);
  const nLIn = len3(fLead) > 1e-6 ? unit3(fLead) : level.nose;
  const lagSide = scale3(unit3(cross3(out, nLIn)), -dir);

  const pAim = add3(
    add3(seen.lead.p, scale3(level.nose, -aftFt)),
    scale3(level.left, -dir * outFt),
  );
  const rAim = flat(sub3(pAim, seen.own.p));
  const xFwd = dot3(rAim, nLIn);
  const yLag = dot3(rAim, lagSide);
  const rawLagDeg = yLag >= 0 || xFwd >= 0
    ? Math.atan2(Math.max(0, yLag), xFwd) / DEG
    : maxPullDeg;
  const pullMagDeg = clamp(rawLagDeg, minPullDeg, maxPullDeg);
  const chiWantedDeg = -dir * pullMagDeg;
  const omegaFfRadps = -dir * 0.22 * clamp01(needPullShare);
  return { chiWantedDeg, omegaFfRadps };
}

/**
 * Kinematic roll-through & turn-circle capture clearance check for tight turn-ins into #2 (TS-250, TS-254).
 *  1. Tests whether reversing bank now (rolling smoothly across wings-level into capture bank over effRollSec, then steering
 *     onto Lead's projected turn circle) stays outside kissFloorFt (230-300 ft) and passes behind Lead's 3/9 line by clearBehindFt,
 *     without waiting on dInsideFt (TS-254).
 *  2. Also evaluates minHorizMaxGFt: closest horizontal behind-tail pass if #2 pulls maximum available horizontal lag G away
 *     from Lead's turn right now, cueing miss.js's oblique climbing escape whenever horizontal pull-behind alone passes < 250 ft.
 */
export function turnInCoastPass(
  seen,
  { horizonSec = 4.0, dt = 0.15, rollSec = null, clear3dFt = 505, clearBehindFt = 110, minPassFt = null, minAfterRollFt: minAfterRollOptFt = null } = {},
) {
  if (!seen?.lead || !seen?.own || !seen?.turn) {
    return {
      min3dFt: Infinity,
      minAfterRollFt: Infinity,
      minStraightFt: Infinity,
      minHorizMaxGFt: Infinity,
      behindAtMinFt: Infinity,
      behindAfterRollMinFt: Infinity,
      dInsideFt: 0,
      clearBehind: true,
    };
  }
  const bSeen = seen.leadBankDeg ?? 0;
  const rSeen = seen.leadRollDps ?? 0;
  const rollingIn = bSeen * rSeen > 0 && Math.abs(rSeen) > 8;
  const bProj = rollingIn ? clamp(bSeen + rSeen * 0.9, -76, 76) : bSeen;
  const vLeadMag = Math.max(len3(seen.lead.v), 1);
  let omegaL = seen.turn.omega;
  if (Math.abs(bProj) > Math.abs(bSeen) + 2) {
    // seen.leadBankDeg (perception.js bankOf) is left-wing-down positive, matching +omega.z
    const omegaProjZ = turnRateFromBankRadPerSec(vLeadMag, bProj);
    if (Math.abs(omegaProjZ) > len3(omegaL)) omegaL = { x: 0, y: 0, z: omegaProjZ };
  }

  const level = levelRelOf(seen);
  const turnSign = Math.sign(omegaL.z) || Math.sign(bProj) || -1;
  const inwardFt = turnSign * level.levelLeftFt;
  const vLeadHoriz = Math.max(Math.hypot(seen.lead.v.x, seen.lead.v.y), 100);
  const omegaLzAbs = Math.abs(omegaL.z);
  const radiusProjFt = omegaLzAbs > 1e-4 ? vLeadHoriz / omegaLzAbs : Infinity;
  const dInsideFt = radiusProjFt < 8000
    ? radiusProjFt - Math.hypot(radiusProjFt - inwardFt, level.behindFt)
    : 0;

  // seen.ownBankDeg is left-wing-down positive (matching +turnSign); capture into Lead's turn banks toward +turnSign * 55°
  const bOwn0 = clamp(seen.ownBankDeg ?? 0, -120, 120);
  const bCapture = turnSign * 55;
  const bankToReverseDeg = Math.abs(bOwn0 - bCapture);
  const effRollSec = rollSec ?? clamp(bankToReverseDeg / 150, 0.45, 0.95);
  const maxTurnRadps = (5.2 * G_FTPS2) / Math.max(len3(seen.own.v), 100);

  let pa = seen.lead.p;
  let va = seen.lead.v;
  let pb = seen.own.p;
  let vb = seen.own.v;
  const vOwnMag = Math.max(len3(vb), 1);

  let min3dFt = Infinity;
  let minAfterRollFt = Infinity;
  let minStraightFt = Infinity;
  let behindAtMinFt = Infinity;
  let behindAfterRollMinFt = Infinity;
  let behindAtStraightMinFt = Infinity;

  const behindAlong = (pLead, pWing, vLead) => {
    const vh = Math.hypot(vLead.x, vLead.y);
    if (vh > 1e-6) return -((pWing.x - pLead.x) * vLead.x + (pWing.y - pLead.y) * vLead.y) / vh;
    return -dot3(sub3(pWing, pLead), vLead) / Math.max(len3(vLead), 1e-9);
  };

  for (let t = dt; t <= horizonSec + 1e-9; t += dt) {
    const va2 = add3(va, scale3(cross3(omegaL, va), dt));
    const ka = vLeadMag / Math.max(len3(va2), 1e-9);
    pa = add3(pa, scale3(add3(va, scale3(va2, ka)), dt / 2));
    va = scale3(va2, ka);

    if (t <= effRollSec + 1e-9) {
      const frac = clamp01(t / Math.max(effRollSec, 1e-3));
      const bRollNow = bOwn0 + frac * (bCapture - bOwn0);
      const omRollZ = (0.75 * G_FTPS2 * Math.sin(clamp(bRollNow, -75, 75) * DEG)) / Math.max(vOwnMag, 100);
      const omB = { x: 0, y: 0, z: omRollZ };
      const vb2 = add3(vb, scale3(cross3(omB, vb), dt));
      const kb = vOwnMag / Math.max(len3(vb2), 1e-9);
      pb = add3(pb, scale3(add3(vb, scale3(vb2, kb)), dt / 2));
      vb = scale3(vb2, kb);
    } else {
      const pSpot = add3(pa, scale3(va, 0.75));
      const toSpot = { x: pSpot.x - pb.x, y: pSpot.y - pb.y, z: 0 };
      const vbH = { x: vb.x, y: vb.y, z: 0 };
      let omZ = omegaL.z;
      if (len3(toSpot) > 1 && len3(vbH) > 1) {
        const uOwn = unit3(vbH);
        const uSpot = unit3(toSpot);
        const errRad = Math.atan2(dot3(cross3(uOwn, uSpot), Z), dot3(uOwn, uSpot));
        omZ = clamp(omegaL.z + 1.8 * errRad, -maxTurnRadps, maxTurnRadps);
      }
      const omB = { x: 0, y: 0, z: omZ };
      const vb2 = add3(vb, scale3(cross3(omB, vb), dt));
      const kb = vOwnMag / Math.max(len3(vb2), 1e-9);
      pb = add3(pb, scale3(add3(vb, scale3(vb2, kb)), dt / 2));
      vb = scale3(vb2, kb);
    }

    const d = len3(sub3(pa, pb));
    const beh = behindAlong(pa, pb, va);
    if (d < min3dFt) {
      min3dFt = d;
      behindAtMinFt = beh;
    }
    if (t > effRollSec + 1e-9 && d < minAfterRollFt) minAfterRollFt = d;
    if (t > effRollSec + 1e-9 && beh < behindAfterRollMinFt) behindAfterRollMinFt = beh;

    if (t <= 3.2 + 1e-9) {
      const pStr = add3(seen.own.p, scale3(seen.own.v, t));
      const dStr = len3(sub3(pa, pStr));
      if (dStr < minStraightFt) {
        minStraightFt = dStr;
        behindAtStraightMinFt = behindAlong(pa, pStr, va);
      }
    }
  }

  // Evaluate best max-G horizontal pull-behind pass (r_min,h) accounting for perception + unloaded roll delay before 6 G pull takes hold
  const gMaxLag = Math.min(FW_WING.tacticalMaxG ?? 6, stallLimitG(seen.ownKias ?? 200));
  const gHorizLag = Math.sqrt(Math.max(0, gMaxLag * gMaxLag - 1));
  const vOwnHoriz = Math.max(Math.hypot(seen.own.v.x, seen.own.v.y), 120);
  const omLagTarget = -turnSign * ((gHorizLag * G_FTPS2) / vOwnHoriz);
  const bLagTarget = -turnSign * 78;
  const lagRollSec = clamp(Math.abs(bOwn0 - bLagTarget) / 145, 0.05, 0.75);
  const unloadedCoastSec = 0.35 + 0.6 * lagRollSec;
  const omOwn0 = turnRateFromBankRadPerSec(vOwnHoriz, clamp(bOwn0, -75, 75));
  let paH = { x: seen.lead.p.x, y: seen.lead.p.y, z: 0 };
  let vaH = { x: seen.lead.v.x, y: seen.lead.v.y, z: 0 };
  let pbH = { x: seen.own.p.x, y: seen.own.p.y, z: 0 };
  let vbH = { x: seen.own.v.x, y: seen.own.v.y, z: 0 };
  const vaHMag = Math.max(len3(vaH), 1);
  const vbHMag = Math.max(len3(vbH), 1);
  let minHorizMaxGFt = Math.hypot(paH.x - pbH.x, paH.y - pbH.y);
  let prevDH = minHorizMaxGFt;
  for (let t = dt; t <= 3.5 + 1e-9; t += dt) {
    const omLVec = { x: 0, y: 0, z: omegaL.z };
    const vaH2 = add3(vaH, scale3(cross3(omLVec, vaH), dt));
    const kaH = vaHMag / Math.max(len3(vaH2), 1e-9);
    paH = add3(paH, scale3(add3(vaH, scale3(vaH2, kaH)), dt / 2));
    vaH = scale3(vaH2, kaH);

    const lagFrac = t <= unloadedCoastSec ? 0 : clamp01((t - unloadedCoastSec) / Math.max(0.35 * lagRollSec, 0.15));
    const omLagNow = omOwn0 + lagFrac * (omLagTarget - omOwn0);
    const omBVec = { x: 0, y: 0, z: omLagNow };
    const vbH2 = add3(vbH, scale3(cross3(omBVec, vbH), dt));
    const kbH = vbHMag / Math.max(len3(vbH2), 1e-9);
    pbH = add3(pbH, scale3(add3(vbH, scale3(vbH2, kbH)), dt / 2));
    vbH = scale3(vbH2, kbH);

    const dH = Math.hypot(paH.x - pbH.x, paH.y - pbH.y);
    if (dH < minHorizMaxGFt) minHorizMaxGFt = dH;
    else if (t >= 0.8 && dH > prevDH + 0.5) break;
    prevDH = dH;
  }

  const stillRollingHardInto = rollingIn && Math.abs(rSeen) > 18 && Math.abs(bSeen) < 52;
  const reversePassFt = FW_WING.miss.reversePassFt ?? 300;
  const kissFloorFt = minPassFt ?? (clear3dFt >= 490 ? clear3dFt - 35 : reversePassFt);
  const afterRollFloorFt = minAfterRollOptFt ?? (clear3dFt >= 490 ? clear3dFt - 95 : reversePassFt - 10);
  const clearBehind =
    !stillRollingHardInto &&
    min3dFt >= kissFloorFt &&
    minAfterRollFt >= afterRollFloorFt &&
    behindAtMinFt >= clearBehindFt &&
    behindAfterRollMinFt >= Math.min(clearBehindFt, 60);

  return {
    min3dFt,
    minAfterRollFt,
    minStraightFt,
    minHorizMaxGFt,
    behindAtMinFt,
    behindAfterRollMinFt,
    behindAtStraightMinFt,
    dInsideFt,
    clearBehind,
  };
}

/**
 * Active lead-pursuit course and turn-rate feed-forward onto Lead's turn circle during an early reversal (TS-250),
 * bypassing B05's passive waitShare and preventing ±180° wrap to the lag side when chiOwnDeg is 90°-115°.
 */
export function reversalCaptureAim(seen, normalRef, leadSec = 0.9, chiOwnDeg = null, turnDir = null) {
  if (!seen?.lead || !seen?.own || !seen?.turn) {
    return { chiWantedDeg: normalRef.chiWantedDeg, omegaFfRadps: normalRef.omegaFfRadps };
  }
  const out = seen.planeOut ?? Z;
  const flat = (v) => perp3(v, out);
  const fLead = flat(seen.lead.v);
  const nLIn = len3(fLead) > 1e-6 ? unit3(fLead) : unit3(seen.lead.v);
  const effLeadSec = clamp(leadSec + Math.max(0, (seen.slant ?? 650) - 650) / 450, leadSec, 1.8);
  const spot = aheadOnTurn(seen.lead, seen.turn, effLeadSec);
  const r = flat(sub3(spot.p, seen.own.p));
  const uWant = len3(r) > 1 ? unit3(r) : nLIn;
  let chiWantedDeg = Math.atan2(dot3(cross3(nLIn, uWant), out), dot3(nLIn, uWant)) / DEG;
  const omegaFfRadps = dot3(seen.turn.omega, out);
  const dir = turnDir || Math.sign(omegaFfRadps);
  if (chiOwnDeg != null && dir) {
    const rawDiff = wrapDeg(chiWantedDeg - chiOwnDeg);
    if (rawDiff * dir < 0 && -dir * chiOwnDeg > 25) {
      chiWantedDeg = wrapDeg(chiOwnDeg + dir * 145);
    }
  }
  return { chiWantedDeg, omegaFfRadps };
}

/** Linearly interpolates the allowed Δv_ref KIAS band from FW ±powerBandKias (0) to rejoinBandKias (1). */
function speedBandFor(rejoinWeight) {
  const w = clamp01(rejoinWeight);
  const loKt = -FW_WING.powerBandKias + w * (FW_WING.rejoinBandKias[0] + FW_WING.powerBandKias);
  const hiKt = FW_WING.powerBandKias + w * (FW_WING.rejoinBandKias[1] - FW_WING.powerBandKias);
  return [loKt, hiKt];
}

/**
 * Resolves a continuous 0..1 weight from a reference/fields object while preserving backward compatibility when a caller
 * spreads an existing reference (`{ ...normalRef, fullPower: true }`) and overrides only the legacy boolean key.
 */
function resolveWeight(r, weightKey, boolKey) {
  const prev = r?.[REF_PREV];
  const w = r?.[weightKey];
  const b = r?.[boolKey];
  if (prev) {
    if (w !== prev[weightKey]) return clamp01(Number.isFinite(w) ? w : 0);
    if (b !== prev[boolKey]) return b ? 1 : 0;
    return clamp01(Number.isFinite(w) ? w : 0);
  }
  return clamp01(w != null ? (Number.isFinite(w) ? w : 0) : b ? 1 : 0);
}

/**
 * Resolves continuous `brakeNeed` (>= 0) and explicit procedural override `brakeForceOn` (boolean), preserving
 * backward compatibility with legacy `boardsWanted` overrides (`true -> brakeNeed: 1.2`).
 */
function resolveBrake(r) {
  const prev = r?.[REF_PREV];
  if (prev) {
    const needChanged = r.brakeNeed !== prev.brakeNeed;
    const forceChanged = r.brakeForceOn !== prev.brakeForceOn;
    const legacyChanged = r.boardsWanted !== prev.boardsWanted;
    if (needChanged || forceChanged) {
      const raw = Number(r.brakeNeed ?? 0);
      return {
        brakeNeed: Number.isFinite(raw) ? Math.max(0, raw) : 0,
        brakeForceOn: Boolean(r.brakeForceOn),
      };
    }
    if (legacyChanged) {
      return {
        brakeNeed: r.boardsWanted ? 1.2 : 0,
        brakeForceOn: false,
      };
    }
    const raw = Number(r.brakeNeed ?? 0);
    return {
      brakeNeed: Number.isFinite(raw) ? Math.max(0, raw) : 0,
      brakeForceOn: Boolean(r.brakeForceOn),
    };
  }
  const brakeForceOn = Boolean(r?.brakeForceOn);
  const raw = r?.brakeNeed != null ? Number(r.brakeNeed) : r?.boardsWanted ? 1.2 : 0;
  return {
    brakeNeed: Number.isFinite(raw) ? Math.max(0, raw) : 0,
    brakeForceOn,
  };
}

/**
 * Creates a fighting-wing reference record (S25 normal reference from B05, or S26 candidate reference from B06).
 * Carries scalar loop inputs (D1, D5, D21) plus continuous power/energy/brake/roll/climb weights (Step 12.4, Step 12.8:
 * `rejoinWeight`, `fullPowerWeight`, `idleAllowedWeight`, `maxTorquePct`, `brakeNeed`, `brakeForceOn`, `rollMaxDps`,
 * `rollAccelDps2`, `rollOnsetSec`, `climbAuthority`, `targetKias`, `targetKiasWeight`, `wideTurnInWeight`) so B08 blends without steps.
 */
export function makeFwReference(fields = {}) {
  const rejoinWeight = resolveWeight(fields, 'rejoinWeight', 'rejoinSpeed');
  const closePassWeight = clamp01(Math.max(rejoinWeight, fields.closePassWeight ?? 0));
  const [loKt, hiKt] = speedBandFor(rejoinWeight);
  const fullPowerWeight = resolveWeight(fields, 'fullPowerWeight', 'fullPower');
  const idleAllowedWeight = clamp01(fields.idleAllowedWeight ?? 0);
  const maxTorquePct = fields.maxTorquePct != null && Number.isFinite(fields.maxTorquePct)
    ? clamp(fields.maxTorquePct, 0, 100)
    : null;
  const { brakeNeed, brakeForceOn } = resolveBrake(fields);
  const wingsLevelShare = clamp01(fields.wingsLevelShare ?? (fields.holdWingsLevel ? 1 : 0));
  const climbEscapeShare = clamp01(fields.climbEscapeShare ?? 0);
  const climbAuthority = clamp01(fields.climbAuthority ?? 0);
  const rollMaxDps = fields.rollMaxDps != null && Number.isFinite(fields.rollMaxDps) && fields.rollMaxDps > 0
    ? fields.rollMaxDps
    : null;
  const rollAccelDps2 = fields.rollAccelDps2 != null && Number.isFinite(fields.rollAccelDps2) && fields.rollAccelDps2 > 0
    ? fields.rollAccelDps2
    : null;
  const rollOnsetSec = fields.rollOnsetSec != null && Number.isFinite(fields.rollOnsetSec) && fields.rollOnsetSec >= 0
    ? fields.rollOnsetSec
    : null;
  const targetKias = fields.targetKias != null && Number.isFinite(fields.targetKias) && fields.targetKias > 0
    ? fields.targetKias
    : null;
  const targetKiasWeight = targetKias != null ? clamp01(fields.targetKiasWeight ?? 1) : 0;
  const wideTurnInWeight = clamp01(fields.wideTurnInWeight ?? 0);
  const isEvasiveRef =
    fields.aimKind === 'passClear' ||
    fields.aimKind === 'lagAbeam' ||
    fields.aimKind === 'behind39' ||
    fields.pitchOwner === 'passClear' ||
    fields.pitchOwner === 'lagAbeam' ||
    fields.pitchOwner === 'behind39';
  const evasiveWeight = clamp01(
    fields.evasiveWeight ?? (isEvasiveRef || climbEscapeShare > 0.1 ? fullPowerWeight : 0),
  );
  const rejoinSpeed = rejoinWeight > 0.5;
  const fullPower = fullPowerWeight >= 0.99;
  const boardsWanted = !(fullPowerWeight >= 0.5) && (brakeForceOn || brakeNeed >= 1);
  return {
    pathKind: fields.pathKind === 'aim' ? 'aim' : 'line', // 'line' | 'aim' (concentric 'circle' retired, TS-238/TS-245)
    side: fields.side ?? -1,
    chiMaxOutDeg: fields.chiMaxOutDeg ?? FW_WING.chiMaxOutDeg,
    chiMaxInDeg: fields.chiMaxInDeg ?? FW_WING.chiMaxInDeg,
    keDegPerFt: fields.keDegPerFt ?? FW_WING.keDegPerFt,
    chiWantedDeg: fields.chiWantedDeg ?? 0, // S27a: approach angle already capped before blending
    omegaFfRadps: fields.omegaFfRadps ?? 0, // S27b: path turn-rate feed-forward (rad/s)
    heightTargetFt: fields.heightTargetFt ?? FW_WING.stackFt, // S27c: h_T against Lead (+ above, ft)
    heightRateTargetFtps: fields.heightRateTargetFtps ?? 0, // S27c: h_T_dot profile rate (ft/s, D1)
    speedOffsetKt: clamp(fields.speedOffsetKt ?? 0, loKt, hiKt), // S27g: Δv_ref (±15 kt in FW, smoothly widened to [-20,+30] kt by rejoinWeight, TS-247)
    targetKias, // optional absolute indicated speed target (e.g. 220 KIAS in LAB recovery/lead hold; TS-262) or null
    targetKiasWeight, // continuous 0..1 weight for targetKias over leadKias + speedOffsetKt
    rejoinWeight, // continuous 0..1 rejoin speed-band and torque-floor weight (Step 12.4)
    wideTurnInWeight, // continuous 0..1 wide-abeam turn-in radial-closure gating weight (Step 12.8, TS-263)
    closePassWeight, // continuous 0..1 close-pass weight fading the 500 ft bubble smoothly while 33.4 ft collision barrier stays on (Step 12.7)
    evasiveWeight, // continuous 0..1 active turn-in escape power-protection weight for Option A guard ceiling (Step 12.7)
    rejoinSpeed, // derived read-only convenience (rejoinWeight > 0.5)
    holdWingsLevel: Boolean(fields.holdWingsLevel || wingsLevelShare >= 0.99), // TS-243: lock 0° bank on SARJ bid-out cut
    wingsLevelShare, // TS-254: continuous 0..1 wings-level lock share (C1)
    climbEscapeShare, // TS-254: continuous 0..1 oblique climbing escape share (C1)
    climbAuthority, // TS-262: continuous 0..1 planned upright zoom-climb authority (distinct from overbankShare & climbEscapeShare)
    energyIntent: clamp(fields.energyIntent ?? 0, -1, 1), // S27d: -1 (bleed) .. 0 (keep) .. +1 (gain)
    urgency: clamp01(fields.urgency ?? 0), // S27e: 0..1
    capChangeG: fields.capChangeG ?? 0, // S27f: G cap adjustment
    torquePct: fields.torquePct ?? null, // S26 -> B11: explicit torque setting (e.g. T8 30% TQ fallback, TS-241) or null
    torqueWeight: fields.torquePct != null ? clamp01(fields.torqueWeight ?? 1) : 0,
    fullPowerWeight, // continuous 0..1 MAX-power weight (Step 12.4, replaces discrete 0.2/0.8 fullPower switch)
    fullPower, // derived read-only convenience (fullPowerWeight >= 0.99)
    idleAllowedWeight, // continuous 0..1 weight allowing torque floor to slide smoothly to 0% idle (overshootBreak; Step 12.4)
    maxTorquePct, // optional continuous upper torque cap (%, e.g. 60% in overshootBreak) or null (Step 12.4)
    brakeNeed, // continuous >= 0 normalized speed-brake need for the unified brake arbiter (Step 12.4)
    brakeForceOn, // explicit procedural speed-brake override for moving-out / overshootBreak only (Step 12.4)
    boardsWanted, // derived read-only convenience (brakeForceOn || brakeNeed >= 1, suppressed when fullPowerWeight >= 0.5)
    maxTurnG: fields.maxTurnG ?? null, // optional horizontal turn G cap override or null
    rollMaxDps, // optional continuous roll-rate cap (°/s, e.g. 90°/s in LAB turns; TS-262) or null
    rollAccelDps2, // optional continuous roll-acceleration cap (°/s²; TS-262) or null
    rollOnsetSec, // optional continuous roll-onset build time (s; TS-262) or null
    // The trace's labels: the aim's kind and who owns the pitch.
    aimKind: fields.aimKind ?? 'swept',
    pitchOwner: fields.pitchOwner ?? 'stack',
    [REF_PREV]: { rejoinWeight, rejoinSpeed, fullPowerWeight, fullPower, brakeNeed, brakeForceOn, boardsWanted },
  };
}

/**
 * C1-smooth linear-to-square-root stopping profile (TS-254, B1):
 *   v_prof(e; a_eff, k_p, v_max) = clamp((2 * a_eff * e) / (sqrt(v0^2 + 2 * a_eff * |e|) + v0), -v_max, +v_max)
 * with v0 = a_eff / k_p, matching exact small-signal slope k_p * e through 0 (zero deadband) and exact
 * sign(e) * sqrt(2 * a_eff * |e|) kinematic flare far out.
 */
export function profileRateC1(err, acc, kP, maxRate) {
  const aEff = Math.max(0, acc ?? 0);
  if (aEff <= 1e-9 || (maxRate ?? 0) <= 0) return 0;
  const v0 = aEff / Math.max(kP ?? 1, 1e-6);
  const raw = (2 * aEff * err) / (Math.sqrt(v0 * v0 + 2 * aEff * Math.abs(err)) + v0);
  return clamp(raw, -maxRate, maxRate);
}

/**
 * A technique's planned height rate ḣ_T (S27c, ft/s, + up) toward its height target errFt away (+ above him), using the
 * C1 linear-to-sqrt profile with a_eff = share^2 * accFtps2 and small-signal slope k_p = vertGPerFt / vertGPerFtps (TS-254).
 */
export function heightRateProfile(errFt, accFtps2, maxRateFtps, share = 1) {
  const s = Math.max(0, share ?? 1);
  const aEff = s * s * Math.max(0, accFtps2 ?? 0);
  const kP = FW_WING.vertGPerFt / Math.max(FW_WING.vertGPerFtps, 1e-6);
  return profileRateC1(errFt, aEff, kP, maxRateFtps);
}

/**
 * Slides the path and height blend weights (S23, 0..1) toward targetWeight (0 or 1) at the rates required by the review's M6 rule
 * (path >= 6 s for steering crossover 0.52 rad/s; height >= 4.3 s for vertical crossover 0.68 rad/s, or 15 s return to stack).
 */
export function stepFwBlendWeight(prev, targetWeight, dt = STEP_SEC, { pathSec = FW_WING.picker.pathBlendSec, heightSec = FW_WING.picker.heightBlendSec, returnHeightSec = FW_WING.stackReturnSec } = {}) {
  const p0 = typeof prev === 'object' && prev !== null ? (prev.path ?? 0) : clamp01(prev);
  const h0 = typeof prev === 'object' && prev !== null ? (prev.height ?? p0) : p0;
  const tgt = clamp01(targetWeight);
  const pRate = 1 / Math.max(pathSec, 1e-6);
  const hSec = tgt < h0 ? returnHeightSec : heightSec;
  const hRate = 1 / Math.max(hSec, 1e-6);
  return {
    path: clamp01(p0 + clamp(tgt - p0, -pRate * dt, pRate * dt)),
    height: clamp01(h0 + clamp(tgt - h0, -hRate * dt, hRate * dt)),
  };
}

/**
 * Blends the normal reference (S25) and optional technique reference (S26) by blend weight w (S23, scalar 0..1 or
 * { path, height }) at the scalar loop-input level (D5, TS-254, Step 12.4, Step 12.8), merging technique urgency with
 * guard urgency (S36) by Math.max and interpolating `rejoinWeight`, `fullPowerWeight`, `idleAllowedWeight`,
 * `maxTorquePct`, `brakeNeed`, `rollMaxDps`, `rollAccelDps2`, `rollOnsetSec`, `climbAuthority`, `targetKias`, and
 * `wideTurnInWeight` continuously with zero discrete weight-threshold steps.
 */
export function blendFwReferences(normalRef, techRef = null, weight = 0, guardUrgency = 0) {
  const wPath = techRef ? (typeof weight === 'object' && weight !== null ? clamp01(weight.path) : clamp01(weight)) : 0;
  const wHeight = techRef ? (typeof weight === 'object' && weight !== null ? clamp01(weight.height ?? wPath) : wPath) : 0;
  const n = normalRef;
  const t = techRef ?? n;

  const chiWantedDeg = wPath > 0
    ? wrapDeg(n.chiWantedDeg + wPath * wrapDeg(t.chiWantedDeg - n.chiWantedDeg))
    : n.chiWantedDeg;
  const omegaFfRadps = n.omegaFfRadps + wPath * (t.omegaFfRadps - n.omegaFfRadps);
  const heightTargetFt = n.heightTargetFt + wHeight * (t.heightTargetFt - n.heightTargetFt);
  const heightRateTargetFtps = n.heightRateTargetFtps + wHeight * (t.heightRateTargetFtps - n.heightRateTargetFtps);

  const nRj = resolveWeight(n, 'rejoinWeight', 'rejoinSpeed');
  const tRj = resolveWeight(t, 'rejoinWeight', 'rejoinSpeed');
  const rejoinWeight = clamp01(nRj + wPath * (tRj - nRj));
  const [loKt, hiKt] = speedBandFor(rejoinWeight);
  const speedOffsetKt = clamp(
    n.speedOffsetKt + wPath * (t.speedOffsetKt - n.speedOffsetKt),
    loKt,
    hiKt,
  );
  const energyIntent = clamp(n.energyIntent + wPath * (t.energyIntent - n.energyIntent), -1, 1);
  const techUrgency = n.urgency + wPath * (t.urgency - n.urgency);
  const urgency = clamp01(Math.max(techUrgency, guardUrgency ?? 0));
  const capChangeG = n.capChangeG + wPath * (t.capChangeG - n.capChangeG);

  const nWl = n.wingsLevelShare ?? (n.holdWingsLevel ? 1 : 0);
  const tWl = t.wingsLevelShare ?? (t.holdWingsLevel ? 1 : 0);
  const wingsLevelShare = clamp01(nWl + wPath * (tWl - nWl));
  const nClimb = n.climbEscapeShare ?? 0;
  const tClimb = t.climbEscapeShare ?? 0;
  const climbEscapeShare = clamp01(nClimb + wHeight * (tClimb - nClimb));
  const nClimbAuth = clamp01(n.climbAuthority ?? 0);
  const tClimbAuth = clamp01(t.climbAuthority ?? 0);
  const climbAuthority = clamp01(nClimbAuth + wHeight * (tClimbAuth - nClimbAuth));

  const hasExplicitTurnCap = (t.maxTurnG != null && wPath > 1e-6) || (n.maxTurnG != null && wPath < 1 - 1e-6);
  const defaultTurnCap = (r, isTech) =>
    r.pathKind === 'line' && Math.abs(r.omegaFfRadps ?? 0) < 1e-4
      ? (isTech ? FW_WING.lineTechTurnG : FW_WING.levelTurnG)
      : (FW_WING.tacticalMaxG ?? 6);
  const nTurnCap = n.maxTurnG ?? defaultTurnCap(n, false);
  const tTurnCap = t.maxTurnG ?? defaultTurnCap(t, true);
  const maxTurnG = hasExplicitTurnCap ? nTurnCap + wPath * (tTurnCap - nTurnCap) : null;

  const hasRollMax = (t.rollMaxDps != null && wPath > 1e-6) || (n.rollMaxDps != null && wPath < 1 - 1e-6);
  const defaultRollDps = FW_WING.rollDps;
  const rollMaxDps = hasRollMax
    ? (n.rollMaxDps ?? defaultRollDps) + wPath * ((t.rollMaxDps ?? defaultRollDps) - (n.rollMaxDps ?? defaultRollDps))
    : null;

  const hasRollAccel = (t.rollAccelDps2 != null && wPath > 1e-6) || (n.rollAccelDps2 != null && wPath < 1 - 1e-6);
  const defaultRollAccel = ROLL.maxAccelDps2 ?? 720;
  const rollAccelDps2 = hasRollAccel
    ? (n.rollAccelDps2 ?? defaultRollAccel) + wPath * ((t.rollAccelDps2 ?? defaultRollAccel) - (n.rollAccelDps2 ?? defaultRollAccel))
    : null;

  const hasRollOnset = (t.rollOnsetSec != null && wPath > 1e-6) || (n.rollOnsetSec != null && wPath < 1 - 1e-6);
  const defaultRollOnset = FW_WING.picker.rollOnsetSec ?? 0.12;
  const rollOnsetSec = hasRollOnset
    ? Math.max(0, (n.rollOnsetSec ?? defaultRollOnset) + wPath * ((t.rollOnsetSec ?? defaultRollOnset) - (n.rollOnsetSec ?? defaultRollOnset)))
    : null;

  let targetKias = null;
  let targetKiasWeight = 0;
  if (t.targetKias != null && n.targetKias != null) {
    const wn = (1 - wPath) * clamp01(n.targetKiasWeight ?? 1);
    const wt = wPath * clamp01(t.targetKiasWeight ?? 1);
    targetKiasWeight = clamp01(wn + wt);
    targetKias = targetKiasWeight > 1e-9
      ? (wn * n.targetKias + wt * t.targetKias) / targetKiasWeight
      : n.targetKias + wPath * (t.targetKias - n.targetKias);
  } else if (t.targetKias != null && wPath > 1e-6) {
    targetKias = t.targetKias;
    targetKiasWeight = clamp01(wPath * (t.targetKiasWeight ?? 1));
  } else if (n.targetKias != null && wPath < 1 - 1e-6) {
    targetKias = n.targetKias;
    targetKiasWeight = clamp01((1 - wPath) * (n.targetKiasWeight ?? 1));
  }

  let torquePct = null;
  let torqueWeight = 0;
  if (t.torquePct != null && n.torquePct != null) {
    torquePct = n.torquePct + wPath * (t.torquePct - n.torquePct);
    torqueWeight = clamp01((1 - wPath) * (n.torqueWeight ?? 1) + wPath * (t.torqueWeight ?? 1));
  } else if (t.torquePct != null && wPath > 1e-6) {
    torquePct = t.torquePct;
    torqueWeight = wPath * (t.torqueWeight ?? 1);
  } else if (n.torquePct != null && wPath < 1 - 1e-6) {
    torquePct = n.torquePct;
    torqueWeight = (1 - wPath) * (n.torqueWeight ?? 1);
  }

  const nFp = resolveWeight(n, 'fullPowerWeight', 'fullPower');
  const tFp = resolveWeight(t, 'fullPowerWeight', 'fullPower');
  const fullPowerWeight = clamp01(nFp + wPath * (tFp - nFp));

  const nIdle = clamp01(n.idleAllowedWeight ?? 0);
  const tIdle = clamp01(t.idleAllowedWeight ?? 0);
  const idleAllowedWeight = clamp01(nIdle + wPath * (tIdle - nIdle));

  const hasMaxTorque = (t.maxTorquePct != null && wPath > 1e-6) || (n.maxTorquePct != null && wPath < 1 - 1e-6);
  const maxTorquePct = hasMaxTorque
    ? clamp((n.maxTorquePct ?? 100) + wPath * ((t.maxTorquePct ?? 100) - (n.maxTorquePct ?? 100)), 0, 100)
    : null;

  const nBrk = resolveBrake(n);
  const tBrk = resolveBrake(t);
  const suppressBoards = fullPowerWeight >= 0.5 && !(idleAllowedWeight > 1e-6);
  const brakeNeed = suppressBoards ? 0 : Math.max(0, nBrk.brakeNeed + wPath * (tBrk.brakeNeed - nBrk.brakeNeed));
  const brakeForceOn = !suppressBoards && Boolean((wPath > 0 && tBrk.brakeForceOn) || (wPath < 1 && nBrk.brakeForceOn));

  const nCp = clamp01(Math.max(nRj, n.closePassWeight ?? 0));
  const tCp = clamp01(Math.max(tRj, t.closePassWeight ?? 0));
  const closePassWeight = clamp01(Math.max(rejoinWeight, nCp + wPath * (tCp - nCp)));

  const nEv = clamp01(n.evasiveWeight ?? 0);
  const tEv = clamp01(t.evasiveWeight ?? 0);
  const evasiveWeight = clamp01(nEv + wPath * (tEv - nEv));

  const nWide = clamp01(n.wideTurnInWeight ?? 0);
  const tWide = clamp01(t.wideTurnInWeight ?? 0);
  const wideTurnInWeight = clamp01(nWide + wPath * (tWide - nWide));

  const pick = wPath >= 0.5 ? t : n;
  const rejoinSpeed = rejoinWeight > 0.5;
  const fullPower = fullPowerWeight >= 0.99;
  const boardsWanted = brakeForceOn || brakeNeed >= 1;
  return {
    pathKind: pick.pathKind,
    chiWantedDeg,
    omegaFfRadps,
    heightTargetFt,
    heightRateTargetFtps,
    speedOffsetKt,
    targetKias,
    targetKiasWeight,
    rejoinWeight,
    wideTurnInWeight,
    closePassWeight,
    evasiveWeight,
    rejoinSpeed,
    holdWingsLevel: wingsLevelShare >= 0.99,
    wingsLevelShare,
    climbEscapeShare,
    climbAuthority,
    energyIntent,
    urgency,
    capChangeG,
    torquePct,
    torqueWeight,
    fullPowerWeight,
    fullPower,
    idleAllowedWeight,
    maxTorquePct,
    brakeNeed,
    brakeForceOn,
    boardsWanted,
    maxTurnG,
    rollMaxDps,
    rollAccelDps2,
    rollOnsetSec,
    weight: { path: wPath, height: wHeight },
    aimKind: pick.aimKind,
    pitchOwner: wHeight >= 0.5 ? t.pitchOwner : n.pitchOwner,
    [REF_PREV]: { rejoinWeight, rejoinSpeed, fullPowerWeight, fullPower, brakeNeed, brakeForceOn, boardsWanted },
  };
}
