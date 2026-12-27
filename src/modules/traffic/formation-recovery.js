// 2-Ship CT-156 Harvard Recovery formations for the Traffic Sim (Phase C Slice 5b, TR-268).
//
// Models coupled 2-ship CT-156 Harvard formations in right echelon (`side = -1`) reusing Turn Sim's shared
// slot geometry (`pairSlot` from `../turn-sim/live/slots.js`) and `pilotAxis` (`../../core/flight-math.js`)
// so Home-screen bundle size remains 363.6 kB (`slots.js` imports only `../../../core/angles.js`).
//
// Manuals & sources:
//  - OHB-Stream: SMM 12.33 pp. 220-221 (initial in echelon -> decouple at break -> 3.0 s trail).
//  - GULAP / GULAP Closed: WFO:S2.406 para 3 & Annex J pp. J-4-J-5 (coupled low approach down 29L -> mid-runway split).
//  - Straight-In Wing Landing: Annex J p. J-6 ("six green"), est. +/-20 ft half-runway offsets inside 29L's 150 ft width,
//    flare alt -> 0 taper, est. ~52 ft aft stagger, parallel rollout exempt from 250 ft clamp until turnS.

import { pairSlot } from '../turn-sim/live/slots.js';
import { pilotAxis } from '../../core/flight-math.js';
import { wrapDeg180 } from '../../core/angles.js';
import { ftpsToKt, ktToFtps, FT_PER_NM } from '../../core/units.js';
import {
  FIELD_ELEV_FT,
  FLARE_FROM_FT,
  RUNWAY_29L_HDG_DEG,
  RUNWAY_WIDTH_FT,
  TAXI_IN_29L,
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  runwayFrameFt,
} from './airfield.js';

export const FORMATION_MODES = Object.freeze([
  'ohb_stream',
  'gulap',
  'gulap_closed',
  'si_wing_landing',
]);

export const FORMATION_MODE_LABELS = Object.freeze({
  ohb_stream: '2-Ship OHB-Stream',
  gulap: '2-Ship GULAP',
  gulap_closed: '2-Ship GULAP Closed',
  si_wing_landing: '2-Ship SI Wing Landing',
});

export const FORMATION_DEFAULT_WEIGHTS = Object.freeze([
  Object.freeze({ mode: 'ohb_stream', weight: 0.50 }),     // est. ~50% overhead stream recovery
  Object.freeze({ mode: 'si_wing_landing', weight: 0.25 }), // est. ~25% straight-in wing landing
  Object.freeze({ mode: 'gulap', weight: 0.125 }),          // est. ~12.5% GULAP normal climb rejoin
  Object.freeze({ mode: 'gulap_closed', weight: 0.125 }),   // est. ~12.5% GULAP to Catch A closed pattern
]);

export const FORMATION_DEFAULTS = Object.freeze({
  side: -1,                 // right echelon (keeps #2 outside RWY 29L left-hand break turn)
  spacingFt: 43,            // echelon slot input (slots.js pairSlot)
  trailSec: 3.0,            // SMM 12.33 pp. 220-221: 3.0 s trail separation after break/split
  splitGraceSec: 18.0,      // est.: protects splitting 2-ship through 3.0 s trail + pull-up/turn until > 1,500 ft opening
  splitClearLatFt: 1500,    // matches HOTSPOT_CLOSE_LAT_FT: resumes solo deconflict once open >= 1,500 ft
  gulapTargetAglFt: 308,    // WFO:S2.406 paras 2-3 (p. 4-4): 2,200 ft MSL (~308 ft AGL, >= 300 ft AGL min)
  gulapMinAglFt: 300,       // WFO:S2.406 para 2 (p. 4-4): minimum 300 ft AGL over runway
  gulapEntry10DmeAltFt: 2400, // WFO:S2.406 para 3.c (p. 4-4): 500 ft AGL (~2,400 ft MSL) at 10 DME
  gulapEntry5DmeAltFt: 2200,  // WFO:S2.406 para 3.c (p. 4-4): 300 ft AGL (~2,200 ft MSL) by 5 DME
  gulapKias: 251,           // The owner's ruling (Lead 90% tq clean -> ~251 KIAS steady at 2,200 ft MSL ISA, t6-performance.js)
  gulapDescentKias: 255,    // est.: clean 90% tq descent speed from 10 DME (2,400 ft) to 5 DME (2,200 ft)
  gulapBreakOffMinDmeNm: 7.0, // WFO:S2.406 Note (p. 4-4): ATC may break off GULAP as late as 7 DME
  gulapClearDmeNm: 5.0,     // WFO:S2.406 para 3.d (p. 4-4): 5 DME clearance gate
  gulapSplitAlongFt: 3625,  // WFO:S2.406 para 3.e (p. 4-4): midfield of 7,250 ft RWY 29L (never before halfway)
  wingLandHalfWidthFt: 22,  // est. (TR-272): +/-22 ft (44 ft C-to-C = 10.6 ft tip clearance) inside 150 ft wide RWY 29L
  wingLandStaggerFt: 16,    // est. (TR-272): ~16 ft rudder-hinge aft stagger on SI wing landing (pending raw SMM 16.9 text)
  wingLandMaxXwindKt: 15,   // CFFTS Ch 8 para 1c (p. 96): Harvard II formation takeoff/landing max 15 kt dry crosswind
  flareTaperStartAglFt: 100, // est. start vertical alt->0 taper below ~100 ft AGL -> 0 at FLARE_FROM_FT
  rejoinKias: 200,          // The owner ruling (TR-272) & SMM 12.24: Lead accelerates to 200 KIAS for post-T&G circuit rejoin
  rejoinBankMinDeg: 30,     // The owner ruling (TR-272) & SMM 12.24: 30-40 deg bank left turning rejoin onto downwind
  rejoinBankMaxDeg: 40,     // The owner ruling (TR-272): upper bank bound for wind-aware circuit rejoin turn
  rejoinBankNomDeg: 35,     // The owner ruling (TR-272): nominal mid-band rejoin bank
  rejoinMinDownwindNm: 1.6, // est. (TR-272): southerly crosswind guard protecting inner circuit downwind
  rejoinWingMinAglFt: 350,  // est. (TR-272): #2 safe climb-out AGL gate before engaging TRJ/SARJ
  rejoinMaxExtendNm: 5.0,   // est. (TR-272): max downwind extension past threshold while #2 completes rejoin/station change
  maxShare: 0.4,
});

/**
 * 15 Wing Moose Jaw tactical flight callsign pool (TR-272; est. until raw WFO Annex I is checked).
 * Each flight operates under one flight callsign (`Argo 41 Flight` -> `Argo 41` / `Argo 42`, WFO S2.304 para 3).
 */
export const FORMATION_CALLSIGN_POOL = Object.freeze([
  Object.freeze({ root: 'Argo', num: 41 }),
  Object.freeze({ root: 'Bandit', num: 11 }),
  Object.freeze({ root: 'Viper', num: 21 }),
  Object.freeze({ root: 'Cobra', num: 31 }),
  Object.freeze({ root: 'Falcon', num: 51 }),
  Object.freeze({ root: 'Hawk', num: 61 }),
  Object.freeze({ root: 'Argo', num: 43 }),
  Object.freeze({ root: 'Bandit', num: 13 }),
  Object.freeze({ root: 'Viper', num: 23 }),
  Object.freeze({ root: 'Cobra', num: 33 }),
]);

/** Allocates the next unused 2-ship tactical flight callsign (`{ leadId, wingId, flightCallsign }`). */
export function allocateFlightCallsigns(inUseFn) {
  for (let i = 0; i < FORMATION_CALLSIGN_POOL.length; i++) {
    const { root, num } = FORMATION_CALLSIGN_POOL[i];
    const leadId = `${root} ${num}`;
    const wingId = `${root} ${num + 1}`;
    if (!inUseFn(leadId) && !inUseFn(wingId)) {
      return { leadId, wingId, flightCallsign: `${leadId} flight` };
    }
  }
  for (let n = 71; n < 999; n += 2) {
    const leadId = `Argo ${n}`;
    const wingId = `Argo ${n + 1}`;
    if (!inUseFn(leadId) && !inUseFn(wingId)) {
      return { leadId, wingId, flightCallsign: `${leadId} flight` };
    }
  }
  return { leadId: 'Argo 991', wingId: 'Argo 992', flightCallsign: 'Argo 991 flight' };
}

/**
 * Builds the canonical straight-in 10 NM extended-centreline GULAP run-in route (`ENT_GULAP`) along RWY 29L
 * (`WFO:S2.406 paras 2-3`, p. 4-4; `AFM7/8` Recovery; the owner's 90% tq clean ruling, TR-271).
 */
export function buildGulapRunInRoute(rwy = null) {
  const th = rwy?.th ?? THRESHOLD_29L;
  const up = rwy?.up ?? DEPARTURE_END_29L;
  const len = rwy?.len ?? Math.hypot(up.x - th.x, up.y - th.y);
  const ux = len > 0 ? (up.x - th.x) / len : Math.sin(RUNWAY_29L_HDG_DEG * Math.PI / 180);
  const uy = len > 0 ? (up.y - th.y) / len : Math.cos(RUNWAY_29L_HDG_DEG * Math.PI / 180);
  const ptAt = (label, alongFt, alt, kt, tag) => Object.freeze({
    label,
    x: th.x + ux * alongFt,
    y: th.y + uy * alongFt,
    alt,
    kt,
    g: 1,
    phase: 'gulap',
    tag,
  });
  return Object.freeze({
    id: 'ENT_GULAP',
    name: 'GULAP Run-In',
    kind: 'entry',
    visible: false,
    color: '#ff9e64',
    attachTo: 'PAT1',
    mergeIndex: 0,
    points: Object.freeze([
      ptAt('10 DME', -10 * FT_PER_NM, FORMATION_DEFAULTS.gulapEntry10DmeAltFt, FORMATION_DEFAULTS.gulapKias, 'gulap_10'),
      ptAt('7 DME', -7 * FT_PER_NM, 2320, FORMATION_DEFAULTS.gulapDescentKias, 'gulap_7'),
      ptAt('5 DME', -5 * FT_PER_NM, FORMATION_DEFAULTS.gulapEntry5DmeAltFt, FORMATION_DEFAULTS.gulapDescentKias, 'gulap_5'),
      ptAt('Threshold', 0, FORMATION_DEFAULTS.gulapEntry5DmeAltFt, FORMATION_DEFAULTS.gulapKias, 'gulap_th'),
      ptAt('Midfield', len * 0.5, FORMATION_DEFAULTS.gulapEntry5DmeAltFt, FORMATION_DEFAULTS.gulapKias, 'gulap_mid'),
      ptAt('Departure End', len, FORMATION_DEFAULTS.gulapEntry5DmeAltFt, FORMATION_DEFAULTS.gulapKias, 'gulap_dep'),
    ]),
  });
}

/** True iff 29L crosswind component exceeds CFFTS Ch 8 para 1c (p. 96) 15 kt dry Harvard II formation wing-landing limit. */
export function isWingLandingXwindExceeded(windFromDeg, windKt, rwyTrackDeg = RUNWAY_29L_HDG_DEG) {
  if (!Number.isFinite(windKt) || windKt <= FORMATION_DEFAULTS.wingLandMaxXwindKt) return false;
  const from = Number.isFinite(windFromDeg) ? windFromDeg : rwyTrackDeg;
  const xwind = Math.abs(windKt * Math.sin(((from - rwyTrackDeg) * Math.PI) / 180));
  return xwind > FORMATION_DEFAULTS.wingLandMaxXwindKt + 1e-6;
}

const WING_AXIS_PD = Object.freeze({
  kp: 3.2,
  kd: 3.4,
  ki: 0,
  iMax: 0,
  deadFt: 0,
  deadFtps: 0,
  hold: false,
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function smoothstep(edge0, edge1, x) {
  if (edge1 === edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Normalizes `formationShare` option (default `0`, clamped `0..0.4`).
 * Keeps solo default runs identical (`0`) unless opt-in formation share is requested.
 */
export function normalizeFormationShare(value) {
  if (value === null || value === undefined || value === false || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(FORMATION_DEFAULTS.maxShare, n) * 10000) / 10000;
}

/** Formats `_form_<pct>` scenarioId suffix when `formationShare > 0`, else empty string. */
export function formationShareIdSuffix(share) {
  const s = normalizeFormationShare(share);
  if (!(s > 0)) return '';
  return `_form_${Math.round(s * 100)}`;
}

/** Picks a deterministic 2-ship recovery mode from `u in [0, 1)` using `FORMATION_DEFAULT_WEIGHTS`. */
export function pickFormationMode(u) {
  const r = Number.isFinite(u) ? ((u % 1) + 1) % 1 : 0;
  let acc = 0;
  for (let i = 0; i < FORMATION_DEFAULT_WEIGHTS.length; i++) {
    acc += FORMATION_DEFAULT_WEIGHTS[i].weight;
    if (r < acc) return FORMATION_DEFAULT_WEIGHTS[i].mode;
  }
  return FORMATION_DEFAULT_WEIGHTS[0].mode;
}

/** True iff `a` and `b` are currently coupled members of the exact same 2-ship flight (`coupled === true`). */
export function isCoupledFlightPair(a, b) {
  if (!a || !b || a === b) return false;
  const fa = a.formation;
  const fb = b.formation;
  return Boolean(
    fa?.coupled && fb?.coupled && fa.flightId && fa.flightId === fb.flightId,
  );
}

/** True iff `a` is an actively coupled #2 wingman (`role === 'wing'` and `coupled === true`). */
export function isCoupledWingman(a) {
  return Boolean(a?.formation?.coupled && a.formation.role === 'wing');
}

/** True iff `a` and `b` are coupled partners rolling out side-by-side from an SI Wing Landing. */
export function isCoupledWingLandingRolloutPair(a, b) {
  return Boolean(
    isCoupledFlightPair(a, b)
    && a.formation?.mode === 'si_wing_landing'
    && a.formation?.wingLandingRollout
    && b.formation?.wingLandingRollout,
  );
}

/** The owner's ruling (12 Dec 2026): the split overlap window ends 3.0 s after the midfield split. */
export const SPLIT_CLOSE_PHYSICS_SEC = 3.0;

/**
 * True iff `a` and `b` are same-flight formation partners actively flying together (coupled, rejoining, station_change,
 * or the first 3.0 s of a midfield split_sequence) and therefore checked with a 3D airframe-overlap guard
 * (< 20 ft horiz AND < 8 ft vert) instead of the solo 35 ft collision sphere (TR-272, TR-284).
 * The split window needs a finite `simTime` (the owner's ruling); without it, or after 3.0 s, the solo sphere applies.
 */
export function isFormationClosePhysicsPair(a, b, simTime = NaN) {
  if (isCoupledFlightPair(a, b)) return true;
  if (!a || !b || a === b) return false;
  const fa = a.formation;
  const fb = b.formation;
  if (!fa?.flightId || fa.flightId !== fb?.flightId) return false;
  if (fa.phase === 'rejoining' || fa.phase === 'station_change'
    || fb.phase === 'rejoining' || fb.phase === 'station_change') {
    return true;
  }
  // The same window when the pair comes apart for any other reason (#2's engine fails 35 ft from Lead): he starts from his
  // place on the wing, so for 3.0 s only a real overlap counts, as after a split.
  const apartAt = Math.max(fa.decoupledAtT ?? -1, fb.decoupledAtT ?? -1);
  if (Number.isFinite(simTime) && apartAt >= 0 && simTime >= apartAt && simTime - apartAt <= SPLIT_CLOSE_PHYSICS_SEC) return true;
  if (fa.phase === 'split_sequence' || fb.phase === 'split_sequence') {
    if (!Number.isFinite(simTime)) return false;
    const splitAt = Number.isFinite(fa.splitAtT) && fa.splitAtT >= 0 ? fa.splitAtT : fb.splitAtT;
    if (!Number.isFinite(splitAt) || splitAt < 0) return false;
    return simTime >= splitAt && (simTime - splitAt) <= SPLIT_CLOSE_PHYSICS_SEC;
  }
  return false;
}

/** After the split grace, how near Lead and #2 may come, now or within `aheadSec`, before they are checked like any other pair (estimates; the briefed trail is about 3 s, 600 ft or more). */
const SPLIT_WATCH = Object.freeze({ latFt: 400, vertFt: 200, aheadSec: 8 });

/** Whether two aircraft of a split flight are, or on their present tracks will be, closer than the split watch allows. */
function splitPairTooClose(a, b) {
  if (![a.x, a.y, b.x, b.y].every(Number.isFinite) || a.onGround || b.onGround || a.ground || b.ground || a.taxi || b.taxi) return false;
  if (Math.abs((a.alt ?? a.z ?? 0) - (b.alt ?? b.z ?? 0)) >= SPLIT_WATCH.vertFt) return false;
  const vel = (p) => {
    const v = p.gsFtps ?? ktToFtps(p.gsKt ?? 0), r = (p.trackDeg ?? p.headingDeg ?? 0) * Math.PI / 180;
    return { x: v * Math.sin(r), y: v * Math.cos(r) };
  };
  const va = vel(a), vb = vel(b);
  const dx = b.x - a.x, dy = b.y - a.y, dvx = vb.x - va.x, dvy = vb.y - va.y;
  const dv2 = dvx * dvx + dvy * dvy;
  const t = dv2 > 1 ? Math.max(0, Math.min(SPLIT_WATCH.aheadSec, -(dx * dvx + dy * dvy) / dv2)) : 0;
  return Math.hypot(dx + dvx * t, dy + dvy * t) < SPLIT_WATCH.latFt;
}

/**
 * True iff `a` and `b` are exempt from self-conflict/self-deconfliction:
 * while coupled, during post-split sequence / grace window, during post-T&G circuit rejoin, or during live Station Change.
 */
export function isFormationProtectedPair(a, b, simTime = NaN) {
  if (isCoupledFlightPair(a, b)) return true;
  if (!a || !b || a === b) return false;
  const fa = a.formation;
  const fb = b.formation;
  if (!fa?.flightId || fa.flightId !== fb?.flightId) return false;
  if (fa.phase === 'rejoining' || fa.phase === 'station_change' || fb.phase === 'rejoining' || fb.phase === 'station_change') {
    return true;
  }
  if (fa.phase === 'split_sequence' || fb.phase === 'split_sequence') {
    const splitAt = Number.isFinite(fa.splitAtT) && fa.splitAtT >= 0 ? fa.splitAtT : fb.splitAtT;
    if (!Number.isFinite(simTime) || !Number.isFinite(splitAt) || simTime - splitAt <= FORMATION_DEFAULTS.splitGraceSec) return true;
    return !splitPairTooClose(a, b); // in trail as briefed: left alone; coming together: checked like any other two
  }
  if (fa.splitCleared || fb.splitCleared) return false;
  const splitAt = Number.isFinite(fa.splitAtT) ? fa.splitAtT : fb.splitAtT;
  if (!Number.isFinite(splitAt) || splitAt < 0) return false;
  if (!Number.isFinite(simTime)) return true;
  return simTime >= splitAt && (simTime - splitAt) <= FORMATION_DEFAULTS.splitGraceSec;
}

/**
 * Computes half-runway lateral offset progress `0..1` and Lead's smooth centerline shift `-20..0 ft` (`est.`)
 * for `si_wing_landing` on short final/flare inside RWY 29L's `150 ft` width (`RUNWAY_WIDTH_FT['29L']`).
 */
export function computeWingLandingBlend(ac, fState, rwy) {
  if (!ac || fState?.mode !== 'si_wing_landing' || fState?.xwindLowApproach || !rwy?.th || !rwy?.up) {
    return { landBlend: 0, leadLatTargetFt: 0, wingLatTargetFt: 0 };
  }
  const side = fState.side === 1 ? 1 : -1;
  const halfOff = Math.min(
    (RUNWAY_WIDTH_FT['29L'] ?? 150) * 0.25,
    Math.abs(fState.wingLatOffFt ?? FORMATION_DEFAULTS.wingLandHalfWidthFt),
  );
  const leadTarget = fState.leadLatOffFt ?? (side === -1 ? -halfOff : halfOff);
  const wingTarget = fState.wingLatOffFt ?? (side === -1 ? halfOff : -halfOff);

  if (ac.landed || ac.taxi || ac.phase === 'rollout' || ac.phase === 'taxi') {
    return { landBlend: 1, leadLatTargetFt: leadTarget, wingLatTargetFt: wingTarget };
  }
  const abortOrClimbing = ac.phase === 'go_around' || ac.phase === 'climb' || ac.phase === 'climb_out'
    || ac.phase === 'break' || ac.phase === 'crosswind' || ac.phase === 'downwind' || ac.phase === 'outer_downwind';
  if (abortOrClimbing) {
    return { landBlend: 0, leadLatTargetFt: 0, wingLatTargetFt: 0 };
  }
  const ux = (rwy.up.x - rwy.th.x) / rwy.len;
  const uy = (rwy.up.y - rwy.th.y) / rwy.len;
  const frame = runwayFrameFt(ac.x ?? 0, ac.y ?? 0, rwy.th, ux, uy);
  const rwyTrack = ((Math.atan2(ux, uy) * 180 / Math.PI) % 360 + 360) % 360;
  const hdgOff = Math.abs(wrapDeg180((ac.trackDeg ?? ac.headingDeg ?? rwyTrack) - rwyTrack));
  const alignedFinal = Math.abs(frame.acrossFt) < 1200 && hdgOff < 35;
  if ((!alignedFinal && ac.phase !== 'final') || frame.alongFt > rwy.len) {
    return { landBlend: 0, leadLatTargetFt: 0, wingLatTargetFt: 0 };
  }
  // Smoothly acquire half-runway offset from 1 NM (-6076 ft) -> 0.25 NM (-1519 ft) short final.
  const landBlend = frame.alongFt >= -1519 ? 1 : smoothstep(-FT_PER_NM, -1519, frame.alongFt);
  return {
    landBlend,
    leadLatTargetFt: leadTarget * landBlend,
    wingLatTargetFt: wingTarget * landBlend,
  };
}

/** Builds a parallel runway taxi-in route shifted laterally at threshold turn_off while sharing taxiways past 29L. */
export function buildWingLandingTaxiRoute(rwy, latOffsetFt = 0) {
  if (!rwy?.th || !rwy?.up || !(rwy.len > 0) || !latOffsetFt) return TAXI_IN_29L;
  const ux = (rwy.up.x - rwy.th.x) / rwy.len;
  const uy = (rwy.up.y - rwy.th.y) / rwy.len;
  const nx = uy; // right normal (+ toward 29R)
  const ny = -ux;
  const p0 = TAXI_IN_29L[0];
  return [
    { ...p0, x: p0.x + nx * latOffsetFt, y: p0.y + ny * latOffsetFt },
    ...TAXI_IN_29L.slice(1),
  ];
}

/**
 * Computes #2 wingman's smooth world pose from Lead using Turn Sim's `pairSlot('echelon', side, spacingFt)`
 * and shared `pilotAxis` damping (`src/core/flight-math.js`). Updates flat tracking state on `fState` cleanly
 * when `mutateState = true` (or via returned `nextState` when pure).
 */
export function computeWingPose(lead, fState, rwy = null, dt = 0.05, { snap = false } = {}) {
  const side = fState?.side === 1 ? 1 : -1;
  const spacingFt = fState?.spacingFt ?? FORMATION_DEFAULTS.spacingFt;
  const slot = pairSlot('echelon', side, spacingFt);

  const leadAlt = Number.isFinite(lead?.alt) ? lead.alt : FIELD_ELEV_FT;
  const leadAgl = Math.max(0, leadAlt - FIELD_ELEV_FT);
  const mode = fState?.mode ?? 'ohb_stream';

  let targetFwd = slot.fwd;
  let targetLeft = slot.left;
  let targetAlt = slot.alt;

  let wingLandBlend = 0;
  let wingDecrabBlend = 0;
  if (mode === 'si_wing_landing' && !fState?.xwindLowApproach) {
    const { landBlend, leadLatTargetFt, wingLatTargetFt } = computeWingLandingBlend(lead, fState, rwy);
    wingLandBlend = landBlend;
    const staggerFt = Math.abs(fState?.staggerFt ?? FORMATION_DEFAULTS.wingLandStaggerFt);
    targetFwd = slot.fwd + (-staggerFt - slot.fwd) * landBlend;
    // Relative left offset in Lead's body frame equals -(wingLatTarget - leadLatTarget) on aligned final.
    const desiredRelLeft = -(wingLatTargetFt - leadLatTargetFt);
    targetLeft = slot.left + (desiredRelLeft - slot.left) * landBlend;
    // Taper vertical step-down (-3 ft -> 0 ft) smoothly below ~100 ft AGL -> FLARE_FROM_FT / touchdown.
    const isGround = Boolean(lead?.landed || lead?.taxi || lead?.phase === 'rollout' || lead?.phase === 'taxi');
    const altFrac = isGround
      ? 0
      : (landBlend > 0 ? smoothstep(FLARE_FROM_FT, FORMATION_DEFAULTS.flareTaperStartAglFt, leadAgl) : 1);
    targetAlt = slot.alt * altFrac;
    wingDecrabBlend = isGround ? 1 : (landBlend > 0.5 ? (1 - smoothstep(2, 55, leadAgl)) : 0);
  }

  let curFwd = Number.isFinite(fState?.curFwdFt) ? fState.curFwdFt : targetFwd;
  let curLeft = Number.isFinite(fState?.curLeftFt) ? fState.curLeftFt : targetLeft;
  let curAlt = Number.isFinite(fState?.curAltFt) ? fState.curAltFt : targetAlt;
  let velFwd = Number.isFinite(fState?.velFwdFtps) ? fState.velFwdFtps : 0;
  let velLeft = Number.isFinite(fState?.velLeftFtps) ? fState.velLeftFtps : 0;
  let velAlt = Number.isFinite(fState?.velAltFtps) ? fState.velAltFtps : 0;
  let fwdI = Number.isFinite(fState?.fwdI) ? fState.fwdI : 0;
  let latI = Number.isFinite(fState?.latI) ? fState.latI : 0;
  let altI = Number.isFinite(fState?.altI) ? fState.altI : 0;

  if (snap || !(dt > 0)) {
    curFwd = targetFwd;
    curLeft = targetLeft;
    curAlt = targetAlt;
    velFwd = 0;
    velLeft = 0;
    velAlt = 0;
    fwdI = 0;
    latI = 0;
    altI = 0;
  } else {
    const axFwd = pilotAxis({ i: fwdI }, curFwd - targetFwd, velFwd, dt, WING_AXIS_PD);
    const axLat = pilotAxis({ i: latI }, curLeft - targetLeft, velLeft, dt, WING_AXIS_PD);
    const axAlt = pilotAxis({ i: altI }, curAlt - targetAlt, velAlt, dt, WING_AXIS_PD);
    velFwd = clamp(velFwd + clamp(axFwd.out, -45, 45) * dt, -60, 60);
    velLeft = clamp(velLeft + clamp(axLat.out, -45, 45) * dt, -60, 60);
    velAlt = clamp(velAlt + clamp(axAlt.out, -25, 25) * dt, -25, 25);
    curFwd += velFwd * dt;
    curLeft += velLeft * dt;
    curAlt += velAlt * dt;
    fwdI = axFwd.mem.i;
    latI = axLat.mem.i;
    altI = axAlt.mem.i;
  }

  const hdgDeg = Number.isFinite(lead?.headingDeg) ? lead.headingDeg : (lead?.trackDeg ?? 298.6);
  const trkDeg = Number.isFinite(lead?.trackDeg) ? lead.trackDeg : hdgDeg;
  const rad = (hdgDeg * Math.PI) / 180;
  let fx = Math.sin(rad);
  let fy = Math.cos(rad);
  let lx = -Math.cos(rad);
  let ly = Math.sin(rad);
  let wingHdgDeg = hdgDeg;
  let wingTrkDeg = trkDeg;

  if (mode === 'si_wing_landing' && wingDecrabBlend > 0 && rwy?.th && rwy?.up && rwy.len > 0) {
    const rwyUx = (rwy.up.x - rwy.th.x) / rwy.len;
    const rwyUy = (rwy.up.y - rwy.th.y) / rwy.len;
    const rwyLx = -rwyUy;
    const rwyLy = rwyUx;
    const bx = fx + (rwyUx - fx) * wingDecrabBlend;
    const by = fy + (rwyUy - fy) * wingDecrabBlend;
    const bLen = Math.hypot(bx, by) || 1;
    fx = bx / bLen;
    fy = by / bLen;
    const lbx = lx + (rwyLx - lx) * wingDecrabBlend;
    const lby = ly + (rwyLy - ly) * wingDecrabBlend;
    const lLen = Math.hypot(lbx, lby) || 1;
    lx = lbx / lLen;
    ly = lby / lLen;
    const rwyTrackDeg = ((Math.atan2(rwyUx, rwyUy) * 180 / Math.PI) % 360 + 360) % 360;
    wingHdgDeg = ((hdgDeg + wrapDeg180(rwyTrackDeg - hdgDeg) * wingDecrabBlend) % 360 + 360) % 360;
    wingTrkDeg = ((trkDeg + wrapDeg180(rwyTrackDeg - trkDeg) * wingDecrabBlend) % 360 + 360) % 360;
  }

  const x = (lead?.x ?? 0) + fx * curFwd + lx * curLeft;
  const y = (lead?.y ?? 0) + fy * curFwd + ly * curLeft;

  let alt = leadAlt + curAlt;
  if (mode === 'si_wing_landing') {
    if (lead?.landed || lead?.taxi || leadAgl <= 0.5) alt = FIELD_ELEV_FT;
    else alt = Math.max(FIELD_ELEV_FT, alt);
  } else if (mode === 'gulap' || mode === 'gulap_closed') {
    let overRwy = false;
    if (rwy?.th && rwy?.up && rwy.len > 0) {
      const ux = (rwy.up.x - rwy.th.x) / rwy.len;
      const uy = (rwy.up.y - rwy.th.y) / rwy.len;
      const frame = runwayFrameFt(x, y, rwy.th, ux, uy);
      overRwy = frame.alongFt >= -1500 && frame.alongFt <= rwy.len + 1500;
    }
    const floorAlt = overRwy ? (FIELD_ELEV_FT + FORMATION_DEFAULTS.gulapMinAglFt) : (FIELD_ELEV_FT + 50);
    alt = Math.max(floorAlt, alt);
  } else {
    alt = Math.max(FIELD_ELEV_FT + 50, alt);
  }

  const leadGsKt = Number.isFinite(lead?.gsKt) ? lead.gsKt : (lead?.iasKt ?? 120);
  const leadIasKt = Number.isFinite(lead?.iasKt) ? lead.iasKt : leadGsKt;
  const gsKt = Math.max(20, leadGsKt + ftpsToKt(velFwd * 0.25));
  const iasKt = Math.max(20, leadIasKt + ftpsToKt(velFwd * 0.25));

  return {
    x,
    y,
    alt,
    headingDeg: wingHdgDeg,
    trackDeg: wingTrkDeg,
    bankDeg: Number.isFinite(lead?.bankDeg) ? lead.bankDeg * (1 - wingDecrabBlend) : 0,
    pitchDeg: Number.isFinite(lead?.pitchDeg) ? lead.pitchDeg : null,
    climbFtps: (Number.isFinite(lead?.climbFtps) ? lead.climbFtps : 0) + velAlt,
    crabDeg: mode === 'si_wing_landing' && wingDecrabBlend > 0
      ? wrapDeg180(wingHdgDeg - wingTrkDeg)
      : (Number.isFinite(lead?.crabDeg) ? lead.crabDeg : wrapDeg180(hdgDeg - trkDeg)),
    iasKt,
    gsKt,
    groundSpeedKt: gsKt,
    phase: lead?.phase ?? 'initial',
    config: lead?.config,
    tag: lead?.tag,
    slotState: {
      curFwdFt: curFwd,
      curLeftFt: curLeft,
      curAltFt: curAlt,
      velFwdFtps: velFwd,
      velLeftFtps: velLeft,
      velAltFtps: velAlt,
      fwdI,
      latI,
      altI,
    },
  };
}

/**
 * Returns formattedAnnex-J-safe DME / formation status summary if needed by UI helpers.
 */
export function formationPairDistanceNm(a, b) {
  if (!a || !b || !Number.isFinite(a.x) || !Number.isFinite(b.x)) return NaN;
  return Math.hypot(a.x - b.x, a.y - b.y) / FT_PER_NM;
}

export function formationSplitTrailDistanceFt(wing, fallbackGsKt = 120, sec = FORMATION_DEFAULTS.trailSec) {
  return ktToFtps(wing?.gsKt ?? wing?.iasKt ?? fallbackGsKt) * sec;
}
