// Live 2-ship line abreast tactical turns technique (B06, Step 12.8, TS-262; SMM 16.18-16.19 paras 49-64,
// TS-39-TS-42, TS-204, TS-222, Ruling 8).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when
// stationMode === 'lab' and ctx.labTurn is set by fighting-wing.js withLabTurn.
// Exports: LAB_TURN_TECHNIQUE ({ id, priority, modes, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort)
// and S26 (reference). Numbers: wing-moves.js FW_WING.lab, tuning.js, rates.js, bands.js.
import { DEG, wrapPi } from '../../../../../core/angles.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../../core/units.js';
import {
  bankDegFromG,
  gFromBankDeg,
  turnRateFromBankRadPerSec,
  turnRadiusFromBankFt,
} from '../../../../../core/flight-math.js';
import { iasToTasKt, excessThrustPerWeight, shakerG, T6A_ROLL } from '../../../../../core/t6-performance.js';
import { STEP_SEC } from '../../flight.js';
import { exactWaitSec, wholeDegree } from '../../manoeuvres.js';
import { IN_POSITION } from '../../bands.js';
import { KIAS_LAB, TURN_BANK_DEG, TURN_G, VERTICAL_MISS_FT, CHECK_DEG, LEAD_ROLL } from '../../tuning.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile, chiFromPsi } from '../fw-reference.js';
import { effectiveAxisBias } from '../pilot-bias.js';

const W = FW_WING;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

const TURN_DEG_BY_KEY = Object.freeze({
  delayed90: 90,
  delayed45: 45,
  check: CHECK_DEG,
  inPlace90: 90,
  hook: 180,
  shackle: 45,
  crossTurn: 180,
});

const unit2 = (rad) => ({ x: Math.cos(rad), y: Math.sin(rad) });

/**
 * Analytical heading change while rolling wings level from bankAbsDeg at LEAD_ROLL.maxRateDps (90°/s)
 * plus roll/G onset cushion extraSec: (g / (V * phiDot)) * ln(1 / cos(phi)) + omega(phi) * extraSec.
 */
function rollOutLeadRad(V, bankAbsDeg, extraSec) {
  const vEff = Math.max(V, 120);
  const bDeg = clamp(bankAbsDeg, 0, 82);
  const bRad = bDeg * DEG;
  const phiDotRadps = Math.max(LEAD_ROLL.maxRateDps * DEG, 0.2);
  const rampTurn = (G_FTPS2 / vEff) * (-Math.log(Math.max(Math.cos(bRad), 0.1))) / phiDotRadps;
  const onsetTurn = turnRateFromBankRadPerSec(vEff, bDeg) * Math.max(0, extraSec);
  return rampTurn + onsetTurn;
}

/**
 * Kinematic turn estimate for a level tactical turn of turnRad at bankDeg and true airspeed V (ft/s):
 * uses core turnRadiusFromBankFt and turnRateFromBankRadPerSec with roll-in/out and mild 3 G speed bleed.
 */
function estimatedTurnMetrics(turnRad, V, bankDeg) {
  const vSafe = Math.max(V, 120);
  const bDeg = clamp(bankDeg, 10, 80);
  const R = turnRadiusFromBankFt(vSafe, bDeg);
  const om = turnRateFromBankRadPerSec(vSafe, bDeg);
  const vEff = vSafe * (1 - 0.04 * (turnRad / (Math.PI / 2)));
  const tTurn = turnRad / Math.max(om * (vSafe / Math.max(vEff, 100)), 1e-4) + 0.45;
  const alongU1 = R * Math.sin(turnRad) + 0.22 * vEff * (1 + Math.cos(turnRad));
  const sideMove = R * (1 - Math.cos(turnRad)) + 0.22 * vEff * Math.sin(turnRad);
  return { tTurn, alongU1, sideMove, R };
}

/**
 * Computes smooth heading steering (chiWantedDeg, omegaFfRadps, maxTurnG) for a turn of remainingRad in dir
 * toward targetHeading at bankTargetDeg, tapering omegaFf smoothly to 0 across the analytical roll-out lead window
 * so #2 rolls out cleanly on targetHeading without overshoot or oscillation.
 */
function turnHeadingControl({ ownHeading, targetHeading, dir, remainingRad, bankTargetDeg, V, ownBankAbsDeg, seen, L }) {
  const bDeg = clamp(bankTargetDeg, 5, 80);
  const turnG = Math.tan(bDeg * DEG);
  const omegaMag = turnRateFromBankRadPerSec(Math.max(V, 120), bDeg);
  const leadRad = rollOutLeadRad(V, Math.max(ownBankAbsDeg, 5), L.rollOutLeadExtraSec);
  const blendRad = 4 * DEG;
  const ffShare = smoothstep((remainingRad - leadRad) / blendRad);
  const psiWant = remainingRad > 25 * DEG ? wrapPi(ownHeading + dir * 45 * DEG) : targetHeading;
  const chiWantedDeg = chiFromPsi(psiWant, seen);
  return {
    chiWantedDeg,
    omegaFfRadps: dir * omegaMag * ffShare,
    maxTurnG: Math.max(L.holdTurnG, turnG),
    rollingOut: ffShare < 0.5,
  };
}

/**
 * Live 2-ship LAB tactical turn technique (priority 0.5, modes: ['lab']; TS-262):
 * handles all 7 LAB buttons (delayed90, delayed45, check, inPlace90, hook, shackle, crossTurn)
 * with LEAD_ROLL (90°/s, 300°/s², 0.2 s onset), 70.5°/3 G MAX turns (2.5–3.5 G spacing trim),
 * live TS-40 delayed geometry, Ruling 8 low-start crossing zoom-climb, and smooth 80%-TQ 220 KIAS roll-out recovery.
 */
export const LAB_TURN_TECHNIQUE = Object.freeze({
  id: 'lab-turn',
  priority: 0.5,
  modes: Object.freeze(['lab']),
  maxRunSec: FW_WING.lab.maxRunSec,

  /** S24 cue assessment: cues immediately whenever ctx.labTurn is active in 'lab' mode. */
  assess(ctx) {
    return { cue: ctx.stationMode === 'lab' && Boolean(ctx.labTurn) ? 1 : 0 };
  },

  /** Plans the live LAB turn from perceived Lead and own state at the press. */
  plan(ctx) {
    const L = W.lab;
    const B = W.bias;
    const tc = ctx.labTurn ?? {};
    const seen = ctx.seen;
    const key = tc.key ?? 'check';
    const ownHeading = Math.atan2(seen.own.v.y, seen.own.v.x);
    const leadHeading = Math.atan2(seen.lead.v.y, seen.lead.v.x);
    const h0 = Number.isFinite(tc.leadHeading0Rad) ? tc.leadHeading0Rad : leadHeading;
    const u0 = unit2(h0);
    const left0 = { x: -u0.y, y: u0.x };
    const rel0 = { x: seen.own.p.x - seen.lead.p.x, y: seen.own.p.y - seen.lead.p.y };
    const initLeftFt = rel0.x * left0.x + rel0.y * left0.y;
    const side0 = tc.side0 === 1 || tc.side0 === -1 ? tc.side0 : (Math.sign(initLeftFt) || ctx.phase?.side || -1);
    const bias = ctx.pilotBias?.active ? effectiveAxisBias(ctx.pilotBias) : null;
    const biasActive = Boolean(bias);
    const geomFix = Boolean(bias?.geometryFix);
    const vertFix = Boolean(bias?.verticalFix);
    const nomSpacingFt = ctx.labSpacingFt || 5000;
    const spacingFt = biasActive
      ? (geomFix ? nomSpacingFt : (Number.isFinite(tc.spacingFt) && tc.spacingFt > 0 ? tc.spacingFt : nomSpacingFt))
      : Number.isFinite(tc.spacingFt) && tc.spacingFt > 0
        ? tc.spacingFt
        : Math.max(500, Math.abs(initLeftFt) || nomSpacingFt);

    const isCrossing = key === 'shackle' || key === 'crossTurn';
    const wingDir = isCrossing ? -side0 : (tc.dir >= 0 ? 1 : -1);
    const turnDeg = TURN_DEG_BY_KEY[key] ?? 90;
    const totalTurnRad = turnDeg * DEG;

    const hTarget = Number.isFinite(tc.targetHeadingRad)
      ? wrapPi(tc.targetHeadingRad)
      : key === 'shackle'
        ? wholeDegree(h0)
        : key === 'crossTurn'
          ? wholeDegree(h0 + Math.PI)
          : wholeDegree(h0 + wingDir * totalTurnRad);

    const leadFirst = Boolean(tc.leadFirst) && (key === 'delayed90' || key === 'delayed45');
    const timingSec = biasActive
      ? (Number.isFinite(tc.timingSec) ? tc.timingSec : bias.timingSec)
      : 0;
    let waitEstSec = 0;
    if (leadFirst) {
      const u1 = unit2(hTarget);
      const v0 = Math.max(ctx.V, 120);
      const vEnd = iasToTasKt(KIAS_LAB, seen.own.p.z) * KT_TO_FTPS;
      const waitRel = biasActive && !geomFix
        ? { x: side0 * nomSpacingFt * left0.x, y: side0 * nomSpacingFt * left0.y }
        : rel0;
      const rawWait = exactWaitSec(waitRel, u0, u1, v0, 0, vEnd);
      const baseWait = Number.isFinite(rawWait) ? Math.max(0, rawWait) : 0;
      waitEstSec = biasActive ? Math.max(0, baseWait + timingSec) : baseWait;
    }

    const hStartFt = biasActive
      ? clamp(seen.heightFt ?? 0, -3000, 3000)
      : clamp(seen.heightFt ?? 0, -IN_POSITION.labStackFt, IN_POSITION.labStackFt);
    const crossBankDeg = Number.isFinite(tc.crossBankDeg) ? clamp(tc.crossBankDeg, 20, 75) : 60;
    const preWaitSec = biasActive && !leadFirst && timingSec > 0.05 ? timingSec : 0;
    const lateMinWaitSec = biasActive && leadFirst && timingSec > 0 ? waitEstSec : 0;

    // Smart OFF or Geometry unticked: the ground he covers across Lead's track in a standard shackle, the set spacing, so
    // his start error carries through. (Until test 9 it was a time worked out from his errored spacing: a 1,500 ft wide
    // start ended 2,100 ft from the carried error.)
    const nomCrossFt = Number.isFinite(tc.setSpacingFt) && tc.setSpacingFt > 0 ? tc.setSpacingFt : nomSpacingFt;

    const biasFix = Boolean(biasActive && bias.mode === 'fix');
    // A cross turn from a low start: he can't climb to 300 ft over Lead in time, so he stays low and crosses 300 ft under him
    // (the owner's card). With Smart wingman off he carries the height error instead.
    const crossUnder = key === 'crossTurn' && (seen.heightFt ?? 0) < L.crossUnderFt && (!biasActive || biasFix);
    const lowStart = isCrossing && !crossUnder && (seen.heightFt ?? 0) < L.crossLowStartFt;
    const firstTurnStage = key === 'shackle'
      ? (lowStart && (!biasActive || biasFix) ? 'lowClimb' : 'turnIn')
      : key === 'crossTurn'
        ? 'cross'
        : 'turn';

    let stage = firstTurnStage;
    if (leadFirst && waitEstSec > 0.1) stage = 'wait';
    else if (preWaitSec > 0.05) stage = 'preWait';

    return {
      key,
      h0,
      hTarget,
      hCut: wrapPi(h0 + wingDir * (Math.PI / 4)),
      side0,
      wingDir,
      spacingFt,
      totalTurnRad,
      leadFirst,
      waitEstSec,
      lateMinWaitSec,
      preWaitSec,
      afterPreWaitStage: firstTurnStage,
      nomCrossFt,
      startPos: { x: seen.own.p.x, y: seen.own.p.y },
      biasActive,
      biasFix,
      geomFix,
      vertFix,
      gMin: geomFix ? gFromBankDeg(B.labBankMinDeg) : L.turnGMin,
      gMax: geomFix ? gFromBankDeg(B.labBankMaxDeg) : L.turnGMax,
      hStartFt,
      lowStart,
      crossUnder,
      crossBankDeg,
      stage,
      runSec: 0,
      settleHeightSec: 0,
      prevHeadingRad: ownHeading,
      turnedRad: 0,
      crossedLead: false,
      minHorizFt: Math.hypot(rel0.x, rel0.y),
      pastCpa: false,
      doneHoldSec: 0,
    };
  },

  /** Steps the active LAB tactical turn and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    const L = W.lab;
    const seen = ctx.seen;
    const V = Math.max(ctx.V, 120);
    const ownHeading = Math.atan2(seen.own.v.y, seen.own.v.x);
    const leadHeading = Math.atan2(seen.lead.v.y, seen.lead.v.x);
    const ownBankAbsDeg = Math.abs(seen.ownBankDeg ?? 0);
    const runSec = state.runSec + STEP_SEC;
    const dPsi = wrapPi(ownHeading - state.prevHeadingRad);

    const u0 = unit2(state.h0);
    const left0 = { x: -u0.y, y: u0.x };
    const u1 = unit2(state.hTarget);
    const relNow = { x: seen.own.p.x - seen.lead.p.x, y: seen.own.p.y - seen.lead.p.y };
    const horizFt = Math.hypot(relNow.x, relNow.y);
    const fwdU1 = relNow.x * u1.x + relNow.y * u1.y;
    const left0Rel = relNow.x * left0.x + relNow.y * left0.y;
    const hDot = (seen.own.v.z ?? 0) - (seen.lead.v.z ?? 0);

    let stage = state.stage;
    let turnedRad = state.turnedRad;
    let settleHeightSec = state.settleHeightSec;
    let doneHoldSec = state.doneHoldSec;
    const minHorizFt = Math.min(state.minHorizFt, horizFt);
    const crossedLead = state.crossedLead || left0Rel * -state.side0 >= 0;
    const pastCpa = state.pastCpa || (crossedLead && horizFt > minHorizFt + 150 && horizFt > 300);

    let chiWantedDeg = chiFromPsi(ownHeading, seen);
    let omegaFfRadps = 0;
    let maxTurnG = L.holdTurnG;
    let heightTargetFt = state.hStartFt;
    let heightRateTargetFtps = 0;
    let climbAuthority = 0;
    let fullPowerWeight = 0;
    let targetKias = KIAS_LAB;
    let targetKiasWeight = 1;
    let maxTorquePct = L.recoveryTorquePct;
    let closePassWeight = 0;
    let capChangeG = state.biasActive ? 3.2 : 2.0;
    let urgency = 0.55;
    let done = false;

    const isCrossing = state.key === 'shackle' || state.key === 'crossTurn';
    const postCrossHeightFt = state.biasActive && !state.vertFix ? state.hStartFt : 0;
    const missAimFt = VERTICAL_MISS_FT + L.crossAimOverFt;
    const crossMissHeightFt = state.crossUnder
      ? -missAimFt
      : state.biasActive
      ? (state.biasFix ? Math.max(missAimFt, state.hStartFt) : state.hStartFt + missAimFt)
      : missAimFt;

    if (stage === 'preWait') {
      // Late roll-in timing error on simultaneous / outside LAB turns (TS-264): hold h0 wings-level before rolling in.
      chiWantedDeg = chiFromPsi(state.h0, seen);
      omegaFfRadps = 0;
      maxTurnG = L.holdTurnG;
      fullPowerWeight = 0;
      targetKiasWeight = 1;
      maxTorquePct = L.recoveryTorquePct;
      urgency = 0.2;
      if (runSec >= state.preWaitSec) {
        stage = state.afterPreWaitStage;
        turnedRad = 0;
      }
    } else if (state.key === 'shackle') {
      // ---- Shackle (SMM 16.19 paras 61-63, TS-42, Ruling 8) ----
      const leadDir = -state.wingDir;
      const clearForDescent = pastCpa && horizFt > L.crossBubbleFt;

      if (clearForDescent) {
        heightTargetFt = postCrossHeightFt;
        heightRateTargetFtps = heightRateProfile(postCrossHeightFt - seen.heightFt, 0.35 * G_FTPS2, 48, 0.85);
        climbAuthority = 0.35;
      } else {
        heightTargetFt = crossMissHeightFt;
        heightRateTargetFtps = heightRateProfile(
          crossMissHeightFt - seen.heightFt,
          L.crossClimbG * G_FTPS2,
          L.crossClimbRateFtps,
          0.92,
        );
        climbAuthority = 1.0;
      }
      capChangeG = state.biasActive ? 3.2 : 2.5;
      closePassWeight = pastCpa
        ? smoothstep((L.crossBubbleFt - horizFt) / 350)
        : smoothstep(runSec / 0.5);

      if (stage === 'lowClimb') {
        // Ruling 8 low-start zoom climb: hold h0 wings-level at 1 G MAX until projected crossing height >= +280 ft.
        chiWantedDeg = chiFromPsi(state.h0, seen);
        omegaFfRadps = 0;
        maxTurnG = L.holdTurnG;
        fullPowerWeight = 1;
        targetKiasWeight = 0;
        maxTorquePct = null;

        const latSepFt = Math.max(0, left0Rel * state.side0);
        const tCrossEst = Math.max(2.0, latSepFt / (Math.max(V, 250) * Math.SQRT2) + 1.8);
        const psTurnFtps = V * excessThrustPerWeight(seen.ownKias ?? KIAS_LAB, seen.own.p.z, TURN_G);
        const effClimbFtps = Math.max(22, 0.5 * Math.max(15, 35 + psTurnFtps) + 0.5 * 45);
        const projCrossHeight = seen.heightFt + effClimbFtps * Math.max(0, tCrossEst - 1.2);
        const lowDone = state.biasActive
          ? (seen.heightFt >= 200 || runSec >= 18)
          : (
              seen.heightFt >= 85 ||
              (projCrossHeight >= L.crossLowClearFt && seen.heightFt >= 40) ||
              latSepFt < 900 ||
              runSec >= 6.5
            );
        if (lowDone) {
          stage = 'turnIn';
          turnedRad = 0;
        }
      } else if (stage === 'turnIn') {
        turnedRad += dPsi * state.wingDir;
        const remainingRad = Math.PI / 4 - turnedRad;
        const ctrl = turnHeadingControl({
          ownHeading,
          targetHeading: state.hCut,
          dir: state.wingDir,
          remainingRad,
          bankTargetDeg: TURN_BANK_DEG,
          V,
          ownBankAbsDeg,
          seen,
          L,
        });
        chiWantedDeg = ctrl.chiWantedDeg;
        omegaFfRadps = ctrl.omegaFfRadps;
        maxTurnG = ctrl.maxTurnG;
        fullPowerWeight = 1;
        targetKiasWeight = 0;
        maxTorquePct = null;
        if (Math.abs(wrapPi(state.hCut - ownHeading)) <= 3 * DEG && ownBankAbsDeg <= 10) {
          stage = 'crossLeg';
        }
      } else if (stage === 'crossLeg') {
        chiWantedDeg = chiFromPsi(state.hCut, seen);
        omegaFfRadps = 0;
        maxTurnG = L.holdTurnG;
        // Keep MAX power while still climbing to +300 ft or slow; once at +300 ft & >= 220 KIAS hold 220 KIAS cleanly.
        const needClimbPower = !clearForDescent && (seen.heightFt < crossMissHeightFt - 25 || (seen.ownKias ?? KIAS_LAB) < KIAS_LAB - 2);
        fullPowerWeight = needClimbPower ? 1 : 0;
        targetKiasWeight = 1 - fullPowerWeight;
        maxTorquePct = needClimbPower ? null : L.recoveryTorquePct;

        if (state.biasActive && !state.geomFix) {
          const acrossFt = ((seen.own.p.x - state.startPos.x) * left0.x + (seen.own.p.y - state.startPos.y) * left0.y) * -state.side0;
          if (acrossFt + estimatedTurnMetrics(Math.PI / 4, V, TURN_BANK_DEG).sideMove >= state.nomCrossFt) {
            stage = 'reverse';
            turnedRad = 0;
          }
        } else {
          const newSideAcrossFt = left0Rel * -state.side0;
          const mRev = estimatedTurnMetrics(Math.PI / 4, V, TURN_BANK_DEG);
          const leadOffH0 = Math.abs(wrapPi(leadHeading - state.h0));
          const leadRemSide = leadOffH0 > 8 * DEG ? mRev.sideMove * clamp01(leadOffH0 / (Math.PI / 4)) : 0;
          const predSpacingFt = newSideAcrossFt + mRev.sideMove + leadRemSide;
          const leadReversing =
            crossedLead &&
            Math.sign(seen.leadBankDeg ?? 0) === -leadDir &&
            Math.abs(seen.leadBankDeg ?? 0) > 15;
          const leadBackOnH0 =
            crossedLead &&
            leadOffH0 < 10 * DEG &&
            Math.abs(seen.leadBankDeg ?? 0) < 10;

          if (
            crossedLead &&
            ((leadReversing && predSpacingFt >= state.spacingFt - 400) ||
              predSpacingFt >= state.spacingFt - 100 ||
              (leadBackOnH0 && predSpacingFt >= Math.max(IN_POSITION.labBandFt[0] + 200, state.spacingFt - 300)))
          ) {
            stage = 'reverse';
            turnedRad = 0;
          }
        }
      } else if (stage === 'reverse') {
        const revDir = -state.wingDir;
        turnedRad += dPsi * revDir;
        const remainingRad = Math.PI / 4 - turnedRad;
        const ctrl = turnHeadingControl({
          ownHeading,
          targetHeading: state.h0,
          dir: revDir,
          remainingRad,
          bankTargetDeg: TURN_BANK_DEG,
          V,
          ownBankAbsDeg,
          seen,
          L,
        });
        chiWantedDeg = ctrl.chiWantedDeg;
        omegaFfRadps = ctrl.omegaFfRadps;
        maxTurnG = ctrl.maxTurnG;
        fullPowerWeight = ctrl.rollingOut ? smoothstep((ownBankAbsDeg - 10) / 35) : 1;
        targetKiasWeight = 1 - fullPowerWeight;
        maxTorquePct = fullPowerWeight > 0.99 ? null : L.recoveryTorquePct + 20 * fullPowerWeight;

        const hdgOk = Math.abs(wrapPi(state.h0 - ownHeading)) <= L.rollOutDoneDeg * DEG;
        const bankOk = ownBankAbsDeg <= L.rollOutDoneBankDeg;
        if (hdgOk && bankOk) {
          if (clearForDescent && Math.abs(seen.heightFt - postCrossHeightFt) <= L.crossHeightDoneFt && Math.abs(hDot) <= 12) {
            done = true;
          } else {
            stage = 'settleHeight';
          }
        }
      } else {
        // 'settleHeight': wings-level on h0 finishing smooth descent to Lead's height (or held height error).
        settleHeightSec += STEP_SEC;
        chiWantedDeg = chiFromPsi(state.h0, seen);
        omegaFfRadps = 0;
        maxTurnG = L.holdTurnG;
        fullPowerWeight = 0;
        targetKiasWeight = 1;
        maxTorquePct = L.recoveryTorquePct;
        urgency = 0.25;
        if ((Math.abs(seen.heightFt - postCrossHeightFt) <= L.crossHeightDoneFt && Math.abs(hDot) <= 12) || settleHeightSec >= 10) {
          done = true;
        }
      }
    } else if (state.key === 'crossTurn') {
      // ---- Cross turn (SMM 16.19 para 64, TS-41, Ruling 8) ----
      const clearForDescent = pastCpa && horizFt > L.crossBubbleFt && (!state.biasActive || stage === 'settleHeight');
      if (clearForDescent) {
        heightTargetFt = postCrossHeightFt;
        heightRateTargetFtps = heightRateProfile(postCrossHeightFt - seen.heightFt, 0.35 * G_FTPS2, 48, 0.85);
        climbAuthority = 0.35;
      } else {
        heightTargetFt = crossMissHeightFt;
        const levelOffG = state.biasActive && stage === 'cross' && seen.heightFt > 100 ? 0.25 : L.crossClimbG;
        heightRateTargetFtps = heightRateProfile(
          crossMissHeightFt - seen.heightFt,
          levelOffG * G_FTPS2,
          L.crossClimbRateFtps,
          0.92,
        );
        climbAuthority = state.biasActive && stage === 'cross' && seen.heightFt > 100 ? 0.45 : 1.0;
      }
      capChangeG = state.biasActive ? 3.2 : 2.5;
      closePassWeight = pastCpa
        ? smoothstep((L.crossBubbleFt - horizFt) / 350)
        : smoothstep(runSec / 0.5);

      if (stage === 'cross') {
        turnedRad += dPsi * state.wingDir;
        const remainingRad = Math.PI - turnedRad;

        // First 90° at spacing-dependent crossBankDeg matched to Lead's turn radius via (V/vLead)^2 so climb speed
        // bleed stays symmetric with Lead (widened smoothly while low under Ruling 8), then 70.5°/3 G to 180°.
        const vLeadHoriz = Math.max(Math.hypot(seen.lead.v.x, seen.lead.v.y), 120);
        const speedRatioSq = clamp((V / vLeadHoriz) ** 2, 0.65, 1.15);
        const matchedFirstBankDeg = Math.atan(Math.tan(state.crossBankDeg * DEG) * speedRatioSq) / DEG;
        let firstBankDeg = clamp(matchedFirstBankDeg, 20, 75);
        if (state.lowStart && !pastCpa && (!state.biasActive || state.biasFix) && seen.heightFt < (state.biasFix ? 260 : 40)) {
          const widenShare = state.biasFix
            ? smoothstep((260 - seen.heightFt) / 140)
            : smoothstep((40 - seen.heightFt) / 140);
          const climbBankDeg = Math.min(firstBankDeg, state.biasFix ? 50 : 58);
          firstBankDeg = firstBankDeg + widenShare * (climbBankDeg - firstBankDeg);
        }
        const secondStageShare = smoothstep((turnedRad - Math.PI / 2) / (12 * DEG));
        let secondG = TURN_G;
        if ((!state.biasActive || state.geomFix) && turnedRad > 90 * DEG && remainingRad > 10 * DEG) {
          const gTrim = clamp(-fwdU1 / 650, -(TURN_G - state.gMin), state.gMax - TURN_G);
          secondG = clamp(TURN_G + gTrim, state.gMin, state.gMax);
        }
        if (state.biasActive) {
          const safeG = Math.max(1.8, shakerG(seen.ownKias ?? KIAS_LAB) * 0.90);
          secondG = Math.min(secondG, safeG);
        }
        const rawSecondBankDeg = bankDegFromG(secondG);
        const secondBankDeg = state.biasActive ? Math.min(rawSecondBankDeg, 74.5) : rawSecondBankDeg;
        const bankTargetDeg = firstBankDeg + secondStageShare * (secondBankDeg - firstBankDeg);

        const ctrl = turnHeadingControl({
          ownHeading,
          targetHeading: state.hTarget,
          dir: state.wingDir,
          remainingRad,
          bankTargetDeg,
          V,
          ownBankAbsDeg,
          seen,
          L,
        });
        chiWantedDeg = ctrl.chiWantedDeg;
        omegaFfRadps = ctrl.omegaFfRadps;
        maxTurnG = ctrl.maxTurnG;
        fullPowerWeight = ctrl.rollingOut ? smoothstep((ownBankAbsDeg - 10) / 35) : 1;
        targetKiasWeight = 1 - fullPowerWeight;
        maxTorquePct = fullPowerWeight > 0.99 ? null : L.recoveryTorquePct + 20 * fullPowerWeight;

        const hdgOk = Math.abs(remainingRad) <= L.rollOutDoneDeg * DEG && Math.abs(wrapPi(state.hTarget - ownHeading)) <= L.rollOutDoneDeg * DEG;
        const bankOk = ownBankAbsDeg <= L.rollOutDoneBankDeg;
        if (hdgOk && bankOk) {
          if (clearForDescent && Math.abs(seen.heightFt - postCrossHeightFt) <= L.crossHeightDoneFt && Math.abs(hDot) <= 12) {
            done = true;
          } else {
            stage = 'settleHeight';
          }
        }
      } else {
        settleHeightSec += STEP_SEC;
        chiWantedDeg = chiFromPsi(state.hTarget, seen);
        omegaFfRadps = 0;
        maxTurnG = L.holdTurnG;
        fullPowerWeight = 0;
        targetKiasWeight = 1;
        maxTorquePct = L.recoveryTorquePct;
        urgency = 0.25;
        if ((Math.abs(seen.heightFt - postCrossHeightFt) <= L.crossHeightDoneFt && Math.abs(hDot) <= 12) || settleHeightSec >= 10) {
          done = true;
        }
      }
    } else if (stage === 'wait') {
      // ---- Delayed 90 / Delayed 45 inside aircraft live wait (SMM 16.19 paras 52-57, TS-40) ----
      chiWantedDeg = chiFromPsi(state.h0, seen);
      omegaFfRadps = 0;
      maxTurnG = L.holdTurnG;
      fullPowerWeight = 0;
      targetKiasWeight = 1;
      maxTorquePct = L.recoveryTorquePct;
      urgency = 0.2;
      if (state.biasActive && state.vertFix) {
        heightTargetFt = 0;
        heightRateTargetFtps = heightRateProfile(-seen.heightFt, 0.35 * G_FTPS2, 48, 0.85);
        climbAuthority = W.bias.labFixClimbAuth;
      }

      const leadRolledOut =
        runSec > 2.5 &&
        Math.abs(seen.leadBankDeg ?? 0) < 8 &&
        Math.abs(wrapPi(leadHeading - state.hTarget)) < 10 * DEG;

      let startTurnNow = false;
      if (state.biasActive && !state.geomFix) {
        // Smart OFF / Geometry unticked: wait strictly for nominal reference time (+ timing error).
        startTurnNow = runSec >= state.waitEstSec;
      } else if (leadRolledOut && runSec >= (state.lateMinWaitSec ?? 0)) {
        const m = estimatedTurnMetrics(state.totalTurnRad, V, TURN_BANK_DEG);
        const vLeadNow = Math.max(Math.hypot(seen.lead.v.x, seen.lead.v.y), 120);
        const vLeadEnd = iasToTasKt(KIAS_LAB, seen.lead.p.z) * KT_TO_FTPS;
        const vLeadAvg = 0.5 * (vLeadNow + Math.min(vLeadEnd, vLeadNow + 1.2 * m.tTurn * KT_TO_FTPS));
        const predFwdAtRollout = fwdU1 + m.alongU1 - vLeadAvg * m.tTurn;
        startTurnNow = predFwdAtRollout <= 0 || runSec >= state.waitEstSec + 3.5;
      } else {
        startTurnNow = runSec >= state.waitEstSec;
      }
      if (startTurnNow) {
        stage = 'turn';
        turnedRad = 0;
      }
    } else if (stage === 'holdTarget') {
      // ---- Outside aircraft rolled out on hTarget while Lead completes his delayed turn ----
      chiWantedDeg = chiFromPsi(state.hTarget, seen);
      omegaFfRadps = 0;
      maxTurnG = L.holdTurnG;
      fullPowerWeight = 0;
      targetKiasWeight = 1;
      maxTorquePct = L.recoveryTorquePct;
      urgency = 0.2;
      if (state.biasActive && state.vertFix) {
        heightTargetFt = 0;
        heightRateTargetFtps = heightRateProfile(-seen.heightFt, 0.35 * G_FTPS2, 48, 0.85);
        climbAuthority = W.bias.labFixClimbAuth;
      }
      const leadAligned =
        Math.abs(wrapPi(leadHeading - state.hTarget)) <= 10 * DEG &&
        Math.abs(seen.leadBankDeg ?? 0) <= 10;
      if (leadAligned) done = true;
    } else {
      // ---- Active turn for delayed90, delayed45, check, inPlace90, hook ----
      turnedRad += dPsi * state.wingDir;
      const remainingRad = state.totalTurnRad - turnedRad;

      let gTarget = TURN_G;
      if (!state.biasActive || state.geomFix) {
        if (state.leadFirst && remainingRad > 12 * DEG && Math.abs(seen.leadBankDeg ?? 0) < 10) {
          const mRem = estimatedTurnMetrics(remainingRad, V, TURN_BANK_DEG);
          const vLeadNow = Math.max(Math.hypot(seen.lead.v.x, seen.lead.v.y), 120);
          const predFwd = fwdU1 + mRem.alongU1 - vLeadNow * mRem.tTurn;
          const gTrim = clamp(-predFwd / 1400, -(TURN_G - state.gMin), state.gMax - TURN_G);
          gTarget = clamp(TURN_G + gTrim, state.gMin, state.gMax);
        } else if (state.key === 'hook' && turnedRad > 75 * DEG && remainingRad > 12 * DEG) {
          const gTrim = clamp(-fwdU1 / 1200, -(TURN_G - state.gMin), state.gMax - TURN_G);
          gTarget = clamp(TURN_G + gTrim, state.gMin, state.gMax);
        }
      }
      if (state.biasActive && state.vertFix) {
        heightTargetFt = 0;
        heightRateTargetFtps = heightRateProfile(-seen.heightFt, 0.35 * G_FTPS2, 48, 0.85);
        climbAuthority = W.bias.labFixClimbAuth;
      }

      const bankTargetDeg = bankDegFromG(gTarget);
      const ctrl = turnHeadingControl({
        ownHeading,
        targetHeading: state.hTarget,
        dir: state.wingDir,
        remainingRad,
        bankTargetDeg,
        V,
        ownBankAbsDeg,
        seen,
        L,
      });
      chiWantedDeg = ctrl.chiWantedDeg;
      omegaFfRadps = ctrl.omegaFfRadps;
      maxTurnG = ctrl.maxTurnG;
      fullPowerWeight = ctrl.rollingOut ? smoothstep((ownBankAbsDeg - 10) / 35) : 1;
      targetKiasWeight = 1 - fullPowerWeight;
      maxTorquePct = fullPowerWeight > 0.99 ? null : L.recoveryTorquePct + 20 * fullPowerWeight;

      const hdgOk =
        Math.abs(remainingRad) <= L.rollOutDoneDeg * DEG &&
        Math.abs(wrapPi(state.hTarget - ownHeading)) <= L.rollOutDoneDeg * DEG;
      const bankOk = ownBankAbsDeg <= L.rollOutDoneBankDeg;
      doneHoldSec = hdgOk && bankOk ? doneHoldSec + STEP_SEC : 0;
      if (doneHoldSec >= 0.1) {
        const waitForLeadTurn =
          !state.leadFirst &&
          (state.key === 'delayed90' || state.key === 'delayed45') &&
          (Math.abs(wrapPi(leadHeading - state.hTarget)) > 10 * DEG || Math.abs(seen.leadBankDeg ?? 0) > 10);
        if (waitForLeadTurn) stage = 'holdTarget';
        else done = true;
      }
    }

    // Smoothly blend roll limits to LEAD_ROLL (90°/s, 300°/s², 0.2 s onset; TS-222) during active LAB turns.
    const activeTurnRoll = stage !== 'wait' && stage !== 'preWait' && stage !== 'holdTarget' && stage !== 'settleHeight' && !done;
    const rollMaxDps = activeTurnRoll ? LEAD_ROLL.maxRateDps : null;
    const rollAccelDps2 = activeTurnRoll ? LEAD_ROLL.maxAccelDps2 : null;
    const rollOnsetSec = activeTurnRoll ? T6A_ROLL.onsetSec : null;

    // On the final step of a non-crossing turn, match #2's current height so hand-back to LAB band-hold has zero bump.
    if (done && !isCrossing) {
      heightTargetFt = state.biasActive
        ? clamp(seen.heightFt, -3000, 3000)
        : clamp(seen.heightFt, -IN_POSITION.labStackFt, IN_POSITION.labStackFt);
      heightRateTargetFtps = 0;
    }

    const ref = makeFwReference({
      ...ctx.normalRef,
      pathKind: stage === 'wait' || stage === 'preWait' || stage === 'holdTarget' || stage === 'settleHeight' ? 'line' : 'aim',
      chiWantedDeg,
      omegaFfRadps,
      heightTargetFt,
      heightRateTargetFtps,
      climbAuthority,
      speedOffsetKt: 0,
      targetKias,
      targetKiasWeight,
      maxTorquePct,
      fullPowerWeight,
      closePassWeight,
      energyIntent: fullPowerWeight > 0.5 ? 1 : 0,
      urgency,
      capChangeG: stage === 'wait' || stage === 'preWait' || stage === 'holdTarget' || stage === 'settleHeight' ? 0 : capChangeG,
      maxTurnG,
      rollMaxDps,
      rollAccelDps2,
      rollOnsetSec,
      aimKind: `lab-${state.key}`,
      pitchOwner: 'labTurn',
    });

    return {
      done,
      abort: false,
      state: {
        ...state,
        stage,
        runSec,
        settleHeightSec,
        prevHeadingRad: ownHeading,
        turnedRad,
        crossedLead,
        minHorizFt,
        pastCpa,
        doneHoldSec,
      },
      ref,
    };
  },
});
