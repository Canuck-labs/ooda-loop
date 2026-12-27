// Live 2-ship LAB hot turning rejoin (HTRJ) & away turning rejoin entry technique
// (B06, Step 12.8; SMM 16.20 para 65b, Fig 16.25; TS-182, TS-205, TS-263, the owner's ruling MAX-pointing ruling).
// Where it fits: polled and stepped by B04 (supervisor.js stepFwPicker) via techniques/index.js at priority 0.19
// whenever ctx.rejoin.kind === 'trj' && ctx.rejoin.fromLab, then hands off bumplessly to B4 trj.js.
// Exports: FW_HTRJ_TECHNIQUE ({ id, priority, modes, maxRunSec, assess, plan, step }).
// Does not: write stick, throttle, speed-brake, or loop commands directly — outputs only S24 (cue/done/abort) and S26 (reference).
import { DEG, wrapPi, wrapDeg180 as wrapDeg } from '../../../../../core/angles.js';
import { G_FTPS2 } from '../../../../../core/units.js';
import { turnRateFromBankRadPerSec, turnRateRadPerSec } from '../../../../../core/flight-math.js';
import { T6A_ROLL } from '../../../../../core/t6-performance.js';
import { STEP_SEC } from '../../flight.js';
import { LEAD_ROLL } from '../../lead-moves.js';
import { FW_WING } from '../../wing-moves.js';
import { add3, scale3 } from '../../attitude.js';
import { makeFwReference, heightRateProfile, chiFromPsi, levelRelOf } from '../fw-reference.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/**
 * Live 2-ship LAB HTRJ / away TRJ entry (priority 0.19, modes: ['fw', 'lab']; TS-263):
 *  - Into (`SMM 16.20 para 65b(2)`, the owner's ruling MAX-pointing ruling amending TS-182):
 *    1. `'point'`: MAX power, <= 4.5 G pointing turn toward Lead's nose rolled smoothly at LEAD_ROLL (90°/s, 300°/s², 0.2 s),
 *       rolling out wings-level analytically so Lead sits ~6° ahead of #2's nose.
 *    2. `'wait'`: wings level managing airspeed smoothly toward 200 KIAS (no boards) while watching Lead cross #2's nose
 *       and LOS definitely move (>= 6° past nose after >= 0.8 s wings level).
 *    3. `'reverse'`: MAX power, <= 4.5 G reversal onto Lead's 30° frozen windscreen bearing at 4° below horizon, fading
 *       `wideTurnInWeight` 1 -> 0 behind Lead's 3/9 line and handing off bumplessly to `trj.js`.
 *  - Away (`SMM 16.20 para 65b(1)`): <= 4.5 G turn behind Lead's turning tail (>= 600 ft aft on the inside), fading
 *    `wideTurnInWeight` 1 -> 0 as behindFt crosses 200..600 ft, then handing off bumplessly to `trj.js`.
 */
export const FW_HTRJ_TECHNIQUE = Object.freeze({
  id: 'htrj',
  priority: 0.19,
  modes: Object.freeze(['fw', 'lab']),
  maxRunSec: FW_WING.htrj.maxRunSec,

  /** S24 cue assessment: cues immediately whenever a live LAB turning rejoin starts (`fromLab: true`). */
  assess(ctx) {
    return { cue: ctx.rejoin?.kind === 'trj' && ctx.rejoin?.fromLab ? 1 : 0 };
  },

  /** Initializes HTRJ ('point' -> 'wait' -> 'reverse') or LAB away TRJ ('away') state. */
  plan(ctx) {
    const rj = ctx.rejoin ?? {};
    const seen = ctx.seen;
    const isAway = rj.turn === 'away' || Boolean(rj.away);
    const rx = seen.lead.p.x - seen.own.p.x;
    const ry = seen.lead.p.y - seen.own.p.y;
    const ownPsi = Math.atan2(seen.own.v.y, seen.own.v.x);
    const toLead0 = wrapPi(Math.atan2(ry, rx) - ownPsi);
    const side0 = Math.sign(toLead0) || -(rj.turnSide || -1);
    const initRangeFt = Math.hypot(rx, ry);
    return {
      isAway,
      stage: isAway ? 'away' : 'point',
      side0,
      turnSide: rj.turnSide || -side0 || -1,
      initRangeFt,
      pointSec: 0,
      waitSec: 0,
      levelSec: 0,
      revSec: 0,
      awaySec: 0,
      wingsLevelShare: 0,
    };
  },

  /** Steps active HTRJ / away LAB TRJ entry and outputs { done, abort, state, ref }. */
  step(ctx, state) {
    if (ctx.rejoin?.kind !== 'trj' || !ctx.rejoin?.fromLab) {
      return { done: false, abort: true, state, ref: ctx.normalRef };
    }
    const H = FW_WING.htrj;
    const T = FW_WING.trj;
    const rj = ctx.rejoin;
    const seen = ctx.seen;
    const V = Math.max(ctx.V, 1);
    const ownKias = seen.ownKias ?? seen.leadKias;
    const behindFt = seen.behindFt ?? -seen.rel.fwd;
    const crossFt = seen.crossFt ?? seen.levelLeftFt;

    const lv = seen.lead.v;
    const ov = seen.own.v;
    const ownPsi = Math.atan2(ov.y, ov.x);
    const rx = seen.lead.p.x - seen.own.p.x;
    const ry = seen.lead.p.y - seen.own.p.y;
    const horizRangeFt = Math.hypot(rx, ry);
    const toLeadRad = wrapPi(Math.atan2(ry, rx) - ownPsi);
    const toLeadDeg = toLeadRad / DEG;
    const vxRel = lv.x - ov.x;
    const vyRel = lv.y - ov.y;
    const losRate = (rx * vyRel - ry * vxRel) / Math.max(1, rx * rx + ry * ry);
    const ownBankAbsDeg = Math.abs(seen.ownBankDeg ?? 0);

    let stage = state.stage;
    let pointSec = state.pointSec ?? 0;
    let waitSec = state.waitSec ?? 0;
    let levelSec = state.levelSec ?? 0;
    let revSec = state.revSec ?? 0;
    let awaySec = state.awaySec ?? 0;
    const side0 = state.side0;
    const turnSide = state.turnSide;
    const effWaitMinRangeFt = clamp(0.55 * (state.initRangeFt ?? 5000), 750, H.waitMinRangeFt);

    let chiWantedDeg = ctx.chiOwnDeg;
    let omegaFfRadps = 0;
    let wantWingsLevel = 0;
    let fullPowerWeight = 0;
    let targetKias = null;
    let targetKiasWeight = 0;
    let speedOffsetKt = 0;
    let energyIntent = 0;
    let heightTargetFt = 0;
    let wideTurnInWeight = 1;
    let done = false;

    const sightDepthFt = Math.min(H.slopedMaxFt, Math.max(4, horizRangeFt * Math.tan(T.lineElevDeg * DEG)));
    const normalCapG = (seen.leadG ?? 1) + FW_WING.overLeadG;
    const capChangeG = clamp(H.maxTotalG - normalCapG, 0, H.capBoostG);
    const maxTurnG = H.pointTurnG;
    const rollOnsetSec = T6A_ROLL.fullRateSec > 0 ? 0.2 : 0.2;

    if (state.isAway) {
      // Away LAB TRJ (SMM 16.20 para 65b(1)): turn at <= 4.5 G toward a capture point >= 600 ft behind Lead's turning tail
      // on the inside of Lead's turn, fading wideTurnInWeight 1 -> 0 across behindFt 200..600 ft, then hand off to trj.js.
      awaySec += STEP_SEC;
      const level = levelRelOf(seen);
      const awayScale = clamp((state.initRangeFt ?? 5000) / 3000, 0.45, 1);
      const effAwayBehindFt = Math.max(350, H.awayAimBehindFt * awayScale);
      const effAwayHandBehindFt = Math.max(150, H.awayHandBehindFt * awayScale);
      const aftAimFt = clamp(Math.max(effAwayBehindFt, 0.32 * Math.abs(crossFt)), effAwayBehindFt, 1400);
      const inAimFt = turnSide * clamp(0.18 * Math.abs(crossFt), 180, 480);
      const pAim = add3(
        add3(seen.lead.p, scale3(level.nose, -aftAimFt)),
        scale3(level.left, inAimFt),
      );
      const psiAim = Math.atan2(pAim.y - seen.own.p.y, pAim.x - seen.own.p.x);
      chiWantedDeg = chiFromPsi(psiAim, seen);
      const errPsiRad = wrapPi(psiAim - ownPsi);
      const ffShare = smoothstep((Math.abs(errPsiRad) / DEG - 12) / 28);
      const omegaTurn = turnRateRadPerSec(Math.max(V, 120), Math.hypot(1, maxTurnG));
      omegaFfRadps = Math.sign(errPsiRad || turnSide) * omegaTurn * ffShare;

      // MAX power when slow in the turn, smoothly settling around ~220 KIAS as #2 approaches behind Lead's circle.
      fullPowerWeight = clamp01((H.awayTargetKias + 3 - ownKias) / 10);
      targetKias = H.awayTargetKias;
      targetKiasWeight = 1 - fullPowerWeight;
      energyIntent = fullPowerWeight > 0.2 ? 0.8 : 0.2;
      const aftShare = smoothstep((behindFt - 150) / 350);
      heightTargetFt = -aftShare * sightDepthFt;
      wideTurnInWeight = 1;

      const pointingAftOfLead = Math.abs(errPsiRad) / DEG <= 28 || turnSide * crossFt > -250;
      done =
        (behindFt >= effAwayHandBehindFt && (horizRangeFt <= H.awayHandRangeFt || (behindFt >= 500 && pointingAftOfLead))) ||
        awaySec >= H.awayMaxSec;
    } else {
      // HTRJ Into (SMM 16.20 para 65b(2), the owner's ruling MAX-pointing ruling amending TS-182).
      if (stage === 'point') {
        pointSec += STEP_SEC;
        // Analytical roll-out lead (same geometry as turning-rejoin.js:151-155): roll out wings level with Lead ~6° ahead of nose.
        const rollSec =
          ownBankAbsDeg / LEAD_ROLL.maxRateDps +
          LEAD_ROLL.maxRateDps / LEAD_ROLL.maxAccelDps2 +
          H.rollOutExtraSec;
        const turnDps = turnRateFromBankRadPerSec(Math.max(V, 120), Math.min(ownBankAbsDeg, 80)) / DEG;
        const comeOffDeg = Math.max(0, (0.5 * turnDps - side0 * (losRate / DEG)) * rollSec);
        if (
          side0 * toLeadDeg <= H.pointAheadDeg + comeOffDeg ||
          pointSec >= H.pointMaxSec ||
          horizRangeFt < effWaitMinRangeFt
        ) {
          stage = 'wait';
        }
      }

      if (stage === 'wait') {
        waitSec += STEP_SEC;
        if (ownBankAbsDeg <= H.levelBankDeg) levelSec += STEP_SEC;
        else levelSec = 0;
        const passedNoseDeg = -toLeadDeg * side0;
        const through =
          (passedNoseDeg >= H.lookThroughDeg && levelSec >= H.waitMinLevelSec - 1e-9) ||
          passedNoseDeg >= H.lookForceDeg;
        if (through || waitSec >= H.waitMaxSec - 1e-9 || horizRangeFt < effWaitMinRangeFt) {
          stage = 'reverse';
        }
      }

      if (stage === 'point') {
        // Stage 1: MAX power, <= 4.5 G pointing turn toward Lead's nose.
        const psiLead = Math.atan2(ry, rx);
        chiWantedDeg = chiFromPsi(psiLead, seen);
        const remTurnDeg = Math.max(0, side0 * toLeadDeg - H.pointAheadDeg);
        const ffShare = smoothstep((remTurnDeg - 8) / 22);
        const omegaMax = turnRateRadPerSec(Math.max(V, 120), Math.hypot(1, maxTurnG));
        omegaFfRadps = side0 * omegaMax * ffShare;
        fullPowerWeight = 1;
        energyIntent = 1;
        heightTargetFt = 0;
        wideTurnInWeight = 1;
      } else if (stage === 'wait') {
        // Stage 2: Wings level, managing speed smoothly toward 200 KIAS (no boards) while watching Lead's LOS move.
        wantWingsLevel = 1;
        chiWantedDeg = ctx.chiOwnDeg;
        omegaFfRadps = 0;
        fullPowerWeight = 0;
        targetKias = H.waitKias;
        targetKiasWeight = 1;
        energyIntent = 0;
        heightTargetFt = 0;
        wideTurnInWeight = 1;
      } else {
        // Stage 3: MAX power, <= 4.5 G reversal onto Lead's 30° frozen windscreen bearing, 4° below horizon.
        revSec += STEP_SEC;
        const wantBearingRad = side0 * T.frozenBearingDeg * DEG;
        const bearingErrRad = wrapPi(toLeadRad - wantBearingRad);
        omegaFfRadps = losRate;
        chiWantedDeg = wrapDeg(ctx.chiOwnDeg + (bearingErrRad / DEG) / (FW_WING.kChiPerSec * H.reverseTauSec));
        fullPowerWeight = 1;
        energyIntent = 1;
        heightTargetFt = -sightDepthFt;
        wideTurnInWeight = 1;
        const turningWithLead = turnSide * (seen.ownBankDeg ?? 0) >= -5;
        const aligned = Math.abs(bearingErrRad) / DEG <= H.reverseDoneDeg;
        const closeBehind = behindFt >= 300 && horizRangeFt <= H.reverseHandRangeFt && Math.abs(bearingErrRad) / DEG <= 18;
        done = (revSec >= 0.5 && turningWithLead && ((aligned && behindFt >= 150) || closeBehind)) || revSec >= H.reverseMaxSec;
      }
    }

    const wlStep = STEP_SEC / 0.3;
    const prevWl = state.wingsLevelShare ?? 0;
    const wingsLevelShare = clamp01(prevWl + clamp(wantWingsLevel - prevWl, -wlStep, wlStep));

    if (Number.isFinite(rj.minAltFt) && Number.isFinite(seen.lead?.p?.z)) {
      heightTargetFt = Math.max(heightTargetFt, rj.minAltFt - seen.lead.p.z);
    }
    const hErr = heightTargetFt - seen.heightFt;
    const heightRateTargetFtps = heightRateProfile(hErr, G_FTPS2 * 0.35, T.maxRateFtps, T.profileShare);

    const ref = makeFwReference({
      ...ctx.normalRef,
      pathKind: 'aim',
      side: turnSide,
      chiWantedDeg,
      omegaFfRadps,
      wingsLevelShare,
      holdWingsLevel: wingsLevelShare >= 0.99,
      maxTurnG,
      rollMaxDps: LEAD_ROLL.maxRateDps,
      rollAccelDps2: LEAD_ROLL.maxAccelDps2,
      rollOnsetSec,
      heightTargetFt,
      heightRateTargetFtps,
      speedOffsetKt,
      targetKias,
      targetKiasWeight,
      maxTorquePct: null,
      rejoinWeight: 1,
      wideTurnInWeight,
      closePassWeight: 0,
      fullPowerWeight,
      energyIntent,
      urgency: H.urgency,
      capChangeG,
      brakeNeed: 0,
      brakeForceOn: false,
      aimKind: `htrj-${stage}`,
      pitchOwner: 'htrj',
    });

    return {
      done,
      abort: false,
      state: {
        ...state,
        stage,
        pointSec,
        waitSec,
        levelSec,
        revSec,
        awaySec,
        wingsLevelShare,
      },
      ref,
    };
  },
});
