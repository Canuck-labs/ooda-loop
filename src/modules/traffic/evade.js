// The deconfliction's own short moves, flown once from where the aircraft is by the circuit's simulated pilot
// (circuit.js makePilot), so each starts with the aircraft's own place, heading, bank and speed and the path
// follower flies the result (Traffic spec 4.12).
//
//   - the flinch (Layer 2): a few seconds out of the way, up if free to climb, else a bank away, then the breakout;
//   - the climb straight ahead before a fly-through breaks out (the owner's Q4);
//   - the rejoin onto a straight-in line (the owner's Q7), flown by the breakout onto ENT1 (breakout.js).
//
// Positions in map feet (x east, y north), headings compass degrees true, speeds KIAS. Nothing here reads a
// setting or the page.
import { ktToFtps, KT_TO_FTPS, G_FTPS2, FT_PER_NM } from '../../core/units.js';
import { compassDegFromVector, wrapDeg180 } from '../../core/angles.js';
import { gFromBankDeg, bankDegFromG, turnRadiusFromBankFt } from '../../core/flight-math.js';
import { stallLimitG, T6A_G_ONSET } from '../../core/t6-performance.js';
import { iasToTasKt } from './weather.js';
import { legOffsetsFt } from '../../core/geo.js';
import { PATTERN_ALT_FT, RUNWAY_29L_29R_HALF_GAP_FT } from './airfield.js';
import { makePilot, bankFor, trackForLine, readyToTurnOnto, lineOf, dayExcessThrust, CIRCUIT, ZOOM_SEC, LEVEL_OFF_SEC, HOLD_RADIUS_FT, PILOT_DT } from './circuit.js';

/** Every number the moves use, each with its source. */
export const EVADE = Object.freeze({
  /** How long the flinch lasts before the breakout takes over, s. An estimate (design section 9). */
  flinchSec: 5,
  /** Where the climbing flinch levels off, ft above its start (not a height it has to reach: the owner's ruling), and how far a bank away goes out. An estimate. */
  flinchFt: 500,
  /**
   * The most G the climbing flinch pulls: firmer than the routine 1.5 G pull-up (TR-281, TR-284), which gains only about
   * 85 ft in the first 3 s. 2.5 G gains about 230 ft in 3 s from 220 KIAS. The owner's pick.
   */
  flinchPullG: 2.5,
  /** The flinch trades speed for height down to its climb speed, easing onto power alone over the last this many KIAS (an estimate). */
  flinchZoomFadeKias: 5,
  /** Bank of a flinch away: up to 60° (SMM 4.14 para 33), never past the stall line (core stallLimitG). */
  flinchBankDeg: 60,
  /**
   * The move-over slides halfway between 29L and 29R toward the inner runway, ft (~897 ft, derived directly from
   * TR-67 measured THRESHOLD_29L / THRESHOLD_29R in airfield.js; the owner Q5 + RULE-01, 2 Dec 2026: applies to both
   * final move-over and TR-209 move-over-break, clearing the 500 ft NMAC/caution box cleanly).
   */
  moveOverFt: RUNWAY_29L_29R_HALF_GAP_FT,
  /** The move-over adds power and levels off here, ft MSL, until the upwind end, then goes around (the owner's ruling). */
  moveOverLevelAltFt: 2100,
  /** ...and holds this speed to the upwind end, the overshoot, KIAS (the owner's ruling). */
  moveOverKias: 120,
  /** Grob CT-102B level low-approach / move-over airspeed at 2,100 ft to the departure end, KIAS (est., the owner's ruling: matches Harvard's 120 KIAS). */
  moveOverGrobKias: 100,
  /** A gliding PFL's bank away: out to flinchFt over this, then back onto its circle over the next, s (estimates; ~30 deg extra bank at most). */
  bankAwayOutSec: 12,
  bankAwayBackSec: 20,
  /** Powered aircraft urgent Layer 2 bank-away timing, s (RULE-02, the owner's ruling; estimates: snappy ~4.5 s dodge out, 10 s recovery). */
  poweredBankAwayOutSec: 4.5,
  poweredBankAwayBackSec: 10,
  /** Before a fly-through breaks out it climbs straight ahead this far above pattern height, ft (the owner's Q4; an estimate). */
  climbAboveFt: 500,
  /**
   * A broken-out straight-in rejoins its first leg this far before the leg's end, ft: 2 NM, as the overhead
   * rejoin does before the Entry Gate (breakout.js REJOIN_INTERCEPT_PT; TR-R34: at least 1 NM out).
   */
  rejoinOutFt: 2 * FT_PER_NM,
  /**
   * Multi-breakout lateral & rejoin stagger per active same-fleet breakout, ft (RULE-03, the owner's ruling):
   * #2 flies ~1 NM farther south and intercepts 1 NM farther out on the rejoin line (3 NM before Entry Gate),
   * keeping 4,000 ft Grob / 4,500 ft Harvard breakout altitude layers intact. Estimates.
   */
  breakoutStaggerSouthFt: 1 * FT_PER_NM,
  breakoutStaggerRejoinExtraFt: 1 * FT_PER_NM,
  /** Bank of the rejoin turn onto the line, degrees. An estimate (the overhead rejoin uses 25-35°, breakout.js). */
  rejoinBankDeg: 45,
  /** Steepest climb or descent on the way back to the line, ft/s (1,000 ft/min). An estimate. */
  rejoinVertFtps: 1000 / 60,
  /**
   * Spacing on final: an aircraft on the inner downwind turns final at least this far behind the traffic on final,
   * ft: the Flying Orders' day minimum, the owner's aim (TR-R18; WFO AL6.2, the final-spacing article; the owner's ruling).
   */
  finalSpacingFt: 2000,
  /**
   * Minimum same-runway distance past touchdown a preceding full-stop must reach before a trailing full-stop may land
   * behind it, ft (TR-242, the owner's ruling: 2,000 ft WFO AL6.2 day min for all three allowed landing pairs —
   * T&G behind T&G, STOP behind T&G, and STOP behind STOP; T&G behind STOP remains forbidden).
   */
  fullStopSpacingFt: 2000,
  /** The share of aircraft on the inner downwind that don't extend behind a straight-in: they perch anyway and the
   *  straight-in moves over (the owner's ruling; TR-74). */
  perchAnywayShare: 0.25,
  /**
   * An extended downwind starts its final turn far enough short of the overhead pattern's base and 45° leg
   * (Pattern 1 points 6 to 8) that the turn stays this far clear of them, ft; past that it breaks out instead
   * (the owner's ruling). An estimate.
   */
  extendClearFt: 1000,
});

/** How much wider than his turn radius the cut back to the rejoin line eases off (an estimate). */
const REJOIN_CUT_MARGIN = 1.2;
const MOST_SEC = 600; // a guard: no move here lasts this long

/** The pilot's start state from an aircraft's state `from` = { x, y, alt, kias, headingDeg, bankDeg, climbFtps, rollRateDps, rollAccelDps2 }. */
function startOf(from, phase) {
  return {
    x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg,
    bank: from.bankDeg ?? 0,
    rollRate: from.rollRateDps ?? from.rollRate ?? 0,
    rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0,
    climbFtps: from.climbFtps ?? from.climb ?? 0,
    src: 0, phase,
  };
}

/**
 * The flinch: `mode` 'climb' pulls up to EVADE.flinchPullG and trades speed for height wings level (down toward the
 * 180 KIAS climb speed) until about 500 ft up; at the climb speed or slower it has only power to climb on. 'bank' banks
 * away to `side` (+1 right, -1 left) at up to 60° and holds height. Lasts EVADE.flinchSec. Returns the path [{ x, y, alt, kt, g, phase, headingDeg }].
 */
export function buildFlinch(from, wind, { mode, side, perf = undefined, climbKias = CIRCUIT.climbKias }) {
  const start = startOf(from, 'flinch');
  if (perf) start.perf = perf;
  const pilot = makePilot(start, wind);
  const { s } = pilot;
  pilot.record();
  const startAlt = s.alt;
  const stallG = perf?.stallLimitG ?? stallLimitG;
  const gOnset = perf?.gOnset ?? T6A_G_ONSET;
  const steps = Math.round(EVADE.flinchSec / PILOT_DT);
  for (let n = 0; n < steps; n++) {
    if (mode === 'climb') {
      const v = ktToFtps(pilot.tasKt());
      const onPower = Math.max(0, v * dayExcessThrust(s.ias, s.alt, 1, perf)); // the climb full power alone holds
      const room = Math.max(0, startAlt + EVADE.flinchFt - s.alt) / LEVEL_OFF_SEC * 3;
      const zoom = Math.max(0, Math.min(1, (s.ias - climbKias) / EVADE.flinchZoomFadeKias));
      const climb = Math.min(room, onPower + zoom * Math.max(0, room - onPower));
      // Full power against the drag of the G pulled and the climb being flown: the height gained is paid for in speed.
      const accel = G_FTPS2 * (dayExcessThrust(s.ias, s.alt, Math.max(1, s.g ?? 1), perf) - s.climb / v);
      pilot.step(0, climb, accel, undefined, { maxPullG: EVADE.flinchPullG, gOnsetGps: gOnset.maxRateDps });
    } else {
      // Never past the stall line at this speed (a little inside it).
      const bank = Math.min(EVADE.flinchBankDeg, bankDegFromG(Math.max(1.01, 0.9 * stallG(s.ias))));
      pilot.step((side < 0 ? -1 : 1) * bank, 0, 0);
    }
  }
  pilot.record();
  return pilot.points;
}

/**
 * The climb straight ahead before a fly-through breaks out (the owner's Q4; SMM 4.28 para 67; RULE-04a for CT-102B
 * straight through to 4,000 ft): wings level on the track it has, full power, holding its speed, to `toAltFt`.
 * Optional `perf` and `climbKias` use the aircraft's own performance set (BUG-25, RULE-04a).
 */
export function buildClimbAhead(from, wind, toAltFt, perf = undefined, climbKias = CIRCUIT.climbKias) {
  const start = startOf(from, 'breakout');
  if (perf) start.perf = perf;
  const pilot = makePilot(start, wind);
  const { s } = pilot;
  pilot.record();
  const track = pilot.trackDeg();
  for (let n = 0; n < MOST_SEC / PILOT_DT && s.alt < toAltFt - 10; n++) {
    const g = gFromBankDeg(s.bank);
    const v = ktToFtps(pilot.tasKt());
    const full = Math.max(0, dayExcessThrust(s.ias, s.alt, g, perf)) * v;
    // Too slow to climb on power alone: give up speed down to the climb speed for it.
    const decel = full < 5 && s.ias > climbKias ? -(s.ias - climbKias) * KT_TO_FTPS / ZOOM_SEC : 0;
    const climb = Math.min(Math.max(full, decel < 0 ? -decel * v / G_FTPS2 : 0), (toAltFt - s.alt) / LEVEL_OFF_SEC + 1);
    pilot.step(bankFor(pilot.headingFor(track), s, 30), Math.max(0, climb), decel);
  }
  pilot.record();
  return pilot.points;
}

/**
 * Flies `pilot` (circuit.js makePilot) back onto leg `leg` of `route` (from point `leg` to point `leg + 1`):
 * to a gate 2 NM before the leg's end (plus `numbers.rejoinOutExtraFt` for RULE-03 multi-breakout stagger),
 * turning onto the line there and settling at the line's height and 220 KIAS. Used by the breakout's rejoin onto ENT1 (breakout.js).
 * `numbers` (optional; none for the CT-156, which flies exactly as before, TR-R37) gives another type its own: `kias`,
 * the speed it settles at in place of 220 KIAS, and `holdToAlongFt`, how far along the leg from point `leg` it holds the
 * line, settled, before the path ends (past the leg's end it holds the line carried on), so it ends where its own
 * pattern's leg on that line starts: the Grob's square leg (TR-182; sim.js startAstraBreakout).
 */
export function flyRejoin(pilot, route, leg = 0, numbers = undefined) {
  const kias = numbers?.kias ?? CIRCUIT.patternKias;
  const holdToAlongFt = numbers?.holdToAlongFt ?? -Infinity;
  const extraOutFt = numbers?.rejoinOutExtraFt ?? 0;
  const p0 = route.points[leg], p1 = route.points[leg + 1];
  const line = lineOf(p0, p1);
  const len = Math.hypot(p1.x - p0.x, p1.y - p0.y) || 1;
  const ux = (p1.x - p0.x) / len, uy = (p1.y - p0.y) / len;
  const gateAlong = extraOutFt > 0
    ? Math.max(-EVADE.breakoutStaggerRejoinExtraFt, len - EVADE.rejoinOutFt - extraOutFt)
    : Math.max(0, len - EVADE.rejoinOutFt);
  const a0 = Number.isFinite(p0.alt) ? p0.alt : 3500, a1 = Number.isFinite(p1.alt) ? p1.alt : a0;
  const altFt = a0 + (a1 - a0) * Math.max(0, Math.min(1, gateAlong / len));
  const { s } = pilot;
  s.phase = 'rejoin';
  const initOff = legOffsetsFt(p0, p1, s);
  const initR = turnRadiusFromBankFt(ktToFtps(iasToTasKt(s.ias, s.alt)), EVADE.rejoinBankDeg);
  const interceptAhead = numbers?.interceptAhead === true;
  const nextPt = route.points[leg + 2];
  const maxAlongFt = interceptAhead
    ? (nextPt ? legOffsetsFt(p0, p1, nextPt).alongFt - 800 : Math.max(len, holdToAlongFt))
    : Infinity;
  let stage = (interceptAhead && initOff.alongFt >= gateAlong - initR) ? 'onto' : 'toGate';
  let turning = false, held = false;
  for (let n = 0; n < MOST_SEC / PILOT_DT; n++) {
    const climb = Math.max(-EVADE.rejoinVertFtps, Math.min(EVADE.rejoinVertFtps, (altFt - s.alt) / LEVEL_OFF_SEC));
    const accel = s.ias < kias - 0.5 ? 2 : s.ias > kias + 0.5 ? -2 : 0;
    const off = legOffsetsFt(p0, p1, s);
    if (stage === 'toGate') {
      // Aim two turn radii back down the line from the gate, so the turn onto it ends by the gate.
      const R = turnRadiusFromBankFt(ktToFtps(iasToTasKt(s.ias, s.alt)), EVADE.rejoinBankDeg);
      const aim = { x: p0.x + ux * (gateAlong - 2 * R), y: p0.y + uy * (gateAlong - 2 * R) };
      if (off.alongFt <= gateAlong - R || Math.hypot(aim.x - s.x, aim.y - s.y) < R) stage = 'onto';
      pilot.step(bankFor(pilot.headingFor(compassDegFromVector(aim.x - s.x, aim.y - s.y)), s, 30), climb, accel);
      continue;
    }
    if (interceptAhead && off.alongFt >= maxAlongFt) break;
    // Cut toward the line (up to 90°), then turn onto it when a steady turn at the rejoin bank rolls out on it
    // (readyToTurnOnto, as the circuit's own turns do), then hold it with small corrections.
    const trackErr = Math.abs(wrapDeg180(pilot.trackDeg() - line.trackDeg));
    if (!turning && !held) {
      const v = ktToFtps(pilot.tasKt());
      const R = turnRadiusFromBankFt(v, EVADE.rejoinBankDeg);
      const gsOnLine = Math.max(10, v + pilot.wind.x * ux + pilot.wind.y * uy); // the wind along the line, near enough
      if (readyToTurnOnto(line, s, pilot.trackDeg(), R, pilot.groundSpeedFtps(), gsOnLine)) turning = true;
      else if (Math.abs(off.crossFt) < 300 && trackErr < 15) held = true;
    }
    if (turning && trackErr < 3) { turning = false; held = true; }
    // BUG-25 & TR-242: firmer intercept radius while > 150 ft off line so rejoin never drifts past Merge.
    // The cut back to the line eases off along the circle he can really fly at this bank, wind and speed (a little wider, to
    // roll in and out, est.): a tighter one turns too late, crosses the line and S-turns along it, past the Merge.
    const wide = Math.abs(off.crossFt) > 150;
    const maxInterceptBank = wide ? EVADE.rejoinBankDeg : 30;
    const vTas = ktToFtps(pilot.tasKt());
    const flyableR = turnRadiusFromBankFt(vTas, maxInterceptBank) * (Math.max(pilot.groundSpeedFtps(), vTas) / vTas) ** 2 * REJOIN_CUT_MARGIN;
    const holdR = wide ? Math.max(interceptAhead ? 600 : 1200, flyableR) : HOLD_RADIUS_FT;
    const bank = turning
      ? bankFor(pilot.headingFor(line.trackDeg), s, EVADE.rejoinBankDeg)
      : bankFor(pilot.headingFor(trackForLine(line, s, holdR)), s, maxInterceptBank);
    pilot.step(bank, climb, accel);
    const settled = Math.abs(off.crossFt) < 150 && Math.abs(wrapDeg180(pilot.trackDeg() - line.trackDeg)) < 3
      && Math.abs(s.bank) < 4 && Math.abs(s.alt - altFt) < 50;
    if (settled && off.alongFt >= holdToAlongFt) break;
  }
}

/**
 * How far an aircraft on the inner downwind extends past its perch to turn final at least `minSpacingFt` (default
 * `EVADE.finalSpacingFt`; TR-225 student short-extend passes an estimated shorter target)
 * from every aircraft on final, ft: the shortest extension, in 100 ft steps up to `limitFt`, that does it; 0 when
 * none is needed, null when even `limitFt` isn't enough (it breaks out). `rolloutSec` is when it would roll out on
 * final without extending and `rolloutFt` how far from the threshold (about the window), `downwindGsFtps` its ground
 * speed on downwind and `finalGsFtps` on final. Each leader has `distAt(sec)`: how far from the threshold along
 * the centreline it will be that many seconds from now (0 or less once it is on the runway). Extending by E rolls
 * out E further out and about E / downwindGsFtps later. It is clear of a leader that stays at least the spacing
 * ahead of it all the way down final until that leader lands, or is at least the spacing behind it at the
 * rollout; one behind is left to space itself (it moves over if it must, TR-56). Each leader may carry optional
 * `perceivedRateScale` (`FPO-D7`, `!== 1`) to model closure-rate perception error down final (`> 1` perceives
 * leader faster -> underestimates closure; `< 1` perceives slower).
 */
export function spacingExtensionFt({ rolloutSec, rolloutFt, downwindGsFtps, finalGsFtps, leaders, limitFt = Infinity, minSpacingFt = EVADE.finalSpacingFt }) {
  const targetFt = Number.isFinite(minSpacingFt) && minSpacingFt > 0 ? minSpacingFt : EVADE.finalSpacingFt;
  const clearAt = (e) => {
    const rollFt = rolloutFt + e, atSec = rolloutSec + e / Math.max(downwindGsFtps, 1);
    return leaders.every((l) => {
      if (!l.mustFollow && l.distAt(atSec) - rollFt >= targetFt) return true; // behind (never for a wingman and his own Lead)
      const hasRateScale = Number.isFinite(l.perceivedRateScale) && l.perceivedRateScale > 0 && l.perceivedRateScale !== 1;
      for (let k = 0; k * finalGsFtps <= rollFt; k++) { // each second down final, until the leader lands
        const leaderFt = hasRateScale ? l.distAt(atSec + k * l.perceivedRateScale) : l.distAt(atSec + k);
        if (leaderFt <= 0) break;
        if (rollFt - k * finalGsFtps - leaderFt < targetFt) return false;
      }
      return true;
    });
  };
  const most = Math.min(limitFt, 20 * FT_PER_NM); // a guard: never more than 20 NM
  for (let e = 0; e <= most; e += 100) if (clearAt(e)) return e;
  return null;
}

/**
 * The longest extension before the final turn would come within EVADE.extendClearFt of the overhead pattern's
 * base or 45° leg (Pattern 1 points 6-7 and 7-8), ft along the downwind from `perch`: where the extended downwind
 * first crosses either, less one final-turn radius (using `numbers` when supplied, BUG-22, else CIRCUIT's 35° at 120 KIAS)
 * and the clearance. Infinity when the extended downwind never crosses them.
 */
export function extendLimitFt(points, perch, numbers = null) {
  const back = (lineOf(points[0], points[1]).trackDeg + 180) * Math.PI / 180;
  const dx = Math.sin(back), dy = Math.cos(back);
  let first = Infinity;
  for (const [i, j] of [[6, 7], [7, 8]]) {
    const a = points[i], b = points[j];
    if (!a || !b) continue;
    const ex = b.x - a.x, ey = b.y - a.y;
    const det = ex * dy - ey * dx;
    if (Math.abs(det) < 1e-9) continue;
    const rx = a.x - perch.x, ry = a.y - perch.y;
    const along = (ex * ry - ey * rx) / det, u = (dx * ry - dy * rx) / det;
    if (along > 0 && u >= 0 && u <= 1) first = Math.min(first, along);
  }
  const ftKias = numbers?.finalTurnKias ?? CIRCUIT.finalTurnKias;
  const ftBank = numbers?.finalTurnBankDeg ?? CIRCUIT.finalTurnBankDeg;
  const ftAlt = numbers?.patternAltFt ?? PATTERN_ALT_FT;
  const radiusFt = turnRadiusFromBankFt(ktToFtps(iasToTasKt(ftKias, ftAlt)), ftBank);
  return first - radiusFt - EVADE.extendClearFt;
}
