// Fighting wing T4 technique: high yo-yo (B06, Spec 7e §7.9.4; TS-233, TS-234; the review D6, 3b §7).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when inside turn with excess closure.
// Exports: FW_YOYO_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { G_FTPS2 } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

/** T4: High yo-yo ending stacked low — priority 4 in B06. */
export const FW_YOYO_TECHNIQUE = Object.freeze({
  id: 'yo-yo',
  priority: 4,
  maxRunSec: FW_WING.yoyo.maxRunSec,

  /** S24 cue assessment with slant, closure and dwell (TS-245). */
  assess(ctx, mem = {}) {
    const Y = FW_WING.yoyo;
    const closure = ctx.seen.closure;
    const predPass = ctx.guard?.predFt ?? ctx.seen.slant;
    const inWindow = ctx.phase?.phase === 'turning' &&
      (ctx.seen.slant < Y.cueSlantFt) &&
      (closure > Y.cueClosureFtps) &&
      (predPass < Y.cuePassFt || ctx.seen.sweepDeg < Y.cueSweepDeg);
    const dwellSec = inWindow ? (mem.dwellSec ?? 0) + STEP_SEC : 0;
    const cue = dwellSec >= Y.cueDwellSec ? clamp01((closure - Y.cueClosureFtps) / Y.cueSpanFtps + Y.cueBase) : 0;
    return { cue, dwellSec };
  },

  /** Sizes climb height above Lead from closure to kill (S26). */
  plan(ctx) {
    const Y = FW_WING.yoyo;
    const closureToKill = Math.max(Y.minClosureFtps, ctx.seen.closure);
    const rawClimbFt = clamp(closureToKill * Y.ftPerFtps, Y.minFt, Y.maxClimbFt);
    const horiz = Math.sqrt(Math.max(0, ctx.seen.slant ** 2 - ctx.seen.heightFt ** 2));
    const maxClimbBySlant = Math.sqrt(Math.max(0, Y.maxSlantFt ** 2 - horiz ** 2));
    const climbFt = clamp(rawClimbFt, Y.minFt, Math.min(Y.maxClimbFt, maxClimbBySlant));
    return {
      climbFt,
      stage: 'climb',
      topHoldSec: 0,
    };
  },

  /** Steps active yo-yo plan, switches climb -> descend, and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    const Y = FW_WING.yoyo;
    const closure = ctx.seen.closure;
    let stage = state.stage;
    let topHoldSec = state.topHoldSec;

    if (stage === 'climb') {
      const topHolding = closure < Y.topClosureFtps;
      topHoldSec = topHolding ? topHoldSec + STEP_SEC : 0;
      const topReached = topHoldSec >= Y.topDwellSec ||
        ctx.seen.slant >= Y.maxSlantFt - Y.topSlantMarginFt ||
        ctx.seen.heightFt >= state.climbFt - Y.topMarginFt;
      if (topReached) {
        stage = 'descend';
      }
    }

    // F8: over the top the target slides from the climb height to the stack over the picker's entry time
    // (1.5 s, as the guard's fast entries), not in one step.
    const descW = stage === 'climb' ? 0 : Math.min(1, (state.descW ?? 0) + STEP_SEC / FW_WING.picker.entryPathSec);
    const heightTargetFt = state.climbFt + descW * (FW_WING.stackFt - state.climbFt);
    const energyIntent = stage === 'climb' ? Y.upIntent : Y.downIntent;
    const urgency = Y.urgency;

    const hErr = heightTargetFt - ctx.seen.heightFt;
    const heightRateTargetFtps = heightRateProfile(hErr, G_FTPS2 * Y.profileG, Y.maxRateFtps, Y.profileShare);

    const inReturnBand = Math.abs(ctx.seen.heightFt - FW_WING.stackFt) <= Y.downEndFt;
    const closureSettled = Math.abs(closure) < Y.doneClosureFtps;
    const isDone = stage === 'descend' && inReturnBand && closureSettled;
    const done = isDone || !ctx.phase?.turning;

    const normalRef = ctx.normalRef;
    const ref = makeFwReference({
      ...normalRef,
      pathKind: 'aim',
      heightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt: energyIntent < 0 ? Y.bleedKt : normalRef.speedOffsetKt,
      energyIntent,
      urgency,
      capChangeG: 0,
      aimKind: 'yoyo',
      pitchOwner: 'yoyo',
    });

    return {
      done,
      abort: false,
      state: { ...state, stage, topHoldSec, descW },
      ref,
    };
  },
});
