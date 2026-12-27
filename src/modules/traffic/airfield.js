// Moose Jaw (CYMJ) in one place: the runway, the field and the pattern numbers
// the Traffic Sim flies to, each with its source. Other Traffic files read
// these instead of typing the numbers again (Traffic plan, Step 2, PR 1).
//
// Map coordinates are feet, x east and y north, with the origin at the field
// (the same frame as data/moose-jaw.json). Headings are compass degrees true.
// The coordinates are true feet (TR-67, the owner's ruling: V6's hand-drawn,
// 1.2 times stretched routes dropped and rebuilt from the manuals).

// The owner's measured runway points (the 29L, 29R and 03/21 ends, the 29L number base and the runway widths) live in the shared
// src/airfields/cymj-runways.js, the one copy (the owner's ruling); the SOF's and the Debrief's runway list reads the same file.
import {
  THRESHOLD_29L, NUMBER_BASE_29L, NUMBER_BASE_PAST_THRESHOLD_FT, DEPARTURE_END_29L, THRESHOLD_29R, DEPARTURE_END_29R, RUNWAY_03, RUNWAY_21,
  RUNWAY_WIDTH_FT,
} from '../../airfields/cymj-runways.js';
import { legOffsetsFt } from '../../core/geo.js';

export {
  THRESHOLD_29L, NUMBER_BASE_29L, NUMBER_BASE_PAST_THRESHOLD_FT, DEPARTURE_END_29L, THRESHOLD_29R, DEPARTURE_END_29R, RUNWAY_03, RUNWAY_21,
  RUNWAY_WIDTH_FT,
};

/**
 * Perpendicular centerline-to-centerline gap between 29L and 29R, ft (derived from TR-67 Esri-measured ends in
 * cymj-runways.js: ~1,794 ft, mean of both ends) and its exact half-gap (~897 ft, RULE-01 / the owner's ruling:
 * halfway between 29L and 29R for final move-over and TR-209 move-over-break).
 */
export const RUNWAY_29L_29R_GAP_FT = Math.round(
  (Math.abs(legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, THRESHOLD_29R).crossFt)
    + Math.abs(legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, DEPARTURE_END_29R).crossFt)) / 2,
);
export const RUNWAY_29L_29R_HALF_GAP_FT = Math.round(RUNWAY_29L_29R_GAP_FT / 2);

/**
 * The flare: rounded out from 10–15 ft AGL (SMM 4.9 para 15; 15 ft top of band),
 * to touch down this far past the base of the numbers, ft (`est.`, nominal ~707 ft past threshold — centered inside
 * the 1,000 ft touchdown zone across calm and headwind approaches).
 */
export const FLARE_FROM_FT = 15;
export const TOUCHDOWN_PAST_NUMBERS_FT = 500;

/**
 * The taxi-in after a full stop on 29L (the owner's ruling: to the end of the runway, off along the taxi lines,
 * across the other runway, stop in front of the Bandit hangar), map feet, traced off Esri's true-scale photo along the
 * concrete's centre (10 Oct, about ±25 ft; the taxiways painted on the map are only roughly placed). In order: the
 * turn-off at the 29L end (on the centreline, about 30 ft short of the 11R bar), the 29R crossing, the join with the
 * taxiway north of 29R, onto the ramp, along the ramp, and the stop in front of Hangar 2 (the hangar the 3D view puts
 * the Bandit badge on, scenery3d.js). The taxiway from the 29L end runs at about 29° true, straight across 29R.
 */
export const TAXI_IN_29L = Object.freeze([
  Object.freeze({ x: -3544, y: 675, tag: 'turn_off' }),
  Object.freeze({ x: -2679, y: 2253, tag: 'cross_29r' }),
  Object.freeze({ x: -2485, y: 2608, tag: 'north_taxiway' }),
  Object.freeze({ x: -750, y: 1830, tag: 'ramp' }),
  Object.freeze({ x: 560, y: 1830, tag: 'ramp' }),
  Object.freeze({ x: 560, y: 1990, tag: 'bandit_hangar' }),
]);

/**
 * Hold-short bar distance from runway centreline, ft (measured on Esri's photo in runway-markings.js:258).
 * F2 connector endpoints (runway-markings.js:224) sit north of 29L on the 29R side, called "Alpha" on CH 3 (Annex J 1.b, TR-265).
 */
export const HOLD_FROM_CENTRELINE_FT = 250;
/** FIFO queue slot spacing back along F2 from Alpha hold bar, ft (est.; 250/370/490/610 ft, well clear of 29R hold at 1,523 ft). */
export const HOLD_ALPHA_SPACING_FT = 120;
/** Maximum FIFO queue capacity at Hold-Short Alpha on F2 (est., TR-266). */
export const HOLD_ALPHA_MAX_QUEUE = 4;
/** Runway 29L centerline line-up distance past THRESHOLD_29L where Alpha departures align for static takeoff roll, ft (est.). */
export const ALPHA_LINEUP_ALONG_FT = 150;
/** Esri-measured F2 taxiway centerline endpoints (runway-markings.js:224): from 29R end [3618, -1187] to 29L end [2775, -2747]. */
export const F2_TAXIWAY_PTS = Object.freeze([
  Object.freeze({ x: 3618, y: -1187 }),
  Object.freeze({ x: 2775, y: -2747 }),
]);

const RWY_29L_VEC = (() => {
  const dx = DEPARTURE_END_29L.x - THRESHOLD_29L.x;
  const dy = DEPARTURE_END_29L.y - THRESHOLD_29L.y;
  const len = Math.hypot(dx, dy);
  const ux = dx / len, uy = dy / len;
  return Object.freeze({ len, ux, uy, nx: uy, ny: -ux, headingDeg: ((Math.atan2(ux, uy) * 180 / Math.PI) % 360 + 360) % 360 });
})();

const F2_FRAME = (() => {
  const [a, b] = F2_TAXIWAY_PTS;
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  const ux = dx / len, uy = dy / len;
  const headingDeg = ((Math.atan2(ux, uy) * 180 / Math.PI) % 360 + 360) % 360;
  const crossOf = (p) => (p.x - THRESHOLD_29L.x) * RWY_29L_VEC.nx + (p.y - THRESHOLD_29L.y) * RWY_29L_VEC.ny;
  const alongOf = (p) => (p.x - THRESHOLD_29L.x) * RWY_29L_VEC.ux + (p.y - THRESHOLD_29L.y) * RWY_29L_VEC.uy;
  const cA = crossOf(a), cB = crossOf(b);
  const tZero = len * (cA / (cA - cB));
  const intersect29L = Object.freeze({ x: a.x + ux * tZero, y: a.y + uy * tZero });
  return Object.freeze({ a, b, len, ux, uy, headingDeg, cA, cB, crossOf, alongOf, intersect29L });
})();

/**
 * Exact FIFO holding position along F2 ("Alpha") at `250 + slotIdx * 120` ft perpendicular north of 29L centerline,
 * facing SSW (~208.4° true) toward 29L threshold (TR-265).
 */
export function holdShortSlotPos(slotIdx = 0) {
  const idx = Math.max(0, Math.min(HOLD_ALPHA_MAX_QUEUE - 1, Math.trunc(Number.isFinite(slotIdx) ? slotIdx : 0)));
  const crossTargetFt = HOLD_FROM_CENTRELINE_FT + idx * HOLD_ALPHA_SPACING_FT;
  const distFromA = F2_FRAME.len * ((F2_FRAME.cA - crossTargetFt) / (F2_FRAME.cA - F2_FRAME.cB));
  const x = F2_FRAME.a.x + F2_FRAME.ux * distFromA;
  const y = F2_FRAME.a.y + F2_FRAME.uy * distFromA;
  return Object.freeze({
    x,
    y,
    headingDeg: F2_FRAME.headingDeg,
    crossFt: crossTargetFt,
    alongFt: F2_FRAME.alongOf({ x, y }),
    slotIdx: idx,
  });
}

/**
 * Taxi-out waypoints from Hold-Short Alpha (F2 at 250 ft) onto Runway 29L centerline at `alongFt = 150 ft` (est.),
 * anchored strictly to Esri-measured F2 and THRESHOLD_29L -> DEPARTURE_END_29L (`298.6°` true, TR-265).
 */
export const TAXI_OUT_ALPHA_29L = (() => {
  const hold0 = holdShortSlotPos(0);
  const lineUp = {
    x: THRESHOLD_29L.x + RWY_29L_VEC.ux * ALPHA_LINEUP_ALONG_FT,
    y: THRESHOLD_29L.y + RWY_29L_VEC.uy * ALPHA_LINEUP_ALONG_FT,
  };
  return Object.freeze([
    Object.freeze({ x: hold0.x, y: hold0.y, tag: 'hold_short' }),
    Object.freeze({ x: F2_FRAME.intersect29L.x, y: F2_FRAME.intersect29L.y, tag: 'f2_corner' }),
    Object.freeze({ x: lineUp.x, y: lineUp.y, tag: 'line_up' }),
  ]);
})();

/** Exact compass true heading along 29L (`~298.56°`, THRESHOLD_29L -> DEPARTURE_END_29L). */
export const RUNWAY_29L_TRUE_HDG_DEG = RWY_29L_VEC.headingDeg;

/**
 * Runway 29L heading, degrees true: the owner's CYMJ ground truth (D373, D378; TR-24), the same as the CAP chart's
 * 289°M with 9° East. The photo's thresholds lie on 298.6° true; the routes follow the drawn runway, and this
 * heading sets the PFL circle and High Key's run-in (half a degree apart, about 30 ft at the circle's centre).
 */
export const RUNWAY_29L_HDG_DEG = 298;

/**
 * Magnetic variation at Moose Jaw, degrees East (magnetic = true - this): 
 * the owner's ruling; TR-65). Used only to show the wind in °M; the flying is in true. The runway's true heading (298°) is
 * the owner's ground truth on its own and does not come from this.
 */
export const MAG_VARIATION_DEG_E = 9;

/** A true bearing as magnetic, 1-360 (360, never 0, for north). */
export const trueToMagnetic = (trueDeg) => {
  const m = ((Math.round(trueDeg - MAG_VARIATION_DEG_E) % 360) + 360) % 360;
  return m === 0 ? 360 : m;
};

/** A magnetic bearing as true, 1-360. */
export const magneticToTrue = (magDeg) => {
  const t = ((Math.round(magDeg + MAG_VARIATION_DEG_E) % 360) + 360) % 360;
  return t === 0 ? 360 : t;
};

/** Downwind heading for 29L: the reciprocal of the runway. */
export const DOWNWIND_29L_HDG_DEG = 118;

/**
 * Field elevation, ft MSL: the owner's CYMJ number (D373; TR-24). The manuals
 * say about 1,890 ft.
 */
export const FIELD_ELEV_FT = 1892;

/**
 * Threshold height in the route data, ft MSL: the field's, 1,892 ft (the owner's ruling, card "Move to 1,892"). 1,880 ft until then (D202, D211). The window sits 3° above it at 3/4 NM, 2,131 ft
 * (2,119 ft until then).
 */
export const THRESHOLD_DATA_ELEV_FT = FIELD_ELEV_FT;

/** Pattern height, ft MSL: the owner's ruling (D109; TR-R4). */
export const PATTERN_ALT_FT = 3500;

/**
 * PFL key heights, ft MSL, checked against the SMM (the owner, card 4 Oct
 * 07:01Z): High Key 5,000 (SMM 13.8 para 17), Low Key 3,700 (SMM 13.8 para 17,
 * 4.28 para 71), Final Key about 1,000 ft above the field (SMM 13.9 para 18).
 */
export const PFL_KEY_ALT_FT = Object.freeze({ highKey: 5000, lowKey: 3700, finalKey: 3000 });

/**
 * The PFL circle: 0.5 NM radius (1 NM across), centre 0.5 NM from the 29L
 * threshold, 90° left of the runway heading (208° true), so the circle closes
 * on the centreline at the threshold (the owner's
 * ruling, 4 Oct 07:03Z). True feet since TR-67 (on the stretched map it was
 * only about 0.42 NM over the ground).
 */
export const PFL_CIRCLE_RADIUS_FT = 3038.06;

/**
 * Where (x, y) sits against a runway: `alongFt` from the threshold `th` in the direction (ux, uy), and `acrossFt`
 * either side of the centreline. A unit (ux, uy) gives feet; a caller with a longer vector divides both by its length.
 */
export function runwayFrameFt(x, y, th, ux, uy) {
  const dx = x - th.x, dy = y - th.y;
  return { alongFt: dx * ux + dy * uy, acrossFt: Math.abs(dx * uy - dy * ux) };
}

/**
 * Lined up with a runway: within `maxAcrossFt` of its centreline and tracking within `maxOffDeg` of it. Each caller
 * names its own limits (estimates, listed for the owner in the refactor's unsourced-numbers table).
 */
export function linedUp(acrossFt, offDeg, { maxAcrossFt, maxOffDeg }) {
  return acrossFt < maxAcrossFt && offDeg < maxOffDeg;
}
