// Fighting wing T11 technique: live rejoin overshoot break-off and re-establishment
// (B06, Spec 7d §5; SMM 12.27 para 65, Fig 12.18; core/canopy.js; TS-110, TS-247).
// Where it fits: highest-priority technique (0.1) polled by B04 (supervisor.js stepFwPicker) during live SARJ/TRJ rejoins.
// Exports: FW_REJOIN_OVERSHOOT_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { DEG } from '../../../../../core/angles.js';
import { isLeadInCanopy } from '../../../../../core/canopy.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { WINGSPAN_FT, pairSlot } from '../../slots.js';
import { FW_WING } from '../../wing-moves.js';
import { dot3 } from '../../attitude.js';
import { makeFwReference, heightRateProfile } from '../fw-reference.js';
import {
  brakingCapacities,
  neededDecelFtps2,
  walkingPaceFtps,
  rejoinDecisionFt,
  rejoinStopBufferFt,
  rejoinClosureFtps,
} from '../energy.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** Evaluates whether #2 has lost sight of Lead behind his own canopy floor/belly during a banked turning rejoin. */
function lostCanopySight(ctx) {
  const O = FW_WING.overshoot;
  if (ctx.rejoin?.kind !== 'trj') return false;
  if ((ctx.rejoinRunSec ?? 0) < O.canopyArmSec) return false;
  const seen = ctx.seen;
  const decFt = rejoinDecisionFt(ctx.rejoin);
  const minSlantFt = Math.min(O.canopyMinSlantFt, Math.max(70, decFt + 10));
  if (seen.slant < minSlantFt || seen.slant > O.canopyMaxSlantFt) return false;
  const s = ctx.rejoin.turnSide || 1;
  const crossFt = seen.crossFt ?? seen.levelLeftFt;
  if (seen.slant > 800 || seen.heightFt <= 0 || s * crossFt <= 20 || Math.abs(seen.leadBankDeg ?? 0) < 15) return false;
  const ownPsi = Math.atan2(seen.own.v.y, seen.own.v.x);
  const ownTas = Math.max(ctx.V, 1);
  const ownClimb = seen.own.v.z;
  const ownPitchDeg = Math.asin(clamp(ownClimb / ownTas, -1, 1)) / DEG;
  const visible = isLeadInCanopy(
    {
      xFt: seen.lead.p.x,
      yFt: seen.lead.p.y,
      altAboveFt: seen.lead.p.z,
    },
    {
      xFt: seen.own.p.x,
      yFt: seen.own.p.y,
      altAboveFt: seen.own.p.z,
      headingRad: ownPsi,
      pitchDeg: ownPitchDeg,
      bankDeg: seen.ownBankDeg ?? 0,
    },
  );
  return !visible;
}

/**
 * T11: Rejoin Overshoot & Break-Off (SMM 12.27 para 65, Fig 12.18; TS-110, TS-247, TS-253, Step 12.4) — priority 0.1 in B06.
 *  - Triggers during an active rejoin (`ctx.rejoin`) when:
 *    1. Unstoppable hot closure (Ruling 1 & Ruling 3): needed deceleration (`energy.js` `neededDecelFtps2` after `brakeReactSec`)
 *       to bring true closure `max(closingFtps, overtakeFtps)` down to walking pace (10 kt = 16.878 ft/s) by `rejoinStopBufferFt`
 *       exceeds derated 1 G idle + speed-brake capacity (`cap.overshootDecelFtps2`) for `overshootDwellSec` (0.3 s), or
 *       immediately (0 dwell) on imminent unstoppable closure (`dAvail <= 1 ft`) or close-in `maxGateClosureKt` backstop;
 *    2. Close-in collision threat: predicted pass `< 1 wingspan` (33.4 ft) inside `threatSlantFt` while closing `> 10 kt`,
 *       or with any positive closure while already ahead of Lead's 3/9 line (`behindFt < 0`);
 *    3. Lost sight of Lead behind the canopy floor/belly (`core/canopy.js` `isLeadInCanopy`) once inside Lead's turn.
 *  - Stage `'clear'`: wings near level (`breakTurnG`), steps outside Lead's track/turn (`laneOutFt` > 3 wingspans) and
 *    strictly below Lead (`passDepthFt = -35 ft`, respecting `rj.minAltFt`), idle allowed + procedural speed brake
 *    (`speedOffsetKt = -20 kt`, `fullPowerWeight: 0`, `maxTorquePct: 60` — never MAX power), dropping aft until stabilized
 *    `> clearAftLengths` behind Lead.
 *  - Stage `'recover'`: releases forced speed brake and glides at gentle walking pace (`+6 kt`) to the Route/astern gate,
 *    then hands seamlessly (`captureReady = true`) into Phase 2 close capture so the rejoin finishes settled in band.
 */
export const FW_REJOIN_OVERSHOOT_TECHNIQUE = Object.freeze({
  id: 'rejoin-overshoot',
  priority: 0.1,
  modes: Object.freeze(['fw', 'lab']),
  maxRunSec: FW_WING.overshoot.maxRunSec,

  /** S24 cue assessment: preempts T9/T10 whenever a rejoin becomes hot, inside 1-wingspan threat, or loses canopy sight. */
  assess(ctx, mem = {}) {
    if (!ctx.rejoin) return { cue: 0, hotSec: 0 };
    const O = FW_WING.overshoot;
    const seen = ctx.seen;
    const wideTurnIn = (ctx.wideTurnInWeight ?? 0) > 0.5 && (seen.slant > 800 || (ctx.activeTechId === 'htrj' && seen.slant > 500));
    const ownKias = seen.ownKias ?? seen.leadKias;
    const safeKias = Math.max(ownKias, 1);
    const altFt = (Number.isFinite(seen.own?.p?.z) ? seen.own.p.z : 8000) + (ctx.densityAltOffsetFt ?? 0);
    const config = ctx.config ?? null;
    const overtakeKt = ownKias - seen.leadKias;
    const closingFtps = rejoinClosureFtps(seen);
    const decFt = rejoinDecisionFt(ctx.rejoin);
    const effStopBufferFt = rejoinStopBufferFt(ctx.rejoin);
    const closeCheckFt = ctx.rejoin?.kind === 'trj' ? Math.max(125, decFt + 65) : 255;

    // Shared 1 G braking ladder (Step 12.4, Ruling 1 & Ruling 3): compare needed deceleration of the shared closure rate
    // (rejoinClosureFtps) to walking pace (10 kt true) by effStopBufferFt after brakeReactSec (1.15 s) against derated idle +
    // boards capacity, with 0.3 s sustain dwell on moderate excess and 0 dwell when closing > 14 kt true with dAvail <= 1 ft
    // or on the close-in backstop. Wide-abeam turn-ins (> 800 ft, or > 500 ft during HTRJ reversal) gate radial closure trips (TS-263).
    const cap = brakingCapacities(safeKias, altFt, 1, config);
    const walkFtps = walkingPaceFtps();
    const aNeed = wideTurnIn ? 0 : neededDecelFtps2(seen.slant, effStopBufferFt, closingFtps, walkFtps, FW_WING.energy.brakeReactSec);
    const overEnergy = !wideTurnIn && aNeed > cap.overshootDecelFtps2;
    const hotSec = overEnergy ? (mem?.hotSec ?? 0) + STEP_SEC : 0;
    const closeHotBackstop =
      !wideTurnIn &&
      seen.slant < closeCheckFt &&
      closingFtps > O.maxGateClosureKt * KT_TO_FTPS &&
      overtakeKt > O.maxGateClosureKt - 2;
    const hotClose =
      !wideTurnIn &&
      ((!Number.isFinite(aNeed) && closingFtps > walkFtps + 4 * KT_TO_FTPS) ||
        closeHotBackstop ||
        hotSec >= FW_WING.energy.overshootDwellSec - 1e-9);

    const behindFt = seen.behindFt ?? -(seen.rel?.fwd ?? 0);
    // The guard's own predicted pass, before its quiet floor (separation.js rawPredFt): a quiet guard still lets this cue fire.
    // Ahead of Lead's 3/9 line (behindFt < 0), any positive closure onto a < 1 wingspan pass cues break-off even below threatClosureKt.
    const threatClose =
      !wideTurnIn &&
      (ctx.guard?.rawPredFt ?? ctx.guard?.predFt ?? Infinity) < WINGSPAN_FT &&
      (ctx.guard?.tPassSec ?? Infinity) <= 5 &&
      seen.slant < O.threatSlantFt &&
      (closingFtps > O.threatClosureKt * KT_TO_FTPS || (behindFt < 0 && closingFtps > 0));

    const blind = !wideTurnIn && lostCanopySight(ctx);
    return { cue: hotClose || threatClose || blind ? 1 : 0, hotSec };
  },

  /** Plans outside-and-below break-off lane (opposite Lead's turn in TRJ, or target/current outer side in SARJ). */
  plan(ctx) {
    const rj = ctx.rejoin;
    const crossFt = ctx.seen.crossFt ?? ctx.seen.levelLeftFt;
    const sOut = rj.kind === 'trj'
      ? -(rj.turnSide || 1)
      : (rj.sTo || (Math.abs(crossFt) > 5 ? Math.sign(crossFt) : rj.fromSide) || 1);
    const sRecover = rj.to === 'astern' ? 0 : (rj.kind === 'trj' ? (rj.turnSide || rj.sTo || 1) : (rj.sTo || sOut));
    return {
      stage: 'clear',
      sOut,
      sRecover,
      passedAbeam: false,
      captureReady: false,
      captureSide: sRecover,
    };
  },

  /** Steps active overshoot break-off ('clear') and re-establishment ('recover'), outputting { done, abort, state, ref }. */
  step(ctx, state) {
    if (!ctx.rejoin) {
      return { done: false, abort: true, state, ref: ctx.normalRef };
    }
    const O = FW_WING.overshoot;
    const rj = ctx.rejoin;
    const seen = ctx.seen;
    const ownKias = seen.ownKias ?? seen.leadKias;
    const behindFt = seen.behindFt ?? -seen.rel.fwd;
    const crossFt = seen.crossFt ?? seen.levelLeftFt;
    const out = seen.planeOut ?? { x: 0, y: 0, z: 1 };
    const omegaTurn = rj.kind === 'trj' ? dot3(seen.turn.omega, out) : 0;

    const minRelAltFt =
      Number.isFinite(rj.minAltFt) && Number.isFinite(seen.lead?.p?.z)
        ? rj.minAltFt - seen.lead.p.z
        : -Infinity;
    const clearHeightGateFt = Math.max(-12, minRelAltFt + 5); // +5 ft margin above terrain floor when clamped (estimate)
    const doneHeightGateFt = Math.max(-5, minRelAltFt + 5);

    let stage = state.stage;
    const passedAbeam = state.passedAbeam || behindFt < 60;
    const minClearBehindFt = Math.max(O.clearAftLengths * WINGSPAN_FT, 130);

    if (
      stage === 'clear' &&
      behindFt >= minClearBehindFt &&
      ownKias <= seen.leadKias + O.clearSpeedTolKt &&
      seen.heightFt <= clearHeightGateFt &&
      state.sOut * crossFt >= O.laneOutFt * 0.55
    ) {
      stage = 'recover';
    }

    let chiWantedDeg;
    let omegaFfRadps = 0;
    let maxTurnG;
    let heightTargetFt;
    let speedOffsetKt;
    let brakeForceOn = false;
    let energyIntent;
    let aimKind;
    let done = false;
    let captureReady = false;

    if (stage === 'clear') {
      // Step smoothly outside Lead's flight path (> 3 wingspans) and strictly below Lead (-35 ft) while bleeding speed.
      const yGoalFt = state.sOut * O.laneOutFt;
      const eLeftFt = yGoalFt - crossFt;
      chiWantedDeg = O.breakChiMaxDeg * Math.tanh((0.055 * eLeftFt) / O.breakChiMaxDeg);
      omegaFfRadps = 0.5 * omegaTurn; // shallower than Lead's turn so #2 drifts outside the turn circle (SMM 12.27 para 65)
      maxTurnG = O.breakTurnG;
      heightTargetFt = Math.min(O.passDepthFt, seen.heightFt > -15 ? -40 : O.passDepthFt);
      const stillHot = ownKias > seen.leadKias + 2;
      const needDropBack = behindFt < minClearBehindFt + 15;
      brakeForceOn = stillHot || behindFt < 75;
      speedOffsetKt = stillHot || needDropBack ? O.bleedSpeedKt : 0;
      energyIntent = -1;
      aimKind = 'overshootBreak';
    } else {
      // Stabilized > 2 ship lengths behind and below Lead: retract boards and guide smoothly behind Route/astern for capture.
      const sRec = state.sRecover;
      const goalSlot = sRec === 0 ? pairSlot('astern', 0, rj.spacingFt ?? 6000) : pairSlot('route', sRec, rj.spacingFt ?? 6000);
      const yGoalFt = goalSlot.left;
      const eLeftFt = yGoalFt - crossFt;
      const crossingSix = sRec !== 0 && sRec * crossFt < 0;
      const aftSafe = !crossingSix || behindFt >= minClearBehindFt;
      const effELeftFt = aftSafe ? eLeftFt : 0;
      chiWantedDeg = 24 * Math.tanh((0.045 * effELeftFt) / 24);
      omegaFfRadps = omegaTurn;
      maxTurnG = O.recoverTurnG;
      heightTargetFt = rj.to === 'fw' ? FW_WING.stackFt : O.recoverHeightFt;
      const targetBackFt = rj.to === 'fw' ? FW_WING.trj.trailFwHandFt : (crossingSix ? Math.max(minClearBehindFt + 20, O.recoverBehindFt) : O.recoverBehindFt);
      const backErrFt = behindFt - targetBackFt;
      speedOffsetKt = clamp(backErrFt * 0.08 + (crossingSix ? 0 : O.recoverOverKt), -10, 12);
      brakeForceOn = false;
      energyIntent = speedOffsetKt > 2 ? 0.3 : 0;
      aimKind = 'overshootRecover';

      if (rj.to === 'fw') {
        done =
          seen.slant >= FW_WING.trj.fwDoneSlantFt[0] &&
          seen.slant <= FW_WING.trj.fwDoneSlantFt[1] &&
          Math.abs(seen.closure) <= FW_WING.trj.fwDoneClosureFtps;
      } else {
        captureReady =
          !crossingSix &&
          behindFt >= O.doneBehindFt[0] &&
          behindFt <= O.doneBehindFt[1] &&
          Math.abs(yGoalFt - crossFt) <= O.doneLatTolFt &&
          Math.abs(seen.closure) <= O.doneClosureKt * KT_TO_FTPS &&
          seen.heightFt <= doneHeightGateFt;
        done = captureReady;
      }
    }

    if (minRelAltFt > -Infinity) {
      heightTargetFt = Math.max(heightTargetFt, minRelAltFt);
    }

    const hErr = heightTargetFt - seen.heightFt;
    const heightRateTargetFtps = heightRateProfile(hErr, G_FTPS2 * O.profileG, O.maxRateFtps, O.profileShare);

    const ref = makeFwReference({
      ...ctx.normalRef,
      pathKind: 'aim',
      side: state.sRecover || state.sOut,
      chiWantedDeg,
      omegaFfRadps,
      maxTurnG,
      heightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt,
      targetKias: null,
      targetKiasWeight: 0,
      rejoinWeight: 1,
      fullPowerWeight: 0,
      idleAllowedWeight: stage === 'clear' ? 1 : 0,
      maxTorquePct: stage === 'clear' ? 60 : null,
      energyIntent,
      urgency: stage === 'clear' ? O.urgency : 0.25,
      capChangeG: 0,
      brakeNeed: 0,
      brakeForceOn,
      aimKind,
      pitchOwner: 'overshoot',
    });

    return {
      done,
      abort: false,
      state: {
        ...state,
        stage,
        passedAbeam,
        captureReady,
      },
      ref,
    };
  },
});
