// The straight-ahead rejoin, flown the way the owner flies it (TS-239, 9 Nov 2026, "yes thats right for SARJ"; spec 7d section
// 2; TS-72; 
// the owner's ruling). The 2-ship, from line abreast (the More option, SMM 16.20 para 65a) or
// fighting wing (the Rejoin kind's other option), or from trail after a break and rejoin (TS-175; the owner's ruling), to
// echelon, route or line astern. Lead flies straight on, slowing to 200 KIAS.
//
//  1. Collapse: at the call #2 goes to full power and turns onto Lead's six line, flown as the ride (ride.js) with Lead not
//     turning (TS-192): across it no faster than he could stop on it, the rest of his speed along it. Turning in costs
//     ground along Lead's track, so he falls back as he turns. From fighting wing at a smooth formation roll
//     (STRAIGHT_REJOIN.collapse*); from line abreast the turning rejoin's start roll, as before.
//  2. Overtake: on the six (within STRAIGHT_REJOIN.sixOnFt, lined up, before anything else: 
// the owner's ruling), a few feet low on Lead's sight line, his horizontal stabilizer on his
//     wingtips (the owner, same message; STRAIGHT_REJOIN.sixSightDeg; was 20 ft low, "just below lead's wake", EFIG p.371;
//     SMM 12.26 para 62), he sets 25 KIAS of overtake
//     (STRAIGHT_REJOIN.overtakeKt, the middle of EFIG p.371's 20-30, the owner's ruling).
//  3. Bid out: from about 500 ft back (SMM 12.26 para 63, Fig 12.17 point 2) he rides a second line, from there to the
//     decision point (step 4) on the side wanted, so his vector points slightly away from Lead toward the echelon side; he
//     starts onto it a couple of seconds early (STRAIGHT_REJOIN.bidLeadSec), banking before he gets there. Up the six and on
//     this line he holds the overtake only until slowing at STRAIGHT_REJOIN.slowKtps just brings him to the turning
//     rejoin's 210 KIAS at the decision point (TURNING_REJOIN.frozenKias; 
// the owner's ruling).
//  4. Up the line: from the turning rejoin's own decision point (on its line 30° off Lead's tail at route's lateral spacing,
//     about 240 ft from Lead, inside the 250-100 ft window; TS-110, TS-182, TS-183) the turning rejoin's own way in
//     (turning-rejoin.js tailPath, flown by formation-turns.js holdInPlane) carries the closure he brings on into route,
//     then up the spinner-to-wingtip line into echelon, taking it off evenly to none in the slot. Closing at more than
//     20 kt there (TS-110), he overshoots instead (turning-rejoin.js overshootLegs, the last resort; SMM 12.27 para 65).
//  5. To line astern: no bid out; he comes straight up the six, slowing the same way to 210 KIAS at the decision point's
//     range, and the same way in takes him straight up the six into line astern.
// Until 9 Nov 2026 (TS-239) the close start crept onto the six at 15° of bank (closeStopBankDeg, closeHeadingTauSec) and
// never reached it, the vector was a tracker leg to route (closeThrough) that flicked him to 36-40° at 83-100°/s at the
// hand-over, and he slowed to a near stop behind route before moving up the line. #2 is flown through the same flight.js
// step as Lead. Numbers are tuning.js STRAIGHT_REJOIN's and STRAIGHT_AHEAD's.
import { relativeTo } from '../manoeuvres.js';
import { recordFlight, speedSeg } from '../replay.js';
import { STRAIGHT_AHEAD } from './recipes.js';
import { CHANGE_LIMIT_SEC } from './transitions.js';
import { classify, judge } from '../judge.js';
import { FORMATIONS, pairSlot, sideFor, LANE, FW_LIMITS } from '../slots.js';
import { KIAS_OUTSIDE_LAB, REJOIN_CLOSURE_KT, STRAIGHT_REJOIN, TURNING_REJOIN } from '../tuning.js';
import { onClosure, fromStep } from './closures.js';
import { STEP_SEC } from '../flight.js';
import { trackPhases, phase } from './tracker.js';
import { tailPath, bodyIn, overshootLegs } from './turning-rejoin.js';
import { holdInPlane, heldPoses } from '../formation-turns.js';
import { handOverAt } from '../kinematic.js';
import { KT_TO_FTPS as KT_FTPS, G_FTPS2 } from '../../../../core/units.js';
import { wrapPi, DEG } from '../../../../core/angles.js';

const dt = STEP_SEC;
const CLOSE_TARGETS = new Set(['echelon', 'route', 'astern']);

/** Lead's six line in his frame (ride.js reads { u, nrm, at }): from Lead straight back, cross positive to his left. */
const SIX_LINE = Object.freeze({
  u: { fwd: -1, left: 0 },
  nrm: { fwd: 0, left: 1 },
  at: (rel) => ({ along: -rel.fwd, cross: rel.left }),
});

/** A straight line in Lead's frame ending at `to` (along 0) and running out through `from`: the bid out's line. */
function lineTo(to, from) {
  const df = from.fwd - to.fwd;
  const dl = from.left - to.left;
  const len = Math.hypot(df, dl) || 1;
  const u = { fwd: df / len, left: dl / len };
  const nrm = { fwd: -u.left, left: u.fwd };
  return {
    u,
    nrm,
    len,
    at: (rel) => {
      const f = rel.fwd - to.fwd;
      const l = rel.left - to.left;
      return { along: f * u.fwd + l * u.left, cross: f * nrm.fwd + l * nrm.left };
    },
  };
}

/**
 * The whole straight-ahead rejoin: the collapse and the six (one ride), the bid out (a second ride, not to line astern),
 * then from the window's far edge the turning rejoin's way in up the line into the slot, or the overshoot.
 */
function flyStraightRejoinWith({ lead, wing, rec, s, to, sTo, spacingFt, blockFt, t0, overtakeKt, trail = false, tight = false }) {
  const TR = TURNING_REJOIN;
  const A = STRAIGHT_AHEAD;
  const SR = STRAIGHT_REJOIN;
  const leadAlt = rec.at(0).altAboveFt;
  // On the six and the bid out he sits on Lead's sight line, the stabilizer on the wingtips (the owner's ruling),
  // taken at the bid-out point's range (STRAIGHT_REJOIN.sixSightDeg).
  const wakeFt = leadAlt - Math.max(SR.sixSightMinFt, A.vectorAtFt * Math.tan(SR.sixSightDeg * DEG));
  const astern = to === 'astern';
  const side = astern ? s : sTo || s; // from Lead's six he bids out to the side wanted
  const route = pairSlot('route', side, spacingFt);

  // 1-2. The collapse onto the six and up it at the overtake. From a close start (behind Lead's 3/9 line and inside the
  // fighting wing cone's far edge) he joins it where he is, 500-1,000 ft back, at a smooth formation roll; from line abreast
  // about 1,000 ft back (Fig 12.17 point 1) at the turning rejoin's start roll, as before.
  const rel0 = relativeTo(rec.at(0), wing);
  const along0 = -rel0.fwd;
  const close = along0 > 0 && Math.hypot(rel0.fwd, rel0.left) <= FW_LIMITS.rangeFt[1];
  const captureAt = close ? Math.min(-A.sixFt, Math.max(A.vectorAtFt, along0)) : -A.sixFt;
  const rideKias = KIAS_OUTSIDE_LAB + overtakeKt;
  // From trail after a break he is on the six already, so the smooth formation roll there too.
  const handling = close || trail
    ? { stopFtps2: G_FTPS2 * Math.tan(SR.collapseStopBankDeg * DEG), tauSec: SR.collapseHeadingTauSec, roll: SR.collapseRoll, bankCapDeg: SR.collapseBankCapDeg }
    : { stopFtps2: SR.stopShare * G_FTPS2 * Math.tan(TR.bankCapDeg * DEG), roll: TR.pointRoll }; // from line abreast the turning rejoin's start roll, quick but smooth (the owner's ruling)
  const common = {
    kind: 'ride',
    straight: true,
    captureFt: SR.captureFt,
    bankCapDeg: TR.bankCapDeg,
    floorKias: KIAS_OUTSIDE_LAB,
    rejoin: true,
    stepDown: true,
  };
  // The decision point, where the turning rejoin's way in takes over: TRJ's own, on its line 30° off Lead's tail at route's
  // lateral spacing, about 240 ft from Lead (TS-182, TS-183); to line astern the same range straight up the six.
  const decisionFt = Math.abs(route.left) / Math.cos(TR.lineDeg * DEG);
  const decision = { fwd: -decisionFt * Math.sin(TR.lineDeg * DEG), left: route.left };
  // The bid out goes to the rejoin line, not to Lead (TS-242, 
  // the owner's ruling): from the six at the bid-out point out to where the line passes at that same range, so his range
  // holds while he moves out; then he rides the line itself up to the decision point, bank taking him onto it and up it.
  const hit = { fwd: -A.vectorAtFt * Math.sin(TR.lineDeg * DEG), left: Math.sign(route.left) * A.vectorAtFt * Math.cos(TR.lineDeg * DEG) };
  const upLine = lineTo(decision, hit);
  // He holds the overtake until slowing at SR.slowKtps just brings him to the turning rejoin's 210 KIAS at the decision
  // point (TURNING_REJOIN.frozenKias; the owner's ruling).
  const arriveOver = TR.frozenKias - KIAS_OUTSIDE_LAB;
  const arrive = (remainingFt) => ({ overKt: arriveOver, decelKtps: SR.slowKtps, remainingFt });
  // He leaves the six bidLeadSec of closure before the bid-out point, so the bid out's capture banks him early.
  const bidAtFt = A.vectorAtFt + overtakeKt * KT_FTPS * SR.bidLeadSec;
  const sixPhase = phase({ fwd: -A.vectorAtFt, left: 0, alt: wakeFt }, {
    ...common,
    ...handling,
    line: SIX_LINE,
    ...(close ? { settleSec: SR.sixSettleSec } : {}), // from fighting wing taking the last of it out quickly, so he is on it well back
    establishFt: SR.sixOnFt, // on the six, lined up, before the bid out (the owner's ruling); full power still comes off at captureFt
    captureAt,
    windowFt: astern ? decisionFt : bidAtFt,
    carrotWindowFt: astern ? 0 : bidAtFt,
    rideKias,
    easeFromFt: -Infinity,
    arrive: arrive(astern ? (aim) => aim.along - decisionFt : (aim) => aim.along - A.vectorAtFt + upLine.len),
    initialPclMax: true,
  });
  // Too tight in the cone to collapse at full power and still be on the six behind the window (the owner's ruling): he first makes room, turning onto the six at
  // Lead's speed, so the turn itself drops him back, aiming STRAIGHT_REJOIN.roomBackFt behind Lead; then the overtake.
  const phases = tight
    ? [phase({ fwd: -SR.roomBackFt, left: 0, alt: wakeFt }, {
      ...common,
      ...handling,
      line: SIX_LINE,
      establishFt: SR.sixOnFt,
      captureAt: -SR.roomBackFt,
      windowFt: Infinity,
      carrotWindowFt: SR.roomBackFt,
      rideKias: KIAS_OUTSIDE_LAB,
      easeFromFt: -Infinity,
    }), { ...sixPhase, initialPclMax: false }]
    : [sixPhase];
  if (!astern) {
    // 3. The bid out and up the line, one ride on the rejoin line itself (TS-242; 
    // the owner's ruling). From the six at the bid-out point he closes on the line across it at the collapse's gentle pace, holding his
    // place along it (the ride keeps him at the capture point, `hit`, until he is on the line, so his range off Lead holds);
    // on it, bank takes him onto it and he rides it up to the decision point at walking pace, as TRJ's ride does. Until
    // V2.561 the bid out ran a straight line to the decision point, closing on Lead while still short of the line.
    phases.push(phase({ fwd: decision.fwd, left: decision.left, alt: wakeFt }, {
      ...common,
      tauSec: SR.collapseHeadingTauSec,
      roll: SR.collapseRoll,
      bankCapDeg: SR.collapseBankCapDeg,
      stopFtps2: G_FTPS2 * Math.tan(SR.collapseStopBankDeg * DEG),
      line: upLine,
      newRide: true, // a new line: he captures it afresh
      holdCut: { cutDeg: Math.sign(route.left) * SR.bidCutDeg, leadSec: SR.lineLeadSec }, // one bank onto the cut, then wings level until on the line, no bank toward Lead until then (TS-243)
      captureAt: upLine.len, // on the line where it passes the bid-out point's range: no closer to Lead until on it
      establishFt: SR.lineOnFt,
      windowFt: 0,
      carrotWindowFt: 0,
      rideKias,
      easeFromFt: -Infinity,
      arrive: arrive((aim) => aim.along),
    }));
  }

  const first = trackPhases({ refs: { [lead.id]: rec }, wing0: wing, t0, phases, blockFt, init: { accelKtps: 0 }, stopWhenSettled: true });
  if (!first.run.ok) return null;
  const points = first.run.points;
  const N = points.length;
  const firstRec = recordFlight(wing, { segments: [{ kind: 'bankTrack', points }], profile: first.profile }, t0);

  // Where he joined Lead's six (for the card) and the 3/9 watch on the way.
  let sixFt = null;
  let cutDeg = 0;
  for (let i = 0; i <= N; i++) {
    const L = rec.at(i);
    const W = firstRec.at(i);
    const rel = relativeTo(L, W);
    if (sixFt === null) cutDeg = Math.max(cutDeg, Math.abs(wrapPi(W.headingRad - L.headingRad)) / DEG);
    if (sixFt === null && Math.abs(rel.left) <= SR.sixOnFt) sixFt = -rel.fwd;
    if (rel.fwd > 0 && Math.hypot(rel.fwd, rel.left) < LANE.rangeFt) return null;
  }
  // Must be on Lead's six behind the bid-out point's window (Fig 12.17).
  if (sixFt === null || sixFt < TR.windowFarFt) return null;

  // At the decision point: his closure (range rate; stable is under 20 kt, TS-110), from the last two steps.
  const L1 = rec.at(N);
  const W1 = firstRec.at(N);
  const b0 = bodyIn(rec.at(N - 1), firstRec.at(N - 1));
  const b1 = bodyIn(L1, W1);
  const r0 = Math.hypot(b0.fwd, b0.left, b0.up);
  const r1 = Math.hypot(b1.fwd, b1.left, b1.up);
  const closureKt = (r0 - r1) / dt / KT_FTPS;
  const slot = pairSlot(to, astern ? 0 : side, spacingFt);

  let wingSegments;
  let profile = first.profile;
  let laneFwdFt = first.run.laneFwdFt ?? -Infinity;
  let maxBank = first.run.maxBankDeg ?? 0;
  let overshoot = false;
  if (closureKt > TR.stableKt[1]) {
    // Not stable at the window (more than 20 kt): the overshoot, behind and below Lead (SMM 12.27 para 65).
    overshoot = true;
    const over = onClosure(overshootLegs(side, to, astern ? 0 : side, spacingFt), { closeIn: true }).map((p, i) => ({
      ...p,
      slot: { ...p.slot, alt: p.slot.alt + leadAlt },
      ...(i === 0 ? { bankCapDeg: TR.overshootBankDeg } : {}),
    }));
    const again = trackPhases({ refs: { [lead.id]: rec }, wing0: wing, t0, phases: [...phases, ...over], blockFt, init: { accelKtps: 0 }, stopWhenSettled: false });
    if (!again.run.ok) return null;
    wingSegments = [{ kind: 'bankTrack', points: again.run.points }];
    profile = again.profile;
    laneFwdFt = again.run.laneFwdFt ?? laneFwdFt;
    maxBank = again.run.maxBankDeg ?? maxBank;
  } else {
    // 4-5. The turning rejoin's way in from here (TS-182 (4)-(5)): a place moving from where he is, with the closure he
    // brings, into route and up the spinner-to-wingtip line into echelon (to line astern up under Lead's tail into it),
    // flown by holdInPlane with his own limits. Lead flies straight on, so his wing plane is level.
    const vel = { fwd: (b1.fwd - b0.fwd) / dt, left: (b1.left - b0.left) / dt, up: (b1.up - b0.up) / dt };
    const tail = tailPath(b1, vel, side, to, spacingFt, side);
    const W_settled = handOverAt(firstRec, N);
    const leadFrom = fromStep(rec, N);
    const { rel } = holdInPlane(leadFrom, L1, W_settled, { fwd: slot.fwd, left: slot.left, up: slot.alt }, tail.steps, tail.bodyAt, TR.tailHold);
    const poses = heldPoses(leadFrom, W_settled, rel, rel.length - 1);
    if ((N + poses.length) * dt > CHANGE_LIMIT_SEC) return null;
    wingSegments = [{ kind: 'bankTrack', points }, { kind: 'poseTrack', poses }];
    poses.forEach((p, i) => {
      const ahead = relativeTo(rec.at(N + i + 1), { xFt: p.x, yFt: p.y }).fwd;
      laneFwdFt = Math.max(laneFwdFt, ahead);
      maxBank = Math.max(maxBank, Math.abs(p.bank));
    });
  }
  const fullRec = recordFlight(wing, { segments: wingSegments, profile }, t0);
  const endStep = wingSegments.reduce((n, sg) => n + (sg.kind === 'bankTrack' ? sg.points.length : sg.poses.length), 0);
  // Never ahead of Lead's 3/9 line close to him, the way in and the overshoot included (the overshoot lane, slots.js LANE).
  for (let i = N; i <= endStep; i++) {
    const rel = relativeTo(rec.at(i), fullRec.at(i));
    if (rel.fwd > Math.max(0, slot.fwd) && Math.hypot(rel.fwd, rel.left) < LANE.rangeFt) return null;
  }
  const slotFwdFt = Math.max(0, slot.fwd);
  return {
    plan: { segments: wingSegments, profile },
    end: { lead: rec.at(endStep), wing: fullRec.at(endStep) },
    sixFt,
    cutDeg,
    closureKt,
    decisionFt,
    overshoot,
    side,
    slotFwdFt,
    maxBankDeg: maxBank,
    laneFwdFt,
    durationSec: endStep * dt,
  };
}

/**
 * The straight-ahead rejoin as a "Change formation" plan (planGoTo's shape, transitions.js), or null when it does not apply or
 * does not settle (formation.js then tries the line and tracker planners). It applies to the 2-ship with the straight-ahead
 * rejoin chosen, from line abreast or fighting wing to echelon, route or line astern.
 * options: { side, spacingFt, blockFt, rejoin, lastSide }, as planGoTo's.
 */
export function planStraightRejoin(pair, to, options = {}, t0 = 0) {
  const [lead, wing] = pair;
  if (pair.length !== 2 || !CLOSE_TARGETS.has(to) || options.rejoin !== 'straight') return null;
  const from = classify([lead, wing]);
  // From trail after a break and rejoin (TS-175) #2 is on Lead's six already, on the side he broke from (the owner's ruling).
  const trail = from.key === 'other' && Boolean(options.trailSide);
  if (from.key !== 'lab' && from.key !== 'fw' && !trail) return null;
  const spacingFt = options.spacingFt ?? 6000;
  const blockFt = options.blockFt ?? 8000;
  const s = (trail ? options.trailSide : from.side) || Math.sign(relativeTo(lead, wing).left) || (options.lastSide ?? -1);
  const want = options.side ?? 'keep';
  const sTo = sideFor(to, want, s);
  const leadSegs = Math.abs(lead.kias - KIAS_OUTSIDE_LAB) > 0.5 ? [speedSeg(lead.kias, KIAS_OUTSIDE_LAB, blockFt)] : [];
  const rec = recordFlight(lead, { segments: leadSegs }, t0);

  let best = null;
  const asked = STRAIGHT_REJOIN.overtakeKt; // 25 KIAS over Lead up the six (TS-239): smaller ones only if it would put him ahead of Lead's 3/9 line
  const overtakes = [asked, ...Object.values(REJOIN_CLOSURE_KT).filter((kt) => kt < asked).sort((a, b) => b - a)];
  for (const overtakeKt of overtakes) {
    const flown = flyStraightRejoinWith({ lead, wing, rec, s, to, sTo, spacingFt, blockFt, t0, overtakeKt, trail })
      ?? flyStraightRejoinWith({ lead, wing, rec, s, to, sTo, spacingFt, blockFt, t0, overtakeKt, trail, tight: true });
    if (flown) {
      best = { ...flown, overtakeKt };
      break;
    }
  }
  if (!best || best.durationSec > CHANGE_LIMIT_SEC) return null;
  const judged = judge([best.end.lead, best.end.wing], { key: to }, { spacingFt });
  if (!judged.inBand) return null;

  const label = FORMATIONS[to].label;
  const sideWord = to === 'astern' ? '' : sTo > 0 ? ' left' : ' right';
  const fromWord = trail ? 'Trail after the break' : FORMATIONS[from.key].label;
  const fromSide = trail ? '' : s > 0 ? ' left' : ' right';
  const sideTo = best.side > 0 ? 'left' : 'right';
  const way = to === 'astern'
    ? `comes straight up the six, takes it off to ${TURNING_REJOIN.frozenKias} KIAS from about ${STRAIGHT_AHEAD.vectorAtFt} ft and moves up under Lead's tail into line astern`
    : `from about ${STRAIGHT_AHEAD.vectorAtFt} ft bids out toward the ${sideTo}, his vector slightly away from Lead, taking it off to ${TURNING_REJOIN.frozenKias} KIAS, and from the turning rejoin's decision point, about ${Math.round(best.decisionFt / 10) * 10} ft from Lead, carries that walking pace up the line ${to === 'route' ? 'into route' : 'through route into echelon'}, as the turning rejoin does`;
  const ending = best.overshoot ? ` Closing at ${Math.round(best.closureKt)} kt at the decision point, more than ${TURNING_REJOIN.stableKt[1]}, he overshoots behind and below Lead and comes back in (SMM 12.27 para 65).` : '';
  return {
    ok: true,
    plans: {
      [lead.id]: { segments: leadSegs.map((x) => ({ ...x })) },
      [wing.id]: best.plan,
    },
    note: `${fromWord}${fromSide} to ${label}${sideWord}: straight-ahead rejoin. Lead flies straight on at ${KIAS_OUTSIDE_LAB} KIAS. #2 goes to full power and turns up to ${Math.round(best.cutDeg / 5) * 5}° onto Lead's six, falling back as he turns, onto it about ${Math.round(best.sixFt / 50) * 50} ft back, a few feet low with Lead's stabilizer on his wingtips. There he sets ${best.overtakeKt} KIAS of overtake${best.overtakeKt < asked ? ` (${asked} would put him ahead of Lead's 3/9 line from here)` : ''}, then ${way} (SMM 12.26 paras 62-63, Fig 12.17).${ending}`,
    label: `${label}${sideWord}`,
    flying: `${fromWord}${fromSide} to ${label}${sideWord} (straight-ahead rejoin)`,
    from: from.key,
    fromSide: s,
    to,
    side: to === 'astern' ? 0 : best.side,
    rejoinKind: 'straight',
    leadTurnDeg: 0,
    laneFwdFt: best.laneFwdFt,
    laneWarnFt: best.laneFwdFt > best.slotFwdFt + TURNING_REJOIN.laneTolFt ? best.laneFwdFt - best.slotFwdFt : null,
    maxBankDeg: best.maxBankDeg,
    judged,
    endSec: t0 + best.durationSec,
    rejoining: true,
  };
}
