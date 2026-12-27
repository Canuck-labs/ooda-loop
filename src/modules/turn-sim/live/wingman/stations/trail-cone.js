// Fighting-wing trail-cone station generator (B05 normal follower + B07 range loop; Spec 7e §7.6-7.8; TS-233, TS-238,
// TS-244, TS-245, TS-253, TS-254, TS-262; the review D10, D21, D24).
// Where it fits: plugged into fighting-wing.js stepFwWingman when stationMode === 'fw' (the default tactical mode),
// producing the range-loop closure/speed offset (arcLoop: S28, S29, S29b, S30, S27g) and normal reference (S25) that
// feed B04/B08/B09/B10/B11/B12/B13/B14.
// Exports: runArcLoop, pursuitAim, rotateInPlane, buildTrailConeReference, trailConeStation.
// Does not: step the point mass, run steering/vertical/power loops, poll techniques (supervisor.js), or run the
// separation guard (separation.js). Numbers: wing-moves.js FW_WING.
//
// Frames and signs as perception.js and fighting-wing.js: feet, seconds, degrees, G; x east, y north, z up;
// side +1 left of Lead, -1 right; heightFt + above Lead; pursuit tauSec + lead ahead of Lead, - lag behind Lead.
import { DEG } from '../../../../../core/angles.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../../core/units.js';
import { tasToIasKt } from '../../../../../core/t6-performance.js';
import { STEP_SEC } from '../../flight.js';
import { FW_WING } from '../../wing-moves.js';
import { add3, sub3, scale3, cross3, unit3, perp3, dot3, len3 } from '../../attitude.js';
import { aheadOnTurn, rotate3 } from '../perception.js';
import { makeFwReference, heightRateProfile } from '../fw-reference.js';
import { effectiveAxisBias } from '../pilot-bias.js';

const W = FW_WING;
const Z = Object.freeze({ x: 0, y: 0, z: 1 });
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
/** His wings-level place: the pair's (625 ft at 45°, 50 ft low), or his own when he has one (the four's, four-live.js; TS-54, TS-208). */
const homeOf = (w) => w.home ?? W;
const defaultProbeAt = (w, at) => (w?.probe && w.probe.at === at ? w.probe.fn(w.t) : 0);

/**
 * B07 Range Loop (Spec 7e §7.7; TS-238, TS-245, TS-253; the review D10, D21; S28, S29, S29b, S30, S27g):
 *  - Wings level (wTurn -> 0): holds the 625 ft, 45° swept station (or active customStation 3D spot, TS-253) via
 *    wanted closure S29 -> speed offset Δv_ref S27g (clipped to ±15 kt).
 *  - In a turn (wTurn > 0): pursuit geometry (tauSec up to ±1.5 s in pursuitAim) owns overtake inside normal cone range
 *    (TS-245), so positive overtake speedOffsetKt ramps in past turnPowerStretchStartFt (750 -> 880 ft), while
 *    negative speedOffsetKt eases power back when compressed inside arcTargetFt (650 ft).
 */
export function runArcLoop(w, seen, job, V, omegaL, now, cone, arc, probeAt = defaultProbeAt) {
  const bias = w.pilotBias?.active ? effectiveAxisBias(w.pilotBias) : null;
  const lateScale = bias && bias.timingSec > 0 && job.phase === 'entry'
    ? smoothstep(((job.entrySec ?? 0) - bias.timingSec) / 0.4)
    : 1;
  const wTurn = lateScale * clamp01((job.weights?.entry ?? 0) + (job.weights?.turning ?? 0));
  const cs = !job.turning && w.customStation?.active ? w.customStation : null;
  const backFt = cs
    ? cs.aftFt
    : homeOf(w).sweptFt * Math.sin(homeOf(w).sweptDeg * DEG) - (bias ? bias.foreFt : 0);
  const outFt = cs
    ? cs.outFt
    : bias
      ? Math.max(W.bias.minSpacingFt, homeOf(w).sweptFt * Math.cos(homeOf(w).sweptDeg * DEG) + bias.spacingFt)
      : homeOf(w).sweptFt * Math.cos(homeOf(w).sweptDeg * DEG);
  const placeSide = cs ? cs.side : job.sideBlend;
  const place = add3(add3(now.leadNow, scale3(cone.nose, -backFt)), scale3(cone.left, placeSide * outFt));
  const behindLevelFt = dot3(sub3(place, now.ownP), cone.nose);

  const probeKind = w.probe && probeAt(w, w.probe.at) !== 0 ? w.probe.at : null;
  const nL = scale3(now.leadV, 1 / Math.max(len3(now.leadV), 1));
  const behindFt = -dot3(sub3(now.ownP, now.leadNow), nL);
  const arcTargetFt = bias ? Math.max(W.bias.fwMinArcFt, W.arcTargetFt + bias.spacingFt) : W.arcTargetFt;
  const eArcTurn = seen.slant * Math.tanh(behindFt / W.pursuitWingLineFt) - arcTargetFt;
  const stretchShare =
    seen.slant > W.turnPowerStretchStartFt
      ? clamp01((seen.slant - W.turnPowerStretchStartFt) / Math.max(W.turnPowerStretchFullFt - W.turnPowerStretchStartFt, 1))
      : 0;
  // C1-smooth closure ramp (0..6 ft/s, estimate) eliminates 10 Hz torque chatter around 0 ft/s closure in steady turns (TS-234, TS-254).
  const compressTerm = smoothstep(seen.closure / 6) * Math.min(0, eArcTurn);
  const eTurnSpeed = stretchShare * Math.max(0, eArcTurn) + compressTerm;
  const eRangeRaw = (1 - wTurn) * behindLevelFt + wTurn * eTurnSpeed;
  const eRange = probeKind ? (w.preProbeERange ?? eRangeRaw) : eRangeRaw;
  const [nearLo, nearHi] = W.arcNearBandFt;
  const bandFrac = clamp01((Math.abs(eRange) - nearLo) / Math.max(nearHi - nearLo, 1));
  const lim = W.arcNearFtps + bandFrac * (W.arcFarFtps - W.arcNearFtps);
  const effAimSec = cs && !cs.holdInPlace ? 6.0 : W.aimSec;
  const cWant0 = clamp(eRange / effAimSec, -lim, lim);
  const cWant = w.probe ? cWant0 + probeAt(w, 'cWant') : cWant0; // S29

  const vLead = Math.max(len3(now.leadV), 1);
  const dss = 0; // S28 (circle offset retired, TS-245)
  const offFt = 0; // S30 (circle offset retired, TS-245)
  const cActual = (1 - wTurn) * arc.linClosing + wTurn * arc.closing;

  const unmetClosureFtps = probeKind ? 0 : cWant; // S29b
  const wantTas = vLead + clamp(unmetClosureFtps, -W.aimMaxFtps, W.aimMaxFtps);
  const speedOffsetRaw = clamp(tasToIasKt(wantTas / KT_TO_FTPS, seen.lead.p.z) - seen.leadKias, -W.powerBandKias, W.powerBandKias);
  const speedOffsetKt = probeKind ? (w.preProbeSpeedOffsetKt ?? 0) : speedOffsetRaw; // S27g

  const terms = {
    dssFt: 0,
    ffFt: 0,
    kcFt: 0,
    wantFt: 0,
    unmetFtps: unmetClosureFtps,
    limit: Math.abs(eRange / effAimSec) > lim ? 'closure' : null,
  };

  return {
    eRange,
    cWant,
    cActual,
    dss,
    offFt,
    unmetClosureFtps,
    speedOffsetKt,
    place,
    terms,
  };
}

/** A level-plane unit vector turned by ang (rad, + left) about the plane's normal (perception.js rotate3). */
export function rotateInPlane(u, ang, out) {
  return unit3(rotate3(u, out, ang));
}

/**
 * B05 in a turn: pursuit on Lead (TS-238, TS-245, TS-254; replaces steering round Lead's circle). He points at a spot on
 * Lead's path: Lead himself for pure, up to pursuitMaxSec (1.5 s, about 500 ft) of Lead's travel ahead of him for lead or
 * behind him for lag, carried round Lead's seen turn (perception.js aheadOnTurn).
 *  - Bounds opening-closure cancellation on tight (< 650 ft) away-turns so #2 holds smooth lag pursuit instead of pulling lead,
 *    and sustains chord-cut lead pursuit when stretched (> 750 ft) on away-turns.
 *  - Relaxes waitShare inside 680 ft on into-turns so academic 2 G turn-ins from 625 ft immediately check away onto lag pursuit.
 */
export function pursuitAim(w, seen, job, st, V, plane, now) {
  const flat = (vec3) => perp3(vec3, plane.out);
  const vLead = Math.max(len3(now.leadV), 1);
  const bias = w.pilotBias?.active ? effectiveAxisBias(w.pilotBias) : null;
  const arcTargetFt = bias ? Math.max(W.bias.fwMinArcFt, W.arcTargetFt + bias.spacingFt) : W.arcTargetFt;
  const rawRangeErrFt = seen.slant - arcTargetFt;
  const awayTurn = Boolean(job.turning && !job.into);
  const closureLeadFt =
    awayTurn && rawRangeErrFt < 0 && seen.closure < 0
      ? Math.max(W.pursuitClosureSec * seen.closure, 0.35 * rawRangeErrFt)
      : awayTurn && seen.slant > W.stretchedFt && seen.closure > 0
        ? 0.45 * W.pursuitClosureSec * seen.closure
        : W.pursuitClosureSec * seen.closure;
  const eRangeFt = rawRangeErrFt - closureLeadFt;
  const behindFt = Math.max(0, -dot3(sub3(now.ownP, now.leadNow), scale3(now.leadV, 1 / vLead)));
  const lagMaxSec = Math.min(W.pursuitMaxSec, (W.pursuitLagShare * behindFt) / vLead);
  const tauWant = Math.max(W.pursuitMaxSec * Math.tanh(eRangeFt / W.pursuitRangeScaleFt), -lagMaxSec);
  const tauPrev = w.pursuitTauSec ?? tauWant;
  const tauSec = tauPrev + clamp(tauWant - tauPrev, -W.pursuitTauRate * STEP_SEC, W.pursuitTauRate * STEP_SEC);
  const spot = aheadOnTurn({ p: now.leadNow, v: now.leadV }, seen.turn, tauSec);

  const r3 = sub3(spot.p, now.ownP);
  const r = flat(r3);
  if (len3(r) < 1) return null;
  const lineSq = Math.max(dot3(r3, r3), W.pursuitMinLineFt ** 2);
  // Instantaneous LOS rotation rate avoids advancing vSpot(T) while freezing ownV (which caused a 1.2 s bank/G limit cycle in steady turns; Step 12.2 A5).
  const rateNow = dot3(cross3(r, flat(sub3(spot.v, now.ownV))), plane.out) / lineSq;
  const ownLeftBankDeg = -(st.bank ?? 0);
  const rollInSec = (omega) => {
    const turnG = (V * Math.abs(omega)) / G_FTPS2;
    const bankNeedDeg = (Math.sign(omega) * Math.atan(turnG)) / DEG;
    const gNeed = Math.hypot(1, turnG);
    const sec = Math.abs(bankNeedDeg - ownLeftBankDeg) / W.rollDps + Math.max(0, gNeed - (st.g ?? 1)) / W.onsetMaxGps;
    return clamp(sec, 0, W.pursuitLookMaxSec);
  };
  const rollIn = rollInSec(rateNow);

  const uOwn = unit3(flat(now.ownV));
  const uLine = unit3(r);
  const offRad = Math.atan2(dot3(cross3(uOwn, uLine), plane.out), dot3(uOwn, uLine));
  const ownRateRadps = dot3(cross3(now.ownV, st.accPerp ?? Z), plane.out) / Math.max(dot3(now.ownV, now.ownV), 1);
  // Full early-capture wait authority from tick 1 of turn entry, fading C1-smoothly 1 -> 0 over 1.5 s as entry -> turning (TS-234, TS-238, TS-245).
  const notTurningW = 1 - clamp01(job.weights?.turning ?? 0);
  const canWaitForLine = notTurningW > 1e-6 && job.turning && job.into && Math.abs(offRad) < 55 * DEG && seen.slant >= W.guard.minFt + 180;
  const comingRadps = canWaitForLine ? -Math.sign(offRad) * (rateNow - ownRateRadps) : 0;
  const captureSec = comingRadps > 1e-6 ? Math.abs(offRad) / comingRadps : Infinity;
  const comingShare =
    notTurningW *
    clamp01((comingRadps / DEG) / W.pursuitComingDps) *
    clamp01((Math.abs(offRad) / DEG - W.pursuitWaitOffDeg) / W.pursuitWaitOffDeg);
  const waitShare = comingShare * clamp01((captureSec - rollIn) / W.pursuitCaptureBlendSec);
  const chaseShare = 1 - waitShare;
  const captureUrgency = comingShare - waitShare;
  return {
    u: rotateInPlane(uOwn, chaseShare * offRad, plane.out),
    omegaFfRadps: chaseShare * rateNow + waitShare * ownRateRadps,
    tauSec,
    eRangeFt,
    rollInSec: rollIn,
    captureSec,
    waitShare,
    captureUrgency,
  };
}

/**
 * B05 Normal Follower (Spec 7e §7.6-7.8; TS-233, TS-238, TS-244, TS-245, TS-253, TS-254; writes S25):
 *  - In a turn, pursuit on Lead (pursuitAim); wings level, the swept line (or active customStation 3D spot, or polar arc
 *    >= 500 ft behind Lead's six when swapping sides, TS-244, TS-253).
 *  - Continuous drop-low-inside height term plus prompt Earth-vertical nose-down energy trade and MAX power when stretched
 *    in an away turn (TS-254).
 */
export function buildTrailConeReference(w, seen, job, st, V, u, plane, now, cone, arc, arcLoop, probeAt = defaultProbeAt) {
  const flat = (vec3) => perp3(vec3, plane.out);
  const nLIn = unit3(flat(now.leadV));
  const uIn = len3(flat(u)) > 1e-6 ? unit3(flat(u)) : u;
  const chiOwnDeg = Math.atan2(dot3(cross3(nLIn, uIn), plane.out), dot3(nLIn, uIn)) / DEG;

  const bias = w.pilotBias?.active ? effectiveAxisBias(w.pilotBias) : null;
  const lateScale = bias && bias.timingSec > 0 && job.phase === 'entry'
    ? smoothstep(((job.entrySec ?? 0) - bias.timingSec) / 0.4)
    : 1;
  const cs = !job.turning && w.customStation?.active ? w.customStation : null;
  const outFt = cs
    ? cs.outFt
    : bias
      ? Math.max(W.bias.minSpacingFt, homeOf(w).sweptFt * Math.cos(homeOf(w).sweptDeg * DEG) + bias.spacingFt)
      : homeOf(w).sweptFt * Math.cos(homeOf(w).sweptDeg * DEG);
  const backGoalFt = cs
    ? cs.aftFt
    : homeOf(w).sweptFt * Math.sin(homeOf(w).sweptDeg * DEG) - (bias ? bias.foreFt : 0);
  const relCone = sub3(st.pm, now.leadNow);
  const behindConeFt = -dot3(relCone, cone.nose);
  const yNowFt = dot3(relCone, cone.left);
  const yTargetFt = (cs ? cs.side : job.sideBlend) * outFt + job.side * probeAt(w, 'aimLateral');
  let eLeftFt = yTargetFt - yNowFt;
  let betaDeg;
  let speedOffsetKt = arcLoop.speedOffsetKt;
  let maxTurnG = null;
  const swappingLevel = Boolean(w.sideSwap) && !job.turning;

  if (swappingLevel) {
    const SS = W.sideSwap;
    const yGoalFt = w.sideSwap.side * outFt;
    eLeftFt = yGoalFt - yNowFt;
    const crossingIn = w.sideSwap.side * yNowFt < 0;
    const aftGate = crossingIn ? clamp01((behindConeFt - SS.tightStartBehindFt) / Math.max(SS.minCrossBehindFt - SS.tightStartBehindFt, 1)) : 1;
    betaDeg = aftGate * SS.chiMaxDeg * Math.tanh((SS.keDegPerFt * eLeftFt) / SS.chiMaxDeg);
    const vLead = Math.max(len3(now.leadV), 1);
    const backTargetFt = crossingIn ? Math.max(backGoalFt, SS.minCrossBehindFt) : backGoalFt;
    const eFwdFt = behindConeFt - backTargetFt;
    const cWantFwdFtps = clamp(eFwdFt / SS.rangeSec, -W.aimMaxFtps, W.aimMaxFtps);
    const wantTas = vLead + cWantFwdFtps + SS.keepUpShare * V * (1 - Math.cos(chiOwnDeg * DEG));
    speedOffsetKt = clamp(tasToIasKt(wantTas / KT_TO_FTPS, seen.lead.p.z) - seen.leadKias, -W.powerBandKias, W.powerBandKias);
    maxTurnG = SS.maxTurnG;
  } else if (cs && !cs.holdInPlace) {
    betaDeg = 28 * Math.tanh((0.12 * eLeftFt) / 28);
    maxTurnG = 1.15;
  } else {
    const reentryShare = !job.turning ? smoothstep((Math.abs(eLeftFt) - 200) / 350) : 0;
    const maxLineBetaDeg = !job.turning ? W.lineBetaMaxDeg + reentryShare * (32 - W.lineBetaMaxDeg) : W.chiMaxOutDeg;
    betaDeg = maxLineBetaDeg * Math.tanh((W.keDegPerFt * eLeftFt) / maxLineBetaDeg);
  }
  const betaRad = betaDeg * DEG;
  const uWantLine = unit3(flat(add3(scale3(cone.nose, Math.cos(betaRad)), scale3(cone.left, Math.sin(betaRad)))));

  const wTurn = lateScale * clamp01((job.weights?.entry ?? 0) + (job.weights?.turning ?? 0));
  const aim = wTurn > 0 ? pursuitAim(w, seen, job, st, V, plane, now) : null;
  const uWantTurn = aim?.u ?? uWantLine;
  const tauSec = aim?.tauSec ?? null;

  const uWant = unit3(add3(scale3(uWantLine, 1 - wTurn), scale3(uWantTurn, wTurn)));
  const chiWantedDeg = Math.atan2(dot3(cross3(nLIn, uWant), plane.out), dot3(nLIn, uWant)) / DEG; // S27a
  const omegaFfRadps = wTurn * (aim?.omegaFfRadps ?? 0); // S27b
  const aimKind = swappingLevel
    ? 'sideSwap'
    : cs && !cs.holdInPlace
      ? 'stationMove'
      : !job.turning || tauSec == null
        ? 'swept'
        : tauSec > W.pursuitPureSec
          ? 'lead'
          : tauSec < -W.pursuitPureSec
            ? 'lag'
            : 'pure';

  // Continuous drop-low-inside height term (D24, Spec 7e §7.8) plus prompt Earth-vertical stretched turn-away energy trade (TS-254)
  const awayTurn = Boolean(job.turning && !job.into);
  const deficitKt = Math.max(0, seen.leadKias - st.kias);
  const insideShare = arc.onCircle ? clamp01((arc.dContFt + W.insideShareFt) / W.insideShareSpanFt) : 1;
  const speedDropFt = insideShare * Math.min(W.lowFt, W.lowFtPerKt * Math.max(0, deficitKt - W.lowStartKt));
  const stretchAwayShare = awayTurn && seen.slant > W.stretchDropStartFt ? clamp01((seen.slant - W.stretchDropStartFt) / W.stretchDropSpanFt) : 0;
  const stretchDropFt = stretchAwayShare * W.stretchDropFt;
  const rawDropLowFt = cs ? 0 : wTurn * Math.max(speedDropFt, stretchDropFt);
  const prevDropLowFt = w.dropLowFt ?? 0;
  const fastStretchDrop = awayTurn && stretchDropFt > prevDropLowFt && stretchDropFt >= speedDropFt;
  const dropBlendSec = rawDropLowFt > prevDropLowFt ? (fastStretchDrop ? 1.8 : W.picker.heightBlendSec) : W.stackReturnSec;
  const dropLowFt = cs ? 0 : prevDropLowFt + (rawDropLowFt - prevDropLowFt) * Math.min(1, STEP_SEC / Math.max(dropBlendSec, 1e-6));
  const heightTargetFt = cs ? cs.heightFt : homeOf(w).stackFt + (bias ? bias.heightFt : 0) - dropLowFt;
  const heightRateTargetFtps = cs
    ? heightRateProfile(cs.heightFt - seen.heightFt, 0.35 * G_FTPS2, 48, 0.85)
    : -(dropLowFt - prevDropLowFt) / STEP_SEC;
  const lowCounted = !cs && dropLowFt > W.lowCountedFt;
  const pitchOwner = cs ? 'station' : lowCounted ? 'lowInside' : 'stack';

  // Energy intent from phase & case plus sustained MAX-power catch-up when stretched in an away turn or wings-level reentry (TS-254)
  const entryW = job.weights?.entry ?? 0;
  const baseEntryIntent =
    job.caseLabel === 'stretched-away' || job.caseLabel === 'very-stretched-away' || job.caseLabel === 'stretched-into' || job.caseLabel === 'very-stretched-into'
      ? W.stretchedEntryIntent * entryW
      : job.caseLabel === 'tight-away'
        ? W.tightEntryIntent * entryW
        : 0;
  const levelStretched = !cs && !swappingLevel && !job.turning && seen.slant > 950 && !bias;
  if (levelStretched) speedOffsetKt = W.powerBandKias;
  const stretchAwayIntent = awayTurn ? wTurn * stretchAwayShare : 0;
  const energyIntent = levelStretched
    ? Math.max(baseEntryIntent, smoothstep((seen.slant - 950) / 200))
    : stretchAwayIntent > 0
      ? Math.max(baseEntryIntent, stretchAwayIntent)
      : baseEntryIntent;
  const fullPower = Boolean(
    !cs &&
      st.kias < seen.leadKias + 14 &&
      ((awayTurn && wTurn >= 0.35 && seen.slant > 780) || (levelStretched && seen.slant > 1050)),
  );
  const biasSpeedActive = Boolean(bias && Math.abs(bias.speedKias) > 0.1);
  const targetKias = biasSpeedActive ? Math.max(150, seen.leadKias + bias.speedKias) : null;
  const targetKiasWeight = biasSpeedActive ? 1 : 0;

  const normalRef = makeFwReference({
    pathKind: swappingLevel || Boolean(cs && !cs.holdInPlace) || wTurn >= 0.5 ? 'aim' : 'line',
    side: cs ? cs.side : job.side,
    chiMaxOutDeg: W.chiMaxOutDeg,
    chiMaxInDeg: W.chiMaxInDeg,
    keDegPerFt: W.keDegPerFt,
    chiWantedDeg,
    omegaFfRadps,
    heightTargetFt,
    heightRateTargetFtps,
    speedOffsetKt,
    targetKias,
    targetKiasWeight,
    energyIntent,
    fullPower,
    urgency: swappingLevel ? 0.35 : wTurn * (aim?.captureUrgency ?? 0),
    capChangeG: 0,
    maxTurnG,
    aimKind,
    pitchOwner,
  });

  return {
    normalRef,
    chiOwnDeg,
    eTrackFt: wTurn >= 0.5 ? Math.abs(aim?.eRangeFt ?? 0) : Math.abs(eLeftFt),
    tauSec,
    dropLowFt,
    lowCounted,
  };
}

/**
 * Fighting-wing trail-cone station generator entry point (TS-262): runs B07 (runArcLoop) and B05 (buildTrailConeReference)
 * and returns { arcLoop, normalRef, chiOwnDeg, eTrackFt, dropLowFt, lowCounted, tauSec }.
 */
export function trailConeStation({ w, seen, job, st, V, u, plane, now, cone, arc, probeAt = defaultProbeAt }) {
  const arcLoop = runArcLoop(w, seen, job, V, plane.omegaL, now, cone, arc, probeAt);
  const out = buildTrailConeReference(w, seen, job, st, V, u, plane, now, cone, arc, arcLoop, probeAt);
  return { arcLoop, ...out };
}
