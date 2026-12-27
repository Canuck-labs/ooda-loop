// Fighting wing T3 technique: lag pursuit from abeam (B06, Spec 7e §7.9.3; TS-233, TS-234, TS-245, TS-250; the review D6, D18; R12, R14).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when Lead turns into #2 near abeam (0-35° sweep).
// Exports: FW_LAG_ABEAM_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { DEG, wrapDeg180 as wrapDeg } from '../../../../../core/angles.js';
import { G_FTPS2 } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile, levelRelOf, turnInCoastPass, pullBehindAim, reversalCaptureAim } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

/** T3: Lag pursuit from abeam — priority 3 in B06 (Spec 7e §7.9.3, SMM 12.29 Fig 12.20, SMM 16.20 para 65b(2)). */
export const FW_LAG_ABEAM_TECHNIQUE = Object.freeze({
  id: 'lag-abeam',
  priority: 3,
  maxRunSec: FW_WING.lagAbeam.maxRunSec,

  /**
   * S24 cue assessment: Lead turning or rolling into #2 while #2 is near abeam (0° <= levelSweepDeg <= 35°)
   * across L.minSlantFt..L.maxSlantFt (450-1,100 ft, zero 540-560 ft gap so s-turns never fires first, TS-250).
   */
  assess(ctx, mem = {}) {
    const L = FW_WING.lagAbeam;
    const { seen, phase } = ctx;
    const level = levelRelOf(seen);
    const nearAbeam =
      level.levelSweepDeg >= L.minSweepDeg &&
      level.levelSweepDeg <= L.maxSweepDeg &&
      (seen.slant >= Math.max(L.minSlantFt, 545) || (seen.slant >= L.minSlantFt && level.levelSweepDeg <= 20)) &&
      seen.slant <= L.maxSlantFt;
    const side = seen.levelSide || -1;
    const turnDir = phase?.dir || Math.sign(seen.leadBankDeg) || side || -1;
    const alreadyCuttingIn = -turnDir * (ctx.chiOwnDeg ?? 0) > 25;
    const intoEntry = Boolean(
      !alreadyCuttingIn &&
        phase?.into &&
        (phase?.phase === 'entry' || (phase?.phase === 'turning' && seen.slant < 680)),
    );
    const intoRollStart =
      !alreadyCuttingIn &&
      !phase?.turning &&
      (seen.leadRollDps ?? 0) * side >= L.rollCueDps &&
      (seen.leadBankDeg ?? 0) * side >= 0;
    const inWindow = nearAbeam && (intoEntry || intoRollStart);
    const dwell = inWindow ? (mem.dwell ?? 0) + 1 : 0;
    const neededSteps = seen.slant < 660 && (intoEntry || intoRollStart) ? 1 : L.dwellSteps;
    const cue = dwell >= neededSteps ? clamp01((L.maxSweepDeg - level.levelSweepDeg) / L.maxSweepDeg + L.cueBase) : 0;
    return { cue, dwell };
  },

  /**
   * Plans lag pursuit behind Lead's turning path, sizing pass depth below/above Lead from D = 625 ft clearance,
   * followed by reversing early onto Lead's turn circle at MAX power once kinematic roll-through coast clears behind Lead (TS-250).
   */
  plan(ctx) {
    const L = FW_WING.lagAbeam;
    const { seen, guard, phase } = ctx;
    const level = levelRelOf(seen);
    const turnDir = phase?.dir || Math.sign(seen.leadBankDeg) || Math.sign(seen.leadRollDps) || seen.levelSide || -1;
    const coast = turnInCoastPass(seen, { clear3dFt: 515, clearBehindFt: L.reverseArcFt });
    const pHorizEst = Math.min(
      guard?.predFt ?? seen.slant,
      coast.min3dFt,
      seen.slant * Math.sin(Math.max(level.levelSweepDeg, L.passSweepMinDeg) * DEG),
    );
    const rawDepth = Math.sqrt(Math.max(0, L.clearSlantFt * L.clearSlantFt - pHorizEst * pHorizEst));
    const depthFt = clamp(rawDepth, L.minDepthFt, L.maxDepthFt);
    const vertSign = seen.heightFt > FW_WING.yoyo.highFt ? 1 : -1;
    const heightTargetFt =
      vertSign > 0
        ? Math.max(150, seen.heightFt - 10)
        : -Math.min(L.maxDepthFt, Math.max(depthFt, Math.max(0, -seen.heightFt) + L.underMarginFt));
    return {
      stage: 'lag',
      runSec: 0,
      startSlantFt: seen.slant,
      turnDir,
      tailAimFt: L.tailAimFt,
      depthFt,
      vertSign,
      heightTargetFt,
      urgency: L.urgency,
      energyIntent: L.energyIntent,
      doneHoldSec: 0,
      backW: 0,
    };
  },

  /**
   * Steps the active lag-abeam plan (TS-245, TS-250, TS-254):
   *  - Stage 'lag': pulls velocity geometrically behind & outside Lead's tail (shallow overbank ~98°-120° if descending)
   *    at MAX power (unless genuinely hot inside 550 ft) until turnInCoastPass confirms reversing clears behind Lead.
   *  - Stage 'reverse': reverses crisply onto Lead's turn circle at MAX power and returns height toward stack.
   */
  step(ctx, state) {
    const L = FW_WING.lagAbeam;
    const { seen, phase, normalRef } = ctx;
    const runSec = (state.runSec ?? 0) + STEP_SEC;
    const level = levelRelOf(seen);
    const turnDir = phase?.dir || Math.sign(seen.leadBankDeg) || state.turnDir || -1;
    const behindFt = level.behindFt;
    const wideStart = (state.startSlantFt ?? seen.slant) >= 750;
    const clear3dFt = wideStart ? 500 : (FW_WING.miss.reversePassFt ?? 300);
    const coast = turnInCoastPass(seen, { clear3dFt, clearBehindFt: L.reverseArcFt });
    const coastReady = runSec >= 0.35 && coast.clearBehind;
    // Reversal lead for close abeam starts: begin reversing once roll-through clears behind Lead's 3/9 line instead of waiting past CPA (estimates; Ruling 5).
    const abeamEarlyClear =
      !wideStart &&
      runSec >= 0.6 &&
      coast.min3dFt >= 245 &&
      coast.minAfterRollFt >= 260 &&
      coast.behindAtMinFt >= L.reverseArcFt &&
      coast.behindAfterRollMinFt >= 120;
    const pastCpaClear =
      !wideStart &&
      runSec >= 0.7 &&
      seen.closure <= -15 &&
      behindFt >= L.reverseArcFt &&
      coast.minAfterRollFt >= 245;
    const wideSafe = runSec >= 0.7 && seen.closure <= -5 && behindFt >= L.reverseArcFt && seen.slant >= 490 && coast.minAfterRollFt >= (wideStart ? 395 : 290);
    const rolloutNow = !phase?.turning && runSec >= 0.6;
    const stage = state.stage === 'lag' && (coastReady || abeamEarlyClear || pastCpaClear || wideSafe || rolloutNow) ? 'reverse' : state.stage;

    const revStartHeightFt = stage === 'reverse' ? (state.revStartHeightFt ?? seen.heightFt) : null;
    const backW = stage === 'lag' ? 0 : Math.min(1, (state.backW ?? 0) + STEP_SEC / FW_WING.picker.entryPathSec);
    const heightTargetFt = stage === 'lag'
      ? state.heightTargetFt
      : revStartHeightFt + backW * (FW_WING.stackFt - revStartHeightFt);
    const hErr = heightTargetFt - seen.heightFt;
    const avFtps2 = (L.profileBaseG + L.profileUrgencyG * L.urgency) * G_FTPS2;
    const maxVRate = hErr < 0 ? L.maxRateFtps : L.upRateFtps;
    const heightRateTargetFtps = heightRateProfile(hErr, avFtps2, maxVRate, L.profileShare);

    // Stage 'lag': geometric pull behind & outside Lead's tail (up to ±115° off nLIn instead of saturating at 68°)
    const pullAim = pullBehindAim(seen, turnDir, {
      aftFt: L.tailAimFt,
      outFt: 220,
      maxPullDeg: L.lagMaxDeg,
      needPullShare: clamp01((550 - coast.min3dFt) / 95),
    });

    const capAim = stage === 'reverse' && phase?.turning
      ? reversalCaptureAim(seen, normalRef, L.reverseLeadSec ?? 0.9, ctx.chiOwnDeg, turnDir)
      : { chiWantedDeg: normalRef.chiWantedDeg, omegaFfRadps: normalRef.omegaFfRadps };
    const chiErrToCap = Math.abs(wrapDeg(capAim.chiWantedDeg - (ctx.chiOwnDeg ?? capAim.chiWantedDeg)));
    const settleBlend = stage === 'reverse' ? clamp01((22 - chiErrToCap) / 14) : 0;
    const revChiDeg = wrapDeg(capAim.chiWantedDeg + settleBlend * wrapDeg(normalRef.chiWantedDeg - capAim.chiWantedDeg));
    const revOmFf = capAim.omegaFfRadps + settleBlend * (normalRef.omegaFfRadps - capAim.omegaFfRadps);

    const chiWantedDeg = stage === 'lag' ? pullAim.chiWantedDeg : revChiDeg;
    const omegaFfRadps = stage === 'lag'
      ? -turnDir * Math.max(Math.abs(pullAim.omegaFfRadps), Math.abs(L.lagTurnRadps))
      : revOmFf;

    const chiErrDeg = Math.abs(wrapDeg(chiWantedDeg - (ctx.chiOwnDeg ?? chiWantedDeg)));
    const captured =
      stage === 'reverse' &&
      (!phase?.turning ||
        (level.levelSweepDeg >= L.doneSweepDeg &&
          chiErrDeg <= L.doneChiErrDeg &&
          seen.slant >= 500 &&
          seen.slant <= L.doneMaxSlantFt));
    const doneHoldSec = captured ? state.doneHoldSec + STEP_SEC : 0;
    const rolloutDone = stage === 'reverse' && (phase?.phase === 'exit' || phase?.phase === 'level') && (level.levelSweepDeg >= L.doneSweepDeg || runSec >= 0.8);
    const done = doneHoldSec >= L.doneDwellSec || rolloutDone;

    const closingFastLag =
      stage === 'lag' &&
      seen.closure > 25 &&
      (coast.minAfterRollFt ?? coast.min3dFt) < (FW_WING.miss.hotBleedSlantFt ?? 550) &&
      (seen.ownKias ?? 0) > seen.leadKias + (FW_WING.miss.hotBleedOverKt ?? 8);
    // Commit MAX power from lag entry unless genuinely hot closing inside 550 ft so #2 keeps energy through the pull-behind (Ruling 5, TS-250).
    const hardLagPower = stage === 'reverse' || !closingFastLag;
    const ref = makeFwReference({
      ...normalRef,
      pathKind: phase?.turning ? 'aim' : 'line',
      chiWantedDeg,
      omegaFfRadps,
      heightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt: hardLagPower ? FW_WING.powerBandKias : closingFastLag ? -6 : normalRef.speedOffsetKt,
      energyIntent: hardLagPower ? 1 : closingFastLag ? -0.6 : L.energyIntent,
      fullPowerWeight: hardLagPower ? 1 : 0,
      brakeNeed: 0,
      brakeForceOn: false,
      urgency: stage === 'reverse' ? (L.revUrgency ?? 0.9) : L.urgency,
      capChangeG: L.capBoostG ?? 2.5,
      aimKind: 'lagAbeam',
      pitchOwner: stage === 'lag' ? 'lagAbeam' : normalRef.pitchOwner,
    });

    return {
      done,
      abort: false,
      state: {
        ...state,
        stage,
        runSec,
        turnDir,
        revStartHeightFt,
        doneHoldSec,
        backW,
      },
      ref,
    };
  },
});
