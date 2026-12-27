// The CT-102B Astra II's pattern at Moose Jaw (Traffic spec 4.19; plan Step 5c Phase 2b; decisions TR-154 to TR-162),
// built by flying it, as Pattern 1 is (circuit.js): the same simulated pilot (makePilot), the same break curve, perch
// search, final turn, final and flare, flown with the Astra's numbers and its own performance set. Nothing here is a
// second copy of a formula: every turn, speed and height law is circuit.js's, called with the numbers of the Grob's
// design (astra-design.js, plan Step 5e item 1), and every route point it reads is drawn from that design too.
//
// The pattern (spec 4.19 item 2), on 29L, left-hand, beside the CT-156's and 500 ft below. It is flown geometry first
// (TR-169; plan Step 5e item 3, map ticket 08): its geometry, speeds and heights are set, and its banks follow.
//   - initial at 180 KIAS and 3,000 ft MSL along the runway;
//   - the break at a set 45° (the owner, TR-174), slowing on the CT-156's break curve from 180 to about 115 KIAS, from the
//     CT-156's break point (2,000 ft past the threshold in a 10 kt headwind, later with more: circuit.js
//     breakPointAlongFt with the Astra's own turn times); on roll-out it heads straight for its wind-adjusted perch, as
//     the CT-156 does (numbers.downwindLine false, circuit.js flyInner). With the bank solved (below) the circuit downwind
//     lies wherever the 45° break rolls out (TR-174): about 4,200 ft out in calm air, a result, not an input;
//   - the final turn at a set 30° (the co-author's decision, TR-200, the owner told; ticket 43): the perch searched with the CT-156's
//     own search (circuit.js findPerch, setFinalTurn below) so that turn rolls out on the 3° path at the window, the Grob
//     angling to it from the break's roll-out, as the Harvard does. With the design's finalTurnRule "solved from the
//     break's roll-out (as built)", as before TR-200: the perch is on that circuit downwind and moves with the wind along
//     the runway, as the CT-156's does; the final turn's bank is solved so the turn from the perch rolls out on the 3° path at the window, the Harvard's, 3/4 NM before
//     the base of the numbers (the owner, TR-180; TR-179: only the final turn's bank is solved). Both come from the CT-156's perch search
//     (circuit.js findPerch), reused unchanged (solveFinalTurn below). A turn the geometry asks to be tighter than the
//     stall line at its speed is flown at the stall line, overshoots, rejoins the centreline on final and is listed in
//     the build's `tightLegs` (TR-171); it never slows itself to make the turn;
//   - the circuit downwind slowing to 100 KIAS by the perch, the final turn at 100 KIAS, 100 KIAS to the window and
//     slowing to 80 KIAS at the threshold (the team's numbers, the owner's ruling TR-186 (10 to 12, 30); circuit.js flyInner
//     and flyFinal with the design's finalTurnKias and thresholdKias), landing on 29L;
//   - after a touch-and-go, the lap (spec 4.19 item 11, TR-164; plan Step 5c Phase 4b; map ticket 21): full power at
//     about 100 KIAS to 3,000 ft straight ahead (TR-158; est., TR-186 (29)), the upwind level speeding up to 180 KIAS, the crosswind turn by
//     its rule (on reaching 180 KIAS, or at a ground point along the upwind: TR-187) and a short crosswind leg, a 45°
//     turn onto the pattern downwind (3,000 ft, 180 KIAS, ½ NM inside the Harvard's, about 1.5 NM out: AIF 26-02 Amdt 2
//     para 3g.ii), then back to the initial by the Harvard's 90-45, 500 ft below it (the owner, TR-176): 90° onto the
//     Harvard's square leg on the OHB rejoin line, 45° onto its 45° leg and 45° onto its initial from about 2.6 NM; one
//     way back (the lines from the design, astra-design.js wayBackLinesOf; TR-188). Every lap turn at 45° and 180 KIAS
//     (the owner, TR-164; kept, TR-179: their start points move so they roll out on their lines, TR-95); then the
//     initial, break, downwind, final turn and final above.
//   - A route with only the first seven points (a setup saved before V2.490) flies the lap it was saved with: the climb
//     straight ahead and a 30° climbing turn at 90 KIAS onto the circuit downwind, the line through the perch (TR-158;
//     spec 4.19 item 3); its perch and final-turn bank are solved on the overhead, which has the break.
//
// buildAstraCircuit returns two paths. `track` is the lap after a touch-and-go, from touchdown round to touchdown, a
// closed loop like Pattern 1's, with the 90-45 back to the initial: it is the Astra route's flown path (route.js, `flown:
// 'ct102b-overhead'`). `fromInitial` is the overhead: from the initial point through the break to touchdown. Both share
// the perch and the final. (Until map ticket 21 a third, `via45`, was the Grob's own 45 to initial, flown off the lap at
// even odds, TR-165; TR-176 leaves one way back.)
// Phase names: 'climb' (the climb-out and the upwind), 'crosswind' (the crosswind turn, leg and the turn onto the pattern
// downwind), 'outer_downwind' (the pattern downwind), 'initial' (from the turn off the pattern downwind: the square leg,
// the 45° leg and the initial, as Pattern 1 names its legs from the 45°), 'break', 'downwind', 'final_turn', 'final'. Plan Step 5c Phase 3 wires it into the sim
// (sim.js patternFor) and the spawner, and adds the go-around (buildAstraGoAround, phase 'go_around': since map ticket 13
// straight ahead to 3,000 ft and onto the lap's upwind, TR-186 (18)) and the spacing: the extension on the circuit
// downwind (buildAstraExtendedDownwind) and, since map ticket 13, the later break (buildAstraLaterBreak; TR-186 (26, 27)).
//
// Positions are map feet, x east and y north; headings compass degrees true; speeds KIAS unless named otherwise.
import { ktToFtps, FT_PER_NM } from '../../core/units.js';
import { wrapDeg180, wrapDeg360 } from '../../core/angles.js';
import { turnRadiusFromBankFt, turnRateFromBankRadPerSec, bankDegFromTurnRate, gFromBankDeg } from '../../core/flight-math.js';
import { legOffsetsFt } from '../../core/geo.js';
import { makePilot, bankFor, trackForLine, lineOf, ROLL, powerClimb, flyInner, findPerch, breakPointAlongFt, breakKias, touchdownPointOf, dayExcessThrust, accelFor, idleDecel, tgRollAccelFtps2, solveExtendedDownwind, CIRCUIT, HOLD_RADIUS_FT, LEVEL_OFF_SEC, PILOT_DT, MAX_STEPS, ENERGY_STEP } from './circuit.js';
import { iasToTasKt, approachLine, interceptOutFt, placeStraightInDescent, windowOf, spliceStraightInPushOver } from './weather.js';
import { RANDOM } from './randomize.js';
import { stallBankDeg } from './envelope.js';
import { THRESHOLD_DATA_ELEV_FT, NUMBER_BASE_PAST_THRESHOLD_FT, RUNWAY_WIDTH_FT, FLARE_FROM_FT } from './airfield.js';
import { BEHAVIOUR } from './behaviour.js';
import { ASTRA_POINT, ASTRA_START_NUMBERS, astraFor, FINAL_TURN_SET } from './astra-design.js';

// Which point of the Astra route is which lives with the design that places them (astra-design.js); kept here too for
// the modules that read it from here (sim.js, aircraft.js).
export { ASTRA_POINT };
/** The fewest points the Astra route can be flown with (the inner pattern's, V2.487), and the fewest for the outer pattern. */
export const ASTRA_FEWEST_POINTS = ASTRA_POINT.break + 1;
export const ASTRA_OUTER_POINTS = ASTRA_POINT.fortyFiveToInitial + 1;
/** An Astra flying off its lap (the overhead from its initial) joins the lap again this many path points (0.4 s each) after it rolls out on its downwind (an engineering choice: wings level on the line). */
export const ASTRA_JOIN_POINTS = 40;
/**
 * A Grob breaking later than its lap (map ticket 13; buildAstraLaterBreak) holds its circuit downwind until this far past
 * where the lap's own break rolls out, ft, before it joins the lap (an engineering choice): joined any earlier, the
 * nearest part of the lap would be its break, not its circuit downwind. (Until map ticket 13 the go-around joined the lap
 * here too, after its climbing turn; since TR-186 (18) it joins the lap's upwind.)
 */
export const ASTRA_DOWNWIND_JOIN_PAST_ROLLOUT_FT = 500;
/** A go-around ends settled on the extended centreline within this, ft across, and this, degrees of track (estimates). */
const ON_CENTRE_FT = 30;
/** The phases of the lap's outer pattern, whose turns are flown at the outer bank (the design's outerTurnBankDeg, TR-164); every other turn is the break's or the climbing and final turns' bank. */
export const ASTRA_OUTER_PHASES = Object.freeze(['crosswind', 'outer_downwind', 'initial']);

// The Astra's pattern numbers (patternAltFt, patternKias, breakBankDeg, finalTurnKias, finalTurnBankDeg, thresholdKias,
// climbKias, climbingTurnBankDeg, climbingTurnKias, outerTurnBankDeg, outerKias, perf, downwindLine, src), in the shape
// circuit.js flyInner reads (CT156_INNER) plus its climb, come from the Grob's design, each with its source there
// (astra-design.js astraNumbersOf; the starting design's, ASTRA_START_NUMBERS, unless given).

/** A climbing turn is finished once the track is this close to the downwind line's and the wings this level, degrees (estimates). */
const ON_LINE_DEG = 2;
const WINGS_LEVEL_DEG = 3;
/** The climbing turn starts this close under pattern height, ft: the level-off's last few feet (Pattern 1 uses the same). */
const NEAR_HEIGHT_FT = 50;

/**
 * The height a climb-out or go-around climbs to now, ft MSL (the co-author's rule, TR-196, a working answer pending the owner):
 * before the departure end (`alongFt` short of `runwayFt`, the runway's length) its level-off height
 * (k.climbOutLevelAltFt, astra-design.js climbOutLevelOf: the CT-156's go-around level, 2,500 ft), or `heldFt` (the
 * height a go-around started at) if higher, so it never comes down to it, as the CT-156's go-around (circuit.js flyOuter)
 * holds where it is above its 2,500 ft; never above pattern height. Past the departure end, or with the straight climb
 * (k.climbOutLevelAltFt null, TR-186 (14, 18) as flown before TR-196), pattern height. The speed is the caller's: with
 * the lap next, the pattern downwind speed once level (lapClimbKias, TR-198); otherwise the climb speed, held level
 * (powerClimb holds it with the power back).
 */
function climbToAltFt(k, alongFt, runwayFt, heldFt = -Infinity) {
  if (k.climbOutLevelAltFt == null || alongFt >= runwayFt) return k.patternAltFt;
  return Math.min(k.patternAltFt, Math.max(k.climbOutLevelAltFt, heldFt));
}
/**
 * The speed a climb-out or go-around with the lap next flies toward now, KIAS (the co-author's decision,
 * TR-198, the owner told: "accelerate to its pattern speed of 180 since around the box is next"): the climb speed
 * (k.climbKias) up to the height climbToAltFt gives, then, once within NEAR_HEIGHT_FT of it before the departure end (the
 * level-off's last few feet; `levelled`, the caller's latch, true from then on), the pattern downwind speed (k.outerKias,
 * 180 KIAS, TR-186 (14)) at full power: level to the departure end, then on up to pattern height at it (powerClimb: half
 * the full-power climb while still below it, full climb holding it), speed then height as the CT-156's go-around
 * (circuit.js flyOuter). With k.climbOutLevelAccelerates false (the design's "hold-climb-speed") or the straight climb,
 * the climb speed throughout, as flown before TR-198. Returns { kias, levelled }.
 */
function lapClimbKias(k, s, alongFt, runwayFt, levelled, heldFt = -Infinity) {
  if (!k.climbOutLevelAccelerates || k.climbOutLevelAltFt == null) return { kias: k.climbKias, levelled: false };
  const now = levelled || (alongFt < runwayFt && s.alt >= climbToAltFt(k, alongFt, runwayFt, heldFt) - NEAR_HEIGHT_FT);
  return { kias: now ? k.outerKias : k.climbKias, levelled: now };
}
/**
 * In an outer turn, bank taken off the outer bank per foot the turn would roll out short of its line (0.05° a foot, about
 * 3° per degree of arc at the outer turn's 3,100 ft radius, as circuit.js's bankFor takes 3° per degree), and the most
 * bank once rolling out. Estimates.
 */
const OUTER_BANK_OFF_PER_FT = 0.05;
const ROLLED_OUT_BANK_DEG = 15;

/** The downwind line through `perch`: parallel to the runway `th`→`dep`, flown opposite to it. */
function downwindLineThrough(perch, th, dep) {
  const len = Math.hypot(dep.x - th.x, dep.y - th.y);
  return lineOf({ x: perch.x + (dep.x - th.x) / len * 10000, y: perch.y + (dep.y - th.y) / len * 10000 }, perch);
}

/**
 * From touchdown: full power on the centreline at the climb speed to pattern height (levelling until past the departure
 * end, TR-196: climbToAltFt), then the climbing turn onto the downwind line once at height and past the departure end. Stops once on the line, wings level. Returns { track, end }.
 * The lap of a route saved with only the inner pattern's seven points (buildInnerLap). With `from` (an aircraft's state
 * { x, y, alt, kias, headingDeg, bankDeg }) it is that route's go-around from there instead (buildAstraGoAround): the same
 * climb along the centreline and the same climbing turn, named 'go_around' until the turn. (A route with its lap goes
 * around straight ahead onto the lap instead, TR-186 (18): flyGoAroundAhead.)
 */
function flyClimbOut(points, centre, downwind, wind, k, from = null, touchdownStart = null) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const runwayFt = Math.hypot(dep.x - th.x, dep.y - th.y);
  const tdKias = touchdownStart?.ias ?? k.touchdownKias ?? Math.min(k.thresholdKias, 67);
  const tgRotateKias = k.tgRotateKias ?? 75;
  const tgRollSec = k.tgRollSec ?? CIRCUIT.tgRollSec;
  const start = from
    ? { x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0, rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0, climbFtps: from.climbFtps ?? from.climb ?? 0, src: ASTRA_POINT.threshold, phase: 'go_around', perf: k.perf }
    : { ...(touchdownStart ?? touchdownPointOf(th, dep)), alt: THRESHOLD_DATA_ELEV_FT, ias: tdKias, hdg: 0, src: ASTRA_POINT.threshold, phase: 'touch_and_go', perf: k.perf };
  const pilot = makePilot(start, wind);
  const { s } = pilot;
  if (!from) s.hdg = pilot.headingFor(centre.trackDeg);
  s.tag = from ? 'go_around' : 'tg_roll';
  pilot.record();
  let stage = from ? 'climb' : 'tgRoll', turning = false, turned = 0, rollSec = 0;
  for (let n = 0; n < MAX_STEPS; n++) {
    if (stage === 'tgRoll') {
      rollSec += PILOT_DT;
      const accel = tgRollAccelFtps2(s.ias, s.alt, rollSec, k.perf);
      s.hdg = pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT));
      if (rollSec >= tgRollSec && s.ias >= tgRotateKias) {
        stage = 'climb';
        pilot.mark({ phase: 'climb', tag: 'rotate' });
      }
      pilot.step(0, 0, accel);
      continue;
    }
    const along = legOffsetsFt(th, dep, s).alongFt;
    if (s.tag === 'rotate' && s.alt >= THRESHOLD_DATA_ELEV_FT + BEHAVIOUR.airborneFt) pilot.mark({ tag: 'climb' });
    if (s.src < ASTRA_POINT.departureEnd && along >= runwayFt) pilot.mark({ src: ASTRA_POINT.departureEnd, phase: 'climb', tag: 'climb' });
    if (!turning && along >= runwayFt && s.alt >= k.patternAltFt - NEAR_HEIGHT_FT) {
      turning = true;
      pilot.mark({ phase: 'crosswind', tag: 'climbing_turn' });
    }
    let bank, climb, accel;
    if (!turning) {
      ({ climb, accel } = powerClimb(pilot, k.climbKias, climbToAltFt(k, along, runwayFt, from?.alt)));
      bank = bankFor(pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT)), s, 30);
    } else {
      ({ climb, accel } = powerClimb(pilot, k.climbingTurnKias, k.patternAltFt));
      // The circle-onto-a-line law at the turn's own radius: a steady 30° turn that rolls out on the downwind line.
      const R = turnRadiusFromBankFt(ktToFtps(pilot.tasKt()), k.climbingTurnBankDeg);
      bank = bankFor(pilot.headingFor(trackForLine(downwind, s, R)), s, k.climbingTurnBankDeg, 'left');
      if (turned > 90 && Math.abs(wrapDeg180(downwind.trackDeg - pilot.trackDeg())) < ON_LINE_DEG && Math.abs(bank) < WINGS_LEVEL_DEG && Math.abs(s.bank) < WINGS_LEVEL_DEG) break;
    }
    const hdgBefore = s.hdg;
    pilot.step(bank, climb, accel, undefined, ENERGY_STEP);
    if (turning) turned += Math.abs(wrapDeg180(s.hdg - hdgBefore));
  }
  return { track: pilot.points, end: { ...s }, sec: s.k * PILOT_DT };
}

/** Steepest a Grob low approach / move-over descends to its level-off height, degrees (matching circuit.js 3° glide path, est.). */
const ASTRA_MOVE_OVER_DESCENT_DEG = 3;

/**
 * The Grob's go-around / low approach / move-over with its lap (TR-186 (18); Stage 0.5 Q1, Q3, Q4):
 *  - Go-Around (`levelAltFt == null`): full power straight ahead along 29L, levelling at 2,500 ft until past the
 *    departure end (TR-196, or starting alt if higher), accelerating to 180 KIAS and climbing to 3,000 ft past departure end.
 *  - Low Approach (`levelAltFt = 2,100 ft, holdKias = 100 KIAS, sideFt = 0`) & Move-Over (`sideFt = ±897 ft`):
 *    descends on up to a 3° path or climbs to 2,100 ft, holding 100 KIAS to the departure end, then transitions to
 *    `phase: 'climb'` (Q4 normal pattern standing) and climbs full-power to 3,000 ft -> crosswind -> outer_downwind.
 *  - Optional `holdOffsetUntilAlongFt` (Q3 Tower ON): holds the `sideFt` offset past the departure end (climbing normally)
 *    until `along >= holdOffsetUntilAlongFt`, then smoothly re-intercepts centerline and turns crosswind.
 * Returns { track, end, sec }.
 */
function flyGoAroundAhead(points, centre, wind, k, from, sideFt = 0, opts = undefined) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const runwayFt = Math.hypot(dep.x - th.x, dep.y - th.y);
  const r = (centre.trackDeg + 90) * Math.PI / 180; // to the right of the runway direction
  const shift = (p) => ({ x: p.x + sideFt * Math.sin(r), y: p.y + sideFt * Math.cos(r) });
  const aside = sideFt ? lineOf(shift(th), shift(dep)) : centre;
  const lines = outerLines(points, k);
  const crosswindTrack = wrapDeg360(centre.trackDeg - 90);
  const atGroundPoint = (along) => k.crosswindTurnRule === 'ground-point' && along >= Math.max(runwayFt, k.crosswindTurnAlongFt);
  const levelAltFt = Number.isFinite(opts?.levelAltFt) ? opts.levelAltFt : null;
  const holdKias = Number.isFinite(opts?.holdKias) ? opts.holdKias : null;
  const holdOffsetUntilAlongFt = sideFt && Number.isFinite(opts?.holdOffsetUntilAlongFt) ? opts.holdOffsetUntilAlongFt : null;
  // TR-241 (the owner's ruling): low approach / move-over initiates overshoot climb at mid-runway (0.5 * runwayFt = 3,625 ft),
  // decoupled from departure-end phase='climb' (TR-233 Q4) and lateral offset return (TR-94 / Q3).
  const overshootAlongFt = levelAltFt != null ? 0.5 * runwayFt : runwayFt;
  const startAlong = legOffsetsFt(th, dep, from).alongFt;
  const startPastDep = startAlong >= runwayFt;
  const initPhase = opts?.phase ?? (startPastDep ? 'climb' : 'go_around');
  const initSrc = startPastDep ? ASTRA_POINT.departureEnd : ASTRA_POINT.threshold;
  const pilot = makePilot({ x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0, rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0, climbFtps: from.climbFtps ?? from.climb ?? 0, src: initSrc, phase: initPhase, perf: k.perf }, wind);
  const { s } = pilot;
  s.tag = startPastDep ? 'climb' : 'go_around';
  pilot.record();
  const turns = outerTurns(pilot, k);
  let stage = 'climb', levelled = false;
  for (let n = 0; n < MAX_STEPS; n++) {
    const { alongFt: along, crossFt } = legOffsetsFt(th, dep, s);
    const pastOvershoot = along >= overshootAlongFt;
    const pastDep = along >= runwayFt;
    if (s.src < ASTRA_POINT.departureEnd && pastDep) {
      // Q4 (the owner's ruling): switch to 'climb' right at departure end (matching circuit.js) so normal pattern standing activates!
      pilot.mark({ src: ASTRA_POINT.departureEnd, phase: 'climb', tag: 'climb' });
    }
    let climb, accel, energy = false;
    if (!pastOvershoot && (levelAltFt != null || holdKias != null)) {
      // Q1 / TR-241 Low Approach / Move-Over over runway: level at 2,100 ft and hold 100 KIAS (est.) until mid-runway overshoot.
      const g = gFromBankDeg(s.bank);
      const v = ktToFtps(pilot.tasKt());
      const maxClimb = Math.max(0, (k.perf?.excessThrustPerWeight ? dayExcessThrust(s.ias, s.alt, g, k.perf) : 0)) * v;
      const goalAlt = levelAltFt ?? climbToAltFt(k, along, runwayFt, from.alt);
      const wantKias = holdKias ?? k.climbKias;
      const mostDown = levelAltFt == null ? 0 : -v * Math.sin(ASTRA_MOVE_OVER_DESCENT_DEG * Math.PI / 180);
      const rawClimb = (goalAlt - s.alt) / LEVEL_OFF_SEC;
      climb = (s.ias < wantKias - 0.5 && rawClimb > 0)
        ? Math.min(rawClimb, maxClimb * 0.5)
        : Math.max(mostDown, Math.min(maxClimb, rawClimb));
      const toTarget = (ktToFtps(iasToTasKt(wantKias, s.alt)) - v) / PILOT_DT;
      accel = Math.max(Math.min(0, idleDecel(s.ias, s.alt, g, k.perf)), Math.min(Math.max(0, accelFor(s.ias, s.alt, g, Math.max(0, climb), k.perf)), toTarget));
    } else {
      let kias;
      ({ kias, levelled } = lapClimbKias(k, s, along, overshootAlongFt, levelled, levelAltFt != null ? -Infinity : from.alt));
      const targetAlt = stage === 'climb'
        ? (levelAltFt != null ? k.patternAltFt : climbToAltFt(k, along, runwayFt, from.alt))
        : (levelAltFt != null ? k.patternAltFt : Math.max(k.patternAltFt, from.alt));
      ({ climb, accel } = powerClimb(pilot, stage === 'climb' ? kias : k.outerKias, targetAlt));
      energy = true;
    }
    let bank;
    if (stage === 'climb' || stage === 'upwind') {
      // BUG-06 / Q3: return from sideFt at departure end (TR-94) unless Tower ON holds offset past departure end (`holdOffsetUntilAlongFt`).
      const holdOffsetActive = holdOffsetUntilAlongFt != null && along < holdOffsetUntilAlongFt;
      const line = (pastDep && !holdOffsetActive) ? centre : aside;
      const holdR = (pastDep && !holdOffsetActive && Math.abs(crossFt) > 50) ? 1200 : HOLD_RADIUS_FT;
      bank = bankFor(pilot.headingFor(trackForLine(line, s, holdR)), s, 30);
      if (stage === 'climb' && pastDep && s.alt >= k.patternAltFt - NEAR_HEIGHT_FT) {
        stage = 'upwind';
        pilot.mark({ src: ASTRA_POINT.upwind, phase: 'climb', tag: 'upwind' });
      }
      // BUG-02 & BUG-06: fly cleanly through crosswind onto outer_downwind (like Harvard flyOuter) so go-around
      // NEVER dips onto PAT_ASTRA's 2,500 ft climb-out ramp and NEVER overshoots miles past crosswind waiting to re-center.
      const readyCrosswind = k.crosswindTurnRule === 'ground-point'
        ? atGroundPoint(along)
        : (stage === 'upwind' && s.ias >= k.outerKias - 0.5);
      if (readyCrosswind) {
        stage = 'crosswind';
        pilot.mark({ src: ASTRA_POINT.crosswind, phase: 'crosswind', tag: 'crosswind' });
      }
    } else if (stage === 'crosswind') {
      bank = bankFor(pilot.headingFor(crosswindTrack), s, k.outerTurnBankDeg, 'left');
      if (turns.ready(lines.downwind)) stage = 'downwindTurn';
    } else if (stage === 'downwindTurn') {
      bank = turns.onto(lines.downwind);
      // TR-241: mark outer_downwind immediately on settling, and hold handoff until alongFt >= 0 on downwind (no diagonal cutback).
      if (turns.onLine(lines.downwind)) {
        pilot.mark({ src: ASTRA_POINT.outerDownwind, phase: 'outer_downwind', tag: 'outer_downwind' });
        stage = 'downwind';
        if (legOffsetsFt(lines.downwind.a, lines.downwind.b, s).alongFt >= 0 || turns.ready(lines.square)) break;
      } else if (turns.ready(lines.square)) {
        pilot.mark({ src: ASTRA_POINT.outerDownwind, phase: 'outer_downwind', tag: 'outer_downwind' });
        break;
      }
    } else {
      bank = turns.onto(lines.downwind);
      if (legOffsetsFt(lines.downwind.a, lines.downwind.b, s).alongFt >= 0 || turns.ready(lines.square)) break;
    }
    pilot.step(bank, climb, accel, undefined, energy ? ENERGY_STEP : undefined);
  }
  pilot.record();
  return { track: pilot.points, end: { ...s }, sec: s.k * PILOT_DT };
}

/**
 * The initial: level at pattern height and the initial speed along the centreline, from the initial point (or `from`,
 * a pilot's state { x, y, alt, ias, hdg, bank, rollRate }: buildAstraLaterBreak) to the break point. With `sideFt` it is
 * flown along a line that far to the right of the centreline, toward 29R (the move-over and break, TR-209), still to the
 * break point's distance past the threshold. Returns { track, end }.
 */
function flyInitial(points, centre, breakAlong, wind, k, from = null, sideFt = 0) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd], ini = points[ASTRA_POINT.initial];
  const pilot = makePilot(from
    ? { x: from.x, y: from.y, alt: from.alt, ias: from.ias, hdg: from.hdg, bank: from.bank ?? 0, rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0, climb: from.climb ?? from.climbFtps ?? 0, src: ASTRA_POINT.initial, phase: 'initial', perf: k.perf }
    : { x: ini.x, y: ini.y, alt: k.patternAltFt, ias: k.patternKias, hdg: 0, src: ASTRA_POINT.initial, phase: 'initial', perf: k.perf }, wind);
  const { s } = pilot;
  if (!from) s.hdg = pilot.headingFor(centre.trackDeg);
  s.tag = 'initial';
  pilot.record();
  // The line it holds: the centreline, or (sideFt) the same line moved to its right, as flyGoAroundAhead moves it.
  const r = (centre.trackDeg + 90) * Math.PI / 180;
  const line = sideFt ? lineOf({ x: th.x + sideFt * Math.sin(r), y: th.y + sideFt * Math.cos(r) }, { x: dep.x + sideFt * Math.sin(r), y: dep.y + sideFt * Math.cos(r) }) : centre;
  for (let n = 0; n < MAX_STEPS; n++) {
    if (legOffsetsFt(th, dep, s).alongFt >= breakAlong) break;
    const holdR = sideFt && Math.abs(legOffsetsFt(line.a, line.b, s).crossFt) > 100 ? 1200 : HOLD_RADIUS_FT;
    const bank = bankFor(pilot.headingFor(trackForLine(line, s, holdR)), s, 30);
    // Power set for the initial speed; from `from` it settles on it (it is there already when on its initial).
    const accel = from ? (ktToFtps(iasToTasKt(k.patternKias, s.alt)) - ktToFtps(pilot.tasKt())) / LEVEL_OFF_SEC : 0;
    pilot.step(bank, (k.patternAltFt - s.alt) / LEVEL_OFF_SEC, accel);
  }
  return { track: pilot.points, end: { ...s }, sec: s.k * PILOT_DT };
}

/** Two pieces joined: the first's last point takes the second's phase (as buildCircuit joins Pattern 1's outer and inner parts). */
function joined(first, second) {
  const a = first.slice();
  if (a.length) a[a.length - 1] = { ...a[a.length - 1], phase: second[0]?.phase ?? a[a.length - 1].phase };
  return [...a, ...second];
}

/**
 * The lap's lines on the ground (spec 4.19 item 11), fixed as Pattern 1's outer legs are (circuit.js flyOuter): the
 * pattern downwind through route point 9 (ASTRA_POINT.outerDownwind), parallel to the runway, flown opposite to it; the
 * way back's square leg and 45° leg from the design (numbers.wayBack, astra-design.js wayBackLinesOf: the Harvard's own
 * lines, Pattern 1's route points, unless the design moves them; TR-176, TR-188), flown toward the centreline. The
 * pattern is left-hand, so the legs lie left of the runway direction.
 */
function outerLines(points, k) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const len = Math.hypot(dep.x - th.x, dep.y - th.y);
  const ux = (dep.x - th.x) / len, uy = (dep.y - th.y) / len; // up the runway
  const p9 = points[ASTRA_POINT.outerDownwind];
  return {
    downwind: lineOf(p9, { x: p9.x - ux * 10000, y: p9.y - uy * 10000 }),
    square: lineOf(k.wayBack.square.a, k.wayBack.square.b),
    leg45: lineOf(k.wayBack.leg45.a, k.wayBack.leg45.b),
  };
}

/**
 * The outer pattern's pieces share one way of turning onto a line (spec 4.19 item 11): the pilot judges where a steady
 * turn at the outer bank would roll out, and turns when that is on the line. Over the ground a steady turn in wind is not
 * a circle: the turn through the air is (radius = TAS² ÷ (g tan bank), standard aerodynamics), and the wind carries the
 * aircraft along with it for the whole time the turn takes, so the turn ends displaced downwind by the wind times that
 * time (a trochoid). The roll into and out of the bank counts as half its time flown straight. During the turn the same
 * judgement is made again each step: if the turn would now roll out short of the line the bank is eased off it in
 * proportion; when `allowSteep` is true (turning onto initial in strong south wind, BUG-09 / SMM 4.14 para 33), bank may
 * steepen smoothly up to min(60°, stallBankDeg) if the turn would otherwise overshoot past the centreline.
 * `pilot` is a makePilot; returns { onto(line, allowSteep), ready(line), onLine(line), rolledOut(line), past(line) } bound to it.
 */
function outerTurns(pilot, k) {
  const { s } = pilot;
  let turn = null; // { line, side, rollingOut }: the turn being flown, and which side of the line it began on
  const RAD = Math.PI / 180;
  const onTrack = (line) => Math.abs(wrapDeg180(line.trackDeg - pilot.trackDeg())) < ON_LINE_DEG && Math.abs(s.bank) < WINGS_LEVEL_DEG;
  // The line's right-hand normal (legOffsetsFt's crossFt is positive to the right of the line's direction).
  const normalOf = (line) => ({ x: Math.cos(line.trackDeg * RAD), y: -Math.sin(line.trackDeg * RAD) });
  const crossOf = (line) => legOffsetsFt(line.a, line.b, s).crossFt;
  const groundNow = () => {
    const v = ktToFtps(pilot.tasKt());
    return { x: v * Math.sin(s.hdg * RAD) + pilot.wind.x, y: v * Math.cos(s.hdg * RAD) + pilot.wind.y };
  };
  // Heading turned while the wings roll level from today's bank at the roll rate (circuit.js ROLL): about half today's
  // turn rate over the roll's time. An estimate, good to a degree or so.
  const rollOutDeg = () => {
    const b = Math.abs(s.bank);
    const sec = b / ROLL.maxRateDps + ROLL.maxRateDps / ROLL.maxAccelDps2;
    return turnRateFromBankRadPerSec(Math.max(1, ktToFtps(pilot.tasKt())), b) * 180 / Math.PI * sec / 2;
  };
  /**
   * Where a left turn at the outer bank from here onto heading `toHdg` rolls out, as an offset { x, y } in ft: the arc
   * through the air plus the wind over its time, with `rollInSec` of roll still to come flown half straight on today's
   * heading and the roll-out flown half straight on `toHdg`.
   */
  const turnShift = (toHdg, rollInSec, bankDeg = k.outerTurnBankDeg) => {
    const v = Math.max(1, ktToFtps(pilot.tasKt()));
    const R = turnRadiusFromBankFt(v, bankDeg);
    const rate = turnRateFromBankRadPerSec(v, bankDeg);
    const toGo = (((s.hdg - toHdg) % 360) + 360) % 360 * RAD; // still to turn, left
    const h0 = s.hdg * RAD, h1 = h0 - toGo, sec = toGo / rate;
    const rollOutSec = bankDeg / ROLL.maxRateDps + ROLL.maxRateDps / ROLL.maxAccelDps2;
    const w = pilot.wind;
    return {
      x: R * (Math.cos(h1) - Math.cos(h0)) + w.x * sec + (v * Math.sin(h0) + w.x) * rollInSec / 2 + (v * Math.sin(h1) + w.x) * rollOutSec / 2,
      y: R * (Math.sin(h0) - Math.sin(h1)) + w.y * sec + (v * Math.cos(h0) + w.y) * rollInSec / 2 + (v * Math.cos(h1) + w.y) * rollOutSec / 2,
    };
  };
  /** Cross-track offset from `line`, ft, where the turn onto it would roll out, with `rollInSec` of roll still to come. */
  const endCross = (line, rollInSec, bankDeg = k.outerTurnBankDeg) => {
    const d = turnShift(pilot.headingFor(line.trackDeg), rollInSec, bankDeg), n = normalOf(line);
    return crossOf(line) + d.x * n.x + d.y * n.y;
  };
  const closing = (line) => {
    const g = groundNow(), n = normalOf(line);
    return Math.sign(crossOf(line)) * (g.x * n.x + g.y * n.y) < 0;
  };
  return {
    /** The bank to turn onto `line` (a left turn) and hold it. With `allowSteep` (BUG-09), may bank up to min(60°, stallBankDeg) to prevent overshooting centerline. */
    onto(line, allowSteep = false) {
      if (turn?.line === line && onTrack(line)) turn = null;
      if (turn?.line !== line) {
        const holdR = Math.abs(crossOf(line)) > 150 ? 1200 : HOLD_RADIUS_FT;
        return bankFor(pilot.headingFor(trackForLine(line, s, holdR)), s, 30);
      }
      const lineHdg = pilot.headingFor(line.trackDeg);
      const toGo = ((s.hdg - lineHdg) % 360 + 360) % 360; // heading still to turn, left
      if (turn.rollingOut || (toGo < 180 && toGo <= rollOutDeg())) {
        turn.rollingOut = true;
        return bankFor(lineHdg, s, ROLLED_OUT_BANK_DEG, 'left');
      }
      // Would the turn at the outer bank roll out short of the line (shortFt > 0) or overshoot past it (shortFt < 0)?
      const rollInSec = Math.max(0, k.outerTurnBankDeg - Math.abs(s.bank)) / ROLL.maxRateDps;
      const shortFt = endCross(line, rollInSec) * turn.side;
      if (allowSteep && shortFt < 0) {
        const maxSteep = Math.min(60, Math.max(k.outerTurnBankDeg, stallBankDeg(s.ias, k.perf) - 1));
        return Math.max(-maxSteep, -k.outerTurnBankDeg + OUTER_BANK_OFF_PER_FT * shortFt);
      }
      return Math.max(-k.outerTurnBankDeg, Math.min(0, -k.outerTurnBankDeg + OUTER_BANK_OFF_PER_FT * Math.max(0, shortFt)));
    },
    /** True (and the turn onto `line` begun) when it is time to turn onto it: the turn would roll out on it or past it. */
    ready(line) {
      const cross = crossOf(line);
      if (!closing(line)) return false;
      const rollInSec = Math.max(0, k.outerTurnBankDeg - Math.abs(s.bank)) / ROLL.maxRateDps + ROLL.maxRateDps / ROLL.maxAccelDps2;
      if (endCross(line, rollInSec) * Math.sign(cross) > 0) return false;
      turn = { line, side: Math.sign(cross) || 1, rollingOut: false };
      return true;
    },
    /** Settled on `line`: the turn flown, along its track, wings level, and laterally within 150 ft (BUG-25). */
    onLine(line) {
      return turn?.line !== line && onTrack(line) && Math.abs(crossOf(line)) < 150;
    },
    /** The turn onto `line` is over or rolling out (the wings coming level). */
    rolledOut(line) {
      return turn?.line !== line || turn.rollingOut;
    },
    /** Already on the far side of `line` from `sideOf` (a point on the near side), or moving away from it. */
    past(line, sideOf) {
      const near = Math.sign(legOffsetsFt(line.a, line.b, sideOf).crossFt);
      return Math.sign(crossOf(line)) !== near;
    },
  };
}

/**
 * The lap's way out (spec 4.19 item 11): from touchdown, full power on the centreline at the climb speed to pattern height
 * (TR-158), levelling until past the departure end (TR-196, climbToAltFt) and speeding up there toward the outer speed,
 * climbing on at it (TR-198, lapClimbKias); past the departure end and at height the upwind, level, speeding up at full power to the outer speed; there
 * the crosswind turn at the outer bank onto the crosswind track (the runway's less 90°, held for the wind), the crosswind
 * leg, and the turn onto the pattern downwind line. It stops on the pattern downwind abeam the threshold, where
 * flyToInitial carries on. Returns { track, end, sec }.
 * Where the crosswind turn starts is the design's rule (k.crosswindTurnRule, TR-187): 'height-and-speed', on reaching
 * pattern height and the outer speed, as Pattern 1's starts at its pattern speed (circuit.js flyOuter; AIF 26-02 Amdt 2
 * para 3e), so the upwind is shorter into a headwind; or 'ground-point', on reaching k.crosswindTurnAlongFt past the
 * threshold along the upwind (never before the departure end), whatever its height and speed, climbing and speeding up
 * on through the turn.
 */
function flyOutbound(points, centre, lines, wind, k, touchdownStart = null) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const runwayFt = Math.hypot(dep.x - th.x, dep.y - th.y);
  const tdKias = touchdownStart?.ias ?? k.touchdownKias ?? Math.min(k.thresholdKias, 67);
  const tgRotateKias = k.tgRotateKias ?? 75;
  const tgRollSec = k.tgRollSec ?? CIRCUIT.tgRollSec;
  const pilot = makePilot({ ...(touchdownStart ?? touchdownPointOf(th, dep)), alt: THRESHOLD_DATA_ELEV_FT, ias: tdKias, hdg: 0, src: ASTRA_POINT.threshold, phase: 'touch_and_go', perf: k.perf }, wind);
  const { s } = pilot;
  s.hdg = pilot.headingFor(centre.trackDeg);
  s.tag = 'tg_roll';
  pilot.record();
  const turns = outerTurns(pilot, k);
  const crosswindTrack = wrapDeg360(centre.trackDeg - 90);
  const atGroundPoint = (along) => k.crosswindTurnRule === 'ground-point' && along >= Math.max(runwayFt, k.crosswindTurnAlongFt);
  let stage = 'tgRoll', levelled = false, rollSec = 0;
  for (let n = 0; n < MAX_STEPS; n++) {
    if (stage === 'tgRoll') {
      rollSec += PILOT_DT;
      const accel = tgRollAccelFtps2(s.ias, s.alt, rollSec, k.perf);
      s.hdg = pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT));
      if (rollSec >= tgRollSec && s.ias >= tgRotateKias) {
        stage = 'climb';
        pilot.mark({ phase: 'climb', tag: 'rotate' });
      }
      pilot.step(0, 0, accel);
      continue;
    }
    const along = legOffsetsFt(th, dep, s).alongFt;
    if (stage === 'climb' && s.tag === 'rotate' && s.alt >= THRESHOLD_DATA_ELEV_FT + BEHAVIOUR.airborneFt) pilot.mark({ tag: 'climb' });
    if (s.src < ASTRA_POINT.departureEnd && along >= runwayFt) pilot.mark({ src: ASTRA_POINT.departureEnd });
    let bank, climbKias;
    // The climb speed, or once level the pattern downwind speed (TR-198, lapClimbKias).
    ({ kias: climbKias, levelled } = lapClimbKias(k, s, along, runwayFt, levelled));
    // Below the outer speed once turning (the ground-point rule can turn before it), at full power on toward it.
    const { climb, accel } = powerClimb(pilot, stage === 'climb' ? climbKias : k.outerKias, stage === 'climb' ? climbToAltFt(k, along, runwayFt) : k.patternAltFt);
    if (stage === 'climb') {
      bank = bankFor(pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT)), s, 30);
      if (along >= runwayFt && s.alt >= k.patternAltFt - NEAR_HEIGHT_FT) { stage = 'upwind'; pilot.mark({ src: ASTRA_POINT.upwind, tag: 'upwind' }); }
      else if (atGroundPoint(along)) {
        stage = 'crosswind';
        pilot.mark({ src: ASTRA_POINT.upwind, tag: 'upwind' });
        pilot.mark({ src: ASTRA_POINT.crosswind, phase: 'crosswind', tag: 'crosswind' });
      }
    } else if (stage === 'upwind') {
      bank = bankFor(pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT)), s, 30);
      if (k.crosswindTurnRule === 'ground-point' ? atGroundPoint(along) : s.ias >= k.outerKias - 0.5) { stage = 'crosswind'; pilot.mark({ src: ASTRA_POINT.crosswind, phase: 'crosswind', tag: 'crosswind' }); }
    } else if (stage === 'crosswind') {
      bank = bankFor(pilot.headingFor(crosswindTrack), s, k.outerTurnBankDeg, 'left');
      if (turns.ready(lines.downwind)) stage = 'downwindTurn';
    } else if (stage === 'downwindTurn') {
      bank = turns.onto(lines.downwind);
      if (turns.onLine(lines.downwind)) { stage = 'downwind'; pilot.mark({ src: ASTRA_POINT.outerDownwind, phase: 'outer_downwind', tag: 'outer_downwind' }); }
    } else {
      bank = turns.onto(lines.downwind);
      if (legOffsetsFt(th, dep, s).alongFt <= 0) { pilot.mark({}); break; } // abeam the threshold: flyToInitial carries on
    }
    pilot.step(bank, climb, accel, undefined, ENERGY_STEP);
  }
  return { track: pilot.points, end: { ...s }, sec: s.k * PILOT_DT };
}

/**
 * From the pattern downwind abeam the threshold (`from`, flyOutbound's end) back to the initial and on to the break point,
 * by the 90-45 (TR-176): the pattern downwind held, then at the outer bank the 90 onto the square leg (named 'initial',
 * route point 10), the 45 onto the 45° leg (route point 11) and the 45 onto the centreline, each turn started where it
 * rolls out on its line (outerTurns); the initial held at the outer speed (route point 5 from where it is settled on the
 * centreline) to the break point `breakAlong`. Returns { track, end, sec }.
 * BUG-09 (the owner's ruling): do not wait for `turns.rolledOut(now.line)` before starting the next turn when wind
 * carries the turn to the next line's lead point, and allow up to min(60°, stallBankDeg) bank turning onto initial
 * (SMM 4.14 para 33) while keeping outerTurnBankDeg (45°) as normal target.
 */
function flyToInitial(points, centre, breakAlong, lines, wind, k, from) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const pilot = makePilot({ x: from.x, y: from.y, alt: from.alt, ias: from.ias, hdg: from.hdg, bank: from.bank, rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0, climb: from.climb ?? from.climbFtps ?? 0, src: from.src, phase: from.phase, perf: k.perf }, wind);
  const { s } = pilot;
  s.tag = from.tag;
  pilot.record();
  const turns = outerTurns(pilot, k);
  // The legs in turn: each line, the side it is joined from (a point before it) and the route point its turn starts.
  const legs = [
    { line: lines.square, src: ASTRA_POINT.ninetyToInitial },
    { line: lines.leg45, src: ASTRA_POINT.fortyFiveToInitial, nearSide: points[ASTRA_POINT.ninetyToInitial] },
    { line: centre, src: null, nearSide: from },
  ];
  let stage = 'downwind', leg = -1;
  for (let n = 0; n < MAX_STEPS; n++) {
    const { climb, accel } = powerClimb(pilot, k.outerKias, k.patternAltFt);
    let bank;
    if (stage === 'downwind') {
      bank = turns.onto(lines.downwind);
      // TR-283: if a squeezed 90-45 corner brings the 135 deg lead for leg45 before the 90 deg lead for square,
      // blend directly into a single continuous left arc onto leg45 rather than overshooting and S-turning right.
      if (turns.ready(lines.leg45)) { stage = 'legs'; leg = 1; pilot.mark({ src: legs[1].src, phase: 'initial', tag: 'to_initial' }); }
      else if (turns.ready(lines.square)) { stage = 'legs'; leg = 0; pilot.mark({ src: legs[0].src, phase: 'initial', tag: 'to_initial' }); }
    } else if (stage === 'legs') {
      const now = legs[leg], next = legs[leg + 1];
      bank = turns.onto(now.line, now.line === centre);
      if (!next) {
        if (turns.onLine(centre)) { stage = 'initial'; pilot.mark({ src: ASTRA_POINT.initial, tag: 'initial' }); }
      } else if (turns.ready(next.line) || turns.past(next.line, next.nearSide)) {
        leg++;
        if (next.src !== null) pilot.mark({ src: next.src });
      }
    } else {
      bank = turns.onto(centre, true);
      const prevAlong = legOffsetsFt(th, dep, s).alongFt;
      if (prevAlong >= breakAlong) break;
      const prevEnd = { x: s.x, y: s.y, alt: s.alt, ias: s.ias, hdg: s.hdg, bank: s.bank, rollRate: s.rollRate, rollAccel: s.rollAccel };
      pilot.step(bank, climb, accel);
      const nextAlong = legOffsetsFt(th, dep, s).alongFt;
      if (nextAlong >= breakAlong) {
        if (nextAlong > prevAlong) {
          const frac = Math.max(0, Math.min(1, (breakAlong - prevAlong) / (nextAlong - prevAlong)));
          for (const key of ['x', 'y', 'alt', 'ias', 'bank', 'rollRate', 'rollAccel']) {
            s[key] = prevEnd[key] + (s[key] - prevEnd[key]) * frac;
          }
          s.hdg = wrapDeg360(prevEnd.hdg + wrapDeg180(s.hdg - prevEnd.hdg) * frac);
          // Drop any recorded overshoot past breakAlong so stitching toInitial + inner never backtracks.
          while (pilot.points.length && legOffsetsFt(th, dep, pilot.points.at(-1)).alongFt >= breakAlong - 0.5) {
            pilot.points.pop();
          }
        }
        break;
      }
      continue;
    }
    pilot.step(bank, climb, accel);
  }
  return { track: pilot.points, end: { ...s }, sec: s.k * PILOT_DT };
}

/**
 * The shallowest final-turn bank the solve gives, degrees: a guard so a very wide circuit downwind still turns onto
 * final (an engineering choice; the starting design needs about 15° at the widest, its circuit downwind in a 15 kt wind
 * from the far side).
 */
const FINAL_TURN_LEAST_BANK_DEG = 5;
/** A flagged leg's needed bank beyond its most by less than this, degrees, is not flagged: the solve's own noise (an engineering choice). */
const TIGHT_BY_DEG = 0.5;
const round1 = (v) => Math.round(v * 10) / 10;

// The steepest bank the aircraft can hold at a speed is envelope.js stallBankDeg: the line the envelope gate holds every
// roll inside, with no margin, the most it physically can (TR-171; the Grob's performance set has no stick-shaker
// margin). The G limit is a published limit, flagged, never a wall, so it is not part of this.

/**
 * The final turn, solved from the geometry (TR-169, TR-174, TR-179): where the perch is and the bank that turns from
 * it onto the 3° path at the window `win`. `flyTry(perch, numbers, lastTry)` flies one try from the break (flyInner's
 * answer, with its 'break_rollout' point) with the final turn at numbers.finalTurnBankDeg.
 *   - The perch is on the circuit downwind: as far out as the try before's break rolled out (the downwind lies wherever
 *     the 45° break rolls out, TR-174; the first try starts at the route's perch point), and the aircraft heads straight
 *     for it after the break (numbers.downwindLine false, the CT-156's way). Along the runway it moves with the wind.
 *   - The search is the CT-156's (circuit.js findPerch), unchanged: its point is where the perch would be if the turn
 *     were flown at the bank the design aims for (numbers.finalTurnBankDeg, about 30°, TR-174), and it moves that point
 *     by the miss at the window. Its distance along the runway is the perch's. Where its distance out differs from the
 *     circuit downwind's, the turn is that many feet wider (or tighter) than the aimed turn through the air: diameter =
 *     the aimed turn's + (downwind's distance out − the point's), and the bank is the one for that diameter at the final
 *     turn's true airspeed (radius = TAS² ÷ (g tan bank), core flight-math.js). "Adjusted as required" (TR-174).
 *   - The bank is held to the stall line at the final turn's speed (stallBankDeg): the design's, or slower where the try
 *     before reached the perch slower (a design whose break leaves it under that speed: flyInner never speeds it up
 *     again). A turn that needs more is flown at the stall line, rolls out past the centreline and rejoins it on final
 *     (circuit.js flyFinal), and the turn is listed as too tight (TR-171) with the bank it needed: the bank for the
 *     diameter that would have rolled out on the window, from the best try's miss across the centreline (an estimate in
 *     wind: it scales the turn through the air).
 * Returns { perch, numbers, inner, missFt, tight }: the perch and the numbers with the solved bank (finalTurnBankDeg) for
 * every other path to fly, the best try, its miss at the window (ft), and the too-tight entry for `tightLegs` or null.
 * Also flies the Harvard's set circuit downwind (harvard-design.js, TR-213, map ticket 44): with `k.circuitDownwindOutFt`
 * the circuit downwind is that far out on the pattern's side, fixed (no priming try, never moved by the break's
 * roll-out), the break rolling out on it (k.downwindLine); the route's perch point is `k.src.perch` (Pattern 1's 11, the
 * Grob's ASTRA_POINT.perch).
 */
export function solveFinalTurn(points, win, k, flyTry) {
  if (k.finalTurnRule === FINAL_TURN_SET) return setFinalTurn(points, win, k, flyTry);
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const len = Math.hypot(dep.x - th.x, dep.y - th.y);
  const ux = (dep.x - th.x) / len, uy = (dep.y - th.y) / len;
  const at = (alongFt, crossFt) => ({ x: th.x + ux * alongFt + uy * crossFt, y: th.y + uy * alongFt - ux * crossFt }); // legOffsetsFt's frame
  const v = ktToFtps(iasToTasKt(k.finalTurnKias, k.patternAltFt));
  const aimedFt = 2 * turnRadiusFromBankFt(v, k.finalTurnBankDeg);
  const bankForDiameter = (ft) => (ft > 0 ? bankDegFromTurnRate(v, 2 * v / ft) : 90);
  let turnKias = k.finalTurnKias; // the speed round the final turn: the design's, or the try before's at the perch if slower
  const start0 = points[k.src?.perch ?? ASTRA_POINT.perch];
  let downwindCross = legOffsetsFt(th, dep, start0).crossFt; // the circuit downwind's offset, from the try before's break
  const side = Math.sign(downwindCross) || 1; // the pattern's side of the centreline
  const fixed = Number.isFinite(k.circuitDownwindOutFt); // the Harvard's set circuit downwind (TR-213)
  if (fixed) downwindCross = side * k.circuitDownwindOutFt;
  // One priming try from the route's perch point, to learn where this design's break rolls out in this wind, so the
  // search's first try already has its perch on the circuit downwind. Without it, a design whose break rolls out far
  // from the route's point (a 60° break, 2,600 ft out, against the point's 4,200) can keep that first try, its perch
  // off the line and its final turn judged against the wrong downwind, as the search's best (seen with a 70 KIAS final
  // turn in 15 kt: the perch 1,600 ft outside the break's roll-out, an 800 ft miss, no too-tight flag).
  const primed = fixed ? null : flyTry(start0, k, null).track.find((q) => q.tag === 'break_rollout');
  if (primed) downwindCross = legOffsetsFt(th, dep, primed).crossFt;
  const start = at(legOffsetsFt(th, dep, start0).alongFt, downwindCross);
  const { inner, missFt } = findPerch(start, win, (point, last) => {
    const o = legOffsetsFt(th, dep, point);
    const wantDeg = bankForDiameter(aimedFt + (downwindCross - o.crossFt) * side);
    const mostDeg = stallBankDeg(turnKias, k.perf);
    const numbers = { ...k, finalTurnBankDeg: Math.max(FINAL_TURN_LEAST_BANK_DEG, Math.min(wantDeg, mostDeg)) };
    const perch = at(o.alongFt, downwindCross);
    const tried = Object.assign(flyTry(perch, numbers, last), { perch, numbers, wantDeg, mostDeg, turnKias });
    const rollout = tried.track.find((q) => q.tag === 'break_rollout');
    if (rollout && !fixed) downwindCross = legOffsetsFt(th, dep, rollout).crossFt;
    turnKias = Math.min(k.finalTurnKias, tried.track.find((q) => q.tag === 'perch')?.kt ?? k.finalTurnKias);
    return tried;
  });
  let tight = null;
  const { mostDeg } = inner;
  if (inner.wantDeg > mostDeg) {
    // The diameter that would have rolled out on the window: the flown turn's, less how far it went past it across.
    const pastFt = (legOffsetsFt(th, dep, win).crossFt - legOffsetsFt(th, dep, inner.rollout).crossFt) * side;
    const neededDeg = bankForDiameter(2 * turnRadiusFromBankFt(v, inner.numbers.finalTurnBankDeg) - pastFt);
    if (neededDeg > mostDeg + TIGHT_BY_DEG) tight = { leg: 'final_turn', phases: ['final_turn'], words: 'final turn', neededBankDeg: round1(neededDeg), mostBankDeg: round1(mostDeg), kias: round1(inner.turnKias) };
  }
  return { perch: inner.perch, numbers: Object.freeze(inner.numbers), inner, missFt, tight };
}

/**
 * The final turn the Harvard's way (the co-author's decision, TR-200, the owner told; ticket 43): a set bank
 * (numbers.finalTurnBankDeg, 30° in the starting design, TR-174's aim) at the final turn's speed, from the perch the
 * shared search finds (circuit.js findPerch, as Pattern 1's buildCircuit calls it, from the route's perch point) so that
 * turn, flown in the day's wind, rolls out on the 3° path at the window `win`. After the break the Grob heads straight
 * for the perch (numbers.downwindLine false, circuit.js flyInner: the break rolls out aiming at it and the downwind flies
 * at it, the CT-156's way), so the leg from the roll-out angles in or out with the wind: there is no fixed circuit
 * downwind. Where no perch rolls out at the window (a strong wind from the pattern's side), findPerch's best try is flown
 * and its miss is the build's missFt ("[MISSES WINDOW]" past 100 ft, TR-190). A set bank past the stall line at the final
 * turn's speed is flown at the stall line (the envelope gate) and listed as too tight (TR-171), as the other set turns
 * are (tightSetTurns). Same shape as solveFinalTurn's answer: { perch, numbers, inner, missFt, tight }.
 */
function setFinalTurn(points, win, k, flyTry) {
  const { perch, inner, missFt } = findPerch(points[ASTRA_POINT.perch], win, (tryPerch, last) => flyTry(tryPerch, k, last));
  const kias = Math.min(k.finalTurnKias, inner.track.find((q) => q.tag === 'perch')?.kt ?? k.finalTurnKias);
  const mostDeg = stallBankDeg(kias, k.perf);
  const tight = k.finalTurnBankDeg > mostDeg + TIGHT_BY_DEG
    ? { leg: 'final_turn', phases: ['final_turn'], words: 'final turn', neededBankDeg: round1(k.finalTurnBankDeg), mostBankDeg: round1(mostDeg), kias: round1(kias) }
    : null;
  return { perch, numbers: Object.freeze({ ...k }), inner, missFt, tight };
}

/**
 * The turns flown at a set bank (the break, TR-174; the lap's turns, TR-164 and TR-179; the climbing turn of a route
 * without the lap, TR-155) that the stall line at their speed cannot hold (TR-171): each is flown at the stall line instead (the envelope
 * gate, envelope.js gateRoll), turns wider than planned and rejoins its line. The break's speed is taken at its slowest,
 * its roll-out (circuit.js breakKias). Returns `tightLegs` entries (none for the starting design).
 */
function tightSetTurns(k, withLap, crosswindKias = k.outerKias) {
  const turns = [
    { leg: 'break', phases: ['break'], words: 'break', bankDeg: k.breakBankDeg, kias: breakKias(180, k.patternKias) },
    ...(withLap ? [{ leg: 'lap_turns', phases: ['crosswind', 'initial'], words: 'the lap\'s turns (crosswind, onto the pattern downwind and back to the initial)', bankDeg: k.outerTurnBankDeg, kias: k.outerKias }] : []),
    // The ground-point rule (TR-187) can start the crosswind turn before the pattern speed, still climbing: that turn is
    // checked at the speed the lap really had there (`crosswindKias`, from the built track), not the pattern speed.
    ...(withLap && crosswindKias < k.outerKias - 0.5 ? [{ leg: 'crosswind_turn', phases: ['crosswind'], words: 'crosswind turn (at the ground point, before the pattern speed)', bankDeg: k.outerTurnBankDeg, kias: crosswindKias }] : []),
    // The climbing turn onto the circuit downwind is flown only by a route without the lap (saved before V2.490): its lap
    // and its go-around. With the lap the go-around climbs straight ahead onto it (TR-186 (18); map ticket 13).
    ...(withLap ? [] : [{ leg: 'climbing_turn', phases: ['crosswind', 'go_around'], words: 'climbing turn onto the circuit downwind', bankDeg: k.climbingTurnBankDeg, kias: k.climbingTurnKias }]),
  ];
  const out = [];
  for (const t of turns) {
    const mostDeg = stallBankDeg(t.kias, k.perf);
    if (t.bankDeg > mostDeg + TIGHT_BY_DEG) out.push({ leg: t.leg, phases: t.phases, words: t.words, neededBankDeg: round1(t.bankDeg), mostBankDeg: round1(mostDeg), kias: round1(t.kias) });
  }
  return out;
}

/**
 * Builds the Astra's pattern for a wind. `points` are the Astra route's points (ASTRA_POINT); `numbers` the pattern's
 * numbers (the starting design's unless given, astra-design.js). Returns { track, downwindJoin, fromInitial, perch,
 * breakAlongFt, missFt, lapSec, fromInitialSec }:
 *  - track: the lap after a touch-and-go with the 90-45 back to the initial (the route's flown path, and the line drawn),
 *    from touchdown to touchdown;
 *  - downwindJoin: { alongFt, kias }, where a later break hands over to the lap (buildAstraLaterBreak): on the circuit
 *    downwind ASTRA_DOWNWIND_JOIN_PAST_ROLLOUT_FT past the lap's break roll-out (ft past the threshold), and the lap's
 *    speed there;
 *  - fromInitial: the overhead from the initial point to touchdown;
 * each path [{ x, y, alt, kt, g, bankDeg, src, phase, headingDeg, tag }]; the perch the search found, where the break
 * starts (ft past the threshold), how far the lap's final turn rolled out from the window (ft), and the seconds each path
 * takes; and what the geometry gave (resultsOf): finalTurnBankDeg, circuitDownwindOutFt, windowMissFt, numbers (with the
 * solved bank) and tightLegs (TR-171). A route with only the inner pattern's points (fewer than ASTRA_OUTER_POINTS) gets
 * the V2.487 lap and no downwindJoin.
 */
export function buildAstraCircuit(points, windFromDeg = 360, windKt = 0, numbers = ASTRA_START_NUMBERS) {
  const k = numbers;
  const wind = { windFromDeg, windKt };
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd], win = points[ASTRA_POINT.window];
  const centre = lineOf(th, dep);
  const headwindKt = windKt * Math.cos((windFromDeg - centre.trackDeg) * Math.PI / 180);
  const breakAlong = breakPointAlongFt(headwindKt, Math.hypot(dep.x - th.x, dep.y - th.y), k);
  const initial = flyInitial(points, centre, breakAlong, wind, k);
  if (points.length < ASTRA_OUTER_POINTS) return buildInnerLap(points, centre, breakAlong, initial, wind, k);

  // The lap, flown once to the pattern downwind abeam the threshold, then back by the 90-45 to the initial and the break.
  const lines = outerLines(points, k);
  let outbound = flyOutbound(points, centre, lines, wind, k);
  let back = flyToInitial(points, centre, breakAlong, lines, wind, k, outbound.end);
  // The perch and the final turn's bank, solved on the lap's break; the overhead's break flies to the same perch and turns
  // final at the same bank.
  let solved = solveFinalTurn(points, win, k, (tryPerch, kk, last) => flyInner(points, centre, breakAlong, tryPerch, wind, last?.finalTurnFt, back.end, { numbers: kk, window: win }));
  const actualTd = solved.inner.track.at(-1);
  if (actualTd && outbound.track[0] && Math.hypot(actualTd.x - outbound.track[0].x, actualTd.y - outbound.track[0].y) > 0.5) {
    const prevEnd = back.end;
    outbound = flyOutbound(points, centre, lines, wind, k, { x: actualTd.x, y: actualTd.y, ias: actualTd.kt });
    back = flyToInitial(points, centre, breakAlong, lines, wind, k, outbound.end);
    if (Math.hypot(back.end.x - prevEnd.x, back.end.y - prevEnd.y) > 1.5) {
      solved = solveFinalTurn(points, win, k, (tryPerch, kk, last) => flyInner(points, centre, breakAlong, tryPerch, wind, last?.finalTurnFt, back.end, { numbers: kk, window: win }));
      const td2 = solved.inner.track.at(-1);
      if (td2 && outbound.track[0] && Math.hypot(td2.x - outbound.track[0].x, td2.y - outbound.track[0].y) > 0.5) {
        outbound = flyOutbound(points, centre, lines, wind, k, { x: td2.x, y: td2.y, ias: td2.kt });
        back = flyToInitial(points, centre, breakAlong, lines, wind, k, outbound.end);
      }
    }
  }
  const { perch, inner: lap, missFt, numbers: flown } = solved;
  const overhead = flyInner(points, centre, breakAlong, perch, wind, lap.finalTurnFt, initial.end, { numbers: flown, window: win });

  const track = joined(joined(outbound.track, back.track), lap.track);
  // Where a later break hands over to the lap (buildAstraLaterBreak): on the circuit downwind,
  // ASTRA_DOWNWIND_JOIN_PAST_ROLLOUT_FT past the lap's own break roll-out, at the lap's speed there.
  const rolloutIndex = track.findIndex((q) => q.tag === 'break_rollout');
  let downwindJoin = null;
  if (rolloutIndex >= 0) {
    const alongFt = legOffsetsFt(th, dep, track[rolloutIndex]).alongFt - ASTRA_DOWNWIND_JOIN_PAST_ROLLOUT_FT;
    const at = track.find((q, i) => i > rolloutIndex && legOffsetsFt(th, dep, q).alongFt <= alongFt) ?? track[rolloutIndex];
    downwindJoin = { alongFt, kias: at.kt };
  }
  return {
    track,
    downwindJoin,
    fromInitial: joined(initial.track, overhead.track),
    perch,
    breakAlongFt: breakAlong,
    missFt,
    lapSec: outbound.sec + back.sec + lap.endSec,
    fromInitialSec: initial.sec + overhead.endSec,
    ...resultsOf(points, perch, flown, solved.tight, true, missFt, track.find((q) => q.tag === 'crosswind')?.kt ?? k.outerKias),
  };
}

/**
 * What the geometry gave, for the map, the tag and the editor's read-only results (TR-171, TR-187): `finalTurnBankDeg`,
 * the final turn's solved bank; `circuitDownwindOutFt`, how far out the perch is (the circuit downwind, where the 45°
 * break rolls out, TR-174); `numbers`, the pattern's numbers with that bank, for the spacing extension
 * (buildAstraExtendedDownwind); `tightLegs`, each turn too tight to fly at its speed (TR-171) as { leg, phases, words,
 * neededBankDeg, mostBankDeg, kias }: which leg (and the path phases it is flown in), the bank it needed and the most
 * the aircraft could fly there (its stall line). Empty for the starting design. `windowMissFt`, how far the lap's
 * final turn still rolled out from the window (a few feet unless the turn could not be made).
 */
function resultsOf(points, perch, flown, finalTight, withLap, missFt = 0, crosswindKias = flown.outerKias) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  return {
    finalTurnBankDeg: round1(flown.finalTurnBankDeg),
    circuitDownwindOutFt: Math.round(Math.abs(legOffsetsFt(th, dep, perch).crossFt)),
    // How far the solved final turn's roll-out still missed the window, ft: a few feet when the solve converged; large
    // when it could not be made at all (the bank at its 5° floor in a wind that carries the turn away, or the search
    // not settling), where nothing else says so (a too-tight turn is in tightLegs). For the map, the tag and the editor.
    windowMissFt: Math.round(missFt),
    numbers: flown,
    tightLegs: Object.freeze([...tightSetTurns(flown, withLap, crosswindKias), ...(finalTight ? [finalTight] : [])].map(Object.freeze)),
  };
}

/**
 * The V2.487 lap, for a route with only the inner pattern's points (a setup saved before V2.490): the climb-out and 30°
 * climbing turn onto the circuit downwind, the line through the perch (flyClimbOut), downwind, final turn and final; and
 * the overhead. The lap has no break, so the perch and the final turn's bank are solved on the overhead (solveFinalTurn),
 * whose break sets the circuit downwind (TR-174), and the lap flies to the same perch at the same bank. Returns
 * buildAstraCircuit's answer without downwindJoin; `missFt` (and `windowMissFt`) is the worse of the overhead's and the
 * lap's own roll-out miss at the window ("[MISSES WINDOW]" past 100 ft, TR-190). The lap reaches the downwind at its
 * climbing-turn speed (climbingTurnKias, 90 KIAS est.) and speeds up to the overhead's finalTurnKias (100 KIAS) by the
 * perch, the speed the perch was solved at (issue log G-47 / G-49; TR-203). It can still miss: the overhead reaches the
 * perch still closing on its downwind line, the lap settled on it.
 * `windowMissByPath` { overhead, lap } gives each path's own miss (ft), only on this lap, for the screen's words.
 */
function buildInnerLap(points, centre, breakAlong, initial, wind, k) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd], win = points[ASTRA_POINT.window];
  const solved = solveFinalTurn(points, win, k, (tryPerch, kk, last) => flyInner(points, centre, breakAlong, tryPerch, wind, last?.finalTurnFt, initial.end, { numbers: kk, window: win }));
  const { perch, inner: overhead, missFt, numbers: flown } = solved;
  // The lap: climb-out and climbing turn onto the line through the perch, downwind, final turn and final.
  let climb = flyClimbOut(points, centre, downwindLineThrough(perch, th, dep), wind, flown);
  let lap = flyInner(points, centre, 0, perch, wind, overhead.finalTurnFt, climb.end, { startStage: 'downwind', numbers: flown, window: win, speedUpOnDownwind: true });
  const actualTd = lap.track.at(-1);
  if (actualTd && climb.track[0] && Math.hypot(actualTd.x - climb.track[0].x, actualTd.y - climb.track[0].y) > 1.5) {
    climb = flyClimbOut(points, centre, downwindLineThrough(perch, th, dep), wind, flown, null, { x: actualTd.x, y: actualTd.y, ias: actualTd.kt });
    lap = flyInner(points, centre, 0, perch, wind, overhead.finalTurnFt, climb.end, { startStage: 'downwind', numbers: flown, window: win, speedUpOnDownwind: true });
  }
  const track = joined(climb.track, lap.track);
  // The lap's own miss, measured as the search measures the overhead's (from where its final turn rolled out to the
  // window), for the map and tag (G-49).
  const lapMissFt = Math.hypot(win.x - lap.rollout.x, win.y - lap.rollout.y);
  const shownMissFt = Math.max(missFt, lapMissFt);
  return {
    track,
    fromInitial: joined(initial.track, overhead.track),
    perch,
    breakAlongFt: breakAlong,
    missFt: shownMissFt,
    lapSec: climb.sec + lap.endSec,
    fromInitialSec: initial.sec + overhead.endSec,
    ...resultsOf(points, perch, flown, solved.tight, false, shownMissFt),
    // Each path's own miss, ft, so the screen can say which one missed (scene.js designNotesOf; the reviewer, G-49).
    windowMissByPath: Object.freeze({ overhead: Math.round(missFt), lap: Math.round(lapMissFt) }),
  };
}

/** What each phase of a built path is called, for the message when a design never reaches the runway. */
const LEG_WORDS = Object.freeze({
  climb: 'climb-out and upwind', crosswind: 'crosswind', outer_downwind: 'pattern downwind', initial: 'way back to the initial',
  break: 'break', downwind: 'circuit downwind', final_turn: 'final turn', final: 'final', go_around: 'go-around',
});

/**
 * True when a built path ends on the runway: its last point between the threshold and the departure end, within half the
 * runway's width of the centreline (cymj-runways.js), and down at the runway's height (within the flare's 15 ft). Every
 * path of the starting design ends at the touchdown point, about 600 ft past the threshold on the centreline, in calm air
 * and up to 35 kt from every direction tried (map ticket 06, run without the screen).
 */
function endsOnRunway(path, points, runway) {
  const end = path?.[path.length - 1];
  if (!end) return false;
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const { alongFt, crossFt } = legOffsetsFt(th, dep, end);
  return alongFt >= 0 && alongFt <= Math.hypot(dep.x - th.x, dep.y - th.y) && Math.abs(crossFt) <= (RUNWAY_WIDTH_FT[runway] ?? 150) / 2
    && end.alt <= THRESHOLD_DATA_ELEV_FT + FLARE_FROM_FT;
}

/**
 * The Astra route's flown pattern for a wind (route.js FLOWN_BUILDERS): buildAstraCircuit with the route's design, its
 * points and numbers (astra-design.js astraFor). When data fails (grob-pattern-plan.md; TR-R39): a design the builder
 * cannot fly, because the design check found a problem, the build failed, or a path never reaches the runway, returns
 * { problem } (in words, naming the path and the leg it stops in) and no path, so the route is drawn and flown as a
 * damaged route is (route.js) and the sim keeps running. Otherwise buildAstraCircuit's answer, unchanged.
 */
export function buildAstraRoute(route, windFromDeg = 360, windKt = 0) {
  const design = astraFor(route);
  if (design.problem) return { problem: design.problem };
  let built;
  try {
    built = buildAstraCircuit(design.points, windFromDeg, windKt, design.numbers);
  } catch (err) {
    return { problem: `The Grob's pattern could not be built (${String(err?.message ?? err).slice(0, 120)}), so the Grob route is not offered.` };
  }
  for (const [name, path] of [['lap', built.track], ['overhead from the initial', built.fromInitial]]) {
    if (path === undefined || endsOnRunway(path, design.points, design.values.runway)) continue;
    // A lap whose way back never settled on the initial (flyToInitial ran out of steps on its legs) carries on through
    // a break and a final flown from wherever it ended, so the last leg's name would mislead: say where it really stuck.
    const stuck = name === 'lap' && design.points.length >= ASTRA_OUTER_POINTS && !path.some((q) => q.tag === 'initial');
    const leg = stuck ? 'way back to the initial, never settling on it' : LEG_WORDS[path?.[path.length - 1]?.phase] ?? 'pattern';
    return { problem: `The Grob's ${name}, as designed, never reaches the runway (it stops in its ${leg}), so the Grob route is not offered.` };
  }
  // A lap that first settles on its initial only past the threshold flies no initial at all (a 45 joined too close to the
  // square leg): not offered either, in words (the review of map ticket 21).
  const settled = design.points.length >= ASTRA_OUTER_POINTS ? built.track?.find((q) => q.tag === 'initial') : null;
  if (settled && legOffsetsFt(design.points[ASTRA_POINT.threshold], design.points[ASTRA_POINT.departureEnd], settled).alongFt >= 0) {
    return { problem: 'The Grob\'s lap, as designed, settles on its initial only past the threshold, so it flies no initial; the Grob route is not offered.' };
  }
  return built;
}

/**
 * Where the lap (buildAstraCircuit `track`) rolls out of its 90 onto the square leg (TR-176): the first point of the 90
 * (route point 10, tagged 'to_initial') wings level again (within 5°, an engineering choice) after its turn, or, should
 * the 90 run straight into the 45, where the 45 starts (route point 11). Null when the lap has no 90 (a route with only
 * the inner pattern's points). The Grob's breakout rejoins the lap here (TR-182; sim.js startAstraBreakout).
 */
export function squareLegJoinOf(track) {
  const start = track?.findIndex((q) => q.tag === 'to_initial') ?? -1;
  if (start < 0) return null;
  let turned = false, last = null;
  for (let i = start; i < track.length && track[i].src === ASTRA_POINT.ninetyToInitial; i++) {
    const bank = Math.abs(track[i].bankDeg ?? 0);
    if (bank > 20) turned = true;
    else if (turned && bank <= 5) return track[i];
    last = track[i];
  }
  const fortyFive = track.find((q, i) => i > start && q.src === ASTRA_POINT.fortyFiveToInitial);
  return fortyFive ?? last;
}

/**
 * The Grob's go-around from an aircraft's state `from` = { x, y, alt, kias, headingDeg, bankDeg } (the owner's ruling on
 * the team's answer, TR-186 (18); map ticket 13): straight ahead to 3,000 ft, then round the lap and back by the
 * straight-in or the OHB, whichever it is flying (flyGoAroundAhead: full power at the climb speed along the runway to
 * pattern height, ending on the extended centreline past the departure end, where the lap's upwind carries on: sim.js
 * goAroundEnded). With `sideFt` (sim.js startGoAround's move-over, TR-186 (28)) the climb is flown that far to the right of
 * the centreline, between the runways, and comes back onto it past the departure end. A route with only the inner
 * pattern's seven points (saved before V2.490: no lap) keeps that pattern's go-around, the climb-out and the 30° climbing
 * turn onto the downwind line through today's perch (`perch`, buildAstraCircuit's; flyClimbOut; TR-158), where its route
 * carries on. (Until map ticket 13 the go-around with a lap made that climbing turn too, held the circuit downwind and
 * joined the lap past the break's roll-out; ticket 34's question was about that turn.) `points` are the Astra route's.
 * Returns the path [{ x, y, alt, kt, g, bankDeg, src, phase, headingDeg, tag }].
 */
export function buildAstraGoAround(points, from, windFromDeg, windKt, perch, numbers = ASTRA_START_NUMBERS, sideFt = 0, opts = undefined) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const wind = { windFromDeg, windKt };
  if (points.length >= ASTRA_OUTER_POINTS) return flyGoAroundAhead(points, lineOf(th, dep), wind, numbers, from, sideFt, opts).track;
  return flyClimbOut(points, lineOf(th, dep), downwindLineThrough(perch, th, dep), wind, numbers, from).track;
}

/** Q1 (the owner's ruling): Grob Low Approach — levels at 2,100 ft / 100 KIAS (est.) to departure end, then climbs out onto outer downwind. */
export function buildAstraLowApproach(points, from, windFromDeg, windKt, perch, numbers = ASTRA_START_NUMBERS, { sideFt = 0, levelAltFt = 2100, holdKias = 100, holdOffsetUntilAlongFt = null, phase = null } = {}) {
  return buildAstraGoAround(points, from, windFromDeg, windKt, perch, numbers, sideFt, { levelAltFt, holdKias, holdOffsetUntilAlongFt, phase });
}

/** Q1 (the owner's ruling): Grob Move-Over — offsets to sideFt (+897 ft right toward 29R or -897 ft left of left) at 2,100 ft / 100 KIAS (est.) to departure end, then climbs out onto outer downwind. */
export function buildAstraMoveOver(points, from, windFromDeg, windKt, perch, numbers = ASTRA_START_NUMBERS, { sideFt = 0, levelAltFt = 2100, holdKias = 100, holdOffsetUntilAlongFt = null, phase = null } = {}) {
  return buildAstraGoAround(points, from, windFromDeg, windKt, perch, numbers, sideFt, { levelAltFt, holdKias, holdOffsetUntilAlongFt, phase });
}

/**
 * The Grob's fly-through from initial / break (BUG-01, 
 * the owner's ruling):
 * holds the 29L centreline at max(patternAltFt, from.alt) (>= 3,000 ft, never descending) and outerKias (180 KIAS) to the
 * departure end, immediately executes a 90° left turn maintaining altitude onto crosswind, and ends settled on PAT_ASTRA's
 * outer downwind (`outer_downwind`).
 */
export function buildAstraFlyThrough(points, from, windFromDeg, windKt, numbers = ASTRA_START_NUMBERS) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const centre = lineOf(th, dep);
  const wind = { windFromDeg, windKt };
  if (points.length < ASTRA_OUTER_POINTS) {
    return flyClimbOut(points, centre, downwindLineThrough(points[ASTRA_POINT.perch], th, dep), wind, numbers, from).track;
  }
  const k = numbers;
  const runwayFt = Math.hypot(dep.x - th.x, dep.y - th.y);
  const lines = outerLines(points, k);
  const crosswindTrack = wrapDeg360(centre.trackDeg - 90);
  const targetAltFt = Math.max(k.patternAltFt, from.alt);
  const pilot = makePilot({
    x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0,
    rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0,
    climbFtps: from.climbFtps ?? from.climb ?? 0,
    src: ASTRA_POINT.initial, phase: 'go_around', perf: k.perf,
  }, wind);
  const { s } = pilot;
  s.tag = 'fly_through';
  pilot.record();
  const turns = outerTurns(pilot, k);
  let stage = 'straight';
  for (let n = 0; n < MAX_STEPS; n++) {
    const along = legOffsetsFt(th, dep, s).alongFt;
    const g = gFromBankDeg(s.bank);
    const v = ktToFtps(pilot.tasKt());
    const maxClimb = Math.max(0, (k.perf?.excessThrustPerWeight ? dayExcessThrust(s.ias, s.alt, g, k.perf) : 0)) * v;
    const climb = Math.max(-5, Math.min(maxClimb, (targetAltFt - s.alt) / LEVEL_OFF_SEC));
    const toTarget = (ktToFtps(iasToTasKt(k.outerKias, s.alt)) - v) / PILOT_DT;
    const accel = Math.max(idleDecel(s.ias, s.alt, g, k.perf), Math.min(accelFor(s.ias, s.alt, g, Math.max(0, climb), k.perf), toTarget));
    let bank;
    if (stage === 'straight') {
      const holdR = Math.abs(legOffsetsFt(centre.a, centre.b, s).crossFt) > 100 ? 1200 : HOLD_RADIUS_FT;
      bank = bankFor(pilot.headingFor(trackForLine(centre, s, holdR)), s, 30);
      if (along >= runwayFt) {
        stage = 'crosswind';
        pilot.mark({ src: ASTRA_POINT.crosswind, phase: 'crosswind', tag: 'crosswind' });
      }
    } else if (stage === 'crosswind') {
      bank = bankFor(pilot.headingFor(crosswindTrack), s, k.outerTurnBankDeg, 'left');
      if (turns.ready(lines.downwind)) stage = 'downwindTurn';
    } else if (stage === 'downwindTurn') {
      bank = turns.onto(lines.downwind);
      // TR-241: mark outer_downwind immediately on settling, and hold handoff until alongFt >= 0 on downwind (no diagonal cutback).
      if (turns.onLine(lines.downwind)) {
        pilot.mark({ src: ASTRA_POINT.outerDownwind, phase: 'outer_downwind', tag: 'outer_downwind' });
        stage = 'downwind';
        if (legOffsetsFt(lines.downwind.a, lines.downwind.b, s).alongFt >= 0 || turns.ready(lines.square)) break;
      } else if (turns.ready(lines.square)) {
        pilot.mark({ src: ASTRA_POINT.outerDownwind, phase: 'outer_downwind', tag: 'outer_downwind' });
        break;
      }
    } else {
      bank = turns.onto(lines.downwind);
      if (legOffsetsFt(lines.downwind.a, lines.downwind.b, s).alongFt >= 0 || turns.ready(lines.square)) break;
    }
    pilot.step(bank, climb, accel);
  }
  pilot.record();
  return pilot.points;
}

/**
 * Breaking later for spacing (the owner's ruling on the team's answer, TR-186 (26, 27): a 2,000 ft spacing target on the
 * initial, the downwind and final, met by breaking later and perching later as needed; map ticket 13). From an aircraft's
 * state `from` = { x, y, alt, kias, headingDeg, bankDeg } on its initial, the Grob flies on along the initial at its
 * initial speed to `breakAlongFt` past the threshold (flyInitial; later than its lap's break, sim.js decides how much),
 * then the lap's own break, at its set bank on the break curve, heading for today's perch (`perch`, buildAstraCircuit's;
 * circuit.js flyInner with the build's numbers, `numbers`, so the same speeds and solved final-turn bank). The path stops
 * on the circuit downwind once it is ASTRA_JOIN_POINTS path points past its own roll-out and past `joinAlongFt` (the
 * build's downwindJoin, just past where the lap's own break rolls out), where it joins the lap again (sim.js), so the
 * spacing on final (perching later, the extension) still works from its circuit downwind; failing that (BUG-25: ported
 * from circuit.js buildLaterBreak) it joins halfway along downwind before the perch, else flies on to the threshold.
 * With `sideFt` (sim.js startAstraMoveOverBreak: TR-209) the initial is flown that far to the right of the centreline,
 * toward 29R, between the runways (evade.js EVADE.moveOverFt), and the break starts from there at `breakAlongFt`.
 * Returns the path [{ x, y, alt, kt, g, bankDeg, src, phase, headingDeg, tag }].
 */
export function buildAstraLaterBreak(points, from, windFromDeg, windKt, perch, breakAlongFt, numbers = ASTRA_START_NUMBERS, joinAlongFt = Infinity, sideFt = 0) {
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd], win = points[ASTRA_POINT.window];
  const centre = lineOf(th, dep);
  const wind = { windFromDeg, windKt };
  const start = { x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0, rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0, climbFtps: from.climbFtps ?? from.climb ?? 0 };
  const initial = flyInitial(points, centre, breakAlongFt, wind, numbers, start, sideFt);
  const inner = flyInner(points, centre, breakAlongFt, perch, wind, null, initial.end, { numbers, window: win });
  const path = joined(initial.track, inner.track);
  const rollout = path.findIndex((q) => q.tag === 'break_rollout');
  if (rollout < 0) return path;
  const joinAt = (fromIdx) => path.findIndex((q, i) => i >= fromIdx && q.phase === 'downwind' && legOffsetsFt(th, dep, q).alongFt <= joinAlongFt);
  let end = joinAt(rollout + ASTRA_JOIN_POINTS);
  if (end < 0) end = joinAt(rollout + Math.floor((path.findLastIndex((q) => q.phase === 'downwind') - rollout) / 2));
  return end > 0 ? path.slice(0, end + 1) : path;
}

/**
 * Spacing on final for the Astra (TR-R18; spec 4.19 item 6), delegating to the shared solver `solveExtendedDownwind`
 * (`circuit.js`, TR-250) with the Astra's numbers: from its state `from` on its downwind it flies on past today's perch
 * by `extendFt` before its final turn, modulating the final-turn bank within `[20°, 45°]` (seeded from `numbers.finalTurnBankDeg`)
 * and locking the continuous 3° glide-path descent onto the extended centreline at rollout without levelling off early.
 * The path stops on final `joinBeforeWindowFt` inside the Astra's window, where its route carries on. Returns
 * { track, rollout, rolloutSec, endSec }, as buildExtendedDownwind does.
 */
export function buildAstraExtendedDownwind(points, from, windFromDeg, windKt, perch, extendFt, joinBeforeWindowFt = 1000, numbers = ASTRA_START_NUMBERS, bankComp = 1.0) {
  return solveExtendedDownwind(points, from, windFromDeg, windKt, perch, extendFt, joinBeforeWindowFt, numbers, points[ASTRA_POINT.window], bankComp);
}

// ── The straight-in onto the Harvard's base (TR-183, TR-186 (N1), TR-187; map ticket 24) ─────────────────────────────

/** The tag on the Grob's straight-in path from where its turn onto base starts (the shared base begins there for the approval, sim.js). */
export const ASTRA_SI_BASE_TAG = 'si_base';
/** The straight-in route's "Glide path" point is kept at least this far short of its "Final" point, ft (an engineering fallback for a moved design on a hot day). */
const SI_GLIDE_SHORT_OF_FINAL_FT = 500;
const byLabel = (route, label) => route?.points?.findIndex((p) => p?.label === label) ?? -1;

/**
 * Grob SI Rejoin speed from Entry Start through Entry Mid (the owner's ruling: stays level at 2,700 ft all the way in
 * from Entry Start at 140 KIAS, slowing to 100 KIAS by the 3° glide path and 80 KIAS at the threshold).
 */
export const ASTRA_SI_REJOIN_KIAS = 140;

/**
 * The Grob's OHB Rejoin route (the owner's ruling; AIF 26-02 Amdt 2 para 2c & 3f.ii: same OHB rejoin ground line as
 * ENT1, at 3,000 ft MSL and 180 KIAS, 500 ft under the Harvard's 3,500 ft / 220 KIAS): mirrors ENT1's Entry Start ->
 * Entry Mid -> Entry Gate -> Merge, shifted along the runway with the Grob design's square leg (`numbers.wayBack.square`)
 * if moved, merging onto PAT_ASTRA's 45° leg (`ASTRA_POINT.fortyFiveToInitial`). Returns null without ENT1 or PAT_ASTRA.
 */
export function astraOhbRejoinRouteFor(ent1, patAstra, pat1, numbers, id) {
  if (!ent1?.points?.length || !patAstra?.points?.length) return null;
  const mergeIdx = byLabel(ent1, 'Merge');
  const refMerge = mergeIdx >= 0 ? ent1.points[mergeIdx] : ent1.points[ent1.points.length - 1];
  const { ux, uy } = approachLine(pat1 ?? patAstra);
  // Shift along the runway (before threshold) if the Grob design moved its square leg off the Harvard's.
  let shiftFt = 0;
  const sqCorner = numbers?.wayBack?.square?.b;
  if (sqCorner && refMerge) {
    shiftFt = (sqCorner.x - refMerge.x) * ux + (sqCorner.y - refMerge.y) * uy;
  }
  const altFt = numbers?.patternAltFt ?? 3000;
  const kias = numbers?.outerKias ?? 180;
  const g = Math.round(gFromBankDeg(numbers?.outerTurnBankDeg ?? 45) * 10000) / 10000;
  const points = ent1.points.map((p) => ({
    ...p,
    x: Math.round((p.x + ux * shiftFt) * 10) / 10,
    y: Math.round((p.y + uy * shiftFt) * 10) / 10,
    alt: altFt,
    kt: kias,
    g,
    phase: 'rejoin',
  }));
  // TR-242 (the owner's ruling): end the Grob OHB rejoin line at the Grob's own Outer Downwind T-intersection
  // (crossFt = -patternDownwindOutFt, default -9,142 ft, rather than Harvard's -12,180 ft) so Entry Gate sits
  // directly where Grob outer downwind turns onto Base/Square.
  const th = patAstra.points[ASTRA_POINT.threshold], dep = patAstra.points[ASTRA_POINT.departureEnd];
  const pOuterDw = patAstra.points[ASTRA_POINT.outerDownwind];
  const egIdx = byLabel(ent1, 'Entry Gate');
  if (th && dep && pOuterDw && egIdx >= 0 && points[egIdx]) {
    const rLen = Math.hypot(dep.x - th.x, dep.y - th.y);
    if (rLen > 0) {
      const rUx = (dep.x - th.x) / rLen, rUy = (dep.y - th.y) / rLen;
      const dwCrossFt = legOffsetsFt(th, dep, pOuterDw).crossFt;
      const egAlongFt = legOffsetsFt(th, dep, points[egIdx]).alongFt;
      points[egIdx].x = Math.round((th.x + rUx * egAlongFt + rUy * dwCrossFt) * 10) / 10;
      points[egIdx].y = Math.round((th.y + rUy * egAlongFt - rUx * dwCrossFt) * 10) / 10;
    }
  }
  return {
    id,
    name: 'Astra OHB Rejoin',
    kind: 'entry',
    type: 'CT-102B',
    attachTo: patAstra.id,
    mergeIndex: ASTRA_POINT.fortyFiveToInitial,
    points,
  };
}

/**
 * The Grob's own straight-in route (TR-183, TR-187; the owner's ruling: level at `si.altFt` — 2,700 ft — all the way
 * in from "Entry Start" at 140 KIAS, slowing evenly to `si.glideKias` — 100 KIAS — by the 3° "Glide path" point and
 * `si.thresholdKias` — 80 KIAS — at the threshold). Shifts "Entry Start", "Entry Mid", "Entry Gate" and "Final" by
 * `si.shiftFt` along the runway when the Grob design moves its SI base off the Harvard's, and places "Glide path" at
 * today's 3° intercept from `si.altFt`. Never mutates ENT2 (TR-R37).
 * Returns { id, name, kind: 'entry', type: 'CT-102B', attachTo, mergeIndex: 0, points }, or null when ENT2 lacks points.
 */
export function astraStraightInRoute(ent2, pat1, si, id, attachTo, patAstra = null) {
  if (!Array.isArray(ent2?.points)) return null;
  // Clone ENT2 without any prior push-over curve points (rebuilt below for Grob's alt/speed/Window); never mutates ENT2 (TR-R37).
  const points = ent2.points.filter((p) => p?.tag !== 'pushover').map((p) => ({ ...p }));
  const idx = ['Entry Start', 'Entry Mid', 'Entry Gate', 'Final', 'Glide path'].map((label) => byLabel({ points }, label));
  if (idx.some((i) => i < 0)) return null;
  for (let i = 0; i < points.length; i++) {
    // Q5 / BUG-27: tag straight-in route points explicitly ('straight_in' through Entry Gate, 'final' from Final inward).
    points[i].phase = i >= idx[3] ? 'final' : 'straight_in';
  }
  const { ux, uy, slope } = approachLine(pat1 ?? patAstra); // out from the threshold, away from the departure end
  if (byLabel({ points }, 'Round-out') < 0 && pat1) {
    // Raw ENT2 before placeStraightInDescent: splice Round-out / Flare / Merge at the numbers without changing caller's copy.
    placeStraightInDescent([{ id: ent2.id, points }, pat1]);
    for (let k = points.length - 1; k >= 0; k--) {
      if (points[k]?.tag === 'pushover') points.splice(k, 1);
    }
    for (let j = idx[3]; j < points.length; j++) points[j].phase = 'final';
  }
  for (const i of idx.slice(0, 4)) {
    points[i].x = Math.round((points[i].x + ux * si.shiftFt) * 10) / 10;
    points[i].y = Math.round((points[i].y + uy * si.shiftFt) * 10) / 10;
    points[i].alt = si.altFt;
  }
  // The owner's ruling: Grob SI Rejoin enters level at si.altFt (2,700 ft) and si.rejoinKias (140 KIAS default; TR-275) from Entry Start through Entry Mid.
  const rejoinKias = Number.isFinite(si.rejoinKias) ? si.rejoinKias : ASTRA_SI_REJOIN_KIAS;
  points[idx[0]].kt = rejoinKias;
  points[idx[1]].kt = rejoinKias;
  const fin = points[idx[3]], glide = points[idx[4]];
  const th = pat1?.points?.[0] ?? patAstra?.points?.[0] ?? ent2.points[ent2.points.length - 1];
  const finalOutFt = (fin.x - th.x) * ux + (fin.y - th.y) * uy;
  const outFt = Math.min(interceptOutFt(slope, si.altFt), finalOutFt - SI_GLIDE_SHORT_OF_FINAL_FT);
  // Along the centreline from the Final point, which lies on it.
  glide.x = Math.round((fin.x - ux * (finalOutFt - outFt)) * 10) / 10;
  glide.y = Math.round((fin.y - uy * (finalOutFt - outFt)) * 10) / 10;
  glide.alt = si.altFt;
  glide.kt = si.glideKias;
  const tdKias = si.touchdownKias ?? Math.min(si.thresholdKias, 67);
  // Place PAT_ASTRA:SI's Window at Grob's own finalRollOutNm (W-01, TR-284), leaving ENT2 untouched (TR-R37).
  const wi = byLabel({ points }, 'Window');
  let gWin = null;
  if (typeof patAstra === 'number' && Number.isFinite(patAstra) && patAstra > 0) {
    const gOutFt = patAstra * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
    gWin = { outFt: gOutFt, altFt: Math.round((THRESHOLD_DATA_ELEV_FT + slope * (gOutFt + NUMBER_BASE_PAST_THRESHOLD_FT)) * 10) / 10 };
  } else if (patAstra && typeof patAstra === 'object') {
    gWin = windowOf(patAstra);
  } else if (Number.isFinite(si?.finalRollOutNm ?? si?.windowNm)) {
    const nm = si.finalRollOutNm ?? si.windowNm;
    const gOutFt = nm * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;
    gWin = { outFt: gOutFt, altFt: Math.round((THRESHOLD_DATA_ELEV_FT + slope * (gOutFt + NUMBER_BASE_PAST_THRESHOLD_FT)) * 10) / 10 };
  }
  if (wi >= 0) {
    if (gWin && Number.isFinite(gWin.outFt) && gWin.outFt > 0) {
      const curWinOutFt = (points[wi].x - th.x) * ux + (points[wi].y - th.y) * uy;
      const targetOutFt = Math.min(gWin.outFt, outFt - 100);
      if (Math.abs(targetOutFt - curWinOutFt) >= 1) {
        points[wi].x = Math.round((th.x + ux * targetOutFt) * 10) / 10;
        points[wi].y = Math.round((th.y + uy * targetOutFt) * 10) / 10;
        points[wi].alt = Number.isFinite(gWin.altFt)
          ? gWin.altFt
          : Math.round((THRESHOLD_DATA_ELEV_FT + slope * (targetOutFt + NUMBER_BASE_PAST_THRESHOLD_FT)) * 10) / 10;
      }
    }
    points[wi].kt = si.glideKias;
  }
  const winOutFt = wi >= 0 ? (points[wi].x - th.x) * ux + (points[wi].y - th.y) * uy : approachLine(patAstra ?? pat1).windowOutFt;
  const winAlt = wi >= 0 && Number.isFinite(points[wi].alt) ? points[wi].alt : Math.round((THRESHOLD_DATA_ELEV_FT + slope * (winOutFt + NUMBER_BASE_PAST_THRESHOLD_FT)) * 10) / 10;
  spliceStraightInPushOver(points, { th, ux, uy, glideIdx: idx[4], outFt, winOutFt, winAlt, finalOutFt });
  const ro = byLabel({ points }, 'Round-out');
  if (ro >= 0) points[ro].kt = si.thresholdKias;
  const fl = byLabel({ points }, 'Flare');
  if (fl >= 0) {
    points[fl].kt = Math.round((si.thresholdKias + tdKias) / 2);
    points[fl].tag = 'flare';
  }
  points[points.length - 1].kt = tdKias;
  points[points.length - 1].tag = 'touchdown';
  return { id, name: si.onHarvards ? 'Astra SI Rejoin' : 'Grob straight-in (its design\'s)', kind: 'entry', type: 'CT-102B', attachTo, mergeIndex: 0, points };
}

/**
 * The straight-in route a Grob flies from base (or from Entry Start on its SI Rejoin) to the runway (TR-183, TR-187,
 * TR-201; the owner's ruling): always returns the Grob's own copy (`type: 'CT-102B'`, level at `si.altFt` = 2,700 ft
 * and 140 KIAS from Entry Start, slowing to 100 KIAS at Glide path -> Window and 80 KIAS at threshold), with its 30°
 * wind-planned turn onto final when `planned` is true (`astraStraightInTurns`). Pass `patAstra` (route or NM) so the
 * Grob SI Window sits at the Grob's own `finalRollOutNm` (W-01). Never mutates ENT2 (TR-R37).
 */
export function astraStraightInRouteFor(ent2, pat1, numbers, id, attachTo, planned, patAstra = null) {
  const si = numbers.straightIn;
  const own = astraStraightInRoute(ent2, pat1, si, id, attachTo, patAstra ?? (Number.isFinite(numbers?.finalRollOutNm) ? numbers.finalRollOutNm : null));
  return planned && own ? astraStraightInTurns(own, numbers) : own;
}

/**
 * The Grob's straight-in route with its turns planned for the wind (TR-201; 
 * the co-author's ruling): a copy of
 * `route` (ENT2's points, or its design's moved copy, astraStraightInRoute) for route.js to fly (randomize.js
 * buildStraightInTurns), its "Final" point carrying the G of the Grob's final-turn bank (`k.finalTurnBankDeg`, 30° in the
 * starting design, TR-200) and the speed the turn is planned at; the turn at "Entry Gate" keeps ENT2's 45° (1.41 g), the
 * CT-156's. The Grob flies its own speeds along it (sim.js astraSpeedsOn: evenly with distance down to its 3° point's
 * speed, `k.straightIn.glideKias`), so the turns are planned at about those: the Gate turn at the route's speed there
 * (ENT2's 120 KIAS; the Grob is at about 116 to 126 KIAS there in calm air, measured), the turn onto final at the speed
 * that slowing reaches at "Final" counted evenly by distance from the Gate's speed to the 3° point's (about 106 KIAS on
 * ENT2; 100 to 109 measured), slowing on to the 3° point's speed at "Glide path" and "Window" (an estimate, the Grob's own
 * law straightened). Returns the copy, or the route as it is when it lacks those points.
 */
export function astraStraightInTurns(route, k) {
  const at = (label) => byLabel(route, label);
  const [gi, fi, gp, wi] = ['Entry Gate', 'Final', 'Glide path', 'Window'].map(at);
  if (gi < 0 || fi < 0 || gp < 0) return route;
  const points = route.points.map((p) => ({ ...p }));
  const gate = points[gi], fin = points[fi], glide = points[gp];
  const toFinal = Math.hypot(fin.x - gate.x, fin.y - gate.y), toGlide = Math.hypot(glide.x - fin.x, glide.y - fin.y);
  const glideKias = k.straightIn.glideKias;
  fin.kt = Math.round((glideKias + (gate.kt - glideKias) * toGlide / Math.max(1, toFinal + toGlide)) * 10) / 10;
  fin.g = Math.round(gFromBankDeg(k.finalTurnBankDeg) * 10000) / 10000;
  glide.kt = glideKias;
  if (wi >= 0) points[wi].kt = glideKias;
  return { ...route, points };
}

/**
 * The Grob's straight-in from its pattern downwind (TR-183, TR-186 (N1); map ticket 24), flown once by the simulated pilot
 * from its state `from` = { x, y, alt, kias, headingDeg, bankDeg } abeam the departure end, in `wind`, as the Harvard's
 * (randomize.js buildDownwindStraightIn) with the Grob's numbers and lines: along its own pattern downwind (route point 9's
 * line, astra-design.js; the same ground track as its overhead), down at up to 1,000 ft/min (the Harvard's rate, RANDOM,
 * an estimate) to its straight-in height (`numbers.straightIn.altFt`, 2,700 ft, AIF 26-02 Amdt 2 para 3g.i) holding its
 * pattern speed (`numbers.outerKias`, 180 KIAS); level there it slows evenly with distance toward 100 KIAS at the 3° point
 * (power back, never below idle: its performance set), the distance read in the runway's frame from here to the base leg,
 * along the base to the centreline and along it to the 3° point (a little more than flown: the turns cut the corners);
 * then, like its lap's turns (outerTurns, at its outer bank, 45°, started where it rolls out on the line in the wind), the
 * left turn onto the straight-in route's base leg (`route`'s "Entry Mid" to "Entry Gate": the Harvard's, ENT2, or its
 * design's moved copy), tagged ASTRA_SI_BASE_TAG from where the turn starts. It ends once settled on the base leg, where the
 * straight-in route takes over (sim.js). `points` are the Grob route's (its design's). Returns the path
 * [{ x, y, alt, kt, g, bankDeg, src, phase, headingDeg, tag }], phase 'straight_in'; null when `route` lacks those points.
 */
export function buildAstraStraightIn(points, from, wind, numbers, route) {
  const k = numbers, si = numbers.straightIn;
  const mid = route?.points?.[byLabel(route, 'Entry Mid')], gate = route?.points?.[byLabel(route, 'Entry Gate')];
  const glide = route?.points?.[byLabel(route, 'Glide path')];
  if (!mid || !gate || !glide || !si) return null;
  const th = points[ASTRA_POINT.threshold], dep = points[ASTRA_POINT.departureEnd];
  const lines = outerLines(points, k);
  const base = lineOf(mid, gate);
  const baseAlong = legOffsetsFt(th, dep, gate).alongFt, glideAlong = legOffsetsFt(th, dep, glide).alongFt;
  /** Ground still to go to the 3° point, ft, in the runway's frame (above). */
  const toGoFt = (p) => {
    const o = legOffsetsFt(th, dep, p);
    return Math.abs(o.alongFt - baseAlong) + Math.abs(o.crossFt) + Math.abs(baseAlong - glideAlong);
  };
  const pilot = makePilot({ x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0, rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0, climbFtps: from.climbFtps ?? from.climb ?? 0, src: ASTRA_POINT.outerDownwind, phase: 'straight_in', perf: k.perf }, wind);
  const { s } = pilot;
  pilot.record();
  const turns = outerTurns(pilot, k);
  let stage = 'downwind', slowFrom = null; // { kias, ft }: where it levelled, the speed then and the ground still to go
  for (let n = 0; n < MAX_STEPS; n++) {
    const g = gFromBankDeg(s.bank);
    if (!slowFrom && Math.abs(s.alt - si.altFt) < 30) slowFrom = { kias: s.ias, ft: Math.max(1, toGoFt(s)) };
    const climb = Math.max(-RANDOM.descentFtps, Math.min(RANDOM.descentFtps, (si.altFt - s.alt) / LEVEL_OFF_SEC));
    const wantKias = slowFrom ? si.glideKias + (slowFrom.kias - si.glideKias) * Math.max(0, Math.min(1, toGoFt(s) / slowFrom.ft)) : k.outerKias;
    const toTarget = (ktToFtps(iasToTasKt(wantKias, s.alt)) - ktToFtps(pilot.tasKt())) / PILOT_DT;
    const accel = Math.max(idleDecel(s.ias, s.alt, g, k.perf), Math.min(accelFor(s.ias, s.alt, g, climb, k.perf), toTarget));
    let bank;
    if (stage === 'downwind') {
      bank = turns.onto(lines.downwind);
      if (turns.ready(base)) { stage = 'base'; pilot.mark({ tag: ASTRA_SI_BASE_TAG }); bank = turns.onto(base); }
    } else {
      bank = turns.onto(base);
      if (turns.onLine(base)) break;
    }
    pilot.step(bank, climb, accel);
  }
  pilot.record();
  return pilot.points;
}
