// The Moose Jaw circuit (Pattern 1), built by flying it: a simulated pilot flies
// the T-6 round the pattern in today's wind, once, and the path it leaves is the
// path every circuit aircraft follows (Traffic spec items 2, 7 and 10-13a;
// refactor PR 2). Because the path is flown rather than drawn, every join is
// smooth: each piece starts with the place, heading, bank and speed the last
// one ended with, and the bank rolls in and out at the roll rate.
//
// What is fixed and what moves (the owner's ruling):
//   - the downwind, base, 45° leg and initial are fixed lines on the ground
//     (route points 4-9 and the runway centreline);
//   - the climb-out: full power, 5-7° nose up accelerating to 180 KIAS, climb
//     at 180 to pattern height, level, accelerate to 220, set power; the left
//     turn onto crosswind starts once 220 KIAS is reached, so it comes earlier
//     over the ground into a headwind;
//   - the break: 60° bank, rolled out when the track points at the perch;
//   - the perch: placed so the final turn rolls out at the window, so it moves
//     with the wind (earlier in a strong headwind, tighter with wind from the
//     north, wider with wind from the south);
//   - the break point: see breakPointAlongFt.
//
// Headings and tracks are compass degrees true; positions are map feet, x east
// and y north; route speeds are KIAS. Nothing here reads the page or a setting.
import { ktToFtps, KT_TO_FTPS, G_FTPS2 } from '../../core/units.js';
import { wrapDeg180, compassDegFromVector, wrapDeg360 } from '../../core/angles.js';
import { turnRateFromBankRadPerSec, turnRadiusFromBankFt, gFromBankDeg, easeRoll } from '../../core/flight-math.js';
import { attitudeDegFromClimb, T6A_PERFORMANCE } from '../../core/t6-performance.js';
import { gateRoll, stallLimitGFor } from './envelope.js';
import { iasToTasKt, tasToIasKt, heightFactor, temperatureKey, densityRatioAt } from './weather.js';
import { windTriangle, windVectorFtps } from '../../core/wind.js';
import { legOffsetsFt } from '../../core/geo.js';
import { PATTERN_ALT_FT, THRESHOLD_DATA_ELEV_FT, NUMBER_BASE_PAST_THRESHOLD_FT, FLARE_FROM_FT, TOUCHDOWN_PAST_NUMBERS_FT } from './airfield.js';
import { BEHAVIOUR, CONFIG } from './behaviour.js';

/**
 * How fast the wings roll: at most 45°/s, building up and dying away at 90°/s²
 * (a roll from level to 60° takes about 2 s). Both are estimates: no manual
 * page gives a normal roll rate (Traffic spec item 5).
 */
export const ROLL = Object.freeze({ maxRateDps: 45, maxAccelDps2: 90 });

/**
 * Routine non-break turns in the circuit (outer pattern, downwind, final turn, final): gentler rate and
 * smooth stick onset with planned stop so wings never ring past level (est.; the owner's ruling).
 */
export const ROUTINE_ROLL = Object.freeze({ maxRateDps: 35, maxAccelDps2: 65, onsetSec: 0.2, plannedStop: true });

/**
 * PFL glide roll profile: calm, deliberate stick onset and planned stop (est.; the owner's ruling).
 */
export const PFL_ROLL = Object.freeze({ maxRateDps: 28, maxAccelDps2: 50, onsetSec: 0.25, plannedStop: true });

/** The circuit's flying numbers, each with its source. */
export const CIRCUIT = Object.freeze({
  /** Pattern turns: 60° bank (SMM 4.14 para 33); the break: 60° and 2 G (SMM 4.17 para 39). */
  patternBankDeg: 60,
  /** Final turn: up to 45° (SMM 4.19 paras 43-48); 35° nominal (D391). */
  finalTurnBankDeg: 35,
  /** Climb-out: 5-7° nose up while accelerating (SMM 3.11; the owner's ruling); 6° is the middle. */
  takeoffPitchDeg: 6,
  /** Normal climb speed (SMM 3.14 para 35; the owner's ruling). */
  climbKias: 180,
  /** Pattern speed (SMM 4.14 para 32). */
  patternKias: 220,
  /** Ideal downwind and final turn speed (SMM 4.17 para 41, 4.19 para 43). */
  finalTurnKias: 120,
  /** Over the threshold (SMM 4.1 para 1; D110). */
  thresholdKias: 100,
  /** Touchdown speed after holding off at idle over the runway, KIAS (the owner's ruling: 80–90 KIAS; 85 midpoint). */
  touchdownKias: 85,
  /** Touch-and-go lift-off speed on the brief ground roll, KIAS (est.; ~10 kt above touchdown). */
  tgRotateKias: 95,
  /** Minimum brief touch-and-go ground roll time before rotating, s (est.). */
  tgRollSec: 3.5,
  /** The break starts about 2,000 ft past the threshold with a 10 kt headwind (SMM 4.17 para 39). */
  breakPastThresholdFt: 2000,
  breakReferenceHeadwindKt: 10,
  /** Go-around: level at 2,500 ft until past the upwind end of the runway (the owner's ruling). */
  goAroundAltFt: 2500,
});

/**
 * After a go-around passes the upwind end it trades its extra speed for height,
 * slowing toward the 180 KIAS climb speed over about this time (the owner's ruling). An estimate.
 */
export const ZOOM_SEC = 10;

/**
 * How hard the simulated pilot banks for a heading error: 3° of bank per degree,
 * so a full 60° bank holds until 20° to go and then eases out. An estimate,
 * set for a smooth rollout with no overshoot.
 */
const BANK_PER_DEG = 3;
/** Track correction per foot off a line, near the line (0.05°/ft: 5° at 100 ft). An estimate. */
const TRACK_PER_FT = 0.05;
/** Height capture: the climb rate is the height to go over this time, so the level-off is smooth. An estimate. */
export const LEVEL_OFF_SEC = 6;

/** Steepest a move-over comes down to its level-off height, degrees: the straight-in's own glide path (an estimate). */
const MOVE_OVER_DESCENT_DEG = 3;
/** Radius for the line-holding law once on a line: small corrections only. An estimate. */
export const HOLD_RADIUS_FT = 3000;
/** The simulated pilot's time step, seconds. */
export const PILOT_DT = 0.1;
const DT = PILOT_DT;
const RECORD_EVERY = 4; // a path point every 0.4 s (about 90 ft at 220 kt)
export const MAX_STEPS = 20000; // the pilot's safety stop: 2,000 s of flying, far past any pattern

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/** Sink rate at touchdown after the hold-off flare, ft/s (an estimate: ~66 ft/min, smooth main-wheels-first settle; TR-244). */
const FLARE_TOUCH_SINK_FTPS = 1.1;
/** A recorded point closer than this to the synthetic threshold point is dropped, ft (est.; F-06 flare stub). */
const THRESHOLD_STUB_FT = 5;

/**
 * The aim point: the base of the runway numbers, NUMBER_BASE_PAST_THRESHOLD_FT up the runway from the threshold
 * point `th` toward `dep`, at the threshold's height (the owner's ruling; TR-93). The glide path ends here and the climb-out starts here.
 */
function aimPointOf(th, dep, pastFt = NUMBER_BASE_PAST_THRESHOLD_FT) {
  const len = Math.max(1, Math.hypot(dep.x - th.x, dep.y - th.y));
  const k = pastFt / len;
  return { x: th.x + (dep.x - th.x) * k, y: th.y + (dep.y - th.y) * k };
}

/** Where the wheels touch: TOUCHDOWN_PAST_NUMBERS_FT past the aim point, after the flare (TR-96). The climb-out starts here. */
export const touchdownPointOf = (th, dep) => aimPointOf(th, dep, NUMBER_BASE_PAST_THRESHOLD_FT + TOUCHDOWN_PAST_NUMBERS_FT);

/**
 * 0 to 1 with a rate that builds up over the first share `a`, holds, and changes
 * over the last share `a` to `endRate` (the rate at 1, in the same units: 1 is the
 * average), so a descent starts gently and ends already at the rate it carries on
 * at. With `endRate` 0 it dies away, and the peak rate is only 1/(1 − a) of the average.
 */
function easedFraction(u, a = 0.2, endRate = 0) {
  const peak = (1 - a * endRate / 2) / (1 - a);
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  if (u < a) return peak * u * u / (2 * a);
  if (u <= 1 - a) return peak * (u - a / 2);
  const w = u - (1 - a);
  return peak * (1 - 1.5 * a) + peak * w - (peak - endRate) * w * w / (2 * a);
}
/** The perch search (buildCircuit): how many tries, the share of each miss it moves by, and its biggest move, ft. */
const PERCH_TRIES = 20;
const PERCH_STEP_SHARE = 0.6;
const PERCH_MOST_STEP_FT = 1500;
/** Share of the final turn spent easing into and out of the descent at each end (about 3-4 s each). */
const FINAL_TURN_EASE = 0.12;
/** Final-turn height following (TR-284, the review P3 3.2): error time constant, s, and the braking G it may use (both est.). */
const FINAL_TURN_TAU_SEC = 2;
const FINAL_TURN_BRAKE_G = 0.45;
/** Hold the downwind track this close to a pursuit perch: at least this far, ft, or this many seconds' ground run (est.; F-03). */
const PERCH_HOLD_MIN_FT = 150;
const PERCH_HOLD_SEC = 2;
const acosDeg = (c) => Math.acos(clamp(c, -1, 1)) * 180 / Math.PI;
const sinDeg = (d) => Math.sin(d * Math.PI / 180);

/**
 * Lead on the rollout, seconds: the pilot judges the heading error as it will be
 * this long ahead at today's turn rate, so the roll-out starts in time and the
 * heading doesn't overshoot. An estimate.
 */
const ROLLOUT_LEAD_SEC = 1.0;

/**
 * The bank for a heading error: positive right. `dir` 'left' makes a big error a
 * left turn. `s` is the pilot's state (heading, bank, KIAS, height).
 */
export function bankFor(wantedHdg, s, bankMax, dir = null) {
  let err = wrapDeg180(wantedHdg - s.hdg);
  if (dir === 'left' && err > 30) err -= 360;
  if (dir === 'right' && err < -30) err += 360;
  const v = ktToFtps(iasToTasKt(s.ias, s.alt));
  const rateDeg = turnRateFromBankRadPerSec(Math.max(v, 1), s.bank) * 180 / Math.PI;
  return clamp(BANK_PER_DEG * (err - rateDeg * ROLLOUT_LEAD_SEC), -bankMax, bankMax);
}

/**
 * The track to fly to join and hold a line: off the line, an intercept that
 * follows a circle of radius `radiusFt` onto it (so a turn onto the line is a
 * steady bank that rolls out on it); close in, a small proportional correction.
 */
export function trackForLine(line, p, radiusFt, maxInterceptDeg = 90) {
  const { crossFt } = legOffsetsFt(line.a, line.b, p);
  const x = Math.abs(crossFt);
  const theta = Math.min(maxInterceptDeg, acosDeg(1 - x / radiusFt), TRACK_PER_FT * x);
  return wrapDeg360(line.trackDeg + (crossFt > 0 ? -theta : theta));
}

export const lineOf = (a, b) => ({ a, b, trackDeg: compassDegFromVector(b.x - a.x, b.y - a.y) });

/** Seconds the wings take to roll into the turn, allowed for in the lead (about 1.8 s to 60°, ROLL). */
const ROLL_IN_SEC = 1.8;

/**
 * Whether to start the turn onto a new line now: when the line is R(1 − cos Δψ)
 * away (a steady turn of radius R rolls out on it) plus the ground covered
 * toward it while the wings roll in, and the aircraft is closing on it.
 */
export function readyToTurnOnto(line, s, trackDeg, radiusFt, groundSpeedFtps, lineGroundSpeedFtps = groundSpeedFtps) {
  const { crossFt } = legOffsetsFt(line.a, line.b, s);
  const dpsi = Math.abs(wrapDeg180(line.trackDeg - trackDeg));
  // Over the ground the turn is wider downwind and tighter into wind: scale the
  // radius by the mean ground speed over true airspeed, squared.
  const tas = ktToFtps(iasToTasKt(s.ias, s.alt));
  radiusFt *= ((groundSpeedFtps + lineGroundSpeedFtps) / 2 / tas) ** 2;
  const lead = radiusFt * (1 - Math.cos(dpsi * Math.PI / 180)) + groundSpeedFtps * Math.sin(dpsi * Math.PI / 180) * ROLL_IN_SEC;
  // Closing: the track has a component toward the line.
  const toward = crossFt > 0 ? -1 : 1;
  const closing = toward * sinDeg(wrapDeg180(trackDeg - line.trackDeg)) > 0;
  return closing && Math.abs(crossFt) <= lead + 1;
}

/** A planned turn onto a line ends once the track is within this of the line's and the wings are this level (estimates). */
export const CAPTURE_DONE_DEG = 0.3;
export const CAPTURE_LEVEL_DEG = 2;
/** Longest a planned turn is looked ahead, seconds. */
const CAPTURE_MOST_SEC = 60;

/** Heading change, degrees (signed as the bank), while the wings roll level from bank `bankDeg`, roll rate `rollRateDps`, and optional roll acceleration `rollAccelDps2`. */
const rollOutMemo = new Map();
function rollOutTurnDeg(bankDeg, rollRateDps, tasFtps, roll = ROLL, rollAccelDps2 = 0) {
  // The same few states come back every step of a steady turn: kept, to the nearest 0.1° of bank, 1°/s and 1 ft/s.
  const onset = roll?.onsetSec > 0 ? roll.onsetSec : 0;
  const qBank10 = Math.round(bankDeg * 10);
  const qRate = Math.round(rollRateDps);
  const qTas = Math.round(tasFtps);
  const qAccel = onset > 0 ? Math.round(rollAccelDps2) : 0;
  const key = `${qBank10}|${qRate}|${qTas}|${roll.maxRateDps}|${roll.maxAccelDps2}|${onset}|${roll.plannedStop ? 1 : 0}|${qAccel}`;
  const known = rollOutMemo.get(key);
  if (known !== undefined) return known;
  const turned = rollOutTurnDegFresh(qBank10 / 10, qRate, qTas, roll, qAccel);
  if (rollOutMemo.size > 20000) rollOutMemo.clear();
  rollOutMemo.set(key, turned);
  return turned;
}
function rollOutTurnDegFresh(bankDeg, rollRateDps, tasFtps, roll = ROLL, rollAccelDps2 = 0) {
  const onset = roll?.onsetSec > 0;
  let bank = bankDeg, rate = rollRateDps, accel = onset ? rollAccelDps2 : 0, turned = 0;
  for (let n = 0; n < 150 && (Math.abs(bank) > 0.05 || Math.abs(rate) > 0.5 || (onset && Math.abs(accel) > 1)); n++) {
    const opts = onset ? { ...roll, accelDps2: accel } : roll;
    const r = easeRoll(bank, rate, 0, DT, opts);
    turned += turnRateFromBankRadPerSec(Math.max(tasFtps, 1), (bank + r.bankDeg) / 2) * 180 / Math.PI * DT;
    bank = r.bankDeg;
    rate = r.rollRateDps;
    accel = r.rollAccelDps2 ?? 0;
  }
  return turned;
}

/**
 * The bank for a planned turn to `wantedHdg` (TR-95): the whole turn at `bankMax`, then the roll-out started just when
 * the heading still to go is what rolling level will turn, so the wings come level on the heading; once level, small
 * corrections as bankFor makes. `s.rollingOut` remembers that the roll-out has begun, so it is never rolled back in.
 */
export function plannedBank(wantedHdg, s, bankMax, dir = 'left', roll = s.rollLimits ?? ROLL) {
  let err = wrapDeg180(wantedHdg - s.hdg);
  if (dir === 'left' && err > 30) err -= 360;
  if (dir === 'right' && err < -30) err += 360;
  const tas = ktToFtps(iasToTasKt(s.ias, s.alt));
  if (!s.rollingOut && Math.abs(err) > 2) {
    // Rolling level from 60° turns some 10-20°: far from the heading there is nothing to work out yet.
    if (Math.abs(err) > 40) return Math.sign(err) * bankMax;
    // Plus half a step of today's turn, so the roll-out starts on whichever step is nearer the exact moment.
    const lead = rollOutTurnDeg(s.bank, s.rollRate, tas, roll, s.rollAccel ?? 0) + turnRateFromBankRadPerSec(Math.max(tas, 1), s.bank) * 180 / Math.PI * DT / 2;
    if (Math.sign(lead) === Math.sign(err) && Math.abs(err) <= Math.abs(lead)) s.rollingOut = true;
    else return Math.sign(err) * bankMax;
  }
  if (s.rollingOut && Math.abs(s.bank) > CAPTURE_LEVEL_DEG) return 0;
  s.rollingOut = true;
  return bankFor(wantedHdg, s, Math.min(bankMax, 15), dir);
}

/**
 * Plans a turn onto `line` (the owner's ruling; TR-95): flies the turn ahead of time from
 * the pilot's state `s` (place, heading, bank, roll rate, speed, height) in `wind`, rolling in at the roll rate to
 * `bankMax` toward the line's track and out again as bankFor does, and returns how far off the line it would roll out,
 * ft, signed as legOffsetsFt's crossFt (Infinity if it never settles). The circuit starts each turn when this crosses
 * zero, so the roll-out ends on the line on its track with no S-turn back.
 */
function plannedTurnEndCrossFt(line, s, wind, bankMax, dir = 'left', straightFirst = 0, slowing = null, roll = s.rollLimits ?? ROLL) {
  // A light copy of the pilot: level, at today's true airspeed, no points recorded.
  const onset = roll?.onsetSec > 0;
  const g = { x: s.x, y: s.y, hdg: s.hdg, bank: s.bank, rollRate: s.rollRate, rollAccel: onset ? (s.rollAccel ?? 0) : 0, rollLimits: roll, ias: s.ias, alt: s.alt, rollingOut: false };
  const tasKt = iasToTasKt(s.ias, s.alt);
  let v = ktToFtps(tasKt);
  const w = windVectorFtps(wind.windFromDeg, wind.windKt);
  const wt = windTriangle(line.trackDeg, tasKt, wind.windFromDeg, wind.windKt);
  let wantHdg = wt.canHoldTrack ? wt.headingDeg : line.trackDeg;
  const steps = Math.round(CAPTURE_MOST_SEC / DT);
  for (let n = 0; n < steps; n++) {
    // `slowing` (the CT-156's straight-in base turn, randomize.js; TR-201): from `afterSec` on it slows at `decel(ias,
    // alt, g)` (ft/s², as makePilot's step takes it) toward `toKias`, so the turn tightens as flown. Pattern 1 passes none.
    if (slowing && n * DT >= slowing.afterSec && g.ias > slowing.toKias) {
      const accel = Math.max(slowing.decel(g.ias, g.alt, gFromBankDeg(g.bank)), (ktToFtps(iasToTasKt(slowing.toKias, g.alt)) - v) / DT);
      v = Math.max(ktToFtps(40), v + accel * DT);
      g.ias = tasToIasKt(v / KT_TO_FTPS, g.alt);
      const slower = windTriangle(line.trackDeg, v / KT_TO_FTPS, wind.windFromDeg, wind.windKt);
      wantHdg = slower.canHoldTrack ? slower.headingDeg : line.trackDeg;
    }
    const bank = n < straightFirst ? s.bank : plannedBank(wantHdg, g, bankMax, dir, roll);
    const opts = onset ? { ...roll, accelDps2: g.rollAccel } : roll;
    const rolled = easeRoll(g.bank, g.rollRate, bank, DT, opts);
    g.bank = rolled.bankDeg;
    g.rollRate = rolled.rollRateDps;
    g.rollAccel = onset ? (rolled.rollAccelDps2 ?? 0) : 0;
    g.hdg = wrapDeg360(g.hdg + turnRateFromBankRadPerSec(Math.max(v, 1), g.bank) * 180 / Math.PI * DT);
    const h = g.hdg * Math.PI / 180;
    const gx = v * Math.sin(h) + w.x, gy = v * Math.cos(h) + w.y;
    g.x += gx * DT;
    g.y += gy * DT;
    if (n >= straightFirst && Math.abs(wrapDeg180(line.trackDeg - compassDegFromVector(gx, gy))) < CAPTURE_DONE_DEG && Math.abs(g.bank) < CAPTURE_LEVEL_DEG) {
      return legOffsetsFt(line.a, line.b, g).crossFt;
    }
  }
  return Infinity;
}

/** When each line's turn is next worth planning (timeToTurnOnto), by the pilot's step count. */
const planWaits = new WeakMap();
/** The longest wait between looks, steps (2 s): the closing speed changes while a turn onto the leg before it is still going. */
const PLAN_MOST_WAIT_STEPS = 20;

/**
 * Whether to start the planned turn onto `line` now: the aircraft is closing on it inside a generous look-ahead
 * (readyToTurnOnto's lead with some to spare, so the planning runs only near the turn), and the planned turn would roll out on the
 * line or past it.
 */
export function timeToTurnOnto(line, s, wind, bankMax, trackDeg, radiusFt, groundSpeedFtps, lineGroundSpeedFtps, slowing = null, roll = s.rollLimits ?? ROLL) {
  if (!readyToTurnOnto(line, s, trackDeg, radiusFt * 1.3, groundSpeedFtps * 1.5, lineGroundSpeedFtps * 1.5)) return false;
  const side = Math.sign(legOffsetsFt(line.a, line.b, s).crossFt || 1);
  // Far from the moment, the next look waits for about the steps it takes to close the gap (only the planning, not the flying).
  const wait = planWaits.get(line);
  if (wait && wait.k > s.k) return false;
  // The circuit's loop has set this step's bank already, so a turn chosen now starts on the next step.
  const endNow = plannedTurnEndCrossFt(line, s, wind, bankMax, 'left', 1, slowing, roll);
  if (!Number.isFinite(endNow)) return false;
  if (endNow * side <= 0) return true;
  const closingPerStep = groundSpeedFtps * Math.abs(Math.sin(wrapDeg180(trackDeg - line.trackDeg) * Math.PI / 180)) * DT;
  const steps = closingPerStep > 1e-3 ? Math.min(PLAN_MOST_WAIT_STEPS, Math.floor(Math.abs(endNow) / closingPerStep) - 3) : 0;
  if (steps > 0) {
    planWaits.set(line, { k: s.k + steps });
    return false;
  }
  // Turning one step later would roll out past the line: start now if now is the nearer of the two.
  const endLater = plannedTurnEndCrossFt(line, s, wind, bankMax, 'left', 2, slowing, roll);
  return Number.isFinite(endLater) && endLater * side <= 0 && Math.abs(endNow) <= Math.abs(endLater);
}

/**
 * A simulated pilot: flies the T-6 in the air mass with the wind adding to its
 * ground velocity, and records the path. `step` takes the wanted bank and the
 * climb rate and acceleration (true airspeed, ft/s per s) for this moment.
 * Fields in `s.rec` go into every recorded point (the PFL's decision and
 * configuration, pfl.js). `start.perf` is the aircraft's performance set (core
 * aircraft-performance.js), the T-6A's when left out: the envelope gate holds
 * the roll inside that aircraft's stall line (plan Step 5c Phase 2b).
 */
export function makePilot(start, wind) {
  const w = windVectorFtps(wind.windFromDeg, wind.windKt);
  const s = {
    ...start,
    bank: start.bank ?? 0,
    rollRate: start.rollRate ?? 0,
    rollAccel: start.rollAccel ?? start.rollAccelDps2 ?? 0,
    climb: Number.isFinite(start.climb) ? start.climb : (Number.isFinite(start.climbFtps) ? start.climbFtps : 0),
    k: 0,
    src: start.src ?? 0,
    phase: start.phase ?? 'initial',
    tag: undefined,
  };
  const points = [];
  const tasKt = () => iasToTasKt(s.ias, s.alt);
  const record = (extra = {}) => {
    points.push({
      x: s.x, y: s.y, alt: Math.round(s.alt * 10) / 10, kt: Math.round(s.ias * 10) / 10,
      g: Math.round((Number.isFinite(s.g) ? s.g : gFromBankDeg(s.bank)) * 100) / 100, bankDeg: Math.round(s.bank * 10) / 10,
      rollRateDps: Math.round(s.rollRate * 10) / 10,
      rollAccelDps2: Math.round((s.rollAccel ?? 0) * 10) / 10,
      src: s.src, phase: s.phase, headingDeg: s.hdg, tag: s.tag, ...s.rec, ...extra,
    });
  };
  const ground = () => {
    const v = ktToFtps(tasKt());
    const h = s.hdg * Math.PI / 180;
    return { x: v * Math.sin(h) + w.x, y: v * Math.cos(h) + w.y };
  };
  const trackDeg = () => { const g = ground(); return compassDegFromVector(g.x, g.y); };
  const groundSpeedFtps = () => { const g = ground(); return Math.hypot(g.x, g.y); };
  const headingFor = (track) => {
    const wt = windTriangle(track, tasKt(), wind.windFromDeg, wind.windKt);
    return wt.canHoldTrack ? wt.headingDeg : track;
  };
  /**
   * One pilot step. `climbFtps` is the wanted true climb rate and `accelFtps2` the true airspeed rate. The climb rate
   * changes only as fast as the G the pilot pulls can turn the flight path (point mass, coordinated, TR-284; the review P3
   * 3.1): V·γ̇ = g·(n·cosφ − cosγ), so dḣ/dt = V̇·sinγ + g·cosγ·(n·cosφ − cosγ), with n between `minPushG` and
   * `maxPullG`. `opts`:
   *  - maxPullG: the most G the pilot pulls (default 1/cosφ + 0.5, est.: the old 0.5 G vertical step at wings level,
   *    TR-272/TR-281). Always capped by the stall line (stallLimitGFor; landing flap's when the configuration is
   *    unknown, the loosest) and perf.limits.maxG, which are physical.
   *  - minPushG: the least G the pilot pushes to (default 0.5, est.; the physical floor is perf.limits.minG).
   *  - maxClimbG: Infinity: no limit here at all, for a caller whose own model already holds the G inside the
   *    envelope and builds it smoothly (the PFL zoom and glide: TR-51's 2 G at 2 G/s, its own stall line), so its
   *    flight path angle and the one flown never part (F-02).
   *  - gOnsetGps: when given, G changes by at most this per second.
   *  - climbSec: when given, the climb closes on the wanted one over about this long, s, and minPushG defaults to half a
   *    G under the turn's own G (1/cosφ − 0.5) in place of 0.5, as maxPullG is half a G over it (flyPowerClimb).
   *  - energyAccel: true when the caller's accel was worked out for the wanted climb from excess thrust (accelFor,
   *    powerClimb): climb it could not make goes back into speed, accel += g·(wanted − actual)/V. Off by default,
   *    since a speed-hold accel ((wanted − tas)/DT) must not be corrected.
   * The true G (n) is kept as s.g and recorded as each point's g.
   */
  function step(targetBank, climbFtps, accelFtps2, roll = s.rollLimits ?? ROLL, opts = {}) {
    const tasFtps = ktToFtps(tasKt());
    const rolled = gateRoll(s.bank, s.rollRate, targetBank, DT, roll, tasFtps, s.ias, s.perf, s.rollAccel, s.configName ?? null);
    s.bank = Math.abs(rolled.bankDeg) < 1e-9 ? 0 : rolled.bankDeg;
    s.rollRate = Math.abs(rolled.rollRateDps) < 1e-9 ? 0 : rolled.rollRateDps;
    s.rollAccel = Math.abs(rolled.rollAccelDps2 ?? 0) < 1e-9 ? 0 : rolled.rollAccelDps2;
    const v = tasFtps;
    s.hdg = wrapDeg360(s.hdg + turnRateFromBankRadPerSec(Math.max(v, 1), s.bank) * 180 / Math.PI * DT);
    const g = ground();
    s.x += g.x * DT;
    s.y += g.y * DT;
    // Vertical: the climb-rate change the G available at this bank allows (TR-284).
    const perf = s.perf ?? T6A_PERFORMANCE;
    const cosPhi = Math.max(0.05, Math.cos(s.bank * Math.PI / 180));
    const sinGam = clamp(s.climb / Math.max(v, 1), -1, 1);
    const cosGam = Math.sqrt(1 - sinGam * sinGam);
    const unlimited = opts.maxClimbG === Infinity;
    const pilotPull = opts.maxPullG ?? (unlimited ? Infinity : 1 / cosPhi + 0.5); // est. (keeps TR-281's 0.5 G at wings level)
    const stallG = stallLimitGFor(s.ias, perf, s.configName ?? 'landing');
    const onConcrete = s.alt <= THRESHOLD_DATA_ELEV_FT + 1.5; // landing gear supports 1 G weight on runway during slow ground roll (TR-284)
    let nMax = Math.min(pilotPull, onConcrete ? Math.max(1, stallG) : stallG, perf.limits?.maxG ?? Infinity);
    let nMin = Math.max(opts.minPushG ?? (unlimited ? -Infinity : opts.climbSec > 0 ? 1 / cosPhi - 0.5 : 0.5), perf.limits?.minG ?? -Infinity); // 0.5 G est.
    const nNow = Number.isFinite(s.g) ? s.g : 1 / cosPhi;
    if (opts.gOnsetGps > 0) {
      nMax = Math.min(nMax, nNow + opts.gOnsetGps * DT);
      nMin = Math.max(nMin, nNow - opts.gOnsetGps * DT);
    }
    if (nMax < nMin) nMax = nMin;
    const vDotTerm = clamp(accelFtps2, -G_FTPS2, G_FTPS2) * sinGam; // V̇·sinγ, V̇ held to ±1 g so a speed-hold accel can't skew it
    const climbLo = s.climb + (vDotTerm + G_FTPS2 * cosGam * (nMin * cosPhi - cosGam)) * DT;
    const climbHi = s.climb + (vDotTerm + G_FTPS2 * cosGam * (nMax * cosPhi - cosGam)) * DT;
    const wantClimb = opts.climbSec > 0 ? s.climb + (climbFtps - s.climb) * Math.min(1, DT / opts.climbSec) : climbFtps;
    const actualClimb = unlimited ? climbFtps : clamp(wantClimb, climbLo, climbHi);
    // The G flown: n = ((ḧ − V̇·sinγ)/(g·cosγ) + cosγ)/cosφ.
    s.g = ((actualClimb - s.climb) / DT - vDotTerm) / (G_FTPS2 * Math.max(cosGam, 0.05)) / cosPhi + cosGam / cosPhi;
    if (opts.energyAccel === true) accelFtps2 += G_FTPS2 * (climbFtps - actualClimb) / Math.max(v, 1);
    s.climb = actualClimb;
    s.alt += actualClimb * DT / heightFactor(s.alt); // climbFtps is true; the altimeter moves less on a hot day, more on a cold one (TR-77)
    const newTas = Math.max(ktToFtps(40), v + accelFtps2 * DT);
    s.ias = tasToIasKt(newTas / KT_TO_FTPS, s.alt);
    s.k++;
    if (s.k % RECORD_EVERY === 0) record();
  }
  /** Marks a new piece of the path (a new route point or phase), with a point exactly where it starts. */
  function mark(fields) {
    Object.assign(s, fields);
    record();
  }
  return { s, points, step, mark, record, tasKt, trackDeg, groundSpeedFtps, headingFor, wind: w };
}

/** makePilot step options for an accel worked out from excess thrust for the wanted climb (TR-284). */
export const ENERGY_STEP = Object.freeze({ energyAccel: true });

/** Turn radius at a bank and true airspeed: the radius a steady turn flies through the air. */
function leadRadiusFt(tasKt, bankDeg) {
  return turnRadiusFromBankFt(ktToFtps(tasKt), bankDeg);
}

/**
 * Full-power excess thrust ÷ weight on today's day (F-06, TR-284): uses the day's density ratio (densityRatioAt) when
 * temperature deviates from ISA, and the default ISA call when temperatureKey() === 0 so standard-day runs stay bit-exact.
 */
export function dayExcessThrust(ias, alt, g, perf = T6A_PERFORMANCE) {
  return temperatureKey() === 0
    ? perf.excessThrustPerWeight(ias, alt, g)
    : perf.excessThrustPerWeight(ias, alt, g, densityRatioAt(alt));
}

/** Full-power level acceleration and climb, as true airspeed rate (ft/s²) for a climb rate, at this G. `perf`: the aircraft's set, the T-6A's unless given. */
export function accelFor(ias, alt, g, climbFtps, perf = T6A_PERFORMANCE) {
  const tas = ktToFtps(iasToTasKt(ias, alt));
  return G_FTPS2 * (dayExcessThrust(ias, alt, g, perf) - climbFtps / tas);
}

/** Idle deceleration (drag only, ft/s²): includes induced drag at G, but no prop drag at idle , so it underestimates the drag (an estimate). */
export function idleDecel(ias, alt, g, perf = T6A_PERFORMANCE) {
  return -G_FTPS2 * perf.dragPerWeight(ias, alt, g);
}

/**
 * Ground-roll acceleration during a touch-and-go, ft/s²: throttle advances smoothly from near idle (0.2, est.) to full
 * power (1.0) over ~2.2 s (est.) less an estimated 0.025 G (est.) rolling resistance, using the aircraft's own
 * performance set.
 */
export function tgRollAccelFtps2(ias, alt, rollSec, perf = T6A_PERFORMANCE) {
  const throttle = clamp(0.2 + 0.8 * rollSec / 2.2, 0.2, 1); // 2.2 s throttle spool, est.
  if (temperatureKey() === 0) {
    const tasKt = iasToTasKt(ias, alt);
    return G_FTPS2 * (perf.excessFnFor(throttle)(tasKt, alt, 1) - 0.025); // 0.025 G rolling resistance, est.
  }
  const ex = throttle * perf.thrustPerWeight(ias, alt, densityRatioAt(alt)) - perf.dragPerWeight(ias, alt, 1);
  return G_FTPS2 * (ex - 0.025); // 0.025 G rolling resistance, est.
}

/**
 * Full power toward `kias`, climbing to `toAltFt` with a smooth level-off (LEVEL_OFF_SEC): above `kias`
 * the extra speed is traded for height over about ZOOM_SEC, and once held level by the level-off the
 * power comes back, down to idle, to slow toward it; below `kias` it climbs at half the full-power rate
 * while it speeds up. The climb comes from excess thrust at the turn's real G (spec item 16). Used by
 * the climb to High Key and the closed pattern. Returns { climb, accel, climbMax } (ft/s, ft/s², ft/s).
 * The pilot's own performance set (makePilot's start.perf, the T-6A's when it has none) gives the thrust and drag.
 * `g`: the G to work the climb out at (the bank now's unless given).
 */
export function powerClimb(pilot, kias, toAltFt, g = gFromBankDeg(pilot.s.bank)) {
  const { s } = pilot;
  const perf = s.perf ?? T6A_PERFORMANCE;
  const v = ktToFtps(pilot.tasKt());
  const levelCap = Math.max(0, (toAltFt - s.alt) / LEVEL_OFF_SEC);
  const climbMax = Math.max(0, dayExcessThrust(s.ias, s.alt, g, perf)) * v;
  let climb, accel;
  if (s.ias > kias + 0.5) {
    const decel = -(s.ias - kias) * KT_TO_FTPS / ZOOM_SEC;
    climb = Math.min(v * (dayExcessThrust(s.ias, s.alt, g, perf) - decel / G_FTPS2), levelCap);
    const toTarget = (ktToFtps(iasToTasKt(kias, s.alt)) - v) / DT;
    accel = Math.min(accelFor(s.ias, s.alt, g, climb, perf), Math.max(idleDecel(s.ias, s.alt, g, perf), toTarget));
  } else if (s.ias < kias - 0.5) {
    climb = Math.min(levelCap, climbMax * 0.5);
    accel = accelFor(s.ias, s.alt, g, climb, perf);
  } else {
    climb = Math.min(levelCap, climbMax);
    // Holding the speed takes power; in a turn too hard for full power to hold it (no excess thrust at this G, as a
    // breakout at up to 80° bank), it bleeds (standard aerodynamics: drag at G above full-power thrust).
    accel = Math.min(0, accelFor(s.ias, s.alt, g, climb, perf));
  }
  return { climb, accel, climbMax };
}

/**
 * How the pilot handles the climb in a climbing turn (step's options): the climb changes over about climbSec, s, and the G
 * stays within half a G of the turn's own, so a hard turn isn't let go and pulled again when the climb it can hold drops
 * as the bank builds. An estimate. Climb it could not make goes back into speed.
 */
const CLIMBING_TURN_STEP = Object.freeze({ ...ENERGY_STEP, climbSec: 2 });

/**
 * One step of a climbing turn at full power toward `bank`: powerClimb's climb, but no more than the turn being rolled into
 * leaves room for (its G at the wanted bank, or the bank now if that is steeper), so the pilot doesn't start a climb the
 * hard turn can't hold. A turn too hard to climb in is held level and pays for it in speed; it never dives. Used by the
 * breakout, the closed pattern and the climb to High Key. `roll`: the roll limits (step's, when left out). Returns powerClimb's { climb, accel, climbMax }.
 */
export function flyPowerClimb(pilot, bank, kias, toAltFt, roll = undefined) {
  const { s } = pilot;
  const now = powerClimb(pilot, kias, toAltFt);
  const inTurn = powerClimb(pilot, kias, toAltFt, gFromBankDeg(Math.max(Math.abs(bank), Math.abs(s.bank))));
  const climb = Math.max(0, Math.min(now.climb, inTurn.climb));
  // The speed pays for the G flown now, not the G to come: what the climb leaves over (or takes) goes to it.
  const accel = now.accel - G_FTPS2 * (climb - now.climb) / ktToFtps(pilot.tasKt());
  pilot.step(bank, climb, accel, roll, CLIMBING_TURN_STEP);
  return { climb, accel, climbMax: now.climbMax };
}

/**
 * Speed in the break, KIAS, at a fraction of the 180° turn: today's curve,
 * 220 × e^(−0.452 u), about 140 at the end (Traffic spec 3.7, "Break deceleration
 * (preserved)"). The owner: the rollout downwind is about 140 (08:43Z, 4 Oct).
 * Idle drag alone rolls out near 160 KIAS because the drag model has no prop
 * drag at idle, so it does not replace this curve yet. `fromKias` is the speed
 * the break starts at: the CT-156's 220 unless given; the CT-102B Astra II's
 * 180 slows on the same curve to about 115 (spec 4.19 item 2).
 * @param {number} turnedDeg @param {number} [fromKias]
 */
export function breakKias(turnedDeg, fromKias = CIRCUIT.patternKias) {
  return fromKias * Math.exp(-0.452 * clamp(turnedDeg / 180, 0, 1));
}

/**
 * The numbers the break, the downwind, the final turn and the final are flown with (flyInner): the CT-156's, each
 * CIRCUIT's or airfield.js's with its source there. The CT-102B Astra II passes its own (astra-circuit.js). `src`
 * numbers the route points the pieces start at (Pattern 1's 9 to 12); `downwindLine` false: the break rolls out
 * aiming at the perch and the downwind flies at it (the CT-156's way).
 * @typedef {{ patternAltFt: number, patternKias: number, breakBankDeg: number, finalTurnKias: number, finalTurnBankDeg: number,
 *   thresholdKias: number, perf?: any, downwindLine: boolean, src: { break: number, downwind: number, perch: number, window: number } }} PatternNumbers
 * @type {Readonly<PatternNumbers>}
 */
export const CT156_INNER = Object.freeze({
  patternAltFt: PATTERN_ALT_FT,
  patternKias: CIRCUIT.patternKias,
  breakBankDeg: CIRCUIT.patternBankDeg,
  finalTurnKias: CIRCUIT.finalTurnKias,
  finalTurnBankDeg: CIRCUIT.finalTurnBankDeg,
  thresholdKias: CIRCUIT.thresholdKias,
  touchdownKias: CIRCUIT.touchdownKias,
  tgRotateKias: CIRCUIT.tgRotateKias,
  tgRollSec: CIRCUIT.tgRollSec,
  perf: undefined,
  downwindLine: false,
  src: Object.freeze({ break: 9, downwind: 10, perch: 11, window: 12 }),
});

/** Seconds the break's 180° turn takes in calm air, flown the same way as in the circuit, with numbers `k` (CT156_INNER's shape). */
const turnSecCache = new Map(); // true airspeeds, so redone when the temperature changes
function breakTurnSec(k = CT156_INNER) {
  const key = `break|${temperatureKey()}|${k.patternKias}|${k.breakBankDeg}|${k.patternAltFt}`;
  if (turnSecCache.has(key)) return turnSecCache.get(key);
  let hdg = 0, turned = 0, t = 0;
  while (turned < 180 && t < 120) {
    const ias = breakKias(turned, k.patternKias);
    const v = ktToFtps(iasToTasKt(ias, k.patternAltFt));
    const d = turnRateFromBankRadPerSec(v, k.breakBankDeg) * 180 / Math.PI * DT;
    turned += d; hdg += d; t += DT;
  }
  if (turnSecCache.size > 50) turnSecCache.clear();
  turnSecCache.set(key, t);
  return t;
}

/** Seconds the final turn's 180° takes in calm air at its speed and bank (the CT-156's 120 KIAS, 35°), at pattern height. */
function finalTurnSec(k = CT156_INNER) {
  const key = `final|${temperatureKey()}|${k.finalTurnKias}|${k.finalTurnBankDeg}|${k.patternAltFt}`;
  if (turnSecCache.has(key)) return turnSecCache.get(key);
  const v = ktToFtps(iasToTasKt(k.finalTurnKias, k.patternAltFt));
  const sec = Math.PI / turnRateFromBankRadPerSec(v, k.finalTurnBankDeg);
  if (turnSecCache.size > 50) turnSecCache.clear();
  turnSecCache.set(key, sec);
  return sec;
}

/**
 * Where the break starts, in feet past the threshold along the runway: 2,000 ft
 * with a 10 kt headwind (SMM 4.17 para 39), later with more headwind and earlier
 * with less (SMM 4.18 para 42).
 *  - Less than 10 kt: the owner's "Same rollout spot" (4 Oct 08:48Z), earlier by
 *    (10 kt − headwind) × the time the break takes.
 *  - More than 10 kt: later in a steady increase, all the way up to the departure
 *    end `runwayFt` (the owner's ruling; TR-84). It moves
 *    by (headwind − 10 kt) × the time the break and the final turn take together, so
 *    the downwind keeps the length it has at 10 kt instead of being squeezed out as
 *    the final turn drifts back in the headwind.
 * `k` is the aircraft's numbers (CT156_INNER's shape): the times are its own break and final turn. The CT-102B Astra II
 * uses this rule with its own times, the working choice until the owner confirms it (spec 4.19 item 2). A Harvard design
 * (harvard-design.js, TR-213) may set `k.breakPastThresholdFt` in place of the 2,000 ft.
 */
export function breakPointAlongFt(headwindKt, runwayFt = Infinity, k = CT156_INNER) {
  const extraKt = headwindKt - CIRCUIT.breakReferenceHeadwindKt;
  const perKt = KT_TO_FTPS * (extraKt > 0 ? breakTurnSec(k) + finalTurnSec(k) : breakTurnSec(k));
  return Math.min(runwayFt, (k.breakPastThresholdFt ?? CIRCUIT.breakPastThresholdFt) + extraKt * perKt);
}

/**
 * Builds Pattern 1's path for a wind. `points` are the route's points (0 the
 * threshold, 1 the departure end, 4-9 the fixed legs, 12 the window). Returns
 * { track, perch } where track is [{ x, y, alt, kt, g, src, phase, headingDeg, tag }]. `k` is the numbers the break, final
 * turn and final are flown with: CT156_INNER's, or a Harvard design's (harvard-design.js harvardNumbersOf, TR-213), which
 * may also set the pattern height and the crosswind turn's rule (flyOuter). `solve`, when given, finds the perch and the
 * final turn's numbers in place of the perch search (the Harvard's set circuit downwind with its bank solved, map ticket 44:
 * astra-circuit.js solveFinalTurn, passed in by route.js so this file never imports the Grob's); the answer's `numbers`
 * are then the ones every other path of this circuit flies.
 */
export function buildCircuit(points, windFromDeg = 360, windKt = 0, k = CT156_INNER, solve = null) {
  const wind = { windFromDeg, windKt };
  const th = points[0], dep = points[1], win = points[12];
  const centre = lineOf(th, dep);
  const rwyTrack = centre.trackDeg;
  const headwindKt = windKt * Math.cos((windFromDeg - rwyTrack) * Math.PI / 180);
  const breakAlong = breakPointAlongFt(headwindKt, Math.hypot(dep.x - th.x, dep.y - th.y), k);

  // The perch: start from the route's perch, fly the break, downwind and final
  // turn, and move the perch by the miss at the window until the rollout is there.
  // The outer part first: the break starts from exactly where, and how, it reached the break point,
  // so the path has no step or backtrack there (the owner's ruling: smooth transitions).
  let outer = flyOuter(points, centre, breakAlong, wind, null, k);
  const flyTry = (tryPerch, kk, last) => flyInner(points, centre, breakAlong, tryPerch, wind, last?.finalTurnFt, outer.end, { numbers: kk });
  let found = solve ? solve(points, win, k, flyTry) : findPerch(points[11], win, (tryPerch, last) => flyTry(tryPerch, k, last));
  // Reseat touch-and-go rollout start onto the wind-adjusted touchdown spot. Because flyOuter ends cleanly
  // interpolated at breakAlong, outer2.end matches outer1.end and keeps the existing inner solution exact (0.00 ft wrapGap).
  const actualTd = found.inner.track.at(-1);
  if (actualTd && outer.track[0] && Math.hypot(actualTd.x - outer.track[0].x, actualTd.y - outer.track[0].y) > 0.5) {
    const prevEnd = outer.end;
    outer = flyOuter(points, centre, breakAlong, wind, null, k, ROUTINE_ROLL, { x: actualTd.x, y: actualTd.y, ias: actualTd.kt });
    const endDriftFt = Math.hypot(outer.end.x - prevEnd.x, outer.end.y - prevEnd.y);
    if (endDriftFt > 1.5) {
      found = solve ? solve(points, win, k, flyTry) : findPerch(points[11], win, (tryPerch, last) => flyTry(tryPerch, k, last));
      const td2 = found.inner.track.at(-1);
      if (td2 && outer.track[0] && Math.hypot(td2.x - outer.track[0].x, td2.y - outer.track[0].y) > 0.5) {
        outer = flyOuter(points, centre, breakAlong, wind, null, k, ROUTINE_ROLL, { x: td2.x, y: td2.y, ias: td2.kt });
      }
    }
  }
  const { perch, inner } = found;
  // The inner part starts at the outer part's last point. The route reads a point from the leg that
  // ends at it, so that last point takes the break's phase: an aircraft started "at the break" is in the break.
  const outerTrack = outer.track.slice();
  const last = outerTrack.length - 1;
  if (last >= 0) outerTrack[last] = { ...outerTrack[last], phase: inner.track[0]?.phase ?? outerTrack[last].phase };
  return { track: [...outerTrack, ...inner.track], perch, breakAlongFt: breakAlong, numbers: found.numbers ?? k, missFt: found.missFt, tight: found.tight ?? null };
}

/**
 * The perch search: starting from `perch0`, flies `flyTry(perch, lastTry)` (it returns flyInner's { rollout,
 * finalTurnFt, ... }) and moves the perch by the miss at the window `win` until the final turn rolls out there.
 * Each try moves the perch by part of the miss, never more than PERCH_MOST_STEP_FT: in a strong wind a whole
 * miss overshoots (the break rolls out aiming at the perch, so moving the perch moves the rollout back the
 * other way), and the tries swung a few hundred feet either side and jumped between winds a knot apart
 * (the owner's ruling). The best try is kept: returns { missFt, perch, inner }, inner being that try.
 * Shared by Pattern 1 and the CT-102B Astra II's pattern (astra-circuit.js).
 */
export function findPerch(perch0, win, flyTry) {
  let perch = { x: perch0.x, y: perch0.y };
  let inner = null, best = null;
  for (let i = 0; i < PERCH_TRIES; i++) {
    inner = flyTry(perch, inner);
    const miss = { x: win.x - inner.rollout.x, y: win.y - inner.rollout.y };
    const missFt = inner.finalTurnFt != null ? Math.hypot(miss.x, miss.y) : Infinity;
    if (!best || missFt < best.missFt) best = { missFt, perch, inner };
    if (missFt < 5) break;
    const k = PERCH_STEP_SHARE * Math.min(1, PERCH_MOST_STEP_FT / Math.max(1, PERCH_STEP_SHARE * Math.hypot(miss.x, miss.y)));
    perch = { x: perch.x + miss.x * k, y: perch.y + miss.y * k };
  }
  return best;
}

/**
 * A go-around flown from an aircraft's state `from` = { x, y, alt, kias,
 * headingDeg, bankDeg } in a wind, onto Pattern 1's outer downwind (see
 * flyOuter). `sideFt` moves the line it flies up the runway that far to the
 * right of the runway track (the deconfliction's move-over toward the inner
 * runway, SMM 4.21 paras 50-51). `levelAltFt`, when given, is the height the
 * move-over adds power and levels at, coming down to it on a 3° path (an
 * estimate) if it is higher, until the upwind end (the owner's ruling).
 * `holdKias`, when given, is the speed it slows or speeds up to and holds until
 * the upwind end, the overshoot (the move-over's 120 KIAS: 
 * the owner's ruling); without it a go-around speeds up toward pattern speed. Past the
 * upwind end a move-over eases back onto the runway centreline and flies the
 * circuit's own climb-out line (the owner's ruling; TR-94).
 * `k`: Pattern 1's numbers (its pattern height, TR-213); the 2,500 ft level-off stays fixed (the co-author's ruling).
 * Returns the path [{ x, y, alt, kt, g, src, phase, headingDeg }].
 */
export function buildGoAround(points, from, windFromDeg = 360, windKt = 0, sideFt = 0, levelAltFt = null, holdKias = null, k = CT156_INNER, opts = undefined) {
  const rwy = lineOf(points[0], points[1]);
  const runwayLen = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
  const r = (rwy.trackDeg + 90) * Math.PI / 180;
  const shift = (p) => ({ ...p, x: p.x + sideFt * Math.sin(r), y: p.y + sideFt * Math.cos(r) });
  const centre = sideFt ? lineOf(shift(points[0]), shift(points[1])) : rwy;
  const holdOffsetUntilAlongFt = sideFt && Number.isFinite(opts?.holdOffsetUntilAlongFt) ? opts.holdOffsetUntilAlongFt : null;
  const startAlong = legOffsetsFt(points[0], points[1], from).alongFt;
  const overshootAlongFt = levelAltFt != null ? 0.5 * runwayLen : runwayLen;
  const initStage = startAlong >= overshootAlongFt
    ? (levelAltFt == null && from.kias > CIRCUIT.climbKias ? 'zoom' : 'climbOut')
    : 'goAround';
  const initSrc = startAlong >= runwayLen ? 1 : 0;
  const initPhase = opts?.phase ?? (startAlong >= runwayLen ? 'climb' : 'go_around');
  const start = {
    x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0,
    rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0,
    climbFtps: from.climbFtps ?? from.climb ?? 0,
    levelAltFt, holdKias, backTo: rwy, holdOffsetUntilAlongFt, crosswindAfterAlongFt: opts?.crosswindAfterAlongFt,
    stage: initStage, src: initSrc, phase: initPhase,
  };
  return flyOuter(points, centre, 0, { windFromDeg, windKt }, start, k).track;
}

/** Q1 (the owner's ruling): Low Approach — levels at 2,100 ft / 120 KIAS to departure end (centerline or offset), then climbs out onto outer downwind. */
export function buildLowApproach(points, from, windFromDeg = 360, windKt = 0, { sideFt = 0, levelAltFt = 2100, holdKias = CIRCUIT.finalTurnKias, numbers = CT156_INNER, holdOffsetUntilAlongFt = null, phase = null } = {}) {
  return buildGoAround(points, from, windFromDeg, windKt, sideFt, levelAltFt, holdKias, numbers, { holdOffsetUntilAlongFt, phase });
}

/** Q1 (the owner's ruling): Move-Over — offsets to sideFt (+897 ft right toward 29R or -897 ft left of left) at 2,100 ft / 120 KIAS to departure end, then climbs out onto outer downwind. */
export function buildMoveOver(points, from, windFromDeg = 360, windKt = 0, { sideFt = 0, levelAltFt = 2100, holdKias = CIRCUIT.finalTurnKias, numbers = CT156_INNER, holdOffsetUntilAlongFt = null, phase = null } = {}) {
  return buildGoAround(points, from, windFromDeg, windKt, sideFt, levelAltFt, holdKias, numbers, { holdOffsetUntilAlongFt, phase });
}

/**
 * A fly-through from initial / break (BUG-01, 
 * the owner's ruling): holds the 29L centreline
 * maintaining altitude (never descending below pattern height) at pattern speed to the departure end, immediately
 * executes a 90° left turn maintaining altitude onto crosswind, and ends settled on Pattern 1's outer downwind.
 */
export function buildFlyThrough(points, from, windFromDeg = 360, windKt = 0, k = CT156_INNER) {
  const rwy = lineOf(points[0], points[1]);
  const targetAltFt = Math.max(k.patternAltFt ?? PATTERN_ALT_FT, from.alt);
  const start = {
    x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0,
    rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0,
    climbFtps: from.climbFtps ?? from.climb ?? 0,
    stage: 'flyThrough', phase: 'go_around', flyThroughAltFt: targetAltFt,
  };
  return flyOuter(points, rwy, 0, { windFromDeg, windKt }, start, k).track;
}

/**
 * Shallowest and steepest final-turn bank angles allowed when modulating an extended-downwind final turn onto the
 * extended centreline, degrees (est.; within CT-156 45–60° and CT-102B 45° limits).
 */
export const EXTEND_BANK_MIN_DEG = 20;
export const EXTEND_BANK_MAX_DEG = 45;

/**
 * Shared extended-downwind final-turn solver (TR-250; the owner's ruling): extends the downwind past `perch` by
 * `extendFt`, modulates the final-turn bank within `[EXTEND_BANK_MIN_DEG, EXTEND_BANK_MAX_DEG]` (with a lateral perch
 * fallback only if clamped in extreme winds), and locks the final-turn distance guess and exact 3° glide-path rollout
 * altitude so the turn rolls out cleanly on extended centreline and directly on the 3° glide path without early
 * level-off. Shared by `buildExtendedDownwind` (CT-156) and `buildAstraExtendedDownwind` (CT-102B).
 */
export function solveExtendedDownwind(points, from, windFromDeg, windKt, perch, extendFt, joinBeforeWindowFt = 1000, numbers = CT156_INNER, win = points[12], bankComp = 1.0) {
  const th = points[0], dep = points[1], centre = lineOf(th, dep);
  const back = (centre.trackDeg + 180) * Math.PI / 180;
  const extended = { x: perch.x + extendFt * Math.sin(back), y: perch.y + extendFt * Math.cos(back) };
  const windowFt = Math.hypot(win.x - th.x, win.y - th.y);
  const aim = aimPointOf(th, dep);
  const glideSlope = Math.max(0, (win.alt - THRESHOLD_DATA_ELEV_FT) / Math.max(1, Math.hypot(win.x - aim.x, win.y - aim.y)));
  const targetAltFor = (ro) => Math.min(from.alt, THRESHOLD_DATA_ELEV_FT + glideSlope * Math.hypot(ro.x - aim.x, ro.y - aim.y));
  const start = {
    x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0,
    rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0,
    climbFtps: from.climbFtps ?? from.climb ?? 0,
  };
  const wind = { windFromDeg, windKt };
  const runTry = (bankDeg, tryPerch, ftGuess, endAlt) => {
    const inner = flyInner(points, centre, 0, tryPerch, wind, ftGuess, start, {
      startStage: 'downwind',
      finalTurnFromAlt: from.alt,
      finalTurnEndAlt: endAlt,
      stopToGoFt: windowFt - joinBeforeWindowFt,
      numbers: bankDeg === numbers.finalTurnBankDeg ? numbers : { ...numbers, finalTurnBankDeg: bankDeg },
      window: win,
    });
    const crossFt = legOffsetsFt(th, dep, inner.rollout).crossFt;
    return { inner, crossFt, bankDeg, tryPerch: { x: tryPerch.x, y: tryPerch.y }, endAlt, ftGuess };
  };

  // Fast single-pass path when not extending (keeps sim.js per-tick probe fast during Monte Carlo).
  const endAlt0 = Math.min(from.alt, THRESHOLD_DATA_ELEV_FT + glideSlope * (Math.hypot(win.x - aim.x, win.y - aim.y) + Math.max(0, extendFt)));
  const partialComp = Number.isFinite(bankComp) && bankComp < 0.999;
  let displaced = false;
  let activePerch = extended;
  if (partialComp) {
    const fromCross = legOffsetsFt(th, dep, from).crossFt;
    const perchCross = legOffsetsFt(th, dep, extended).crossFt;
    displaced = Math.abs(fromCross - perchCross) > 30;
    if (displaced) {
      activePerch = { x: extended.x, y: extended.y };
      moveAcross(activePerch, th, dep, fromCross - perchCross);
    }
  }
  if (!(extendFt > 0) && !displaced) {
    const plain = runTry(numbers.finalTurnBankDeg, extended, null, endAlt0);
    return { track: plain.inner.track, rollout: plain.inner.rollout, rolloutSec: plain.inner.rolloutSec, endSec: plain.inner.endSec };
  }

  const bank0 = clamp(numbers.finalTurnBankDeg, EXTEND_BANK_MIN_DEG, EXTEND_BANK_MAX_DEG);
  let prev = runTry(bank0, activePerch, null, endAlt0);
  let prev2 = null;
  let best = null;
  let hitClamp = false;
  const rankOf = (t) => (!t || t.inner.finalTurnFt == null ? 0 : (t.ftGuess == null ? 1 : 2));
  const acceptBest = (cand) => {
    const cRank = rankOf(cand), bRank = rankOf(best);
    if (!best || cRank > bRank || (cRank === bRank && Math.abs(cand.crossFt) < Math.abs(best.crossFt))) best = cand;
  };
  acceptBest(prev);

  for (let pass = 1; pass <= 5; pass++) {
    const ftGuess = prev.inner.finalTurnFt;
    const endAlt = targetAltFor(prev.inner.rollout);
    let nextBank = bank0;
    if (pass === 1) {
      if (Math.abs(prev.crossFt) > 5) {
        const dir = prev.crossFt > 0 ? 3 : -3;
        nextBank = clamp(bank0 + dir, EXTEND_BANK_MIN_DEG, EXTEND_BANK_MAX_DEG);
        if (nextBank === bank0) nextBank = clamp(bank0 - dir, EXTEND_BANK_MIN_DEG, EXTEND_BANK_MAX_DEG);
      }
    } else if (Math.abs(prev.crossFt) <= 5) {
      nextBank = prev.bankDeg;
    } else {
      let rawStep;
      if (Math.abs(prev.bankDeg - prev2.bankDeg) > 0.05 && (prev.crossFt - prev2.crossFt) / (prev.bankDeg - prev2.bankDeg) < -1) {
        rawStep = -prev.crossFt * (prev.bankDeg - prev2.bankDeg) / (prev.crossFt - prev2.crossFt);
      } else {
        rawStep = prev.crossFt > 0 ? 2.5 : -2.5;
      }
      const step = clamp(rawStep, -6, 6);
      nextBank = clamp(prev.bankDeg + step, EXTEND_BANK_MIN_DEG, EXTEND_BANK_MAX_DEG);
    }
    const cand = runTry(nextBank, activePerch, ftGuess, endAlt);
    acceptBest(cand);
    const altSettled = Math.abs(targetAltFor(cand.inner.rollout) - endAlt) <= 2;
    const ftSettled = ftGuess != null && cand.inner.finalTurnFt != null && Math.abs(cand.inner.finalTurnFt - ftGuess) <= 30;
    const saturatedAtClamp = (nextBank === EXTEND_BANK_MAX_DEG && cand.crossFt > 5) || (nextBank === EXTEND_BANK_MIN_DEG && cand.crossFt < -5);
    if (saturatedAtClamp) hitClamp = true;
    prev2 = prev;
    prev = cand;
    if ((Math.abs(cand.crossFt) <= 5 || saturatedAtClamp) && altSettled && ftSettled) break;
  }

  if (!partialComp && best && (hitClamp || best.bankDeg === EXTEND_BANK_MIN_DEG || best.bankDeg === EXTEND_BANK_MAX_DEG) && Math.abs(best.crossFt) > 15) {
    const tryPerch = { x: extended.x, y: extended.y };
    let cur = best;
    for (let i = 0; i < 3; i++) {
      moveAcross(tryPerch, th, dep, clamp(-cur.crossFt * 0.75, -1500, 1500));
      const cand = runTry(cur.bankDeg, tryPerch, cur.inner.finalTurnFt ?? best.inner.finalTurnFt, targetAltFor(cur.inner.rollout));
      acceptBest(cand);
      cur = cand;
      if (Math.abs(cand.crossFt) <= 5) break;
    }
  }

  let chosen = best ?? prev;
  if (partialComp) {
    const solvedBank = chosen.bankDeg;
    const effComp = Math.max(0, bankComp);
    const flownBank = clamp(bank0 + effComp * (solvedBank - bank0), EXTEND_BANK_MIN_DEG, EXTEND_BANK_MAX_DEG);
    const finalChosen = runTry(flownBank, activePerch, chosen.inner.finalTurnFt, targetAltFor(chosen.inner.rollout));
    return { track: finalChosen.inner.track, rollout: finalChosen.inner.rollout, rolloutSec: finalChosen.inner.rolloutSec, endSec: finalChosen.inner.endSec };
  }
  const ftStale = chosen.inner.finalTurnFt != null && (chosen.ftGuess == null || Math.abs(chosen.inner.finalTurnFt - chosen.ftGuess) > 30);
  if (Math.abs(targetAltFor(chosen.inner.rollout) - chosen.endAlt) > 3 || ftStale) {
    chosen = runTry(chosen.bankDeg, chosen.tryPerch, chosen.inner.finalTurnFt, targetAltFor(chosen.inner.rollout));
  }
  return { track: chosen.inner.track, rollout: chosen.inner.rollout, rolloutSec: chosen.inner.rolloutSec, endSec: chosen.inner.endSec };
}

/**
 * Spacing on final (TR-R18, the owner's R25; the owner's ruling): an aircraft on the inner downwind
 * flies on past its perch by `extendFt` before it turns final, so it rolls out further out on the
 * centreline, behind the traffic on final. Flown from its state `from` = { x, y, alt, kias,
 * headingDeg, bankDeg } with the same downwind, final turn and final as the circuit; the final turn
 * modulates its bank and comes down continuously to the 3° glide path's height at its rollout instead
 * of the window's height. `perch` is today's built perch. The path stops once it is on Pattern 1's own
 * final, `joinBeforeWindowFt` inside the window, where Pattern 1 carries on.
 * Returns { track, rollout, rolloutSec, endSec }: where it rolled out on final, and the seconds from `from` to
 * the rollout and to the end of the path. `numbers`: Pattern 1's (CT156_INNER, or a Harvard design's, TR-213).
 */
export function buildExtendedDownwind(points, from, windFromDeg, windKt, perch, extendFt, joinBeforeWindowFt = 1000, numbers = CT156_INNER, bankComp = 1.0) {
  return solveExtendedDownwind(points, from, windFromDeg, windKt, perch, extendFt, joinBeforeWindowFt, numbers, points[12], bankComp);
}

/** A later break joins Pattern 1 again this many path points (0.4 s each) after it rolls out on its downwind (as the Astra's ASTRA_JOIN_POINTS: wings level on the line, an engineering choice). */
const LATER_BREAK_JOIN_POINTS = 40;

/**
 * Breaking later for spacing, the CT-156's (the co-author's ruling, issue log G-57, the owner told; TR-212): the Grob's
 * later break (astra-circuit.js buildAstraLaterBreak, map ticket 13) flown with Pattern 1's own pieces. From an aircraft's
 * state `from` = { x, y, alt, kias, headingDeg, bankDeg } on its initial it flies on along the initial as the lap does
 * (flyOuter's initial: the centreline, pattern height, pattern speed) to `breakAlongFt` past the threshold (later than the
 * built circuit's break, by as much as sim.js decides; never past the departure end, TR-84), then the circuit's own break,
 * downwind and final turn aiming at `perch` (flyInner, as buildCircuit flies them, with `numbers`: CT156_INNER unless
 * given). The path stops on the downwind once it is LATER_BREAK_JOIN_POINTS path points past its own roll-out and past
 * `joinAlongFt` (ft past the threshold: just past where the built circuit's break rolls out), where it joins Pattern 1
 * again (sim.js), so spacing on final (the extension, TR-58) still works from the downwind. A downwind shorter than that
 * (a late break into a strong headwind, with the tailwind on the downwind: 16 s there is more than the whole downwind
 * at 290/60) joins halfway along it instead, still before the perch (an engineering choice: flown on to the threshold,
 * the extension could not act on it). Failing both it flies on to the threshold. Nothing here is a second copy of the
 * initial, the break or the downwind.
 * Returns the path [{ x, y, alt, kt, g, bankDeg, src, phase, headingDeg, tag }].
 */
export function buildLaterBreak(points, from, windFromDeg, windKt, perch, breakAlongFt, joinAlongFt = Infinity, numbers = CT156_INNER) {
  const th = points[0], dep = points[1];
  const centre = lineOf(th, dep);
  const wind = { windFromDeg, windKt };
  const start = {
    x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, bank: from.bankDeg ?? 0,
    rollRate: from.rollRateDps ?? from.rollRate ?? 0, rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0,
    climbFtps: from.climbFtps ?? from.climb ?? 0,
    stage: 'initial', phase: 'initial', src: numbers.src.break - 1,
  };
  const initial = flyOuter(points, centre, breakAlongFt, wind, start, numbers); // a Harvard design's pattern height (TR-213)
  const inner = flyInner(points, centre, breakAlongFt, perch, wind, null, initial.end, { numbers });
  // Joined as buildCircuit joins its outer and inner parts: the initial's last point takes the break's phase.
  const first = initial.track.slice();
  if (first.length) first[first.length - 1] = { ...first[first.length - 1], phase: inner.track[0]?.phase ?? first[first.length - 1].phase };
  const path = [...first, ...inner.track];
  const rollout = path.findIndex((q) => q.tag === 'break_rollout');
  if (rollout < 0) return path;
  const joinAt = (from) => path.findIndex((q, i) => i >= from && q.phase === 'downwind' && legOffsetsFt(th, dep, q).alongFt <= joinAlongFt);
  let end = joinAt(rollout + LATER_BREAK_JOIN_POINTS);
  if (end < 0) end = joinAt(rollout + Math.floor((path.findLastIndex((q) => q.phase === 'downwind') - rollout) / 2));
  return end > 0 ? path.slice(0, end + 1) : path;
}

/**
 * From the threshold round the outer pattern to the break point. With
 * `goAround` set to an aircraft's state ({ x, y, alt, ias, hdg, bank }) it flies
 * a go-around from there instead (Traffic spec 4.10; 
 * the owner's ruling): full power straight ahead on the runway track, level at 2,500 ft to
 * the upwind end and speeding up, then trading that speed for height, then the
 * take-off climb-out and crosswind turn; it stops once settled on the outer
 * downwind, where it joins Pattern 1. With `goAround.stage` 'initial' (and its
 * `phase` and `src`) it flies on from that state along the initial instead, as
 * the lap's own initial, to the break point `breakAlong` (buildLaterBreak).
 */
function flyOuter(points, centre, breakAlong, wind, goAround = null, k = CT156_INNER, roll = ROUTINE_ROLL, touchdownStart = null) {
  const th = points[0];
  // Pattern height (a Harvard design's, TR-213; airfield.js's 3,500 ft otherwise) and the crosswind turn's rule (map ticket
  // 45: 'height-and-speed', today's, on reaching pattern speed at pattern height; or 'ground-point', on reaching
  // k.crosswindTurnAlongFt past the threshold, never before the departure end, as the Grob's: astra-circuit.js).
  const patternAltFt = k.patternAltFt ?? PATTERN_ALT_FT;
  const atCrosswindPoint = () => k.crosswindTurnRule === 'ground-point' && legOffsetsFt(th, points[1], s).alongFt >= Math.max(runwayLen, k.crosswindTurnAlongFt);
  const rwyTrack = centre.trackDeg;
  const tdKias = touchdownStart?.ias ?? k.touchdownKias ?? CIRCUIT.touchdownKias;
  const tgRotateKias = k.tgRotateKias ?? CIRCUIT.tgRotateKias;
  const tgRollSec = k.tgRollSec ?? CIRCUIT.tgRollSec;
  const start = goAround
    ? {
        x: goAround.x, y: goAround.y, alt: goAround.alt, ias: goAround.ias, hdg: goAround.hdg,
        bank: goAround.bank ?? 0, rollRate: goAround.rollRate ?? 0, rollAccel: goAround.rollAccel ?? 0,
        climb: goAround.climbFtps ?? goAround.climb ?? 0,
        src: goAround.src ?? 0, phase: goAround.phase ?? 'go_around',
      }
    : { ...(touchdownStart ?? touchdownPointOf(th, points[1])), alt: THRESHOLD_DATA_ELEV_FT, ias: tdKias, hdg: 0, src: 0, phase: 'touch_and_go' };
  const pilot = makePilot(start, wind);
  const { s } = pilot;
  s.rollLimits = roll;
  if (!goAround) {
    s.hdg = pilot.headingFor(rwyTrack);
    s.tag = 'tg_roll';
  }
  pilot.record();
  // Each leg is named as it is flown: climb-out, crosswind, the outer downwind, then initial from the 45° leg (BUG-25: emit 'outer_downwind' on outer downwind for go-arounds/fly-throughs too).
  const phase = (ph) => { s.phase = ph === 'downwind' ? 'outer_downwind' : ph; };
  const runwayLen = Math.hypot(points[1].x - th.x, points[1].y - th.y);
  // TR-241 (the owner's ruling): low approach / move-over initiates overshoot climb at mid-runway (0.5 * runwayLen = 3,625 ft),
  // decoupled from departure-end phase='climb' (TR-233 Q4) and lateral offset return (TR-94 / Q3).
  const overshootAlongFt = goAround?.levelAltFt != null ? 0.5 * runwayLen : runwayLen;
  const crosswindTrack = wrapDeg360(rwyTrack - 90);
  const downwind = lineOf(points[5], points[6]);
  const base = lineOf(points[6], points[7]);
  const leg45 = lineOf(points[7], points[8]);
  // Distinct line objects for downwind->leg45 and base->centre look-aheads so planWaits WeakMap never shares keys (TR-283).
  const leg45FromDownwind = { ...leg45 };
  const centreFromBase = { ...centre };
  let stage = goAround ? goAround.stage ?? 'goAround' : 'tgRoll', capturing = false, rollSec = 0;
  let prevClimb = Number.isFinite(goAround?.climbFtps) ? goAround.climbFtps : 0;
  const flyThroughAltFt = goAround?.flyThroughAltFt ?? patternAltFt;
  for (let n = 0; n < MAX_STEPS; n++) {
    const g = gFromBankDeg(s.bank);
    const tasKt = pilot.tasKt();
    const R = leadRadiusFt(tasKt, CIRCUIT.patternBankDeg);
    const gs = pilot.groundSpeedFtps();
    const gsOn = (line) => ktToFtps(Math.max(10, windTriangle(line.trackDeg, tasKt, wind.windFromDeg, wind.windKt).groundSpeedKt));
    // Turning onto a new line: a steady pattern-bank turn to its track, then hold the line.
    const onto = (line) => {
      // The planned turn flies on to its roll-out, wings level on the line's track (TR-95), then holds the line.
      if (capturing && Math.abs(wrapDeg180(line.trackDeg - pilot.trackDeg())) < CAPTURE_DONE_DEG && Math.abs(s.bank) < CAPTURE_LEVEL_DEG) capturing = false;
      return capturing
        ? plannedBank(pilot.headingFor(line.trackDeg), s, CIRCUIT.patternBankDeg, 'left', roll)
        : bankFor(pilot.headingFor(trackForLine(line, s, HOLD_RADIUS_FT)), s, 30);
    };
    let climb = 0, accel = 0, bank = 0;
    let energy = false; // accel worked out from excess thrust for the wanted climb (makePilot step's energyAccel, TR-284)
    const alongNow = legOffsetsFt(th, points[1], s).alongFt;

    // Fly-through (BUG-01): hold centerline maintaining altitude to departure end, then immediately 90 deg left onto crosswind.
    if (stage === 'flyThrough' && alongNow >= runwayLen) {
      stage = 'crosswindTurn';
      phase('crosswind');
      pilot.mark({ src: 3 });
    }
    // Go-around: level at 2,500 ft to the upwind end (or where it is, if higher), speeding up at full
    // power (a take-off pitch if it has to climb to get there), then trade the extra speed for height
    // down to 180 KIAS.
    // A low approach / move-over initiates overshoot climb at mid-runway (`overshootAlongFt = 0.5 * runwayLen`),
    // keeping `phase = 'go_around'` and its lateral offset strictly until the departure end (`runwayLen`).
    if (stage === 'goAround' && alongNow >= overshootAlongFt) {
      stage = s.ias > CIRCUIT.climbKias ? 'zoom' : 'climbOut';
    }
    if (goAround && stage !== 'flyThrough' && stage !== 'initial' && s.phase === 'go_around' && alongNow >= runwayLen) {
      phase('climb');
      pilot.mark({ src: Math.max(s.src, 1) });
    }
    if (stage === 'zoom' && (s.ias <= CIRCUIT.climbKias + 0.5 || s.alt >= patternAltFt - 50)) {
      stage = 'climbOut';
      pilot.mark({ src: 2 });
    }
    // Speed and height: fly-through maintains altitude, else the climb-out schedule, then 220 KIAS level.
    // WFO:S2.308 para 4 (p. 3-6, TR-271): cap CT-156 climb-out / zoom at <= 2,500 ft MSL until past departure end,
    // without throttling normal takeoff climb below 2,420 ft or affecting crosswind/outer downwind/initial legs.
    const capBeforeDep = (stage === 'climbOut' || stage === 'zoom') && alongNow < runwayLen;
    const depEndClimbCap = (rawClimb) => {
      if (!capBeforeDep) return rawClimb;
      const capAlt = Math.min(patternAltFt, CIRCUIT.goAroundAltFt);
      // Close to the departure end he eases the climb to arrive there at the cap, rather than levelling off and climbing again a
      // second or two later. 8 s is an estimate.
      const toDepEndSec = (runwayLen - alongNow) / Math.max(1, pilot.groundSpeedFtps());
      if (toDepEndSec <= 8) return Math.min(rawClimb, Math.max(0, capAlt - s.alt) / Math.max(DT, toDepEndSec));
      if (s.alt < capAlt - 80) return rawClimb;
      return Math.min(rawClimb, Math.max(0, (capAlt - s.alt) / 2.5));
    };
    if (stage === 'flyThrough' || goAround?.flyThroughAltFt != null) {
      const maxClimb = Math.max(0, dayExcessThrust(s.ias, s.alt, g)) * ktToFtps(tasKt);
      climb = clamp((flyThroughAltFt - s.alt) / LEVEL_OFF_SEC, -5, maxClimb);
      const toTarget = (ktToFtps(iasToTasKt(CIRCUIT.patternKias, s.alt)) - ktToFtps(tasKt)) / DT;
      accel = clamp(toTarget, Math.min(0, idleDecel(s.ias, s.alt, g)), Math.max(0, accelFor(s.ias, s.alt, g, Math.max(0, climb))));
    } else if (stage === 'tgRoll') {
      rollSec += DT;
      climb = 0;
      accel = tgRollAccelFtps2(s.ias, s.alt, rollSec, k.perf ?? T6A_PERFORMANCE);
      if (rollSec >= tgRollSec && s.ias >= tgRotateKias) {
        stage = 'climbOut';
        pilot.mark({ phase: 'climb', tag: 'rotate' });
      }
    } else if (stage === 'goAround') {
      const goCfg = s.ias < BEHAVIOUR.flapsUpKias ? CONFIG.gearTakeOffFlap : CONFIG.clean;
      const aoa = attitudeDegFromClimb(0, ktToFtps(tasKt), s.ias, g, goCfg, s.ias < CIRCUIT.climbKias ? 1 : 0); // level attitude: takeoff attitude less it is the climb angle
      const takeoffClimb = ktToFtps(tasKt) * sinDeg(Math.max(0, CIRCUIT.takeoffPitchDeg - aoa));
      // A go-around never comes down to its height from above; a move-over comes down to its own on a 3° path.
      const levelAlt = goAround.levelAltFt ?? CIRCUIT.goAroundAltFt;
      const mostDown = goAround.levelAltFt == null ? 0 : -ktToFtps(tasKt) * sinDeg(MOVE_OVER_DESCENT_DEG);
      climb = clamp((levelAlt - s.alt) / LEVEL_OFF_SEC, mostDown, takeoffClimb);
      if (goAround.holdKias == null) { accel = s.ias >= CIRCUIT.patternKias - 0.01 ? 0 : accelFor(s.ias, s.alt, g, climb); energy = accel !== 0; }
      else {
        // The move-over holds its speed to the overshoot: power back (down to idle) to slow to it, or up to reach it.
        const toTarget = (ktToFtps(iasToTasKt(goAround.holdKias, s.alt)) - ktToFtps(tasKt)) / DT;
        accel = clamp(toTarget, Math.min(0, idleDecel(s.ias, s.alt, g)), Math.max(0, accelFor(s.ias, s.alt, g, climb)));
      }
    } else if (stage === 'zoom') {
      const v = ktToFtps(tasKt);
      const decel = -(s.ias - CIRCUIT.climbKias) * KT_TO_FTPS / ZOOM_SEC;
      // Energy: full-power climb plus the climb the lost speed buys, levelling at 2,500 ft before departure end (WFO:S2.308 para 4) then pattern height.
      // Rate-limit vertical acceleration to <= 0.5 G pull-up onset (~16 ft/s², TR-272) so high-speed GULAP pull-up never produces an unphysical vertical jump.
      const rawZoomClimb = depEndClimbCap(Math.min(v * (dayExcessThrust(s.ias, s.alt, g) - decel / G_FTPS2), Math.max(0, (patternAltFt - s.alt) / LEVEL_OFF_SEC)));
      const maxZoomStep = 0.5 * G_FTPS2 * DT;
      climb = clamp(rawZoomClimb, prevClimb - maxZoomStep, prevClimb + maxZoomStep);
      accel = accelFor(s.ias, s.alt, g, climb);
      energy = true;
    } else if (s.ias < CIRCUIT.climbKias - 0.01 && stage === 'climbOut' && s.src < 2) {
      const climbCfg = s.ias < BEHAVIOUR.flapsUpKias ? CONFIG.gearTakeOffFlap : CONFIG.clean;
      const aoa = attitudeDegFromClimb(0, ktToFtps(tasKt), s.ias, g, climbCfg, 1); // full-power level attitude; takeoff attitude less it is the climb angle
      // Hold continuous 6° takeoff attitude (SMM 3.11) from 95 KIAS rotation all the way to 180 KIAS (TR-281);
      // gear retracts past BEHAVIOUR.airborneFt (20 ft AGL, est.), flaps retract at 110 KIAS (SMM 4.13).
      const gamma = Math.max(0, CIRCUIT.takeoffPitchDeg - aoa);
      const maxClimb = Math.max(0, dayExcessThrust(s.ias, s.alt, g)) * ktToFtps(tasKt);
      climb = depEndClimbCap(Math.min(ktToFtps(tasKt) * sinDeg(gamma), maxClimb, Math.max(0, (patternAltFt - s.alt) / LEVEL_OFF_SEC)));
      accel = accelFor(s.ias, s.alt, g, climb);
      energy = true;
    } else if (s.ias < CIRCUIT.patternKias - 0.01) {
      if (s.src < 2) pilot.mark({ src: 2 });
      const maxClimb = Math.max(0, dayExcessThrust(s.ias, s.alt, g)) * ktToFtps(tasKt);
      climb = depEndClimbCap(Math.min(maxClimb, Math.max(0, (patternAltFt - s.alt) / LEVEL_OFF_SEC)));
      accel = accelFor(s.ias, s.alt, g, climb);
      energy = true;
      if (s.ias >= CIRCUIT.climbKias && climb >= maxClimb - 1e-6) { accel = 0; energy = false; } // hold 180 while it climbs
    } else {
      climb = depEndClimbCap(Math.max(0, (patternAltFt - s.alt) / LEVEL_OFF_SEC));
      accel = 0; // power set for 220
    }
    if (s.src < 1 && alongNow >= runwayLen) pilot.mark({ src: 1 });
    if (stage === 'climbOut' && s.tag === 'rotate' && s.alt >= THRESHOLD_DATA_ELEV_FT + BEHAVIOUR.airborneFt) {
      pilot.mark({ tag: 'climb' });
    }

    // Where to point.
    if (stage === 'tgRoll') {
      bank = 0;
      s.hdg = pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT));
    } else if (stage === 'flyThrough' || stage === 'climbOut' || stage === 'goAround' || stage === 'zoom') {
      // Past the upwind end a move-over comes back across to the runway centreline (TR-94) with a firmer intercept (BUG-06/25),
      // unless Tower ON holds the offset past departure end until clear (`holdOffsetUntilAlongFt`, Q3 the owner's ruling).
      const holdOffsetActive = Number.isFinite(goAround?.holdOffsetUntilAlongFt) && alongNow < goAround.holdOffsetUntilAlongFt;
      const returnToCenter = alongNow >= runwayLen && goAround?.backTo && !holdOffsetActive;
      const line = returnToCenter ? goAround.backTo : centre;
      const offNow = Math.abs(legOffsetsFt(line.a, line.b, s).crossFt);
      const holdR = (returnToCenter && offNow > 50) ? 1200 : HOLD_RADIUS_FT;
      bank = bankFor(pilot.headingFor(trackForLine(line, s, holdR)), s, 30);
      const readyCrosswind = k.crosswindTurnRule === 'ground-point'
        ? atCrosswindPoint()
        : (alongNow >= Math.max(runwayLen, goAround?.crosswindAfterAlongFt ?? 0) && s.ias >= CIRCUIT.patternKias - 0.5 && s.alt >= patternAltFt - 50);
      if (stage === 'climbOut' && readyCrosswind) { stage = 'crosswindTurn'; phase('crosswind'); pilot.mark({ src: 3 }); }
    } else if (stage === 'crosswindTurn' || stage === 'crosswind') {
      bank = bankFor(pilot.headingFor(crosswindTrack), s, CIRCUIT.patternBankDeg, 'left');
      if (stage === 'crosswindTurn' && Math.abs(bank) < 3 && Math.abs(s.bank) < 3) { stage = 'crosswind'; }
      if (timeToTurnOnto(downwind, s, wind, CIRCUIT.patternBankDeg, pilot.trackDeg(), R, gs, gsOn(downwind), null, roll)) { stage = 'downwind'; capturing = true; s.rollingOut = false; phase('downwind'); pilot.mark({ src: 4 }); }
    } else if (stage === 'downwind') {
      bank = onto(downwind);
      // A go-around or fly-through ends once settled on the outer downwind line past downwind.a (TR-241 / BUG-25: 150 ft / 5 deg, never entering base).
      const dwOff = legOffsetsFt(downwind.a, downwind.b, s);
      if (s.src < 5 && dwOff.alongFt >= 0) pilot.mark({ src: 5 });
      if (goAround && !capturing && Math.abs(dwOff.crossFt) < 150 && Math.abs(s.bank) < 5 && dwOff.alongFt >= 0) break;
      // TR-283: when a squeezed 90-45 corner triggers the 135 deg lead for leg45 before base, blend directly onto leg45.
      if (!goAround && s.src >= 5 && timeToTurnOnto(leg45FromDownwind, s, wind, CIRCUIT.patternBankDeg, pilot.trackDeg(), R, gs, gsOn(leg45), null, roll)) {
        stage = 'leg45'; capturing = true; s.rollingOut = false; phase('initial'); pilot.mark({ src: 7 });
      } else if (timeToTurnOnto(base, s, wind, CIRCUIT.patternBankDeg, pilot.trackDeg(), R, gs, gsOn(base), null, roll)) {
        if (goAround) break;
        stage = 'base'; capturing = true; s.rollingOut = false; pilot.mark({ src: 6 });
      }
    } else if (stage === 'base') {
      bank = onto(base);
      if (timeToTurnOnto(centreFromBase, s, wind, CIRCUIT.patternBankDeg, pilot.trackDeg(), R, gs, gsOn(centre), null, roll)) {
        stage = 'initial'; capturing = true; s.rollingOut = false; phase('initial'); pilot.mark({ src: 8 });
      } else if (timeToTurnOnto(leg45, s, wind, CIRCUIT.patternBankDeg, pilot.trackDeg(), R, gs, gsOn(leg45), null, roll)) {
        stage = 'leg45'; capturing = true; s.rollingOut = false; phase('initial'); pilot.mark({ src: 7 });
      }
    } else if (stage === 'leg45') {
      bank = onto(leg45);
      if (timeToTurnOnto(centre, s, wind, CIRCUIT.patternBankDeg, pilot.trackDeg(), R, gs, gsOn(centre), null, roll)) { stage = 'initial'; capturing = true; s.rollingOut = false; pilot.mark({ src: 8 }); }
    } else if (stage === 'initial') {
      // The last turn onto initial: up to 60°, then hold the centreline (SMM 4.14 para 33: 45-60° as needed).
      bank = onto(centre);
      const prevAlong = legOffsetsFt(th, points[1], s).alongFt;
      if (prevAlong >= breakAlong) break;
      const prevEnd = !goAround ? { x: s.x, y: s.y, alt: s.alt, ias: s.ias, hdg: s.hdg, bank: s.bank, rollRate: s.rollRate, rollAccel: s.rollAccel } : null;
      prevClimb = climb;
      pilot.step(bank, climb, accel, roll, energy ? ENERGY_STEP : undefined);
      const nextAlong = legOffsetsFt(th, points[1], s).alongFt;
      if (nextAlong >= breakAlong) {
        if (prevEnd && nextAlong > prevAlong) {
          const frac = clamp((breakAlong - prevAlong) / (nextAlong - prevAlong), 0, 1);
          for (const key of ['x', 'y', 'alt', 'ias', 'bank', 'rollRate', 'rollAccel']) {
            s[key] = prevEnd[key] + (s[key] - prevEnd[key]) * frac;
          }
          s.hdg = wrapDeg360(prevEnd.hdg + wrapDeg180(s.hdg - prevEnd.hdg) * frac);
          // Drop any recorded overshoot past breakAlong so stitching outerTrack + inner.track never backtracks.
          while (pilot.points.length && legOffsetsFt(th, points[1], pilot.points.at(-1)).alongFt >= breakAlong - 0.5) {
            pilot.points.pop();
          }
        }
        break;
      }
      continue;
    }
    prevClimb = climb;
    pilot.step(bank, climb, accel, roll, energy ? ENERGY_STEP : undefined);
  }
  return { track: pilot.points, end: { ...s } };
}

/**
 * The break, downwind and final turn from the break point, aiming at `perch`;
 * then the final approach to the threshold. Returns the path and where the
 * final turn rolled out. `opts` (spacing on final, buildExtendedDownwind):
 * `startStage` 'downwind' starts on the downwind instead of in the break;
 * `finalTurnFromAlt` and `finalTurnEndAlt` replace pattern height and the
 * window's height for the final turn's descent; `stopToGoFt` ends the path on
 * final that far from the threshold. `numbers` is the aircraft's (CT156_INNER,
 * the CT-156's, unless given; the CT-102B Astra II's from astra-circuit.js) and
 * `window` the window point (Pattern 1's point 12 unless given).
 * `speedUpOnDownwind` (the Grob's lap on a route saved before V2.490 only;
 * the co-author's decision, the owner told; issue log G-49) adds
 * power on the downwind to reach numbers.finalTurnKias by the perch, where
 * otherwise the downwind only slows to it. With
 * numbers.downwindLine the break rolls out on the downwind line, the line
 * through the perch parallel to the runway, and the downwind holds that line
 * (spec 4.19 item 2: the final turn sets the line, the break rolls out on it).
 */
export function flyInner(points, centre, breakAlong, perch, wind, finalTurnFtGuess = null, from = null, opts = {}) {
  const k = opts.numbers ?? CT156_INNER;
  const routineRoll = opts.roll ?? ROUTINE_ROLL;
  const win = opts.window ?? points[12];
  const th = points[0];
  const rwyTrack = centre.trackDeg;
  const along = breakAlong;
  const ux = (points[1].x - th.x), uy = (points[1].y - th.y), len = Math.hypot(ux, uy);
  const start = from ?? { x: th.x + ux / len * along, y: th.y + uy / len * along };
  const pilot = makePilot({ x: start.x, y: start.y, alt: from?.alt ?? k.patternAltFt, ias: from?.ias ?? k.patternKias, hdg: 0, climb: from?.climb ?? from?.climbFtps ?? 0, src: k.src.break, phase: 'break', perf: k.perf }, wind);
  const { s } = pilot;
  s.hdg = from ? from.hdg : pilot.headingFor(rwyTrack);
  if (from) { s.bank = from.bank ?? 0; s.rollRate = from.rollRate ?? 0; s.rollAccel = from.rollAccel ?? 0; }
  const startStage = opts.startStage ?? 'break';
  if (startStage === 'downwind') { s.phase = 'downwind'; s.src = k.src.downwind; }
  s.tag = startStage;
  pilot.record();
  const ftFromAlt = opts.finalTurnFromAlt ?? k.patternAltFt, ftEndAlt = opts.finalTurnEndAlt ?? win.alt;
  // The glide path's slope, feet down per foot over the ground: the window's own (about 3°, SMM 4.7 para 12).
  const aim = aimPointOf(th, points[1]);
  const glideSlope = Math.max(0, (win.alt - THRESHOLD_DATA_ELEV_FT) / Math.max(1, Math.hypot(win.x - aim.x, win.y - aim.y)));
  // The 3° final slope per foot of air distance (TR-82, TR-284): spreading the final-turn descent over air distance
  // instead of ground distance holds a steady sink rate through crosswinds and gales (no downwind dive / base pull-up)
  // while still rolling out on the exact 3° ground glide path at the window (`airGlideSlope * tas = glideSlope * gs_final`).
  const finalTasKt = Math.max(10, iasToTasKt(k.finalTurnKias, ftEndAlt));
  const finalWt = windTriangle(rwyTrack, finalTasKt, wind.windFromDeg, wind.windKt);
  const airGlideSlope = glideSlope * Math.max(0.2, (finalWt.canHoldTrack ? finalWt.groundSpeedKt : finalTasKt) / finalTasKt);
  // The downwind line (numbers.downwindLine): through the perch, flown opposite to the runway.
  const downwind = k.downwindLine ? lineOf({ x: perch.x + ux / len * 10000, y: perch.y + uy / len * 10000 }, perch) : null;
  let rolloutSec = null, ftTurned = 0;
  let stage = startStage, turned = 0, ftTotal = null, rollout = null, lastClimb = 0, ftDist = 0, finalTurnFt = null;
  const glideStart = { alt: null, dist: null };
  let finalFrom = null;
  let n = 0;
  for (; n < MAX_STEPS; n++) {
    // The final approach and flare are flyFinal's (plan Step 5c Phase 2a: lifted out unchanged, so the Astra flies the same code).
    if (stage === 'final') break;
    const g = gFromBankDeg(s.bank);
    const hdgBefore = s.hdg;
    let bank = 0, climb = 0, accel = 0;
    if (stage === 'break') {
      if (downwind) {
        // Onto the downwind line at the break's bank: the circle-onto-a-line law at the break's own radius, so it turns
        // toward the line, and rolls out on it once the turn's radius reaches it (spec 4.19 item 2).
        const R = leadRadiusFt(pilot.tasKt(), k.breakBankDeg);
        bank = bankFor(pilot.headingFor(trackForLine(downwind, s, R)), s, k.breakBankDeg, 'left');
      } else {
        const toPerch = compassDegFromVector(perch.x - s.x, perch.y - s.y);
        bank = bankFor(pilot.headingFor(toPerch), s, k.breakBankDeg, 'left');
      }
      const tas = ktToFtps(pilot.tasKt());
      const wanted = ktToFtps(iasToTasKt(breakKias(turned, k.patternKias), s.alt));
      accel = (wanted - tas) / DT;
      const onLine = !downwind || Math.abs(wrapDeg180(downwind.trackDeg - pilot.trackDeg())) < 3;
      if (turned > 90 && onLine && Math.abs(bank) < 3 && Math.abs(s.bank) < 3) {
        stage = 'downwind';
        pilot.mark({ src: k.src.downwind, phase: 'downwind', tag: 'break_rollout' });
        s.tag = 'downwind';
      }
    } else if (stage === 'downwind') {
      if (downwind) bank = bankFor(pilot.headingFor(trackForLine(downwind, s, HOLD_RADIUS_FT)), s, 30);
      else {
        const toPerch = compassDegFromVector(perch.x - s.x, perch.y - s.y);
        bank = bankFor(pilot.headingFor(toPerch), s, 30);
      }
      const toFinalTurnKias = (ktToFtps(iasToTasKt(k.finalTurnKias, s.alt)) - ktToFtps(pilot.tasKt())) / DT;
      accel = s.ias > k.finalTurnKias ? Math.max(idleDecel(s.ias, s.alt, g, s.perf), toFinalTurnKias)
        // opts.speedUpOnDownwind (the Grob's lap on a route saved before V2.490 only, astra-circuit.js buildInnerLap;
        // Pattern 1 never passes it): power on, level, up to the final turn's speed by the perch.
        : opts.speedUpOnDownwind && s.ias < k.finalTurnKias ? Math.max(0, Math.min(accelFor(s.ias, s.alt, g, 0, s.perf), toFinalTurnKias)) : 0;
      // How far the perch is ahead, along the ground track (not the nose: in a crosswind the crab would move it; TR-284,
      // the review P3 3.3, as closed-pattern.js already does).
      const trkRad = pilot.trackDeg() * Math.PI / 180;
      const ahead = (perch.x - s.x) * Math.sin(trkRad) + (perch.y - s.y) * Math.cos(trkRad);
      // Pure pursuit to the perch whips the bearing when it is close and a little to one side (the +12-18° right bank
      // at a left-hand perch, F-03): inside the last ~2 s (at least 150 ft, est.) hold the downwind track instead.
      if (!downwind && ahead > 0 && ahead < Math.max(PERCH_HOLD_MIN_FT, PERCH_HOLD_SEC * pilot.groundSpeedFtps())) {
        bank = bankFor(pilot.headingFor(pilot.trackDeg()), s, 30);
      }
      if (ahead <= 0) {
        stage = 'finalTurn';
        pilot.mark({ src: k.src.perch, phase: 'final_turn', tag: 'perch' });
        s.tag = 'final_turn';
        const finalHdg = pilot.headingFor(rwyTrack);
        ftTotal = ((s.hdg - finalHdg) % 360 + 360) % 360 || 360;
      }
    }
    // The final turn (also on the perch's own step, so it never flies one step on the downwind's bank: F-03).
    if (stage === 'finalTurn') {
      const finalHdg = pilot.headingFor(rwyTrack);
      bank = bankFor(finalHdg, s, k.finalTurnBankDeg, 'left');
      accel = s.ias > k.finalTurnKias ? Math.max(idleDecel(s.ias, s.alt, g, s.perf), (ktToFtps(iasToTasKt(k.finalTurnKias, s.alt)) - ktToFtps(pilot.tasKt())) / DT) : 0;
      // Height: a steady descent from pattern height to the window over the turn,
      // eased in and out at the ends. Spread over the air distance the turn took on the
      // last try (the perch is found by trying again), or over the angle on the first.
      // Degrees turned so far, added up step by step: a heading that wanders right of where the turn began
      // (a wind correction) counts as none turned, never as nearly a full circle.
      // It ends on the glide path both in height and in slope (the owner's ruling; TR-82): at the rollout it
      // is already coming down at the window's own slope (about 3°), which the final carries on, so it does not
      // level off at the window and sit above the glide path while it catches up. Past the turn's air distance on the
      // last try it carries on down that slope until it rolls out.
      const dropFt = ftFromAlt - ftEndAlt;
      const endRate = finalTurnFtGuess && dropFt > 1 ? clamp(airGlideSlope * finalTurnFtGuess / dropFt, 0, 2) : 0;
      // The planned height (indicated) after `airDist` ft through the air and `turnedDeg` of turn, at map point (px, py).
      const profileAlt = (airDist, turnedDeg, px, py) => {
        const u = finalTurnFtGuess ? clamp(airDist / finalTurnFtGuess, 0, 1) : clamp(turnedDeg / ftTotal, 0, 1);
        const hNow = finalTurnFtGuess && airDist > finalTurnFtGuess && endRate > 0
          ? ftEndAlt - airGlideSlope * (airDist - finalTurnFtGuess)
          : ftFromAlt - dropFt * easedFraction(u, FINAL_TURN_EASE, endRate);
        // An extended final turn (no turn distance from a last try) never goes under the 3° line to the numbers: where
        // its steady descent would, it rides that line for the rest of the turn and rolls out on it, coming down, instead
        // of levelling off under it until the rollout (the owner's ruling; TR-104).
        const onGlideFt = THRESHOLD_DATA_ELEV_FT + glideSlope * Math.hypot(px - aim.x, py - aim.y);
        return opts.finalTurnEndAlt != null && !finalTurnFtGuess ? Math.max(hNow, Math.min(onGlideFt, ftFromAlt)) : hNow;
      };
      const hTurn = profileAlt(ftDist, ftTurned, s.x, s.y);
      // Follow it (TR-284, the review P3 3.2; F-01): the profile's own rate one step ahead (feed-forward), plus a correction
      // for the height error that is never faster than the aircraft can stop from (√(2·a·e)), so it neither porpoises
      // nor overshoots. Indicated ft/s, made true for the pilot with heightFactor.
      const tasNow = ktToFtps(pilot.tasKt());
      const gsNow = pilot.groundSpeedFtps(), trkNow = pilot.trackDeg() * Math.PI / 180;
      const turnStepDeg = -turnRateFromBankRadPerSec(Math.max(tasNow, 1), s.bank) * 180 / Math.PI * DT;
      const hNext = profileAlt(ftDist + tasNow * DT, Math.max(0, ftTurned + turnStepDeg), s.x + gsNow * Math.sin(trkNow) * DT, s.y + gsNow * Math.cos(trkNow) * DT);
      const vRef = (hNext - hTurn) / DT;
      const e = hTurn - s.alt;
      const vFb = Math.sign(e) * Math.min(Math.abs(e) / FINAL_TURN_TAU_SEC, Math.sqrt(2 * FINAL_TURN_BRAKE_G * G_FTPS2 * Math.abs(e)));
      climb = (vRef + vFb) * heightFactor(s.alt);
      if (Math.abs(wrapDeg180(finalHdg - s.hdg)) < 0.5 && Math.abs(s.bank) < 2) {
        rollout = { x: s.x, y: s.y };
        rolloutSec = s.k * DT;
        finalTurnFt = ftDist;
        stage = 'final';
        pilot.mark({ src: k.src.window, phase: 'final', tag: 'window' });
        finalFrom = pilot.points.length - 1;
        s.tag = 'final';
        s.src = 0;
        glideStart.alt = s.alt;
        glideStart.dist = Math.hypot(th.x - s.x, th.y - s.y);
      }
    }
    const tasBefore = ktToFtps(pilot.tasKt());
    pilot.step(bank, climb, accel, stage === 'break' ? ROLL : routineRoll);
    lastClimb = s.climb; // the climb actually flown, never the one asked for (F-01: the +14° after the window)
    if (stage === 'break') turned += Math.abs(wrapDeg180(s.hdg - hdgBefore));
    if (stage === 'finalTurn') {
      ftDist += tasBefore * DT;
      ftTurned = Math.max(0, ftTurned + wrapDeg180(hdgBefore - s.hdg));
    }
  }
  if (stage === 'final') {
    flyFinal(pilot, {
      th, dep: points[1], centre, fromDistFt: glideStart.dist, fromIndex: finalFrom, lastClimb,
      finalTurnKias: k.finalTurnKias, thresholdKias: k.thresholdKias,
      touchdownKias: k.touchdownKias, perf: k.perf, stopToGoFt: opts.stopToGoFt, maxSteps: MAX_STEPS - n,
      roll: routineRoll,
    });
  }
  return { track: pilot.points, rollout: rollout ?? { x: s.x, y: s.y }, finalTurnFt, rolloutSec, endSec: s.k * DT };
}

/**
 * The final approach and flare, from the final turn's rollout to touchdown (lifted unchanged out of flyInner, plan Step 5c
 * Phase 2a, so the CT-102B Astra II flies the same code with its own speeds; spec 4.19 item 2). `pilot` is a makePilot
 * already lined up on final; `ctx`:
 *  - th, dep: the threshold and departure-end points; centre: lineOf(th, dep);
 *  - fromDistFt: how far the rollout was from the threshold (the speed blends evenly over it);
 *  - fromIndex: the index in pilot.points of the rollout's point (the window), where the final's settling starts;
 *  - lastClimb: the climb rate of the step before, ft/s (the final eases on from it);
 *  - finalTurnKias, thresholdKias: the speed at the rollout and over the threshold, KIAS (the CT-156's are CIRCUIT's);
 *  - touchdownKias, perf: touchdown target airspeed after idle hold-off (`CIRCUIT.touchdownKias` unless given) and the type's performance set;
 *  - stopToGoFt: when given, the path stops on final this far from the threshold (spacing on final);
 *  - maxSteps: the pilot's steps left.
 * It glides to the base of the numbers on the window's slope (TR-93), pulls power to idle from FLARE_FROM_FT, holds off
 * above the concrete bleeding airspeed down to `touchdownKias`, touches down smoothly (`tag: 'touchdown'`), and settles the
 * final onto the centreline once it has touched down (settleFinalOnCentre). Adds to pilot.points.
 */
export function flyFinal(pilot, { th, dep, centre, fromDistFt, fromIndex, lastClimb = 0, finalTurnKias, thresholdKias, touchdownKias = CIRCUIT.touchdownKias, perf = null, stopToGoFt = null, maxSteps = MAX_STEPS, roll = ROUTINE_ROLL }) {
  const { s } = pilot;
  let crossedThreshold = false, flare = null;
  for (let n = 0; n < maxSteps; n++) {
    let bank = 0, climb = 0, accel = 0;
    const toGo = -legOffsetsFt(th, dep, s).alongFt;
    const alongNow = -toGo;
    bank = flare ? 0 : bankFor(pilot.headingFor(trackForLine(centre, s, 3000)), s, 15);
    if (flare && Math.abs(s.bank) < 0.05) s.hdg = pilot.headingFor(trackForLine(centre, s, 3000));
    const v = pilot.groundSpeedFtps();
    // Straight down to the threshold height, and from the rollout's speed to the threshold's, evenly by distance (as before).
    const f = clamp(1 - toGo / fromDistFt, 0, 1);
    // Aim the 3° glide path at mid-numbers (~287 ft past threshold, est.) so threshold crossing sits at ~15 ft AGL (SMM 4.9 para 15).
    const toAim = toGo + NUMBER_BASE_PAST_THRESHOLD_FT + 80;
    const h = s.alt - THRESHOLD_DATA_ELEV_FT;
    // Indicated height over the ground to go, made true (heightFactor): on a cold day the altimeter over-reads the
    // height, so the true descent is shallower, and the path stays on the true 3° (F-06, TR-284).
    const glideRate = -((s.alt - THRESHOLD_DATA_ELEV_FT) / Math.max(toAim, 1)) * v * heightFactor(s.alt);
    climb = lastClimb + (glideRate - lastClimb) * Math.min(1, DT / 1.5); // eases onto the glide path
    const wantKias = finalTurnKias - (finalTurnKias - thresholdKias) * f;
    accel = (ktToFtps(iasToTasKt(wantKias, s.alt)) - ktToFtps(pilot.tasKt())) / DT * 0.2;
    if (stopToGoFt != null && toGo <= stopToGoFt && Math.abs(s.bank) < 2) break;
    if (!crossedThreshold && toGo <= v * DT) {
      // Over the threshold at ~15 ft AGL, beginning round-out over the numbers (SMM 4.9 para 15).
      crossedThreshold = true;
      // Drop a recorded point under 5 ft along-track short of the threshold (est.): with the threshold point it made a
      // stub after settleFinalOnCentre that read as a 3.57 G flare spike (F-06).
      const lastPt = pilot.points.at(-1);
      if (lastPt && lastPt.tag !== 'window' && lastPt.tag !== 'threshold' && lastPt.tag !== 'touchdown' && pilot.points.length - 1 > (fromIndex ?? -1) && Math.abs(legOffsetsFt(th, dep, lastPt).alongFt) < THRESHOLD_STUB_FT) pilot.points.pop();
      pilot.points.push({ x: th.x, y: th.y, alt: Math.round((s.alt + climb * (toGo / Math.max(v, 1)) / heightFactor(s.alt)) * 10) / 10, kt: Math.round(s.ias * 10) / 10, g: 1, src: 0, phase: 'final', headingDeg: s.hdg, tag: 'threshold' });
    }
    // Round-out and continuous hold-off (SMM 4.9 para 15; TR-243/TR-244): smoothly reduce PCL to IDLE over 0.8 s (est.)
    // starting at FLARE_FROM_FT (15 ft AGL) right at the threshold, arresting sink into a smooth hold-off just above the
    // concrete as airspeed bleeds to `touchdownKias` and nose naturally rises to 5–7° for main-wheels-first touchdown.
    if (!flare && h <= FLARE_FROM_FT && alongNow >= -25) {
      flare = { startedAlong: alongNow, sec: 0 };
      s.tag = 'flare';
    }
    if (flare) {
      flare.sec += DT;
      const idleFrac = clamp(flare.sec / 0.8, 0.25, 1); // smooth 0.8 s PCL reduction to IDLE over numbers, est.
      const dragG = (!perf || perf === T6A_PERFORMANCE
        ? T6A_PERFORMANCE.glideDragPerWeight('landing', s.ias, s.alt, 1) * 1.15 // 1.15x flight-idle/ground-effect flare drag factor, est.
        : 0.14) * idleFrac; // est. CT-102B idle + landing-flap deceleration (no glide table in core set, spec 4.19 item 8)
      const toTd = (ktToFtps(iasToTasKt(touchdownKias, s.alt)) - ktToFtps(pilot.tasKt())) / DT;
      accel = Math.max(-G_FTPS2 * dragG, Math.min(0, toTd));
      const speedFrac = clamp((s.ias - touchdownKias) / Math.max(4, thresholdKias - touchdownKias), 0, 1);
      const floatGuard = clamp((alongNow - (NUMBER_BASE_PAST_THRESHOLD_FT + 1500)) / 500, 0, 1);
      const holdTargetH = 1.6 * Math.pow(speedFrac, 0.7) * (1 - floatGuard); // smooth 1.6 ft -> 0 ft hold-off curve, est.
      const settleFloor = 0.35 + (FLARE_TOUCH_SINK_FTPS - 0.35) * (1 - speedFrac) + 1.2 * floatGuard; // gentle 0.35 -> 1.1 ft/s settle, est.
      const wantSink = Math.max(settleFloor, (h - holdTargetH) / 1.45) * heightFactor(s.alt); // true ft/s (F-06)
      climb = lastClimb + (-wantSink - lastClimb) * Math.min(1, DT / 0.6);
      const nextH = h + (climb * DT) / heightFactor(s.alt);
      if (nextH <= 0) {
        const frac = clamp(h / Math.max(1e-6, h - nextH), 0, 1);
        const trk = pilot.trackDeg() * Math.PI / 180;
        pilot.points.push({
          x: s.x + v * Math.sin(trk) * DT * frac,
          y: s.y + v * Math.cos(trk) * DT * frac,
          alt: THRESHOLD_DATA_ELEV_FT,
          kt: Math.round(s.ias * 10) / 10,
          g: 1,
          bankDeg: Math.round(s.bank * 10) / 10,
          src: 0,
          phase: 'final',
          headingDeg: s.hdg,
          tag: 'touchdown',
        });
        break;
      }
    }
    const nBefore = pilot.points.length;
    pilot.step(bank, climb, accel, roll);
    lastClimb = s.climb; // the climb actually flown (TR-284)
    // A point recorded under 5 ft along-track past the threshold point is the same stub (F-06): drop it.
    if (pilot.points.length > nBefore && pilot.points.at(-2)?.tag === 'threshold' && Math.abs(legOffsetsFt(th, dep, pilot.points.at(-1)).alongFt) < THRESHOLD_STUB_FT) pilot.points.pop();
  }
  if (fromIndex != null && pilot.points.at(-1)?.tag === 'touchdown') settleFinalOnCentre(pilot.points, fromIndex, th, dep);
}

/**
 * The final's few feet left off the centreline, eased out by touchdown. The line-holding pilot rides a few feet to one
 * side in a crosswind (the crab grows as it slows), but the threshold and touchdown points sit on the centreline and the
 * climb-out starts there: a step of that much at each, which the track read as a flick of turn either way at the
 * touch-and-go (smooth-transitions, 20 kt). The threshold and touchdown points go onto the flown line, then the whole
 * final, window to touchdown, is moved across by a share of the touchdown's miss that grows smoothly from none at the
 * window to all of it at touchdown (about 5 ft over 4,000 ft in 20 kt). An engineering choice.
 */
function settleFinalOnCentre(pts, from, th, dep) {
  const cross = (p) => legOffsetsFt(th, dep, p);
  const last = pts.length - 1;
  // The threshold point onto the flown line between its neighbours; touchdown carried on from the last two flown points.
  for (let i = from + 1; i <= last; i++) {
    if (pts[i].tag !== 'threshold' && pts[i].tag !== 'touchdown') continue;
    const a = pts[i - 1], b = pts[i].tag === 'touchdown' ? pts[i - 2] : pts[i + 1];
    if (!a || !b) continue;
    const ca = cross(a), cb = cross(b), ci = cross(pts[i]);
    const f = Math.abs(cb.alongFt - ca.alongFt) > 1e-6 ? (ci.alongFt - ca.alongFt) / (cb.alongFt - ca.alongFt) : 0;
    moveAcross(pts[i], th, dep, ca.crossFt + (cb.crossFt - ca.crossFt) * f - ci.crossFt);
  }
  const startAlong = cross(pts[from]).alongFt, { alongFt: endAlong, crossFt: miss } = cross(pts[last]);
  if (!(endAlong > startAlong) || Math.abs(miss) < 1e-6) return;
  for (let i = from; i <= last; i++) {
    const u = clamp((cross(pts[i]).alongFt - startAlong) / (endAlong - startAlong), 0, 1);
    moveAcross(pts[i], th, dep, -miss * u * u * (3 - 2 * u));
  }
}

/** Moves a point `ft` to the right of the line th→dep (left if negative). */
function moveAcross(p, th, dep, ft) {
  const tau = Math.atan2(dep.x - th.x, dep.y - th.y);
  p.x += ft * Math.cos(tau);
  p.y -= ft * Math.sin(tau);
}
