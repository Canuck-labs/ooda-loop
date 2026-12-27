// The dynamic envelope gate for Traffic Sim (Traffic spec, ALL-39 / ALL-40; the owner's ruling & 12 Oct 2026).
// Holds every roll the simulated pilot (circuit.js) and the path follower (path-follower.js) fly
// within the aircraft's physical envelope: its performance set (core aircraft-performance.js), the T-6A's unless a
// caller passes another (plan Step 5c Phase 1, so a CT-102B Astra II is held to its own stall line, not the T-6A's).
// With the T-6A's set:
//  - roll rate scales with true airspeed (0.58°/s per knot TAS, capped at 200°/s; ALL-39);
//  - G onset rate is capped at the airframe ceiling (6 G/s; ALL-40);
//  - bank is capped at the dynamic stall bank (acos(1 / stallLimitG(kias)), 76 KIAS landing flap per SMM 5.8 para 29).
import { KT_TO_FTPS } from '../../core/units.js';
import { bankDegFromG, easeRoll, gFromBankDeg } from '../../core/flight-math.js';
import { T6A_PERFORMANCE, T6A_G_ONSET_CEILING_GPS } from '../../core/t6-performance.js';

/** Steeper than this the level-turn G (1 / cos bank) is not this model's: the gate holds the roll only. */
export const GATE_G_MAX_BANK_DEG = 85;

/** T-6A 1 G stall speed with landing flap, KIAS (SMM 5.8 para 29; TR-52). */
const T6A_LANDING_FLAP_STALL_KIAS = 76;

/**
 * The fastest the gate lets G build (G per second): core T6A_G_ONSET_CEILING_GPS, 6 G/s (ALL-40; it was twice the T-6A's normal 4 G/s).
 * the owner: 4 G/s is the normal pull, not a wall; the gate only stops a pull no pilot could make.
 */
export const G_ONSET_CEILING = T6A_G_ONSET_CEILING_GPS; // core, 6 G/s (ALL-40; was 8, twice T6A_G_ONSET)

/**
 * The roll limits flown at a true airspeed (ft/s): the lower of the pilot's (`roll`) and the aircraft's own at that speed,
 * preserving pilot roll shaping options (`onsetSec`, `plannedStop`, `brakeAccelDps2`).
 * If roll is omitted or null, returns the aircraft's own roll limits at that speed. `perf` is the aircraft's performance
 * set (core aircraft-performance.js), the T-6A's unless given.
 */
export function rollLimitAt(tasFtps, roll = null, perf = T6A_PERFORMANCE) {
  const ktas = tasFtps / KT_TO_FTPS;
  if (!roll) return perf.rollLimitsAtKtas(ktas);
  const clamped = perf.rollWithin(roll, ktas);
  const out = { maxRateDps: clamped.maxRateDps, maxAccelDps2: clamped.maxAccelDps2 };
  if (roll.onsetSec > 0) out.onsetSec = roll.onsetSec;
  if (roll.plannedStop) out.plannedStop = true;
  if (roll.brakeAccelDps2 !== undefined) {
    const own = perf.rollLimitsAtKtas(ktas);
    out.brakeAccelDps2 = Math.min(roll.brakeAccelDps2, own.maxAccelDps2);
  }
  return out;
}

/**
 * The steepest bank the aircraft can hold at `kias` (indicated, kt), degrees: the bank whose G its speed can give (the
 * performance set's stallLimitG), with no margin; 0 at or below the 1 G stall. When `perf` is the T-6A and `config`
 * indicates landing flap, uses the 76 KIAS landing-flap stall (SMM 5.8 para 29; TR-52) instead of the clean one.
 * The stall line gateRoll holds every roll inside, and the one the Grob's builder flags an over-tight turn against
 * (astra-circuit.js, TR-171).
 */
export function stallBankDeg(kias, perf = T6A_PERFORMANCE, config = null) {
  const g = stallLimitGFor(kias, perf, config);
  return g > 1 ? bankDegFromG(g) : 0;
}

/**
 * The most G the wing gives at `kias` before it stalls, for a configuration: the landing-flap stall line
 * (`perf.limits.stallLandingKias`, or the T-6A's 76 KIAS, SMM 5.8 para 29) when `config` names landing flap, else the
 * clean 1 G stall (`perf.stallLimitG`). Shared by stallBankDeg and the circuit pilot's pull limit (circuit.js, TR-284).
 */
export function stallLimitGFor(kias, perf = T6A_PERFORMANCE, config = null) {
  const isLanding = typeof config === 'string' && config.toLowerCase().includes('land');
  const landingStall = perf?.limits?.stallLandingKias ?? (perf === T6A_PERFORMANCE ? T6A_LANDING_FLAP_STALL_KIAS : null);
  return isLanding && Number.isFinite(landingStall) ? perf.stallLimitG(kias, landingStall) : perf.stallLimitG(kias);
}

/**
 * The envelope gate: one step of the wings rolling toward targetDeg, held inside what the aircraft can do.
 *  - roll rate and roll onset: the lower of the pilot's (`roll`) and the aircraft's at this speed (rollLimitAt),
 *    carrying `onsetSec`, `plannedStop`, `brakeAccelDps2` and `rollAccelDps2` through to core easeRoll;
 *  - G onset: rolling steeper never builds the turn's G (1 / cos bank) faster than G_ONSET_CEILING
 *    (6 G/s, core, ALL-40) for the T-6A, twice its normal onset for another aircraft;
 *  - stall: never steeper than the bank whose G the speed can give (stallBankDeg, config-aware for T-6A landing flap).
 * `roll` is the pilot's limits, or null for the aircraft's own; `tasFtps` true airspeed, ft/s; `kias` indicated, kt;
 * `perf` the aircraft's performance set, the T-6A's unless given (so every caller that passes none flies as before).
 * Returns { bankDeg, rollRateDps, rollAccelDps2 }.
 */
export function gateRoll(bankDeg, rollRateDps, targetDeg, dt, roll, tasFtps, kias, perf = T6A_PERFORMANCE, rollAccelDps2 = 0, config = null) {
  const limits = rollLimitAt(tasFtps, roll, perf);
  const onset = limits.onsetSec > 0 ? limits.onsetSec : 0;
  const gOnsetCeiling = perf === T6A_PERFORMANCE ? G_ONSET_CEILING : 2 * perf.gOnset.maxRateDps; // ALL-40 for the T-6A
  const rate0 = Math.max(-limits.maxRateDps, Math.min(limits.maxRateDps, rollRateDps));
  if (!(dt > 0)) return { bankDeg, rollRateDps: rate0, rollAccelDps2: onset > 0 ? rollAccelDps2 : 0 };

  let target = targetDeg;
  const stallBank = stallBankDeg(kias, perf, config);
  if (Math.abs(target) < GATE_G_MAX_BANK_DEG && stallBank > 0 && Math.abs(target) > stallBank) target = Math.sign(target) * stallBank;
  if (Math.abs(target - bankDeg) < 1e-6 && Math.abs(rate0) < 1e-6 && Math.abs(onset > 0 ? rollAccelDps2 : 0) < 1e-6) {
    return { bankDeg: target, rollRateDps: 0, rollAccelDps2: 0 };
  }
  const steeper = Math.abs(target) > Math.abs(bankDeg) && Math.sign(target) === (Math.sign(bankDeg) || Math.sign(target));
  const easeOpts = onset > 0 ? { ...limits, accelDps2: rollAccelDps2 } : limits;
  if (!steeper || Math.abs(bankDeg) >= GATE_G_MAX_BANK_DEG) {
    const r = easeRoll(bankDeg, rate0, target, dt, easeOpts);
    return onset > 0 ? r : { ...r, rollAccelDps2: 0 };
  }

  // The roll rate that builds G at the onset limit, read a little ahead so the rate eases down smoothly
  const ahead = Math.min(GATE_G_MAX_BANK_DEG, Math.abs(bankDeg) + (rate0 * rate0) / (2 * limits.maxAccelDps2));
  const phi = (ahead * Math.PI) / 180;
  const gRate = Math.tan(phi) / Math.cos(phi); // G per radian of bank
  const capDps = gRate > 1e-9 ? ((gOnsetCeiling / gRate) * 180) / Math.PI : limits.maxRateDps;
  const cappedOpts = { ...easeOpts, maxRateDps: Math.min(limits.maxRateDps, Math.max(capDps, 1)) };
  const r = easeRoll(bankDeg, rate0, target, dt, cappedOpts);

  // Backstop: this step's G change held to the onset ceiling
  if (Math.abs(r.bankDeg) > Math.abs(bankDeg) && Math.abs(r.bankDeg) < GATE_G_MAX_BANK_DEG) {
    const gMax = gFromBankDeg(bankDeg) + gOnsetCeiling * dt;
    if (gFromBankDeg(r.bankDeg) > gMax + 1e-9) {
      const bank = Math.sign(r.bankDeg) * bankDegFromG(gMax);
      const rate = (bank - bankDeg) / dt;
      return { bankDeg: bank, rollRateDps: rate, rollAccelDps2: onset > 0 ? (rate - rate0) / dt : 0 };
    }
  }
  return onset > 0 ? r : { ...r, rollAccelDps2: 0 };
}
