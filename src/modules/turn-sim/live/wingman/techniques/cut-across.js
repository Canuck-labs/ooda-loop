// Fighting wing T5 technique: cut-across (B06, Spec 7e §7.9.5; TS-233, TS-234; the review D6, 3b §7).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when stretched in turn.
// Exports: FW_CUT_ACROSS_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { G_FTPS2 } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile, levelRelOf } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

/** T5: Cut-across — priority 5 in B06. */
export const FW_CUT_ACROSS_TECHNIQUE = Object.freeze({
  id: 'cut-across',
  priority: 5,
  maxRunSec: FW_WING.cutAcross.maxRunSec,

  /** S24 cue assessment with slant, closure and dwell. */
  assess(ctx, mem = {}) {
    const C = FW_WING.cutAcross;
    const inTurn = Boolean(ctx.phase?.turning || ctx.phase?.phase === 'turning');
    const inWindow = inTurn && ctx.seen.slant > C.cueSlantFt && ctx.seen.closure <= C.cueClosureFtps;
    const dwellSec = inWindow ? (mem.dwellSec ?? 0) + STEP_SEC : 0;
    const cue = dwellSec >= C.cueDwellSec ? clamp01((ctx.seen.slant - C.cueSlantFt) / 200 + 0.5) : 0;
    return { cue, dwellSec };
  },

  /** Plans chord cut-across with inward lead-pursuit cut bias and dive (S26, TS-245). */
  plan(ctx) {
    const C = FW_WING.cutAcross;
    const normalHeight = ctx.normalRef?.heightTargetFt ?? FW_WING.stackFt;
    const heightTargetFt = Math.min(normalHeight, C.diveFt);
    return {
      chiMaxInDeg: C.chiMaxInDeg,
      heightTargetFt,
      energyIntent: C.energyIntent,
      urgency: C.urgency,
      doneHoldSec: 0,
    };
  },

  /** Steps active cut-across plan and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    const C = FW_WING.cutAcross;
    const level = levelRelOf(ctx.seen);
    const turnDir = ctx.phase?.dir || Math.sign(ctx.seen.leadBankDeg) || ctx.seen.levelSide || -1;
    const stretchShare = clamp01((ctx.seen.slant - C.doneSlantFt) / Math.max(C.cueSlantFt - C.doneSlantFt + 150, 1));
    const sweepGuard = clamp01((level.levelSweepDeg - 20) / 15);
    const inwardBiasDeg = turnDir * C.inwardCutDeg * stretchShare * sweepGuard;

    const normalRef = ctx.normalRef;
    const chiWantedDeg = normalRef.chiWantedDeg + inwardBiasDeg;

    const hErr = state.heightTargetFt - ctx.seen.heightFt;
    const heightRateTargetFtps = heightRateProfile(hErr, G_FTPS2 * C.profileG, C.maxRateFtps, C.profileShare);

    const abort = !ctx.phase?.turning || level.levelSweepDeg < 15;
    const done = ctx.seen.slant <= C.doneSlantFt || (ctx.seen.slant < C.cueSlantFt && ctx.seen.closure >= C.doneClosureFtps);

    const ref = makeFwReference({
      ...normalRef,
      pathKind: 'aim',
      chiMaxInDeg: C.chiMaxInDeg,
      chiWantedDeg,
      heightTargetFt: state.heightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt: FW_WING.powerBandKias,
      energyIntent: C.energyIntent,
      urgency: C.urgency,
      capChangeG: 0,
      aimKind: 'cutAcross',
      pitchOwner: 'cutAcross',
    });

    return {
      done,
      abort,
      state: { ...state },
      ref,
    };
  },
});
