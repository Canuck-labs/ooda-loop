// Pure camera, POV, attitude, cockpit-feed, pose, wheel-lift, flap/config, and orbit/zoom/pan math
// for Traffic Sim's 3D view (split out of view3d.js in Step 5k.3; zero Three.js imports, zero module state).
import { altToZ } from '../../ui-kit/three-aircraft.js';
import { gFromBankDeg, turnRateFromBankRadPerSec } from '../../core/flight-math.js';
import {
  CT156_UNIT_LENGTH, CT156_FLAP_DEG, CT156_DATUM_DEG, CT156_LENGTH_FT, CT156_REFERENCE_POINTS,
} from '../../ui-kit/ct156-model.js';
import { aoaUnitsFromFlight } from '../../ui-kit/ct156-cockpit.js';
import { KT_TO_FTPS, G_FTPS2 } from '../../core/units.js';
import { FIELD_ELEV_FT, MAG_VARIATION_DEG_E } from './airfield.js';
import { CONFIG } from './behaviour.js';
import { T6_LENGTH_FT, CLOSE_UP_DRAW_FT } from './types.js';
import { isFlying } from './map2d.js';
import { DEFAULT_FLOOR_FT, RUNWAY_TOP_FT } from './scenery3d.js';
import { heightFactor, STANDARD_FIELD_TEMP_C, temperatureKey, iasToTasKt } from './weather.js';
import { throttleFor, torquePct } from '../turn-sim/live/power.js';
import { towerCamera, cockpitCamera, padlockCamera } from './camera-views.js';
import { drawHeadingOf, drawBankOf } from './path-follower.js';

/** The viewpoints worked out from an aircraft each frame, rather than framed once. */
export const POV_VIEWS = new Set(['cockpit', 'padlock']);
/** The free-flying perspective camera, and Tower, which starts it in the cab (TR-92). */
export const FREE_VIEWS = new Set(['tower', 'free']);

/** A cockpit/cockpit-padlock camera stays locked on an ejected pilot from seat rails through parachute landing (TR-247). */
export function isCockpitTarget(a, tNow) {
  return isFlying(a) || (a?.status === 'ejected' && Boolean(a?.ejectAt) && Number.isFinite(a.ejectAt.t) && tNow >= a.ejectAt.t);
}

/** The camera for a Tower, Cockpit or Padlock view; `target` is the followed aircraft, or null (Tower only). */
export function povCamera(name, target, size, floorFt) {
  if (name === 'cockpit' && target) return cockpitCamera(target, size);
  if (name === 'padlock' && target) return padlockCamera(target, size);
  return towerCamera(target ?? null, size, floorFt);
}

/** Every axis is drawn at the same scale: a foot of height is a foot of ground (SPEC-traffic: the 3D view). */
export const ALT_SCALE = 1;

/** Camera limits. pitch is degrees from straight down (0 looks down, 90 is level); zoom is pixels to 1,000 ft. */
export const CAMERA_LIMITS = Object.freeze({ pitch: [0, 85], zoom: [0.3, 4000] });

/** The pitch of each camera button: Fit, High look-down and Low chase. */
// Chase looks 10° below level (an estimate): with the perspective camera that keeps the horizon in the picture.
export const PRESET_PITCH_DEG = Object.freeze({ fit: 45, high: 20, low: 80 });
/** How much ground the chase camera shows across the screen, in feet (tuned for true 1:1 perspective aircraft size, TR-272). */
export const CHASE_SPAN_FT = 1200;
export const CHASE_LERP = 0.15; // how fast the chase camera swings behind a turning aircraft, a share of the gap each frame

/** Real length of a T-6 in feet (kept in types.js). A zoomed-out aircraft is drawn bigger, so it can still be seen. */
export { T6_LENGTH_FT, CLOSE_UP_DRAW_FT };
/** The length an aircraft is drawn at least, on screen, in pixels. */
export const MIN_PLANE_PX = 44;

export const ORBIT_DEG_PER_PX = Object.freeze({ yaw: 0.4, pitch: 0.25 });
export const WHEEL_ZOOM = Object.freeze({ in: 1.12, out: 0.89 });
/** The arrow keys turn and tilt the view as a drag of this many pixels would, for anyone who can't drag. */
export const KEY_ORBIT_PX = Object.freeze({ ArrowLeft: [-30, 0], ArrowRight: [30, 0], ArrowUp: [0, -30], ArrowDown: [0, 30] });

/** The bank the picture never goes past, and the pitch it never goes past, in degrees. */
const MAX_BANK_DEG = 75;
const MAX_PITCH_DEG = 25;
/** How long a stretch of the run the bank and pitch are read from, in sim seconds, and the shortest to trust. */
const ATTITUDE_WINDOW_S = 1;
const ATTITUDE_MIN_S = 0.3;
/** A jump in time longer than this (a reset, a step) starts the reading again. */
const ATTITUDE_JUMP_S = 5;

export const rad = (d) => (d * Math.PI) / 180;
export const deg = (r) => (r * 180) / Math.PI;
export const clamp = (v, /** @type {readonly number[]} */ range) => Math.max(range[0], Math.min(range[1], v));
export const wrapDeg = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
export const finite = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);

// ---------------------------------------------------------------------------
// Heading, bank and pitch (pure)

/** The model's heading for a compass heading: (90 - compass) degrees, in radians (0 is east, counter-clockwise). */
export const hdgRadOf = (compassDeg) => (Number.isFinite(compassDeg) ? rad(90 - compassDeg) : 0);

/**
 * How fast the aircraft is turning, in radians a second, counter-clockwise (a left turn) positive, from two
 * compass headings `dt` seconds apart (across north too). No time gives no rate; time going back (a rewind)
 * turns the sign round with it, so a turn still looks like the same turn.
 */
export function turnRateRadPerS(fromCompassDeg, toCompassDeg, dt) {
  if (!dt) return 0;
  return -rad(wrapDeg(toCompassDeg - fromCompassDeg)) / dt;
}

/** The bank a steady turn needs, atan(v * rate / g), in radians: positive leans left, and never past 75 degrees. */
export function bankRadFromTurn(kt, omegaRadPerS) {
  const bank = Math.atan((finite(kt) * KT_TO_FTPS * omegaRadPerS) / G_FTPS2);
  return Math.max(-rad(MAX_BANK_DEG), Math.min(rad(MAX_BANK_DEG), bank));
}

/**
 * Reads each aircraft's bank and pitch off how its state changes: the heading rate over the last second or so
 * of sim time gives the bank (a rounded turn is a row of short legs, so a single step would flicker), and the
 * change of height gives the pitch. Nothing here feeds back into the engine.
 * update(id, { t, headingDeg, kt, altFt }) returns { bankRad, pitchRad }, level until it has seen a moment of the flight.
 */
export function createAttitude() {
  const seen = new Map(); // id -> { samples: [{ t, headingDeg, altFt }], last: { bankRad, pitchRad } }
  return {
    update(id, { t, headingDeg, kt, altFt }) {
      let entry = seen.get(id);
      if (!entry) seen.set(id, (entry = { samples: [], last: { bankRad: 0, pitchRad: 0 } }));
      const { samples } = entry;
      const newest = samples.at(-1);
      if (newest && newest.t === t) return entry.last; // drawn again with nothing moved
      if (newest && Math.abs(t - newest.t) > ATTITUDE_JUMP_S) {
        samples.length = 0;
        entry.last = { bankRad: 0, pitchRad: 0 };
      }
      samples.push({ t, headingDeg, altFt });
      // The reference is the newest sample at least a window away (or the oldest, while there is less than that).
      while (samples.length > 2 && Math.abs(t - samples[1].t) >= ATTITUDE_WINDOW_S) samples.shift();
      const ref = samples[0];
      const dt = t - ref.t;
      if (Math.abs(dt) < ATTITUDE_MIN_S) return entry.last;
      const omega = turnRateRadPerS(ref.headingDeg, headingDeg, dt);
      const climb = (finite(altFt) - finite(ref.altFt)) / dt;
      const groundSpeed = Math.max(finite(kt) * KT_TO_FTPS, 1);
      entry.last = {
        bankRad: bankRadFromTurn(kt, omega),
        pitchRad: Math.max(-rad(MAX_PITCH_DEG), Math.min(rad(MAX_PITCH_DEG), Math.atan(climb / groundSpeed))),
      };
      return entry.last;
    },
    forget: (id) => seen.delete(id),
    clear: () => seen.clear(),
  };
}

/** Continuous magnetic heading (float 0..360) from true compass heading using Moose Jaw's 9°E variation (TR-65, TR-284). */
export const trueToMagneticContinuous = (trueDeg) => (
  Number.isFinite(trueDeg) ? ((trueDeg - MAG_VARIATION_DEG_E) % 360 + 360) % 360 : 0
);

/**
 * Single source of truth for displaying an aircraft's attitude across the 3D aircraft mesh, Cockpit camera,
 * Cockpit EADI/Standby ADI/EHSI/Wet Compass, and 2D HUD (TR-284). Uses `drawBankOf` and `drawHeadingOf` so crosswind
 * wing-down slip and banked AoA tilt agree everywhere, with `CT156_DATUM_DEG` (2.5°) on level ground for CT-156.
 */
export function attitudeForDisplay(ac, readOff = null, groundFt = DEFAULT_FLOOR_FT) {
  const rawBank = drawBankOf(ac);
  const bankDeg = Number.isFinite(rawBank) ? rawBank : -deg(readOff?.bankRad ?? 0);
  let pitchDeg;
  if (Number.isFinite(ac?.pitchDeg)) {
    pitchDeg = ac.pitchDeg;
  } else if (
    modelKindFor(ac?.type) === 'ct156'
    && (Boolean(ac?.onGround)
      || ac?.phase === 'taxi'
      || ac?.phase === 'parked'
      || (Number.isFinite(ac?.alt) && ac.alt <= groundFt + 1.0 && (ac?.kt ?? 0) < 80))
  ) {
    pitchDeg = CT156_DATUM_DEG;
  } else {
    pitchDeg = deg(readOff?.pitchRad ?? 0);
  }
  const rawHdg = drawHeadingOf(ac);
  const headingDeg = Number.isFinite(rawHdg) ? rawHdg : finite(ac?.headingDeg);
  return {
    pitchDeg,
    bankDeg,
    headingDeg,
    magHeadingDeg: trueToMagneticContinuous(headingDeg),
    pitchRad: rad(pitchDeg),
    bankRad: -rad(bankDeg),
  };
}

/**
 * The attitude to draw: delegates to `attitudeForDisplay` and returns `{ bankRad, pitchRad }` (left wing down and nose up
 * positive) for 3D mesh pose callers and unit tests.
 */
export function attitudeOf(ac, readOff, groundFt = DEFAULT_FLOOR_FT) {
  const { bankRad, pitchRad } = attitudeForDisplay(ac, readOff, groundFt);
  return { bankRad, pitchRad };
}

/**
 * Estimates live CT-156 solo engine torque (%) from core thrust/drag (`turn-sim/live/power.js` `throttleFor` + `torquePct`)
 * and circuit phase (idle on ground/break/flare, ~100% full-power climb/takeoff, ~25% final, ~40% cruise, 0% when
 * `engineFailed`; SMM Table 8.1 & 4.19 para 44; idle/phase defaults are estimates; TR-284).
 */
export function estimateSoloTorquePct(ac, altFt = FIELD_ELEV_FT, g = 1) {
  if (!ac || ac.engineFailed) return 0;
  if (ac.pflFlight || ac.phase === 'pfl') return 5;
  const kias = finite(ac.kt, 0);
  const ph = ac.phase ?? '';
  const tag = ac.tag ?? '';
  if (ac.onGround || ph === 'taxi' || ph === 'parked' || ph === 'rollout') {
    if (tag === 'takeoff' || tag === 'rotate' || ph === 'takeoff' || ac.groundStage === 'roll') return 100;
    return 6;
  }
  if (ph === 'touch_and_go' || tag === 'tg_roll') return kias >= 85 ? 100 : 12;
  if (tag === 'flare' || tag === 'touchdown' || ph === 'break') return 5;
  if (ph === 'climb' || ph === 'climb_out' || ph === 'closed_pattern' || ph === 'breakout'
    || (ph === 'go_around' && finite(ac.climbFtps, 0) > 2)) {
    return 100;
  }
  const glideCfg = ac.config === CONFIG.gearLandingFlap ? 'landing'
    : (ac.config === CONFIG.gearTakeOffFlap || ac.config === CONFIG.takeOffFlap) ? 'flapsTakeoff'
      : ac.config === CONFIG.gearOnly ? 'gearDown'
        : null;
  const effKias = Math.max(kias, 50);
  const trueClimbFtps = finite(ac.climbFtps, 0) * heightFactor(altFt);
  const thr = throttleFor(0, effKias, altFt, Math.max(0.5, g), trueClimbFtps, null, glideCfg);
  const tq = torquePct(Math.max(0, Math.min(1, thr)), effKias, altFt);
  return Math.max(5, Math.min(100, tq));
}

/**
 * Complete cockpit instrument & 2D HUD data feed for one Traffic aircraft (TR-284): indicated altitude, continuous
 * magnetic heading, sim vertical speed (`vsFpm`), drawn bank, combined G, live engine torque & OAT, animated stick
 * controls, and AOA / Turn Coordinator / slip-ball inputs.
 */
export function cockpitFeedOf(ac, { att = null, anim = null, groundFt = DEFAULT_FLOOR_FT, fieldTempC = STANDARD_FIELD_TEMP_C + temperatureKey() } = {}) {
  const disp = att ?? attitudeForDisplay(ac, null, groundFt);
  const altFt = Number.isFinite(ac?.indicatedAlt) ? ac.indicatedAlt : ac?.alt;
  const aglFt = Math.max(0, finite(altFt, FIELD_ELEV_FT) - FIELD_ELEV_FT);
  const oatC = fieldTempC - (2 * aglFt) / 1000; // standard 2°C per 1,000 ft lapse rate
  const g = Number.isFinite(ac?.formation?.actualG)
    ? ac.formation.actualG
    : (Number.isFinite(ac?.g) ? ac.g : gFromBankDeg(Math.min(80, Math.abs(disp.bankDeg))));
  const engineRunning = !ac?.engineFailed;
  const rawTq = !engineRunning
    ? 0
    : (Number.isFinite(ac?.formation?.torquePct)
      ? ac.formation.torquePct
      : (Number.isFinite(ac?.torquePct) ? ac.torquePct : estimateSoloTorquePct(ac, finite(altFt, FIELD_ELEV_FT), g)));
  const kias = finite(ac?.kt, 0);
  const flaps = anim
    ? (anim.flapAt ?? anim.flaps)
    : (ac?.config === CONFIG.gearLandingFlap ? 'LDG'
      : (ac?.config === CONFIG.gearTakeOffFlap || ac?.config === CONFIG.takeOffFlap) ? 'T/O'
        : 'UP');
  const gear = anim ? (anim.gearT ?? anim.gear) : undefined;
  const rollRateDps = finite(ac?.rollRateDps, 0);
  const pitchRateDps = finite(ac?.pitchRateDps, 0);
  const controls = {
    roll: clamp(rollRateDps / 45, [-1, 1]),
    pitch: clamp((g - 1) * 0.4 + pitchRateDps / 25, [-1, 1]),
  };
  const weightOnWheels = Boolean(
    ac?.onGround
    || ac?.phase === 'touch_and_go'
    || ac?.tag === 'tg_roll'
    || ac?.phase === 'rollout'
    || ac?.phase === 'taxi'
    || ac?.phase === 'parked'
    || aglFt <= 1.5,
  );
  const aoaUnits = weightOnWheels ? 0 : aoaUnitsFromFlight(kias, g, flaps);
  const tasFtps = Math.max(1, iasToTasKt(Math.max(kias, 1), finite(altFt, FIELD_ELEV_FT)) * KT_TO_FTPS);
  const flownBankDeg = finite(ac?.bankDeg, 0);
  const turnRateDps = (weightOnWheels || kias < 25)
    ? 0
    : deg(turnRateFromBankRadPerSec(tasFtps, Math.max(-75, Math.min(75, flownBankDeg))));
  const inLowFinal = !weightOnWheels && aglFt <= 550
    && (ac?.phase === 'final' || ac?.phase === 'straight_in')
    && Math.abs(flownBankDeg) < 10;
  const slipNorm = inLowFinal ? clamp((disp.bankDeg - flownBankDeg) / 8, [-1, 1]) : 0;
  return {
    pitchDeg: disp.pitchDeg,
    bankDeg: disp.bankDeg,
    altFt,
    vsFpm: finite(ac?.climbFtps, 0) * 60,
    g,
    kias,
    headingDeg: disp.magHeadingDeg,
    headingMag: true,
    gear,
    flaps,
    engineRunning,
    torquePct: Math.round(rawTq),
    oatC,
    controls,
    aoaUnits,
    turnRateDps,
    slipNorm,
    speedBrake: Boolean(ac?.formation?.boards),
  };
}

/**
 * Puts an aircraft's model where and how the state says: the position (height in true feet), the size, and the
 * attitude rotation.set(-bank, -pitch, heading) in order 'ZYX' (heading about up, then pitch, then bank; the model's
 * nose is +X and left is +Y). pose is { x, y, altFt, headingDeg (compass), bankRad (left positive), pitchRad (up positive) }.
 */
export function applyPose(mesh, pose, lengthFt) {
  mesh.position.set(pose.x, pose.y, altToZ(pose.altFt, ALT_SCALE));
  mesh.scale.setScalar(lengthFt / CT156_UNIT_LENGTH);
  mesh.rotation.order = 'ZYX';
  mesh.rotation.set(-pose.bankRad, -pose.pitchRad, hdgRadOf(pose.headingDeg));
}

/**
 * How far up a model is drawn from its height so its wheels, not its middle, are at the height (the owner's ruling:
 * the aircraft clipped through the runway): the prop disc's lowest edge below the model's axis (0.26 model units, plus a
 * little clearance), at the drawn size, plus the raised runway slab. Drawing only; the flight numbers are unchanged.
 */
const GEAR_LIFT_UNITS = 0.27;
export function wheelLiftFt(lengthFt) {
  return (GEAR_LIFT_UNITS * lengthFt) / CT156_UNIT_LENGTH + RUNWAY_TOP_FT;
}

// CT-156 gear geometry in real fuselage feet (ct156-model.js GEAR: main x 13.87 ft aft of spinner tip,
// nose x 6.0 ft aft of spinner tip, tyre contact 5.42 ft under datum axis).
const CT156_GEAR_GROUND_FT = 5.42;
const CT156_MAIN_GEAR_AFT_FT = 13.87;
const CT156_NOSE_GEAR_AFT_FT = 6.0;
export const CT156_FLAP_TRAVEL_S = 6; // UP <-> LDG travel time matching CT156_GEAR_TRAVEL_S (est.)

export const moveToward = (cur, target, maxStep) => {
  if (!(maxStep > 0)) return cur;
  const d = target - cur;
  return Math.abs(d) <= maxStep ? target : cur + Math.sign(d) * maxStep;
};

/**
 * Runway wheel-contact lift above `floor`, ft, keeping the main wheels flush on concrete during a nose-high flare and
 * rollout without burying the nosewheel below `2.5°` (CT-156 uses real tyre geometry; other types keep `wheelLiftFt`).
 */
export function mainWheelLiftFt(lengthFt, pitchRad = rad(CT156_DATUM_DEG), kind = 'ct156') {
  if (kind !== 'ct156' && kind !== 'ct156Perf') return wheelLiftFt(lengthFt);
  const theta = (Number.isFinite(pitchRad) ? pitchRad : rad(CT156_DATUM_DEG)) - rad(CT156_DATUM_DEG);
  const scale = lengthFt / CT156_LENGTH_FT;
  const noseTipFt = CT156_REFERENCE_POINTS.spinnerTip[0] * (CT156_LENGTH_FT / CT156_UNIT_LENGTH);
  const mainXFt = noseTipFt - CT156_MAIN_GEAR_AFT_FT;
  const noseXFt = noseTipFt - CT156_NOSE_GEAR_AFT_FT;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  const liftMain = (CT156_GEAR_GROUND_FT * cosT - mainXFt * sinT) * scale;
  const liftNose = (CT156_GEAR_GROUND_FT * cosT - noseXFt * sinT) * scale;
  return RUNWAY_TOP_FT + Math.max(liftMain, liftNose);
}

/**
 * Vertical 3D draw height for an aircraft fuselage datum (TR-244):
 * - At `z <= floor` (0 ft AGL): returns `floor + liftFt` so main tyres sit flush on `RUNWAY_TOP_FT`.
 * - During round-out & hold-off (`0 < hAgl < fadeFt`): smoothly blends `liftFt` out with strictly positive slope
 *   (`1 - liftFt / fadeFt >= 0.75`) so tyres stay visibly airborne above the concrete instead of clamping onto the
 *   runway prematurely before flaring (eliminating the visual bounce).
 * - In the circuit (`hAgl >= fadeFt`, >= 80 ft AGL): returns exact `z` so aircraft fly dead on the drawn route line
 *   (the owner's ruling).
 */
export function aircraftDrawZ(z, floor, liftFt) {
  const hAgl = Math.max(0, z - floor);
  const fadeFt = Math.max(80, liftFt * 4);
  const blend = Math.max(0, 1 - hAgl / fadeFt);
  return Math.max(z + liftFt * blend, floor + liftFt);
}

/**
 * Piecewise flap deflection in degrees matching ct156-cockpit.js FLAP_GAUGE ({ UP: 0, TO: 0.5, LDG: 1 })
 * and model-showcase/world3d.js (0..0.5 -> 0..23°, 0.5..1 -> 23..50°).
 */
export function flapDegAt(flapAt) {
  const a = Math.max(0, Math.min(1, flapAt ?? 0));
  return a <= 0.5
    ? CT156_FLAP_DEG.TO * (a / 0.5)
    : CT156_FLAP_DEG.TO + (CT156_FLAP_DEG.LDG - CT156_FLAP_DEG.TO) * ((a - 0.5) / 0.5);
}

/**
 * Target gear position (0 = up, 1 = down), normalized flap gauge position (0 = UP, 0.5 = TO, 1 = LDG),
 * flap degrees (0/23/50), and parked inboard-door flag for an aircraft.
 * Phase precedence: `parked` and `taxi` always enforce gear DOWN + flaps UP even if `ac.config` is stale.
 */
export function targetConfigFor(ac) {
  const ph = ac?.phase;
  const parked = ph === 'parked' || (Boolean(ac?.landed) && !ac?.onGround && ph === 'full_stop');
  if (parked) return { gear: 1, flaps: 0, flapDeg: CT156_FLAP_DEG.UP, parked: true };
  if (ph === 'taxi') return { gear: 1, flaps: 0, flapDeg: CT156_FLAP_DEG.UP, parked: false };
  if (ph === 'hold_short' || ph === 'line_up' || ph === 'line_up_wait' || ph === 'takeoff_roll') {
    return { gear: 1, flaps: 0.5, flapDeg: CT156_FLAP_DEG.TO, parked: false };
  }
  const cfg = ac?.config;
  let gear = 0;
  let flaps = 0;
  if (cfg === CONFIG.gearLandingFlap) {
    gear = 1;
    flaps = 1;
  } else if (cfg === CONFIG.gearTakeOffFlap) {
    gear = 1;
    flaps = 0.5;
  } else if (cfg === CONFIG.gearOnly) {
    gear = 1;
    flaps = 0;
  } else if (cfg === CONFIG.takeOffFlap) {
    gear = 0;
    flaps = 0.5;
  } else if (cfg === CONFIG.clean) {
    gear = 0;
    flaps = 0;
  } else if (ph === 'final' || ph === 'final_turn' || ph === 'rollout' || ac?.onGround) {
    gear = 1;
    flaps = 1;
  } else if (ph === 'touch_and_go') {
    gear = 1;
    flaps = 0.5;
  }
  return {
    gear,
    flaps,
    flapDeg: flapDegAt(flaps),
    parked: false,
  };
}

/** Feet an aircraft is drawn at, at a zoom (pixels to 1,000 ft): CLOSE_UP_DRAW_FT (half the runway width, the owner's ruling), or MIN_PLANE_PX if that is smaller on screen, times the Aircraft size setting. */
export function planeLengthFt(zoom, scale = 1) {
  return Math.max(CLOSE_UP_DRAW_FT, MIN_PLANE_PX / (zoom / 1000)) * (Number(scale) > 0 ? Number(scale) : 1);
}

/**
 * The CT-156 is the shared T-6; the CT-102B Astra II has its Blender model (plan Step 5c Phase 5, ui-kit ct102b-model.js),
 * and so does the CT-157 Siskin II (plan Step 5d, TR-168, proposed; ui-kit ct157-model.js; it was drawn as the T-6 before),
 * each the stand-in until its file is in; every other type (CT-102, CT-114, CT-155, CF-188) is a stand-in shape until it
 * has its own model.
 */
export const MODEL_KINDS = Object.freeze({ 'CT-156': 'ct156', 'CT-102B': 'ct102b', 'CT-157': 'ct157' });
export const modelKindFor = (type) => MODEL_KINDS[type] ?? 'standin';

/**
 * Stand-in mesh kind for aircraft types without dedicated custom 3D models.
 * CT-102B, CT-102, and CT-157 map to 'generic' (turboprop trainer stand-in mesh with straight wings).
 */
export function standInKindFor(type) {
  if (type === 'CT-102B' || type === 'CT-102' || type === 'CT-157') return 'generic';
  return 'generic';
}

// ---------------------------------------------------------------------------
// The scene's box and the camera (pure)

/** The ground: the lowest height on any route that shows (the runway), or DEFAULT_FLOOR_FT with no route. */
export function groundFt(routes) {
  let low = Infinity;
  for (const route of routes ?? []) {
    // A line drawn without its runway part (Pattern 1, scene.js) brings the runway's height with it.
    if (Number.isFinite(route.lowFt) && route.lowFt < low) low = route.lowFt;
    for (const p of route.path ?? []) if (finite(p.alt) < low) low = finite(p.alt);
    for (const p of route.points ?? []) if (finite(p.alt) < low) low = finite(p.alt);
  }
  return low === Infinity || low > DEFAULT_FLOOR_FT ? DEFAULT_FLOOR_FT : low;
}

/** The box round every route that shows, heights too (or, with no route, every aircraft), or null with nothing. A plain loop, so a long list is fine. */
export function sceneBox(routes, aircraft = []) {
  const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity };
  const take = (list) => {
    for (const p of list) {
      const z = finite(p.alt);
      if (p.x < box.minX) box.minX = p.x;
      if (p.x > box.maxX) box.maxX = p.x;
      if (p.y < box.minY) box.minY = p.y;
      if (p.y > box.maxY) box.maxY = p.y;
      if (z < box.minZ) box.minZ = z;
      if (z > box.maxZ) box.maxZ = z;
    }
  };
  const pattern = (routes ?? []).find((r) => r.kind === 'pattern' || r.id === 'PAT1');
  if (pattern) take(pattern.path ?? pattern.points ?? []);
  for (const route of routes ?? []) if (route.visible !== false) take(route.path ?? route.points ?? []);
  if (box.minX === Infinity) take(aircraft);
  return box.minX === Infinity ? null : box;
}

/**
 * The camera that shows `box` whole in a canvas of `size`, looking along `view` ({ yawDeg, pitchDeg }): its centre
 * (the middle of the box) and the zoom that takes all eight corners with a tenth to spare. Returns { center, cam }.
 * matchProjection's screen-right is (cos yaw, -sin yaw, 0) and screen-up is forward * cos(pitch) + up * sin(pitch),
 * with forward (sin yaw, cos yaw, 0), so the corners' spread on each is what has to fit.
 */
export function fitCamera(box, size, view) {
  const center = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2, z: (box.minZ + box.maxZ) / 2 };
  const yaw = rad(view.yawDeg);
  const pitch = rad(view.pitchDeg);
  const right = [Math.cos(yaw), -Math.sin(yaw), 0];
  const up = [Math.sin(yaw) * Math.cos(pitch), Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch)];
  let halfW = 0;
  let halfH = 0;
  for (const x of [box.minX, box.maxX]) {
    for (const y of [box.minY, box.maxY]) {
      for (const z of [box.minZ, box.maxZ]) {
        const d = [x - center.x, y - center.y, altToZ(z, ALT_SCALE) - altToZ(center.z, ALT_SCALE)];
        halfW = Math.max(halfW, Math.abs(d[0] * right[0] + d[1] * right[1] + d[2] * right[2]));
        halfH = Math.max(halfH, Math.abs(d[0] * up[0] + d[1] * up[1] + d[2] * up[2]));
      }
    }
  }
  const pxPerFt = 0.9 * Math.min((Math.max(size.width, 1) / 2) / Math.max(halfW, 1), (Math.max(size.height, 1) / 2) / Math.max(halfH, 1));
  return { center, cam: { yawDeg: view.yawDeg, pitchDeg: view.pitchDeg, zoom: clamp(pxPerFt * 1000, CAMERA_LIMITS.zoom), altScale: ALT_SCALE } };
}

/** The camera for Fit (north up, tilted 45 degrees) and High look-down (steeper), each framed on the routes; anything else is Fit. */
export function cameraFor(name, box, size) {
  const pitchDeg = PRESET_PITCH_DEG[name === 'high' || name === 'low' ? name : 'fit'];
  return fitCamera(box, size, { yawDeg: 0, pitchDeg });
}

/** Low chase: low behind an aircraft, looking the way it flies, centred on it. `ac` is { x, y, alt, headingDeg } (compass). */
export function chaseCamera(ac, size) {
  return {
    center: { x: ac.x, y: ac.y, z: finite(ac.alt) },
    // The camera looks along the world direction (sin yaw, cos yaw): a compass heading is exactly that yaw.
    cam: { yawDeg: wrapDeg(finite(ac.headingDeg)), pitchDeg: PRESET_PITCH_DEG.low, zoom: clamp((Math.max(size.width, 1) / CHASE_SPAN_FT) * 1000, CAMERA_LIMITS.zoom), altScale: ALT_SCALE },
  };
}

/**
 * Cockpit and Chase are drawn with a true perspective camera (the owner's ruling): nearer is
 * bigger, so the runway's shape on final changes with the glide angle as a pilot sees it. Every other view stays
 * orthographic. 60° across is a natural field of view (an estimate); nothing nearer than 1 ft is drawn (with a logarithmic depth buffer, TR-96), so the far
 * ground stays steady; the haze starts at 12,000 ft and is full at 45,000 ft, short of where the photo ends (estimates).
 */
export const PERSPECTIVE = Object.freeze({ fovAcrossDeg: 60, nearFt: 1, nearInsideFt: 0.15, farFt: 400_000, hazeFromFt: 12_000, hazeToFt: 45_000 });
/**
 * The pilot's eye in Cockpit: this far above the drawn model's middle along its top, and never lower than this over the
 * ground, ft (estimates: about a T-6 pilot's eye height on the runway; TR-96), so the view never goes under the photo.
 */
export const COCKPIT_EYE = Object.freeze({ aboveModelFt: 3, leastAglFt: 8 });
/** The views drawn in perspective. */
export const PERSPECTIVE_VIEWS = Object.freeze(new Set(['cockpit', 'low', 'padlock']));
/**
 * Looking up (the owner's ruling; TR-92). Chase may tilt to 60° above level (150° from straight down); its eye is
 * kept at least CHASE_MIN_AGL_FT over the ground. In Cockpit the head turns 160° either way, up 80° and down 85° from
 * the nose (estimates for a pilot's head in the seat); C brings it back to the nose.
 */
export const CHASE_PITCH_DEG = Object.freeze([0, 150]);
export const CHASE_MIN_AGL_FT = 10;
export const HEAD_LOOK_DEG = Object.freeze({ yaw: [-160, 160], pitch: [-85, 80] });
/** Free camera keys: W/S forward and back along the look, A/D sideways, R/F up and down (shift moves four times as far). */
export const FREE_MOVE_KEYS = Object.freeze({ w: { forward: 1 }, s: { forward: -1 }, d: { right: 1 }, a: { right: -1 }, r: { up: 1 }, f: { up: -1 } });

/** The vertical field of view, in degrees, that gives PERSPECTIVE.fovAcrossDeg across a canvas of `size` (never more than that). */
export function perspectiveFovDeg(size) {
  const across = rad(PERSPECTIVE.fovAcrossDeg / 2);
  const tall = Math.max(size.height, 1) / Math.max(size.width, 1);
  return Math.min(PERSPECTIVE.fovAcrossDeg, 2 * deg(Math.atan(Math.tan(across) * tall)));
}

/**
 * How far behind its aircraft the perspective Chase camera sits, in feet: a fifth of the ground the flat Chase showed
 * across the screen at that zoom (600 ft at the opening zoom; an estimate), so the wheel still brings it in and out.
 */
export function chaseDistanceFt(cam, size) {
  const acrossFt = (Math.max(size.width, 1) / Math.max(finite(cam.zoom, 1), 1e-3)) * 1000;
  return clamp(acrossFt / 5, [60, 30_000]);
}

/**
 * The perspective Chase camera: `distanceFt` behind the aircraft along the look (`cam`'s yaw, a compass bearing, and
 * pitch, degrees from straight down), looking at it. Returns { eye, at } in feet ({ x, y, z }).
 */
export function chaseEye(ac, cam, distanceFt) {
  const yaw = rad(finite(cam.yawDeg));
  const down = rad(90 - finite(cam.pitchDeg, 90));
  const at = { x: finite(ac.x), y: finite(ac.y), z: altToZ(finite(ac.alt), ALT_SCALE) };
  const f = { x: Math.sin(yaw) * Math.cos(down), y: Math.cos(yaw) * Math.cos(down), z: -Math.sin(down) };
  return { eye: { x: at.x - f.x * distanceFt, y: at.y - f.y * distanceFt, z: at.z - f.z * distanceFt }, at };
}

/** A camera change from a drag of (dx, dy) pixels; `pitchLimits` are CAMERA_LIMITS.pitch except in Chase (CHASE_PITCH_DEG). */
export function orbit(cam, dx, dy, /** @type {readonly number[]} */ pitchLimits = CAMERA_LIMITS.pitch) {
  return {
    ...cam,
    yawDeg: wrapDeg(cam.yawDeg + dx * ORBIT_DEG_PER_PX.yaw),
    pitchDeg: clamp(cam.pitchDeg - dy * ORBIT_DEG_PER_PX.pitch, pitchLimits),
  };
}

/** A camera change from one wheel notch: in when `deltaY` is negative. */
export function zoomBy(cam, deltaY) {
  return { ...cam, zoom: clamp(cam.zoom * (deltaY < 0 ? WHEEL_ZOOM.in : WHEEL_ZOOM.out), CAMERA_LIMITS.zoom) };
}

/** A camera pan from a drag of (dx, dy) pixels. */
export function panCamera(center, cam, dx, dy) {
  const pxPerFt = Math.max(1e-4, cam.zoom / 1000);
  const yaw = rad(cam.yawDeg);
  const pitch = rad(cam.pitchDeg);
  const cosPitch = Math.max(0.15, Math.cos(pitch));
  const cosYaw = Math.cos(yaw);
  const sinYaw = Math.sin(yaw);
  const dxFt = dx / pxPerFt;
  const dyFt = dy / pxPerFt / cosPitch;
  return {
    x: center.x - (dxFt * cosYaw - dyFt * sinYaw),
    y: center.y - (-dxFt * sinYaw - dyFt * cosYaw),
    z: center.z,
  };
}

/** Turns the camera's yaw part-way to a target, the short way round. */
export const swingTo = (from, to, share) => wrapDeg(from + wrapDeg(to - from) * share);
