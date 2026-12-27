// Line abreast station generator (B05 normal follower + B07 range loop for stationMode === 'lab'; Step 12.8, TS-262;
// SMM 16.18 paras 49-50, 16.19 para 59, TS-204, TS-208, TS-253).
// Where it fits: plugged into fighting-wing.js stepFwWingman when stationMode === 'lab', producing the range-loop
// summary (arcLoop) and normal reference (S25) that feed B04/B08/B09/B10/B11/B12/B13/B14.
// Exports: lineAbreastStation.
// Does not: fly the 7 LAB tactical turns (techniques/lab-turns.js), step the point mass, run steering/vertical/power
// loops, poll techniques (supervisor.js), or run the separation guard (separation.js). Numbers: wing-moves.js FW_WING.lab,
// bands.js IN_POSITION, judge.js SWEEP_MAX_DEG, tuning.js KIAS_LAB.
//
// Frames and signs as perception.js and fighting-wing.js: feet, seconds, degrees, G; x east, y north, z up;
// side +1 left of Lead, -1 right; heightFt + above Lead.
import { DEG } from '../../../../../core/angles.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../../core/units.js';
import { tasToIasKt } from '../../../../../core/t6-performance.js';
import { IN_POSITION } from '../../bands.js';
import { SWEEP_MAX_DEG } from '../../judge.js';
import { KIAS_LAB } from '../../tuning.js';
import { FW_WING } from '../../wing-moves.js';
import { add3, sub3, scale3, cross3, unit3, perp3, dot3, len3 } from '../../attitude.js';
import { makeFwReference, heightRateProfile } from '../fw-reference.js';
import { effectiveAxisBias } from '../pilot-bias.js';

const W = FW_WING;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** Converts a desired relative TAS delta (ft/s) into an indicated speed offset (KIAS) around Lead's altitude. */
function tasDeltaToKiasOffset(vLeadFtps, deltaFtps, altFt, leadKias) {
  const wantTasKt = Math.max(80, (vLeadFtps + deltaFtps) / KT_TO_FTPS);
  return tasToIasKt(wantTasKt, altFt) - leadKias;
}

/**
 * Computes the LAB vertical hold reference: holds #2's own height inside ±IN_POSITION.labStackFt (±2,000 ft, SMM 16.18
 * para 49) with zero climb/dive chasing, and smoothly returns inside ±(2,000 - heightHoldMarginFt) only if outside.
 */
function labVerticalHold(seen, L) {
  const limitFt = IN_POSITION.labStackFt;
  if (Math.abs(seen.heightFt) <= limitFt) {
    return { heightTargetFt: seen.heightFt, heightRateTargetFtps: 0 };
  }
  const heightTargetFt = Math.sign(seen.heightFt) * (limitFt - L.heightHoldMarginFt);
  const heightRateTargetFtps = heightRateProfile(heightTargetFt - seen.heightFt, 0.25 * G_FTPS2, 30, 0.75);
  return { heightTargetFt, heightRateTargetFtps };
}

/**
 * Line abreast station generator entry point (TS-262):
 *  - Q1 Band-Hold (`labState === 'abeam'` & no active click box): zero wings-level weaving inside [4,000, 6,000] ft
 *    across, [0°, 10°] sweep, ±2,000 ft height; eases back inside the band boundary if outside (<= 10° cuts, ±15 KIAS,
 *    no pursuit); smoothly follows Lead's steady speed (220/210/230 KIAS) or recovers 220 KIAS at <= 80% torque (TS-204).
 *  - Post-`In place 90` `'trail'`: aligns gently behind Lead's 6 o'clock (<= 10° cuts, 0.6 G), holds own height in band,
 *    tracks Lead's steady speed (or recovers 220 KIAS at <= 80% TQ).
 *  - Post-`In place 90` `'lead'`: holds heading parallel to Lead (0° cut), holds own height in band, holds 220 KIAS
 *    (SMM 16.19 para 59) without triggering ahead-of-3/9 alarms.
 *  - Live 3D LAB Click Box (`customStation?.active && customStation.isLab`): simultaneous horizontal & vertical 3D move
 *    (TS-253) to `(fwd, left, alt)` in Lead's level frame.
 *  - Live training-error pilot bias (`w.pilotBias?.active`, TS-264): holds error parallel when Smart OFF / waiting, or
 *    smoothly corrects only ticked Fix-tool axes (lateral, speed/power, vertical) back to nominal slot when fixing.
 * Returns { arcLoop, normalRef, chiOwnDeg, eTrackFt, dropLowFt: 0, lowCounted: false, tauSec: null }.
 */
export function lineAbreastStation({ w, seen, job, st, V, u, plane, now, cone, arc }) {
  const L = W.lab;
  const flat = (vec3) => perp3(vec3, plane.out);
  const nLIn = unit3(flat(now.leadV));
  const uIn = len3(flat(u)) > 1e-6 ? unit3(flat(u)) : u;
  const chiOwnDeg = Math.atan2(dot3(cross3(nLIn, uIn), plane.out), dot3(nLIn, uIn)) / DEG;

  const rel = sub3(now.ownP, now.leadNow);
  const fwdFt = dot3(rel, cone.nose);
  const leftFt = dot3(rel, cone.left);
  const acrossFt = Math.abs(leftFt);
  const ownSide = Math.sign(leftFt) || job.side || -1;
  const vLead = Math.max(len3(now.leadV), 1);
  const altLeadFt = seen.lead.p.z;
  const leadKias = seen.leadKias;
  const leadSteady = !job.turning && Math.abs(seen.leadBankDeg ?? 0) < 5;
  const recovering220 = Boolean(!leadSteady || w.labRecover220);

  const labState = w.labState === 'trail' || w.labState === 'lead' ? w.labState : 'abeam';
  const cs = w.customStation?.active && w.customStation.isLab && !w.labTurn ? w.customStation : null;
  const bias = w.pilotBias?.active ? effectiveAxisBias(w.pilotBias) : null;

  let betaDeg = 0;
  let eLeftFt = 0;
  let eFwdFt = 0;
  let cWant = 0;
  let speedOffsetKt = 0;
  let targetKias = null;
  let targetKiasWeight = 0;
  let maxTorquePct = null;
  let maxTurnG = L.holdTurnG;
  let heightTargetFt = seen.heightFt;
  let heightRateTargetFtps = 0;
  let climbAuthority = 0;
  let urgency = 0;
  let pathKind = 'line';
  let aimKind = 'labHold';
  let pitchOwner = 'labHold';
  let place = now.ownP;

  if (cs) {
    // Live 3D LAB click-box station move (TS-253, TS-262): simultaneous horizontal & vertical capture of (fwd, left, alt).
    eLeftFt = cs.left - leftFt;
    eFwdFt = cs.fwd - fwdFt;
    const maxCut = L.clickMaxCutDeg;
    betaDeg = maxCut * Math.tanh(eLeftFt / 720);
    maxTurnG = L.clickTurnG;
    cWant = clamp(eFwdFt / 5.5, -38, 38);
    const cosChi = Math.max(Math.cos(chiOwnDeg * DEG), 0.75);
    const wantTasFtps = (vLead + cWant) / cosChi;
    const rawOffKt = tasToIasKt(Math.max(80, wantTasFtps / KT_TO_FTPS), altLeadFt) - leadKias;
    const offKt = clamp(rawOffKt, -L.clickSpeedBandKt, L.clickSpeedBandKt);
    speedOffsetKt = clamp(offKt, -W.powerBandKias, W.powerBandKias);
    targetKias = Math.max(120, leadKias + offKt);
    targetKiasWeight = 1;
    heightTargetFt = cs.alt;
    heightRateTargetFtps = heightRateProfile(cs.alt - seen.heightFt, 0.35 * G_FTPS2, 48, 0.85);
    climbAuthority = L.clickClimbAuth;
    urgency = 0.35;
    pathKind = 'aim';
    aimKind = 'labStation';
    pitchOwner = 'station';
    place = add3(add3(now.leadNow, scale3(cone.nose, cs.fwd)), scale3(cone.left, cs.left));
  } else if (bias) {
    // Step 12.9 (TS-264): live training-error pilot bias in LAB ('hold' / 'wait' carries error; 'fix' fixes ticked tools).
    const B = W.bias;
    const baseKias = leadKias;
    const altOwnFt = seen.own.p.z;
    const spacingFt = w.labSpacingFt ?? 5000;
    if (bias.mode === 'fix') {
      const ft = w.labFixTarget;
      if (ft) {
        if (bias.lateralFix) {
          eLeftFt = ft.left - leftFt;
          betaDeg = L.holdMaxCutDeg * Math.tanh(eLeftFt / 600);
        }
        if (bias.speedFix) {
          eFwdFt = ft.fwd - fwdFt;
          cWant = clamp(eFwdFt / 10, -35, 35);
          const offKt = clamp(tasDeltaToKiasOffset(vLead, cWant, altOwnFt, leadKias), -B.labFixSpeedBandKt, B.labFixSpeedBandKt);
          speedOffsetKt = clamp(offKt, -W.powerBandKias, W.powerBandKias);
          targetKias = Math.max(150, baseKias + offKt);
          targetKiasWeight = 1;
          maxTorquePct = null;
        } else {
          targetKias = Math.max(150, baseKias + bias.speedKias);
          targetKiasWeight = 1;
          maxTorquePct = bias.speedKias > 0.5 ? null : L.recoveryTorquePct;
        }
        aimKind = labState === 'lead' ? 'labLead' : labState === 'trail' ? 'labTrail' : 'labHold';
      } else if (labState === 'trail' || labState === 'lead') {
        const wantFwd = labState === 'lead' ? spacingFt : -spacingFt;
        if (bias.lateralFix) {
          eLeftFt = -leftFt;
          betaDeg = L.holdMaxCutDeg * Math.tanh(eLeftFt / 600);
        }
        if (bias.speedFix) {
          eFwdFt = wantFwd - fwdFt;
          cWant = clamp(eFwdFt / 10, -35, 35);
          const offKt = clamp(tasDeltaToKiasOffset(vLead, cWant, altOwnFt, leadKias), -B.labFixSpeedBandKt, B.labFixSpeedBandKt);
          speedOffsetKt = clamp(offKt, -W.powerBandKias, W.powerBandKias);
          targetKias = Math.max(150, baseKias + offKt);
          targetKiasWeight = 1;
          maxTorquePct = null;
        } else {
          targetKias = Math.max(150, baseKias + bias.speedKias);
          targetKiasWeight = 1;
          maxTorquePct = bias.speedKias > 0.5 ? null : L.recoveryTorquePct;
        }
        aimKind = labState === 'lead' ? 'labLead' : 'labTrail';
      } else {
        if (bias.lateralFix) {
          eLeftFt = ownSide * (spacingFt - acrossFt);
          betaDeg = L.holdMaxCutDeg * Math.tanh(eLeftFt / 600);
        }
        if (bias.speedFix) {
          eFwdFt = -fwdFt;
          cWant = clamp(eFwdFt / 10, -35, 35);
          const offKt = clamp(tasDeltaToKiasOffset(vLead, cWant, altOwnFt, leadKias), -B.labFixSpeedBandKt, B.labFixSpeedBandKt);
          speedOffsetKt = clamp(offKt, -W.powerBandKias, W.powerBandKias);
          targetKias = Math.max(150, baseKias + offKt);
          targetKiasWeight = 1;
          maxTorquePct = null;
        } else {
          targetKias = Math.max(150, baseKias + bias.speedKias);
          targetKiasWeight = 1;
          maxTorquePct = bias.speedKias > 0.5 ? null : L.recoveryTorquePct;
        }
      }
      if (bias.verticalFix) {
        heightTargetFt = 0;
        heightRateTargetFtps = heightRateProfile(-seen.heightFt, 0.35 * G_FTPS2, 48, 0.85);
        climbAuthority = B.labFixClimbAuth;
      } else {
        heightTargetFt = seen.heightFt;
        heightRateTargetFtps = 0;
      }
    } else {
      // 'hold' (Smart wingman OFF) or 'wait' (Fix on next manoeuvre): fly parallel holding error & any start speed bias.
      betaDeg = 0;
      heightTargetFt = seen.heightFt;
      heightRateTargetFtps = 0;
      targetKias = Math.max(150, baseKias + bias.speedKias);
      targetKiasWeight = 1;
      maxTorquePct = bias.speedKias > 0.5 ? null : L.recoveryTorquePct;
      aimKind = labState === 'lead' ? 'labLead' : labState === 'trail' ? 'labTrail' : 'labHold';
    }
  } else if (labState === 'lead') {
    // Post-In-place-90 leading (#2 ~5,000 ft ahead of Lead; SMM 16.19 para 59): hold heading parallel, own height in band, 220 KIAS.
    betaDeg = 0;
    const vHold = labVerticalHold(seen, L);
    heightTargetFt = vHold.heightTargetFt;
    heightRateTargetFtps = vHold.heightRateTargetFtps;
    targetKias = KIAS_LAB;
    targetKiasWeight = 1;
    maxTorquePct = L.recoveryTorquePct;
    aimKind = 'labLead';
  } else if (labState === 'trail') {
    // Post-In-place-90 trailing (#2 ~5,000 ft behind Lead; SMM 16.19 para 59): gently align behind Lead's 6 o'clock.
    eLeftFt = -leftFt;
    betaDeg = L.holdMaxCutDeg * Math.tanh(eLeftFt / 600);
    const vHold = labVerticalHold(seen, L);
    heightTargetFt = vHold.heightTargetFt;
    heightRateTargetFtps = vHold.heightRateTargetFtps;
    if (recovering220 && st.kias < KIAS_LAB - 1.5) {
      targetKias = KIAS_LAB;
      targetKiasWeight = 1;
      maxTorquePct = L.recoveryTorquePct;
    }
    aimKind = 'labTrail';
  } else {
    // Q1 Band-Hold (the owner's ruling, TS-262): zero weaving inside [4,000, 6,000] ft across, [0°, 10°] sweep, ±2,000 ft.
    const [bMin, bMax] = IN_POSITION.labBandFt;
    const spacingFt = w.labSpacingFt ?? 5000;
    const outsideBandSetting = spacingFt < bMin || spacingFt > bMax;
    const loAcross = outsideBandSetting ? spacingFt - 100 : bMin;
    const hiAcross = outsideBandSetting ? spacingFt + 100 : bMax;
    const padAcross = Math.min(L.bandPadFt, (hiAcross - loAcross) * 0.25);

    if (acrossFt < loAcross) {
      eLeftFt = ownSide * (loAcross + padAcross - acrossFt);
      betaDeg = L.holdMaxCutDeg * Math.tanh(eLeftFt / 600);
    } else if (acrossFt > hiAcross) {
      eLeftFt = ownSide * (hiAcross - padAcross - acrossFt);
      betaDeg = L.holdMaxCutDeg * Math.tanh(eLeftFt / 600);
    }

    const fwdMinFt = -Math.max(acrossFt, loAcross) * Math.tan(SWEEP_MAX_DEG * DEG);
    if (fwdFt > 0) {
      const targetFwdFt = -Math.min(100, Math.abs(fwdMinFt) * 0.25);
      eFwdFt = targetFwdFt - fwdFt;
      cWant = clamp(eFwdFt / 12, -25, 0);
      speedOffsetKt = clamp(tasDeltaToKiasOffset(vLead, cWant, altLeadFt, leadKias), -W.powerBandKias, 0);
    } else if (fwdFt < fwdMinFt) {
      const targetFwdFt = fwdMinFt + Math.min(150, Math.abs(fwdMinFt) * 0.25);
      eFwdFt = targetFwdFt - fwdFt;
      cWant = clamp(eFwdFt / 12, 0, 25);
      speedOffsetKt = clamp(tasDeltaToKiasOffset(vLead, cWant, altLeadFt, leadKias), 0, W.powerBandKias);
    }

    const vHold = labVerticalHold(seen, L);
    heightTargetFt = vHold.heightTargetFt;
    heightRateTargetFtps = vHold.heightRateTargetFtps;

    if (recovering220) {
      targetKias = KIAS_LAB + (leadSteady ? speedOffsetKt : 0);
      targetKiasWeight = 1;
      maxTorquePct = L.recoveryTorquePct;
    }
  }

  const betaRad = betaDeg * DEG;
  const uWant = unit3(flat(add3(scale3(cone.nose, Math.cos(betaRad)), scale3(cone.left, Math.sin(betaRad)))));
  const chiWantedDeg = Math.atan2(dot3(cross3(nLIn, uWant), plane.out), dot3(nLIn, uWant)) / DEG;

  const normalRef = makeFwReference({
    pathKind,
    side: cs ? cs.side : ownSide,
    chiMaxOutDeg: L.holdMaxCutDeg,
    chiMaxInDeg: L.holdMaxCutDeg,
    keDegPerFt: W.keDegPerFt,
    chiWantedDeg,
    omegaFfRadps: 0,
    heightTargetFt,
    heightRateTargetFtps,
    speedOffsetKt,
    targetKias,
    targetKiasWeight,
    maxTorquePct,
    climbAuthority,
    energyIntent: 0,
    fullPower: false,
    urgency,
    capChangeG: 0,
    maxTurnG,
    aimKind,
    pitchOwner,
  });

  const arcLoop = {
    eRange: eFwdFt,
    cWant,
    cActual: arc.linClosing,
    dss: 0,
    offFt: 0,
    unmetClosureFtps: cWant,
    speedOffsetKt,
    place,
    terms: {
      dssFt: 0,
      ffFt: 0,
      kcFt: 0,
      wantFt: 0,
      unmetFtps: cWant,
      limit: null,
    },
  };

  return {
    arcLoop,
    normalRef,
    chiOwnDeg,
    eTrackFt: Math.abs(eLeftFt),
    dropLowFt: 0,
    lowCounted: false,
    tauSec: null,
  };
}
