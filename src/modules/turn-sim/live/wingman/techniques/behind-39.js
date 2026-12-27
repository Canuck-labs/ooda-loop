// Fighting wing T2 technique: back behind 3/9 line (B06, Spec 7e §7.9.2; TS-233, TS-234, TS-250; the review D6, 3b §7).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when ahead of Lead's 3/9 line.
// Exports: FW_BEHIND39_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { G_FTPS2 } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile, levelRelOf, pullBehindAim } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

/** T2: Back behind 3/9 line — priority 2 in B06. */
export const FW_BEHIND39_TECHNIQUE = Object.freeze({
  id: 'behind-39',
  priority: 2,
  maxRunSec: FW_WING.behind39.maxRunSec,

  /** S24 cue assessment with level-frame sweep and maxSlantFt guard (TS-250, TS-254). */
  assess(ctx, mem = {}) {
    const B = FW_WING.behind39;
    const level = levelRelOf(ctx.seen);
    const p = ctx.guard?.predFt ?? ctx.seen.slant;
    if (ctx.seen.slant > (B.maxSlantFt ?? 1100)) return { cue: 0, dwell: 0 };
    if (ctx.seen.slant > 720 && p >= FW_WING.guard.minFt) return { cue: 0, dwell: 0 };
    if (ctx.activeTechId === 'lag-abeam' && level.levelSweepDeg > -15) return { cue: 0, dwell: 0 };
    if (ctx.seen.closure < -15 && ctx.seen.slant > 560 && level.levelSweepDeg > -10) return { cue: 0, dwell: 0 };
    const aheadNow = level.levelSweepDeg < B.sweepCueDeg;
    const s = ctx.arc?.arcFt ?? ctx.seen.slant;
    const crossAheadPred = ctx.seen.slant <= 720 && level.levelSweepDeg < 12 && ctx.seen.closure > 20 && (s - ctx.seen.closure * B.lookSec < 50);
    const inWindow = aheadNow || crossAheadPred;
    const dwell = inWindow ? (mem.dwell ?? 0) + 1 : 0;
    const cue = dwell >= B.dwellSteps
      ? clamp01(aheadNow ? (B.sweepCueDeg - level.levelSweepDeg) / 15 + 0.5 : (12 - level.levelSweepDeg) / 12 + 0.5)
      : 0;
    return { cue, dwell };
  },

  /** Sizes pass depth below/above Lead (S26). */
  plan(ctx) {
    const B = FW_WING.behind39;
    const p = Math.max(0, ctx.guard?.predFt ?? ctx.seen.slant);
    const depthFt = clamp(Math.sqrt(Math.max(0, B.clearSlantFt ** 2 - p ** 2)), B.minDepthFt, B.maxDepthFt);
    const vertSign = ctx.seen.heightFt > FW_WING.yoyo.highFt ? 1 : -1;
    const heightTargetFt = vertSign > 0
      ? Math.max(depthFt, ctx.seen.heightFt + 40)
      : -Math.min(B.maxDepthFt, Math.max(depthFt, Math.max(0, -ctx.seen.heightFt) + 30));
    const turnDir = ctx.phase?.dir || Math.sign(ctx.seen.leadBankDeg) || ctx.seen.levelSide || -1;
    return {
      plannedPassFt: p,
      depthFt,
      vertSign,
      heightTargetFt,
      turnDir,
      urgency: B.urgency,
      energyIntent: B.energyIntent,
      doneHoldSec: 0,
    };
  },

  /** Steps active behind-39 plan and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    const B = FW_WING.behind39;
    const normalRef = ctx.normalRef;
    const level = levelRelOf(ctx.seen);
    const abort = ctx.seen.slant > (B.maxSlantFt ?? 1100) + 150;
    const turnDir = ctx.phase?.dir || Math.sign(ctx.seen.leadBankDeg) || ctx.seen.levelSide || state.turnDir || -1;
    const pastLine = level.behindFt > 80 && ctx.seen.closure <= 0;
    const intoPull = !pastLine && ctx.phase?.into && ctx.phase?.turning && ctx.seen.slant < 640
      ? pullBehindAim(ctx.seen, turnDir, { maxPullDeg: 105, needPullShare: 0.7 })
      : null;
    const outBiasDeg = ctx.seen.slant < 640 ? B.inCourseDeg : 35;
    const chiWantedDeg = pastLine
      ? normalRef.chiWantedDeg
      : intoPull
        ? intoPull.chiWantedDeg
        : normalRef.chiWantedDeg - turnDir * outBiasDeg;
    const omegaFfRadps = intoPull ? intoPull.omegaFfRadps : normalRef.omegaFfRadps;

    const activeHeightTargetFt = pastLine ? FW_WING.stackFt : state.heightTargetFt;
    const hErr = activeHeightTargetFt - ctx.seen.heightFt;
    const maxVRate = hErr < 0 ? B.belowRateFtps : B.maxRateFtps;
    const heightRateTargetFtps = heightRateProfile(hErr, G_FTPS2 * B.profileG, maxVRate, B.profileShare);

    const isClear = level.levelSweepDeg >= B.doneSweepDeg && ctx.seen.slant >= 500;
    const doneHoldSec = isClear ? state.doneHoldSec + STEP_SEC : 0;
    const done = (isClear && pastLine) || doneHoldSec >= B.doneDwellSec;

    const ref = makeFwReference({
      ...normalRef,
      pathKind: ctx.phase?.turning ? 'aim' : 'line',
      chiWantedDeg,
      omegaFfRadps,
      heightTargetFt: activeHeightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt: pastLine ? FW_WING.powerBandKias : state.energyIntent < 0 && ctx.seen.closure > 0 ? -6 : normalRef.speedOffsetKt,
      energyIntent: pastLine ? 1 : ctx.seen.closure > 0 ? state.energyIntent : 0,
      fullPowerWeight: pastLine ? 1 : 0,
      brakeNeed: 0,
      brakeForceOn: false,
      urgency: state.urgency,
      capChangeG: B.capBoostG ?? 2.5,
      aimKind: 'behind39',
      pitchOwner: 'behind39',
    });

    return {
      done,
      abort,
      state: { ...state, doneHoldSec, turnDir },
      ref,
    };
  },
});
