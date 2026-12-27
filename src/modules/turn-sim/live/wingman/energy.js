// Shared formation energy model, braking capacities, continuous torque floor, and unified speed-brake arbiter
// (Step 12.4 "One energy model"; the review §B/§C, the owner's ruling Rulings 1-3).
// Where it fits: single source of truth for stopping distance, planned rejoin overtake, real stepLead deceleration,
// continuous torque-floor scheduling, and speed-brake hysteresis shared across B06 rejoin techniques (sarj, trj,
// rejoin-overshoot), B11 power (fighting-wing.js), B12 guard (separation.js), and close capture (close-formation.js,
// wingman.js, supervisor.js).
// Wraps existing core/live T-6A thrust/drag/TAS helpers — never duplicates an aerodynamic formula.
// Units: indicated speeds in KIAS, true speeds in KTAS or true ft/s, accelerations/decelerations in true ft/s²,
// distances and altitudes in ft, times in s, torque in %.
import { excessFnFor, iasToTasKt } from '../../../../core/t6-performance.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../core/units.js';
import { STEP_SEC } from '../flight.js';
import { POWER_BLOCK_FT, throttleAtTorque, configExtraDragPerWeight } from '../power.js';
import { extraDragPerWeight } from '../slow-down.js';
import { TRJ_DECISION_FT_DEFAULT, TRJ_DECISION_FT_RANGE } from '../moves.js';
import { FW_WING } from '../wing-moves.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (u) => {
  const t = clamp01(u);
  return t * t * (3 - 2 * t);
};

/**
 * True airspeed rate per 1 KIAS at `(kias, altFt)`, in `(true ft/s) / KIAS`.
 * Safely clamps `kias` to `>= 1` KIAS and defaults `altFt` to `POWER_BLOCK_FT` (8,000 ft).
 */
export function tasFtpsPerKias(kias, altFt = POWER_BLOCK_FT) {
  const k = Math.max(kias || 1, 1);
  const alt = Number.isFinite(altFt) ? altFt : POWER_BLOCK_FT;
  return (iasToTasKt(k, alt) * KT_TO_FTPS) / k;
}

/** Converts an indicated speed difference `dKias` (KIAS) to true speed difference (true ft/s) at `(kias, altFt)`. */
export function deltaKiasToTrueFtps(dKias, kias, altFt = POWER_BLOCK_FT) {
  return dKias * tasFtpsPerKias(kias, altFt);
}

/** Converts a true speed difference `vFtps` (true ft/s) to indicated speed difference (KIAS) at `(kias, altFt)`. */
export function trueFtpsToDeltaKias(vFtps, kias, altFt = POWER_BLOCK_FT) {
  return vFtps / tasFtpsPerKias(kias, altFt);
}

/** Walking-pace true closure reference on Lead in true ft/s (10 kt true = 16.8781 ft/s; the owner's ruling Ruling 3). */
export function walkingPaceFtps() {
  return FW_WING.energy.walkingPaceKt * KT_TO_FTPS;
}

/**
 * Single source of truth for the clamped turning-rejoin 3D slant decision point (ft), reading `rejoin?.decisionFt`
 * with fallback to `moves.js` `TRJ_DECISION_FT_DEFAULT` (200 ft) within `TRJ_DECISION_FT_RANGE` ([60, 250] ft).
 */
export function rejoinDecisionFt(rejoin) {
  const raw = Number(rejoin?.decisionFt ?? TRJ_DECISION_FT_DEFAULT);
  const val = Number.isFinite(raw) ? raw : TRJ_DECISION_FT_DEFAULT;
  return clamp(val, TRJ_DECISION_FT_RANGE[0], TRJ_DECISION_FT_RANGE[1]);
}

/**
 * Single rejoin closure rate (true ft/s, `>= 0`) shared by B11 power/brakes, B12 closeRegime guard, and T11 overshoot
 * so all three layers of Ruling 1 evaluate the exact same deceleration demand (Step 12.4).
 */
export function rejoinClosureFtps(seen) {
  return Math.max(0, seen?.closure ?? 0);
}

/**
 * Single stop-buffer distance behind Lead (ft) where closure must reach walking pace (95 ft from `FW_WING.overshoot.stopBufferFt`,
 * shrinking smoothly to `max(45, decisionFt - 50)` for TRJ decision points below 145 ft so a 100 ft DP retains 50 ft of braking
 * room above 1.5 wingspans; the review §C, TS-253).
 */
export function rejoinStopBufferFt(rejoin) {
  const stopBufferFt = FW_WING.overshoot.stopBufferFt;
  if (rejoin?.kind === 'trj') {
    return Math.min(stopBufferFt, Math.max(45, rejoinDecisionFt(rejoin) - 50));
  }
  return stopBufferFt;
}

/**
 * Real `stepLead` level deceleration at `torquePct` (%), indicated airspeed `kias` (KIAS), density altitude `altFt` (ft),
 * load factor `g`, and optional clean-only speed brake / gear-flap `config`, in `true ft/s²` (`>= minFtps2`).
 * Algebraically matches `fluid-lead.js` `stepLead` and `close-formation.js` `brakingFtps2`.
 */
export function decelAtTorqueFtps2(
  torquePct,
  kias,
  altFt = POWER_BLOCK_FT,
  g = 1,
  { boards = false, config = null, minFtps2 = 0 } = {},
) {
  const k = Math.max(Number.isFinite(kias) ? kias : 1, 1);
  const alt = Number.isFinite(altFt) ? altFt : POWER_BLOCK_FT;
  const loadG = Number.isFinite(g) ? g : 1;
  const tasKt = iasToTasKt(k, alt);
  const thr = torquePct <= 0 ? 0 : throttleAtTorque(torquePct, k, alt);
  const cleanConfig = !config || config === 'clean';
  const boardsExtra = cleanConfig && boards ? extraDragPerWeight('boards', k) : 0;
  const cfgExtra = cleanConfig ? 0 : configExtraDragPerWeight(config, k, alt, loadG);
  const decel = -(excessFnFor(thr)(tasKt, alt, loadG) - boardsExtra - cfgExtra) * G_FTPS2;
  return Math.max(minFtps2, decel);
}

/**
 * Real `stepLead` MAX-power (`100%` torque) forward acceleration at `(kias, altFt, g, config)` in `true ft/s²` (`>= 0.1`).
 * Algebraically matches `close-formation.js` `pushFtps2`.
 */
export function pushAccelFtps2(kias, altFt = POWER_BLOCK_FT, g = 1, config = null) {
  const k = Math.max(Number.isFinite(kias) ? kias : 1, 1);
  const alt = Number.isFinite(altFt) ? altFt : POWER_BLOCK_FT;
  const loadG = Number.isFinite(g) ? g : 1;
  const tasKt = iasToTasKt(k, alt);
  const thr = throttleAtTorque(100, k, alt);
  const cfgExtra = !config || config === 'clean' ? 0 : configExtraDragPerWeight(config, k, alt, loadG);
  return Math.max(0.1, (excessFnFor(thr)(tasKt, alt, loadG) - cfgExtra) * G_FTPS2);
}

/**
 * Real T-6A braking ladder at `(kias, altFt, g, config)`, all in `true ft/s²`:
 *  - `rollback20Ftps2`: smooth 20%-TQ clean rollback capacity;
 *  - `planDecelFtps2`: planned rejoin slow-down (Ruling 2: `planShare = 0.5` of rollback, floor `minPlanDecelFtps2`);
 *  - `guardDecelFtps2`: rollback share (`guardShare = 0.85`) below which the close-pass guard stays quiet and torque floor stays 20%;
 *  - `floor6DecelFtps2`: deceleration at the lower continuous rejoin torque floor (`floorMinTorquePct = 6%`);
 *  - `idleCleanFtps2`: idle clean airframe deceleration (`0%` TQ, no boards);
 *  - `idleBoardsFtps2`: idle + speed brake deceleration (clean config only; equals `idleCleanFtps2` when dirty);
 *  - `overshootDecelFtps2`: derated idle + boards ceiling (`overshootShare = 0.8`) above which overshoot fires (Ruling 1).
 */
export function brakingCapacities(kias, altFt = POWER_BLOCK_FT, g = 1, config = null) {
  const E = FW_WING.energy;
  const rollback20Ftps2 = Math.max(0.5, decelAtTorqueFtps2(FW_WING.bleedMinTorquePct, kias, altFt, g, { config }));
  const planDecelFtps2 = Math.max(E.minPlanDecelFtps2, E.planShare * rollback20Ftps2);
  const guardDecelFtps2 = Math.max(0.5, E.guardShare * rollback20Ftps2);
  const floor6DecelFtps2 = Math.max(guardDecelFtps2 + 0.1, decelAtTorqueFtps2(E.floorMinTorquePct, kias, altFt, g, { config }));
  const idleCleanFtps2 = Math.max(floor6DecelFtps2, decelAtTorqueFtps2(0, kias, altFt, g, { config }));
  const idleBoardsFtps2 = Math.max(idleCleanFtps2, decelAtTorqueFtps2(0, kias, altFt, g, { boards: true, config }));
  const overshootDecelFtps2 = Math.max(1.5, E.overshootShare * idleBoardsFtps2);
  return {
    rollback20Ftps2,
    planDecelFtps2,
    guardDecelFtps2,
    floor6DecelFtps2,
    idleCleanFtps2,
    idleBoardsFtps2,
    overshootDecelFtps2,
  };
}

/**
 * Constant deceleration (true ft/s²) needed to bring `closureFtps` (true ft/s) down to `targetClosureFtps` (true ft/s,
 * default `walkingPaceFtps()`) by `stopBufferFt` (ft) after `reactSec` (s) of reaction/ramp travel (the review §C).
 * Returns `0` when already at or below target closure, and `Infinity` when remaining braking distance `<= 1 ft`.
 */
export function neededDecelFtps2(
  distFt,
  stopBufferFt,
  closureFtps,
  targetClosureFtps = walkingPaceFtps(),
  reactSec = 0,
) {
  if (!(closureFtps > targetClosureFtps)) return 0;
  const dAvail = (distFt - stopBufferFt) - closureFtps * reactSec;
  if (!(dAvail > 1)) return Infinity;
  return (closureFtps * closureFtps - targetClosureFtps * targetClosureFtps) / (2 * dAvail);
}

/**
 * Planned rejoin indicated-airspeed overtake over Lead (KIAS) from constant-deceleration kinematics along remaining
 * distance `dRemFt` (ft) down to `gateTrueClosureKt` (kt true closure) at `planDecelFtps2` (true ft/s²), subtracting
 * any inner-turn-circle geometric closure advantage `turnCircleAdvFtps` (true ft/s) and capping at `farMaxOverKias` (KIAS).
 * Replaces live rejoin callers' use of planner `ride.js` `rejoinSpeedOverKt` (Step 12.4, Ruling 2).
 */
export function plannedOvertakeKias({
  dRemFt,
  gateTrueClosureKt,
  farMaxOverKias,
  planDecelFtps2,
  turnCircleAdvFtps = 0,
  kias,
  altFt = POWER_BLOCK_FT,
}) {
  const vGateFtps = Math.max(0, gateTrueClosureKt * KT_TO_FTPS);
  const vPlanFtps = Math.sqrt(vGateFtps * vGateFtps + 2 * Math.max(planDecelFtps2, 0.2) * Math.max(0, dRemFt));
  const vOverFtps = vPlanFtps - (turnCircleAdvFtps ?? 0);
  return Math.min(farMaxOverKias, trueFtpsToDeltaKias(vOverFtps, kias, altFt));
}

/**
 * Excess altitude above `targetHeightFt` (ft) expressed as equivalent KIAS gain (specific energy: `sqrt(V^2 + 2 g dh) - V`,
 * converted from true ft/s to KIAS via `ownKias / tasFtps`; zero inside `deadFt`).
 */
export function excessHeightKias(heightFt, targetHeightFt, tasFtps, ownKias, deadFt = 8) {
  const dh = heightFt - targetHeightFt;
  if (!(dh > deadFt) || !(tasFtps > 1)) return 0;
  return ((Math.sqrt(tasFtps * tasFtps + 2 * G_FTPS2 * dh) - tasFtps) * Math.max(ownKias, 1)) / tasFtps;
}

/**
 * Continuous torque floor (%) across fighting wing, rejoins, and overshoot break-off (Step 12.4, the review §C):
 *  - Normal fighting wing (`rejoinWeight = 0, idleAllowedWeight = 0`): holds `FW_WING.bleedMinTorquePct` (20% TQ).
 *  - Active rejoin (`rejoinWeight > 0`): holds 20% TQ while `aNeedFtps2 <= cap.guardDecelFtps2`, then slides C1-smoothly
 *    down toward `FW_WING.energy.floorMinTorquePct` (6% TQ, keeping > 5% idle lag threshold) across `guardDecel -> floor6Decel`.
 *  - Overshoot break-off (`idleAllowedWeight: 0 -> 1`): slides smoothly down to 0% idle.
 */
export function continuousTorqueFloorPct(aNeedFtps2, cap, rejoinWeight = 0, idleAllowedWeight = 0) {
  const hi = FW_WING.bleedMinTorquePct;
  const lo = FW_WING.energy.floorMinTorquePct;
  const wRj = clamp01(rejoinWeight);
  const wIdle = clamp01(idleAllowedWeight);
  const span = Math.max(cap.floor6DecelFtps2 - cap.guardDecelFtps2, 0.25);
  const rawU = Number.isFinite(aNeedFtps2)
    ? (aNeedFtps2 - cap.guardDecelFtps2) / span
    : aNeedFtps2 === Infinity
      ? 1
      : 0;
  const u = smoothstep(rawU);
  const rjFloor = hi + wRj * u * (lo - hi);
  return rjFloor * (1 - wIdle);
}

/** Initial unified speed-brake arbiter state (`offSec = 999` so first deploy does not wait for cooldown after spawn). */
export function startBrakeArbiter() {
  return { on: false, dwellSec: 0, holdSec: 0, offSec: 999 };
}

/**
 * One step of the unified speed-brake arbiter (Step 12.4, the review §B/§C, TS-234 real physical step with band & hold timers).
 * `req`: `{ need, override ('none'|'forceOn'|'forceOff'), onDwellSec, minHoldSec, minOffSec, onNeed, offNeed, cleanConfig }`.
 * Never deploys boards outside clean configuration (`cleanConfig === false`). Returns new state `{ on, dwellSec, holdSec, offSec }`.
 */
export function stepBrakeArbiter(prev, req = {}, dt = STEP_SEC, cfg = FW_WING.brakes) {
  const p = prev ?? startBrakeArbiter();
  const {
    need = 0,
    override = 'none',
    onDwellSec = cfg.arbiterOnSec,
    minHoldSec = cfg.arbiterHoldSec,
    minOffSec = cfg.arbiterOffSec,
    onNeed = cfg.onNeed,
    offNeed = cfg.offNeed,
    cleanConfig = true,
  } = req ?? {};

  if (!cleanConfig || override === 'forceOff') {
    return {
      on: false,
      dwellSec: 0,
      holdSec: 0,
      offSec: p.on ? 0 : Math.min(999, (p.offSec ?? 999) + dt),
    };
  }
  if (override === 'forceOn') {
    return {
      on: true,
      dwellSec: 0,
      holdSec: p.on ? (p.holdSec ?? 0) + dt : dt,
      offSec: 0,
    };
  }
  if (!p.on) {
    const offSec = Math.min(999, (p.offSec ?? 999) + dt);
    const dwellSec = need >= onNeed ? (p.dwellSec ?? 0) + dt : 0;
    if (offSec >= minOffSec - 1e-9 && dwellSec >= onDwellSec - 1e-9) {
      return { on: true, dwellSec: 0, holdSec: 0, offSec: 0 };
    }
    return { on: false, dwellSec, holdSec: 0, offSec };
  }
  const holdSec = (p.holdSec ?? 0) + dt;
  if (holdSec >= minHoldSec - 1e-9 && need <= offNeed) {
    return { on: false, dwellSec: 0, holdSec: 0, offSec: 0 };
  }
  return { on: true, dwellSec: 0, holdSec, offSec: 0 };
}
