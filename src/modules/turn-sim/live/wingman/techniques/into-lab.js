// Live 2-ship FW / Close -> Line Abreast open-out technique
// (B06, Step 12.8; TS-88, TS-204, TS-263; SMM 16.18 paras 49-50).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js at priority 0.25
// whenever ctx.openOutLab is active and ctx.moveOut has cleared (from FW immediately, or from Close via T8 moving-out
// at retractSlantFt ~365 ft), then hands off smoothly to the line-abreast station generator.
// Exports: FW_INTO_LAB_TECHNIQUE ({ id, priority, modes, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { DEG } from '../../../../../core/angles.js';
import { G_FTPS2 } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { IN_POSITION } from '../../bands.js';
import { KIAS_LAB } from '../../tuning.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile, profileRateC1 } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

/**
 * Live FW / Close -> LAB open-out technique (priority 0.25, modes: ['fw', 'lab']; TS-263):
 *  - Stage 1 (`'openOut'`): MAX power (TS-88), smooth 15-35° outward cut (<= 2.1 G total — never the legacy 4.6 G spike),
 *    diving smoothly to -400 ft below Lead to accelerate and open laterally cleanly.
 *  - Stage 2 (`'parallel'`): C1 roll-lag-aware turn back parallel onto targetSpacingFt with zero overshoot, climbing
 *    smoothly back to Lead's height (0 ft) while trading excess airspeed back toward 220 KIAS (<= 80% TQ once caught up,
 *    no harsh speed brakes), completing abeam inside [4,000, 6,000] ft at 0 ft height and wings level.
 */
export const FW_INTO_LAB_TECHNIQUE = Object.freeze({
  id: 'into-lab',
  priority: 0.25,
  modes: Object.freeze(['fw', 'lab']),
  maxRunSec: FW_WING.intoLab.maxRunSec,

  /** S24 cue assessment: cues immediately whenever openOutLab is commanded and moveOut has completed. */
  assess(ctx) {
    return { cue: ctx.openOutLab && !ctx.moveOut ? 1 : 0 };
  },

  /** Initializes open-out plan from ctx.openOutLab ({ side, spacingFt }). */
  plan(ctx) {
    const I = FW_WING.intoLab;
    const cmd = ctx.openOutLab ?? {};
    const side = cmd.side === 1 || cmd.side === -1 ? cmd.side : (ctx.seen.levelSide || -1);
    const targetSpacingFt = clamp(Number(cmd.spacingFt) || 5000, 1500, 10000);
    const crossFt = ctx.seen.crossFt ?? ctx.seen.levelLeftFt ?? 0;
    const outFt = side * crossFt;
    const remOutFt = targetSpacingFt - outFt;
    return {
      side,
      targetSpacingFt,
      stage: remOutFt <= I.parallelStartFt ? 'parallel' : 'openOut',
      doneHoldSec: 0,
    };
  },

  /** Steps active open-out trajectory and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    if (!ctx.openOutLab) {
      return { done: false, abort: true, state, ref: ctx.normalRef };
    }
    const I = FW_WING.intoLab;
    const seen = ctx.seen;
    const V = Math.max(ctx.V, 1);
    const ownKias = seen.ownKias ?? seen.leadKias;
    const behindFt = seen.behindFt ?? -seen.rel.fwd;
    const crossFt = seen.crossFt ?? seen.levelLeftFt;
    const side = state.side;
    const targetSpacingFt = state.targetSpacingFt;
    const outFt = side * crossFt;
    const remOutFt = targetSpacingFt - outFt;
    const vLatOut = side * V * Math.sin(ctx.chiOwnDeg * DEG);

    // Unified C1 roll-lag lateral capture law (zero steering discontinuity between 'openOut' and 'parallel').
    const aStop = G_FTPS2 * Math.tan(I.stopBankDeg * DEG);
    const closingOutShare = remOutFt * vLatOut > 0 ? 1 : 0;
    const leadRemFt = remOutFt - closingOutShare * I.rollLagSec * vLatOut;
    const effRemFt = remOutFt * leadRemFt > 0 ? leadRemFt : 0;
    const openCutDeg = clamp(20 + Math.max(0, remOutFt) / 200, I.openMinCutDeg, I.openMaxCutDeg);
    const vLatCap = V * Math.sin(openCutDeg * DEG);
    const vLatWant = profileRateC1(effRemFt, aStop, 1 / Math.max(I.latTauSec, 0.5), vLatCap);
    const chiWantedDeg = side * (Math.asin(clamp(vLatWant / V, -0.65, 0.65)) / DEG);

    // Transition 'openOut' -> 'parallel' once remaining lateral distance enters the smooth turn-back lead envelope.
    const turnBackLeadFt = (Math.max(0, vLatOut) * Math.max(0, vLatOut)) / Math.max(2 * aStop, 1) + I.rollLagSec * Math.max(0, vLatOut) + 120;
    let stage = state.stage;
    if (stage === 'openOut' && remOutFt <= Math.max(I.parallelStartFt, turnBackLeadFt)) {
      stage = 'parallel';
    }

    let heightTargetFt = 0;
    let heightRateTargetFtps = 0;
    let climbAuthority = I.parallelClimbAuth;
    let fullPowerWeight = 0;
    let targetKias = null;
    let targetKiasWeight = 0;
    let maxTorquePct = null;
    let energyIntent = 0;

    if (stage === 'openOut') {
      // Stage 1: MAX power (TS-88), smooth dive to -400 ft to accelerate and open laterally.
      heightTargetFt = I.diveFt;
      heightRateTargetFtps = heightRateProfile(heightTargetFt - seen.heightFt, 0.35 * G_FTPS2, I.diveRateFtps, 0.85);
      climbAuthority = I.diveClimbAuth;
      fullPowerWeight = clamp01((I.openMaxKias - ownKias) / 15);
      targetKias = I.openMaxKias;
      targetKiasWeight = 1 - fullPowerWeight;
      energyIntent = fullPowerWeight > 0.2 ? 1 : 0.2;
    } else {
      // Stage 2: turn back parallel, climb smoothly to Lead's height (0 ft), and manage speed smoothly onto abeam @ 220 KIAS.
      heightTargetFt = 0;
      heightRateTargetFtps = heightRateProfile(-seen.heightFt, 0.45 * G_FTPS2, I.climbRateFtps, 0.85);
      climbAuthority = I.parallelClimbAuth;
      const foreAftBiasKt = clamp(behindFt / 40, -12, 25);
      targetKias = KIAS_LAB + foreAftBiasKt;
      targetKiasWeight = 1;
      fullPowerWeight = 0;
      if (ownKias >= KIAS_LAB && behindFt < 300) {
        maxTorquePct = FW_WING.lab.recoveryTorquePct;
      }
      energyIntent = behindFt > 350 && ownKias < targetKias - 5 ? 0.5 : 0;
    }

    // Continuous closePassWeight fading 1 -> 0 across 365..600 ft slant after Close -> moving-out hand-off (0 in FW -> LAB).
    const cpRaw = clamp01(
      (FW_WING.guard.taperStartFt - seen.slant) / Math.max(FW_WING.guard.taperStartFt - FW_WING.movingOut.retractSlantFt, 1),
    );
    const closePassWeight = cpRaw * cpRaw * (3 - 2 * cpRaw);

    const [bandMin, bandMax] = IN_POSITION.labBandFt;
    const targetInStandardBand = targetSpacingFt >= bandMin && targetSpacingFt <= bandMax;
    const spacingOk =
      Math.abs(outFt - targetSpacingFt) <= I.doneSpacingTolFt &&
      (!targetInStandardBand || (outFt >= bandMin && outFt <= bandMax));
    const sweepDeg = Math.atan2(behindFt, Math.max(outFt, 1)) / DEG;
    const abeamOk = Math.abs(behindFt) <= I.doneFwdTolFt && sweepDeg >= -I.doneSweepMaxDeg && sweepDeg <= I.doneSweepMaxDeg;
    const heightOk = Math.abs(seen.heightFt) <= I.doneHeightTolFt;
    const wingsOk = Math.abs(seen.ownBankDeg ?? 0) <= I.doneBankDeg && Math.abs(ctx.chiOwnDeg) <= I.doneChiDeg;
    const speedOk = Math.abs(ownKias - KIAS_LAB) <= I.doneSpeedTolKt;
    const settledNow = stage === 'parallel' && spacingOk && abeamOk && heightOk && wingsOk && speedOk;
    const doneHoldSec = settledNow ? (state.doneHoldSec ?? 0) + STEP_SEC : 0;
    const done = doneHoldSec >= 0.25;

    const ref = makeFwReference({
      ...ctx.normalRef,
      pathKind: 'aim',
      side,
      chiWantedDeg,
      omegaFfRadps: 0,
      maxTurnG: I.maxTurnG,
      heightTargetFt,
      heightRateTargetFtps,
      climbAuthority,
      speedOffsetKt: 0,
      targetKias,
      targetKiasWeight,
      maxTorquePct,
      closePassWeight,
      fullPowerWeight,
      energyIntent,
      urgency: I.urgency,
      capChangeG: I.capBoostG,
      brakeNeed: 0,
      brakeForceOn: false,
      aimKind: `intoLab-${stage}`,
      pitchOwner: 'intoLab',
    });

    return {
      done,
      abort: false,
      state: { ...state, stage, doneHoldSec },
      ref,
    };
  },
});
