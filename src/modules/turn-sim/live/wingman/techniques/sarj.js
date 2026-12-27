// Fighting wing T9 technique: 2-ship straight-ahead rejoin onto Lead's six, ~500 ft wings-level vector straight toward
// Route on the prop-spinner-to-wingtip line, and parallel Route-lane hand-over into Phase 2 close capture
// (B06, Spec 7d §2; SMM 12.26 paras 62-63, Fig 12.17; EFIG p. 371; TS-239, TS-240, TS-242, TS-243, TS-247, TS-249).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when ctx.rejoin.kind === 'sarj'.
// Exports: FW_SARJ_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { DEG, wrapPi, wrapDeg180 as wrapDeg } from '../../../../../core/angles.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { pairSlot } from '../../slots.js';
import { FW_WING } from '../../wing-moves.js';
import { makeFwReference, heightRateProfile, profileRateC1, chiFromPsi } from '../fw-reference.js';
import { brakingCapacities, plannedOvertakeKias, excessHeightKias } from '../energy.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/** Builds minimal `{ L, W }` horizontal state records from `seen`. */
function horizPair(seen, V) {
  const lv = seen.lead.v;
  const ov = seen.own.v;
  const lPsi = Math.atan2(lv.y, lv.x);
  const wPsi = Math.atan2(ov.y, ov.x);
  return {
    L: { xFt: seen.lead.p.x, yFt: seen.lead.p.y, headingRad: lPsi, tasFtps: Math.max(Math.hypot(lv.x, lv.y), 1) },
    W: { xFt: seen.own.p.x, yFt: seen.own.p.y, headingRad: wPsi, tasFtps: Math.max(V, 1) },
  };
}

/**
 * C1 roll-lag-aware lateral line capture along Lead's straight heading `L.headingRad` toward `targetLeftFt`,
 * preventing cross-line overshoot across Lead's six or past Route's 120.9 ft lane (`TS-249`, `TS-254`).
 */
function straightLanePsi(L, W, V, crossFt, targetLeftFt, stopBankDeg, rollLagSec, tauSec) {
  const latErrFt = crossFt - targetLeftFt;
  const vLat = V * Math.sin(wrapPi(W.headingRad - L.headingRad));
  const closingShare = latErrFt * vLat < 0 ? 1 : 0;
  const leadLatErrFt = latErrFt + closingShare * rollLagSec * vLat;
  const effErrFt = latErrFt * leadLatErrFt > 0 ? leadLatErrFt : 0;
  const aStop = G_FTPS2 * Math.tan(stopBankDeg * DEG);
  const kP = 1 / Math.max(tauSec, 0.5);
  const cWant = profileRateC1(-effErrFt, aStop, kP, 0.45 * V);
  return L.headingRad + Math.asin(clamp(cWant / Math.max(V, 1), -0.45, 0.45));
}

/** Computes the latched wings-level world cut angle (deg) from `~500 ft` on Lead's six straight toward Route's 120.9 ft lane. */
function computeRouteVectorCutDeg(S, sBid, behindFt, crossFt, routeOutFt, V, ownKias, L) {
  const aimBehindFt = Math.max(215, S.gateBehindFt + 15);
  const dxFt = Math.max(110, behindFt - aimBehindFt);
  const dyFt = Math.max(20, routeOutFt - sBid * crossFt);
  const vCloseNow = Math.max(14, V - L.tasFtps);
  const vCloseGate = S.gateOverKt * KT_TO_FTPS;
  const vClosePlan = Math.max(18, 0.6 * vCloseNow + 0.4 * vCloseGate);
  const tRemSec = dxFt / vClosePlan;
  const vLatWant = dyFt / Math.max(tRemSec, 2.2);
  const rawCutDeg = Math.asin(clamp(vLatWant / Math.max(V, 1), 0, 0.25)) / DEG;
  const maxCutDeg = behindFt < 430 ? Math.max(S.bidCutMaxDeg, 7.5) : S.bidCutMaxDeg;
  return sBid * clamp(rawCutDeg, S.bidCutMinDeg, maxCutDeg);
}

/**
 * T9: Live 2-ship Straight-Ahead Rejoin (TS-239, TS-240, TS-242, TS-243, TS-247, TS-249, TS-254, TS-263, Step 12.4/12.8) — priority 0.2 in B06.
 *  1. Room when near Lead (`|crossFt| <= 550 ft`) and tight (< 520 ft slant or < 380 ft aft while > 60 ft off six) or ahead of / near
 *     Lead's 3/9 line (< 80 ft aft, estimate): hold outside (>= 115 ft) and below (-35 ft) until >= 100 ft aft, then ease back before bidding out.
 *     Wide LAB starts (`|crossFt| > 550 ft`) bypass `'room'` and turn smoothly behind Lead's six (`TS-263`).
 *  2. Collapse & Six overtake (TS-239, TS-254, TS-263): immediate MAX power into +25 KIAS overtake tapering smoothly on the shared
 *     half-rollback energy profile (Ruling 2) to 10 kt walking pace (Ruling 3), with C1 roll-lag-damped collapse onto Lead's six
 *     (`|crossFt| <= 10 ft`, zero wrong-side overshoot).
 *  3. ~500 ft Direct-to-Route Wings-Level Vector (SMM Fig 12.17 pt 2-3): smooth C1 cross-fade onto the cut toward Route
 *     (`±120.9 ft`) and smooth `wingsLevelShare` lock until reaching Route's lateral lane.
 *  4. Parallel Route-Lane Alignment (`stage === 'lane'`): smooth C1 roll parallel on Route's `±120.9 ft` lane at 10 kt true closure
 *     (7 kt for Route) and bumpless hand-over to Phase 2 close capture.
 */
export const FW_SARJ_TECHNIQUE = Object.freeze({
  id: 'sarj',
  priority: 0.2,
  modes: Object.freeze(['fw', 'lab']),
  maxRunSec: FW_WING.sarj.maxRunSec,

  /** S24 cue assessment: active whenever a live straight-ahead rejoin is commanded. */
  assess(ctx) {
    return { cue: ctx.rejoin?.kind === 'sarj' ? 1 : 0 };
  },

  /** Initializes SARJ stage machine ('room' -> 'six' -> 'bid' -> 'lane'). */
  plan(ctx) {
    const S = FW_WING.sarj;
    const rj = ctx.rejoin;
    const behindFt = ctx.seen.behindFt ?? 600;
    const crossFt = ctx.seen.crossFt ?? 0;
    // Enter 'room' strictly on near-Lead starts (|crossFt| <= 550 ft) when tight off-six OR ahead of / within 80 ft aft of 3/9.
    // Wide LAB starts (4,000-6,000 ft abeam) collapse directly behind Lead's six (TS-263).
    const tightStart =
      !rj.trail &&
      Math.abs(crossFt) <= 550 &&
      (behindFt < 80 || (Math.abs(crossFt) > 60 && (ctx.seen.slant < 520 || behindFt < 380)));
    const sBid = rj.to === 'astern' ? 0 : (rj.sTo || rj.fromSide || 1);
    const route = pairSlot('route', sBid || 1, rj.spacingFt ?? 6000);
    const decisionFt = rj.to === 'fw'
      ? FW_WING.trj.trailFwHandFt
      : rj.to === 'astern'
        ? Math.abs(route.left) / Math.cos(S.lineDeg * DEG)
        : S.gateBehindFt;
    const roomOutSide = Math.abs(crossFt) > 5 ? Math.sign(crossFt) : (sBid || rj.fromSide || 1);
    const wideStart = Math.abs(crossFt) > 650;
    return {
      stage: tightStart ? 'room' : 'six',
      wideStart,
      sBid,
      roomOutSide,
      decisionFt,
      bidCutDeg: null,
      cutAligned: false,
      wingsLevelShare: 0,
      prevStageChiDeg: null,
      stageBlendW: 1,
      captureReady: false,
      captureSide: sBid,
      startBehindFt: behindFt,
    };
  },

  /** Steps active SARJ stage machine and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    if (ctx.rejoin?.kind !== 'sarj') {
      return { done: false, abort: true, state, ref: ctx.normalRef };
    }
    const S = FW_WING.sarj;
    const rj = ctx.rejoin;
    const seen = ctx.seen;
    const V = Math.max(ctx.V, 1);
    const ownKias = seen.ownKias ?? seen.leadKias;
    const altFt = (Number.isFinite(seen.own?.p?.z) ? seen.own.p.z : 8000) + (ctx.densityAltOffsetFt ?? 0);
    const config = ctx.config ?? null;
    const cap = brakingCapacities(ownKias, altFt, 1, config);
    const behindFt = seen.behindFt ?? -seen.rel.fwd;
    const crossFt = seen.crossFt ?? seen.levelLeftFt;
    const { L, W } = horizPair(seen, V);
    const routeOutFt = Math.abs(pairSlot('route', state.sBid || 1, rj.spacingFt ?? 6000).left);
    const sixSightFt = -Math.max(S.sixSightMinFt, Math.max(S.vectorAtFt, behindFt) * Math.tan(S.sixSightDeg * DEG));

    let stage = state.stage;
    let bidCutDeg = state.bidCutDeg;
    let cutAligned = state.cutAligned;
    let prevStageChiDeg = state.prevStageChiDeg ?? null;
    let stageBlendW = state.stageBlendW ?? 1;

    if (stage === 'room') {
      if (behindFt >= 540 || (Math.abs(crossFt) <= 30 && behindFt >= 440)) {
        stage = 'six';
        prevStageChiDeg = state.lastChiDeg ?? ctx.chiOwnDeg;
        stageBlendW = 0;
      }
    }

    if (stage === 'six' && rj.to !== 'astern' && rj.to !== 'fw') {
      const onSix = Math.abs(crossFt) <= S.sixOnFt && Math.abs(ctx.chiOwnDeg) <= S.sixHeadingDeg;
      const onTargetSide = state.sBid * crossFt >= -S.sixOnFt && Math.abs(crossFt) <= 40;
      const closingAlongFtps = Math.max(0, V * Math.cos(ctx.chiOwnDeg * DEG) - L.tasFtps);
      const bidTriggerFt = S.vectorAtFt + closingAlongFtps * S.bidLeadSec;
      if ((onSix && behindFt <= bidTriggerFt) || (onTargetSide && behindFt <= S.vectorAtFt - 15)) {
        stage = 'bid';
        bidCutDeg = computeRouteVectorCutDeg(S, state.sBid, behindFt, crossFt, routeOutFt, V, ownKias, L);
        cutAligned = false;
        prevStageChiDeg = state.lastChiDeg ?? ctx.chiOwnDeg;
        stageBlendW = 0;
      }
    }

    if (stage === 'bid' && state.sBid) {
      const vLatOut = state.sBid * V * Math.sin(wrapPi(W.headingRad - L.headingRad));
      const captureOutFt = routeOutFt - (S.laneCaptureFt + S.laneLeadSec * Math.max(0, vLatOut));
      if (state.sBid * crossFt >= captureOutFt) {
        stage = 'lane';
        prevStageChiDeg = state.lastChiDeg ?? ctx.chiOwnDeg;
        stageBlendW = 0;
      }
    }

    // Strictly 0 on all near-Lead/FW starts (|crossFt| <= 650 ft -> wideStart === false); smooth 1 -> 0 as wide LAB collapses onto six.
    const wideShare = stage === 'six' && state.wideStart
      ? smoothstep((Math.abs(crossFt) - 250) / 350)
      : stage === 'six'
        ? smoothstep((Math.abs(crossFt) - 650) / 450)
        : 0;

    let rawChiWantedDeg = 0;
    let wantWingsLevel = 0;
    let heightTargetFt = sixSightFt;
    let dRemFt = Math.max(0, behindFt - state.decisionFt);
    let speedOffsetKt = 0;
    let energyIntent = 0.5;
    let brakeNeed = 0;
    const gateKt = rj.to === 'fw' ? 0 : rj.to === 'route' ? FW_WING.trj.routeGateOverKt : S.gateOverKt;

    if (stage === 'room') {
      // C1-smooth blend across 90..130 ft behind Lead's 3/9 line (estimates; TS-234/TS-254): ahead of / near 3/9 holds
      // latched outer side (>= FW_WING.overshoot.laneOutFt = 115 ft) and strictly below (passDepthFt = -35 ft, SMM 12.27 para 65)
      // while slowing decisively; past 130 ft aft matches the standard behind-3/9 room profile identically.
      const uAhead = clamp01((130 - behindFt) / 40);
      const aheadShare = uAhead * uAhead * (3 - 2 * uAhead);
      const outSide = state.roomOutSide || (Math.abs(crossFt) > 5 ? Math.sign(crossFt) : (state.sBid || rj.fromSide || 1));
      const outGoalFt = outSide * Math.max(Math.abs(crossFt), FW_WING.overshoot.laneOutFt);
      const targetLeftFt = aheadShare * outGoalFt;
      const psiWant = straightLanePsi(L, W, V, crossFt, targetLeftFt, S.sixStopBankDeg, S.sixRollLagSec, S.sixSettleSec);
      rawChiWantedDeg = chiFromPsi(psiWant, seen);
      const lowTargetFt = Math.min(sixSightFt, FW_WING.overshoot.passDepthFt);
      heightTargetFt = sixSightFt + aheadShare * (lowTargetFt - sixSightFt);
      const roomShortFt = Math.max(0, 550 - behindFt);
      const baseSpeedKt = -Math.min(6, roomShortFt * 0.12);
      const baseIntent = baseSpeedKt < -1 ? -0.3 : 0;
      speedOffsetKt = baseSpeedKt + aheadShare * (-15 - baseSpeedKt);
      energyIntent = baseIntent + aheadShare * (-0.8 - baseIntent);
      brakeNeed = aheadShare > 0.5 && ownKias > seen.leadKias - 5 ? 1.2 : 0;
    } else if (stage === 'six') {
      const fwCaptureW = rj.to === 'fw'
        ? smoothstep((1800 - Math.hypot(Math.max(0, behindFt), Math.abs(crossFt))) / 600)
        : 0;
      const targetSixLeftFt = rj.to === 'fw' ? fwCaptureW * (state.sBid || -1) * 520 : 0;
      const psiBase = straightLanePsi(L, W, V, crossFt, targetSixLeftFt, S.sixStopBankDeg, S.sixRollLagSec, S.sixSettleSec);
      if (wideShare > 1e-6) {
        // Wide LAB start (|crossFt| > 650 ft; TS-263): intercept behind Lead's tail (~1,850 ft aft on Lead's six, or ~1,100 ft aft for LAB -> FW)
        // with C1 roll-lag stopping bank so #2 arrives cleanly lined up without cutting inside 500 ft or ahead of 3/9.
        const targetAftFt = rj.to === 'fw' ? 1100 : 1850;
        const eFwd = behindFt - targetAftFt;
        const eLat = targetSixLeftFt - crossFt;
        const dGoal = Math.hypot(eFwd, eLat);
        const ux = dGoal > 1 ? eFwd / dGoal : 0;
        const uy = dGoal > 1 ? eLat / dGoal : Math.sign(eLat || -crossFt || 1);
        const bQ = 2 * L.tasFtps * ux;
        const cQ = L.tasFtps * L.tasFtps - V * V;
        const discQ = bQ * bQ - 4 * cQ;
        const sRel = discQ >= 0 ? Math.max(0, (-bQ + Math.sqrt(discQ)) / 2) : Math.max(0, -bQ / 2);
        const chiWideDeg = clamp(Math.atan2(sRel * uy, L.tasFtps + sRel * ux) / DEG, -72, 72);
        const vLatWide = V * Math.sin(chiWideDeg * DEG);
        const stopBankWide = S.sixStopBankDeg + wideShare * (58 - S.sixStopBankDeg);
        const vLatNow = V * Math.sin(wrapPi(W.headingRad - L.headingRad));
        const errCross = crossFt - targetSixLeftFt;
        const closingShare = errCross * vLatNow < 0 ? 1 : 0;
        const rollLagWide = S.sixRollLagSec + wideShare * (1.0 - S.sixRollLagSec);
        const leadErrFt = errCross + closingShare * rollLagWide * vLatNow;
        const effErrFt = errCross * leadErrFt > 0 ? leadErrFt : 0;
        const aStopWide = G_FTPS2 * Math.tan(stopBankWide * DEG);
        const tauWide = S.sixSettleSec + wideShare * (1.2 - S.sixSettleSec);
        const cStop = profileRateC1(-effErrFt, aStopWide, 1 / Math.max(tauWide, 0.5), 0.94 * V);
        const vLatCmd = Math.sign(cStop || vLatWide) * Math.min(Math.abs(cStop), Math.abs(vLatWide));
        const psiWide = L.headingRad + Math.asin(clamp(vLatCmd / Math.max(V, 1), -0.94, 0.94));
        rawChiWantedDeg = chiFromPsi(psiBase + wideShare * wrapPi(psiWide - psiBase), seen);
      } else {
        rawChiWantedDeg = chiFromPsi(psiBase, seen);
      }
      if (rj.to === 'astern') {
        const endAlt = pairSlot('astern', 0, rj.spacingFt ?? 6000).alt;
        const uAlt = 1 - clamp((behindFt - state.decisionFt) / 260, 0, 1);
        heightTargetFt = sixSightFt + uAlt * (endAlt - sixSightFt);
      } else if (rj.to === 'fw') {
        heightTargetFt = FW_WING.stackFt;
      }
      const aimBehindFt = rj.to === 'fw' ? 600 : state.decisionFt;
      const baseDRemFt = Math.max(0, behindFt - aimBehindFt);
      const wideDRemFt = rj.to === 'fw'
        ? Math.hypot(Math.max(0, behindFt - aimBehindFt), Math.abs(crossFt - targetSixLeftFt))
        : Math.max(0, Math.hypot(Math.max(0, behindFt), Math.abs(crossFt)) - state.decisionFt);
      dRemFt = wideShare > 1e-6 ? baseDRemFt + wideShare * (wideDRemFt - baseDRemFt) : baseDRemFt;
      const overGoalKt = plannedOvertakeKias({
        dRemFt,
        gateTrueClosureKt: gateKt,
        farMaxOverKias: S.overtakeKt,
        planDecelFtps2: cap.planDecelFtps2,
        turnCircleAdvFtps: 0,
        kias: ownKias,
        altFt,
      });
      const extraKt = excessHeightKias(seen.heightFt, heightTargetFt, V, ownKias);
      speedOffsetKt = overGoalKt - Math.min(extraKt, Math.max(0, ownKias + extraKt - (seen.leadKias + overGoalKt)));
      brakeNeed = extraKt > 0 ? extraKt / FW_WING.trj.highBoardsKt : 0;
      energyIntent = speedOffsetKt > ownKias - seen.leadKias + 2 ? 0.9 : 0;
    } else if (stage === 'bid') {
      const cutDeg = bidCutDeg ?? computeRouteVectorCutDeg(S, state.sBid, behindFt, crossFt, routeOutFt, V, ownKias, L);
      bidCutDeg = cutDeg;
      rawChiWantedDeg = cutDeg;
      if (
        cutAligned ||
        (state.sBid * ctx.chiOwnDeg >= Math.abs(cutDeg) - S.bidAlignDeg &&
          Math.abs(wrapPi((ctx.chiOwnDeg - cutDeg) * DEG)) / DEG <= S.bidAlignDeg + 0.4 &&
          Math.abs(seen.ownBankDeg ?? 0) <= S.bidAlignBankDeg)
      ) {
        cutAligned = true;
        wantWingsLevel = 1;
      }
      const endAlt = pairSlot(rj.to === 'corner' ? 'corner' : 'route', state.sBid, rj.spacingFt ?? 6000).alt;
      const uAlt = 1 - clamp((behindFt - state.decisionFt) / 320, 0, 1);
      heightTargetFt = sixSightFt + 0.5 * uAlt * (endAlt - sixSightFt);
      dRemFt = Math.max(0, behindFt - state.decisionFt);
      const overGoalKt = plannedOvertakeKias({
        dRemFt,
        gateTrueClosureKt: gateKt,
        farMaxOverKias: S.overtakeKt,
        planDecelFtps2: cap.planDecelFtps2,
        turnCircleAdvFtps: 0,
        kias: ownKias,
        altFt,
      });
      const extraKt = excessHeightKias(seen.heightFt, heightTargetFt, V, ownKias);
      speedOffsetKt = overGoalKt - Math.min(extraKt, Math.max(0, ownKias + extraKt - (seen.leadKias + overGoalKt)));
      brakeNeed = extraKt > 0 ? extraKt / FW_WING.trj.highBoardsKt : 0;
      energyIntent = speedOffsetKt > ownKias - seen.leadKias + 2 ? 0.7 : 0;
    } else {
      // stage === 'lane': align parallel with Lead on Route's ±120.9 ft lane ahead of Phase 2 close capture.
      const targetLeftFt = state.sBid * routeOutFt;
      const psiWant = straightLanePsi(L, W, V, crossFt, targetLeftFt, 14, 1.1, 2.2);
      rawChiWantedDeg = chiFromPsi(psiWant, seen);
      const endAlt = pairSlot(rj.to === 'corner' ? 'corner' : 'route', state.sBid, rj.spacingFt ?? 6000).alt;
      const uAlt = 1 - clamp((behindFt - state.decisionFt) / 140, 0, 1);
      heightTargetFt = sixSightFt + (0.5 + 0.5 * uAlt) * (endAlt - sixSightFt);
      dRemFt = Math.max(0, behindFt - state.decisionFt);
      const overGoalKt = plannedOvertakeKias({
        dRemFt,
        gateTrueClosureKt: gateKt,
        farMaxOverKias: S.overtakeKt,
        planDecelFtps2: cap.planDecelFtps2,
        turnCircleAdvFtps: 0,
        kias: ownKias,
        altFt,
      });
      const extraKt = excessHeightKias(seen.heightFt, heightTargetFt, V, ownKias);
      speedOffsetKt = overGoalKt - Math.min(extraKt, Math.max(0, ownKias + extraKt - (seen.leadKias + overGoalKt)));
      brakeNeed = extraKt > 0 ? extraKt / FW_WING.trj.highBoardsKt : 0;
      energyIntent = speedOffsetKt > ownKias - seen.leadKias + 2 ? 0.5 : 0;
    }

    stageBlendW = clamp01(stageBlendW + STEP_SEC / 0.55);
    const sStage = stageBlendW * stageBlendW * (3 - 2 * stageBlendW);
    const chiWantedDeg =
      prevStageChiDeg != null && stageBlendW < 1
        ? wrapDeg(prevStageChiDeg + sStage * wrapDeg(rawChiWantedDeg - prevStageChiDeg))
        : rawChiWantedDeg;

    const wlStep = STEP_SEC / 0.45;
    const prevWl = state.wingsLevelShare ?? 0;
    const wingsLevelShare = clamp01(prevWl + clamp(wantWingsLevel - prevWl, -wlStep, wlStep));
    const fullPower = stage !== 'room' && brakeNeed < 1 && speedOffsetKt > (ownKias - seen.leadKias) + 3.5;

    if (Number.isFinite(rj.minAltFt) && Number.isFinite(seen.lead?.p?.z)) {
      heightTargetFt = Math.max(heightTargetFt, rj.minAltFt - seen.lead.p.z);
    }

    // He follows a planned height path to the goal, and the height loop is given that path's height and rate. Given the goal's
    // height and the planned rate together, the loop counted the climb twice: from fighting wing he climbed at 12 ft/s on a
    // 7 ft/s plan and floated 1.5 ft above Lead on the six (2.6 ft low is the goal, TS-240).
    const pathFt = state.heightPathFt ?? seen.heightFt;
    const heightRateTargetFtps = heightRateProfile(heightTargetFt - pathFt, G_FTPS2 * S.profileG, S.maxRateFtps, S.profileShare);
    const heightPathFt = pathFt + heightRateTargetFtps * STEP_SEC;

    const fwSweepDeg = Math.atan2(behindFt, Math.max(Math.abs(crossFt), 1)) / DEG;
    const fwDone =
      rj.to === 'fw' &&
      seen.slant >= 520 &&
      seen.slant <= 850 &&
      fwSweepDeg >= 30 &&
      fwSweepDeg <= 60 &&
      Math.abs(ownKias - seen.leadKias) <= 6 &&
      Math.abs(seen.closure) <= FW_WING.trj.fwDoneClosureFtps &&
      Math.abs(seen.ownBankDeg ?? 0) <= 6;
    const gateReached =
      rj.to === 'fw'
        ? false
        : rj.to === 'astern'
          ? stage === 'six' && behindFt <= state.decisionFt + 5 && Math.abs(crossFt) <= 18
          : stage === 'lane' &&
            behindFt <= S.gateBehindFt + 12 &&
            Math.abs(crossFt - state.sBid * routeOutFt) <= S.gateLatTolFt &&
            Math.abs(ctx.chiOwnDeg) <= 5;

    const nextState = {
      ...state,
      stage,
      bidCutDeg,
      cutAligned,
      wingsLevelShare,
      prevStageChiDeg,
      stageBlendW,
      lastChiDeg: chiWantedDeg,
      heightPathFt,
      captureReady: gateReached,
    };

    const maxTurnG = wideShare > 1e-6 ? S.maxTurnG + wideShare * (1.85 - S.maxTurnG) : S.maxTurnG;
    const capChangeG = wideShare > 1e-6 ? wideShare * 1.5 : 0;

    const ref = makeFwReference({
      ...ctx.normalRef,
      pathKind: 'aim',
      side: state.sBid || ctx.normalRef.side,
      chiWantedDeg,
      omegaFfRadps: 0,
      holdWingsLevel: wingsLevelShare >= 0.99,
      wingsLevelShare,
      maxTurnG,
      heightTargetFt: heightPathFt,
      heightRateTargetFtps,
      speedOffsetKt,
      targetKias: null,
      targetKiasWeight: 0,
      maxTorquePct: null,
      rejoinWeight: 1,
      wideTurnInWeight: wideShare,
      fullPowerWeight: fullPower ? 1 : 0,
      energyIntent,
      urgency: S.urgency,
      capChangeG,
      brakeNeed,
      brakeForceOn: false,
      aimKind: 'sarj',
      pitchOwner: 'sarj',
    });

    return {
      done: gateReached || fwDone,
      abort: false,
      state: nextState,
      ref,
    };
  },
});
