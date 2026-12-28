// Fighting wing T10 technique: 2-ship turning rejoin onto the 30°-off-tail constant-"X" rejoin line (`fixedLine(60, s)`)
// with smooth Route-lane flare into the close decision gate, or frozen windscreen bearing from post-break trail
// (B06, Spec 7d §3; SMM 12.24 paras 54-59, Fig 12.15, 16.20 para 65b; TS-181-TS-187, TS-247, TS-249).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js when ctx.rejoin.kind === 'trj'.
// Exports: FW_TRJ_TECHNIQUE ({ id, priority, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { DEG, wrapPi } from '../../../../../core/angles.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../../core/units.js';
import { STEP_SEC } from '../../flight.js';
import { fixedLine, pairSlot } from '../../slots.js';
import { FW_WING } from '../../wing-moves.js';
import { dot3, sub3 } from '../../attitude.js';
import { frameOf } from '../perception.js';
import { makeFwReference, heightRateProfile, profileRateC1, chiFromPsi } from '../fw-reference.js';
import {
  brakingCapacities,
  plannedOvertakeKias,
  excessHeightKias,
  rejoinDecisionFt,
  deltaKiasToTrueFtps,
} from '../energy.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const wrapDeg = (d) => ((d + 540) % 360) - 180;
const FROZEN_TAU_SEC = 2.0; // matches 1 / K_chi (K_chi = 0.5 /s) so frozen-bearing error maps 1:1 into chiWantedDeg

/** One step of an eased follow: closes `gap` at `perS`, within `maxRate`, the rate changing at most `maxAccel`. Returns the new rate. */
function easedRate(rate, gap, perS, maxRate, maxAccel) {
  const want = clamp(perS * gap, -maxRate, maxRate);
  return rate + clamp(want - rate, -maxAccel * STEP_SEC, maxAccel * STEP_SEC);
}

/**
 * Solves `|vf + c * nW + a * mW| = V` in Lead's rotating horizontal frame for the world heading `psiWant` (rad)
 * that achieves cross-axis closure `cWant` (along unit normal `nW`) while putting remaining speed along `mW`
 * (toward `aWant`, or positive up-the-line when `aWant == null`).
 */
function solveRotatingAim(vfx, vfy, nW, mW, cWant, V, aWant = null) {
  const vfn = vfx * nW.x + vfy * nW.y;
  const cRoom = 0.92 * V;
  const c = clamp(cWant, -cRoom - vfn, cRoom - vfn);
  const bx = vfx + c * nW.x;
  const by = vfy + c * nW.y;
  const bm = bx * mW.x + by * mW.y;
  const disc = bm * bm - (bx * bx + by * by) + V * V;
  if (disc < 0) return Math.atan2(by, bx);
  const root = Math.sqrt(disc);
  const a1 = -bm + root;
  const a2 = -bm - root;
  const a = aWant == null ? a1 : (Math.abs(a1 - aWant) <= Math.abs(a2 - aWant) ? a1 : a2);
  return Math.atan2(by + a * mW.y, bx + a * mW.x);
}

/**
 * Computes the desired world heading `psiWant` to capture and hold the constant 30°-off-tail "X" line (`line30`)
 * in Lead's turning frame without roll-lag overshoot, optionally flaring onto Route's 120.9 ft wing-plane lane
 * when stopping in Route or when `decisionFt >= 175 ft` (`SMM 12.24 paras 56-58`, `TS-181-TS-183`, `TS-249`, `TS-253`, `TS-254`).
 */
function xLineAndFlareAim({ T, s, line30, at30, L, W, omegaZ, V, awayCrossing, routeSlot, wingRel, flareEnabled = true }) {
  const f = { x: Math.cos(L.headingRad), y: Math.sin(L.headingRad) };
  const l = { x: -f.y, y: f.x };
  const rx = W.xFt - L.xFt;
  const ry = W.yFt - L.yFt;
  const vfx = L.tasFtps * f.x - omegaZ * ry;
  const vfy = L.tasFtps * f.y + omegaZ * rx;
  const wx = V * Math.cos(W.headingRad);
  const wy = V * Math.sin(W.headingRad);

  const nX = { x: line30.nrm.fwd * f.x + line30.nrm.left * l.x, y: line30.nrm.fwd * f.y + line30.nrm.left * l.y };
  const mX = { x: -line30.u.fwd * f.x - line30.u.left * l.x, y: -line30.u.fwd * f.y - line30.u.left * l.y };
  const driftX = (wx - vfx) * nX.x + (wy - vfy) * nX.y;
  const upLineFtps = Math.max(0, (wx - vfx) * mX.x + (wy - vfy) * mX.y);
  const driftLeft = (wx - vfx) * l.x + (wy - vfy) * l.y;

  const aStop = G_FTPS2 * Math.tan(T.xStopBankDeg * DEG);
  const closingXShare = at30.cross * driftX < 0 ? 1 : 0;
  const leadCrossFt = at30.cross + closingXShare * T.xRollLagSec * driftX;
  const effCrossFt = at30.cross * leadCrossFt > 0 ? leadCrossFt : 0;
  const cX = profileRateC1(-effCrossFt, aStop, 1 / Math.max(T.xTauSec, 0.5), 0.92 * V);

  // Hold range when hot of the X-line outside Route's lane (or crossing > 500 ft aft on an away TRJ) so #2 lags onto
  // the 30° X-line instead of cutting across at steep beam aspect; once near/on the X-line, put remaining speed forward.
  let aWant = null;
  if (awayCrossing) {
    const capAlong = Math.max(T.awayCaptureAlongFt, T.awayMinBehindFt / Math.sin(T.lineDeg * DEG));
    aWant = (at30.along - capAlong) / 3.0;
  } else if (at30.cross > T.captureFt && at30.along < 620 && s * wingRel.left > Math.abs(routeSlot.left) + 35) {
    const holdAlong = Math.max(T.flareStartFt + 45, at30.along);
    aWant = (at30.along - holdAlong) / 2.5;
  }
  const psiX = solveRotatingAim(vfx, vfy, nX, mX, cX, V, aWant);

  if (awayCrossing || !flareEnabled) {
    return { psiWant: psiX, flareShare: 0, driftX, driftLeft, upLineFtps };
  }

  // Convex envelope flare from the 30° X-line onto Route's 120.9 ft wing-plane lane when stopping in Route or decisionFt >= 175 ft:
  const nearX = clamp01((55 - at30.cross) / 35);
  const aftGate = nearX * clamp01((T.flareStartFt - (-wingRel.fwd)) / 50);
  if (aftGate <= 1e-6) {
    return { psiWant: psiX, flareShare: 0, driftX, driftLeft, upLineFtps };
  }
  const vLeftX = (V * Math.cos(psiX) - vfx) * l.x + (V * Math.sin(psiX) - vfy) * l.y;
  const latErrFt = wingRel.left - routeSlot.left;
  const closingLatShare = latErrFt * driftLeft < 0 ? 1 : 0;
  const leadLatFt = latErrFt + closingLatShare * T.laneRollLagSec * driftLeft;
  const effLatFt = latErrFt * leadLatFt > 0 ? leadLatFt : 0;
  const cLane = profileRateC1(-effLatFt, aStop, 1 / Math.max(T.laneTauSec, 0.5), 0.92 * V);

  const flareShare = aftGate * clamp01((s * (cLane - vLeftX) + 5) / 10);
  if (flareShare <= 1e-6) {
    return { psiWant: psiX, flareShare: 0, driftX, driftLeft, upLineFtps };
  }
  const psiLane = solveRotatingAim(vfx, vfy, l, f, cLane, V, null);
  const psiWant = psiX + flareShare * wrapPi(psiLane - psiX);
  return { psiWant, flareShare, driftX, driftLeft, upLineFtps };
}

/**
 * T10: Live 2-ship Turning Rejoin (TS-181-TS-187, TS-247, TS-249, TS-253, TS-254, Step 12.4) — priority 0.2 in B06.
 *  - From fighting wing (into, away, or cross-side): captures and holds the constant 30°-off-tail "X" sight picture
 *    (`fixedLine(60, s)`) in Lead's turning frame (crossing > 500 ft behind Lead's six first on an away turn), holding
 *    Lead ~4° above #2's horizon (`lineElevDeg`) and tapering overtake smoothly down to `decisionFt` (`energy.js`
 *    `rejoinDecisionFt`, default 200 ft: flaring onto Route's `120.9 ft` lane when stopping in Route or `decisionFt >= 175 ft`,
 *    where Phase 2 flows through Route onto the 36.4° wingtip-on-prop-spinner line without stopping (the owner's ruling;
 *    SMM 12.24 para 58); a closer decision point, such as TS-253's 100 ft, slides directly onto that line).
 *  - From post-break trail (~3,800 ft back): eases Lead onto `frozenBearingDeg` (30° off #2's nose, TS-182, TS-187) with a
 *    gentle ~45° bank cap and gentle vertical profile, blending seamlessly onto the constant 30° X-line.
 */
/**
 * Lowest decision point (3D slant, ft) that still flares onto Route's 120.9 ft lane and flows through Route onto the
 * 36.4° wingtip-on-prop-spinner line without stopping (the owner's ruling; SMM 12.24 para 58):
 * sqrt(175^2 - 120.9^2) ~ 127 ft behind Lead (estimate, 12 Dec 2026, with the owner's 200 ft decision point).
 * Below it #2 holds the X line to the decision point and captures straight onto the spinner-wingtip line (TS-253's near-corner option).
 */
const ROUTE_FLARE_MIN_DECISION_FT = 175;
const TRAIL_LAT_REF_CAP_FT = 220; // cap inner-turn-circle lateral reference on > 700 ft trail branch so far-out trail doesn't over-subtract (estimate)
const EASE_IN_MAX_FT = 1250; // the far edge of fighting wing: a rejoin called inside it is eased in (easeIn)
const MIN_GATE_OVER_KIAS = 2.5; // floor on gate airspeed overtake (KIAS) inside Lead's turn so #2 never commands negative overtake while closing (estimate)

export const FW_TRJ_TECHNIQUE = Object.freeze({
  id: 'trj',
  priority: 0.2,
  modes: Object.freeze(['fw', 'lab']),
  maxRunSec: FW_WING.trj.maxRunSec,

  /** S24 cue assessment: active whenever a live turning rejoin is commanded. */
  assess(ctx) {
    return { cue: ctx.rejoin?.kind === 'trj' ? 1 : 0 };
  },

  /** Initializes TRJ state from `ctx.rejoin` (`{ to, turnSide, sTo, away, trail, spacingFt, decisionFt, carryGoalKt }`). */
  plan(ctx) {
    const T = FW_WING.trj;
    const rj = ctx.rejoin;
    const s = rj.turnSide || 1;
    const rawDecisionFt = rejoinDecisionFt(rj);
    const decisionFt = rj.to === 'fw'
      ? T.trailFwHandFt
      : rj.to === 'route'
        ? Math.max(rawDecisionFt, T.routeMinDecisionFt ?? 145)
        : rawDecisionFt;
    const ov = ctx.seen.own.v;
    const rx = ctx.seen.lead.p.x - ctx.seen.own.p.x;
    const ry = ctx.seen.lead.p.y - ctx.seen.own.p.y;
    const range0 = Math.hypot(rx, ry);
    const wPsi = Math.atan2(ov.y, ov.x);
    const bearing0 = wrapPi(Math.atan2(ry, rx) - wPsi);
    const carryGoalKt = Number.isFinite(rj.carryGoalKt)
      ? (rj.carryGoalKt > 80 ? rj.carryGoalKt - ctx.seen.leadKias : rj.carryGoalKt)
      : undefined;
    return {
      s,
      sTo: rj.sTo ?? s,
      toFw: rj.to === 'fw',
      trail: Boolean(rj.trail),
      away: Boolean(rj.away),
      decisionFt,
      fromBearing: bearing0,
      fromRangeFt: Math.max(range0, decisionFt + 1),
      crossedInside: !rj.away,
      easeIn: !rj.away && !rj.trail && range0 <= EASE_IN_MAX_FT,
      captureReady: false,
      captureSide: s,
      ...(carryGoalKt != null ? { goalKt: carryGoalKt } : {}),
    };
  },

  /** Steps active TRJ guidance and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    if (ctx.rejoin?.kind !== 'trj') {
      return { done: false, abort: true, state, ref: ctx.normalRef };
    }
    const T = FW_WING.trj;
    const rj = ctx.rejoin;
    const seen = ctx.seen;
    const V = Math.max(ctx.V, 1);
    const ownKias = seen.ownKias ?? seen.leadKias;
    const altFt = (Number.isFinite(seen.own?.p?.z) ? seen.own.p.z : 8000) + (ctx.densityAltOffsetFt ?? 0);
    const config = ctx.config ?? null;
    const cap = brakingCapacities(ownKias, altFt, 1, config);
    const behindFt = seen.behindFt ?? -seen.rel.fwd;
    const crossFt = seen.crossFt ?? seen.levelLeftFt;
    const s = state.s;
    const out = seen.planeOut ?? { x: 0, y: 0, z: 1 };

    const rawDecisionFt = rejoinDecisionFt({ ...rj, decisionFt: rj.decisionFt ?? state.decisionFt });
    const decisionFt = state.toFw
      ? T.trailFwHandFt
      : rj.to === 'route'
        ? Math.max(rawDecisionFt, T.routeMinDecisionFt ?? 145)
        : rawDecisionFt;
    const useRouteFlare = !state.toFw && (rj.to === 'route' || decisionFt >= ROUTE_FLARE_MIN_DECISION_FT);

    const lv = seen.lead.v;
    const ov = seen.own.v;
    const lPsi = Math.atan2(lv.y, lv.x);
    const wPsi = Math.atan2(ov.y, ov.x);
    const lTas = Math.max(Math.hypot(lv.x, lv.y), 1);
    const omegaSeenZ = seen.turn?.omega?.z ?? 0;
    const L = { xFt: seen.lead.p.x, yFt: seen.lead.p.y, headingRad: lPsi, tasFtps: lTas, altAboveFt: 0 };
    const W = { xFt: seen.own.p.x, yFt: seen.own.p.y, headingRad: wPsi, tasFtps: V, altAboveFt: seen.heightFt, kias: ownKias };

    // Lead's banked wing-plane coordinates of #2 for Route-lane flare or close decision gate checks.
    const leadFr = frameOf(seen.lead);
    const r3Own = sub3(seen.own.p, seen.lead.p);
    const wingRel = {
      fwd: dot3(r3Own, leadFr.nose),
      left: dot3(r3Own, leadFr.left),
      up: dot3(r3Own, leadFr.up),
    };
    const routeSlot = pairSlot('route', s, rj.spacingFt ?? 6000);

    const rxLead = L.xFt - W.xFt;
    const ryLead = L.yFt - W.yFt;
    const horizRangeFt = Math.hypot(rxLead, ryLead);
    const lineDeg = state.toFw && !state.trail ? 57 : T.lineDeg;
    const line30 = fixedLine(lineDeg, s);
    const at30 = line30.at({ fwd: -behindFt, left: crossFt });
    const crossedInside = state.crossedInside || (s * crossFt > 40 && behindFt >= 320);

    // The decision point is a 3D slant from Lead (TS-253): on Route's lane the gate sits where that slant meets the lane,
    // sqrt(d^2 - lane^2) behind Lead (200 ft -> ~159 ft back), never past the lane gate T.gateBehindFt nor inside 125 ft.
    const laneGateBehindFt = Math.sqrt(Math.max(0, decisionFt * decisionFt - routeSlot.left * routeSlot.left));
    // A decision point inside the lane gate rides Route's lane toward Route, arriving at Route's walking pace
    // (T.routeGateOverKt = 7 kt true closure); blended over 30 ft of gate from T.gateOverKt (10 kt true, Ruling 3).
    const laneRideShare = useRouteFlare && rj.to !== 'route' ? clamp01((T.gateBehindFt - laneGateBehindFt) / 30) : 0;
    const baseGateKt = rj.to === 'route'
      ? T.routeGateOverKt
      : useRouteFlare
        ? T.gateOverKt + laneRideShare * (T.routeGateOverKt - T.gateOverKt)
        : 8.5; // TS-253 near-corner direct spinner-line true closure target (kt, estimate)
    const effRouteGateBehindFt = rj.to === 'route'
      ? Math.min(T.gateBehindFt, Math.max(125, decisionFt - 20))
      : Math.min(T.gateBehindFt, Math.max(125, laneGateBehindFt));
    const minGateOverFtps = deltaKiasToTrueFtps(MIN_GATE_OVER_KIAS, ownKias, altFt);
    const maxTurnCircleAdvFtps = Math.max(0, baseGateKt * KT_TO_FTPS - minGateOverFtps);

    let chiWantedDeg;
    let omegaFfRadps;
    let maxTurnG = state.trail ? T.trailTurnG : T.maxTurnG;
    let speedOffsetKt;
    let goalKtNext = null;
    let heightTargetFt;
    let brakeNeed = 0;
    let fullPower = false;
    let energyIntent = 0.5;
    let gateReached = false;
    let fwDone = false;

    const sightDepthFt = Math.min(T.slopedMaxFt, Math.max(4, horizRangeFt * Math.tan(T.lineElevDeg * DEG)));

    if (state.trail && state.toFw) {
      // Post-break trail -> Fighting Wing: frozen 30° bearing settling smoothly onto Lead's turn circle inside the cone (TS-187).
      const bearingNow = wrapPi(Math.atan2(ryLead, rxLead) - wPsi);
      const vxRel = lTas * Math.cos(lPsi) - V * Math.cos(wPsi);
      const vyRel = lTas * Math.sin(lPsi) - V * Math.sin(wPsi);
      const losRate = (rxLead * vyRel - ryLead * vxRel) / Math.max(1, rxLead * rxLead + ryLead * ryLead);
      const settleSpanFt = Math.max(1, Math.min(T.trailSettleFt, state.fromRangeFt - decisionFt));
      const share = clamp01((state.fromRangeFt - horizRangeFt) / settleSpanFt);
      const wantBearing = state.fromBearing + share * (-s * T.frozenBearingDeg * DEG - state.fromBearing);
      const kCone = 1 - clamp01((horizRangeFt - decisionFt) / T.trailFwSlowFt);
      const rxFromLead = W.xFt - L.xFt;
      const ryFromLead = W.yFt - L.yFt;
      const stillPsi = Math.atan2(lTas * Math.sin(lPsi) + omegaSeenZ * rxFromLead, lTas * Math.cos(lPsi) - omegaSeenZ * ryFromLead);
      omegaFfRadps = (1 - kCone) * losRate + kCone * omegaSeenZ;
      const dChiRad = (1 - kCone) * wrapPi(bearingNow - wantBearing) + kCone * wrapPi(stillPsi - wPsi);
      chiWantedDeg = wrapDeg(ctx.chiOwnDeg + (dChiRad / DEG) * (1 / (FW_WING.kChiPerSec * FROZEN_TAU_SEC)));

      const dRemConeFt = Math.max(0, horizRangeFt - decisionFt);
      const overGoalKt = kCone >= 0.99
        ? 0
        : plannedOvertakeKias({
            dRemFt: dRemConeFt,
            gateTrueClosureKt: 0,
            farMaxOverKias: T.fwMaxOverKt,
            planDecelFtps2: cap.planDecelFtps2,
            turnCircleAdvFtps: 0,
            kias: ownKias,
            altFt,
          }) * (1 - 0.65 * kCone);
      heightTargetFt = (1 - kCone) * (-sightDepthFt) + kCone * FW_WING.stackFt;
      const extraKt = excessHeightKias(seen.heightFt, heightTargetFt, V, ownKias);
      speedOffsetKt = overGoalKt - Math.min(extraKt, Math.max(0, ownKias + extraKt - (seen.leadKias + overGoalKt)));
      brakeNeed = extraKt > 0 ? extraKt / T.highBoardsKt : 0;
      energyIntent = speedOffsetKt > ownKias - seen.leadKias + 2 ? 0.6 : 0;

      fwDone =
        crossedInside &&
        seen.slant >= T.fwDoneSlantFt[0] &&
        seen.slant <= T.fwDoneSlantFt[1] &&
        seen.sweepDeg >= T.fwDoneSweepDeg[0] &&
        seen.sweepDeg <= T.fwDoneSweepDeg[1] &&
        Math.abs(seen.closure) <= T.fwDoneClosureFtps;
    } else if (state.trail && horizRangeFt > 700) {
      // Post-break trail -> Close formation (far phase > 700 ft): frozen 30° bearing blending smoothly onto the constant 30° X-line.
      const bearingNow = wrapPi(Math.atan2(ryLead, rxLead) - wPsi);
      const vxRel = lTas * Math.cos(lPsi) - V * Math.cos(wPsi);
      const vyRel = lTas * Math.sin(lPsi) - V * Math.sin(wPsi);
      const losRate = (rxLead * vyRel - ryLead * vxRel) / Math.max(1, rxLead * rxLead + ryLead * ryLead);
      const settleSpanFt = Math.max(1, Math.min(T.trailSettleFt, state.fromRangeFt - decisionFt));
      const share = clamp01((state.fromRangeFt - horizRangeFt) / settleSpanFt);
      const wantBearing = state.fromBearing + share * (-s * T.frozenBearingDeg * DEG - state.fromBearing);
      const xAim = xLineAndFlareAim({
        T,
        s,
        line30,
        at30,
        L,
        W,
        omegaZ: omegaSeenZ,
        V,
        awayCrossing: false,
        routeSlot,
        wingRel,
        flareEnabled: useRouteFlare,
      });
      const blendLine = 1 - clamp01((horizRangeFt - 700) / 400);
      const chiFrozenDeg = wrapDeg(ctx.chiOwnDeg + (wrapPi(bearingNow - wantBearing) / DEG) * (1 / (FW_WING.kChiPerSec * FROZEN_TAU_SEC)));
      const chiLineDeg = chiFromPsi(xAim.psiWant, seen);
      chiWantedDeg = wrapDeg(chiFrozenDeg + blendLine * wrapDeg(chiLineDeg - chiFrozenDeg));
      omegaFfRadps = (1 - blendLine) * losRate + blendLine * dot3(seen.turn.omega, out);
      maxTurnG = T.trailTurnG + blendLine * (T.maxTurnG - T.trailTurnG);

      // Subtract inner-turn-circle geometric closure advantage on the > 700 ft trail branch too (capped at 220 ft lateral
      // when not flaring to Route) so post-break trail slows smoothly on Ruling 2's half-rollback curve without arriving hot.
      const latRefFt = useRouteFlare ? Math.abs(routeSlot.left) : Math.min(TRAIL_LAT_REF_CAP_FT, Math.max(40, Math.abs(wingRel.left)));
      const turnCircleAdvFtps = Math.min(Math.abs(omegaSeenZ) * latRefFt, maxTurnCircleAdvFtps);
      const dRemFt = Math.max(0, horizRangeFt - (useRouteFlare ? T.gateBehindFt : decisionFt));
      const overGoalKt = plannedOvertakeKias({
        dRemFt,
        gateTrueClosureKt: baseGateKt,
        farMaxOverKias: T.fwMaxOverKt,
        planDecelFtps2: cap.planDecelFtps2,
        turnCircleAdvFtps,
        kias: ownKias,
        altFt,
      });
      heightTargetFt = -sightDepthFt;
      const extraKt = excessHeightKias(seen.heightFt, heightTargetFt, V, ownKias);
      speedOffsetKt = overGoalKt - Math.min(extraKt, Math.max(0, ownKias + extraKt - (seen.leadKias + overGoalKt)));
      brakeNeed = extraKt > 0 ? extraKt / T.highBoardsKt : 0;
      energyIntent = speedOffsetKt > ownKias - seen.leadKias + 2 ? 0.7 : 0;
    } else {
      // Fighting wing -> Close formation (into, away, cross-side), LAB -> FW/Close after htrj, or < 700 ft from trail:
      // constant 30° X-line in Lead's turning frame down to `decisionFt` (or flaring onto Route's 120.9 ft lane if stopping in Route / >= 175 ft).
      const awayCrossing = state.away && !crossedInside;
      const xAim = xLineAndFlareAim({
        T,
        s,
        line30,
        at30,
        L,
        W,
        omegaZ: omegaSeenZ,
        V,
        awayCrossing,
        routeSlot,
        wingRel,
        flareEnabled: useRouteFlare,
      });
      const coneTargetFt = state.trail ? T.trailFwHandFt : 850;
      const kConeFw = state.toFw && !awayCrossing ? 1 - clamp01((horizRangeFt - coneTargetFt) / 450) : 0;
      const turnShare = awayCrossing ? 0.35 : 1.0;
      const chordRate = awayCrossing ? 0 : (omegaSeenZ * xAim.upLineFtps * Math.sin(T.lineDeg * DEG)) / V;
      if (kConeFw > 1e-6) {
        const rxFromLead = W.xFt - L.xFt;
        const ryFromLead = W.yFt - L.yFt;
        const stillPsi = Math.atan2(lTas * Math.sin(lPsi) + omegaSeenZ * rxFromLead, lTas * Math.cos(lPsi) - omegaSeenZ * ryFromLead);
        const psiCone = xAim.psiWant + kConeFw * wrapPi(stillPsi - xAim.psiWant);
        chiWantedDeg = chiFromPsi(psiCone, seen);
        omegaFfRadps = (1 - kConeFw) * (turnShare * dot3(seen.turn.omega, out) + chordRate) + kConeFw * dot3(seen.turn.omega, out);
      } else {
        chiWantedDeg = chiFromPsi(xAim.psiWant, seen);
        omegaFfRadps = turnShare * dot3(seen.turn.omega, out) + chordRate;
      }

      const latRefFt = useRouteFlare ? Math.abs(routeSlot.left) : Math.max(40, Math.abs(wingRel.left));
      const rawTurnCircleAdvFtps = awayCrossing ? 0 : Math.abs(omegaSeenZ) * latRefFt;
      const turnCircleAdvFtps = state.toFw
        ? Math.min(rawTurnCircleAdvFtps, 14 * KT_TO_FTPS)
        : Math.min(rawTurnCircleAdvFtps, maxTurnCircleAdvFtps);
      const ahead39 = -wingRel.fwd <= 0;
      const effAimFt = state.toFw ? coneTargetFt : decisionFt;
      const dRemFt = awayCrossing
        ? Math.hypot(crossFt - (-s * effAimFt * Math.cos(T.lineDeg * DEG)), behindFt - effAimFt * Math.sin(T.lineDeg * DEG))
        : useRouteFlare
          ? Math.max(0, -wingRel.fwd - effRouteGateBehindFt)
          : ahead39
            ? 0
            : Math.max(0, horizRangeFt - effAimFt);
      const rawOverKt = plannedOvertakeKias({
        dRemFt,
        gateTrueClosureKt: state.toFw ? 0 : baseGateKt,
        farMaxOverKias: T.fwMaxOverKt,
        planDecelFtps2: cap.planDecelFtps2,
        turnCircleAdvFtps,
        kias: ownKias,
        altFt,
      }) * (state.toFw ? (1 - 0.65 * kConeFw) : 1);
      // Geometry first, power as needed: hot of the X-line he lags onto it by his path (xLineAndFlareAim) holding Lead's
      // speed, not by pulling power back as well. Ahead of Lead's 3/9 line (-wingRel.fwd <= 0), command smooth slow-back
      // deceleration instead of positive overtake (estimate, mirroring awayCrossing's slow-back).
      const hotScale = awayCrossing ? 1 : clamp01(1 - (at30.cross - T.captureFt) / 70);
      const overGoalKt = awayCrossing && behindFt < T.awayMinBehindFt + 40
        ? clamp((behindFt - (T.awayMinBehindFt + 40)) / 12, -10, rawOverKt)
        : !awayCrossing && ahead39
          ? clamp((-wingRel.fwd - 40) / 12, -15, 0)
          : rawOverKt * hotScale;
      heightTargetFt = state.toFw ? (1 - kConeFw) * (-sightDepthFt) + kConeFw * FW_WING.stackFt : -sightDepthFt;
      const extraKt = excessHeightKias(seen.heightFt, heightTargetFt, V, ownKias);
      const targetOffsetKt = overGoalKt - Math.min(extraKt, Math.max(0, ownKias + extraKt - (seen.leadKias + overGoalKt)));
      // Smaller power changes earlier (the owner's ruling): his speed goal starts where he is and moves at most
      // T.goalSlewKtps, so the power comes on and off progressively rather than in steps.
      const prevGoalKt = Number.isFinite(state.goalKt) ? state.goalKt : ownKias - seen.leadKias;
      const slewKt = T.goalSlewKtps * STEP_SEC;
      speedOffsetKt = prevGoalKt + clamp(targetOffsetKt - prevGoalKt, -slewKt, slewKt);
      goalKtNext = speedOffsetKt;
      brakeNeed = extraKt > 0 ? extraKt / T.highBoardsKt : 0;
      const gapKt = speedOffsetKt - (ownKias - seen.leadKias);
      fullPower = !ahead39 && brakeNeed < 1 && gapKt > 5 && horizRangeFt > effAimFt + 120;
      energyIntent = gapKt >= 0 ? 0.75 * clamp01((gapKt - 1) / 2) : -0.4 * clamp01((-gapKt - 1) / 2);

      const chiErrDeg = Math.abs(wrapDeg(chiWantedDeg - ctx.chiOwnDeg));
      if (state.toFw) {
        gateReached = false;
        const fwSweepDeg = Math.atan2(behindFt, Math.max(Math.abs(crossFt), 1)) / DEG;
        fwDone = state.trail
          ? crossedInside &&
            seen.slant <= 800 &&
            seen.slant >= 520 &&
            behindFt >= 250 &&
            Math.abs(crossFt) >= 250 &&
            Math.abs(ownKias - seen.leadKias) <= 15
          : crossedInside &&
            seen.slant <= 920 &&
            seen.slant >= 520 &&
            fwSweepDeg >= 25 &&
            fwSweepDeg <= 65 &&
            Math.abs(seen.leadBankDeg ?? 0) <= 5 &&
            Math.abs(seen.ownBankDeg ?? 0) <= 6 &&
            Math.abs(ownKias - seen.leadKias) <= 4 &&
            Math.abs(seen.closure) <= T.fwDoneClosureFtps;
      } else {
        gateReached = useRouteFlare
          ? crossedInside &&
            at30.cross <= 45 &&
            -wingRel.fwd > 0 &&
            -wingRel.fwd <= effRouteGateBehindFt + T.gateMarginFt &&
            Math.abs(wingRel.left - routeSlot.left) <= T.gateLatTolFt &&
            Math.abs(xAim.driftLeft) <= T.gateDriftMaxFtps &&
            chiErrDeg <= T.gateCourseTolDeg
          : crossedInside &&
            at30.along > 0 &&
            -wingRel.fwd > 0 &&
            Math.abs(at30.cross) <= 32 &&
            (horizRangeFt <= decisionFt + 10 || at30.along <= decisionFt + 10) &&
            Math.abs(xAim.driftX) <= T.gateDriftMaxFtps + 4 &&
            chiErrDeg <= T.gateCourseTolDeg + 4;
      }
    }

    if (Number.isFinite(rj.minAltFt) && Number.isFinite(seen.lead?.p?.z)) {
      heightTargetFt = Math.max(heightTargetFt, rj.minAltFt - seen.lead.p.z);
    }

    // From fighting wing with Lead turning into him: build the aim and the matched turn from where he is (his own course,
    // no turn), so he rolls in once with Lead. An away turn needs its bank straight away, and from further out the line
    // moves faster than the ease can follow, so those are left alone.
    let aimRateDegps = 0;
    let turnRateDegps2 = 0;
    if (state.easeIn) {
      const aim0 = state.aimDeg ?? ctx.chiOwnDeg;
      aimRateDegps = easedRate(state.aimRateDegps ?? 0, wrapDeg(chiWantedDeg - aim0), T.aimEasePerS, T.aimRateDegps, T.aimAccelDegps2);
      chiWantedDeg = wrapDeg(aim0 + aimRateDegps * STEP_SEC);
      const turn0 = state.turnDegps ?? 0;
      turnRateDegps2 = easedRate(state.turnRateDegps2 ?? 0, omegaFfRadps / DEG - turn0, T.aimEasePerS, T.turnRateDegps2, T.turnJerkDegps3);
      omegaFfRadps = (turn0 + turnRateDegps2 * STEP_SEC) * DEG;
    }

    const profG = state.trail && horizRangeFt > 800 ? T.trailProfileG : T.fwProfileG;
    const hErr = heightTargetFt - seen.heightFt;
    const heightRateTargetFtps = heightRateProfile(hErr, G_FTPS2 * profG, T.maxRateFtps, T.profileShare);

    // Total G ceiling <= 4.5 G on 2-ship turning rejoins (TS-182; capNormal = seen.leadG + 1.5)
    const normalCapG = (seen.leadG ?? 1) + FW_WING.overLeadG;
    const capChangeG = Math.min(0, T.maxTotalG - normalCapG);

    const nextState = {
      ...state,
      decisionFt,
      crossedInside,
      captureReady: gateReached,
      goalKt: goalKtNext,
      aimDeg: chiWantedDeg,
      aimRateDegps,
      turnDegps: omegaFfRadps / DEG,
      turnRateDegps2,
    };

    const wideTurnInWeight =
      !state.trail && Math.abs(crossFt) > 650
        ? clamp01((Math.abs(crossFt) - 650) / 450)
        : 0;

    const ref = makeFwReference({
      ...ctx.normalRef,
      pathKind: 'aim',
      side: s,
      chiWantedDeg,
      omegaFfRadps,
      maxTurnG,
      heightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt,
      targetKias: null,
      targetKiasWeight: 0,
      maxTorquePct: null,
      rejoinWeight: 1,
      wideTurnInWeight,
      fullPowerWeight: fullPower ? 1 : 0,
      energyIntent,
      urgency: T.urgency,
      capChangeG,
      brakeNeed,
      brakeForceOn: false,
      aimKind: 'trj',
      pitchOwner: 'trj',
    });

    return {
      done: gateReached || fwDone,
      abort: false,
      state: nextState,
      ref,
    };
  },
});

