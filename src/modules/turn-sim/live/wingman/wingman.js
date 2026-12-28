// The close-formation wingman, one step (B1, TS-226; spec 7b.2 and 7b.8): Lead flies → perception (what he sees, 0.3 s
// late) → supervisor (the job) → close-formation technique (the correction on each axis, and the holding power) → shaper
// (pressure-sized inputs) → his aircraft, the same point mass as Lead's (fluid-lead.js stepLead, TS-225) → his new place
// goes back into what he sees. Drives #2 in 2-ship close formations, close turns, and station changes (formation.js;
// B2/B3, TS-231).
//
// Frames and signs (one place for them, spec 7b.8 and the audit's gap "units and signs in one place"):
//  - World: feet and seconds; x east, y north, z up (heights absolute, the block included, as stepLead's st.pm).
//  - The aircraft he flies off (`ref`, Lead in the 2-ship; written for the one ahead in the 4-ship later): only its
//    position, velocity and body up are read (perception.js seenOf; TS-211), never its plan, roll rate, roll acceleration
//    or G.
//  - Its frame: nose along its velocity, up its body up, left = up × nose. Bank and roll rate left wing down positive (the
//    Turn Sim's way). stepLead's own st.bank is the point mass's way, right wing down positive: never mixed here, because
//    he asks stepLead for a lift vector, not a bank.
//  - His deviation: off the plane (+ above Lead's wing plane), off the line (+ ahead of the spinner-to-wingtip line), along
//    the line (+ out, away from Lead); his place from slots.js (echelon about 18 ft back, 43 ft out, 3 ft down).
//  - His controls: G along Lead's lift line, lift along Lead's wing line (bank off Lead's; left +), torque in percent
//    (turned into stepLead's throttle with power.js throttleAtTorque at his own speed and height).
//  - Steps of 0.05 s (flight.js STEP_SEC). No randomness (spec 7b.6d item 11).
//
// The state `w` is never changed in place: stepWingman returns a new one. startFrom fills it from the motion he already
// has (bumpless, 7b.6d item 2): his memory of the picture over the last 0.3 s (from his velocity and the acceleration the
// tracker hands over, kinematic.js handOverAt), the job for what he sees, the trims at zero and his torque as it is, so the
// first step reads the picture as it is moving, from the tracker's up to 8 ft/s, and nothing lurches.
import { G_FTPS2, KT_TO_FTPS } from '../../../../core/units.js';
import { leadStateOf, stepLead } from '../fluid-lead.js';
import { applyPose } from '../kinematic.js';
import { add3, len3, poseOf3d, scale3 } from '../attitude.js';
import { pairSlot, LINE_BACK_PER_OUT } from '../slots.js';
import { throttleAtTorque, powerFrom, withEngine } from '../power.js';
import { ENGINE } from '../handling.js';
import { STEP_SEC } from '../flight.js';
import { REGAIN, CLOSE_WING, CLOSE_SEE, FW_WING } from '../wing-moves.js';
import { startPerception, perceive, look, seenOf, lineDeviation, placeDeviation, aimAt } from './perception.js';
import { startJob, supervise, progress, deconflict } from './supervisor.js';
import { startLaw, holdingTorque, closeLaw, liftFor, torqueFromThrottle } from './close-formation.js';
import { startHand, shape } from './shaper.js';
import { brakingCapacities, decelAtTorqueFtps2, startBrakeArbiter, stepBrakeArbiter } from './energy.js';
import { catchUp, catchUpShare } from './catch-up.js';
import { stepPilotBias, effectiveAxisBias } from './pilot-bias.js';

const C = CLOSE_WING;
const R = C.rejoin;
const SIGHT_STEPS = Math.round(CLOSE_SEE.delaySec / STEP_SEC);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const vec = (a) => (a ? { x: a[0], y: a[1], z: a[2] } : null);

/** Cubic Hermite wing-plane ease from `(plane0, rate0)` down to `(0, 0)` over `planeT` (TS-126, TS-182, TS-247). */
function rejoinPlaneOffsetFt(rejoin) {
  if (!rejoin || !(rejoin.t < rejoin.planeT)) return 0;
  const u = clamp(rejoin.t / Math.max(rejoin.planeT, 1e-6), 0, 1);
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  return h00 * rejoin.plane0 + h10 * (rejoin.planeT * rejoin.rate0);
}

/**
 * The wingman's state from his aircraft (flight.js fields; a tracker hand-over's velFtps and accFtps2 when it has them)
 * and the state of the aircraft he flies off (refSt: stepLead's or leadStateOf's). opts: { blockFt, key (the close
 * formation, slots.js), side (+1 left of it, -1 right), refAcc (its acceleration, ft/s², if known) }.
 */
export function startFrom(aircraft, refSt, { blockFt, key = 'echelon', side, refAcc = null, st: givenSt = null, seedBuf = null, brakeArbiter = null, pilotBias = null, config = null, densityAltOffsetFt = 0 }) {
  const st = givenSt ?? leadStateOf(aircraft, blockFt, densityAltOffsetFt);
  const effSide = side || 1;
  const place = pairSlot(key, key === 'astern' ? 0 : effSide);
  const per = startPerception(seenOf(refSt), seenOf(st), { place, side: effSide, refAcc, ownAcc: vec(aircraft.accFtps2), seedBuf });
  const seen = look(per);
  const job = startJob(seen);
  const aeroOpts = config || densityAltOffsetFt ? { config, densityAltOffsetFt } : null;
  const holdPct = holdingTorque(seen, st, place, key, aeroOpts);
  const dAlt = st.pm.z + (densityAltOffsetFt ?? 0);
  const torquePct = st.eng?.thr !== null && st.eng?.thr !== undefined ? torqueFromThrottle(st.eng.thr, st.kias, dAlt) : holdPct;
  const initThr = st.eng?.thr != null ? st.eng.thr : clamp(throttleAtTorque(torquePct, st.kias, dAlt), 0, 1);
  const arbiter = brakeArbiter ?? startBrakeArbiter();
  return {
    st, per, job, law: startLaw(), hand: startHand({ torquePct }, job),
    place, homePlace: null, side: effSide, key, blockFt, t: 0,
    flags: { outOfPower: false, boards: false }, route: null, guard: null, rejoin: null,
    pilotBias: pilotBias ?? null,
    brakeArbiter: arbiter,
    lastOutput: {
      lift: scale3(st.bodyUp, st.g ?? 1),
      throttle: initThr,
      boards: Boolean(arbiter?.on),
      g: st.g ?? 1,
      torquePct,
    },
  };
}

/**
 * B3/B4 (spec 7c.3, 7d; TS-231, TS-234, TS-247, TS-254): the live wingman starting a change between close formations (`stationChange`)
 * or Phase 2 close capture from a rejoin (`opts.rejoin` truthy, `rejoinPlaces`).
 */
export function withChange(w, places, key, opts = {}) {
  if (!places.length) return w;
  const first = places[0];
  const side = first.side || w.side || 1;
  const place = first.key ? pairSlot(first.key, first.key === 'astern' ? 0 : side) : { fwd: first.fwd, left: first.left, alt: first.alt };
  const per = aimAt(w.per, place, side);
  if (!opts.rejoin) {
    return { ...w, key, homePlace: null, route: { places, i: 0 }, place, side, per, rejoin: null };
  }
  const seen0 = look(per);
  const plane0 = seen0.dev.plane;
  const rate0 = seen0.rate.plane;
  const planeT = Math.max(R.planeEaseSec, Math.sqrt((6 * Math.abs(plane0)) / Math.max(R.planeEaseG * G_FTPS2, 1)));
  const kind = seen0.under ? 'outBeforeUp' : 'rejoinIn';
  const job = { kind, sinceSec: 0, masks: { plane: 1, line: 1, along: 1 }, upOk: !seen0.under };
  const lift0 = opts.fromLift === undefined ? scale3(w.st.bodyUp, w.st.g) : opts.fromLift;
  const throttle0 = opts.fromThrottle === undefined ? (w.st.eng?.thr ?? null) : opts.fromThrottle;
  const paceFtps = first.paceFtps ?? null;
  return {
    ...w,
    key,
    homePlace: null,
    job,
    route: { places, i: 0 },
    place,
    side,
    per,
    rejoin: { t: 0, plane0, rate0, planeT, lift0, throttle0, paceFtps },
  };
}

/** Whether he is flying a change's list of places (B3), and the place of it he is flying to: { i, n, key, side } or null. */
export function changeOf(w) {
  if (!w.route) return null;
  const p = w.route.places[w.route.i];
  return { i: w.route.i, n: w.route.places.length, key: p.key, side: p.side };
}

/**
 * One step. refSt: the aircraft he flies off, at the same moment as his own state (before either steps). Returns { w, trace },
 * trace: what he saw and did this step, for the gauge and the plot page ({ t, job, dev, rate, under, gWant, bankOffDeg,
 * torquePct, holdPct, flags }).
 */
export function stepWingman(w, refSt, opts = null) {
  const config = opts?.config ?? null;
  const dOff = opts?.densityAltOffsetFt ?? w.st.densityAltOffsetFt ?? 0;
  const dAlt = w.st.pm.z + dOff;
  const aeroOpts = config || dOff ? { config, densityAltOffsetFt: dOff } : null;
  const refSeen = seenOf(refSt);
  const ownSeen = seenOf(w.st);
  const p = perceive(w.per, refSeen, ownSeen);
  const seen = p.seen;
  const pilotBias = w.pilotBias?.active
    ? stepPilotBias(w.pilotBias, STEP_SEC, Math.hypot(seen.rel.fwd, seen.rel.left, seen.rel.up))
    : (w.pilotBias ?? null);
  const rejoining = Boolean(w.rejoin && w.route);
  const barrierBoards = Boolean(w.brakeArbiter?.on);
  const barrierIdle = Boolean(w.guard?.idle);
  const barrierClosure = Boolean(w.guard?.closure);
  const job = supervise(w.job, seen, STEP_SEC, Boolean(w.route) || barrierClosure, rejoining);
  const holdPct = holdingTorque(seen, w.st, w.place, w.key, aeroOpts);
  const activeStep = w.route ? w.route.places[w.route.i] : null;
  const rawPaceFtps = activeStep ? activeStep.paceFtps : null;
  let paceFtps = rawPaceFtps;
  if (w.rejoin && rawPaceFtps != null) {
    const prevPace = w.rejoin.paceFtps ?? rawPaceFtps;
    const maxPaceStep = 10 * STEP_SEC;
    const maxPaceUp = w.route.i > 0 ? R.legPaceUpFtps2 * STEP_SEC : maxPaceStep;
    paceFtps = prevPace + clamp(rawPaceFtps - prevPace, -maxPaceStep, maxPaceUp);
  }
  const effPaceFtps = barrierClosure ? Math.max(paceFtps ?? C.paceFtps, R.paceFtps) : paceFtps;
  const planeOffsetFt = barrierClosure ? 0 : rejoinPlaneOffsetFt(w.rejoin);
  const thrBlendSec = R.throttleBlendSec ?? R.liftBlendSec;
  const antiEndU = FW_WING.handOver?.antiWindupEndU ?? 0.9;
  const liftFading = !barrierClosure && Boolean(w.rejoin?.lift0) && (w.rejoin.t / Math.max(R.liftBlendSec, 1e-6)) < antiEndU;
  const thrFading = Boolean(w.rejoin && w.rejoin.throttle0 != null) && (w.rejoin.t / Math.max(thrBlendSec, 1e-6)) < antiEndU;
  const law = closeLaw(w.law, seen, job, {
    st: w.st, side: w.side, key: w.key, holdPct,
    held: {
      plane: w.hand.held.plane || liftFading,
      side: w.hand.held.side || liftFading,
      fore: w.hand.held.fore || thrFading,
    },
    place: w.place, paceFtps: effPaceFtps,
    flowPaceFtps: !barrierClosure ? (activeStep?.flowPaceFtps ?? 0) : 0,
    torqueNow: w.hand.torquePct, planeOffsetFt,
    holdLane: !barrierClosure && Boolean(activeStep?.holdLane),
    rideLine: !barrierClosure && Boolean(activeStep?.rideLine),
    config, densityAltOffsetFt: dOff,
  });
  // A new leg of a rejoin moves the place he flies to all at once. He starts it from the pressures he is holding and fades
  // them into the new leg's, so his bank, G and power flow on. Dropped at once if he has to stay clear of Lead.
  const leg = w.route ? w.route.i : null;
  let legFade = barrierClosure ? null : (w.legFade ?? null);
  if (!barrierClosure && w.rejoin && leg > 0 && w.legSeen !== leg) {
    legFade = {
      t: 0,
      up: w.hand.upCorrG - law.want.upCorrG,
      left: w.hand.leftCorrG - law.want.leftCorrG,
      torque: w.hand.torquePct - Math.min(100, law.want.torquePct),
    };
  }
  let want = law.want;
  if (legFade) {
    const u = Math.min(1, legFade.t / R.legFadeSec);
    const k = 1 - u * u * (3 - 2 * u);
    want = {
      ...want,
      upCorrG: want.upCorrG + k * legFade.up,
      leftCorrG: want.leftCorrG + k * legFade.left,
      torquePct: Math.min(100, want.torquePct) + k * legFade.torque,
    };
    legFade = u >= 1 ? null : { ...legFade, t: legFade.t + STEP_SEC };
  }
  const hand = shape(w.hand, want, job, seen.g);
  const liftCf = liftFor(seen, w.st, hand.mem);
  let lift = liftCf;
  if (!barrierClosure && w.rejoin?.lift0 && w.rejoin.t < R.liftBlendSec) {
    const uLift = clamp((w.rejoin.t + STEP_SEC) / Math.max(R.liftBlendSec, 1e-6), 0, 1);
    const alpha = uLift * uLift * (3 - 2 * uLift);
    lift = add3(scale3(w.rejoin.lift0, 1 - alpha), scale3(liftCf, alpha));
  }
  // Well out of position, holding (no change, no rejoin and nothing closing on Lead): he catches up (catch-up.js).
  const lostShare = w.route || w.rejoin || barrierClosure || !w.place ? 0
    : catchUpShare(Math.hypot(seen.rel.fwd - w.place.fwd, seen.rel.left - w.place.left, seen.rel.up - w.place.alt));
  if (lostShare > 0) {
    const c = catchUp({ refLate: p.mem.buf[p.mem.buf.length - 1 - SIGHT_STEPS].ref, g: seen.g, st: w.st, place: w.place, config, altFt: dAlt });
    lift = add3(scale3(lift, 1 - lostShare), scale3(c.lift, lostShare));
    const from = w.hand.torquePct;
    const most = REGAIN.torquePctps * STEP_SEC;
    hand.mem.torquePct = clamp(hand.mem.torquePct + lostShare * (c.torquePct - hand.mem.torquePct), from - most, from + most);
  }
  const thrCf = throttleAtTorque(hand.mem.torquePct, w.st.kias, dAlt);
  let throttle = thrCf;
  if (w.rejoin && w.rejoin.throttle0 != null && w.rejoin.t < thrBlendSec) {
    const uThr = clamp((w.rejoin.t + STEP_SEC) / Math.max(thrBlendSec, 1e-6), 0, 1);
    const alphaThr = uThr * uThr * (3 - 2 * uThr);
    throttle = w.rejoin.throttle0 * (1 - alphaThr) + thrCf * alphaThr;
  }
  let appliedTorquePct = throttle === thrCf ? hand.mem.torquePct : clamp(torqueFromThrottle(throttle, w.st.kias, dAlt), 0, 100);
  if (barrierIdle) {
    throttle = 0;
    appliedTorquePct = 0;
  }
  const cleanConfig = !config || config === 'clean';
  const useBoards = cleanConfig && (barrierIdle || Boolean(w.brakeArbiter?.on) || Boolean(opts?.boards));
  const st = stepLead(w.st, {
    lift,
    throttle,
    ...(config ? { config } : {}),
    ...(dOff ? { densityAltOffsetFt: dOff } : {}),
    ...(useBoards ? { boards: true } : {}),
  });
  // B3/B4 (spec 7c.3, 7d; TS-234): where he aims next step, with always-on close deconfliction on every step.
  const powerOffPct = Math.abs(hand.mem.torquePct - clamp(law.want.torquePct, 0, 100));
  const route = progressOf(w, seen, planeOffsetFt, powerOffPct);
  const target = route ? route.places[route.i] : { key: w.key, side: w.side };
  const side = target.side || w.side;
  const basePlace = route
    ? (target.key ? pairSlot(target.key, target.key === 'astern' ? 0 : side) : { fwd: target.fwd, left: target.left, alt: target.alt })
    : (w.homePlace ?? pairSlot(w.key, w.key === 'astern' ? 0 : side));
  const bias = !route && pilotBias?.active ? effectiveAxisBias(pilotBias) : null;
  const rawPlace = bias
    ? {
        fwd: basePlace.fwd + bias.foreFt,
        left: basePlace.left + side * bias.spacingFt,
        alt: basePlace.alt + bias.heightFt,
      }
    : basePlace;
  const k = LINE_BACK_PER_OUT;
  const vLeft = (w.side * (k * seen.rate.line + seen.rate.along)) / Math.hypot(1, k);
  const vFwd = (seen.rate.line - k * seen.rate.along) / Math.hypot(1, k);
  // Post-DP stopping-distance closure barrier (R10, Step 12.4): real stepLead braking rates via shared energy.js.
  let brakeCtx = null;
  if (w.rejoin || vFwd > 8 * KT_TO_FTPS || barrierBoards || barrierClosure) {
    const cap = brakingCapacities(w.st.kias, dAlt, 1, config);
    const cleanBrakeFtps2 = Math.max(0.5, decelAtTorqueFtps2(C.brakeTorquePct, w.st.kias, dAlt, 1, { config }));
    const idleBoardsBrakeFtps2 = Math.max(0.5, cap.idleBoardsFtps2);
    brakeCtx = {
      cleanBrakeFtps2,
      idleBoardsBrakeFtps2,
      reactSec: CLOSE_SEE.delaySec + ENGINE.quickSec,
      side,
      ...(Number.isFinite(opts?.minAltFt) ? { minRelAltFt: opts.minAltFt - refSt.pm.z } : {}),
    };
  }
  const guarded = deconflict(rawPlace, seen.rel, vLeft, w.guard, vFwd, brakeCtx);
  const brakeArbiter = stepBrakeArbiter(
    w.brakeArbiter ?? startBrakeArbiter(),
    {
      need: guarded.guard.brakeNeed ?? 0,
      override: !cleanConfig ? 'forceOff' : guarded.guard.idle ? 'forceOn' : 'none',
      cleanConfig,
    },
    STEP_SEC,
    FW_WING.brakes,
  );
  const per = aimAt(p.mem, guarded.place, side);
  let rejoin = null;
  if (w.rejoin) {
    const tNext = w.rejoin.t + STEP_SEC;
    const blendEnd = Math.max(w.rejoin.planeT, R.liftBlendSec, thrBlendSec);
    // Onto a new leg at the speed he is really moving, not the last leg's pace.
    const newLeg = Boolean(route && w.route && route.i !== w.route.i);
    const pace = newLeg ? Math.max(1, Math.hypot(seen.rate.line, seen.rate.along)) : paceFtps;
    rejoin = !route && tNext >= blendEnd ? null : { ...w.rejoin, t: tNext, paceFtps: pace };
  }
  const next = {
    ...w, st, per, job, law: law.mem, hand: hand.mem, t: w.t + STEP_SEC,
    flags: hand.flags, legFade, legSeen: leg, route, place: guarded.place, side, guard: guarded.guard, rejoin,
    pilotBias,
    brakeArbiter,
    boards: Boolean(cleanConfig && (brakeArbiter.on || opts?.boards)),
    idle: Boolean(guarded.guard.idle),
    lastOutput: {
      lift,
      throttle: barrierIdle ? 0 : throttle,
      boards: useBoards,
      g: len3(lift),
      torquePct: appliedTorquePct,
    },
  };
  return {
    w: next,
    trace: {
      t: next.t, job: job.kind, dev: seen.dev, rate: seen.rate, under: seen.under,
      gWant: seen.gAhead + seen.ffUpG + hand.mem.upCorrG, leftG: seen.ffLeftG + hand.mem.leftCorrG,
      torquePct: appliedTorquePct, holdPct, flags: hand.flags,
      // the loops' terms and each control asked against granted by the hand (plan T29m part 2; T29r's trace half)
      terms: law.terms, asked: { upCorrG: law.want.upCorrG, leftCorrG: law.want.leftCorrG, torquePct: law.want.torquePct }, ffUpG: seen.ffUpG, ffLeftG: seen.ffLeftG, gAheadG: seen.gAhead,
      change: route ? { i: route.i, n: route.places.length, key: target.key } : null, guard: guarded.guard,
    },
  };
}

/**
 * A change's list after this step (B3/B4): on to the next place once he has passed the one he flies to, null once settled
 * on the last (supervisor.js progress), read against the place itself, not the guarded aim. seen.rel: where he is in the
 * other aircraft's frame (as he saw it); powerOffPct: his torque off the setting he wants (%), for a place that waits for it.
 */
function progressOf(w, seen, planeOffsetFt = 0, powerOffPct = 0) {
  if (!w.route) return null;
  const t = w.route.places[w.route.i];
  const last = w.route.i === w.route.places.length - 1;
  const s = t.side || w.side;
  const pl = t.key ? pairSlot(t.key, t.key === 'astern' ? 0 : s) : t;
  const upErr = seen.rel.up - pl.alt - (last ? 0 : planeOffsetFt);
  const inPlaneOffFt = Math.hypot(seen.rel.fwd - pl.fwd, seen.rel.left - pl.left);
  const offFt = !last && w.rejoin && Math.abs(upErr) <= 22 ? inPlaneOffFt : Math.hypot(inPlaneOffFt, upErr);
  const movingFtps = Math.hypot(seen.rate.plane, seen.rate.line, seen.rate.along);
  const lineOffFt = Math.abs(lineDeviation(seen.rel, pl, s).line);
  return progress(w.route, offFt, movingFtps, lineOffFt, powerOffPct);
}

/**
 * Whether he is settled on his place against the aircraft he flies off as it is now (refSt): within about 1 ft on every
 * axis and closing under about 1 ft/s (spec 7b.7's "within about 1 ft"; the gauge's settle; B2's end of a live close turn).
 */
export function settledOn(w, refSt) {
  const d = placeDeviation(seenOf(refSt), seenOf(w.st), w.place, w.side);
  const r = w.per.filt.rate;
  return Math.max(Math.abs(d.plane), Math.abs(d.line), Math.abs(d.along)) <= 1 && Math.max(Math.abs(r.plane), Math.abs(r.line), Math.abs(r.along)) <= 1;
}

/** The live wingman flying to a new place (the echelon setting moved, TS-230): his state with it, nothing else changed. */
export function withPlace(w, place) {
  return { ...w, place, homePlace: place, per: aimAt(w.per, place, w.side) };
}

/** The inputs he holds now (for the next technique to start from, B5): { upCorrG, leftCorrG, torquePct }. */
export function inputsOf(w) {
  const { upCorrG, leftCorrG, torquePct } = w.hand;
  return { upCorrG, leftCorrG, torquePct };
}

/**
 * Writes his aircraft's fields from his state as the live laws do (fluid-wing-live.js: attitude.js poseOf3d, kinematic.js
 * applyPose), with his power and engine (power.js), so the 3D view, the judge and the card read him as today.
 */
export function applyTo(aircraft, w) {
  const s = w.st;
  const stage = w.boards ? (w.idle ? 'idleBoards' : 'boards') : w.idle ? 'idle' : null;
  const nz = s.accPerp ? 1 + s.accPerp.z / G_FTPS2 : 1;
  applyPose(aircraft, poseOf3d({ x: s.pm.x, y: s.pm.y, altAbove: s.pm.z - w.blockFt, vel: s.vel, up: s.bodyUp, kias: s.kias, g: s.g, rollDps: -s.rollRate, nz }));
  aircraft.power = withEngine(powerFrom(stage, s.eng?.thr ?? null, s.kias, s.pm.z), s.eng);
}
