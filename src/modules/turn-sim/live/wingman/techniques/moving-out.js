// Fighting wing T8 technique: expeditious moving out from close formation (B06, Spec 7e §7.9.8; TS-73, TS-241 amended).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when moving out from close
// formation (echelon, route, corner, line astern) to fighting wing.
// Exports: FW_MOVING_OUT_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { DEG } from '../../../../../core/angles.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { LINE_BACK_PER_OUT } from '../../slots.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

/**
 * T8: Expeditious moving out from close formation (TS-241 amended, the owner's ruling) — priority 8 in B06.
 *  - Unrestricted fighting-wing bank and power from frame 1 (no close-formation hand-over blend or 0.20 G level bank cap).
 *  - ~30% torque + speed brake out during fallback (never idle, avoiding TS-218 3.5 s idle spool-up lag).
 *  - Same-side (echelon, route, corner): falls back down the ~36.4° spinner-to-wingtip line through Route (~121 ft out) to
 *    ~295 ft out while trading speed for ~115 ft of climb above Lead, then straight back into the cone, retracting the speed
 *    brake and descending smoothly onto the -50 ft stack in ~10-15 s.
 *  - Cross-side or from line astern: Stage 0 ('clear') stays safely below Lead (-25 ft) on 30% TQ + speed brake while
 *    dropping clear behind Lead and crossing Lead's six onto the target side before climbing/settling into the cone.
 */
export const FW_MOVING_OUT_TECHNIQUE = Object.freeze({
  id: 'moving-out',
  priority: 8,
  maxRunSec: FW_WING.movingOut.maxRunSec,

  /** S24 cue assessment: immediate on intentional moveOut, or inside cueSlantFt (380 ft) in wings-level flight. */
  assess(ctx, mem = {}) {
    const M = FW_WING.movingOut;
    if (ctx.moveOut) return { cue: 1, dwell: M.dwellSteps };
    const inLevel = ctx.phase?.phase === 'level' && !ctx.phase?.turning && !ctx.sideSwap;
    const inWindow = inLevel && ctx.seen.slant < M.cueSlantFt;
    const dwell = inWindow ? (mem.dwell ?? 0) + 1 : 0;
    const cue = dwell >= M.dwellSteps ? 1 : 0;
    return { cue, dwell };
  },

  /** Plans move-out trajectory from close-formation station (same-side 'line' vs cross-side / astern 'clear'). */
  plan(ctx) {
    const M = FW_WING.movingOut;
    const mo = ctx.moveOut;
    const side = mo?.side === 1 || mo?.side === -1 ? mo.side : (ctx.phase?.side || ctx.seen.levelSide || -1);
    const fromKey = mo?.fromKey ?? null;
    const fromSide = mo?.fromSide ?? ctx.seen.levelSide ?? side;
    const crossFt = ctx.seen.crossFt ?? ctx.seen.levelLeftFt;
    const outNowFt = side * crossFt;
    const needClear = fromKey === 'astern' || fromSide === 0 || fromSide !== side || outNowFt < 15;
    const stage = needClear ? 'clear' : ctx.seen.slant >= M.retractSlantFt ? 'settle' : 'line';
    return {
      side,
      fromKey,
      fromSide,
      intoLab: Boolean(mo?.intoLab),
      stage,
      settleSec: stage === 'settle' ? (FW_WING.handOver?.settleReleaseSec ?? 1.0) : 0,
      doneHoldSec: 0,
    };
  },

  /** Steps active moving-out plan and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    const M = FW_WING.movingOut;
    const abort = Boolean(ctx.phase?.turning || ctx.phase?.phase === 'turning');
    const normalRef = ctx.normalRef;
    const intoLab = Boolean(state.intoLab || ctx.moveOut?.intoLab);

    const behindFt = ctx.seen.behindFt ?? -ctx.seen.rel.fwd;
    const crossFt = ctx.seen.crossFt ?? ctx.seen.levelLeftFt;
    const outFt = state.side * crossFt;
    const sweptOutFt = FW_WING.sweptFt * Math.cos(FW_WING.sweptDeg * DEG);
    const readyToSettle = ctx.seen.slant >= M.retractSlantFt || behindFt >= M.retractBehindFt;

    let stage = state.stage;
    if (stage === 'clear' && behindFt >= M.clearBehindFt && outFt >= M.clearOutFt) {
      stage = readyToSettle ? 'settle' : 'line';
    }
    if (stage === 'line' && (outFt >= M.laneDoneOutFt || readyToSettle)) {
      stage = readyToSettle ? 'settle' : 'back';
    }
    if (stage === 'back' && readyToSettle) {
      stage = 'settle';
    }
    const settleSec = stage === 'settle' ? (state.settleSec ?? 0) + STEP_SEC : 0;

    let chiWantedDeg = normalRef.chiWantedDeg;
    let heightTargetFt = FW_WING.stackFt;
    let torquePct = null;
    let torqueWeight = 0;
    const brakeForceOn = !intoLab && stage !== 'settle';
    const brakeNeed = !intoLab && stage !== 'settle' ? 1 : 0;
    let energyIntent = M.settleIntent;
    let speedOffsetKt = normalRef.speedOffsetKt;

    if (stage === 'clear') {
      // Stage 0 (cross-side or line astern): stay safely below Lead (-25 ft) on 30% TQ + speed brake, drop clear aft first,
      // then angle briskly across Lead's six toward laneOutFt (~295 ft) on the target side.
      const outTargetFt = behindFt < M.clearSafeAftFt
        ? (behindFt < 60 ? outFt : Math.max(outFt, 45))
        : M.laneOutFt;
      const eLeftFt = state.side * (outTargetFt - outFt);
      chiWantedDeg = M.crossChiMaxDeg * Math.tanh((0.12 * eLeftFt) / M.crossChiMaxDeg);
      heightTargetFt = M.clearHeightFt;
      torquePct = M.fallbackTorquePct;
      torqueWeight = 1;
      energyIntent = M.bleedIntent;
      speedOffsetKt = -FW_WING.powerBandKias;
    } else if (stage === 'line') {
      // Stage 1 (same-side): track out and back along the ~36.4° spinner-to-wingtip line through Route (~121 ft out)
      // to ~295 ft out while trading speed for ~115 ft of climb on 30% TQ + speed brake.
      const lineOutAheadFt = clamp((Math.max(0, behindFt) + 125) / LINE_BACK_PER_OUT, 125, M.laneOutFt);
      const outTargetFt = Math.max(outFt, lineOutAheadFt);
      const eLeftFt = state.side * (outTargetFt - outFt);
      chiWantedDeg = M.lineChiMaxDeg * Math.tanh((0.10 * eLeftFt) / M.lineChiMaxDeg);
      heightTargetFt = M.climbTargetFt;
      torquePct = M.fallbackTorquePct;
      torqueWeight = 1;
      energyIntent = M.bleedIntent;
      speedOffsetKt = -FW_WING.powerBandKias;
    } else if (stage === 'back') {
      // Stage 2: track back into the 30-60° cone on 30% TQ + speed brake until reaching retractSlantFt / retractBehindFt.
      const uCone = clamp01((behindFt - 180) / 240);
      const outTargetFt = M.laneOutFt + uCone * (sweptOutFt - M.laneOutFt);
      const eLeftFt = state.side * (outTargetFt - outFt);
      chiWantedDeg = FW_WING.chiMaxOutDeg * Math.tanh((0.06 * eLeftFt) / FW_WING.chiMaxOutDeg);
      heightTargetFt = M.climbTargetFt;
      torquePct = M.fallbackTorquePct;
      torqueWeight = 1;
      energyIntent = M.bleedIntent;
      speedOffsetKt = -FW_WING.powerBandKias;
    } else if (intoLab) {
      // Direct Close -> LAB hand-off at retractSlantFt (~365 ft): retract boards, release 30% TQ, avoid dipping to -50 ft stack.
      chiWantedDeg = state.side * (FW_WING.intoLab?.openMinCutDeg ?? 15);
      heightTargetFt = Math.max(0, ctx.seen.heightFt);
      torquePct = null;
      torqueWeight = 0;
      energyIntent = M.settleIntent;
      speedOffsetKt = 0;
    } else {
      // Stage 3 ('settle'): retract speed brake, smoothly release 30% TQ hold over settleReleaseSec (C5, TS-260),
      // descend smoothly onto -50 ft stack (trading stored climb energy back into airspeed), and align on the 45° swept line.
      const eLeftFt = state.side * (sweptOutFt - outFt);
      chiWantedDeg = FW_WING.chiMaxOutDeg * Math.tanh((0.05 * eLeftFt) / FW_WING.chiMaxOutDeg);
      const cosKeepUpKt = (ctx.V * (1 - Math.cos(chiWantedDeg * DEG))) / KT_TO_FTPS;
      speedOffsetKt = clamp(normalRef.speedOffsetKt + cosKeepUpKt, -FW_WING.powerBandKias, FW_WING.powerBandKias);
      heightTargetFt = FW_WING.stackFt;
      const relSec = Math.max(FW_WING.handOver?.settleReleaseSec ?? 1.0, 0.1);
      const u = clamp01(settleSec / relSec);
      const holdW = 1 - u * u * (3 - 2 * u);
      torquePct = holdW > 1e-4 ? M.fallbackTorquePct : null;
      torqueWeight = holdW > 1e-4 ? holdW : 0;
      energyIntent = M.settleIntent;
    }

    const hErr = heightTargetFt - ctx.seen.heightFt;
    const heightRateTargetFtps = heightRateProfile(hErr, G_FTPS2 * M.profileG, M.climbMaxRateFtps, M.profileShare);

    const inCone =
      stage === 'settle' &&
      ctx.seen.levelSide === state.side &&
      ctx.seen.slant >= M.doneSlantFt &&
      ctx.seen.slant <= M.settledSlantFt[1] &&
      ctx.seen.sweepDeg >= M.settledSweepDeg[0] &&
      ctx.seen.sweepDeg <= M.settledSweepDeg[1] &&
      Math.abs(ctx.seen.heightFt - FW_WING.stackFt) <= M.settledHeightFt &&
      Math.abs(ctx.seen.closure) <= M.settledClosureFtps;
    const doneHoldSec = inCone ? state.doneHoldSec + STEP_SEC : 0;
    const done = intoLab ? stage === 'settle' : doneHoldSec >= M.doneDwellSec;

    const cpRaw = stage !== 'settle'
      ? 1
      : clamp01((FW_WING.guard.taperStartFt - ctx.seen.slant) / Math.max(FW_WING.guard.taperStartFt - M.retractSlantFt, 1));
    const closePassWeight = cpRaw * cpRaw * (3 - 2 * cpRaw);

    const ref = makeFwReference({
      ...normalRef,
      pathKind: 'aim', // unrestricted bank authority (TS-241 amended)
      chiWantedDeg,
      omegaFfRadps: 0,
      heightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt,
      closePassWeight,
      energyIntent,
      urgency: M.urgency,
      capChangeG: 0,
      torquePct,
      torqueWeight,
      fullPowerWeight: 0,
      brakeNeed,
      brakeForceOn,
      aimKind: 'movingOut',
      pitchOwner: 'movingOut',
    });

    return {
      done,
      abort,
      state: { ...state, stage, settleSec, doneHoldSec },
      ref,
    };
  },
});
