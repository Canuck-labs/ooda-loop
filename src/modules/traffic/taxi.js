// The full stop's rollout and taxi-in for the Traffic Sim (the owner's ruling): an aircraft that lands on 29L
// "for the stop" slows on the runway to 20 kt by its end, turns off, taxis at 20 kt along the taxiways, across 29R
// and onto the ramp, and stops in front of the Bandit hangar; there it is removed.
//
//   - The path is the touchdown spot, then the points in airfield.js TAXI_IN_29L, with each corner rounded into
//     an arc (TAXI.turnRadiusFt, less where a leg is too short for it).
//   - The rollout slows evenly, from the ground speed at touchdown to 20 kt where the turn-off arc starts.
//   - It taxis at 20 kt, and slows evenly to a stop at the hangar (TAXI.stopDecelFtps2).
//   - The runway is clear once the aircraft is TAXI.runwayClearFt past the end of its turn off 29L; until then
//     touch-and-goes behind it fly a low approach (sim.js).
//
// Positions in map feet (x east, y north), headings compass degrees true. Speeds here are ground speeds: on the
// ground the sim shows ground speed. Nothing here reads a setting or the page.
import { ktToFtps } from '../../core/units.js';
import { compassDegFromVector, wrapDeg180 } from '../../core/angles.js';
import {
  TAXI_IN_29L,
  TAXI_OUT_ALPHA_29L,
  ALPHA_LINEUP_ALONG_FT,
  RUNWAY_29L_TRUE_HDG_DEG,
  holdShortSlotPos,
} from './airfield.js';

export { holdShortSlotPos };

export const TAXI = Object.freeze({
  /** Taxi speed, kt ground speed (the owner's ruling). */
  kt: 20,
  /** Taxi speed from Hold-Short Alpha onto RWY 29L, kt ground speed (est., TR-265). */
  alphaLineupKt: 15,
  /** Radius of each taxi turn, ft (an estimate, about a taxiway fillet; 0.18 g at 20 kt). */
  turnRadiusFt: 200,
  /** Gentle aero/rolling deceleration along the long 29L runway before braking, ft/s² (est., Q7 the owner's ruling). */
  coastDecelFtps2: 0.3,
  /** Firm dry braking before the 29L turn-off (~0.30 g), ft/s² (est., Q7 the owner's ruling). */
  brakeDecelFtps2: 9.6,
  /** Stabilized at 20 kt taxi speed this far before beginning the 200 ft radius 90° turn-off, ft (est., Q7). */
  brakeLeadFt: 250,
  /** Braking to the stop at the hangar, ft/s² (an estimate, a gentle stop: about 190 ft from 20 kt). */
  stopDecelFtps2: 3,
  /** Stopped in front of the hangar this long before the aircraft is removed, s (an estimate). */
  holdSec: 5,
  /** The runway is clear this far past the end of the turn off 29L, ft (an estimate: the tail past the hold line). */
  runwayClearFt: 150,
});

/** Arc points every this many degrees of turn. */
const ARC_STEP_DEG = 2;

function roundTaxiCorners(corners, { turnRadiusFt = TAXI.turnRadiusFt, finalLegStraightFt = 0 } = {}) {
  const pts = [{ x: corners[0].x, y: corners[0].y }];
  let turnStart = null, turnEnd = null;
  for (let i = 1; i < corners.length - 1; i++) {
    const p0 = corners[i - 1], p1 = corners[i], p2 = corners[i + 1];
    const inLen = Math.hypot(p1.x - p0.x, p1.y - p0.y), outLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const h1 = compassDegFromVector(p1.x - p0.x, p1.y - p0.y), h2 = compassDegFromVector(p2.x - p1.x, p2.y - p1.y);
    const turn = wrapDeg180(h2 - h1);
    if (Math.abs(turn) < 1 || inLen < 1 || outLen < 1) { pts.push({ x: p1.x, y: p1.y }); continue; }
    const half = Math.tan(Math.abs(turn) * Math.PI / 360);
    // The arc's ends sit this far either side of the corner: no more than half of either leg (all of the first,
    // the runway, and of the last, to the stop).
    const inRoom = i === 1 ? inLen : inLen / 2;
    const endOutRoom = finalLegStraightFt > 0 ? Math.max(0, outLen - finalLegStraightFt) : outLen;
    const outRoom = i === corners.length - 2 ? endOutRoom : outLen / 2;
    const tangent = Math.min(turnRadiusFt * half, inRoom, outRoom);
    const r = tangent / half;
    const a = { x: p1.x - (p1.x - p0.x) / inLen * tangent, y: p1.y - (p1.y - p0.y) / inLen * tangent };
    const side = Math.sign(turn); // +1 a right turn
    const n1 = h1 * Math.PI / 180;
    // The arc's centre is square off the inbound leg, on the side it turns to.
    const c = { x: a.x + side * r * Math.cos(n1), y: a.y - side * r * Math.sin(n1) };
    if (i === 1) pts.push({ ...a, mark: 'turn_start' }); else pts.push(a);
    const steps = Math.max(2, Math.ceil(Math.abs(turn) / ARC_STEP_DEG));
    for (let k = 1; k <= steps; k++) {
      const hdg = (h1 + turn * k / steps) * Math.PI / 180;
      pts.push({ x: c.x - side * r * Math.cos(hdg), y: c.y + side * r * Math.sin(hdg), ...(i === 1 && k === steps ? { mark: 'turn_end' } : {}) });
    }
  }
  const last = corners[corners.length - 1];
  pts.push({ x: last.x, y: last.y });
  let s = 0;
  const path = pts.map((p, i) => {
    if (i > 0) s += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
    if (p.mark === 'turn_start') turnStart = s;
    if (p.mark === 'turn_end') turnEnd = s;
    return Object.freeze({ x: p.x, y: p.y, s });
  });
  return { path, lengthFt: s, turnStart, turnEnd };
}

/**
 * The taxi-in from `from` ({ x, y }, the aircraft on the runway at touchdown), rolling at `v0Ftps` ground speed.
 * Returns a frozen plan: the path as points with their distance along it (`s`), the length, where the turn off the
 * runway starts (`turnS`), where the runway is clear (`clearS`) and the touchdown ground speed.
 */
export function buildTaxiIn(from, v0Ftps, route = TAXI_IN_29L) {
  const corners = [{ x: from.x, y: from.y }, ...route];
  const { path, lengthFt, turnStart, turnEnd } = roundTaxiCorners(corners);
  const turnS = turnStart ?? 0;
  return Object.freeze({ path: Object.freeze(path), lengthFt, turnS, clearS: (turnEnd ?? turnS) + TAXI.runwayClearFt, v0Ftps });
}

/**
 * Smooth rounded taxi-out path from Hold-Short Alpha slot `fromSlotIdx` along connector F2 onto RWY 29L
 * centreline (`alongFt = 150 ft`, aligned to `298.6°` true). Reuses the shared corner-fillet builder.
 */
export function buildTaxiOutAlpha(fromSlotIdx = 0) {
  const slot = holdShortSlotPos(fromSlotIdx);
  const corners = [{ x: slot.x, y: slot.y }, TAXI_OUT_ALPHA_29L[1], TAXI_OUT_ALPHA_29L[2]];
  // Keep at least 15 ft straight along 29L after the fillet so the aircraft rolls cleanly onto 298.6° true.
  const { path, lengthFt, turnStart, turnEnd } = roundTaxiCorners(corners, { finalLegStraightFt: 15 });
  return Object.freeze({
    path: Object.freeze(path),
    lengthFt,
    turnS: turnStart ?? 0,
    clearS: turnEnd ?? lengthFt,
    lineupAlongFt: ALPHA_LINEUP_ALONG_FT,
    lineupHeadingDeg: RUNWAY_29L_TRUE_HDG_DEG,
    slotIdx: slot.slotIdx,
  });
}

/** One taxi-out step from Alpha onto 29L: `{ s, ftps, done }`. */
export function taxiOutStep(plan, s, dt) {
  const vMax = ktToFtps(TAXI.alphaLineupKt);
  const vStart = Math.sqrt(Math.max(25, 2 * 4 * Math.max(0, s)));
  const vStop = Math.sqrt(2 * TAXI.stopDecelFtps2 * Math.max(0, plan.lengthFt - s));
  const ftps = Math.min(vMax, vStart, vStop);
  const next = Math.min(plan.lengthFt, s + Math.max(ftps, 2) * dt);
  return { s: next, ftps: next >= plan.lengthFt ? 0 : ftps, done: next >= plan.lengthFt };
}

/**
 * Ground speed at `s` along the plan, ft/s (Q7 realistic rollout, the owner's ruling):
 * gentle aero/rolling coast along 29L capped by firm ~0.30 g braking into stabilized 20 kt taxi speed
 * just before the turn-off, then 20 kt along the taxiways and a gentle stop at the hangar.
 */
export function taxiSpeedFtps(plan, s) {
  const vTaxi = ktToFtps(TAXI.kt);
  const v0 = Math.max(plan.v0Ftps, vTaxi);
  let roll = vTaxi;
  if (s < plan.turnS) {
    const sPos = Math.max(0, s);
    const brakeEndS = Math.max(0, plan.turnS - TAXI.brakeLeadFt);
    const vCoast = Math.sqrt(Math.max(vTaxi * vTaxi, v0 * v0 - 2 * TAXI.coastDecelFtps2 * sPos));
    const vBrake = Math.sqrt(vTaxi * vTaxi + 2 * TAXI.brakeDecelFtps2 * Math.max(0, brakeEndS - sPos));
    // Short remaining runway guard: if firm braking to brakeEndS would drop instantaneously at s = 0,
    // brake smoothly forward from touchdown speed v0 at brakeDecelFtps2 down to vTaxi.
    const vForwardBrake = Math.sqrt(Math.max(vTaxi * vTaxi, v0 * v0 - 2 * TAXI.brakeDecelFtps2 * sPos));
    roll = Math.max(vTaxi, Math.min(vCoast, Math.max(vBrake, vForwardBrake)));
  }
  const stop = Math.sqrt(2 * TAXI.stopDecelFtps2 * Math.max(0, plan.lengthFt - s));
  return Math.min(roll, stop);
}

/** Where `s` along the plan is: { x, y, headingDeg }. */
export function taxiPosition(plan, s) {
  const path = plan.path;
  let lo = 0, hi = path.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path[mid].s <= s) lo = mid; else hi = mid;
  }
  const p0 = path[lo], p1 = path[hi];
  const f = p1.s > p0.s ? Math.min(1, Math.max(0, (s - p0.s) / (p1.s - p0.s))) : 1;
  return { x: p0.x + (p1.x - p0.x) * f, y: p0.y + (p1.y - p0.y) * f, headingDeg: compassDegFromVector(p1.x - p0.x, p1.y - p0.y) };
}

/** One step of `dt` seconds from `s`: { s, ftps, done }, done once stopped at the hangar. */
export function taxiStep(plan, s, dt) {
  // At least 1 ft/s, so the last few feet of the stop are covered (the even stop never quite gets there).
  const ftps = taxiSpeedFtps(plan, s);
  const next = Math.min(plan.lengthFt, s + Math.max(ftps, 1) * dt);
  return { s: next, ftps: next >= plan.lengthFt ? 0 : ftps, done: next >= plan.lengthFt };
}
