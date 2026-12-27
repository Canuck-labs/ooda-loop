// Fighting wing's limits-only separation guard (B12; spec 7e §7.8b; TS-233, TS-234, TS-247 Ruling 4, TS-261; the review §D,
// D3, D4, D16, R8, R9): one closing-pass predictor and a pure bounds-only barrier outputting turn-rate bounds (S37),
// one-sided pitch-toward-Lead vertical bounds (S38), an energy-aware throttle ceiling (S39, Option A), smooth G-cap
// opening (S40), and guard urgency (S36).
// Where it fits: fighting-wing.js stepFwWingman calls stepFwGuard after steering (B09) and vertical (B10); B13 (lift
// composer) and B11 (power law) clip to these bounds in one place (requests inside the bounds pass untouched) and feed
// the clipped amounts back to B04 (supervisor.js picker) as physics.
// Protected surfaces (geometry & continuous blend weight only, zero activeId switches):
//  - Physical one-wingspan collision surface (33.4 ft, taper 80 ft, wingLine 0 ft): ALWAYS ON in every mode & turn
//    (including into-turn TRJs, closing the review C12), with allowed closure sqrt(2 * 10 * max(0, d - 33.4)).
//  - Tactical 500 ft bubble surface (taper 600 ft, wingLine 100 ft): weighted continuously by bubbleWeight = 1 - closePassWeight,
//    with allowed closure from energy.js 20%-TQ rollback capacity.
// Exports: leastPass, startFwGuard, stepFwGuard.
// Does not: steer, push vertically away from vertGCmd = 0, author negative energyIntent / bleed, switch regimes by
// technique activeId, or run a second predictor. Numbers: wing-moves.js FW_WING.guard.
import { DEG } from '../../../../core/angles.js';
import { G_FTPS2 } from '../../../../core/units.js';
import { availableG, shakerG, stallLimitG } from '../../../../core/t6-performance.js';
import { STEP_SEC } from '../flight.js';
import { FW_WING } from '../wing-moves.js';
import { throttleAtTorque } from '../power.js';
import { add3, sub3, scale3, cross3, unit3, dot3, len3 } from '../attitude.js';
import {
  brakingCapacities,
  continuousTorqueFloorPct,
  neededDecelFtps2,
  walkingPaceFtps,
  rejoinClosureFtps,
} from './energy.js';

const W = FW_WING;
const FG = FW_WING.guard;
const Z = Object.freeze({ x: 0, y: 0, z: 1 });
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/**
 * Single closing-pass predictor (S35): integrates over the closing part of the trajectory up to horizonSec (lookSec, 10 s)
 * in lookStepSec (0.25 s) steps between Lead (a) and #2 (b). When b.thenSec is given, #2 holds his turn for thenSec and then
 * captures Lead's turn (SMM 12.29 Fig 12.20). extra, when given, counts #2's vertical demand { acc, maxFt } in the 3D slant.
 * Stops updating the closest pass once, after passArmSec (1.5 s), the range opens by more than passOpenFt (0.5 ft) in a step,
 * so a turn half a circle later does not falsely trigger the barrier. Returns { leastFt, tPassSec, horizFt, behindLeastFt }.
 */
export function leastPass(a, b, horizonSec = FG.lookSec, extra = null) {
  let [pa, va, pb, vb] = [a.p, a.v, b.p, b.v];
  const d0 = len3(sub3(pa, pb));
  const dz0 = pb.z - pa.z;
  const targetDz = b.targetDz;
  let least = d0;
  let prevD = d0;
  let tPassSec = 0;
  let horiz = Math.hypot(pa.x - pb.x, pa.y - pb.y);
  const behindAlong = (pLead, pWing, vLead) => {
    const vhLen = Math.hypot(vLead.x, vLead.y);
    if (vhLen > 1e-6) {
      return -((pWing.x - pLead.x) * vLead.x + (pWing.y - pLead.y) * vLead.y) / vhLen;
    }
    return -dot3(sub3(pWing, pLead), vLead) / Math.max(len3(vLead), 1e-9);
  };
  let behind = behindAlong(pa, pb, va);
  const accLen = extra ? len3(extra.acc) : 0;
  const accDir = accLen > 1e-9 ? scale3(extra.acc, 1 / accLen) : null;
  const dt = FG.lookStepSec;
  let passedMin = false;

  for (let t = dt; t <= horizonSec + 1e-9; t += dt) {
    const va2 = add3(va, scale3(cross3(a.omega, va), dt));
    const omB = b.thenSec != null && t > b.thenSec + 1e-9 ? a.omega : b.omega;
    const vb2 = add3(vb, scale3(cross3(omB, vb), dt));
    const ka = len3(va) / Math.max(len3(va2), 1e-9);
    const kb = len3(vb) / Math.max(len3(vb2), 1e-9);
    pa = add3(pa, scale3(add3(va, scale3(va2, ka)), dt / 2));
    pb = add3(pb, scale3(add3(vb, scale3(vb2, kb)), dt / 2));
    va = scale3(va2, ka);
    vb = scale3(vb2, kb);
    if (targetDz != null && Math.abs(dz0 - targetDz) > FG.stackSnapFt) {
      const dzNow = pb.z - pa.z;
      if ((dz0 - targetDz) * (dzNow - targetDz) <= 0) {
        pb = { x: pb.x, y: pb.y, z: pa.z + targetDz };
        vb = { x: vb.x, y: vb.y, z: va.z };
      }
    }
    const pbH = accDir ? add3(pb, scale3(accDir, Math.min(extra.maxFt, 0.5 * accLen * t * t))) : pb;
    const d = len3(sub3(pa, pbH));
    if (!passedMin && d < least) {
      least = d;
      tPassSec = t;
      horiz = Math.hypot(pa.x - pbH.x, pa.y - pbH.y);
    } else if (t >= FG.passArmSec && d > prevD + FG.passOpenFt) {
      passedMin = true;
    }
    prevD = d;
    if (!passedMin) {
      behind = Math.min(behind, behindAlong(pa, pbH, va));
    }
  }
  return { leastFt: least, tPassSec, horizFt: horiz, behindLeastFt: behind };
}

/** Initial B12 limits-only guard state: unbounded and silent. */
export function startFwGuard() {
  return {
    on: false,
    predFt: Infinity,
    rawPredFt: Infinity,
    tPassSec: FG.lookSec,
    horizFt: Infinity,
    behindLeastFt: Infinity,
    urgency: 0,
    powerCapShare: 0,
    bleedReq: 0,
    maxThrottle: 1,
    maxClosureFtps: Infinity,
    capOpenG: 0,
    omegaBounds: [-Infinity, Infinity],
    vertGBounds: [-Infinity, Infinity],
    sideChoice: 0,
    sideHoldSec: 0,
    dOmBounded: 0,
    clipped: { turnRadps: 0, vertG: 0, throttle: 0, any: false },
  };
}

/**
 * Searches candidate horizontal turn rates in the turn plane when raw omegaCmd violates the active protected surface
 * or wing line, returning the nearest clearing turn rate on the held side (S41, sideHoldSec = 3 s) as a one-sided bound.
 * When `physicalCollision` is true, ignores the into-turn restriction so into-turn TRJs still receive a 33.4 ft collision bound (C12).
 */
function searchTurnBound(
  sit,
  hold1G,
  vertGForPred,
  predFor,
  nom,
  omegaCmd,
  targetPassFt,
  lastSide,
  sideHoldSec,
  wingLineFt = FG.wingLineFt,
  hardFloorFt = FG.hardFloorFt,
  physicalCollision = false,
) {
  const { seen, st, turning, out, V } = sit;
  const passOk = (c) => c.pass >= targetPassFt;
  const lineOk = (p) => p.behind >= wingLineFt;
  const gMost = Math.min(Math.min(W.tacticalMaxG ?? 6, stallLimitG(st.kias)), Math.max(seen.leadG + W.overLeadG, availableG(st.kias)));
  const gHold = len3(hold1G);
  const omMax = (G_FTPS2 * Math.sqrt(Math.max(0, gMost * gMost - gHold * gHold))) / Math.max(V, 1);
  const N = FG.filterSteps;
  const cands = [];
  for (let k = -N; k <= N; k++) {
    const om = (omMax * k) / N;
    cands.push({ om, ...predFor(om, vertGForPred) });
  }
  const insideK = Math.sign(dot3(seen.turn.omega, out)) || 0;
  const sidePenalty = lastSide && sideHoldSec > 0 ? FG.sidePenalty * omMax : omMax;
  const intoTurn = !physicalCollision && Boolean(turning && sit.job?.into);
  const allowedInto = (c) => {
    if (!intoTurn) return true;
    if (insideK && (c.om - omegaCmd) * insideK > 1e-4) return false;
    return true;
  };
  const choose = (ok) => {
    let best = null;
    for (const c of cands) {
      if (!allowedInto(c) || !ok(c)) continue;
      const sideK = Math.sign(c.om - omegaCmd) || 1;
      const lagPenalty = turning && insideK && sideK === insideK ? FG.lagPenalty * omMax : 0;
      const cost = Math.abs(c.om - omegaCmd) + (lastSide && sideK !== lastSide ? sidePenalty : 0) + lagPenalty;
      if (!best || cost < best.cost) best = { ...c, cost, sideK };
    }
    if (!best) return null;
    let lo = best.om;
    let hi = best.om - best.sideK * (omMax / N);
    for (let r = 0; r < FG.filterRefine; r++) {
      const mid = (lo + hi) / 2;
      const pMid = predFor(mid, vertGForPred);
      if (allowedInto({ om: mid }) && ok(pMid)) lo = mid;
      else hi = mid;
    }
    return { om: lo, sideK: best.sideK };
  };

  const enforceLine = !intoTurn;
  let pick = enforceLine ? choose((c) => passOk(c) && lineOk(c)) : null;
  let lineShort = false;
  if (!pick) {
    lineShort = enforceLine && !cands.some(lineOk);
    pick = passOk(nom) ? { om: omegaCmd, sideK: 0, free: true } : choose(passOk);
  }
  const cleared = Boolean(pick);
  const lagRescue =
    !pick && turning && insideK
      ? choose((c) => c.pass >= hardFloorFt && (Math.sign(c.om - omegaCmd) || 1) !== insideK)
      : null;
  if (lagRescue) pick = lagRescue;
  const fallbackPool = cands.filter(allowedInto);
  const pool = fallbackPool.length > 0 ? fallbackPool : cands;
  const om = pick ? pick.om : pool.reduce((x, c) => (c.pass > x.pass ? c : x)).om;
  const sideK = pick?.sideK ?? (Math.sign(om - omegaCmd) || 0);
  return { pick, om, sideK, lineShort, cleared };
}

/**
 * One step of B12 (Limits-Only Separation Guard, Step 12.7, TS-234 Rule 1, TS-247 Ruling 4, TS-261, the review §D):
 *  - Runs one shared closing-pass predictor (S35) on raw demands (omegaCmd S31, vertGCmd S32) from achieved state against
 *    dead-reckoned Lead.
 *  - Scales the 500 ft tactical bubble continuously by `bubbleWeight = 1 - closePassWeight` (zero activeId checks) while
 *    keeping the physical one-wingspan (33.4 ft) collision barrier active in every mode & turn (including into-turn TRJs, C12).
 *  - Outputs pure bounds only:
 *      1. `vertGBounds: [vertGMin, vertGMax]` (S38): one-sided pitch-toward-Lead ceiling/floor; never forces a dive/climb when vertGCmd = 0.
 *      2. `omegaBounds: [omegaMin, omegaMax]` (S37): one-sided turn-rate bound; unbounded when raw omegaCmd clears.
 *      3. `maxThrottle` (S39, 0..1) & `maxClosureFtps`: energy-aware throttle ceiling (Option A: caps excess forward closure
 *         toward rollback floor without starving active 4-6 G turn-in escapes at/below Lead's speed).
 *      4. `capOpenG` (S40) & `urgency` (S36): smooth comfort-cap opening and onset urgency near the protected surface.
 *  - B13 (lift composer) and B11 (power law) clip requests to these bounds in one place and feed `clipped` to B04 (picker).
 */
export function stepFwGuard(prev, sit, raw, env = null) {
  const g0 = prev ?? startFwGuard();
  const { seen, st, turning, out, ownP, ownV, leadNow, leadV } = sit;
  const { omegaCmd, vertGCmd, vertErrFt = 0, hold1G } = raw;

  // Backward-compatible env unpacking: supports continuous { bubbleWeight, rejoinWeight, evasiveWeight } or legacy closeRegime objects.
  const isLegacyClose = Boolean(env && env.bubbleWeight == null && env.minFt != null && env.minFt < FG.minFt);
  const bubbleW = clamp01(env?.bubbleWeight ?? (isLegacyClose ? 0 : 1));
  const rejoinW = clamp01(env?.rejoinWeight ?? (env?.activeClosureKt != null ? 1 : 0));
  const idleAllowedW = clamp01(env?.idleAllowedWeight ?? 0);
  const evasiveW = clamp01(env?.evasiveWeight ?? (env?.evasiveEscape ? 1 : 0));
  const wideTurnInW = clamp01(env?.wideTurnInWeight ?? 0);
  const wideRatio = rejoinW > 1e-6 ? clamp01(wideTurnInW / rejoinW) : wideTurnInW;
  const wideQuietW = wideRatio * smoothstep((seen.slant - 800) / 400);

  // Two concentric surfaces: physical 1-wingspan collision surface (always on) + 500 ft tactical bubble (weighted by bubbleW).
  const colMinFt = FG.closeRegime.minFt;
  const colTaperFt = FG.closeRegime.taperStartFt;
  const colCapStartFt = FG.closeRegime.capOpenStartFt;
  const colWingLineFt = FG.closeRegime.wingLineFt;

  const minFt = colMinFt + bubbleW * (FG.minFt - colMinFt);
  const taperStartFt = colTaperFt + bubbleW * (FG.taperStartFt - colTaperFt);
  const capOpenStartFt = colCapStartFt + bubbleW * (FG.capOpenStartFt - colCapStartFt);
  const wingLineFt = colWingLineFt + bubbleW * (FG.wingLineFt - colWingLineFt);
  const hardFloorFt = colMinFt + bubbleW * (FG.hardFloorFt - colMinFt);
  const lineOk = (p) => p.behind >= wingLineFt;

  // C1-continuous look-ahead horizon between wings-level cone (2.5 s), stretched away-turn (3.5 s), and general pass look-ahead (10 s)
  const levelFloorFt = minFt - 15 * smoothstep((16 - Math.abs(seen.closure)) / 8);
  const turnShare = Math.max(
    1 - bubbleW,
    turning ? 1 : 0,
    smoothstep((Math.abs(seen.leadBankDeg ?? 0) - 6) / 9),
    smoothstep((Math.abs(seen.turn?.omega?.z ?? 0) - 0.01) / 0.02),
  );
  const levelConeShare =
    bubbleW *
    (1 - turnShare) *
    smoothstep((seen.slant - (levelFloorFt - 20)) / 35) *
    smoothstep((seen.sweepDeg - (FG.levelSweepDeg - 4)) / 8) *
    smoothstep((seen.slant - Math.max(0, seen.closure) * FG.levelHorizonSec - (levelFloorFt - 20)) / 35);
  const levelStableInCone = levelConeShare > 0.65;
  const intoTurn = Boolean(turning && sit.job?.into);
  const stretchAwayShare =
    bubbleW > 0.01 && !intoTurn
      ? bubbleW * turnShare * smoothstep((seen.slant - (FG.stretchedAwayFt - 30)) / 80)
      : 0;
  const turnHorizonSec = FG.lookSec + stretchAwayShare * (FG.stretchedHorizonSec - FG.lookSec);
  const horizon = turnHorizonSec + levelConeShare * (FG.levelHorizonSec - turnHorizonSec);

  const leadAsIs = { p: leadNow, v: leadV, omega: seen.turn.omega };
  const leadTighter = { p: leadNow, v: leadV, omega: scale3(seen.turn.omega, FG.tighter) };
  const thenSec = FG.captureAfterSec;
  const climbingEscape = (raw.climbEscapeShare ?? 0) > 0.15;
  const highAbove = seen.heightFt > (10 + bubbleW * (W.yoyo.highFt - 10));
  const vertSign = climbingEscape || highAbove ? 1 : -1;

  const predFor = (om, vg) => {
    const me = { p: ownP, v: ownV, omega: scale3(out, om), thenSec, targetDz: raw.dz ?? W.stackFt };
    const vgAway = vg * vertSign > FG.vertAwayG ? vg : 0;
    const maxFt =
      !levelStableInCone && vgAway !== 0
        ? Math.max(Math.abs(vertErrFt), Math.abs(vgAway) > FG.vertReachG || Math.abs(vg - vertGCmd) > 1e-4 ? FG.vertReachFt : 0)
        : 0;
    const extra = maxFt > 1e-3 ? { acc: scale3(Z, vgAway * G_FTPS2), maxFt } : null;
    const a = leastPass(leadAsIs, me, horizon, extra);
    if (a.leastFt >= capOpenStartFt) {
      return { pass: a.leastFt, rawLeastFt: a.leastFt, tPassSec: a.tPassSec, horizFt: a.horizFt, behind: a.behindLeastFt };
    }
    const b = leastPass(leadTighter, me, horizon, extra);
    const tighterMargin = capOpenStartFt - minFt;
    return {
      pass: Math.min(a.leastFt, b.leastFt + tighterMargin),
      rawLeastFt: a.leastFt,
      tPassSec: a.leastFt <= b.leastFt + tighterMargin ? a.tPassSec : b.tPassSec,
      horizFt: a.horizFt,
      behind: a.behindLeastFt,
    };
  };

  // Single shared closing-pass prediction S35
  const nom = predFor(omegaCmd, vertGCmd);
  const rawPredFt = Math.min(nom.pass, seen.slant);
  const behindNowFt = seen.behindFt ?? -(seen.rel?.fwd ?? 0);

  // Shared real-plant energy capacities (energy.js) and physical collision barrier speed envelope
  const kias = Math.max(st.kias ?? 200, 1);
  const altFt = st.pm.z + (env?.densityAltOffsetFt ?? 0);
  const cap = brakingCapacities(kias, altFt, 1, env?.config ?? null);
  const walkFtps = walkingPaceFtps();
  const stopBufFt = env?.stopBufferFt ?? W.overshoot.stopBufferFt;
  const closeFtps = rejoinClosureFtps(seen);
  const aColDecel = FG.collisionBarrierDecelFtps2 ?? 10;
  const vMaxCol = Math.sqrt(2 * aColDecel * Math.max(0, seen.slant - colMinFt));
  const colImminent =
    seen.slant <= colTaperFt ||
    (nom.tPassSec <= FG.turnBoundPassSec && seen.closure > 0) ||
    (seen.closure > vMaxCol && wideQuietW < 0.5);
  const colPenetrating = rawPredFt <= colMinFt && colImminent;

  // Rejoin deceleration demand computed unconditionally whenever rejoinW > 0 so imminent collisions still lower floor -> 6% TQ.
  const aNeedGuard =
    rejoinW > 1e-6 ? neededDecelFtps2(seen.slant, stopBufFt, closeFtps, walkFtps, W.energy.rollbackReactSec) : 0;

  // Rejoin quiet share (TS-247 Ruling 4, Rulings 1-3): quiet while behind 3/9 line and smooth 20%-TQ rollback suffices
  // to reach walking pace by stopBufFt, tapering smoothly 1 -> 0 across guardDecel -> floor6Decel; never silences imminent < 33.4 ft.
  let closeQuietShare = 0;
  if (rejoinW > 1e-6 && seen.slant > colMinFt && !colPenetrating) {
    const powerBackFtps2 = cap.guardDecelFtps2;
    const vFwdCloseFtps = dot3(sub3(ownV, leadV), unit3(leadV));
    const brakedBehindFt =
      vFwdCloseFtps > 0
        ? powerBackFtps2 > 1e-6
          ? behindNowFt - (vFwdCloseFtps * vFwdCloseFtps) / (2 * powerBackFtps2)
          : -Infinity
        : behindNowFt;
    const behindLineOk = behindNowFt > colWingLineFt && (nom.behind >= colWingLineFt || brakedBehindFt > colWingLineFt);
    if (behindLineOk) {
      closeQuietShare =
        closeFtps <= walkFtps
          ? 1
          : smoothstep((cap.floor6DecelFtps2 - aNeedGuard) / Math.max(cap.floor6DecelFtps2 - cap.guardDecelFtps2, 0.5));
    }
  }
  const rejoinQuiet = rejoinW > 0.5 && closeQuietShare > 0.5;
  // Continuous opening quiet for intentional close-pass moves (e.g. moving-out) while already clear of the 33.4 ft airframe.
  const closeOpeningQuiet = (1 - bubbleW) * (1 - smoothstep(seen.closure / 4)) * smoothstep((rawPredFt - colMinFt) / 6);
  const coneQuietShare = Math.max(
    rejoinW * closeQuietShare,
    closeOpeningQuiet,
    levelConeShare * smoothstep((nom.behind - (wingLineFt - 15)) / 30),
  );
  const predFt = rawPredFt + coneQuietShare * Math.max(0, taperStartFt - rawPredFt);
  const tPassSec = seen.slant < nom.pass ? 0 : nom.tPassSec;

  // Barrier depths: tactical blended surface `x` + always-on physical 1-wingspan surface `xCol`.
  // Imminent physical 33.4 ft airframe penetration (colPenetrating) is NEVER silenced; the 33.4..80 ft taper honors
  // smooth behind-3/9 rejoin quiet (rejoinW * closeQuietShare) and close-pass opening quiet (closeOpeningQuiet).
  const spanFt = Math.max(taperStartFt - minFt, 1);
  const x = clamp01((taperStartFt - predFt) / spanFt);
  const colQuietW = Math.max(rejoinW * closeQuietShare, closeOpeningQuiet);
  const colThreat = colPenetrating || (rawPredFt < colTaperFt && colImminent && seen.closure > 0 && 1 - colQuietW > 1e-4);
  const xCol = colPenetrating
    ? 1
    : colThreat
      ? (1 - colQuietW) * clamp01((colTaperFt - rawPredFt) / Math.max(colTaperFt - colMinFt, 1))
      : 0;
  const effX = Math.max(x, xCol);
  const effX3 = effX * effX * effX;

  // Guard urgency S36: rises at once to effX^3, decays over urgencyDecaySec (2 s)
  const prevU = g0.urgency ?? 0;
  const urgency = effX3 >= prevU ? effX3 : Math.max(effX3, prevU - STEP_SEC / Math.max(FG.urgencyDecaySec, 1e-6));

  // Smooth G-cap opening S40 (limit only: opens comfort cap toward physical min(6 G, stallLimitG) when near protected surface)
  const capNormal = Math.min(seen.leadG + W.overLeadG, shakerG(st.kias));
  const sustainedSteepLead =
    (seen.leadG ?? 1) >= 2.35 ||
    (Math.abs(seen.leadBankDeg ?? 0) >= 66 && Math.abs(seen.leadRollDps ?? 0) < 20);
  const steepOrEmergency = sustainedSteepLead || predFt < minFt - 45 || xCol > 0.35;
  const gentleCapCeiling = Math.min(seen.leadG + W.overLeadG + 0.5, shakerG(st.kias));
  const capMax = Math.max(
    capNormal,
    steepOrEmergency ? Math.min(W.tacticalMaxG ?? 6, stallLimitG(st.kias)) : gentleCapCeiling,
  );
  const capFracSurf = clamp01((capOpenStartFt - predFt) / Math.max(capOpenStartFt - minFt, 1));
  const capFracCol = colPenetrating
    ? 1
    : colThreat
      ? (1 - colQuietW) * clamp01((colCapStartFt - rawPredFt) / Math.max(colCapStartFt - colMinFt, 1))
      : 0;
  const capOpenG = Math.max(capFracSurf, capFracCol) * (capMax - capNormal);

  // ---- Bound 1: One-sided vertical G interval S38 (NEVER pushes away from vertGCmd = 0) ----
  // Under physical collision threat (< 80 ft / < 33.4 ft), always bound pitch toward Lead's true altitude side.
  let vertGMin = -Infinity;
  let vertGMax = Infinity;
  const uVertFade = clamp01(((FG.vertBoundFadeFt ?? 220) - Math.abs(seen.heightFt)) / Math.max(FG.vertBoundFadeSpanFt ?? 70, 1));
  const vertBoundFade = uVertFade * uVertFade * (3 - 2 * uVertFade);
  const vertClosing = seen.closure > 0 || predFt < minFt || colPenetrating;
  if (effX3 > 1e-4 && vertClosing && vertBoundFade > 1e-4) {
    const tight = effX3 * vertBoundFade;
    const vertBoundSign = colThreat ? (seen.heightFt > 0 ? 1 : -1) : vertSign;
    if (vertBoundSign < 0) {
      // Below Lead: bound upward pitch toward Lead down toward 0 G (level or descending passes untouched)
      vertGMax = Math.max(0, (1 - tight) * W.vertMaxG);
    } else {
      // Above Lead (or active oblique climb escape): bound downward pitch toward Lead up toward 0 G (level or climbing passes untouched)
      vertGMin = -Math.max(0, (1 - tight) * W.vertMinDownG);
    }
  }
  const vertGClippedPreview = clamp(vertGCmd, vertGMin, vertGMax);

  // ---- Bound 2: Energy-aware power ceiling S39 (Option A, the review §C/§D, TS-247 Ruling 4) ----
  const vMaxBub = Math.sqrt(2 * Math.max(cap.rollback20Ftps2 ?? 0, 0.5) * Math.max(0, seen.slant - FG.minFt));
  const maxClosureFtps = Math.min(vMaxCol, vMaxCol + bubbleW * (vMaxBub - vMaxCol));
  const capSpanFtps = Math.max(FG.powerCapClosureSpanFtps ?? 20, 1);

  // Option A (the owner's ruling): active 4-6 G turn-in escapes at/below Lead's speed keep thrust for turn/climb drag
  // while fast approaches threatening the bubble (x > 0, TS-233), rejoins past rollback capacity, and imminent physical
  // collision threats (< 80 ft predicted pass) are power-capped smoothly toward the rollback floor.
  const hotOverLead = (seen.ownKias ?? kias) > (seen.leadKias ?? kias) + (W.miss?.hotBleedOverKt ?? 8);
  const evasiveProtectW = hotOverLead ? 0 : evasiveW;
  const awayGentleShare = bubbleW > 0.01 && turning && !intoTurn ? smoothstep((seen.closure - 4) / 18) : 1;

  let bubCapShare = 0;
  if (bubbleW > 0.01 && x > 1e-4 && seen.closure > 0 && 1 - evasiveProtectW > 1e-4) {
    const excessBub = Math.max(0, seen.closure - vMaxBub);
    const excessShare = clamp01(excessBub / capSpanFtps);
    const barrierShare = x * x * x * clamp01(seen.closure / (2 * capSpanFtps));
    bubCapShare = bubbleW * awayGentleShare * (1 - evasiveProtectW) * x * Math.max(excessShare, barrierShare);
  }
  const rejoinCapShare = rejoinW > 1e-6 && closeFtps > walkFtps ? rejoinW * (1 - closeQuietShare) * (1 - wideQuietW) : 0;
  const colExcess = Math.max(0, seen.closure - vMaxCol);
  const colCapShare = colPenetrating
    ? 1
    : colThreat
      ? (rawPredFt < colMinFt + 15 ? 1 : 1 - evasiveProtectW) *
        Math.max(clamp01(colExcess / capSpanFtps) * (1 - colQuietW), xCol * xCol * xCol)
      : 0;
  const powerCapShare = clamp01(Math.max(bubCapShare, rejoinCapShare, colCapShare));

  const floorPct = continuousTorqueFloorPct(aNeedGuard, cap, rejoinW, idleAllowedW);
  const floorThr = floorPct <= 1e-6 ? 0 : clamp01(throttleAtTorque(floorPct, kias, altFt));
  const maxThrottle = powerCapShare > 1e-4 ? clamp01(1 - powerCapShare * (1 - floorThr)) : 1;

  // ---- Bound 3: One-sided horizontal turn-rate interval S37 (+ C12 physical 33.4 ft bound on into-turns) ----
  const nomWithVert = vertGClippedPreview !== vertGCmd ? predFor(omegaCmd, vertGClippedPreview) : nom;
  const lineShortRaw = !rejoinQuiet && bubbleW > 0.01 && !intoTurn && !lineOk(nomWithVert);
  const turnBoundFt = FG.closeRegime.taperStartFt + 40 + bubbleW * (FG.turnBoundFt - (FG.closeRegime.taperStartFt + 40));
  const closeEnoughForTurnBound =
    seen.slant < turnBoundFt ||
    (nomWithVert.tPassSec <= FG.turnBoundPassSec && seen.closure > FG.turnBoundClosureFtps);
  const needTacticalTurnBound =
    bubbleW > 0.01 &&
    !rejoinQuiet &&
    !levelStableInCone &&
    !intoTurn &&
    closeEnoughForTurnBound &&
    (nomWithVert.pass < minFt || lineShortRaw);

  // Physical 1-wingspan (33.4 ft) collision turn bound: ALWAYS checked on every turn (including into-turn TRJs, C12)
  const needCollisionTurnBound =
    colPenetrating ||
    (colThreat &&
      !rejoinQuiet &&
      seen.slant < colTaperFt + 40 &&
      (nomWithVert.pass < colMinFt || (behindNowFt <= colWingLineFt && seen.closure > 0)));

  let omegaMin = -Infinity;
  let omegaMax = Infinity;
  let lineShort = false;
  let cleared = true;
  let sideChoice = g0.sideChoice ?? 0;
  let sideHoldSec = Math.max(0, (g0.sideHoldSec ?? 0) - STEP_SEC);

  const applySearchResult = (searched, targetMinFt, lineForce, blendScale) => {
    if (!searched || searched.pick?.free) return;
    const rawDiff = searched.om - omegaCmd;
    if (Math.abs(rawDiff) <= 1e-5) return;
    const omBound = omegaCmd + blendScale * rawDiff;
    if (rawDiff > 0) omegaMin = Math.max(omegaMin, omBound);
    else omegaMax = Math.min(omegaMax, omBound);
    const sK = searched.pick?.sideK || Math.sign(rawDiff);
    if (sK && sK !== sideChoice) {
      sideChoice = sK;
      sideHoldSec = FG.sideHoldSec;
    } else if (Math.abs(blendScale * rawDiff) > 1e-4 && sideChoice) {
      sideHoldSec = FG.sideHoldSec;
    }
    if (lineForce) lineShort = true;
    cleared = cleared && searched.cleared;
  };

  if (needTacticalTurnBound) {
    const searched = searchTurnBound(
      sit,
      hold1G,
      vertGClippedPreview,
      predFor,
      nomWithVert,
      omegaCmd,
      minFt,
      sideChoice,
      sideHoldSec,
      wingLineFt,
      hardFloorFt,
      false,
    );
    lineShort = searched.lineShort;
    cleared = searched.cleared;
    const blendTurn = predFt <= minFt || lineShortRaw ? 1 : clamp01(x * x * x * FG.turnBlendGain);
    applySearchResult(searched, minFt, searched.lineShort, blendTurn);
  }

  if (needCollisionTurnBound) {
    const searchedCol = searchTurnBound(
      sit,
      hold1G,
      vertGClippedPreview,
      predFor,
      nomWithVert,
      omegaCmd,
      colMinFt,
      sideChoice,
      sideHoldSec,
      colWingLineFt,
      colMinFt,
      true,
    );
    const blendCol = rawPredFt <= colMinFt ? 1 : clamp01(xCol * xCol * xCol * FG.turnBlendGain);
    // Physical collision bound takes precedence if intervals ever conflict
    if (!searchedCol.pick?.free) {
      const rawDiff = searchedCol.om - omegaCmd;
      const omBound = omegaCmd + blendCol * rawDiff;
      if (rawDiff > 0) {
        omegaMin = Math.max(omegaMin, omBound);
        if (omegaMax < omegaMin) omegaMax = Infinity;
      } else if (rawDiff < 0) {
        omegaMax = Math.min(omegaMax, omBound);
        if (omegaMin > omegaMax) omegaMin = -Infinity;
      }
      const sK = searchedCol.pick?.sideK || Math.sign(rawDiff);
      if (sK) {
        sideChoice = sK;
        sideHoldSec = FG.sideHoldSec;
      }
      cleared = cleared && searchedCol.cleared;
    }
  }

  if (!needTacticalTurnBound && !needCollisionTurnBound && sideHoldSec <= 0) {
    sideChoice = 0;
  }

  return {
    on: effX > 0 || omegaMin > -Infinity || omegaMax < Infinity || powerCapShare > 1e-3,
    predFt,
    rawPredFt,
    tPassSec,
    horizFt: nom.horizFt,
    behindLeastFt: nom.behind,
    urgency,
    powerCapShare,
    bleedReq: powerCapShare,
    maxThrottle,
    maxClosureFtps,
    capOpenG,
    capNormal,
    capMax,
    cap: capNormal + capOpenG,
    omegaBounds: [omegaMin, omegaMax],
    vertGBounds: [vertGMin, vertGMax],
    sideChoice,
    sideHoldSec,
    dOmBounded: g0.dOmBounded ?? 0,
    lineShort,
    cleared,
    passShort: predFt < minFt || rawPredFt < colMinFt,
    passFt: nom.pass,
    omNom: omegaCmd / DEG,
    clipped: g0.clipped ?? { turnRadps: 0, vertG: 0, throttle: 0, any: false },
  };
}
