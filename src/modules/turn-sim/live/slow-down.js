// Slowing down in the Formation Sim: power, the speed brake ("boards") and idle (decision TS-61; 
// the owner's ruling and 5 Oct 00:11Z-00:48Z). It replaces the fixed 1.5 kt/s slow-down estimate everywhere an aircraft in the
// Formation Sim slows. It is a Formation-only helper: the core drag and thrust curves (src/core/t6-performance.js) are
// used as they are and not changed, so Fight Sim and Traffic fly exactly as before.
//
// The stages, in the owner's order of use (23:37-23:38Z; SMM 12.26 para 63, 12.27 paras 64-66, SMM para 33): geometry first
// (the planners' business, not this file's), then a set, controlled overtake held with power, then the speed brake, then
// idle, then the overshoot (the planner's decision at the decision point).
//   power       part power: core excessFnFor(throttle). Its slowest is throttle 0 of excessFnFor (POWER_FLOOR_THROTTLE): the
//               prop gives no thrust and adds no drag of its own, the airframe's clean drag alone slows the aircraft. Where
//               "power" ends and "idle" begins is an estimate (the torque below which the blades go to full fine).
//   boards      power at its floor plus the speed brake.
//   idle        no thrust, and the idle prop's drag on top of the clean airframe's (the blades go full fine at idle,
//               the owner's ruling).
//   idleBoards  idle and the speed brake together.
//
// Units: knots indicated (KIAS), feet, seconds. Rates are in KIAS per second at the block height: the true airspeed's rate
// from the excess force (standard aerodynamics, dV/dt = g (T - D) / W), times KIAS / KTAS there.
import { bankDegFromG } from '../../../core/flight-math.js';
import { availableG, dragPerWeight, excessFnFor, excessThrustPerWeight, iasToTasKt, T6A_LIMITS } from '../../../core/t6-performance.js';
import { G_FTPS2, FTPS_TO_KT } from '../../../core/units.js';
import { smoother, smootherSlope } from './flight.js';

/** Dynamic pressure at 200 KIAS, lb/ft²: 0.5 × 0.0023769 × (200 × 1.68781)². */
const Q_200 = 135.4;
/** A drag area's drag ÷ weight at kias, at the weight the aeroplane is flown at. */
const areaDragPerWeight = (sqFt, kias) => sqFt * Q_200 * (kias / 200) ** 2 / T6A_LIMITS.weightLb;

/**
 * The idle prop's extra drag, as a drag area: 7.3 sq ft. Solved on the clean drag curve at 6,100 lb from the owner's overhead
 * break alone (level, 2 G, 60° of bank, 220 to about 130 KIAS in 180°). Level at 200 KIAS that slows him 5.2 kt/s. It grows
 * with dynamic pressure up to fullToKias, the top of that break, then
 * fades out by goneByKias: idle with the speed brake at 250 KIAS comes down at about 8,000 ft/min (SMM 3.14 para 82), which
 * leaves the prop next to nothing. The straight-line fade is an estimate. TS-61 (2).
 */
const IDLE_PROP = Object.freeze({ dragAreaSqFt: 7.3, fullToKias: 220, goneByKias: 250 });

/**
 * The speed brake's extra drag, as a drag area: 2.5 sq ft, about +1.0 kt/s level at 200 KIAS. From the rapid descent, idle
 * and speed brake (SMM 3.14 para 82): about 8,000 ft/min at 250 KIAS and up to 15,000 at the limiting airspeed. Between 10,000
 * and 15,000 ft those give 1.9 to 2.8 sq ft. A perforated flat plate (the owner's ruling) at 70° with a Cd of about 0.9 would be a panel of about 3 sq ft. TS-61 (3).
 * It is a fit to that descent at the flown weight, not a measured panel: a different weight gives about 2.4 to 3.4 sq ft.
 */
export const BOARDS = Object.freeze({ dragAreaSqFt: 2.5 });

/** The slowest "power" setting: throttle 0 of core excessFnFor (no thrust and no extra prop drag). An estimate, TS-61. */
const POWER_FLOOR_THROTTLE = 0;

/** The stages in the owner's order of use (TS-61 (1)). */
export const STAGES = Object.freeze(['power', 'boards', 'idle', 'idleBoards']);

/** What the card and the tags say for a stage: nothing for power (a set overtake held with power is the normal way). */
const STAGE_WORDS = Object.freeze({ power: null, boards: 'BOARDS', idle: 'IDLE', idleBoards: 'IDLE + BOARDS' });

const hasBoards = (stage) => stage === 'boards' || stage === 'idleBoards';
const atIdle = (stage) => stage === 'idle' || stage === 'idleBoards';

/** The share of the idle prop's drag left at kias: all of it to fullToKias, none from goneByKias. */
const idlePropShare = (kias) => Math.min(1, Math.max(0, (IDLE_PROP.goneByKias - kias) / (IDLE_PROP.goneByKias - IDLE_PROP.fullToKias)));

/** The extra drag ÷ weight a stage adds to the clean airframe at an indicated airspeed: the idle prop, the speed brake, or both. */
export function extraDragPerWeight(stage, kias) {
  let extra = 0;
  if (atIdle(stage)) extra += areaDragPerWeight(IDLE_PROP.dragAreaSqFt, kias) * idlePropShare(kias);
  if (hasBoards(stage)) extra += areaDragPerWeight(BOARDS.dragAreaSqFt, kias);
  return extra;
}

/**
 * (Thrust - drag) ÷ weight in a stage, at kias, the block height altFt and load factor g. power and boards fly at
 * `throttle` of core excessFnFor (the power floor by default); idle has no thrust and the idle prop's drag. Negative: slowing.
 */
export function excessPerWeight(stage, kias, altFt, g = 1, throttle = POWER_FLOOR_THROTTLE) {
  const base = atIdle(stage) ? -dragPerWeight(kias, altFt, g) : excessFnFor(throttle)(iasToTasKt(kias, altFt), altFt, g);
  return base - extraDragPerWeight(stage, kias);
}

/** The steepest bank, degrees, that a level turn holds at kias without passing the stall line (core availableG; acos(1/G)). */
export function stallBankDeg(kias) {
  return bankDegFromG(Math.max(1, availableG(kias)));
}

/** KIAS per second from an excess force ÷ weight at kias and altFt. */
function ktpsFrom(excess, kias, altFt) {
  return excess * G_FTPS2 * FTPS_TO_KT * (kias / iasToTasKt(kias, altFt));
}

/** Full-power acceleration at an indicated speed, in KIAS per second (the core's excess thrust at maximum power, at g; 1 G by default). */
export function fullPowerKtps(kias, altFt, g = 1) {
  return ktpsFrom(excessThrustPerWeight(kias, altFt, g), kias, altFt);
}

/** The most a stage slows the aircraft (KIAS per second, a positive number) at kias, altFt and g, power and boards at `throttle` (the floor by default). */
export function slowKtps(stage, kias, altFt, g = 1, throttle = POWER_FLOOR_THROTTLE) {
  return Math.max(0, -ktpsFrom(excessPerWeight(stage, kias, altFt, g, throttle), kias, altFt));
}

/**
 * The average rate (KIAS per second) of a smooth slow-down from `from` to `to` KIAS (flight.js's smootherstep speed ramp)
 * whose steepest point never asks more than `stage` gives at the speed it is at then, level: the slow-down a pilot holds
 * with that stage set. throttleAt(kias): the least throttle he sets on the way (the power floor by default; Lead's 20%
 * torque in formation, TS-216, replay.js speedSeg).
 */
export function slowRampKtps(from, to, altFt, stage = 'power', throttleAt = () => POWER_FLOOR_THROTTLE) {
  const d = to - from;
  let rate = Infinity;
  for (let i = 1; i < 400; i++) {
    const u = i / 400;
    const k = from + d * smoother(u);
    rate = Math.min(rate, slowKtps(stage, k, altFt, 1, throttleAt(k)) / smootherSlope(u));
  }
  return rate;
}

/**
 * A flight.js speed segment from `from` to `to` KIAS: full power to speed up (the core's excess thrust at the middle speed),
 * and to slow down the stage given (power by default), at the most it gives on the smooth ramp. The stage rides on the
 * segment so the card and tags can say BOARDS or IDLE.
 */
export function speedSegFor(from, to, altFt = 8000, stage = 'power') {
  if (to > from) return { kind: 'speed', toKias: to, rateKtps: fullPowerKtps((from + to) / 2, altFt) };
  return { kind: 'speed', toKias: to, rateKtps: slowRampKtps(from, to, altFt, stage), stage };
}

/** The word for an aircraft's slowing stage now (aircraft.slowStage, set by flight.js and the planned lines), or null. */
export function slowWord(a) {
  return (a?.slowStage && STAGE_WORDS[a.slowStage]) || null;
}
