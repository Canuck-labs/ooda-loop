// The wingman's supervisor: what job he is on. In close formation, the job state machine (B1, B3; spec 7b.2, 7c.3;
// TS-226, TS-231); in fighting wing, the phase and case (B03, S21, S22; spec 7e §7.5) and the technique picker (B04, S23;
// spec 7e §7.10; the review D5, D6).
// Where it fits: wingman.js stepWingman (and the close hand-over) calls supervise, progress and deconflict each step;
// formation.js plans a change's places with stationChange; fighting-wing.js stepFwWingman calls fwJob and stepFwPicker,
// and the picker runs the techniques of techniques/index.js and blends their references (fw-reference.js).
// Exports: JOBS, startJob, supervise, stationChange, rejoinPlaces, progress, deconflict, startFwJob, setFwJobSide, fwJob, techniqueAllowedInMode, startFwPicker, stepFwPicker.
// Does not: fly anything itself: no control loop (close-formation.js, fighting-wing.js), no separation guard (separation.js,
// B12), no technique's own plan (techniques/).
//
// Close-formation jobs, each with a dead band so it never flickers:
//  - on station: within about a foot of his place; all controls together, coordinated, as pressures;
//  - a small move: a few feet off, up to about 10 ft; all controls together, the same pressures;
//  - a large move: further off; corrections in the owner's order: plane, then line, then hinge;
//  - out before up: under Lead (below his wing plane, inside his wingtip) he moves out before he comes up;
//  - off station (B3): a change between close formations, flown through stationChange places with deconflict;
//  - rejoin in (B4): close capture from the ~242 ft decision gate through rejoinPlaces with 3D pace cascade.
// Fighting wing (B5, below): fwJob's phase weights S21 { level, entry, turning, exit }, blended over 1.5 s from the moment
// Lead's seen bank passes 10°, its case label S22 (range bucket with a ±50 ft dead band, into or away), the swept side
// blended over 6 s and the exit's side (SMM 12.29 Fig 12.23); stepFwPicker's one technique at a time by priority, with its
// no-restart and longest-run timers and blend weight S23.
//
// Signs and units as perception.js. The memory is never changed in place. Numbers: wing-moves.js CLOSE_WING and FW_WING.
import { STEP_SEC } from '../flight.js';
import { WINGSPAN_FT, LENGTH_FT, LINE_BACK_PER_OUT, pairSlot } from '../slots.js';
import { CLOSE_WING, FW_WING } from '../wing-moves.js';
import { KT_TO_FTPS } from '../../../../core/units.js';
import { DEG } from '../../../../core/angles.js';
import { blendFwReferences, stepFwBlendWeight } from './fw-reference.js';
import { neededDecelFtps2, walkingPaceFtps } from './energy.js';
import { isBubbleExempt } from './pilot-bias.js';
import { FW_TECHNIQUES, findFwTechnique } from './techniques/index.js';

const C = CLOSE_WING;

/** The jobs (spec 7b.6d item 12; B4 rejoinIn spec 7d). */
export const JOBS = Object.freeze(['onStation', 'smallMove', 'largeMove', 'outBeforeUp', 'offStation', 'rejoinIn']);

const offFt = (seen) => Math.hypot(seen.dev.plane, seen.dev.line, seen.dev.along);
const movingFtps = (seen) => Math.hypot(seen.rate.plane, seen.rate.line, seen.rate.along);

/**
 * The job for what he sees, after `prev` (null at the start), with each job's dead band. Moving faster than a gentle drift
 * is a large move however near he is (a hand-over still closing), so he brakes with a large move's pressures.
 */
function pick(prev, seen, moving = false, rejoining = false) {
  const d = offFt(seen);
  const v = movingFtps(seen);
  const clear = seen.rel.up >= 0 || Math.abs(seen.rel.left) > WINGSPAN_FT / 2 + C.underClearFt || seen.rel.fwd < -LENGTH_FT - C.underClearFt;
  if (seen.under || (prev === 'outBeforeUp' && !clear)) return 'outBeforeUp';
  if (rejoining) return 'rejoinIn'; // B4: close capture from the ~242 ft decision gate
  if (moving) return 'offStation'; // B3: a change between close places
  if ((prev === 'largeMove' || prev === 'outBeforeUp') && (d > C.smallBackFt || v > C.driftBackFtps)) return 'largeMove';
  if (d > C.largeFromFt || v > C.driftFtps) return 'largeMove';
  if (prev === 'onStation') return d > C.smallFromFt ? 'smallMove' : 'onStation';
  if (prev === null) return d > C.smallFromFt ? 'smallMove' : 'onStation';
  return d < C.stationFromFt ? 'onStation' : 'smallMove';
}

/** The share of each axis's deviation the loops are shown in this job: plane, then line, then hinge in a large move. */
function masksFor(kind, seen) {
  if (kind !== 'largeMove') return { plane: 1, line: 1, along: 1 };
  const onPlane = Math.abs(seen.dev.plane) < C.plhBandFt;
  const onLine = onPlane && Math.abs(seen.dev.line) < C.plhBandFt;
  return { plane: 1, line: onPlane ? 1 : 0, along: onLine ? 1 : 0 };
}

/** The job at the start, from the first picture: { kind, sinceSec, masks, upOk }. */
export function startJob(seen) {
  const kind = pick(null, seen);
  return { kind, sinceSec: 0, masks: masksFor(kind, seen), upOk: kind !== 'outBeforeUp' };
}

/**
 * One step: the job for what he sees now. Returns the new job { kind, sinceSec, masks, upOk }; upOk false while he is
 * under Lead (no correction upward until he is out). Accepts `(job, seen, dtSec, moving, rejoining)` or 3-arg `(job, seen, moving)`.
 */
export function supervise(job, seen, dtOrMoving = STEP_SEC, movingArg = false, rejoiningArg = false) {
  const hasDt = typeof dtOrMoving === 'number';
  const dtSec = hasDt ? dtOrMoving : STEP_SEC;
  const moving = hasDt ? Boolean(movingArg) : Boolean(dtOrMoving);
  const rejoining = hasDt ? Boolean(rejoiningArg) : Boolean(movingArg);
  const kind = pick(job.kind, seen, moving, rejoining);
  const want = masksFor(kind, seen);
  const step = C.plhPerSec * dtSec;
  const ease = (x, to) => x + Math.max(-step, Math.min(step, to - x));
  const full3d = kind === 'offStation' || kind === 'rejoinIn';
  return {
    kind,
    sinceSec: kind === job.kind ? job.sinceSec + dtSec : 0,
    masks: full3d
      ? want
      : { plane: ease(job.masks.plane, want.plane), line: ease(job.masks.line, want.line), along: ease(job.masks.along, want.along) },
    upOk: kind !== 'outBeforeUp',
  };
}

// ---- B3/B4: off station, rejoin capture waypoints, and deconfliction (spec 7c.3, 7d; TS-185, TS-231, TS-247, TS-253) ------

const D = C.deconflict;
const O = C.offStation;
const R = C.rejoin;

/** Where each close place sits on its side's ladder, out from line astern: the corner, then echelon, then route. */
const RUNG = Object.freeze({ corner: 1, echelon: 2, route: 3 });
const LADDER = Object.freeze(['corner', 'echelon', 'route']);

/**
 * The places a change between the close formations flies through, in order, the last the new place: [{ key, side,
 * paceFtps }] (side +1 left of Lead, -1 right; line astern 0). from, s: where he is (key, side); to, sTo: where to.
 * Spec 7c.3 (the owner's ruling): echelon to route and back straight along the spinner-to-wingtip line; echelon to line
 * astern back and down into the corner, then across; line astern to echelon across to the corner behind it, then forward
 * and up at about 5 ft/s; echelon to echelon the other side both halves, through the corner and across behind Lead to the
 * other corner; route to route the other side in to echelon, the station change, then out to route; route to line astern
 * in to echelon, then the corner. The corner is a place of its own (TS-231).
 */
export function stationChange(from, s, to, sTo) {
  const out = [];
  const at = (key, side, intoEchelon = false) => out.push({ key, side: key === 'astern' ? 0 : side, paceFtps: intoEchelon ? O.intoEchelonFtps : O.paceFtps });
  const climb = (side, fromRung, toRung) => { for (let r = fromRung + 1; r <= toRung; r++) at(LADDER[r - 1], side, r === RUNG.echelon && fromRung <= RUNG.corner); };
  const descend = (side, fromRung, toRung) => { for (let r = fromRung - 1; r >= toRung; r--) at(LADDER[r - 1], side); };
  if (from === 'astern') {
    if (to === 'astern') return out;
    at('corner', sTo);
    climb(sTo, RUNG.corner, RUNG[to]);
    return out;
  }
  if (to === 'astern') {
    descend(s, RUNG[from], RUNG.corner);
    at('astern', 0);
    return out;
  }
  if (s === sTo) {
    if (RUNG[to] < RUNG[from]) descend(s, RUNG[from], RUNG[to]);
    else climb(s, RUNG[from], RUNG[to]);
    return out;
  }
  descend(s, RUNG[from], RUNG.corner);
  at('corner', sTo);
  climb(sTo, RUNG.corner, RUNG[to]);
  return out;
}

/**
 * B4 (spec 7d, TS-182, TS-185, TS-239, TS-247, TS-253): Phase 2 close-capture waypoints from the decision gate on `sCapture`
 * into close formation `to` on `sTo`.
 *  - On SARJ or wide TRJ (`>= 110 ft` out from Lead's roll axis), flows continuously through Route (`±120.9 ft`) onto the
 *    36.4° prop-spinner-to-wingtip line without stopping (the owner's ruling Route flow-through ruling; SMM 12.24 para 58).
 *  - On TRJ inside Route's lane (`< 110 ft` out from Lead's roll axis, `TS-253`), captures directly onto the matching point
 *    of the 36.4° prop-spinner line (`fwd = ech.fwd - outBeyondEch * LINE_BACK_PER_OUT`) into Echelon, or directly via
 *    Corner for Corner/Astern/cross-side, never swerving `71 ft` back outward to Route.
 */
export function rejoinPlaces(to, sCapture, sTo, kind, captureRel = null) {
  const at = (key, side, paceFtps, flowFt = null, flowKt = null, extra = null) => {
    const s = key === 'astern' ? 0 : side;
    return {
      key,
      side: s,
      ...pairSlot(key, s),
      paceFtps,
      ...(flowFt != null ? { flowFt, flowKt } : {}),
      ...(extra ?? {}),
    };
  };
  // Inside Route's lane at the decision gate (the closer decision points, TS-253) he captures straight onto the line. Read
  // as his distance out from Lead's roll axis, so a gate in Lead's banked wing plane reads the same as one level with him
  // (formation.js hands the level-frame offsets: at 30° bank Route's 120.9 ft lane is only 105 ft out level, 60 ft down).
  const outFt = captureRel != null ? Math.hypot(captureRel.left ?? 0, captureRel.up ?? 0) : Infinity;
  const closeTrjGate = kind === 'trj' && captureRel != null && outFt < 110;
  if (to === 'astern') {
    if (kind === 'sarj' || !sCapture) return [at('astern', 0, R.intoCornerFtps)];
    if (closeTrjGate) {
      return [
        at('corner', sCapture, R.intoCornerFtps, R.cornerFlowFt, R.cornerFlowKt),
        at('astern', 0, O.paceFtps),
      ];
    }
    return [
      at('route', sCapture, R.paceFtps, R.routeFlowFt, R.routeFlowKt, { holdLane: true }),
      at('corner', sCapture, R.intoCornerFtps, R.cornerFlowFt, R.cornerFlowKt),
      at('astern', 0, O.paceFtps),
    ];
  }
  if ((sTo || sCapture) === (sCapture || sTo)) {
    const s = sTo || sCapture || 1;
    if (to === 'route') return [at('route', s, R.paceFtps, null, null, { holdLane: true })];
    if (to === 'echelon') {
      if (closeTrjGate) {
        const ech = pairSlot('echelon', s);
        const absLeft = outFt;
        const absEch = Math.abs(ech.left);
        if (absLeft < absEch - 2) {
          return [
            at('corner', s, R.intoCornerFtps, R.cornerFlowFt, R.cornerFlowKt),
            at('echelon', s, R.intoEchelonFtps, null, null, { rideLine: true }),
          ];
        }
        const outBeyondEch = Math.max(0, absLeft - absEch);
        if (outBeyondEch > 4) {
          const spinnerEntry = {
            key: null,
            side: s,
            fwd: ech.fwd - outBeyondEch * LINE_BACK_PER_OUT,
            left: s * (absEch + outBeyondEch),
            alt: ech.alt,
            paceFtps: R.paceFtps,
            flowFt: R.routeFlowFt,
            flowKt: R.routeFlowKt,
            lineFlowFt: R.routeLineFlowFt,
            holdLane: true,
            flowPaceFtps: R.intoEchelonFtps,
          };
          return [
            spinnerEntry,
            at('echelon', s, R.intoEchelonFtps, null, null, { rideLine: true }),
          ];
        }
        return [at('echelon', s, R.intoEchelonFtps, null, null, { rideLine: true })];
      }
      return [
        at('route', s, R.paceFtps, R.routeFlowFt, R.routeFlowKt, { lineFlowFt: R.routeLineFlowFt, holdLane: true, flowPaceFtps: R.intoEchelonFtps }),
        at('echelon', s, R.intoEchelonFtps, null, null, { rideLine: true }),
      ];
    }
    if (to === 'corner') {
      if (closeTrjGate) return [at('corner', s, R.intoCornerFtps)];
      return [
        at('route', s, R.paceFtps, R.routeFlowFt, R.routeFlowKt, { holdLane: true }),
        at('corner', s, R.intoCornerFtps),
      ];
    }
    return [at(to, s, R.paceFtps)];
  }
  const out = closeTrjGate
    ? [
        at('corner', sCapture, R.intoCornerFtps, R.cornerFlowFt, R.cornerFlowKt),
        at('corner', sTo, R.intoCornerFtps, ...(to !== 'corner' ? [R.cornerFlowFt, R.cornerFlowKt] : [])),
      ]
    : [
        at('route', sCapture, R.paceFtps, R.routeFlowFt, R.routeFlowKt, { holdLane: true }),
        at('corner', sCapture, R.intoCornerFtps, R.cornerFlowFt, R.cornerFlowKt),
        at('corner', sTo, R.intoCornerFtps, ...(to !== 'corner' ? [R.cornerFlowFt, R.cornerFlowKt] : [])),
      ];
  if (to === 'echelon') out.push(at('echelon', sTo, O.intoEchelonFtps));
  if (to === 'route') out.push(at('route', sTo, O.paceFtps, null, null, { rideLine: true }));
  return out;
}

/**
 * The change's progress (route: { places, i } from stationChange or rejoinPlaces, i the place he is flying to): on to the
 * next place once he passes one on the way (within flowFt, lineFlowFt when set, and flowKt, TS-117 / TS-182 / TS-249, plus
 * optional settlePct when a place sets one), and done (null) once settled on the last (within doneFt, moving under doneFtps).
 * off: how far he is from the place he flies to (ft); v: how fast he moves against Lead (ft/s); lineOff: cross-line distance
 * off the prop-spinner-to-wingtip line (ft); powerOffPct: optional torque error (%).
 */
export function progress(route, off, v, lineOff = 0, powerOffPct = 0) {
  if (!route) return null;
  const pl = route.places[route.i];
  const last = route.i === route.places.length - 1;
  const flowFt = pl?.flowFt ?? O.flowFt;
  const flowKt = pl?.flowKt ?? O.flowKt;
  const onLine = pl?.lineFlowFt == null || lineOff <= pl.lineFlowFt;
  const powerSet = pl?.settlePct == null || powerOffPct <= pl.settlePct;
  if (!last && off <= flowFt && onLine && powerSet && v <= flowKt * KT_TO_FTPS) return { ...route, i: route.i + 1 };
  if (last && off <= O.doneFt && v <= O.doneFtps) return null;
  return route;
}

/**
 * The deconfliction guards on a place he aims at (spec 7c.3; numbers wing-moves.js CLOSE_WING.deconflict). rel: where he
 * is in Lead's frame as he sees it { fwd, left, up }; vLeft: how fast he is moving sideways (ft/s, + left); place: his aim
 * { fwd, left, alt }; guard: last step's ({ wings, closure, boards }), for the dead band; vFwd: forward closure rate along
 * Lead's nose (ft/s, + closing); brakeCtx (optional, R10 post-DP closure barrier): { cleanBrakeFtps2, idleBoardsBrakeFtps2,
 * reactSec, side, minRelAltFt }. Returns { place, guard: { wings, span, ahead, closure, boards, idle, brakeNeed } }.
 */
export function deconflict(place, rel, vLeft, guard, vFwd = 0, brakeCtx = null) {
  const noseTail = -(LENGTH_FT + 10); // his nose 10 ft behind Lead's tail (SMM 12.20 para 45), line astern's fore and aft
  let aim = { ...place };
  const leftAhead = rel.left + vLeft * D.lookAheadSec;
  const overlap = Math.abs(rel.left) < WINGSPAN_FT || Math.abs(leftAhead) < WINGSPAN_FT;
  const ahead = rel.fwd + Math.max(0, vFwd) * D.lookAheadSec - noseTail; // where he will be, moving forward
  const wings = overlap && ahead > (guard?.wings ? D.noseTailDeadFt / 2 : D.noseTailDeadFt);
  if (wings) {
    // no further in than he is, and back to the nose-tail line first
    const inward = Math.sign(rel.left) !== Math.sign(place.left) || Math.abs(place.left) < Math.abs(rel.left);
    aim = { fwd: Math.min(aim.fwd, noseTail), left: inward ? rel.left : aim.left, alt: aim.alt };
  }
  const range = Math.hypot(rel.fwd, rel.left, rel.up);
  const span = range < WINGSPAN_FT + D.spanDeadFt;
  if (span) {
    // straight away from Lead sideways and aft (never up toward him, never further down than his place)
    const flat = Math.max(Math.hypot(rel.fwd, rel.left), 1e-6);
    const k = Math.sqrt(Math.max(0, (WINGSPAN_FT + 2 * D.spanDeadFt) ** 2 - rel.up * rel.up)) / flat;
    aim = { fwd: Math.min(rel.fwd * k, aim.fwd), left: rel.left * k, alt: aim.alt };
  }
  const ahead39 = rel.fwd > -D.aheadDeadFt;
  if (ahead39) aim = { ...aim, fwd: Math.min(aim.fwd, -2 * D.aheadDeadFt) };
  // Post-DP stopping-distance closure barrier (R10, Step 12.4, TS-247, SMM 12.27 para 65): stop line is noseTail when wings
  // overlap Lead or aiming inside a wingspan, else Lead's 3/9 line (-D.aheadDeadFt) so normal Route -> Echelon captures
  // (fwd = -15.9 ft) stay untouched. Uses shared neededDecelFtps2 (stopping to 0 ft/s at stopLineFwd) gated above walking
  // pace (10 kt true, Ruling 3; hysteresis 8 kt boards / 5 kt break-off, estimates).
  let boards = false;
  let closure = false;
  let idle = false;
  let brakeNeed = 0;
  if (brakeCtx) {
    const stopLineFwd = overlap || Math.abs(place.left) < WINGSPAN_FT ? noseTail : -D.aheadDeadFt;
    const roomFwdFt = Math.max(0, stopLineFwd - rel.fwd);
    const walkBaseFtps = walkingPaceFtps();
    const walkFtps = guard?.boards ? 0.8 * walkBaseFtps : walkBaseFtps;
    const breakWalkFtps = guard?.closure ? 0.5 * walkBaseFtps : walkBaseFtps;
    const reactSec = brakeCtx.reactSec ?? 0;
    const aNeedStop = neededDecelFtps2(roomFwdFt, 0, Math.max(0, vFwd), 0, reactSec);
    const cleanBrakeFtps2 = Math.max(brakeCtx.cleanBrakeFtps2 ?? 0, 0.5);
    const idleBoardsBrakeFtps2 = Math.max(brakeCtx.idleBoardsBrakeFtps2 ?? 0, 0.5);
    brakeNeed = vFwd > walkFtps ? aNeedStop / cleanBrakeFtps2 : 0;
    boards = brakeNeed >= 1;
    closure =
      (vFwd > breakWalkFtps && aNeedStop > idleBoardsBrakeFtps2) ||
      (Boolean(guard?.closure) && vFwd > breakWalkFtps && rel.fwd > noseTail - 35);
    if (closure) {
      idle = true;
      boards = true;
      brakeNeed = Math.max(brakeNeed, 1.5);
      const outSide = Math.abs(rel.left) > 5 ? Math.sign(rel.left) : (brakeCtx.side || 1);
      let escAlt = Math.min(aim.alt, FW_WING.overshoot.passDepthFt);
      if (Number.isFinite(brakeCtx.minRelAltFt)) escAlt = Math.max(escAlt, brakeCtx.minRelAltFt);
      aim = {
        fwd: Math.min(aim.fwd, noseTail - 40),
        left: outSide * Math.max(Math.abs(rel.left), FW_WING.overshoot.laneOutFt),
        alt: escAlt,
      };
    }
  }
  return { place: aim, guard: { wings, span, ahead: ahead39, closure, boards, idle, brakeNeed } };
}

// ---- B5: fighting wing Phase & Case (B03, S21, S22; Spec 7e §7.7) and Technique Picker (B04, S23; Spec 7e §7.8) -----------
//
// B03 replaces the 1.0 s turn-hold wait with continuous phase weights S21 = { level, entry, turning, exit } blended over
// phaseBlendSec (1.5 s, D3) so #2 responds immediately when Lead's seen bank passes 10° (turnStartDeg), and a latched case
// label S22 with a ±50 ft dead band (caseDeadBandFt) so the case does not chatter across range thresholds.
// B04 polls FW_TECHNIQUES in priority order, runs at most one active technique at a time, enforces noRestartSec (3 s) and
// maxRunSec, and slides the blend weight S23 (0 -> 1 -> 0) over pathBlendSec (6 s) and heightBlendSec (4.3 s / 15 s).

const FJ = FW_WING;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const smoothstep = (x) => {
  const t = clamp(x ?? 0, 0, 1);
  return t * t * (3 - 2 * t);
};

/** Range bucket with ±50 ft hysteresis (caseDeadBandFt) around tightFt (560), stretchedFt (700), veryStretchedFt (1000). */
function classifyRange(slant, closure, prevRange = null, fresh = false) {
  const db = fresh ? 0 : FJ.caseDeadBandFt;
  if (prevRange === 'tight') {
    if (slant < FJ.tightFt + db) return 'tight';
  } else if (slant < FJ.tightFt || (fresh && closure > FJ.sTurnClosureFtps && slant < FJ.happyFt[1])) {
    return 'tight';
  }
  if (prevRange === 'very-stretched') {
    if (slant > FJ.veryStretchedFt - db) return 'very-stretched';
  } else if (slant > FJ.veryStretchedFt) {
    return 'very-stretched';
  }
  if (prevRange === 'stretched') {
    if (slant > FJ.stretchedFt - db) return 'stretched';
  } else if (slant > FJ.stretchedFt) {
    return 'stretched';
  }
  return 'in';
}

/** Formats the latched case label (S22) from phase, range bucket, and into/away. */
function makeCaseLabel(phase, range, into) {
  if (phase === 'entry' || phase === 'turning') {
    if (range === 'in') return into ? 'in-position-into' : 'in-position-away';
    return `${range}-${into ? 'into' : 'away'}`;
  }
  return range === 'in' ? 'in-position' : range;
}

/** Step and normalize the 4 continuous phase weights S21 = { level, entry, turning, exit } over phaseBlendSec (1.5 s). */
function stepPhaseWeights(prev, activePhase, dt = STEP_SEC) {
  const rate = dt / Math.max(FJ.phaseBlendSec, 1e-6);
  const raw = {
    level: clamp((prev?.level ?? 0) + (activePhase === 'level' ? rate : -rate), 0, 1),
    entry: clamp((prev?.entry ?? 0) + (activePhase === 'entry' ? rate : -rate), 0, 1),
    turning: clamp((prev?.turning ?? 0) + (activePhase === 'turning' ? rate : -rate), 0, 1),
    exit: clamp((prev?.exit ?? 0) + (activePhase === 'exit' ? rate : -rate), 0, 1),
  };
  const sum = raw.level + raw.entry + raw.turning + raw.exit;
  if (sum <= 1e-9) return { level: activePhase === 'level' ? 1 : 0, entry: activePhase === 'entry' ? 1 : 0, turning: activePhase === 'turning' ? 1 : 0, exit: activePhase === 'exit' ? 1 : 0 };
  return { level: raw.level / sum, entry: raw.entry / sum, turning: raw.turning / sum, exit: raw.exit / sum };
}

/** Initial B03 state at the start of fighting wing: Lead taken as he is (turning if banked past 10°). */
export function startFwJob(seen, targetSide = null) {
  const turning = Math.abs(seen.leadBankDeg) > FJ.turnStartDeg;
  const dir = turning ? Math.sign(seen.leadBankDeg) : 0;
  const phase = turning ? 'turning' : 'level';
  const side = targetSide === 1 || targetSide === -1 ? targetSide : (seen.levelSide || -1);
  const into = turning ? dir === side : false;
  const range = classifyRange(seen.slant, seen.closure, null, true);
  return {
    phase,
    weights: { level: turning ? 0 : 1, entry: 0, turning: turning ? 1 : 0, exit: 0 },
    turning,
    dir,
    into,
    range,
    caseLabel: makeCaseLabel(phase, range, into),
    entry: turning ? { into, range: range === 'very-stretched' ? 'stretched' : range } : null,
    entrySec: 0,
    exitSettleSec: 0,
    exitTotalSec: 0,
    side,
    sideBlend: side,
    low: false,
    heightFt: clamp(seen.heightFt, -FJ.heightBandFt, FJ.heightBandFt),
  };
}

/** Updates B03's target side (+1 left, -1 right) for a live Station Left / Right side swap (TS-244). */
export function setFwJobSide(j, targetSide, snapBlend = false) {
  const side = targetSide === 1 ? 1 : -1;
  const into = j.turning ? j.dir === side : false;
  return {
    ...j,
    side,
    ...(snapBlend ? { sideBlend: side } : {}),
    into,
    caseLabel: makeCaseLabel(j.phase, j.range, into),
    entry: j.entry ? { ...j.entry, into } : null,
  };
}

/**
 * One step of B03 (Phase & Case, S21, S22). Responds immediately when Lead's bank crosses turnStartDeg (10°), blends phase
 * weights continuously over 1.5 s, latches into/away strictly at turn entry or Lead bank reversal (TS-254, B10), and slews sideBlend over 6 s.
 */
export function fwJob(j, seen, { shortKt = 0, chiErrAbs = Infinity, lockedSide = null } = {}) {
  const b = seen.leadBankDeg;
  let { phase, dir, into, range, entry, entrySec = 0, exitSettleSec = 0, exitTotalSec = 0, side, sideBlend = j.side, low } = j;
  let freshPhase = false;

  if (phase === 'level' || phase === 'exit') {
    if (Math.abs(b) > FJ.turnStartDeg) {
      phase = 'entry';
      dir = Math.sign(b);
      into = dir === seen.levelSide;
      range = classifyRange(seen.slant, seen.closure, null, true);
      entry = { into, range: range === 'very-stretched' ? 'stretched' : range };
      entrySec = 0;
      freshPhase = true;
    } else if (phase === 'exit') {
      exitTotalSec += STEP_SEC;
      const settled = Math.abs(seen.closure) <= FJ.exitSettleFtps && seen.slant >= FJ.happyFt[0] && seen.slant <= FJ.happyFt[1];
      exitSettleSec = settled ? exitSettleSec + STEP_SEC : 0;
      if (exitSettleSec >= FJ.exitSettleSec || exitTotalSec >= 2 * FJ.exitSettleSec) {
        phase = 'level';
        dir = 0;
        into = false;
        entry = null;
        freshPhase = true;
      }
    } else {
      into = false;
    }
  } else {
    // In 'entry' or 'turning'
    if (Math.abs(b) > FJ.turnStartDeg && Math.sign(b) !== dir) {
      // Lead reverses mid-turn: immediately re-enter 'entry' and re-latch case (F4)
      phase = 'entry';
      dir = Math.sign(b);
      into = dir === seen.levelSide;
      range = classifyRange(seen.slant, seen.closure, null, true);
      entry = { into, range: range === 'very-stretched' ? 'stretched' : range };
      entrySec = 0;
      freshPhase = true;
    } else if (Math.abs(b) < FJ.turnEndDeg) {
      // Turn exit (SMM 12.29 Fig 12.23): tight or closing fast -> outside (-dir); stretched or opening -> inside (+dir)
      const tight = seen.slant < FJ.happyFt[0] || (seen.slant <= FJ.stretchedFt && seen.closure > FJ.sTurnClosureFtps);
      const stretched = seen.slant > FJ.stretchedFt || seen.closure < -FJ.exitSettleFtps;
      side = tight ? -dir || seen.levelSide : stretched ? dir || seen.levelSide : seen.levelSide;
      phase = 'exit';
      into = false;
      exitSettleSec = 0;
      exitTotalSec = 0;
      entry = null;
      freshPhase = true;
    } else if (phase === 'entry') {
      entrySec += STEP_SEC;
      const rangeErrAbs = Math.abs(seen.slant - FJ.arcTargetFt);
      const captured = entrySec >= FJ.phaseBlendSec && rangeErrAbs <= FJ.entryCaptureFt && chiErrAbs <= FJ.entryCaptureDeg;
      if (captured || entrySec >= FJ.entryMaxSec) {
        phase = 'turning';
        freshPhase = true;
      }
    }
  }

  if (!freshPhase) {
    range = classifyRange(seen.slant, seen.closure, range, false);
    if (entry) entry = { into, range: range === 'very-stretched' ? 'stretched' : range };
  }
  const turning = phase === 'entry' || phase === 'turning';
  const weights = stepPhaseWeights(j.weights, phase, STEP_SEC);
  const caseLabel = makeCaseLabel(phase, range, into);

  const targetSide = lockedSide === 1 || lockedSide === -1 ? lockedSide : (side || seen.levelSide || -1);
  const maxSideStep = (2 * STEP_SEC) / Math.max(FJ.sideBlendSec, 1e-6);
  sideBlend = clamp(sideBlend + clamp(targetSide - sideBlend, -maxSideStep, maxSideStep), -1, 1);

  // Continuous drop-low-inside (D24) is computed in B05 (fighting-wing.js); telemetry flag low reflects >100 ft below stack
  low = turning && shortKt > FJ.lowStartKt;
  const heightFt = FJ.stackFt;

  return {
    phase,
    weights,
    turning,
    dir,
    into,
    range,
    caseLabel,
    entry,
    entrySec,
    exitSettleSec,
    exitTotalSec,
    side: targetSide,
    sideBlend,
    low: Boolean(low),
    heightFt,
  };
}

const REJOIN_TECH_IDS = new Set(['sarj', 'trj', 'rejoin-overshoot']);
const LEVEL_DRIFT_TECH_IDS = new Set(['s-turns', 'exit-vertical']);
// Ruling 9 (TS-264): 500-ft bubble FW escape techniques step aside while a training error is bubble-exempt; only the 33.4 ft physical collision barrier holds.
const BUBBLE_FW_TECH_IDS = new Set(['pass-clear', 'behind-39', 'lag-abeam', 'yo-yo', 'cut-across', 'exit-vertical', 's-turns']);
const OVERSHOOT_XFER_SEC = 0.6;

/**
 * Whether a technique card may be polled in the current stationMode ('fw' | 'lab'; TS-262).
 *  - If the card declares an explicit `modes` array (e.g. `['lab']` or `['fw', 'lab']`), allow only listed modes.
 *  - If `modes` is absent, treat the card as `'fw'`-only so fighting-wing cone techniques (T1-T8) never bleed into `'lab'`.
 */
export function techniqueAllowedInMode(tech, stationMode = 'fw') {
  const mode = stationMode === 'lab' ? 'lab' : 'fw';
  if (Array.isArray(tech?.modes)) return tech.modes.includes(mode);
  return mode === 'fw';
}

/** Initial B04 Technique Picker state. */
export function startFwPicker() {
  return {
    activeId: null,
    state: null,
    runSec: 0,
    cooldowns: {},
    assessMem: {},
    weight: { path: 0, height: 0 },
    lastRef: null,
    exitLeadOmegaRadps: null,
    exitOmegaFfRadps: null,
    srcId: null, // the technique that wrote lastRef
    techRef: null, // the reference handed to B08 last step
    xferFrom: null, // F8: the outgoing technique's reference while a technique-to-technique hand-over blends
    xfer: { path: 1, height: 1 },
    xferFast: false,
    aborted: false,
    finishedMoveOut: false,
    rejoinCaptureReady: false,
    rejoinCaptureSide: null,
    finishedRejoin: false,
  };
}

/**
 * One step of B04 (Technique Picker, S23). Polls FW_TECHNIQUES in priority order (filtered by ctx.stationMode, TS-262),
 * runs at most one active technique at a time, enforces noRestartSec (3 s) and maxRunSec, and slides the blend weight
 * S23 (0 -> 1 -> 0) over entryPathSec (1.5 s) on entry, pathBlendSec (6 s) on hand-back, and heightBlendSec (4.3 s / stackReturnSec 15 s).
 */
export function stepFwPicker(picker, ctx, dt = STEP_SEC, techniques = FW_TECHNIQUES) {
  const P = FJ.picker;
  const p0 = picker ?? startFwPicker();
  const prevActiveId = p0.activeId;
  const stationMode = ctx?.stationMode === 'lab' ? 'lab' : 'fw';
  const cooldowns = {};
  for (const [k, v] of Object.entries(p0.cooldowns ?? {})) {
    if (v - dt > 1e-9) cooldowns[k] = v - dt;
  }
  const assessMem = { ...(p0.assessMem ?? {}) };

  let activeId = p0.activeId;
  let state = p0.state;
  let runSec = p0.runSec ?? 0;
  let lastRef = p0.lastRef ?? p0.techRef ?? null;
  let exitLeadOmegaRadps = p0.exitLeadOmegaRadps ?? null;
  let exitOmegaFfRadps = p0.exitOmegaFfRadps ?? null;
  let srcId = p0.srcId ?? null;
  let xferFrom = p0.xferFrom ?? null;
  let xfer = p0.xfer ?? { path: 1, height: 1 };
  let xferFast = Boolean(p0.xferFast);
  let aborted = Boolean(p0.aborted);
  let started = false; // a technique's plan() ran this step
  const holdingCustomStation = Boolean(ctx.customStation?.active && !ctx.phase?.turning && !ctx.rejoin && !ctx.moveOut);
  const bubbleExemptFw = Boolean(isBubbleExempt(ctx.pilotBias) && !ctx.rejoin && !ctx.openOutLab && !ctx.moveOut);

  // Check if a higher-priority technique preempts the currently running one
  if (activeId) {
    const activeTech = findFwTechnique(activeId, techniques);
    const activePriority = activeTech?.priority ?? Infinity;
    for (const tech of techniques) {
      if (tech.priority >= activePriority) break;
      if (!techniqueAllowedInMode(tech, stationMode)) continue;
      if (holdingCustomStation && LEVEL_DRIFT_TECH_IDS.has(tech.id)) continue;
      if (bubbleExemptFw && BUBBLE_FW_TECH_IDS.has(tech.id)) continue;
      if ((cooldowns[tech.id] ?? 0) > 1e-9) continue;
      const res = tech.assess(ctx, assessMem[tech.id]);
      assessMem[tech.id] = res;
      if (res.cue > 0) {
        cooldowns[activeId] = P.noRestartSec;
        activeId = tech.id;
        state = tech.plan(ctx);
        runSec = 0;
        started = true;
        aborted = false;
        break;
      }
    }
  }

  // If no technique is active, poll in priority order
  if (!activeId) {
    for (const tech of techniques) {
      if (!techniqueAllowedInMode(tech, stationMode)) continue;
      if (holdingCustomStation && LEVEL_DRIFT_TECH_IDS.has(tech.id)) continue;
      if (bubbleExemptFw && BUBBLE_FW_TECH_IDS.has(tech.id)) continue;
      if ((cooldowns[tech.id] ?? 0) > 1e-9) continue;
      const res = tech.assess(ctx, assessMem[tech.id]);
      assessMem[tech.id] = res;
      if (res.cue > 0) {
        activeId = tech.id;
        state = tech.plan(ctx);
        runSec = 0;
        started = true;
        aborted = false;
        break;
      }
    }
  }

  let finishedMoveOut = false;
  let rejoinCaptureReady = false;
  let rejoinCaptureSide = null;
  let finishedRejoin = false;
  if (activeId) {
    const tech = findFwTechnique(activeId, techniques);
    runSec += dt;
    const stepped = tech.step(ctx, state);
    state = stepped.state;
    // F8 (TS-234 rule 1, bumpless): a new technique taking over while the last one's reference is still blended in starts
    // from where the outgoing reference stood, then slides to its own over entry times (or 0.6 s on emergency overshoot break-off).
    if (started && srcId && p0.techRef) {
      xferFast =
        activeId === 'rejoin-overshoot' &&
        (p0.srcId === 'sarj' || p0.srcId === 'trj' || prevActiveId === 'sarj' || prevActiveId === 'trj');
      xferFrom = xferFast
        ? {
            ...p0.techRef,
            fullPowerWeight: 0,
            fullPower: false,
            maxTorquePct: Math.min(p0.techRef.maxTorquePct ?? 60, 60),
          }
        : p0.techRef;
      xfer = { path: 0, height: 0 };
    }
    srcId = activeId;
    lastRef = stepped.ref;
    exitLeadOmegaRadps = null;
    exitOmegaFfRadps = null;
    const timedOut = runSec >= (tech.maxRunSec ?? FJ.miss.maxRunSec);
    const captureNow = REJOIN_TECH_IDS.has(activeId) && Boolean(stepped.done && stepped.state?.captureReady);
    if (captureNow) {
      // B4 decision gate (TS-247, TS-254 item 4): the rejoin hands to Phase 2 (formation.js captureRejoinToClose) after this
      // step, so the technique stays active, at full weight, for this last step. Clearing it here left the fighting-wing law
      // composing this step with no rejoin reference and the separation guard's 500 ft barrier instead of the close regime:
      // a break-away lift (about 69° bank at 0.94 G as flown, against 35° and 1.2 G) that Phase 2 then blended in from, the
      // roll flick at the decision point.
      rejoinCaptureReady = true;
      rejoinCaptureSide = stepped.state?.captureSide ?? null;
    } else if (stepped.done || stepped.abort || timedOut) {
      if (activeId === 'moving-out') finishedMoveOut = true;
      if (REJOIN_TECH_IDS.has(activeId)) {
        rejoinCaptureReady = false;
        rejoinCaptureSide = null;
        finishedRejoin = Boolean(stepped.done);
      }
      const pullingOppositeTurn =
        timedOut &&
        Boolean(ctx.phase?.turning) &&
        (((lastRef?.omegaFfRadps ?? 0) * (ctx.phase?.dir || 0) < -1e-3) || Math.abs(lastRef?.chiWantedDeg ?? 0) > 65);
      aborted = Boolean(stepped.abort || pullingOppositeTurn);
      exitLeadOmegaRadps = Math.abs(ctx.seen?.turn?.omega?.z ?? 0);
      exitOmegaFfRadps = lastRef?.omegaFfRadps ?? 0;
      cooldowns[activeId] = P.noRestartSec;
      activeId = null;
      state = null;
      runSec = 0;
    }
  }

  // TS-250 / TS-254 / TS-260 (B2, C3): during hand-back, scale exiting omegaFfRadps with Lead's live rollout rate, fade
  // chiWantedDeg -> 0 when Lead rolls wings-level, and smoothly release stale bleed / fullPower terms as closure and range clear.
  if (!activeId && lastRef && srcId !== 'moving-out' && !REJOIN_TECH_IDS.has(srcId)) {
    const H = FJ.handOver ?? {};
    const nEnergy = ctx.normalRef?.energyIntent ?? 0;
    const nSpd = ctx.normalRef?.speedOffsetKt ?? 0;
    const hasBleed =
      lastRef.energyIntent < nEnergy ||
      lastRef.speedOffsetKt < nSpd ||
      (lastRef.brakeNeed ?? 0) > 0 ||
      Boolean(lastRef.brakeForceOn) ||
      Boolean(lastRef.boardsWanted);
    const bleedKeep = smoothstep((ctx.seen?.closure ?? 0) / Math.max(H.dropBleedCloSpanFtps ?? 6, 1));
    const hasFullPower = (lastRef.fullPowerWeight ?? 0) > 0 || Boolean(lastRef.fullPower);
    const fpStart = H.dropFullPowerStartFt ?? 650;
    const fpEnd = H.dropFullPowerEndFt ?? 710;
    const fpClose = 1 - smoothstep(((ctx.seen?.slant ?? Infinity) - fpStart) / Math.max(fpEnd - fpStart, 1));
    const fpClosing = smoothstep(((ctx.seen?.closure ?? 0) - (H.dropFullPowerCloFtps ?? 10)) / 6);
    const fpKeep = 1 - fpClose * fpClosing;

    let energyIntent = lastRef.energyIntent;
    let speedOffsetKt = lastRef.speedOffsetKt;
    let brakeNeed = lastRef.brakeNeed ?? 0;
    let brakeForceOn = Boolean(lastRef.brakeForceOn);
    let boardsWanted = Boolean(lastRef.boardsWanted);
    let fullPowerWeight = lastRef.fullPowerWeight ?? (lastRef.fullPower ? 1 : 0);
    let fullPower = Boolean(lastRef.fullPower);
    let bleedChanged = false;
    let fpChanged = false;

    const tau = Math.max(P.abortPathSec ?? 0.35, 0.05);
    if (hasBleed && bleedKeep < 1) {
      const kBleed = 1 - Math.exp(-(dt / tau) * (1 - bleedKeep));
      const targetEnergy = Math.max(0, nEnergy);
      const targetSpd = Math.max(speedOffsetKt ?? 0, nSpd);
      if ((energyIntent ?? 0) < targetEnergy) {
        energyIntent = (energyIntent ?? 0) + kBleed * (targetEnergy - (energyIntent ?? 0));
      }
      speedOffsetKt = (speedOffsetKt ?? 0) + kBleed * (targetSpd - (speedOffsetKt ?? 0));
      brakeNeed = brakeNeed * (1 - kBleed);
      if (bleedKeep < 0.5 && brakeNeed < 0.5) {
        brakeForceOn = false;
        boardsWanted = false;
      }
      bleedChanged = true;
    }
    if (hasFullPower && fpKeep < 1) {
      const kFp = 1 - Math.exp(-(dt / tau) * (1 - fpKeep));
      const baseFpW = (lastRef.fullPowerWeight ?? 0) > 0 ? lastRef.fullPowerWeight : 1;
      fullPowerWeight = baseFpW * (1 - kFp);
      fullPower = fullPowerWeight >= 0.99;
      energyIntent = (energyIntent ?? 0) + kFp * (nEnergy - (energyIntent ?? 0));
      speedOffsetKt = (speedOffsetKt ?? 0) + kFp * (nSpd - (speedOffsetKt ?? 0));
      fpChanged = true;
    }

    const omegaLeadNow = Math.abs(ctx.seen?.turn?.omega?.z ?? 0);
    const scaledOmegaFf =
      exitLeadOmegaRadps != null && exitLeadOmegaRadps > 1e-3 && exitOmegaFfRadps != null
        ? exitOmegaFfRadps * clamp(omegaLeadNow / exitLeadOmegaRadps, 0, 1.25)
        : lastRef.omegaFfRadps;
    const fadedChiWanted = !ctx.phase?.turning
      ? (lastRef.chiWantedDeg ?? 0) * Math.exp(-dt / 1.2)
      : lastRef.chiWantedDeg;
    lastRef = {
      ...lastRef,
      omegaFfRadps: scaledOmegaFf,
      chiWantedDeg: fadedChiWanted,
      climbEscapeShare: (lastRef.climbEscapeShare ?? 0) * Math.exp(-dt / 0.8),
      ...(bleedChanged ? { energyIntent, speedOffsetKt, brakeNeed, brakeForceOn, boardsWanted } : {}),
      ...(fpChanged ? { fullPowerWeight, fullPower, energyIntent, speedOffsetKt } : {}),
    };
  } else if (!activeId && aborted && lastRef) {
    lastRef = { ...lastRef, brakeNeed: 0, brakeForceOn: false, boardsWanted: false };
  }

  const targetW = activeId ? 1 : 0;
  // A turning rejoin into #2 from fighting wing (trj.js easeIn) blends in from what he was flying at the call, held as it was. The fighting-wing law must not keep
  // running underneath: it answers Lead's turn with a turn the other way, which the rejoin then had to snap back.
  const calledTrj = started && !p0.srcId && activeId === 'trj' && state?.easeIn && !xferFrom && Boolean(ctx.normalRef);
  if (calledTrj) {
    xferFrom = ctx.normalRef;
    xfer = { path: 0, height: 0 };
    xferFast = false;
  }
  // A rejoin blends in over entryPathSec like any calm technique entry (the owner's ruling: step hand-overs between
  // controllers cause the friction); snapping it in at full weight chopped the power from 43% to 6-12% in 0.1 s and rolled
  // him 32° the wrong way at 60°/s on an into-turn. Moving out still starts at once; an eased-in turning rejoin's blend is above.
  const immediateStart =
    started &&
    !p0.srcId &&
    (calledTrj || (activeId === 'moving-out' && Boolean(ctx.moveOut)));
  const urgentTurnInEntry =
    (activeId === 'pass-clear' && (state?.hardIntoShare ?? 0) > 0.35) ||
    activeId === 'lag-abeam' ||
    activeId === 'behind-39';
  const fastHeightEntry =
    activeId === 'pass-clear' ||
    activeId === 'lag-abeam' ||
    activeId === 'behind-39' ||
    activeId === 'moving-out' ||
    REJOIN_TECH_IDS.has(activeId);
  const entryPathSec = urgentTurnInEntry ? (P.urgentEntryPathSec ?? 0.4) : P.entryPathSec;
  const fastMoveOutExit = !activeId && srcId === 'moving-out';
  const fastAbortExit = !activeId && aborted;
  const weight = immediateStart
    ? { path: 1, height: 1 }
    : stepFwBlendWeight(p0.weight, targetW, dt, {
        pathSec: activeId ? entryPathSec : fastAbortExit ? (P.abortPathSec ?? 0.35) : fastMoveOutExit ? FJ.movingOut.handBackSec : P.pathBlendSec,
        heightSec: urgentTurnInEntry ? Math.max(0.75, entryPathSec) : fastHeightEntry ? P.entryPathSec : P.heightBlendSec,
        returnHeightSec: fastAbortExit ? (P.abortPathSec ?? 0.35) : fastMoveOutExit ? FJ.movingOut.handBackSec : FJ.stackReturnSec,
      });

  let techRef = weight.path > 1e-6 || weight.height > 1e-6 ? lastRef : null;
  if (!techRef) {
    srcId = null;
    aborted = false;
    exitLeadOmegaRadps = null;
    exitOmegaFfRadps = null;
  }
  if (xferFrom && techRef) {
    const pathSec = xferFast ? OVERSHOOT_XFER_SEC : entryPathSec;
    const heightSec = xferFast ? OVERSHOOT_XFER_SEC : (fastHeightEntry ? P.entryPathSec : P.heightBlendSec);
    xfer = stepFwBlendWeight(xfer, 1, dt, { pathSec, heightSec, returnHeightSec: heightSec });
    techRef = blendFwReferences(xferFrom, lastRef, xfer);
    if (xfer.path >= 1 && xfer.height >= 1) {
      xferFrom = null;
      xferFast = false;
    }
  } else {
    xferFrom = null;
    xferFast = false;
  }

  return {
    activeId,
    state,
    runSec,
    cooldowns,
    assessMem,
    weight,
    lastRef,
    exitLeadOmegaRadps,
    exitOmegaFfRadps,
    srcId,
    xferFrom,
    xfer,
    xferFast,
    aborted,
    techRef,
    finishedMoveOut,
    rejoinCaptureReady,
    rejoinCaptureSide,
    finishedRejoin,
  };
}



