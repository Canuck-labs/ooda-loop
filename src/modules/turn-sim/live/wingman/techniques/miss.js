// Fighting wing T1 technique: pass clear / the miss (B06, Spec 7e §7.9.1; TS-233, TS-234, TS-250; the review D1, D4, D6, 3b §7).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when p < 600 ft closing or tight turn-in.
// Exports: FW_MISS_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { wrapDeg180 as wrapDeg } from '../../../../../core/angles.js';
import { G_FTPS2 } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile, levelRelOf, turnInCoastPass, pullBehindAim, reversalCaptureAim } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/**
 * Computes the planned vertical profile target (h_T, ḣ_T) and horizontal pull-behind / turn mix for the miss (D1, D4, 3b §7, TS-250, TS-254).
 * #2 never pushes below +0.5 G in the seat (bodyUp): gentle misses unload upright, tight turn-ins into #2 roll up to min(6 G, stallLimitG)
 * to pull behind Lead (or smoothly pitch up into a 45°-55° MAX-power oblique climbing escape when horizontal/3D pass < 250 ft),
 * then reverse early with roll-reversal lead time onto Lead's turn circle at MAX power before getting stretched.
 */
function buildMissPlan(ctx, prevPlan = null) {
  const M = FW_WING.miss;
  const { seen, guard, phase, V } = ctx;
  const p = Math.max(0, guard?.predFt ?? seen.slant);
  const side = seen.levelSide || -1;
  const level = levelRelOf(seen);
  const intoRollStart =
    !phase?.turning &&
    (seen.leadRollDps ?? 0) * side >= FW_WING.lagAbeam.rollCueDps &&
    (seen.leadBankDeg ?? 0) * side >= 0;
  const intoTurn = Boolean(prevPlan?.intoTurn) || Boolean((phase?.turning && phase?.into) || intoRollStart);
  const steepOrHardInto =
    intoTurn &&
    ((seen.leadG ?? 1) >= 2.35 ||
      (Math.abs(seen.leadBankDeg ?? 0) >= 66 && Math.abs(seen.leadRollDps ?? 0) < 20) ||
      (seen.slant < 565 && Math.abs(seen.leadRollDps ?? 0) >= 32));
  const tightOrAbeamInto =
    intoTurn &&
    ((steepOrHardInto ? seen.slant < 565 : seen.slant < 465) || level.levelSweepDeg < 34) &&
    p < 535;
  const coast = (steepOrHardInto || tightOrAbeamInto || (prevPlan?.hardIntoShare ?? 0) > 0)
    ? turnInCoastPass(seen, { clear3dFt: FW_WING.guard.minFt + 35 })
    : null;
  const straightThreatFt = coast ? coast.minStraightFt : p;
  const threatFt = Math.min(p, straightThreatFt);

  const min3dLagFt = coast ? Math.hypot(coast.minHorizMaxGFt ?? p, Math.max(0, seen.heightFt ?? 0)) : p;
  const hDot = (seen.own?.v?.z ?? 0) - (seen.lead?.v?.z ?? 0);
  // Never initiate or flip to climbing escape once below -35 ft, descending < -15 ft/s, or committed downward (estimates; Step 12.2 A3 / Ruling 5).
  const committedDown =
    (seen.heightFt ?? 0) < -35 ||
    hDot < -15 ||
    Boolean(prevPlan?.vertSign < 0 && prevPlan?.stage === 'pullBehind' && (prevPlan?.runSec ?? 0) >= 0.4);
  const rawClimbShare =
    intoTurn && !committedDown && (seen.heightFt ?? 0) >= -35 && (seen.heightFt ?? 0) <= 115
      ? smoothstep(((M.climbHorizThreshFt ?? 310) - min3dLagFt) / Math.max(M.climbHorizSpanFt ?? 75, 1))
      : 0;
  const climbShare = (prevPlan?.climbShare ?? 0) > 0.2
    ? Math.max(prevPlan.climbShare, rawClimbShare)
    : committedDown
      ? 0
      : rawClimbShare;

  const hardIntoShare = Math.max(
    prevPlan?.hardIntoShare ?? 0,
    climbShare,
    steepOrHardInto || tightOrAbeamInto ? clamp01((520 - threatFt) / 90) : 0,
  );

  const tPass = clamp(guard?.tPassSec ?? M.fallbackTPassSec, M.tPassMinSec, M.tPassMaxSec);
  const baseUrgency = clamp01((M.urgencyStartSec - tPass) / Math.max(M.urgencySpanSec, 1e-6));
  const urgency = Math.max(baseUrgency, hardIntoShare);
  const vertSign = climbShare > 0.2 ? 1 : (prevPlan ? prevPlan.vertSign : seen.heightFt > FW_WING.yoyo.highFt ? 1 : -1);
  const rawDepth = Math.sqrt(Math.max(0, M.clearSlantFt * M.clearSlantFt - threatFt * threatFt));
  const gentleInto = intoTurn && hardIntoShare <= 0.35;
  const intoGentleScale = gentleInto ? clamp01((505 - threatFt) / 95) : 1;
  const maxDepthCapFt = gentleInto ? Math.max(Math.abs(seen.heightFt) + 25, 95) : M.maxDepthFt;
  const baseDepthFt = Math.max(
    prevPlan?.depthFt ?? 0,
    clamp(rawDepth * intoGentleScale, intoTurn ? 40 : M.minDepthFt, maxDepthCapFt),
  );
  const depthFt = vertSign > 0
    ? Math.max(baseDepthFt, seen.heightFt + M.overMarginFt)
    : Math.min(maxDepthCapFt, Math.max(baseDepthFt, Math.max(0, -seen.heightFt) + (gentleInto ? 10 : M.underMarginFt)));
  // Preserve high perch on already-high turn-ins so horizontal G pulls behind Lead, or climb into oblique escape when climbShare > 0.2
  const baseHeightTargetFt =
    vertSign > 0 && hardIntoShare > 0.5 && climbShare <= 0.2
      ? Math.max(165, seen.heightFt - 15)
      : vertSign * depthFt;
  const climbTargetFt = Math.max(seen.heightFt + 60, (M.climbTargetFt ?? 500) * climbShare);
  const climbBlend = smoothstep((climbShare - 0.08) / 0.28);
  const heightTargetFt = baseHeightTargetFt + climbBlend * (climbTargetFt - baseHeightTargetFt);

  // Vertical acceleration budget: gentle upright unload at low urgency, up to downProfileG or climbProfileG on hard turn-in
  const np = M.unloadNp * (1 - urgency);
  const avG = Math.max(1 - np, hardIntoShare * (M.downProfileG ?? 1.65), climbShare * (M.climbProfileG ?? 2.2));
  const avFtps2 = avG * G_FTPS2;
  const tEff = Math.max(0, tPass - M.reactSec);
  const dzMaxFt = 0.5 * avFtps2 * tEff * tEff;
  const minHorizNeededFt = Math.sqrt(Math.max(0, M.clearSlantFt * M.clearSlantFt - dzMaxFt * dzMaxFt));
  const dqFt = Math.max(0, minHorizNeededFt - threatFt);
  const turnDir = prevPlan?.turnDir ?? (phase?.dir || Math.sign(seen.leadBankDeg) || Math.sign(seen.leadRollDps) || seen.levelSide || -1);
  const dOmegaMag = dqFt > 0 ? clamp((2 * dqFt) / (Math.max(V, 100) * Math.max(tPass, M.minTurnMixSec) ** 2), 0, M.maxTurnMixRadps) : 0;
  const deltaOmegaRadps = -turnDir * dOmegaMag;

  const hotCloseInto =
    intoTurn &&
    (coast?.minAfterRollFt ?? p) < (M.hotBleedSlantFt ?? 550) &&
    (seen.ownKias ?? 0) > seen.leadKias + (M.hotBleedOverKt ?? 8);
  const predArcFt = seen.slant - seen.closure * Math.min(tPass, M.arcLookSec);
  const steepTurn = (seen.leadG ?? 1) > FW_WING.steepG || Math.abs(seen.leadBankDeg ?? 0) > FW_WING.steepBankDeg;
  const energyIntent = intoTurn
    ? climbShare > 0.15
      ? M.gainIntent
      : hotCloseInto
        ? M.bleedIntent
        : gentleInto
          ? 0
          : 0.25
    : steepTurn
      ? seen.closure > M.steepBleedClosureFtps
        ? M.bleedIntent
        : 0
      : seen.closure > M.bleedClosureFtps || predArcFt < M.bleedArcFt
        ? M.bleedIntent
        : predArcFt > M.gainArcFt
          ? M.gainIntent
          : 0;

  return {
    plannedPassFt: threatFt,
    tPassSec: tPass,
    urgency,
    intoTurn,
    hardIntoShare,
    climbShare,
    stage: prevPlan?.stage ?? (hardIntoShare > 0.35 ? 'pullBehind' : 'gentle'),
    runSec: prevPlan?.runSec ?? 0,
    vertSign,
    depthFt,
    heightTargetFt,
    avFtps2,
    dqFt,
    deltaOmegaRadps,
    turnDir,
    energyIntent,
    doneHoldSec: prevPlan?.doneHoldSec ?? 0,
    passedBottom: prevPlan?.passedBottom ?? false,
    returnW: prevPlan?.returnW ?? 0,
  };
}

/** T1: Pass clear (the miss) — priority 1 in B06. */
export const FW_MISS_TECHNIQUE = Object.freeze({
  id: 'pass-clear',
  priority: 1,
  maxRunSec: FW_WING.miss.maxRunSec,

  /** S24 cue assessment with D6 hysteresis band and immediate firing on tight turn-ins into #2 (TS-250, TS-254). */
  assess(ctx, mem = {}) {
    const M = FW_WING.miss;
    const p = ctx.guard?.predFt ?? ctx.seen.slant;
    const tPass = ctx.guard?.tPassSec ?? M.fallbackTPassSec;
    const level = levelRelOf(ctx.seen);
    const side = ctx.seen.levelSide || -1;
    const intoRollStart =
      !ctx.phase?.turning &&
      (ctx.seen.leadRollDps ?? 0) * side >= FW_WING.lagAbeam.rollCueDps &&
      (ctx.seen.leadBankDeg ?? 0) * side >= 0;
    const intoTurning = Boolean((ctx.phase?.turning && ctx.phase?.into) || (intoRollStart && ctx.seen.slant < 565 && level.levelSweepDeg <= 50));
    const steepOrHardLead =
      (ctx.seen.leadG ?? 1) >= 2.35 ||
      (Math.abs(ctx.seen.leadBankDeg ?? 0) >= 66 && Math.abs(ctx.seen.leadRollDps ?? 0) < 20) ||
      (ctx.seen.slant < 565 && Math.abs(ctx.seen.leadRollDps ?? 0) >= 12);
    const tightOrAbeamStart = (steepOrHardLead ? ctx.seen.slant < 545 : ctx.seen.slant < 465) || level.levelSweepDeg < 34;
    const coast = intoTurning && (steepOrHardLead || tightOrAbeamStart) && ctx.seen.slant < 720
      ? turnInCoastPass(ctx.seen, { clear3dFt: FW_WING.guard.minFt + 35 })
      : null;
    const threatFt = Math.min(p, coast ? coast.minStraightFt : p);
    const calmSettledInto =
      intoTurning &&
      !steepOrHardLead &&
      !tightOrAbeamStart &&
      p >= 380 &&
      ctx.seen.slant >= 465 &&
      level.levelSweepDeg >= 35;
    const tightTurnIn =
      intoTurning &&
      (steepOrHardLead || tightOrAbeamStart) &&
      !calmSettledInto &&
      ctx.seen.slant < 660 &&
      (threatFt < FW_WING.guard.minFt + 15 || (intoRollStart && ctx.seen.slant < 545 && level.levelSweepDeg <= 38)) &&
      (ctx.phase?.phase === 'entry' || intoRollStart || ctx.seen.slant < 565 || ctx.seen.closure > 15);
    const closing = ctx.seen.closure > M.cueClosureFtps || tightTurnIn;
    const turnDir = ctx.phase?.dir || Math.sign(ctx.seen.leadBankDeg) || side || -1;
    // Prevent spurious pass-clear recovery flickers once #2 is already aft or aligned inside Lead's steady turn (estimates; Step 12.2 A3).
    const alignedRecoveryInTurn =
      ctx.phase?.phase === 'turning' &&
      ctx.seen.slant >= 520 &&
      p >= 440 &&
      (level.levelSweepDeg >= 60 ||
        (level.behindFt >= 240 && (ctx.seen.ownBankDeg ?? 0) * turnDir >= 25));
    const closeEnough =
      (ctx.seen.slant < M.cueSlantFt || tightTurnIn) &&
      !alignedRecoveryInTurn &&
      !(level.levelSweepDeg > M.skipSweepDeg && ctx.seen.slant > M.skipSlantFt);
    const minTPass = ctx.phase?.into ? M.intoTPassMinSec : M.tPassMinSec;
    // Protect active lag-abeam throughout lag and reverse while clearing (>= 180 ft or opening, estimate; Ruling 5).
    const abeamIntoWindow =
      Boolean(ctx.phase?.into || intoRollStart) &&
      ((ctx.activeTechId === 'lag-abeam' &&
        (ctx.activeTechStage === 'lag' || ctx.activeTechStage === 'reverse') &&
        (ctx.seen.slant >= 180 || ctx.seen.closure <= 0)) ||
        ((ctx.phase?.phase === 'entry' || intoRollStart) &&
          level.levelSweepDeg >= FW_WING.lagAbeam.minSweepDeg &&
          ((ctx.seen.slant >= 545 && level.levelSweepDeg <= FW_WING.lagAbeam.maxSweepDeg) ||
            (ctx.seen.slant >= FW_WING.lagAbeam.minSlantFt && level.levelSweepDeg <= 20))));
    const intentionalMove = Boolean(ctx.moveOut) || (Boolean(ctx.sideSwap) && p >= FW_WING.guard.minFt) || abeamIntoWindow;
    const inWindow =
      !intentionalMove &&
      !calmSettledInto &&
      closeEnough &&
      ((p < M.cuePassFt && closing && tPass >= minTPass && tPass <= M.cueTPassMaxSec) || tightTurnIn);
    const dwell = inWindow ? (mem.dwell ?? 0) + 1 : 0;
    const neededSteps = tightTurnIn && ctx.seen.slant < 565 ? 1 : M.dwellSteps;
    const cue = dwell >= neededSteps ? clamp01((M.cuePassFt - threatFt) / M.cueSpanFt + M.cueBase) : 0;
    return { cue, dwell };
  },

  /** Sizes the miss plan once on entry (S26). */
  plan(ctx) {
    return buildMissPlan(ctx, null);
  },

  /** Steps the active miss plan, pulling behind Lead (with oblique climbing escape when tight) then reversing early at MAX power. */
  step(ctx, state) {
    const M = FW_WING.miss;
    const { seen, normalRef } = ctx;
    const p = ctx.guard?.predFt ?? seen.slant;
    const level = levelRelOf(seen);
    const intoTurn = Boolean(state.intoTurn) || Boolean(ctx.phase?.turning && ctx.phase?.into);
    const stepSteepInto =
      intoTurn &&
      ((seen.leadG ?? 1) >= 2.35 ||
        (Math.abs(seen.leadBankDeg ?? 0) >= 66 && Math.abs(seen.leadRollDps ?? 0) < 20) ||
        (seen.slant < 565 && Math.abs(seen.leadRollDps ?? 0) >= 32));
    const revClearFt = stepSteepInto ? (M.reversePassFt ?? 300) : Math.max(M.reversePassFt ?? 300, M.academicReversePassFt ?? 395);
    const coast = intoTurn
      ? turnInCoastPass(seen, { clear3dFt: revClearFt, minPassFt: revClearFt, minAfterRollFt: revClearFt - 15, clearBehindFt: 100 })
      : null;
    const threatFt = Math.min(p, coast ? coast.minStraightFt : p);
    const stateWithInto = state.intoTurn === intoTurn ? state : { ...state, intoTurn };
    const nextState =
      state.stage !== 'reverse' && !state.passedBottom && threatFt < state.plannedPassFt - M.replanTighterFt
        ? buildMissPlan(ctx, stateWithInto)
        : { ...stateWithInto };
    const runSec = (nextState.runSec ?? 0) + STEP_SEC;
    const turnDir = ctx.phase?.dir || Math.sign(seen.leadBankDeg) || nextState.turnDir || -1;
    const turnRolledOut = intoTurn && !ctx.phase?.turning && runSec >= 0.6;

    const min3dLagFt = coast ? Math.hypot(coast.minHorizMaxGFt ?? p, Math.max(0, seen.heightFt ?? 0)) : p;
    const hDot = (seen.own?.v?.z ?? 0) - (seen.lead?.v?.z ?? 0);
    // Never flip to climbing escape mid-dive once below -35 ft, descending < -15 ft/s, or committed downward (estimates; Step 12.2 A3 / Ruling 5).
    const committedDown =
      (seen.heightFt ?? 0) < -35 ||
      hDot < -15 ||
      Boolean(nextState.vertSign < 0 && nextState.stage === 'pullBehind' && runSec >= 0.4);
    const stepClimbShare =
      intoTurn &&
      nextState.stage !== 'reverse' &&
      !committedDown &&
      (seen.heightFt ?? 0) >= -35 &&
      (seen.heightFt ?? 0) <= 135
        ? smoothstep(((M.climbHorizThreshFt ?? 310) - min3dLagFt) / Math.max(M.climbHorizSpanFt ?? 75, 1))
        : 0;
    const climbShare = (nextState.climbShare ?? 0) > 0.2
      ? Math.max(nextState.climbShare, stepClimbShare)
      : committedDown
        ? 0
        : stepClimbShare;
    const hardIntoShare = Math.max(
      nextState.hardIntoShare ?? 0,
      climbShare,
      stepSteepInto && nextState.stage !== 'reverse' ? clamp01((520 - threatFt) / 90) : 0,
    );
    const vertSign = climbShare > 0.2 ? 1 : nextState.vertSign;

    // Tight turn-in path: pull behind & outside Lead's tail (or climb obliquely when tight) until roll-through coast clears >= 300 ft behind Lead
    if (hardIntoShare > 0.35) {
      const climbReadyForCoast = climbShare <= 0.25 || seen.heightFt >= 195 || runSec >= 1.75;
      const climbClear =
        climbShare > 0.25 &&
        runSec >= 1.0 &&
        seen.closure <= 8 &&
        seen.heightFt >= 195 &&
        level.behindFt >= 75 &&
        seen.slant >= 275;
      const openedPastTail =
        climbReadyForCoast &&
        runSec >= 0.75 &&
        seen.closure <= -8 &&
        seen.slant >= 340 &&
        (level.behindFt >= 95 || seen.slant >= 650) &&
        (coast?.minAfterRollFt ?? 350) >= revClearFt - 20;
      const earlyClear =
        (climbReadyForCoast && runSec >= 0.35 && Boolean(coast?.clearBehind)) ||
        climbClear ||
        openedPastTail ||
        (climbReadyForCoast && runSec >= 1.2 && seen.slant >= 525 && level.levelSweepDeg >= 45 && seen.closure <= 5) ||
        turnRolledOut;
      const stage = nextState.stage === 'reverse' || earlyClear ? 'reverse' : 'pullBehind';

      if (stage === 'pullBehind') {
        const pullShare = hardIntoShare;
        const kiasFloorShare = smoothstep(((seen.ownKias ?? 200) - (M.climbMinKias ?? 135)) / 18);
        const effClimbShare = climbShare * kiasFloorShare;
        const pullAim = pullBehindAim(seen, turnDir, {
          aftFt: M.pullBehindAftFt,
          outFt: M.pullBehindOutFt,
          maxPullDeg: climbShare > 0.5 ? 36 : climbShare > 0.25 ? 48 : M.pullBehindDeg,
          needPullShare: Math.max(effClimbShare, clamp01((535 - threatFt) / 85)),
        });
        const chiWantedDeg = pullShare > 0.75
          ? pullAim.chiWantedDeg
          : wrapDeg(normalRef.chiWantedDeg + pullShare * wrapDeg(pullAim.chiWantedDeg - normalRef.chiWantedDeg));
        const omegaFfRadps = pullShare > 0.75
          ? pullAim.omegaFfRadps
          : (1 - pullShare) * normalRef.omegaFfRadps + pullShare * pullAim.omegaFfRadps;

        const climbHeightTargetFt =
          kiasFloorShare * Math.max(seen.heightFt + 60, (M.climbTargetFt ?? 500) * climbShare) +
          (1 - kiasFloorShare) * seen.heightFt;
        const climbBlend = smoothstep((climbShare - 0.08) / 0.25);
        const heightTargetFt = nextState.heightTargetFt + climbBlend * (climbHeightTargetFt - nextState.heightTargetFt);
        const hErr = heightTargetFt - seen.heightFt;
        const profAcc = Math.max(nextState.avFtps2, effClimbShare * (M.climbProfileG ?? 2.2) * G_FTPS2);
        const maxVRate = hErr < 0 ? (M.downRateFtps ?? 110) : climbShare > 0.15 ? (M.climbMaxRateFtps ?? 175) : M.maxRateFtps;
        const profShare = climbShare > 0.15 ? 0.85 : M.profileShare;
        const heightRateTargetFtps = heightRateProfile(hErr, profAcc, maxVRate, profShare);

        const hotCloseInto =
          climbShare <= 0.15 &&
          (coast?.minAfterRollFt ?? p) < (M.hotBleedSlantFt ?? 550) &&
          (seen.ownKias ?? 0) > seen.leadKias + (M.hotBleedOverKt ?? 8);
        const climbingPower = climbShare > 0.15;

        const ref = makeFwReference({
          ...normalRef,
          pathKind: 'aim',
          chiWantedDeg,
          omegaFfRadps,
          heightTargetFt,
          heightRateTargetFtps,
          climbEscapeShare: effClimbShare,
          speedOffsetKt: climbingPower ? FW_WING.powerBandKias : hotCloseInto ? M.bleedKt : 4,
          energyIntent: climbingPower ? M.gainIntent : hotCloseInto ? M.bleedIntent : 0.35,
          fullPowerWeight: climbingPower || !hotCloseInto ? 1 : 0,
          brakeNeed: hotCloseInto && seen.closure > 35 ? 1.2 : 0,
          brakeForceOn: false,
          urgency: Math.max(0.92, nextState.urgency),
          capChangeG: M.capBoostG * pullShare,
          aimKind: 'passClear',
          pitchOwner: 'passClear',
        });
        return {
          done: false,
          abort: false,
          state: { ...nextState, intoTurn, vertSign, hardIntoShare, climbShare, stage, runSec, turnDir, passedBottom: false, doneHoldSec: 0, returnW: 0 },
          ref,
        };
      }

      // Stage 'reverse': early reversal onto Lead's turn circle with up to 6 G, controlled overbank slice-down if high, and MAX power when stretched/opening
      const revStartHeightFt = nextState.revStartHeightFt ?? seen.heightFt;
      const returnSec = revStartHeightFt > 80 ? Math.min(FW_WING.picker.heightBlendSec, 3.2) : FW_WING.picker.heightBlendSec;
      const returnW = clamp01((nextState.returnW ?? 0) + STEP_SEC / Math.max(returnSec, 1));
      const activeHeightTargetFt = revStartHeightFt + returnW * (FW_WING.stackFt - revStartHeightFt);
      const activeHErr = activeHeightTargetFt - seen.heightFt;
      const highPerchSlice = seen.heightFt > 80 && activeHErr < 0;
      const revRateCap = highPerchSlice ? 135 : M.returnRateFtps;
      const revAcc = (highPerchSlice ? 1.15 : 0.55) * G_FTPS2;
      const heightRateTargetFtps = heightRateProfile(activeHErr, revAcc, revRateCap, highPerchSlice ? 0.8 : M.profileShare);

      const capAim = ctx.phase?.turning
        ? reversalCaptureAim(seen, normalRef, M.reverseLeadSec ?? 0.9, ctx.chiOwnDeg, turnDir)
        : { chiWantedDeg: normalRef.chiWantedDeg, omegaFfRadps: normalRef.omegaFfRadps };
      const chiErrToCap = Math.abs(wrapDeg(capAim.chiWantedDeg - (ctx.chiOwnDeg ?? capAim.chiWantedDeg)));
      const settleBlend = clamp01((22 - chiErrToCap) / 14);
      const chiWantedDeg = wrapDeg(capAim.chiWantedDeg + settleBlend * wrapDeg(normalRef.chiWantedDeg - capAim.chiWantedDeg));
      const omegaFfRadps = capAim.omegaFfRadps + settleBlend * (normalRef.omegaFfRadps - capAim.omegaFfRadps);

      const aligned =
        turnRolledOut ||
        (chiErrToCap <= 18 &&
          level.levelSweepDeg >= 18 &&
          seen.slant >= 490 &&
          (seen.heightFt <= 130 || Math.abs(seen.heightFt - FW_WING.stackFt) <= 180 || seen.slant >= 850));
      const doneHoldSec = aligned ? (nextState.doneHoldSec ?? 0) + STEP_SEC : 0;
      const done = (turnRolledOut && p >= FW_WING.guard.minFt) || doneHoldSec >= M.doneDwellSec;

      const wantRevFullPower =
        seen.slant >= 580 ||
        seen.closure < -10 ||
        (seen.slant >= 510 && (seen.ownKias ?? 200) < seen.leadKias - 2); // 510 ft estimate: avoid MAX power while still inside 500 ft bubble at neutral closure (TS-261)
      const ref = makeFwReference({
        ...normalRef,
        pathKind: ctx.phase?.turning ? 'aim' : 'line',
        chiWantedDeg,
        omegaFfRadps,
        heightTargetFt: activeHeightTargetFt,
        heightRateTargetFtps,
        climbEscapeShare: 0,
        speedOffsetKt: wantRevFullPower ? FW_WING.powerBandKias : normalRef.speedOffsetKt,
        energyIntent: wantRevFullPower ? M.gainIntent : Math.max(0, normalRef.energyIntent),
        fullPowerWeight: wantRevFullPower ? 1 : 0,
        brakeNeed: 0,
        brakeForceOn: false,
        urgency: M.reverseUrgency ?? 0.92,
        capChangeG: M.capBoostG * hardIntoShare,
        aimKind: 'passClear',
        pitchOwner: returnW >= 0.5 ? 'stack' : 'passClear',
      });
      return {
        done,
        abort: false,
        state: { ...nextState, hardIntoShare, climbShare, stage, runSec, turnDir, revStartHeightFt, passedBottom: true, doneHoldSec, returnW },
        ref,
      };
    }

    // Standard / gentle pass-clear (away turns, wings-level misses, or mild turn-ins)
    const hErr = nextState.heightTargetFt - seen.heightFt;
    const nearBottom = Math.abs(hErr) < M.bottomFt || Math.sign(hErr) !== nextState.vertSign;
    const passedBottom = nextState.passedBottom || nearBottom || seen.closure <= 0;
    const clearNow =
      passedBottom &&
      p > M.donePassFt &&
      (seen.closure <= M.cueClosureFtps || (p > M.clearSlantFt && seen.slant > M.clearSlantFt));
    const doneHoldSec = clearNow ? nextState.doneHoldSec + STEP_SEC : 0;
    const done =
      (turnRolledOut && passedBottom && p >= FW_WING.guard.taperStartFt) ||
      doneHoldSec >= M.doneDwellSec ||
      (passedBottom && seen.closure < -M.doneOpeningFtps && seen.slant > M.doneSlantFt);

    const returning = (nextState.returnW ?? 0) > 0 || (passedBottom && seen.closure <= 0);
    const returnW = returning ? clamp01((nextState.returnW ?? 0) + STEP_SEC / FW_WING.picker.entryPathSec) : 0;
    const activeHeightTargetFt = nextState.heightTargetFt + returnW * (FW_WING.stackFt - nextState.heightTargetFt);
    const activeHErr = activeHeightTargetFt - seen.heightFt;
    const maxVRate = activeHErr < 0
      ? (returning ? M.returnRateFtps : (M.downRateFtps ?? 110))
      : returning
        ? M.returnRateFtps
        : M.maxRateFtps;
    const heightRateTargetFtps = heightRateProfile(activeHErr, nextState.avFtps2, maxVRate, M.profileShare);

    const fwdShare = clamp01((M.fwdSweepDeg - level.levelSweepDeg) / M.fwdSpanDeg);
    const horizNeedShare = passedBottom ? 0 : clamp01((nextState.dqFt ?? 0) / M.dqSpanFt) * fwdShare;
    const rangeShare = passedBottom ? 0 : clamp01((M.donePassFt - seen.slant) / M.rangeSpanFt);
    const lagBiasDeg = -turnDir * FW_WING.chiMaxOutDeg * horizNeedShare * rangeShare;
    const chiWantedDeg = normalRef.chiWantedDeg + lagBiasDeg;
    const dOm = passedBottom
      ? 0
      : nextState.vertSign < 0
        ? ctx.phase?.into
          ? 0
          : -M.underFfShare * normalRef.omegaFfRadps * rangeShare
        : nextState.deltaOmegaRadps * fwdShare * rangeShare;

    const postClearGain = passedBottom && seen.closure <= 0 && (seen.slant > M.afterSlantFt || seen.leadKias - seen.ownKias > 4);
    const gentleAllowBleed = !nextState.intoTurn || (seen.ownKias ?? 0) > seen.leadKias + (M.hotBleedOverKt ?? 8);
    const ref = makeFwReference({
      ...normalRef,
      pathKind: ctx.phase?.turning ? 'aim' : 'line',
      chiWantedDeg,
      omegaFfRadps: normalRef.omegaFfRadps + dOm,
      heightTargetFt: activeHeightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt: postClearGain
        ? FW_WING.powerBandKias
        : nextState.energyIntent < 0 && gentleAllowBleed && !passedBottom && seen.closure > 0
          ? M.bleedKt
          : normalRef.speedOffsetKt,
      energyIntent: postClearGain
        ? M.gainIntent
        : passedBottom && seen.closure <= 0
          ? Math.max(0, normalRef.energyIntent)
          : gentleAllowBleed
            ? nextState.energyIntent
            : Math.max(0, normalRef.energyIntent),
      fullPowerWeight: postClearGain ? 1 : 0,
      brakeNeed: 0,
      brakeForceOn: false,
      urgency: passedBottom ? M.afterUrgency : nextState.urgency,
      capChangeG: 0,
      aimKind: 'passClear',
      pitchOwner: 'passClear',
    });

    return {
      done,
      abort: false,
      state: { ...nextState, runSec, turnDir, passedBottom, doneHoldSec, returnW },
      ref,
    };
  },
});
