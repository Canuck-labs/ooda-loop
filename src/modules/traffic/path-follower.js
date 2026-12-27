// The path follower: the one piece of code that moves an aircraft along a
// built path (Traffic spec, "How the aircraft moves", items 1-9; refactor PR 2).
//
// Each step it flies the aircraft along the route's ground track at its ground
// speed, then works out from where it is:
//   - heading: the track there plus the crab for the wind, never stepping at a
//     corner of the drawn path (the track is read across a short window, so a
//     rounded turn drawn as short straight pieces still turns smoothly);
//   - bank: what that heading rate needs at this true airspeed, signed (right
//     positive), eased in and out at the roll-rate setting;
//   - pitch: the climb angle plus the angle of attack, less the fuselage datum (T6A_PITCH); 2.5° on the wheels.
// The roll gate and the drawn pitch use the aircraft's own performance set, read by its type (types.js perfFor: the
// T-6A's for a CT-156 and every type without one, the Astra II's for a CT-102B; plan Step 5c Phase 3). It is looked up,
// never kept on the aircraft, so a snapshot of the run stays plain data.
// Speeds: the route's speeds are KIAS; true airspeed comes from KIAS and
// height (iasToTasKt) in every wind, and ground speed from the wind triangle.
import { ktToFtps, G_FTPS2 } from '../../core/units.js';
import { wrapDeg180, compassDegFromVector } from '../../core/angles.js';
import { legOffsetsFt } from '../../core/geo.js';
import { bankDegFromTurnRate, turnRateFromBankRadPerSec, easeRoll, easeValue, gFromBankDeg } from '../../core/flight-math.js';
import { windTriangle } from '../../core/wind.js';
import { glideDragPerWeight, T6A_LIMITS } from '../../core/t6-performance.js';
import { gateRoll } from './envelope.js';
import { perfFor } from './types.js';
import { THRESHOLD_DATA_ELEV_FT, THRESHOLD_29L, DEPARTURE_END_29L, NUMBER_BASE_PAST_THRESHOLD_FT, FLARE_FROM_FT, TOUCHDOWN_PAST_NUMBERS_FT, runwayFrameFt } from './airfield.js';
import { iasToTasKt, heightFactor, temperatureKey, windowOf, DEFAULT_WINDOW_OUT_FT } from './weather.js';
import { posOnRoute, routePath, samplePathXY, posOnResolvedPath, DEFAULT_ROUTE_OPTIONS } from './route.js';
import { ROLL, ROUTINE_ROLL, PFL_ROLL, CIRCUIT } from './circuit.js';
import { ASTRA_TG_ROTATE_KIAS } from './astra-design.js';
import { BEHAVIOUR, CONFIG } from './behaviour.js';

import { LEVEL_WANDER_PHASES, FLOWN_ID } from './manoeuvres.js';
import { PILOT_PROFILES, PILOT_SHARED, LATERAL_PHASE_LIMITS } from './pilot-profiles.js';
import { stepPilotAltitude, stepPilotWindowAlt, stepPilotLateral, stepPilotSpeed } from './pilot-brain.js';

/** Map lookup for O(1) prototype-safe lateral phase limits without Object.create(null) dictionary lookups. */
const LAT_PHASE_LIMITS = new Map(Object.entries(LATERAL_PHASE_LIMITS));
const FINAL_LAT_LIM = LATERAL_PHASE_LIMITS.final;
/** T-6A 1 G stall speed with landing flap, KIAS (SMM 5.8 para 29; TR-52; matches envelope.js). */
const T6A_LANDING_FLAP_STALL_KIAS = 76;

function pilotSpeedFloorKt(perf, config) {
  const landingFlap = config === CONFIG.gearLandingFlap;
  const baseStallKt = landingFlap
    ? (Number.isFinite(perf.limits.stallLandingKias)
        ? perf.limits.stallLandingKias
        : (perf.limits === T6A_LIMITS ? T6A_LANDING_FLAP_STALL_KIAS : perf.limits.stallKias))
    : perf.limits.stallKias;
  return baseStallKt + PILOT_SHARED.stallMarginKt;
}

/** Phases that keep crisp tactical roll limits (ROLL); routine pattern/entry legs use gentler ROUTINE_ROLL. */
const CRISP_ROLL_PHASES = new Set(['break', 'closed_pattern', 'breakout', 'flinch', 'evade']);

/** How close to the runway's height counts as on the wheels (an estimate). */
const ON_WHEELS_FT = 0.5; // under the flare's last few feet (TR-96)
/** Mid-runway overshoot threshold on 29L (matches circuit.js overshootAlongFt = 0.5 * runwayLen; TR-241). */
const RUNWAY_29L_MID_FT = 0.5 * Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);

/**
 * The drawn attitude (TR-97, the owner's ruling): bank and climb are read off the path this many seconds either side, and
 * the nose eases toward its attitude at most this pitch rate and its change. Estimates, tuned by eye.
 */
const ATTITUDE_HALF_SEC = 1;
const PITCH_EASE = Object.freeze({ maxRateDps: 10, maxAccelDps2: 20 });

/** Maximum vertical slew rate when engaging or clearing altitude-hold wander, ft/s (900 fpm, est.; TR-225). */
const ALT_WANDER_SLEW_FTPS = 15;
/**
 * The pilot eases into and out of a height correction: the correction's own climb rate changes at no more than this much G,
 * so putting an old height error right at the perch or on a go-around is not a snatch and a let-go. Closing time for the last
 * few feet, s. Both estimates.
 */
const ALT_CORRECTION_FTPS2 = 0.25 * G_FTPS2;
const ALT_CORRECTION_TAU_SEC = 1;
/** Below this height above the runway he watches the room left for height error, and how far ahead he looks (estimates). */
const ALT_ROOM_FROM_FT = 300;
const ALT_ROOM_AHEAD_SEC = 0.5;
/** Just inside the 900 ft/min that a height correction may use, ft/s. */
const ALT_CORRECTION_MOST_FTPS = 0.95 * ALT_WANDER_SLEW_FTPS;

/** One step of the height error's change from `cur` (changing at `rate`, ft/s) toward `target` (changing at `targetRate`). */
function easeAltBias(cur, rate, target, targetRate, dt, room = null) {
  const e = target - cur;
  const maxStep = ALT_CORRECTION_FTPS2 * dt;
  let most = ALT_CORRECTION_MOST_FTPS, least = -ALT_CORRECTION_MOST_FTPS;
  if (room) {
    // Close to the ground the room for error shrinks as he comes down: he eases off in time to stay inside it, not when he meets its edge.
    const easeOff = (gapFt) => Math.sqrt(1.6 * ALT_CORRECTION_FTPS2 * Math.max(0, gapFt));
    most = Math.min(most, room.highRate + easeOff(room.high - cur));
    least = Math.max(least, room.lowRate - easeOff(cur - room.low));
  }
  const straightOn = e / dt; // the rate that would put him on it this step
  if (straightOn <= most && straightOn >= least && Math.abs(straightOn - rate) <= maxStep && Math.abs(straightOn - targetRate) <= maxStep) return target;
  const closing = Math.sign(e) * Math.min(Math.abs(e) / ALT_CORRECTION_TAU_SEC, Math.sqrt(ALT_CORRECTION_FTPS2 * Math.abs(e)));
  const want = Math.max(least, Math.min(most, targetRate + closing));
  return cur + Math.max(rate - maxStep, Math.min(rate + maxStep, want)) * dt;
}

/**
 * Crosswind on final, the wing-down method (SMM 4.12 paras 25-28; the owner's ruling): from halfway
 * between the window and touchdown the crab goes and the upwind wing comes down, over `blendSec`; the nose stays on the
 * centreline on the wheels, and the crab comes back over `blendSec` once airborne again. The window comes from the
 * active route (`windowOf(route)`, published 3/4 NM before the base of the numbers; TR-284). The bank is the one whose
 * sideways pull matches the side force of the slip (standard aerodynamics, slipBankDeg); the side-force slope per radian
 * of slip is borrowed from similar aircraft and the wing area is the T-6A's published figure, neither in our manuals
 * (estimates). The blend time and how close to the centreline counts as on final are estimates. Drawn heading and bank
 * only: the ground track, the glide path and the speeds don't change. The reference limit is 25 kt across, flagged
 * elsewhere, never a wall here.
 */
/** Highest height above the threshold where wing-down slip may engage on final, ft AGL (est.; excludes 3,500 ft initial; TR-284). */
const WING_DOWN_MAX_AGL_FT = 500;
const wingDownFromOutFt = (winOutFt = DEFAULT_WINDOW_OUT_FT) => (
  Math.max(0, (winOutFt - (NUMBER_BASE_PAST_THRESHOLD_FT + TOUCHDOWN_PAST_NUMBERS_FT)) / 2)
);

export const WING_DOWN = Object.freeze({
  sideForcePerRad: 0.6, wingAreaSqFt: 175.3, blendSec: 3, onLineFt: 300, onLineDeg: 20, maxAglFt: WING_DOWN_MAX_AGL_FT,
  fromOutFt: wingDownFromOutFt(DEFAULT_WINDOW_OUT_FT),
  /** The window's speed, KIAS (Pattern 1's point 12), where the side-force balance sets the bank for each degree of crab. */
  refKias: 110,
  get bankPerCrab() { return slipBankDeg(10, this.refKias) / 10; },
});

/**
 * The bank that holds the track in a slip of `slipDeg` at `kias`, degrees, the same sign as the slip: the slip's side
 * force (dynamic pressure × wing area × side-force slope × slip) balanced against weight × sin(bank). Dynamic pressure
 * comes straight from KIAS (sea-level density).
 */
export function slipBankDeg(slipDeg, kias, weightLb = T6A_LIMITS.weightLb) {
  const q = 0.5 * 0.0023769 * (kias * 1.68781) ** 2;
  const side = q * WING_DOWN.wingAreaSqFt * WING_DOWN.sideForcePerRad * (slipDeg * Math.PI / 180) / weightLb;
  return Math.asin(Math.max(-1, Math.min(1, side))) * 180 / Math.PI;
}
const RWY_LEN_FT = Math.hypot(THRESHOLD_29L.x - DEPARTURE_END_29L.x, THRESHOLD_29L.y - DEPARTURE_END_29L.y);
const RWY_OUT = Object.freeze({ x: (THRESHOLD_29L.x - DEPARTURE_END_29L.x) / RWY_LEN_FT, y: (THRESHOLD_29L.y - DEPARTURE_END_29L.y) / RWY_LEN_FT });
const RWY_29L_TRACK_DEG = compassDegFromVector(-RWY_OUT.x, -RWY_OUT.y);

/** True when the drawn heading and bank (the crosswind wing-down / banked AoA tilt, TR-143, TR-284) belong to this step's flown heading. */
const drawnNow = (ac) => Number.isFinite(ac?.drawHeadingDeg) && Number.isFinite(ac?.drawBankDeg) && ac.drawOf === ac.headingDeg;
/** The heading to draw the nose on, and the bank to draw: the drawn attitude's when current, else the flown ones. */
export const drawHeadingOf = (ac) => (drawnNow(ac) ? ac.drawHeadingDeg : ac?.headingDeg);
export const drawBankOf = (ac) => (drawnNow(ac) ? ac.drawBankDeg : ac?.bankDeg);

/**
 * 1 where the wing-down method is flown, else 0: on the wheels, or coming down the 29L low final from halfway in (lined up,
 * near the centreline, low `<= 500 ft AGL`, on `final` or `straight_in` inside the Window, not climbing), however far down
 * the runway it lands. Never engages at pattern altitude on initial (`3,500 ft`), and climbing away after a touch-and-go
 * or a go-around is 0 so the crab comes back.
 */
function wingDownTarget(a, trackDeg, onWheels, climbing, winOutFt = DEFAULT_WINDOW_OUT_FT) {
  if (onWheels) return 1;
  if (climbing) return 0;
  if (!(Number.isFinite(a.alt) && a.alt <= THRESHOLD_DATA_ELEV_FT + WING_DOWN_MAX_AGL_FT)) return 0;
  const { alongFt: outFt, acrossFt: offFt } = runwayFrameFt(a.x, a.y, THRESHOLD_29L, RWY_OUT.x, RWY_OUT.y);
  const ph = a.phase;
  if (!(ph === 'final' || (ph === 'straight_in' && outFt <= winOutFt))) return 0;
  const lined = Math.abs(wrapDeg180(trackDeg - RWY_29L_TRACK_DEG)) <= WING_DOWN.onLineDeg;
  const fromOutFt = wingDownFromOutFt(winOutFt);
  return lined && offFt <= WING_DOWN.onLineFt && outFt <= fromOutFt && outFt >= -RWY_LEN_FT ? 1 : 0;
}

/**
 * Half the window the track is read across, in feet. Longer than the pieces a
 * drawn turn is made of (about 100 to 300 ft), short against any turn radius
 * the T-6 flies in the pattern (about 1,500 ft and up).
 */
export const TRACK_WINDOW_FT = 150;

/**
 * When an aircraft moves onto a new path a little off it (an entry joining the
 * pattern), the gap closes over at least this time, like a pilot easing onto the
 * line. An estimate.
 */
export const JOIN_SEC = 3;

/** Sideways acceleration a join is shaped to stay near, ft/s² (0.15 G, an estimate). */
const JOIN_ACCEL_FTPS2 = 0.15 * 32.174;

/** Longest a join takes, seconds (an estimate). */
const JOIN_MAX_SEC = 15;

/**
 * A bank away off the path and back (the deconfliction's last-moment move for a PFL, which keeps its
 * glide and its circle; the owner's card Q3): out to `peakFt` over `outSec`, back over `backSec`, each a
 * smooth step (no jump in place, track or turn rate at either end). Sets `a.sideStep`; the follower adds
 * it to the place on the path. `dirDeg` is the compass direction to step toward.
 * While `a.sideStep.glideConfig` is set (a glide configuration name, set each step by the PFL), the step
 * costs height, as it would a gliding pilot (the owner's ruling; TR-55): the extra drag of the
 * extra G it pulls, and the extra ground it covers at the glide ratio. The loss is `a.sideStep.lossFt`.
 */
export function startSideStep(a, dirDeg, peakFt, outSec, backSec, opts = undefined) {
  const prev = a.sideStep;
  if (prev && (prev.holdUntilClear ? (!prev.returning || prev.t < prev.outSec + prev.backSec) : prev.t < prev.outSec + prev.backSec)) {
    const prevStep = sideStepAt(prev);
    const carryX = prev.ux * prevStep.d;
    const carryY = prev.uy * prevStep.d;
    const carryVx = prev.ux * prevStep.rate;
    const carryVy = prev.uy * prevStep.rate;
    let ax0 = prev.ux * prevStep.accel;
    let ay0 = prev.uy * prevStep.accel;
    const curJ = a.joinOffset;
    let x0 = carryX, y0 = carryY, vx0 = carryVx, vy0 = carryVy, alt0 = 0, vz0 = 0, kt0 = 0;
    if (curJ) {
      x0 += curJ.x ?? 0;
      y0 += curJ.y ?? 0;
      if (Number.isFinite(curJ.T) && curJ.T > 0) {
        const uJ = Math.min(1, (curJ.t ?? 0) / curJ.T);
        const h00 = 1 - 10 * uJ ** 3 + 15 * uJ ** 4 - 6 * uJ ** 5;
        const h10 = uJ - 6 * uJ ** 3 + 8 * uJ ** 4 - 3 * uJ ** 5;
        const d00 = (-30 * uJ ** 2 + 60 * uJ ** 3 - 30 * uJ ** 4) / curJ.T;
        const d10 = 1 - 18 * uJ ** 2 + 32 * uJ ** 3 - 15 * uJ ** 4;
        const d20 = (uJ - 4.5 * uJ ** 2 + 6 * uJ ** 3 - 2.5 * uJ ** 4) * curJ.T;
        vx0 += d00 * (curJ.x0 ?? 0) + d10 * (curJ.vx0 ?? 0) + d20 * (curJ.ax0 ?? 0);
        vy0 += d00 * (curJ.y0 ?? 0) + d10 * (curJ.vy0 ?? 0) + d20 * (curJ.ay0 ?? 0);
        alt0 = h00 * (curJ.alt0 ?? 0) + h10 * curJ.T * (curJ.vz0 ?? 0);
        vz0 = d00 * (curJ.alt0 ?? 0) + d10 * (curJ.vz0 ?? 0);
        kt0 = h00 * (curJ.kt0 ?? 0);
      }
    }
    const aMag = Math.hypot(ax0, ay0);
    const maxA = 0.5 * G_FTPS2;
    if (aMag > maxA) { ax0 *= maxA / aMag; ay0 *= maxA / aMag; }
    const gapFt = Math.hypot(x0, y0);
    const relFtps = Math.hypot(vx0, vy0);
    if (gapFt >= 1 || relFtps >= 1 || Math.abs(alt0) >= 1 || Math.abs(kt0) >= 0.5) {
      const T = Math.min(JOIN_MAX_SEC, Math.max(
        JOIN_SEC,
        backSec,
        Math.sqrt(Math.max(0, 6 * gapFt / JOIN_ACCEL_FTPS2)),
        4 * relFtps / JOIN_ACCEL_FTPS2,
      ));
      a.joinOffset = { x: x0, y: y0, x0, y0, vx0, vy0, ax0, ay0, alt0, vz0, kt0, t: 0, T };
    }
  }
  const r = dirDeg * Math.PI / 180;
  if (opts?.holdUntilClear) {
    a.sideStep = {
      ux: Math.sin(r),
      uy: Math.cos(r),
      peakFt,
      outSec,
      backSec,
      t: 0,
      holdUntilClear: 1,
      returning: 0,
      heldSec: 0,
      maxHoldSec: Number.isFinite(opts.maxHoldSec) ? opts.maxHoldSec : 14,
    };
  } else {
    a.sideStep = { ux: Math.sin(r), uy: Math.cos(r), peakFt, outSec, backSec, t: 0 };
  }
}

/** Offset (ft), its rate (ft/s) and its acceleration (ft/s²) along the side step at its time t: a quintic smooth step out, then back. */
export function sideStepAt(st) {
  if (st.holdUntilClear && !st.returning && st.t >= st.outSec) {
    return { d: st.peakFt, rate: 0, accel: 0 };
  }
  const out = st.t < st.outSec;
  const T = out ? st.outSec : st.backSec;
  const u = Math.min(1, (out ? st.t : st.t - st.outSec) / T);
  const f = 10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5, df = (30 * u ** 2 - 60 * u ** 3 + 30 * u ** 4) / T;
  const ddf = (60 * u - 180 * u ** 2 + 120 * u ** 3) / (T * T);
  return out ? { d: st.peakFt * f, rate: st.peakFt * df, accel: st.peakFt * ddf }
    : { d: st.peakFt * (1 - f), rate: -st.peakFt * df, accel: -st.peakFt * ddf };
}

/**
 * Height a gliding side step costs over one step `dt` (indicated altimeter ft, TR-77): the drag of the G it pulls on
 * top of the path's own turn, less the drag the path's turn already costs, through the air flown; plus the extra
 * ground it covers at the configuration's flown glide drag (`glideDragPerWeight`, including GEAR_DRAG_FACTOR).
 */
function sideStepLossFt(st, step, route, distFt, env, options, kias, altFt, dt) {
  const cfg = st.glideConfig;
  const path = pathGroundVelocity(route, distFt, env, options);
  const gs = Math.max(1, Math.hypot(path.x, path.y));
  const turn = pathTurnAccel(route, distFt, gs, options); // right positive
  // Right of the track, compass x east and y north.
  const nx = path.y / gs, ny = -path.x / gs;
  const ax = nx * turn + st.ux * step.accel, ay = ny * turn + st.uy * step.accel;
  const gPlanned = Math.hypot(1, turn / G_FTPS2);
  const gWithStep = Math.hypot(1, Math.hypot(ax, ay) / G_FTPS2);
  const airFt = ktToFtps(iasToTasKt(kias, altFt)) * dt;
  const dragFt = (glideDragPerWeight(cfg, kias, altFt, gWithStep) - glideDragPerWeight(cfg, kias, altFt, gPlanned)) * airFt;
  const extraGroundFt = (Math.hypot(path.x + st.ux * step.rate, path.y + st.uy * step.rate) - gs) * dt;
  const extraGlideFt = extraGroundFt * glideDragPerWeight(cfg, kias, altFt, 1);
  return (dragFt + extraGlideFt) / heightFactor(altFt);
}

/** The path's own sideways (turning) acceleration at `distFt`, ft/s², right positive, at ground speed `gsFtps`. */
function pathTurnAccel(route, distFt, gsFtps, options) {
  const d = TRACK_WINDOW_FT;
  const turnRad = wrapDeg180(trackAt(route, distFt + d, options) - trackAt(route, distFt - d, options)) * Math.PI / 180;
  return gsFtps * gsFtps * turnRad / (2 * d);
}

/** Ground velocity along the route at `distFt`, ft/s, as { x, y } (x east, y north). */
function pathGroundVelocity(route, distFt, env, options) {
  const p = posOnRoute(route, distFt, options);
  const trackDeg = trackAt(route, distFt, options);
  const tasKt = Math.max(1, iasToTasKt(p.kt ?? 140, p.alt ?? 3500));
  const wt = windTriangle(trackDeg, tasKt, env?.windFromDeg ?? 360, env?.windKt ?? 0);
  const gsFtps = ktToFtps(wt.canHoldTrack ? Math.max(wt.groundSpeedKt, 10) : 10);
  const r = trackDeg * Math.PI / 180;
  return { x: gsFtps * Math.sin(r), y: gsFtps * Math.cos(r) };
}

/**
 * The one flown-path carrier (Traffic refactor step 3): a path flown once from where the aircraft is, followed in
 * place of the route it is on. `kind` is 'move' (the go-around, closed pattern, breakout, the deconfliction's
 * moves, the extended downwind and the straight-in from the downwind), 'high_key' (the climb to High Key) or 'pfl'
 * (the engine-out glide). `extra` carries the kind's own fields: `then` and `joinId` for a move, `settings` for the
 * climb to High Key, the outcome and plan for the PFL. A new flown path replaces the one before.
 */
export function setFlown(a, kind, route, extra = {}) {
  a.flown = { kind, route, ...extra };
  return a.flown;
}

/**
 * One of the aircraft's named groups of state (refactor step 4), made empty on first use: `random` (Randomize's rolls),
 * `spacing` (the deconfliction's move and the avoidance breakout), `landing` (the SI lap, the closed pattern asked for
 * short of the upwind end, the perch roll) and `pfl` (the glide's segment, decision, margin and end). Snapshots copy
 * each group (sim.js), so a rewind replays the same state.
 */
export const groupOf = (a, name) => (a[name] ??= {});

/** The PFL tag's fields cleared, as at the end of a glide or a new command. */
export function clearPfl(a) {
  Object.assign(groupOf(a, 'pfl'), { segment: null, decision: null, marginFt: null, marginTag: null });
}

/**
 * A type's own speeds along a route it shares with another type, KIAS at `distFt` along `route`, or null (map ticket 24;
 * TR-183: the Grob flies the CT-156's straight-in track and height at its own speeds). `a.ownSpeeds` = { routeId, at:
 * [[distFt, kias], ...] } (distances increasing; sim.js sets it when a Grob joins its straight-in): the speed between two
 * entries is evened out with distance, held before the first and after the last. Only on the route it names; with none
 * (every CT-156) the route points' speeds are flown, as before (TR-R37).
 */
export function ownKiasAt(a, route, distFt) {
  const own = a?.ownSpeeds;
  if (!own || !route || own.routeId !== route.id || !own.at?.length) return null;
  const at = own.at;
  if (!(distFt > at[0][0])) return at[0][1];
  for (let i = 1; i < at.length; i++) {
    const [d0, v0] = at[i - 1], [d1, v1] = at[i];
    if (distFt <= d1) return v0 + (v1 - v0) * (distFt - d0) / (d1 - d0);
  }
  return at[at.length - 1][1];
}

/** The aircraft's flown path when it is of this kind, else null. */
export const flownOf = (a, kind) => (a.flown?.kind === kind ? a.flown : null);

/** The most of his own speed a join may spend closing the gap, at its fastest (an estimate). */
const JOIN_MOST_SPEED_SHARE = 0.8;

/**
 * Puts `a` onto `route` at `distFt` from wherever it is and however it is moving
 * (the owner's ruling: at the hand-over the aircraft's vector lines up with its
 * own track, so nothing snaps). The gap and the difference in ground velocity both
 * close over the join time along a smooth curve that starts with the aircraft's own
 * velocity and ends on the path with the path's, so the place, track and speed carry
 * on without a step. Sets `a.distFt` and `a.joinOffset`.
 */
export function startJoin(a, route, distFt, env = null, options = DEFAULT_ROUTE_OPTIONS) {
  // BUG-25: never double-count an active sideStep into both x0/y0 and a.sideStep on the joined route.
  delete a.sideStep;
  // FPO-F7: startJoin already absorbs true (a.x, a.y) into x0/y0; reset lateral bias so joins never double-count.
  if (a.pilot) {
    a.pilot.latErrFt = 0;
    a.pilot.latRateFtps = 0;
    a.pilot.latBiasCurrentFt = 0;
    a.pilot.latOffX = 0;
    a.pilot.latOffY = 0;
  }
  const p = posOnRoute(route, distFt, options);
  const x0 = (Number.isFinite(a.x) ? a.x : p.x) - p.x;
  const y0 = (Number.isFinite(a.y) ? a.y : p.y) - p.y;
  const path = pathGroundVelocity(route, distFt, env, options);
  const pathSpeedFtps = Math.max(80, Math.hypot(path.x, path.y));
  let vx0 = 0, vy0 = 0;
  const trackDeg = Number.isFinite(a.trackDeg) ? a.trackDeg : a.headingDeg;
  const gsKt = a.groundSpeedKt ?? a.gsKt;
  if (Number.isFinite(trackDeg) && Number.isFinite(gsKt)) {
    const r = trackDeg * Math.PI / 180;
    vx0 = ktToFtps(gsKt) * Math.sin(r) - path.x;
    vy0 = ktToFtps(gsKt) * Math.cos(r) - path.y;
  }
  // Sideways acceleration too: the aircraft's own turn (from its bank) less the path's, clamped to <= 0.5 G on
  // straight legs (BUG-12) or up to min(1.2 G, pathTurnMag + 0.1 G) when joining a banked pattern turn so C²
  // turn-rate continuity holds across outer_downwind -> base joins (TR-243).
  let ax0 = 0, ay0 = 0;
  let pathTurnMag = 0;
  if (Number.isFinite(trackDeg) && Number.isFinite(gsKt) && Number.isFinite(a.bankDeg)) {
    const r = trackDeg * Math.PI / 180;
    const aLat = G_FTPS2 * Math.tan(Math.max(-60, Math.min(60, a.bankDeg)) * Math.PI / 180);
    const pathTurn = pathTurnAccel(route, distFt, pathSpeedFtps, options);
    pathTurnMag = Math.abs(pathTurn);
    const rp = Math.atan2(path.x, path.y);
    ax0 = aLat * Math.cos(r) - pathTurn * Math.cos(rp);
    ay0 = -aLat * Math.sin(r) + pathTurn * Math.sin(rp);
    const aMag = Math.hypot(ax0, ay0);
    const maxA = Math.max(0.5 * G_FTPS2, Math.min(1.2 * G_FTPS2, pathTurnMag + 0.1 * G_FTPS2));
    if (aMag > maxA) { ax0 *= maxA / aMag; ay0 *= maxA / aMag; }
  }
  // Height, climb rate and speed carry over the same way, so nothing steps there either.
  // Subtract active altitude-hold wander bias (TR-225) so joins never double-count altBiasCurrentFt into ±2x bias,
  // and subtract the path's own forward vertical speed so joining a descending/climbing path never double-counts sink.
  const bias0 = Number.isFinite(a.altBiasCurrentFt) ? a.altBiasCurrentFt : 0;
  const alt0 = Number.isFinite(a.alt) && Number.isFinite(p.alt) ? (bias0 ? a.alt - (p.alt + bias0) : a.alt - p.alt) : 0;
  const resolved = routePath(route, options);
  const totalLen = resolved.lengthFt;
  const climbSpanFt = Math.min(TRACK_WINDOW_FT, Math.max(25, pathSpeedFtps * 0.5));
  let pathClimbFtps = 0;
  if (totalLen > 1 && Number.isFinite(p.alt)) {
    const d0 = resolved.closed ? distFt : Math.max(0, Math.min(distFt, totalLen));
    const d1 = resolved.closed ? distFt + climbSpanFt : Math.min(totalLen, d0 + climbSpanFt);
    const fwdSpan = d1 - d0;
    if (fwdSpan >= 1) {
      const p1 = posOnResolvedPath(resolved, route.points, d1);
      if (Number.isFinite(p1.alt)) pathClimbFtps = ((p1.alt - p.alt) / fwdSpan) * pathSpeedFtps;
    } else {
      const dBack = Math.max(0, d0 - climbSpanFt);
      const backSpan = d0 - dBack;
      if (backSpan >= 1) {
        const p0 = posOnResolvedPath(resolved, route.points, dBack);
        if (Number.isFinite(p0.alt)) pathClimbFtps = ((p.alt - p0.alt) / backSpan) * pathSpeedFtps;
      }
    }
  }
  const biasRate0 = a.pilot?.appliedAltRateFtps ?? a.pilot?.altRateFtps ?? 0;
  const climbNow = Number.isFinite(a.climbFtps) ? (biasRate0 ? a.climbFtps - biasRate0 : a.climbFtps) : 0;
  const vz0 = Number.isFinite(a.climbFtps) ? climbNow - pathClimbFtps : 0;
  const pathKt = ownKiasAt(a, route, distFt) ?? p.kt; // a type's own speeds there, if it has them (ownKiasAt)
  const speedBias0 = a.pilot?.appliedSpeedBiasKt ?? a.pilot?.speedBiasCurrentKt ?? 0;
  const iasNow = Number.isFinite(a.iasKt) ? (speedBias0 ? a.iasKt - speedBias0 : a.iasKt) : a.iasKt;
  const kt0 = Number.isFinite(iasNow) && Number.isFinite(pathKt) ? iasNow - pathKt : 0;
  const gapFt = Math.hypot(x0, y0), relFtps = Math.hypot(vx0, vy0);
  // BUG-12: scale T generously on large offsets so peak quintic join rate (1.875 * gapFt / T) stays <= 35% of path speed.
  const maxJoinRateFtps = Math.max(55, 0.35 * pathSpeedFtps);
  const T = Math.max(Math.min(45, Math.max(
    JOIN_SEC,
    Math.min(JOIN_MAX_SEC, Math.sqrt(6 * gapFt / JOIN_ACCEL_FTPS2)),
    Math.min(JOIN_MAX_SEC, 4 * relFtps / JOIN_ACCEL_FTPS2),
    (1.875 * gapFt) / maxJoinRateFtps,
  )), (1.875 * gapFt) / (JOIN_MOST_SPEED_SHARE * pathSpeedFtps)); // a long way off, no faster than he can fly there
  a.distFt = distFt;
  if (gapFt < 1 && relFtps < 1 && Math.hypot(ax0, ay0) < 1 && Math.abs(alt0) < 1 && Math.abs(vz0) < 0.5 && Math.abs(kt0) < 0.5) { delete a.joinOffset; return; }
  a.joinOffset = { x: x0, y: y0, x0, y0, vx0, vy0, ax0, ay0, alt0, vz0, kt0, t: 0, T };
}

/** Cached first/last non-trivial segments and end coordinates for open paths (avoid per-call allocations in trackAt). */
const endSegsCache = new WeakMap();
function endSegsOf(path, pts) {
  let cached = endSegsCache.get(path);
  if (cached) return cached;
  const { segs, lengthFt } = path;
  let first = null, last = null;
  for (let i = 0; i < segs.length; i++) if (segs[i].len > 0.5) { first = segs[i]; break; }
  for (let i = segs.length - 1; i >= 0; i--) if (segs[i].len > 0.5) { last = segs[i]; break; }
  const startPos = posOnResolvedPath(path, pts, 0);
  const endPos = posOnResolvedPath(path, pts, lengthFt);
  cached = {
    startX: startPos.x, startY: startPos.y,
    startSin: first ? Math.sin(first.headingDeg * Math.PI / 180) : 0,
    startCos: first ? Math.cos(first.headingDeg * Math.PI / 180) : 0,
    hasFirst: Boolean(first),
    endX: endPos.x, endY: endPos.y,
    endSin: last ? Math.sin(last.headingDeg * Math.PI / 180) : 0,
    endCos: last ? Math.cos(last.headingDeg * Math.PI / 180) : 0,
    hasLast: Boolean(last),
  };
  endSegsCache.set(path, cached);
  return cached;
}

const _ptA = { x: 0, y: 0 };
const _ptB = { x: 0, y: 0 };

/**
 * Samples (x, y) along an already-resolved path into `out`, extending straight past the ends of an open path
 * along its first and last pieces (bit-identical to the old `placeAlong` closure without per-sample allocations).
 */
function samplePlaceAlong(path, pts, d, out) {
  const { segs, lengthFt, closed } = path;
  if (closed || !segs.length || (d >= 0 && d <= lengthFt)) {
    samplePathXY(path, pts, d, out);
    return;
  }
  const ends = endSegsOf(path, pts);
  if (d < 0) {
    out.x = ends.hasFirst ? ends.startX + d * ends.startSin : ends.startX;
    out.y = ends.hasFirst ? ends.startY + d * ends.startCos : ends.startY;
  } else {
    const over = d - lengthFt;
    out.x = ends.hasLast ? ends.endX + over * ends.endSin : ends.endX;
    out.y = ends.hasLast ? ends.endY + over * ends.endCos : ends.endY;
  }
}

/**
 * Samples each side of the point the track is averaged over (TRACK_SAMPLES), and the averaging's half-width. 24, not
 * the old 12: with samples about 18 ft apart and a step about 9 ft, a kink in the path aliased into a heading flicker
 * every other step in the flare (about 2°/s each way in 20 kt; smooth-transitions). An engineering choice.
 */
const TRACK_SAMPLES = 24;
const TRACK_HALF_WIDTH_FT = TRACK_WINDOW_FT * Math.SQRT2; // the same spread as the old flat window of TRACK_WINDOW_FT
/**
 * At speed the averaging spans at least this long either side, seconds, so a drawn turn's rate builds up
 * over about the time the T-6 takes to roll into it (45° at 45°/s; an estimate) instead of all at once.
 */
const TRACK_HALF_WIDTH_SEC = 0.8;

/** Internal track lookup on an already-resolved `path` (avoids repeated routePath lookups and binary searches in followRoute). */
function trackAtResolved(path, pts, distFt, here) {
  const pos = here ?? posOnResolvedPath(path, pts, distFt);
  const tasFtps = ktToFtps(iasToTasKt(pos.kt ?? 140, pos.alt ?? 3500));
  const halfWidthFt = Math.max(TRACK_HALF_WIDTH_FT, tasFtps * TRACK_HALF_WIDTH_SEC);
  const { segs, lengthFt: total, closed, startFt } = path;
  let dx = 0, dy = 0;

  if (segs.length > 0 && total > 0) {
    const centerF = closed ? (((distFt % total) + total) % total) : distFt;
    if (centerF - halfWidthFt >= 0 && centerF + halfWidthFt <= total) {
      // Fast interior path: one binary search at centerF, then O(1) monotonic segment walk outward.
      // Preserves exact binary-search segment selection and IEEE-754 arithmetic of samplePathXY.
      let lo = 0, hi = segs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (startFt[mid + 1] >= centerF) hi = mid;
        else lo = mid + 1;
      }
      let idxL = lo, idxR = lo;
      const lastIdx = segs.length - 1;
      const invSamples = halfWidthFt / TRACK_SAMPLES;
      let segL = segs[idxL], sL0 = startFt[idxL], lenL = segL.len, axL = segL.a.x, ayL = segL.a.y, dxL = segL.b.x - axL, dyL = segL.b.y - ayL;
      let segR = segL, sR0 = sL0, sR1 = startFt[idxR + 1], lenR = lenL, axR = axL, ayR = ayL, dxR = dxL, dyR = dyL;
      if (sL0 <= centerF - halfWidthFt && sR1 >= centerF + halfWidthFt) {
        // Entire averaging window sits strictly inside one straight segment: exact segment heading.
        return segL.len >= 1 ? segL.headingDeg : pos.headingDeg;
      } else {
        for (let k = 1; k <= TRACK_SAMPLES; k++) {
          const s = invSamples * (k - 0.5);
          const fL = centerF - s;
          if (idxL > 0 && sL0 >= fL) {
            do { idxL--; } while (idxL > 0 && startFt[idxL] >= fL);
            segL = segs[idxL]; sL0 = startFt[idxL]; lenL = segL.len;
            axL = segL.a.x; ayL = segL.a.y; dxL = segL.b.x - axL; dyL = segL.b.y - ayL;
          }
          const uL = Math.min(lenL ? (fL - sL0) / lenL : 0, 1);
          const ax = axL + dxL * uL;
          const ay = ayL + dyL * uL;

          const fR = centerF + s;
          if (idxR < lastIdx && sR1 < fR) {
            do { idxR++; } while (idxR < lastIdx && startFt[idxR + 1] < fR);
            segR = segs[idxR]; sR0 = startFt[idxR]; sR1 = startFt[idxR + 1]; lenR = segR.len;
            axR = segR.a.x; ayR = segR.a.y; dxR = segR.b.x - axR; dyR = segR.b.y - ayR;
          }
          const uR = Math.min(lenR ? (fR - sR0) / lenR : 0, 1);
          const bx = axR + dxR * uR;
          const by = ayR + dyR * uR;

          dx += bx - ax;
          dy += by - ay;
        }
      }
      if (Math.hypot(dx, dy) < 1) return pos.headingDeg;
      return compassDegFromVector(dx, dy);
    }
  }

  for (let k = 1; k <= TRACK_SAMPLES; k++) {
    const s = halfWidthFt * (k - 0.5) / TRACK_SAMPLES;
    samplePlaceAlong(path, pts, distFt - s, _ptA);
    samplePlaceAlong(path, pts, distFt + s, _ptB);
    dx += _ptB.x - _ptA.x;
    dy += _ptB.y - _ptA.y;
  }
  if (Math.hypot(dx, dy) < 1) return pos.headingDeg;
  return compassDegFromVector(dx, dy);
}

/** True when [distFt - padFt, distFt + padFt] lies strictly inside a single straight path segment (zero path turn rate). */
function insideSingleStraightSeg(path, distFt, padFt) {
  const { segs, lengthFt: total, closed, startFt } = path;
  if (!segs.length || total <= 0) return false;
  const centerF = closed ? (((distFt % total) + total) % total) : distFt;
  const fMin = centerF - padFt, fMax = centerF + padFt;
  if (fMin < 0 || fMax > total) return false;
  let lo = 0, hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (startFt[mid + 1] >= centerF) hi = mid;
    else lo = mid + 1;
  }
  return startFt[lo] <= fMin && startFt[lo + 1] >= fMax && segs[lo].len >= 1;
}

/**
 * The ground track in compass degrees at `distFt` along the route: the path's direction averaged with a
 * weight that falls to nothing at the window's ends, so neither the track nor its rate of turn ever steps
 * as the aircraft passes the corners a drawn turn is made of (spec items 3 and 4; the owner's ruling).
 */
export function trackAt(route, distFt, options = DEFAULT_ROUTE_OPTIONS) {
  const path = routePath(route, options);
  return trackAtResolved(path, route.points, distFt, null);
}

/** Per-aircraft WeakMap caching the end-of-step (path, distFt, pos, trackDeg, temp) so the next step skips duplicate startDist lookups (bit-exact, zero snapshot pollution). */
const followStepCache = new WeakMap();

const MIN_PILOT_DEV_ALT_FT = THRESHOLD_DATA_ELEV_FT + 50;

/** How fast the join offset is closing at `u` (0 to 1 of its time), ft/s: the quintic's own rate. */
function joinRateAt(j, u) {
  const d00 = (-30 * u ** 2 + 60 * u ** 3 - 30 * u ** 4) / j.T, d10 = 1 - 18 * u ** 2 + 32 * u ** 3 - 15 * u ** 4;
  const d20 = (u - 4.5 * u ** 2 + 6 * u ** 3 - 2.5 * u ** 4) * j.T;
  return { x: d00 * j.x0 + d10 * j.vx0 + d20 * (j.ax0 ?? 0), y: d00 * j.y0 + d10 * j.vy0 + d20 * (j.ay0 ?? 0) };
}

/**
 * The share of its normal speed along the path an aircraft covers while it joins, so that the path's motion and the join's
 * together are the ground speed its airspeed gives it on the track it really flies (wind triangle). That airspeed is the
 * path's `kias` plus what is left of the speed difference it joined with.
 */
function joinPaceOf(j, dt, pathTrackDeg, pathFtps, kias, alt, windFromDeg, windKt) {
  if (!Number.isFinite(j.T)) return 1;
  const u = Math.min(1, (j.t + dt) / j.T), h00 = 1 - 10 * u ** 3 + 15 * u ** 4 - 6 * u ** 5;
  const tasKt = Math.max(1, iasToTasKt(kias + h00 * (j.kt0 ?? 0), alt + h00 * (j.alt0 ?? 0)));
  const rate = joinRateAt(j, u);
  const r = pathTrackDeg * Math.PI / 180;
  const px = Math.sin(r) * pathFtps, py = Math.cos(r) * pathFtps, pp = Math.max(1, pathFtps * pathFtps);
  const pj = px * rate.x + py * rate.y, jj = rate.x * rate.x + rate.y * rate.y;
  let pace = 1;
  for (let i = 0; i < 2; i++) {
    const wt = windTriangle(compassDegFromVector(px * pace + rate.x, py * pace + rate.y), tasKt, windFromDeg, windKt);
    if (!wt.canHoldTrack) return pace;
    const own = ktToFtps(Math.max(10, wt.groundSpeedKt));
    pace = Math.max(0, Math.min(1.6, (-pj + Math.sqrt(Math.max(0, pj * pj - pp * (jj - own * own)))) / pp));
  }
  return pace;
}

/**
 * One step along the route: moves `a` by its ground speed and sets its place,
 * height, KIAS, heading, track, crab, ground speed, bank, roll rate, G, pitch,
 * phase and tag. `env` is { windFromDeg, windKt }. Returns the route point.
 */
export function followRoute(a, route, env, dt, options = DEFAULT_ROUTE_OPTIONS) {
  const windFromDeg = env?.windFromDeg ?? 360;
  const windKt = env?.windKt ?? 0;
  const prevHeading = Number.isFinite(a.headingDeg) ? a.headingDeg : null;
  const prevTrack = Number.isFinite(a.trackDeg) ? a.trackDeg : null;
  const prevAlt = Number.isFinite(a.alt) ? a.alt : null;
  const path = routePath(route, options);
  const pts = route.points;

  // Ground speed where the aircraft is now, then move along the track by it.
  const startDist = a.distFt ?? 0;
  const tempKey = temperatureKey();
  const cached = followStepCache.get(a);
  const cacheHit = Boolean(cached && cached.path === path && cached.distFt === startDist && Object.is(cached.temp, tempKey));
  const here = cacheHit ? cached.pos : posOnResolvedPath(path, pts, startDist);
  const startTrackDeg = cacheHit ? cached.trackDeg : trackAtResolved(path, pts, startDist, here);
  const hereAlt = here.alt ?? ((Number.isFinite(a.altBiasCurrentFt) && a.altBiasCurrentFt !== 0) ? a.alt - a.altBiasCurrentFt : a.alt) ?? 3500;
  const rawKiasNow = ownKiasAt(a, route, startDist) ?? here.kt ?? a.iasKt ?? 140;
  const isPfl = Boolean(flownOf(a, 'pfl'));
  const pilot = a.pilot;
  let perf = null;
  let kiasNow = rawKiasNow;
  const speedBiasNow = (!isPfl && pilot) ? (pilot.appliedSpeedBiasKt ?? pilot.speedBiasCurrentKt) : 0;
  if (speedBiasNow) {
    perf = perfFor(a.type);
    const stallFloor = pilotSpeedFloorKt(perf, a.config);
    kiasNow = Math.max(Math.min(rawKiasNow, stallFloor), rawKiasNow + speedBiasNow);
  }
  const tasNowKt = Math.max(1, iasToTasKt(kiasNow, hereAlt));
  const wtNow = windTriangle(startTrackDeg, tasNowKt, windFromDeg, windKt);
  const gsKt = wtNow.canHoldTrack ? Math.max(wtNow.groundSpeedKt, 10) : 10;
  // While he joins, the sideways or forward cut is part of his own speed: the path is covered slower (or faster) so that the
  // two together are the ground speed his airspeed gives him, never both added up.
  const joinPace = a.joinOffset && !isPfl
    ? joinPaceOf(a.joinOffset, dt, startTrackDeg, ktToFtps(gsKt), kiasNow, hereAlt, windFromDeg, windKt) : 1;
  a.distFt = startDist + ktToFtps(gsKt) * joinPace * dt;

  const p = posOnResolvedPath(path, pts, a.distFt);
  a.x = p.x;
  a.y = p.y;
  // Joining a new path from off it: the gap and the velocity difference close along a smooth
  // (cubic Hermite) curve instead of jumping (spec item 13a; startJoin).
  let joinRate = null, joinBlend = null, alphaLiftoff = false, alphaLiftoffT = 0;
  if (a.joinOffset) {
    const j = a.joinOffset;
    alphaLiftoff = Boolean(j.alphaLiftoff);
    if (!Number.isFinite(j.T)) Object.assign(j, { x0: j.x, y0: j.y, vx0: 0, vy0: 0, t: 0, T: JOIN_SEC });
    j.t += dt;
    alphaLiftoffT = j.t;
    const u = Math.min(1, j.t / j.T);
    // Quintic Hermite: starts with the aircraft's own offset, velocity and turn, ends on the path
    // with none, so place, track and turn rate all carry on without a step.
    const h00 = 1 - 10 * u ** 3 + 15 * u ** 4 - 6 * u ** 5, h10 = u - 6 * u ** 3 + 8 * u ** 4 - 3 * u ** 5;
    const h20 = 0.5 * u ** 2 - 1.5 * u ** 3 + 1.5 * u ** 4 - 0.5 * u ** 5;
    const ax0 = j.ax0 ?? 0, ay0 = j.ay0 ?? 0;
    j.x = h00 * j.x0 + h10 * j.T * j.vx0 + h20 * j.T * j.T * ax0;
    j.y = h00 * j.y0 + h10 * j.T * j.vy0 + h20 * j.T * j.T * ay0;
    joinRate = joinRateAt(j, u);
    joinBlend = { alt: h00 * (j.alt0 ?? 0) + h10 * j.T * (j.vz0 ?? 0), kt: h00 * (j.kt0 ?? 0) };
    a.x += j.x;
    a.y += j.y;
    if (u >= 1) delete a.joinOffset;
  }
  let sideStepLoss = 0;
  if (a.sideStep) {
    const st = a.sideStep;
    st.t += dt;
    if (st.holdUntilClear && !st.returning && st.t >= st.outSec) {
      st.heldSec = (st.heldSec ?? 0) + (st.t - st.outSec);
      st.t = st.outSec;
    }
    const step = sideStepAt(st);
    a.x += st.ux * step.d;
    a.y += st.uy * step.d;
    joinRate = { x: (joinRate?.x ?? 0) + st.ux * step.rate, y: (joinRate?.y ?? 0) + st.uy * step.rate };
    if (st.glideConfig) {
      st.lossFt = (st.lossFt ?? 0) + sideStepLossFt(st, step, route, a.distFt, env, options, p.kt ?? a.iasKt ?? 125, p.alt ?? a.alt ?? 3500, dt);
    }
    sideStepLoss = st.lossFt ?? 0;
    if ((!st.holdUntilClear || st.returning) && st.t >= st.outSec + st.backSec) delete a.sideStep;
  }
  a.alt = (p.alt ?? a.fallbackAlt ?? a.alt ?? 3500) - sideStepLoss;
  a.iasKt = ownKiasAt(a, route, a.distFt) ?? p.kt ?? a.fallbackKt ?? a.iasKt ?? 140;
  if (joinBlend) {
    a.alt += joinBlend.alt;
    a.iasKt += joinBlend.kt;
  }
  a.kt = a.iasKt;
  if (p.phase) a.phase = p.phase;
  if (p.tag) a.tag = p.tag;
  else if (pts?.[p.seg]?.tag) a.tag = pts[p.seg].tag;
  const tasAlt = a.alt; // nominal altitude before bias (FPO-F12: preserves weather.js integer-altitude density cache)
  if (!isPfl) a.config = resolveAircraftConfig(a, p, route); // nominal speed before bias (FPO-F11)
  const phase = a.phase;
  const pilotAltActive = Boolean(pilot && (options?.flyingDeviations !== undefined ? options.flyingDeviations : pilot.deviationsOn));
  const prof = (pilot && Object.hasOwn(PILOT_PROFILES, pilot.skillId)) ? PILOT_PROFILES[pilot.skillId] : null;
  const nomHagl = tasAlt - THRESHOLD_DATA_ELEV_FT;
  let appliedBiasRateFtps = 0;
  if (pilotAltActive || a.altBiasFt || a.altBiasCurrentFt || (pilot && pilot.appliedAltRateFtps)) {
    const baseAlt = p.alt ?? a.fallbackAlt ?? 3500;
    const levelEligible = baseAlt >= 2550 && !isPfl && phase !== 'pfl' && !a.engineFailed
      && (LEVEL_WANDER_PHASES.has(phase) || phase === 'straight_in');
    const winEligible = !isPfl && !a.engineFailed && !a.taxi && !a.onGround
      && phase !== 'pfl' && phase !== 'tg_roll' && phase !== 'flare'
      && a.tag !== 'tg_roll' && a.tag !== 'flare' && a.tag !== 'touchdown'
      && !levelEligible && nomHagl > FLARE_FROM_FT
      && (phase === 'final_turn' || phase === 'final' || (phase === 'straight_in' && baseAlt < 2550));
    let targetBias = 0, targetRate = 0;
    if (pilot) {
      if (pilotAltActive && levelEligible) {
        const nextErr = stepPilotAltitude(pilot, dt, true);
        if (pilot.winAltErrFt !== 0 || pilot.winAltRateFtps !== 0 || pilot.winAltCurrentFt !== 0) {
          stepPilotWindowAlt(pilot, dt, false, 0, FLARE_FROM_FT);
        }
        a.altBiasFt = nextErr;
        targetBias = nextErr;
        targetRate = pilot.altRateFtps;
      } else if (pilotAltActive && winEligible) {
        if (pilot.altErrFt !== 0 || pilot.altRateFtps !== 0) stepPilotAltitude(pilot, dt, false);
        const winErr = stepPilotWindowAlt(pilot, dt, true, nomHagl, FLARE_FROM_FT);
        a.altBiasFt = winErr;
        targetBias = winErr;
        targetRate = pilot.winAltRateFtps;
      } else {
        if (pilot.altErrFt !== 0 || pilot.altRateFtps !== 0) stepPilotAltitude(pilot, dt, false);
        if (pilot.winAltErrFt !== 0 || pilot.winAltRateFtps !== 0 || pilot.winAltCurrentFt !== 0) {
          stepPilotWindowAlt(pilot, dt, false, 0, FLARE_FROM_FT);
        }
        a.altBiasFt = 0;
      }
    } else {
      targetBias = (Boolean(a.altBiasFt) && levelEligible) ? a.altBiasFt : 0;
    }
    const cur = Number.isFinite(a.altBiasCurrentFt) ? a.altBiasCurrentFt : 0;
    if (targetBias !== 0 || cur !== 0) {
      const rateNow = (pilot ? pilot.appliedAltRateFtps : a.altBiasRateFtps) || 0;
      const roomAt = (hAgl) => {
        const capFt = prof?.alt?.capFt ?? 260;
        const flareTaper = Math.max(0, Math.min(1, (hAgl - FLARE_FROM_FT) / 25));
        return {
          low: -Math.min(capFt, PILOT_SHARED.winAltMaxAglFrac * hAgl) * flareTaper,
          high: Math.min(capFt, Math.max(0, hAgl - FLARE_FROM_FT)),
        };
      };
      let room = null;
      if (winEligible && pilot && nomHagl < ALT_ROOM_FROM_FT) {
        const now = roomAt(nomHagl);
        const soonAlt = posOnResolvedPath(path, pts, a.distFt + ktToFtps(gsKt) * ALT_ROOM_AHEAD_SEC).alt ?? tasAlt;
        const soon = roomAt(nomHagl + Math.min(0, soonAlt - (p.alt ?? tasAlt)));
        room = { ...now, highRate: (soon.high - now.high) / ALT_ROOM_AHEAD_SEC, lowRate: (soon.low - now.low) / ALT_ROOM_AHEAD_SEC };
      }
      let next = easeAltBias(cur, rateNow, targetBias, targetRate, dt, room);
      if (pilot && !isPfl && !levelEligible) {
        if (nomHagl <= FLARE_FROM_FT) {
          next = 0;
        } else {
          const { low, high } = roomAt(nomHagl);
          next = Math.max(FLARE_FROM_FT - nomHagl, Math.max(low, Math.min(high, next)));
        }
      }
      if (targetBias === 0 && Math.abs(next) < 1e-6) next = 0;
      appliedBiasRateFtps = dt > 0 ? (next - cur) / dt : 0;
      a.altBiasCurrentFt = next;
      a.alt += next;
      if (pilot) pilot.appliedAltRateFtps = appliedBiasRateFtps;
      else a.altBiasRateFtps = appliedBiasRateFtps;
    } else {
      a.altBiasCurrentFt = 0;
      if (pilot && pilot.appliedAltRateFtps !== 0) pilot.appliedAltRateFtps = 0;
    }
  }

  let winFrac = 1;
  let devEligible = false;
  let speedEligible = false;
  let speedTaper = 1;
  if (pilot) {
    if (isPfl) {
      pilot.winAltErrFt = 0;
      pilot.winAltRateFtps = 0;
      pilot.winAltW = 0;
      pilot.winAltCurrentFt = 0;
      pilot.unstableCheckedWin = 0;
      pilot.unstableCheckedShort = 0;
      pilot.speedErrKt = 0;
      pilot.speedRateKtps = 0;
      pilot.speedBiasCurrentKt = 0;
      pilot.appliedSpeedBiasKt = 0;
      pilot.latErrFt = 0;
      pilot.latRateFtps = 0;
      pilot.latBiasCurrentFt = 0;
      pilot.latOffX = 0;
      pilot.latOffY = 0;
    } else {
      const pAlt = p.alt ?? a.alt;
      if (pilotAltActive
        && phase !== 'pfl' && phase !== 'tg_roll' && phase !== 'flare'
        && !a.onGround && !a.taxi && !a.engineFailed) {
        const tag = a.tag;
        if (tag !== 'tg_roll' && tag !== 'flare' && tag !== 'touchdown') {
          let insideWinApproach = false;
          if (phase === 'final' || phase === 'straight_in') {
            const winOutFt = windowOf(route).outFt;
            const outFt = (p.x - THRESHOLD_29L.x) * RWY_OUT.x + (p.y - THRESHOLD_29L.y) * RWY_OUT.y;
            if (phase === 'final' || outFt < winOutFt) {
              winFrac = outFt <= 0 ? 0 : (outFt >= winOutFt ? 1 : outFt / winOutFt);
              insideWinApproach = true;
            }
          }
          devEligible = pAlt > MIN_PILOT_DEV_ALT_FT;
          speedEligible = nomHagl > FLARE_FROM_FT && (insideWinApproach || pAlt > MIN_PILOT_DEV_ALT_FT);
          if (speedEligible) {
            const thrRatio = (prof?.speed?.sigmaKt > 0 && Number.isFinite(prof?.speed?.thrSigmaKt))
              ? (prof.speed.thrSigmaKt / prof.speed.sigmaKt)
              : 1;
            speedTaper = winFrac < 1 ? (thrRatio + (1 - thrRatio) * winFrac) : 1;
          } else {
            speedTaper = 0;
          }
        }
      }
      if (speedEligible || pilot.speedBiasCurrentKt !== 0 || pilot.speedErrKt !== 0 || pilot.speedRateKtps !== 0) {
        const speedBias = stepPilotSpeed(pilot, dt, speedEligible, speedTaper);
        if (speedBias !== 0) {
          const nomKias = a.iasKt;
          if (!perf) perf = perfFor(a.type);
          const stallFloor = pilotSpeedFloorKt(perf, a.config);
          a.iasKt = Math.max(Math.min(nomKias, stallFloor), nomKias + speedBias);
          a.kt = a.iasKt;
          pilot.appliedSpeedBiasKt = a.iasKt - nomKias;
        } else if (pilot.appliedSpeedBiasKt !== 0) {
          pilot.appliedSpeedBiasKt = 0;
        }
      } else if (pilot.appliedSpeedBiasKt !== 0) {
        pilot.appliedSpeedBiasKt = 0;
      }
    }
  }

  const tasKt = Math.max(1, iasToTasKt(a.iasKt, tasAlt));
  const tasFtps = ktToFtps(tasKt);
  const pathTrackDeg = trackAtResolved(path, pts, a.distFt, p);
  if (cached) {
    cached.path = path; cached.distFt = a.distFt; cached.pos = p; cached.trackDeg = pathTrackDeg; cached.temp = tempKey;
  } else {
    followStepCache.set(a, { path, distFt: a.distFt, pos: p, trackDeg: pathTrackDeg, temp: tempKey });
  }
  if (pilot && !isPfl) {
    const lim = devEligible ? (LAT_PHASE_LIMITS.get(phase) ?? null) : null;
    const latEligible = Boolean(lim);
    if (latEligible || pilot.latBiasCurrentFt !== 0 || pilot.latErrFt !== 0 || pilot.latRateFtps !== 0) {
      let latGain = 0;
      let latCapFt = 0;
      if (latEligible) {
        if (winFrac < 1) {
          latGain = FINAL_LAT_LIM.gain * winFrac;
          latCapFt = FINAL_LAT_LIM.capFt;
        } else {
          latGain = lim.gain;
          latCapFt = lim.capFt;
        }
      }
      const targetMeanFt = (pilotAltActive && latEligible && phase === 'downwind' && route?.id !== FLOWN_ID.EXTEND && Number.isFinite(pilot.dwWidthErrFt))
        ? pilot.dwWidthErrFt
        : 0;
      const latNow = stepPilotLateral(pilot, dt, latEligible, latGain, latCapFt, targetMeanFt);
      if (latNow !== 0) {
        const rRad = pathTrackDeg * Math.PI / 180;
        const ox = Math.cos(rRad) * latNow;
        const oy = -Math.sin(rRad) * latNow;
        a.x += ox;
        a.y += oy;
        pilot.latOffX = ox;
        pilot.latOffY = oy;
      } else if (pilot.latOffX !== 0 || pilot.latOffY !== 0) {
        pilot.latOffX = 0;
        pilot.latOffY = 0;
      }
    } else if (pilot.latOffX !== 0 || pilot.latOffY !== 0) {
      pilot.latOffX = 0;
      pilot.latOffY = 0;
    }
  }
  const wtPath = windTriangle(pathTrackDeg, tasKt, windFromDeg, windKt);
  const pathGsKt = wtPath.canHoldTrack ? Math.max(wtPath.groundSpeedKt, 10) : 10;
  let trackDeg = pathTrackDeg;
  let joinGsKt = null;
  if (joinRate) {
    // While joining, the aircraft's real track is the path's plus the join's own motion (clamped physically, BUG-12).
    const pathVel = pathGroundVelocity(route, a.distFt, env, options);
    const vx = pathVel.x * joinPace + joinRate.x, vy = pathVel.y * joinPace + joinRate.y;
    trackDeg = compassDegFromVector(vx, vy);
    const rawGsKt = Math.hypot(vx, vy) / ktToFtps(1);
    joinGsKt = Math.max(Math.max(40, pathGsKt * 0.5), Math.min(pathGsKt * 1.45, rawGsKt));
  }
  const wt = joinRate ? windTriangle(trackDeg, tasKt, windFromDeg, windKt) : wtPath;
  a.pathGsKt = pathGsKt * joinPace;
  a.gsKt = joinGsKt ?? (wt.canHoldTrack ? Math.max(wt.groundSpeedKt, 10) : 10);
  a.groundSpeedKt = a.gsKt;
  a.tasKt = tasKt;
  a.trackDeg = trackDeg;
  if (alphaLiftoff) {
    // Liftoff from static roll: acquire crosswind crab smoothly over 2 s without a 1-step heading snap.
    const cb = Math.min(1, alphaLiftoffT / 2.0);
    const smoothCb = cb * cb * (3 - 2 * cb);
    a.crabDeg = wt.crabDeg * smoothCb;
    a.headingDeg = (trackDeg + a.crabDeg + 360) % 360;
  } else {
    a.crabDeg = wt.crabDeg;
    a.headingDeg = wt.headingDeg;
  }

  const skipDrawn = options?.skipDrawnAttitude === true;
  let onWheels = false, wdRate = 1, wd = 0;
  if (!skipDrawn) {
    // The wing-down method on final (WING_DOWN): drawn only. The crab blends out of the drawn heading and the upwind wing
    // comes down in the drawn bank (drawHeadingDeg, drawBankDeg, valid while drawOf is this step's heading); headingDeg,
    // crabDeg and bankDeg stay the flown ones, which the joins, the PFL and the hand-overs read.
    onWheels = a.alt <= THRESHOLD_DATA_ELEV_FT + ON_WHEELS_FT;
    const climbing = prevAlt !== null && dt > 0 && a.alt - prevAlt > 0;
    const wdTarget = wingDownTarget(a, trackDeg, onWheels, climbing, windowOf(route).outFt);
    wdRate = dt > 0 ? dt / WING_DOWN.blendSec : 1;
    a.wingDown = Number.isFinite(a.wingDown) ? a.wingDown + Math.max(-wdRate, Math.min(wdRate, wdTarget - a.wingDown)) : wdTarget;
    wd = a.wingDown * a.wingDown * (3 - 2 * a.wingDown); // eased in and out
    a.drawHeadingDeg = alphaLiftoff ? a.headingDeg : (trackDeg + wt.crabDeg * (1 - wd) + 360) % 360;
    a.drawOf = a.headingDeg;
  }

  // Bank: for a flown PFL on its rail, play back the simulated pilot's own recorded bank and roll rate directly
  // (Pillar 7) so there is no double-filtering or polyline re-differentiation lag; if joining off a side step or
  // joinOffset, converge onto flownBank through gateRoll(PFL_ROLL). For every other route, read the heading rate
  // across a short window (TR-97) and roll with phase-appropriate limits (ROLL for crisp tactical phases, ROUTINE_ROLL
  // for routine pattern legs, PFL_ROLL for PFL joins).
  if (!perf) perf = perfFor(a.type);
  const aheadFt = ktToFtps(a.gsKt) * ATTITUDE_HALF_SEC;
  if (!joinRate) delete a.joinTurnRateRadps;
  if (isPfl && !joinRate && Number.isFinite(pts?.[p.seg]?.bankDeg)) {
    const pt0 = pts[p.seg];
    const pt1 = pts[Math.min(p.seg + 1, pts.length - 1)];
    const u = Number.isFinite(p.u) ? Math.max(0, Math.min(1, p.u)) : 0;
    const b0 = pt0.bankDeg;
    const b1 = Number.isFinite(pt1?.bankDeg) ? pt1.bankDeg : b0;
    const flownBank = b0 + (b1 - b0) * u;
    const r0 = Number.isFinite(pt0.rollRateDps) ? pt0.rollRateDps : 0;
    const r1 = Number.isFinite(pt1?.rollRateDps) ? pt1.rollRateDps : r0;
    const flownRate = r0 + (r1 - r0) * u;
    const a0 = Number.isFinite(pt0.rollAccelDps2) ? pt0.rollAccelDps2 : 0;
    const a1 = Number.isFinite(pt1?.rollAccelDps2) ? pt1.rollAccelDps2 : a0;
    const flownAccel = a0 + (a1 - a0) * u;
    a.targetBankDeg = flownBank;
    if (Math.abs((a.bankDeg ?? flownBank) - flownBank) <= 0.5 && Math.abs((a.rollRateDps ?? flownRate) - flownRate) <= 5) {
      a.bankDeg = Math.abs(flownBank) < 1e-9 ? 0 : flownBank;
      a.rollRateDps = Math.abs(flownRate) < 1e-9 ? 0 : flownRate;
      a.rollAccelDps2 = Math.abs(flownAccel) < 1e-9 ? 0 : flownAccel;
    } else {
      const roll = gateRoll(a.bankDeg ?? 0, a.rollRateDps ?? 0, flownBank, dt, PFL_ROLL, tasFtps, a.iasKt, perf, a.rollAccelDps2 ?? 0, a.config);
      a.bankDeg = Math.abs(roll.bankDeg) < 1e-9 ? 0 : roll.bankDeg;
      a.rollRateDps = Math.abs(roll.rollRateDps) < 1e-9 ? 0 : roll.rollRateDps;
      a.rollAccelDps2 = Math.abs(roll.rollAccelDps2 ?? 0) < 1e-9 ? 0 : roll.rollAccelDps2;
    }
  } else {
    let rateRadPerSec;
    if (joinRate) {
      if (alphaLiftoff) {
        // Hold wings level below 50 ft AGL on takeoff liftoff and differentiate ground track rather than yaw crab acquisition.
        if (a.alt <= THRESHOLD_DATA_ELEV_FT + BEHAVIOUR.airborneFt) {
          rateRadPerSec = 0;
          a.joinTurnRateRadps = 0;
        } else if (prevTrack === null || !(dt > 0)) {
          rateRadPerSec = 0;
        } else {
          const rawRate = (wrapDeg180(trackDeg - prevTrack) * Math.PI / 180) / dt;
          const maxTurnRate = turnRateFromBankRadPerSec(Math.max(1, tasFtps), 65);
          const clampedRate = Math.max(-maxTurnRate, Math.min(maxTurnRate, rawRate));
          const prevRate = Number.isFinite(a.joinTurnRateRadps)
            ? a.joinTurnRateRadps
            : turnRateFromBankRadPerSec(Math.max(1, tasFtps), Math.max(-65, Math.min(65, a.bankDeg ?? 0)));
          const alpha = dt / (0.15 + dt);
          rateRadPerSec = prevRate + (clampedRate - prevRate) * alpha;
          a.joinTurnRateRadps = rateRadPerSec;
        }
      } else if (prevHeading === null || !(dt > 0)) {
        rateRadPerSec = 0;
      } else {
        const rawRate = (wrapDeg180(a.headingDeg - prevHeading) * Math.PI / 180) / dt;
        const maxTurnRate = turnRateFromBankRadPerSec(Math.max(1, tasFtps), 65);
        const clampedRate = Math.max(-maxTurnRate, Math.min(maxTurnRate, rawRate));
        const prevRate = Number.isFinite(a.joinTurnRateRadps)
          ? a.joinTurnRateRadps
          : turnRateFromBankRadPerSec(Math.max(1, tasFtps), Math.max(-65, Math.min(65, a.bankDeg ?? 0)));
        const alpha = dt / (0.15 + dt);
        rateRadPerSec = prevRate + (clampedRate - prevRate) * alpha;
        a.joinTurnRateRadps = rateRadPerSec;
      }
    } else {
      const halfWidthPad = Math.max(TRACK_HALF_WIDTH_FT, tasFtps * TRACK_HALF_WIDTH_SEC);
      if (insideSingleStraightSeg(path, a.distFt, aheadFt + halfWidthPad)) {
        rateRadPerSec = 0;
      } else {
        const hPlus = windTriangle(trackAtResolved(path, pts, a.distFt + aheadFt, null), tasKt, windFromDeg, windKt).headingDeg;
        const hMinus = windTriangle(trackAtResolved(path, pts, a.distFt - aheadFt, null), tasKt, windFromDeg, windKt).headingDeg;
        rateRadPerSec = (wrapDeg180(hPlus - hMinus) * Math.PI / 180) / (2 * ATTITUDE_HALF_SEC);
      }
    }
    let rawTargetBank = bankDegFromTurnRate(tasFtps, rateRadPerSec);
    // Coupled formation Lead flies smooth telegraphed turns capped at <= 45° bank (TR-272) so #2 tracks cleanly on Lead's wing.
    const isCoupledFormLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
    if (isCoupledFormLead) {
      rawTargetBank = Math.max(-45, Math.min(45, rawTargetBank));
    }
    a.targetBankDeg = rawTargetBank;
    if (a.targetBankDeg === 0 && !a.bankDeg && !a.rollRateDps && !a.rollAccelDps2) {
      a.bankDeg = 0;
      a.rollRateDps = 0;
      a.rollAccelDps2 = 0;
    } else {
      const rollLimits = (isPfl || isCoupledFormLead) ? PFL_ROLL : (CRISP_ROLL_PHASES.has(a.phase) || a.sideStep ? ROLL : ROUTINE_ROLL);
      const roll = gateRoll(a.bankDeg ?? 0, a.rollRateDps ?? 0, a.targetBankDeg, dt, rollLimits, tasFtps, a.iasKt, perf, a.rollAccelDps2 ?? 0, a.config);
      a.bankDeg = Math.abs(roll.bankDeg) < 1e-9 ? 0 : roll.bankDeg;
      a.rollRateDps = Math.abs(roll.rollRateDps) < 1e-9 ? 0 : roll.rollRateDps;
      a.rollAccelDps2 = Math.abs(roll.rollAccelDps2 ?? 0) < 1e-9 ? 0 : roll.rollAccelDps2;
    }
  }
  a.g = gFromBankDeg(a.bankDeg);

  // Climb rate stays the step's own (indicated ft/s; read by VSI, 3D aim line, deconfliction, and hot-spot planned-stack gating).
  const climbFtps = (prevAlt === null || !(dt > 0)) ? 0 : (a.alt - prevAlt) / dt;
  a.climbFtps = climbFtps;

  if (!skipDrawn) {
    // In the slip the upwind wing is down (drawn); it eases with the blend, and is level on the wheels (SMM 4.12 para 26).
    a.slipEase = Number.isFinite(a.slipEase) ? a.slipEase + Math.max(-wdRate, Math.min(wdRate, (onWheels ? 0 : 1) - a.slipEase)) : (onWheels ? 0 : 1);
    const baseDrawBankDeg = a.bankDeg + wd * a.slipEase * WING_DOWN.bankPerCrab * wt.crabDeg;

    // Pitch: the attitude the pilot sees, the true climb angle plus the angle of attack at this G less the fuselage datum,
    // projected across bankDeg (`cos(bank)` share lifts the nose above the horizon, `sin(bank)` share turns the nose into
    // the banked turn so the Cockpit HUD Flight Path Marker sits dead beneath the boresight waterline in calm air; TR-284);
    // on the wheels, the aircraft's own on-gear pitch (`perf.pitch.onGearDeg`: 2.5° CT-156, 0° CT-102B).
    const onGearDeg = perf.pitch?.onGearDeg ?? 2.5;
    const inFinalFlare = a.phase === 'final' || a.tag === 'flare' || a.tag === 'touchdown';
    const isTgRoll = a.phase === 'touch_and_go' || a.tag === 'tg_roll';
    const hAgl = a.alt - THRESHOLD_DATA_ELEV_FT;
    const hf = heightFactor(a.alt);
    let targetPitch;
    let pitchEase = PITCH_EASE;
    let trueClimbForBodyFtps = null;
    let bodyThrottle = 0;
    if (isTgRoll) {
      // Touch-and-go roll: lower nosewheel gently toward on-gear stance (2.5°/s, est.), then rotate smoothly (4°/s, est.) toward 6°.
      const rotKias = perf.name === 'CT-102B Astra II' ? ASTRA_TG_ROTATE_KIAS : CIRCUIT.tgRotateKias;
      const rotating = (a.iasKt ?? 0) >= rotKias - 3;
      targetPitch = rotating ? CIRCUIT.takeoffPitchDeg : onGearDeg;
      pitchEase = rotating
        ? { maxRateDps: 4.0, maxAccelDps2: 10 } // est. smooth T&G rotation
        : { maxRateDps: 2.5, maxAccelDps2: 6 }; // est. gentle nosewheel lowering on T&G roll
    } else if (a.tag === 'rotate' && onWheels) {
      targetPitch = CIRCUIT.takeoffPitchDeg;
      pitchEase = { maxRateDps: 4.0, maxAccelDps2: 10 };
    } else if (inFinalFlare) {
      const pathSampleClimbFtps = (joinRate || hAgl <= 25)
        ? climbFtps
        : ((posOnResolvedPath(path, pts, a.distFt + aheadFt).alt ?? a.alt) - (posOnResolvedPath(path, pts, a.distFt - aheadFt).alt ?? a.alt)) / (2 * ATTITUDE_HALF_SEC);
      const sampleClimbFtps = ((!joinRate && hAgl > 25 && appliedBiasRateFtps)
        ? (pathSampleClimbFtps + appliedBiasRateFtps)
        : pathSampleClimbFtps) * hf;
      trueClimbForBodyFtps = sampleClimbFtps;
      // Natural aerodynamic AoA rises monotonically through round-out & hold-off into 6–8.5° touchdown without any floor jump (TR-244, TR-281).
      targetPitch = Math.min(8.5, perf.attitudeDegFromClimb(sampleClimbFtps, tasFtps, a.iasKt, a.g, a.config, 0, a.bankDeg));
    } else if (onWheels) {
      targetPitch = onGearDeg;
    } else {
      const useInstantClimb = joinRate || a.tag === 'rotate' || (a.phase === 'climb' && hAgl <= 25);
      const pathClimbFtps = useInstantClimb
        ? climbFtps
        : ((posOnResolvedPath(path, pts, a.distFt + aheadFt).alt ?? a.alt) - (posOnResolvedPath(path, pts, a.distFt - aheadFt).alt ?? a.alt)) / (2 * ATTITUDE_HALF_SEC);
      const visClimbFtps = ((useInstantClimb || !appliedBiasRateFtps) ? pathClimbFtps : (pathClimbFtps + appliedBiasRateFtps)) * hf;
      const fullPowerClimb = !isPfl && (a.phase === 'climb' || a.phase === 'climb_out' || (a.phase === 'go_around' && (a.iasKt ?? 0) < CIRCUIT.climbKias));
      bodyThrottle = fullPowerClimb ? 1 : 0;
      trueClimbForBodyFtps = visClimbFtps;
      targetPitch = perf.attitudeDegFromClimb(visClimbFtps, tasFtps, a.iasKt, a.g, a.config, bodyThrottle, a.bankDeg);
    }
    if (!Number.isFinite(a.pitchDeg) || !(dt > 0)) {
      a.pitchDeg = targetPitch;
      a.pitchRateDps = 0;
    } else {
      const nose = easeValue(a.pitchDeg, a.pitchRateDps ?? 0, targetPitch, dt, pitchEase);
      a.pitchDeg = nose.bankDeg;
      a.pitchRateDps = nose.rollRateDps;
    }

    // 3D body-frame nose yaw & bank tilt in banked turns (`turn-sim/live/attitude.js` drawnAttitudeOf, blended with
    // `1 - wd` so crosswind wing-down slip on final stays aligned to 29L; drawing only, zero physics/SHA-1 impact; TR-284).
    const baseDrawHdgDeg = a.drawHeadingDeg;
    if (!onWheels && !alphaLiftoff && trueClimbForBodyFtps !== null && Math.abs(a.bankDeg) > 0.25 && wd < 0.999) {
      const DEG = Math.PI / 180;
      const gam = Math.asin(Math.max(-1, Math.min(1, trueClimbForBodyFtps / Math.max(tasFtps, 1))));
      const h = (90 - a.headingDeg) * DEG;
      const cg = Math.cos(gam), sg = Math.sin(gam), ch = Math.cos(h), sh = Math.sin(h);
      const pathX = cg * ch, pathY = cg * sh, pathZ = sg;
      const luX = -sg * ch, luY = -sg * sh, luZ = cg;
      const llX = -sh, llY = ch;
      // Right-wing-down positive (`a.bankDeg > 0`) tilts the wing lift vector right (`-levelLeft`).
      const b = a.bankDeg * DEG;
      const cb = Math.cos(b), sb = Math.sin(b);
      const upX = luX * cb - llX * sb, upY = luY * cb - llY * sb, upZ = luZ * cb;
      const tau = perf.attitudeDegFromClimb(0, tasFtps, a.iasKt, a.g, a.config, bodyThrottle, 0) * DEG;
      const ct = Math.cos(tau), st = Math.sin(tau);
      const noseX = pathX * ct + upX * st, noseY = pathY * ct + upY * st, noseZ = pathZ * ct + upZ * st;
      const horiz = Math.hypot(noseX, noseY);
      if (horiz > 1e-4) {
        const buX = upX * ct - pathX * st, buY = upY * ct - pathY * st, buZ = upZ * ct - pathZ * st;
        const hNose = Math.atan2(noseY, noseX);
        const noseCompass = ((90 - hNose / DEG) % 360 + 360) % 360;
        const pNose = Math.atan2(noseZ, horiz);
        const chN = Math.cos(hNose), shN = Math.sin(hNose), cpN = Math.cos(pNose), spN = Math.sin(pNose);
        const nLuX = -spN * chN, nLuY = -spN * shN, nLuZ = cpN;
        const nLlX = -shN, nLlY = chN;
        const bodyBankDeg = Math.atan2(-(buX * nLlX + buY * nLlY), buX * nLuX + buY * nLuY + buZ * nLuZ) / DEG;
        const dHdg = wrapDeg180(noseCompass - a.headingDeg) * (1 - wd);
        const dBank = wrapDeg180(bodyBankDeg - a.bankDeg) * (1 - wd);
        a.drawHeadingDeg = ((baseDrawHdgDeg + dHdg) % 360 + 360) % 360;
        a.drawBankDeg = baseDrawBankDeg + dBank;
      } else {
        a.drawBankDeg = baseDrawBankDeg;
      }
    } else {
      a.drawBankDeg = baseDrawBankDeg;
    }
  }
  return p;
}

/**
 * The gear and flap the aircraft flies with in the pattern (its drag). The speeds and BEHAVIOUR.airborneFt are behaviour.js's
 * BEHAVIOUR, the one home of those numbers; behaviour.js configOf, which the tag shows, reads the pattern stage where
 * this reads the phase, so the two can differ for a moment at a phase change.
 */
export function resolveAircraftConfig(a, p, route, kiasOverride = null) {
  if (flownOf(a, 'pfl')) return a.config ?? CONFIG.clean;
  const ph = a.phase;
  if (ph === 'gulap' || route?.id === 'ENT_GULAP'
    || Boolean(a.flown?.gulapClean)
    || (a.formation?.coupled && (a.formation.mode === 'gulap' || a.formation.mode === 'gulap_closed'))) {
    return CONFIG.clean;
  }
  const kt = kiasOverride ?? a.iasKt ?? a.kt ?? 0;
  const alt = a.alt ?? 3500;
  const isSi = a.siPattern || (route?.kind === 'entry' && !(+route.mergeIndex > 0));
  if (ph === 'rollout') return CONFIG.gearLandingFlap;
  if (ph === 'taxi' || ph === 'parked') return CONFIG.gearOnly;
  if (ph === 'final_turn') return CONFIG.gearLandingFlap;
  if (ph === 'final') {
    if (isSi && p && p.seg < 5) return CONFIG.gearTakeOffFlap;
    return CONFIG.gearLandingFlap;
  }
  if (ph === 'downwind') {
    if (isSi) return CONFIG.gearTakeOffFlap;
    return kt < BEHAVIOUR.downwindGearKias ? CONFIG.gearTakeOffFlap : CONFIG.clean;
  }
  // A straight-in (spec 4.14 item 3, the owner's list): clean until on its base, gear and take-off flap on
  // base, landing flap inside the window (SMM 4.16 para 36, 4.6 para 9, 4.8 para 13); the same rule as behaviour.js.
  if (isSi && (ph === 'initial' || ph === 'straight_in') && p) {
    const outFt = runwayFrameFt(a.x, a.y, THRESHOLD_29L, RWY_OUT.x, RWY_OUT.y).alongFt;
    if (p.seg >= 1 && outFt <= windowOf(route).outFt) return CONFIG.gearLandingFlap;
    return p.seg >= 1 ? CONFIG.gearTakeOffFlap : CONFIG.clean;
  }
  if (ph === 'go_around') {
    const flownId = a.flown?.kind === 'move' ? a.flown.route?.id : undefined;
    if (flownId === FLOWN_ID.LOW_APPROACH || flownId === FLOWN_ID.MOVE_OVER) {
      // Hold Gear + landing flap until mid-runway overshoot (SMM 4.21 paras 50-51; circuit.js overshootAlongFt), zero flicker.
      const alongFt = Number.isFinite(a.x) && Number.isFinite(a.y)
        ? legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a).alongFt
        : 0;
      if (alongFt < RUNWAY_29L_MID_FT) return CONFIG.gearLandingFlap;
    }
    if (alt <= THRESHOLD_DATA_ELEV_FT + BEHAVIOUR.airborneFt) return CONFIG.gearTakeOffFlap;
    return kt < BEHAVIOUR.flapsUpKias ? CONFIG.takeOffFlap : CONFIG.clean;
  }
  if (ph === 'climb' || ph === 'climb_out' || ph === 'touch_and_go') {
    if (alt <= THRESHOLD_DATA_ELEV_FT + BEHAVIOUR.airborneFt) return CONFIG.gearTakeOffFlap;
    return kt < BEHAVIOUR.flapsUpKias ? CONFIG.takeOffFlap : CONFIG.clean;
  }
  return CONFIG.clean;
}
