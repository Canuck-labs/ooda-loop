// The close-formation technique (B1, TS-226; spec 7b.6, 7b.6c, 7b.6d): what the wingman wants from his controls each step,
// as a pilot holds echelon. Two parts (the owner's ruling):
//
//  1. Reacting to Lead (feed-forward): Lead's lift as he sees it (Lead's G along Lead's lift line), turned to the bank Lead
//     will have when his hands act (Lead's bank dead-reckoned 0.3 s ahead, perception.js), plus his place's own motion as
//     Lead rolls (the pitch feed-forward, 7b.6d item 4); and the holding power for what the formation is doing (below).
//  2. Staying in position (feedback): three loops, one per control, each core pilotAxis (P and D on what he sees, a weak
//     trim, the soft threshold), in Lead's wing frame: pitch (G) on up and down (the plane axis); roll (lift along Lead's
//     wing line, i.e. bank off Lead's) on in and out; power (torque) on forward and back (spec 7b.6c's table). His
//     deviation is read on the owner's plane, line, hinge axes (perception.js) and turned into up, in and out, and forward
//     and back; the supervisor shows the loops its share of each in plane-line-hinge order (supervisor.js).
//
// The pace (spec 7b.6c, "Power is a cascade"; 7b.6d item 13): in Lead's wing plane one pace points straight at his place,
// kPos per foot near it (a linear taper, so a few feet is a gentle drift), never over the jogging pace (8 ft/s in B1) and
// never faster than he can stop from on the spot: sqrt(2 x braking x distance), the braking the power floor gives for the
// power's share of the move and the job's bank for the rest, after his reaction and the torque's walk to the floor. Roll and
// power both close that pace on the closure he sees, so a move along the line is bank and power together (7b.3). Holding it
// under the pace is done by shortening the distance the loops are shown, so the D term still acts on the motion he sees and
// a hand-over already moving at pace is not braked (bumpless).
//
// Holding power (spec 7b.6 "The holding setting moves with the turn"): power.js powerFor at the formation's briefed speed
// (echelon 200 KIAS, slots.js; not an instrument he looks at, 7b.6d item 13) and the G he feels, plus the turn's share (his
// circle wider or tighter: g x his place's offset x sin(bank) / speed more or less speed, spec 7b.6), the roll-in's share
// (his place climbing or descending as Lead rolls) and his own climb or descent onto the plane, both charged as climb, so
// power goes with pitch; plus the power loop's trim (zero in B1).
//
// The correction is one lift vector in Lead's wing frame added to the feed-forward lift, handed to fluid-lead.js stepLead
// as `lift` (core gAndBankForLift reads it into his G and bank), as fluid-wing-live.js does (7b.6d item 8).
//
// Signs and units as perception.js; torque in percent. The memory is never changed in place. Numbers: wing-moves.js
// CLOSE_WING.
import { pilotAxis } from '../../../../core/flight-math.js';
import { iasToTasKt } from '../../../../core/t6-performance.js';
import { DEG } from '../../../../core/angles.js';
import { KT_TO_FTPS, G_FTPS2 } from '../../../../core/units.js';
import { STEP_SEC } from '../flight.js';
import { powerFor, throttleAtTorque, ktpsAtThrottle } from '../power.js';
import { LINE_BACK_PER_OUT, FOUR_FORMATIONS, pairSlot } from '../slots.js';
import { KIAS_OUTSIDE_LAB } from '../moves.js';
import { CLOSE_WING, CLOSE_SEE } from '../wing-moves.js';
import { add3, scale3, perp3, unit3, cross3, len3 } from '../attitude.js';
import { bankOf } from './perception.js';
import { decelAtTorqueFtps2, pushAccelFtps2 } from './energy.js';

const C = CLOSE_WING;
const smoothstep = (u) => {
  const t = Math.max(0, Math.min(1, u));
  return t * t * (3 - 2 * t);
};

/** Torque (%) for a throttle (the model's share of full-power thrust) at kias and altFt: power.js throttleAtTorque turned round (it is linear in the torque). */
export function torqueFromThrottle(throttle, kias, altFt) {
  return throttle / throttleAtTorque(1, kias, altFt);
}

/** The formation's briefed speed, KIAS: the speed outside line abreast as flown (moves.js; 200 ruled, spec 7b.6d item 13). */
export function briefedKias(_key) {
  return KIAS_OUTSIDE_LAB;
}

/** The technique's memory at the start: each loop's trim at zero (spec 7b.6c: the trim starts at zero). */
export function startLaw() {
  return { plane: { i: 0 }, side: { i: 0 }, fore: { i: 0 } };
}

/**
 * The holding power, torque %: powerFor at the briefed speed and the G he feels, the climbs, and the turn's share of speed.
 * seen: perception.js; st: his own state (stepLead's); place: his slots.js place; key: the formation.
 */
export function holdingTorque(seen, st, place, key, opts = null) {
  const kias = seen.leadKias ?? briefedKias(key);
  const dOff = opts?.densityAltOffsetFt ?? st.densityAltOffsetFt ?? 0;
  const altFt = st.pm.z + dOff;
  const config = opts?.config ?? null;
  const tasRatio = iasToTasKt(kias, altFt) / kias;
  // The turn's share: his place's speed beyond Lead's as Lead turns (perception.js, rigid-body: the same turn rate on a
  // circle wider or tighter by his place's offset), so more speed outside the turn and less inside (spec 7b.6; zero
  // straight and level). True airspeed, turned into indicated.
  const dKias = seen.placeFwdFtps / KT_TO_FTPS / tasRatio;
  // The roll-in's share: his place's vertical speed as Lead rolls and turns, on top of Lead's own climb, charged as climb;
  // and his own climb or descent onto the plane and the G he feels, plus Lead's seen speed rate (TS-248: Lead keeps cruise
  // power in level turns, so both bleed together), so power goes with pitch and with Lead.
  const f = seen.frame;
  const placeClimb = seen.placeClimbFtps;
  const ownClimb = seen.rate.plane * f.up.z;
  const power = powerFor(seen.leadKtps ?? 0, kias + dKias, altFt, st.g, seen.climbFtps + placeClimb + ownClimb, null, 0, config);
  return power ? torqueFromThrottle(power.throttle, kias + dKias, altFt) : 0;
}

/**
 * The power lead, torque %: the torque that gives his place's acceleration along Lead's nose as Lead's turn builds or eases
 * (perception.js ffForeFtps2; spec 7b.5 "power before it is needed", the roll-in's share). From the power model's speed
 * change per percent of torque about the holding setting (about 0.036 kt/s per percent at 200 KIAS and 8,000 ft, 7b.6d).
 */
export function powerLeadPct(seen, st, key, holdPct, opts = null) {
  const kias = seen.leadKias ?? briefedKias(key);
  const dOff = opts?.densityAltOffsetFt ?? st.densityAltOffsetFt ?? 0;
  const altFt = st.pm.z + dOff;
  const config = opts?.config ?? null;
  const at = (pct) => ktpsAtThrottle(throttleAtTorque(pct, kias, altFt), kias, altFt, seen.g, 0, config);
  const ktpsPerPct = at(holdPct + 1) - at(holdPct);
  if (!(ktpsPerPct > 1e-6)) return 0;
  const wantKtps = seen.ffForeFtps2 / KT_TO_FTPS / (iasToTasKt(kias, altFt) / kias);
  return wantKtps / ktpsPerPct;
}

/**
 * How much further out than echelon his place is (1 in echelon, about 3.3 in route; never under 1): Lead's roll swings a
 * place r ft out at r times his roll rate, so the power a place needs changes that much faster as Lead rolls (in route at
 * 60°, a place flown exactly needs about 57% torque level, 97-101% through the roll-in away from him and 16% through the
 * roll-in toward him: the B3 probe, power.js powerFor along the place's own flight). Spec 7c.2 (the owner's ruling: route
 * "About 3x echelon"); standard kinematics.
 */
function reachOf(place) {
  if (!place) return 1;
  const e = pairSlot('echelon', 1);
  return Math.max(1, Math.hypot(place.fwd, place.left, place.alt) / Math.hypot(e.fwd, e.left, e.alt));
}

/** The in-plane braking he can count on to stop (ft/s², true): from the holding setting down to the power floor's torque (energy.js). */
function brakingFtps2(seen, st, key, opts = null) {
  const kias = seen.leadKias ?? briefedKias(key);
  const dOff = opts?.densityAltOffsetFt ?? st.densityAltOffsetFt ?? 0;
  const altFt = st.pm.z + dOff;
  const config = opts?.config ?? null;
  return decelAtTorqueFtps2(C.brakeTorquePct, kias, altFt, seen.g, { config, minFtps2: 0.1 });
}

/** The in-plane push forward he can count on to stop a move back (ft/s², true): at MAX (energy.js; B3, a move back into the corner). */
function pushFtps2(seen, st, key, opts = null) {
  const kias = seen.leadKias ?? briefedKias(key);
  const dOff = opts?.densityAltOffsetFt ?? st.densityAltOffsetFt ?? 0;
  const altFt = st.pm.z + dOff;
  const config = opts?.config ?? null;
  return pushAccelFtps2(kias, altFt, seen.g, config);
}

/**
 * One step of the technique. mem: startLaw's; seen: perception.js; job: supervisor.js; ctx { st (his state), side (+1 left
 * of Lead), key (the formation), holdPct (holdingTorque), held { plane, side, fore } (each control at its limit last step:
 * the trims are held still, anti-windup) }. Returns { mem, want: { upCorrG, leftCorrG, torquePct, holdPct } }: the pitch
 * and roll corrections in G (along Lead's lift line, and along his wing line, left +) and the torque he wants.
 */
export function closeLaw(mem, seen, job, { st, side, key, holdPct, held, place = null, paceFtps = null, flowPaceFtps = 0, torqueNow = null, planeOffsetFt = 0, holdLane = false, rideLine = false, config = null, densityAltOffsetFt = 0 }) {
  const aeroOpts = config || densityAltOffsetFt ? { config, densityAltOffsetFt } : null;
  const j = C.jobs[job.kind];
  const m = job.masks;
  const k = LINE_BACK_PER_OUT;
  const n = Math.hypot(1, k);
  // The deviation shown to the loops (plane, line, hinge), turned into forward and out (away from Lead), and its rate.
  const eLine = m.line * seen.dev.line;
  const eAlong = m.along * seen.dev.along;
  let eFwd = (eLine - k * eAlong) / n;
  let eOut = (k * eLine + eAlong) / n;
  const rFwd = (seen.rate.line - k * seen.rate.along) / n;
  const rOut = (k * seen.rate.line + seen.rate.along) / n;
  const planeOff = planeOffsetFt || place?.planeOffsetFt || 0;
  let ePlane = m.plane * (planeOff ? seen.dev.plane - planeOff : seen.dev.plane);
  // Gains: each loop's D (per ft/s of pace error) and P = D x the pace per foot near the spot, the same for both in-plane
  // loops so the pace points straight at his place. Roll's are degrees of bank off Lead's, read as lift across his wing
  // line at Lead's G.
  const gRef = Math.max(seen.g, 0.5);
  const kPos = C.kPosPerSec;
  const rollKd = C.side.kdDegPerFtps * DEG * gRef;
  const roll = { kp: rollKd * kPos, kd: rollKd, ki: C.side.ki, iMax: C.side.iMax };
  const fore = { kp: C.fore.kdPctPerFtps * kPos, kd: C.fore.kdPctPerFtps, ki: C.fore.ki, iMax: C.fore.iMax };
  // The pace in the plane: kPos per foot near the spot, never over the jogging pace, and never faster than he can stop from
  // on the spot: the braking along this way (the power's share stopped at the floor's braking, the bank's share at the
  // job's bank), after his reaction and the torque's walk down to the floor (half the walk, on average).
  const legPaceFtps = paceFtps ?? place?.paceFtps ?? null;
  const is3dMove = job.kind === 'offStation' || (job.kind === 'rejoinIn' && Boolean(legPaceFtps));
  const dist = Math.hypot(eFwd, eOut);
  if (is3dMove) {
    // B3/B4, off station and rejoin capture (spec 7c.3, 7d; TS-249): one pace straight at the place in all three axes,
    // prioritizing Route's lateral lane (`holdLane`) before Route and the prop-spinner-to-wingtip line (`rideLine`) into Echelon.
    const d3 = Math.hypot(dist, ePlane);
    if (d3 > 1e-9) {
      const inShare = dist / d3;
      let adjEFwd = eFwd;
      let adjEOut = eOut;
      if (job.kind === 'rejoinIn' && dist > 1e-6 && (rideLine || holdLane)) {
        const stiff = C.rejoin.lineStiffness;
        // Momentum-coupled rideLine (the owner's ruling Route flow-through ruling; SMM 12.24 para 58):
        // when flowing through Route carrying forward momentum (rFwd >= ~0.7 * wantFwdPace), progressShare = 1 so #2 banks
        // smoothly into Lead right on the 36.4° prop-spinner line and turns that momentum into translation up the line without
        // stopping. When arriving slow behind the line (eLine <= 0, e.g. after overshoot recovery), progressShare paces the
        // inward bank (>= 0.35 floor so dirOut never collapses to a pole) to forward progress while fading C1-smoothly to 1.0
        // ahead of the line or near Echelon for a crisp settle.
        const wantFwdPaceFtps = (k / n) * Math.min(legPaceFtps ?? C.paceFtps, kPos * d3);
        const rawProgress = 0.35 + 0.65 * smoothstep(rFwd / Math.max(wantFwdPaceFtps * 0.7, 1));
        const behindLineShare = 1 - smoothstep((eLine + 2) / 6);
        const farLineShare = smoothstep((eAlong - 6) / 8);
        const progressShare = rideLine && eAlong > 0 ? 1 - farLineShare * behindLineShare * (1 - rawProgress) : 1;
        const inGate = (rideLine && eLine < 0 && eAlong > 0 ? 1 - 0.85 * smoothstep(-eLine / 8) : 1) * progressShare;
        const fwdGate = rideLine && eLine > 0 && eAlong > 0 ? 1 - smoothstep(eLine / 8) : 1;
        const dirFwd = rideLine ? (stiff * eLine - k * fwdGate * eAlong) / n : eFwd;
        const dirOut = rideLine ? (k * stiff * eLine + inGate * eAlong) / n : stiff * eOut;
        const dirLen = Math.hypot(dirFwd, dirOut);
        if (dirLen > 1e-9) {
          adjEFwd = (dirFwd / dirLen) * dist;
          adjEOut = (dirOut / dirLen) * dist;
        }
      }
      // Moving forward he stops by walking the power down to the floor; moving back, by walking it up to MAX (B3: until
      // then the walk counted was always the hold's down to the floor, and going back into the corner he passed it by 9 ft).
      // The walk is from the torque he has now: back across the holding setting first (no braking until he is past it),
      // then half the walk on to the floor or MAX (braking as it builds).
      const back = adjEFwd > 0; // the deviation is where he is against his place: ahead of it, he moves back
      // A rejoin capture plans the stop on part of the walk (C.rejoin.powerShare; the owner's ruling: smaller power changes
      // earlier), so he arrives with the power near the holding setting rather than at the floor and spooling back up.
      const share = job.kind === 'rejoinIn' ? (C.rejoin.powerShare ?? 1) : 1;
      const stopTq = holdPct + share * ((back ? 100 : C.brakeTorquePct) - holdPct);
      const tqNow = torqueNow ?? holdPct;
      const wrongSide = back ? Math.max(0, holdPct - tqNow) : Math.max(0, tqNow - holdPct);
      const byPower = (share * (back ? pushFtps2(seen, st, key, aeroOpts) : brakingFtps2(seen, st, key, aeroOpts))) / Math.max(Math.abs(adjEFwd) / d3, 1e-6);
      const byBank = (G_FTPS2 * gRef * Math.sin(j.bankCapDeg * DEG)) / Math.max(Math.abs(adjEOut) / d3, 1e-6);
      const byG = (G_FTPS2 * j.gCap) / Math.max(Math.abs(ePlane) / d3, 1e-6);
      const b = Math.min(byPower, byBank, byG);
      const lag = CLOSE_SEE.delaySec + wrongSide / j.torquePctps + Math.abs(stopTq - holdPct) / (2 * j.torquePctps);
      // Intermediate Route waypoints preceding a rideLine Echelon leg flow through at vEnd = flowPaceFtps (9 ft/s) rather than
      // decelerating to 0 ft/s (the owner's ruling Route flow-through ruling); at vEnd = 0 this matches the stop law identically.
      const vEnd = !back && flowPaceFtps > 0 ? Math.min(flowPaceFtps, legPaceFtps ?? C.paceFtps) : 0;
      const stopFtps = vEnd > 0
        ? Math.max(vEnd, Math.sqrt((b * lag) * (b * lag) + vEnd * vEnd + 2 * b * d3) - b * lag)
        : b * (Math.sqrt(lag * lag + (2 * d3) / b) - lag);
      const pace = Math.min(legPaceFtps ?? C.paceFtps, stopFtps, Math.max(vEnd, kPos * d3));
      const planePace = vEnd > 0 ? Math.min(legPaceFtps ?? C.paceFtps, stopFtps, kPos * d3) : pace;
      if (inShare > 1e-9) {
        eFwd = adjEFwd * (pace / (kPos * d3));
        eOut = adjEOut * (pace / (kPos * d3));
      }
      ePlane *= planePace / ((C.plane.kp / C.plane.kd) * d3);
    }
  } else if (dist > 1e-9) {
    const byPower = brakingFtps2(seen, st, key, aeroOpts) / Math.max(Math.abs(eFwd) / dist, 1e-6);
    const byBank = (G_FTPS2 * gRef * Math.sin(j.bankCapDeg * DEG)) / Math.max(Math.abs(eOut) / dist, 1e-6);
    const b = Math.min(byPower, byBank);
    const lag = CLOSE_SEE.delaySec + Math.max(0, holdPct - C.brakeTorquePct) / (2 * j.torquePctps);
    const stopFtps = b * (Math.sqrt(lag * lag + (2 * dist) / b) - lag);
    const pace = Math.min(C.paceFtps, stopFtps, kPos * dist);
    eFwd *= pace / (kPos * dist);
    eOut *= pace / (kPos * dist);
  }
  // Up and down the same: never over the jogging pace, nor faster than the job's G stops him from (off station / rejoinIn: above).
  const vPlane = (C.plane.kp / C.plane.kd) * Math.abs(ePlane);
  const pacePlane = Math.min(C.paceFtps, Math.sqrt(2 * j.gCap * G_FTPS2 * Math.abs(ePlane)));
  if (!is3dMove && vPlane > pacePlane && vPlane > 0) ePlane *= pacePlane / vPlane;
  // The soft threshold (7b.6d item 11; wing-moves.js CLOSE_WING deadFt and deadFtps, where D's is off for now, waiting on
  // the owner: see the note there).
  const soft = { deadFt: C.deadFt, deadFtps: C.deadFtps };
  const up = pilotAxis(mem.plane, ePlane, seen.rate.plane, STEP_SEC, { ...C.plane, ...soft, hold: held.plane });
  const out = pilotAxis(mem.side, eOut, rOut, STEP_SEC, { ...roll, ...soft, hold: held.side });
  const pwr = pilotAxis(mem.fore, eFwd, rFwd, STEP_SEC, { ...fore, ...soft, hold: held.fore });
  const lead = powerLeadPct(seen, st, key, holdPct, aeroOpts);
  // Under Lead he does not come up until he is out (supervisor.js upOk): no correction upward.
  const upCorrG = job.upOk ? up.out : Math.min(0, up.out);
  // Each loop's terms for the trace (plan T29m part 2; T29r): P on what each loop is shown, D on its rate, the trim, in the
  // loop's own units (plane G; line G along out, away from Lead; hinge torque %), as pilotAxis forms them (its threshold
  // is off, CLOSE_WING.deadFt and deadFtps 0, so P reads the deviation and D the rate as they are)
  const terms = {
    planeP: -C.plane.kp * ePlane, planeD: -C.plane.kd * seen.rate.plane, planeI: -(up.mem.i ?? 0),
    lineP: -roll.kp * eOut, lineD: -roll.kd * rOut, lineI: -(out.mem.i ?? 0),
    hingeP: -fore.kp * eFwd, hingeD: -fore.kd * rFwd, hingeI: -(pwr.mem.i ?? 0), lead,
  };
  return {
    terms,
    mem: { plane: up.mem, side: out.mem, fore: pwr.mem },
    // basePct: the setting the turn needs now, the holding power and the power lead (what the shaper sizes his corrections
    // around); telegraph: he sees Lead rolling, so his hand moves the throttle at the telegraph's rate (B2), quicker the
    // further out his place is (reach, B3).
    want: { upCorrG, leftCorrG: side * out.out, torquePct: holdPct + lead + pwr.out, holdPct, basePct: holdPct + lead, telegraph: Math.abs(seen.rollDps) > 1, reach: reachOf(place) },
  };
}

/**
 * The one lift vector (in G) he asks his aircraft for: Lead's lift as he sees it, at Lead's G and bank 0.3 s ahead, plus
 * his place's motion, plus the pitch and roll corrections (hand: the shaper's), square to his own nose (st: his state).
 */
export function liftFor(seen, st, hand) {
  const f = seen.frame;
  const d = (seen.bankAheadDeg - seen.bankDeg) * DEG; // the roll still to come across his delay (left wing down +)
  const up = add3(scale3(f.up, Math.cos(d)), scale3(f.left, Math.sin(d)));
  const left = add3(scale3(f.left, Math.cos(d)), scale3(f.up, -Math.sin(d)));
  const upG = Math.max(C.minUpG ?? 0.5, seen.gAhead + seen.ffUpG + hand.upCorrG); // TS-250: >= +0.5 G upright seat G in close formation
  const lift = perp3(add3(scale3(up, upG), scale3(left, seen.ffLeftG + hand.leftCorrG)), st.nose);
  // While his own bank is behind the bank that lift asks for, he rolls a little past it, so he rolls a bit faster than Lead
  // until he has caught up and then at Lead's rate (the owner's ruling). Left wing down +; a turn of
  // the lift about his nose by -x banks him x further left wing down.
  const n = unit3(st.vel);
  if (!(len3(lift) > 1e-9) || !(C.rollCatchUp > 0)) return lift;
  const want = bankOf(n, unit3(lift));
  const own = bankOf(n, st.bodyUp);
  const err = ((want - own + 540) % 360) - 180;
  const a = -C.rollCatchUp * err * DEG;
  return add3(scale3(lift, Math.cos(a)), scale3(cross3(n, lift), Math.sin(a)));
}
