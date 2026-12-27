// The power setting each aircraft's tag shows (the owner's ruling; TS-62, spec section 10.5). Formation Sim only: the core curves are used as they are, not changed.
//
// An aircraft's power is { stage, throttle, kias, altFt } or null when nothing that flies it sets its power (then the tag
// shows no power line rather than a guess). stage: null on power, or slow-down.js 'boards', 'idle', 'idleBoards'.
// The throttle is the MODEL's throttle: the share of full-power thrust (core thrustPerWeight) that gives the acceleration
// and climb being flown against the drag (core dragPerWeight, plus the speed brake's when it is out), excess = throttle x
// thrust - drag (core excessFnFor; standard aerodynamics, dV/dt = g (T - D) / W - g sin(climb angle)).
//
// Torque (TQ %) from it: the share of the PT6A-68's 1,100 shp that gives that thrust (core torquePctForThrust), capped at
// 100. Level at 7,500 ft it reads about 25, 30, 42 and 66% at 130, 150, 180 and 220 KIAS (SMM Table 3.1: 20, 30, 45, 65);
// 120 KIAS with gear and T/O flap about 37% level (SMM about 35%) and 22% on a 3° path (SMM 9.32 para 68: 24 to 26%).
import { dragPerWeight, glideDragPerWeight, thrustPerWeight, iasToTasKt, torquePctForThrust, thrustAtTorquePct } from '../../../core/t6-performance.js';

/** Extra drag/weight above clean for gear/flap configuration ('gearDown', 'flapsTakeoff', 'landing'); 0 when clean/null. */
export function configExtraDragPerWeight(config, kias, altFt = POWER_BLOCK_FT, g = 1) {
  if (!config || config === 'clean') return 0;
  const k = Math.max(kias, 1);
  return Math.max(0, glideDragPerWeight(config, k, altFt, g) - dragPerWeight(k, altFt, g));
}
import { G_FTPS2, KT_TO_FTPS } from '../../../core/units.js';
import { extraDragPerWeight, excessPerWeight } from './slow-down.js';
import { POWER_MAX_FROM, ENGINE } from './handling.js';

/** The block height a power is worked out at when the caller doesn't know it: the formation's default (formation.js, an estimate). */
export const POWER_BLOCK_FT = 8000;

/**
 * The model's throttle (share of full-power thrust) that flies an indicated-speed rate of ktps (KIAS per second) at kias,
 * height altFt, load factor g and climb rate climbFtps, with the stage's extra drag (the speed brake). Below 0 or above
 * 1 when the line asks more slowing or more speed than power alone gives (the caller decides what that means).
 */
export function throttleFor(ktps, kias, altFt = POWER_BLOCK_FT, g = 1, climbFtps = 0, stage = null, config = null) {
  const k = Math.max(kias, 1);
  const ktas = iasToTasKt(k, altFt);
  const accelFtps2 = ktps * (ktas / k) * KT_TO_FTPS; // the true airspeed's rate
  const excess = accelFtps2 / G_FTPS2 + climbFtps / Math.max(ktas * KT_TO_FTPS, 1);
  const extra = (stage === 'boards' ? extraDragPerWeight('boards', k) : 0) + configExtraDragPerWeight(config, k, altFt, g);
  return (excess + dragPerWeight(k, altFt, g) + extra) / thrustPerWeight(k, altFt);
}

/** Torque in percent for a throttle at kias and altFt (the formula at the top of this file), capped at 100. */
export function torquePct(throttle, kias, altFt = POWER_BLOCK_FT) {
  const k = Math.max(kias, 1);
  return Math.min(100, torquePctForThrust(Math.max(0, throttle) * thrustPerWeight(k, altFt), k, altFt));
}

/**
 * The throttle (share of full-power thrust) that gives `pct` % torque at kias and altFt: the torque formula above turned
 * round, not capped (a rejoin's 5% torque floor, REJOIN.floorTorquePct).
 */
export function throttleAtTorque(pct, kias, altFt = POWER_BLOCK_FT) {
  const k = Math.max(kias, 1);
  return thrustAtTorquePct(pct, k, altFt) / thrustPerWeight(k, altFt);
}

/**
 * The indicated-speed rate (KIAS per second) a throttle gives at kias, altFt, load factor g and climb rate climbFtps, on
 * power (no boards): throttleFor turned round (standard energy, dV/dt = g ((T - D) / W - sin climb)).
 */
export function ktpsAtThrottle(throttle, kias, altFt = POWER_BLOCK_FT, g = 1, climbFtps = 0, config = null) {
  const k = Math.max(kias, 1);
  const ktas = iasToTasKt(k, altFt);
  const extra = configExtraDragPerWeight(config, k, altFt, g);
  const excess = throttle * thrustPerWeight(k, altFt) - dragPerWeight(k, altFt, g) - extra - climbFtps / Math.max(ktas * KT_TO_FTPS, 1);
  return ((excess * G_FTPS2) / KT_TO_FTPS) * (k / ktas);
}

// ---- The engine: how the power follows the PCL (TS-218) -------------------------------------------------------------
//
// One model for every aircraft (the owner's ruling, TS-218; numbers in handling.js ENGINE). The engine is a state carried
// from step to step, { thr, lowSec, lagSec }:
//  - thr: the throttle the engine gives now (the model's share of full-power thrust, as above); null when nothing is
//    known of it (a fresh aircraft), and then the first throttle asked is taken at once, as before TS-218;
//  - from 5% torque up, thr follows the throttle asked at the quick rate, the full travel in ENGINE.quickSec (0.25 s),
//    up or down;
//  - lowSec: how long the torque has sat below ENGINE.idleTorquePct (5%), i.e. idle. Once it has sat there at least
//    ENGINE.idleSettleSec (1 s, an estimate: a brief dip is not "gone idle"), the PCL advanced past idle starts the lag:
//  - lagSec: the lag still to run. For ENGINE.idleLagSec (3.5 s) after the PCL is advanced the power does not rise at all;
//    then it follows at the quick rate. Delay then rise is chosen over a gentler ramp because the owner's words are a lag
//    ("once you go idle and the prop feathers there is lag"; "it's 3-4 seconds"), not a slow climb (an estimate of the
//    shape). Pulled back to idle during the lag, the advance is off; the next one, still from a settled idle, lags in full.
// A power reduction is never lagged. Each pilot asks for his throttle; what the engine gives is what the step flies.
// Formation pilots avoid idle because of the lag (TS-218): Lead keeps 20% or more (TS-216, lead-moves.js LEAD_POWER).

/** The engine of an aircraft from its power now (its tag's power; power.eng when an engine flew it): unknown when none. */
export function engineFrom(power) {
  if (power?.eng) return { ...power.eng };
  if (!power) return { thr: null, lowSec: 0, lagSec: 0 };
  const idle = power.stage === 'idle' || power.stage === 'idleBoards';
  return { thr: idle ? 0 : Math.max(0, Math.min(1, power.throttle ?? 0)), lowSec: 0, lagSec: 0 };
}

/**
 * One step of the engine (the model above): the engine `eng` with the throttle `wantThr` asked (clamped to 0..1) at kias and
 * altFt, over dt seconds. Returns the new engine; eng is not changed.
 */
export function engineStep(eng, wantThr, kias, altFt, dt) {
  const want = Math.max(0, Math.min(1, Number.isFinite(wantThr) ? wantThr : 0));
  if (!eng || eng.thr === null || eng.thr === undefined) return { thr: want, lowSec: 0, lagSec: 0 };
  const idle = (thr) => torquePct(thr, kias, altFt) < ENGINE.idleTorquePct;
  let { thr, lowSec, lagSec } = eng;
  const advanced = want > thr + 1e-9 && !idle(want);
  if (!advanced) lagSec = 0;
  else if (lagSec <= 0 && idle(thr) && lowSec >= ENGINE.idleSettleSec - 1e-9) lagSec = ENGINE.idleLagSec;
  if (lagSec > 0) {
    lagSec = Math.max(0, lagSec - dt);
    if (lagSec <= 1e-9) {
      lagSec = 0;
      lowSec = 0; // spooled up: from the next step the power rises at the quick rate
      return { thr, lowSec, lagSec };
    }
    return { thr, lowSec: lowSec + dt, lagSec };
  }
  const step = dt / ENGINE.quickSec;
  thr += Math.max(-step, Math.min(step, want - thr));
  return { thr, lowSec: idle(thr) ? lowSec + dt : 0, lagSec: 0 };
}

/** A power (powerFrom's) with the engine that flew it, so the next pilot of the aircraft carries it on (engineFrom). */
export function withEngine(power, eng) {
  return power && eng ? { ...power, eng } : power;
}

const RANK = Object.freeze({ power: 0, boards: 1, idle: 2, idleBoards: 3 });

/**
 * The power that flies an indicated-speed rate ktps (with climb and G) using no more than `top` (the planned way of
 * slowing, slow-down.js; null is power): the least in the owner's order of use that gives it (TS-61), so the ends of a
 * planned slow-down, where it barely slows, read as power and not as boards or idle. Where even `top` can't give it, `top`.
 * `floorThrottle`: the least throttle before the boards (0, or a rejoin's 5% torque, throttleAtTorque).
 */
export function powerFor(ktps, kias, altFt = POWER_BLOCK_FT, g = 1, climbFtps = 0, top = null, floorThrottle = 0, config = null) {
  const r = RANK[top ?? 'power'] ?? 0;
  const onPower = throttleFor(ktps, kias, altFt, g, climbFtps, null, config);
  if (onPower >= floorThrottle || r === 0) return powerFrom(null, Math.max(onPower, floorThrottle), kias, altFt);
  const withBoards = throttleFor(ktps, kias, altFt, g, climbFtps, 'boards', config);
  if (withBoards >= floorThrottle || r === 1) return powerFrom('boards', Math.max(withBoards, floorThrottle), kias, altFt);
  // At idle there is no throttle: idle alone if the slowing asked is no more than idle gives, else idle and the boards.
  const k = Math.max(kias, 1);
  const ktas = iasToTasKt(k, altFt);
  const asked = (ktps * (ktas / k) * KT_TO_FTPS) / G_FTPS2 + climbFtps / Math.max(ktas * KT_TO_FTPS, 1);
  const idleOnly = asked >= excessPerWeight('idle', k, altFt, g) - configExtraDragPerWeight(config, k, altFt, g);
  return powerFrom(idleOnly || r === 2 ? 'idle' : 'idleBoards', 0, kias, altFt);
}

/**
 * An aircraft's power: its slowing stage (slow-down.js) and the throttle it flies, at kias and altFt; null when the
 * throttle is not known (idle has none to know: it is idle).
 */
export function powerFrom(stage, throttle, kias, altFt = POWER_BLOCK_FT) {
  const st = stage === 'boards' || stage === 'idle' || stage === 'idleBoards' ? stage : null;
  if (st === 'idle' || st === 'idleBoards') return { stage: st, throttle: 0, kias, altFt };
  if (throttle === null || throttle === undefined || !Number.isFinite(throttle)) return null;
  return { stage: st, throttle, kias, altFt };
}

/**
 * The tag's power line: { text, red } or null. MAX at full power; TQ nn% at part power (the torque above); IDLE,
 * IDLE+BOARDS, or TQ nn% + BOARDS (power set and the speed brake out), the last three in red letters.
 */
/**
 * The HUD's torque (the owner's ruling: a "TQ" gauge on the HUD "so i can see how th power is modulating as it flies"):
 * { pct (0 at idle, capped at 100), text (powerWord's words without "TQ"), red }, or null with no power set.
 */
export function torqueReadout(power) {
  const w = powerWord(power);
  if (!w) return null;
  const idle = power.stage === 'idle' || power.stage === 'idleBoards';
  const pct = idle ? 0 : Math.min(100, Math.max(0, torquePct(power.throttle, power.kias, power.altFt ?? POWER_BLOCK_FT)));
  return { pct, text: w.text.replace(/^TQ /, ''), red: w.red };
}

export function powerWord(power) {
  if (!power) return null;
  if (power.stage === 'idle') return { text: 'IDLE', red: true };
  if (power.stage === 'idleBoards') return { text: 'IDLE+BOARDS', red: true };
  const tq = Math.round(torquePct(power.throttle, power.kias, power.altFt ?? POWER_BLOCK_FT));
  const set = power.throttle >= POWER_MAX_FROM || tq >= 100 ? 'MAX' : `TQ ${tq}%`;
  if (power.stage === 'boards') return { text: `${set} + BOARDS`, red: true };
  return { text: set, red: false };
}
