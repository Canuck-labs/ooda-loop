// Verbatim CYMJ Outer Runway 29L CH 3 (310.8 MHz) Annex J radio phraseology & pure helpers (TR-263).
// Anchored to WFO AL 6.2 (WFO:S2.401 pp. 49-51, WFO:S2.402 p. 51, WFO:S2.403 p. 51, Annex J pp. J-2-J-9).
// Pure leaf module: imports ONLY core/angles, core/units, and traffic/airfield (0 DOM, 0 Three, 0 circular imports).
import { wrapDeg360, wrapDeg180, compassDegFromVector } from '../../core/angles.js';
import { FT_PER_NM, ktToFtps } from '../../core/units.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, RUNWAY_29L_HDG_DEG, FIELD_ELEV_FT, runwayFrameFt } from './airfield.js';
import { isCoupledWingman } from './formation-recovery.js';

/** CYMJ outer runway 29L primary VHF/UHF Tower frequency, MHz (WFO:S2.401 para 2). */
export const CH3_FREQ_MHZ = '310.8';

/** Push-to-talk unkey gap between sequential parts of an exchange, s (est.). */
export const PTT_GAP_SEC = 0.4;

/** Published Initial call outer gate, NM from RWY 29L threshold (WFO AL 6.2 Annex C pp. C-1-C-2, PDF pp. 83-84; SMM 4.17 para 38; TR-270). */
export const INITIAL_CALL_OUTER_NM = 2.2;

/** Maximum distance past 29L departure end before Tower issues "unable rejoin" on blocked closed request, ft (est.). */
export const CLOSED_UNABLE_PAST_DEP_FT = 1.5 * FT_PER_NM;

/** Priority tiers for single-channel half-duplex CH 3 radio queue (TR-264). */
export const RADIO_PRIORITY = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
});

/** Simultaneous pilot keying contention window on CH 3, s (TR-264, est.). */
export const VHF_CONTENTION_WINDOW_SEC = 0.35;

/** Stepped-on garble carrier occupancy on CH 3, s (TR-264, est.). */
export const VHF_STEPPED_ON_GARBLE_SEC = 1.5;

/** Minimum deterministic retry backoff after stepped-on garble, s (TR-264, est.). */
export const VHF_BACKOFF_MIN_SEC = 1.0;

/** Maximum deterministic retry backoff after stepped-on garble, s (TR-264, est.). */
export const VHF_BACKOFF_MAX_SEC = 2.5;

/** Lead distance before the Break point triggering an unsequenced Initial fly-through, ft (TR-264, est.). */
export const VHF_UNSEQ_BREAK_LEAD_FT = 200;

/** Gate distance before RWY 29L threshold triggering mandatory go-around if non-PFL final is uncleared, ft (TR-264, est.). */
export const VHF_UNCLEARED_FINAL_GA_FT = 1500;

/** Max age in queue before an unstarted P1/P2/P3 call is dropped as stale, s (TR-264, est.). */
export const VHF_QUEUE_STALE_TTL_SEC = 45;

/** Max age in queue before an unstarted P0 advisory/call is dropped as stale, s (TR-264, est.). */
export const VHF_QUEUE_URGENT_TTL_SEC = 20;

const RWY_VEC_X = DEPARTURE_END_29L.x - THRESHOLD_29L.x;
const RWY_VEC_Y = DEPARTURE_END_29L.y - THRESHOLD_29L.y;
const RWY_LEN_FT = Math.hypot(RWY_VEC_X, RWY_VEC_Y);
const RWY_UX = RWY_LEN_FT > 0 ? RWY_VEC_X / RWY_LEN_FT : Math.sin(RUNWAY_29L_HDG_DEG * Math.PI / 180);
const RWY_UY = RWY_LEN_FT > 0 ? RWY_VEC_Y / RWY_LEN_FT : Math.cos(RUNWAY_29L_HDG_DEG * Math.PI / 180);

const QUADRANTS = Object.freeze([
  'north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest',
]);

/** Word-count scaled transmission airtime snapped to 0.05 s steps in [1.5, 4.5] s (est.). */
export function txDurationSec(text) {
  const s = String(text ?? '').trim();
  const words = s ? s.split(/\s+/).length : 0;
  return Math.round(Math.max(1.5, Math.min(4.5, 1.2 + words * 0.24)) * 20) / 20;
}

/** Formats magnetic wind into Annex J phraseology: "winds calm" (< 2 kt) or "winds DDD at KK". */
export function formatWindsPhrase(windFromMagDeg, windKt) {
  if (!Number.isFinite(windKt) || windKt < 2) return 'winds calm';
  const rawDeg = Number.isFinite(windFromMagDeg) ? wrapDeg360(windFromMagDeg) : 360;
  const rounded = Math.round(rawDeg / 10) * 10;
  const dir = ((rounded % 360) + 360) % 360 || 360;
  return `winds ${String(dir).padStart(3, '0')} at ${Math.round(windKt)}`;
}

/** 8-point compass quadrant from displacement vector (dx east, dy north). */
export function quadrantFromVector(dx, dy) {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return 'south';
  const deg = compassDegFromVector(dx, dy);
  const idx = Math.floor(((deg + 22.5) % 360) / 45);
  return QUADRANTS[idx] ?? 'south';
}

/** Slant/horizontal range from RWY 29L threshold in nautical miles. */
export function dmeFromThresholdNm(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
  return Math.hypot(x - THRESHOLD_29L.x, y - THRESHOLD_29L.y) / FT_PER_NM;
}

/** Short spoken traffic location descriptor for Tower point-outs and sequencing. */
export function locationDescriptor(a) {
  if (!a) return 'in the pattern';
  const flownId = a.flown?.route?.id ?? null;
  if (flownId === 'FLY_THROUGH_FLOWN') return 'flying through';
  switch (a.phase) {
    case 'initial': return 'on initial';
    case 'break': return 'in the break';
    case 'downwind': return 'on downwind';
    case 'outer_downwind': return 'outer downwind';
    case 'crosswind': return 'on crosswind';
    case 'final_turn': return 'turning final';
    case 'final': return 'on final';
    case 'straight_in': return 'on straight-in';
    case 'gulap': return 'on GULAP';
    case 'climb':
    case 'climb_out':
    case 'touch_and_go':
      return 'on climb-out';
    case 'go_around': return 'going around';
    case 'closed_pattern': return 'closed pattern';
    case 'breakout':
    case 'rejoin':
      return 'in the rejoin';
    case 'pfl': return 'on PFL';
    default: return 'in the pattern';
  }
}

function makePart(role, speaker, kind, text, priority) {
  return Object.freeze({ role, speaker, kind, text, priority });
}

function buildExchange(parts, proceduresOnly = false) {
  if (proceduresOnly) {
    const first = parts[0];
    if (first && first.role === 'pilot') {
      return { parts: [first], isTowerExchange: false };
    }
    return { parts: [], isTowerExchange: false };
  }
  return {
    parts,
    isTowerExchange: parts.some((p) => p.role === 'tower'),
  };
}

function resolveLandingClearanceReply({
  id,
  intent = 'touch_and_go',
  lowApproach = false,
  clearance = 'normal',
  gearPhrase = 'three green',
  trafficReason = null,
  windFromMagDeg,
  windKt,
}) {
  const winds = formatWindsPhrase(windFromMagDeg, windKt);
  const actionWord = intent === 'full_stop' ? 'stop left' : 'go left';
  const gear = gearPhrase || 'three green';
  const reasonSuffix = trafficReason ? `, ${trafficReason}` : '';
  let towerText;
  let readbackSuffix;
  let singleReadbackSuffix;
  let towerPriority = RADIO_PRIORITY.P1;
  if (clearance === 'move_over') {
    towerText = `${id}, cleared low approach between the runways RWY 29L, move over now, check gear, ${winds}${reasonSuffix}`;
    readbackSuffix = `${gear}, low approach between the runways`;
    singleReadbackSuffix = 'three green, low approach between the runways';
    towerPriority = RADIO_PRIORITY.P0;
  } else if (clearance === 'left_of_left') {
    towerText = `${id}, cleared low approach left of left RWY 29L, check gear, ${winds}${reasonSuffix}`;
    readbackSuffix = `${gear}, low approach left of left`;
    singleReadbackSuffix = 'three green, low approach left of left';
    towerPriority = RADIO_PRIORITY.P0;
  } else if (clearance === 'low_approach') {
    towerText = `${id}, cleared low approach only RWY 29L, check gear, ${winds}, stop on`;
    readbackSuffix = `${gear}, low approach`;
    singleReadbackSuffix = 'three green, low approach';
  } else if (clearance === 'planned_low_approach' || (lowApproach && clearance === 'normal')) {
    towerText = `${id}, cleared low approach RWY 29L, check gear, ${winds}${reasonSuffix}`;
    readbackSuffix = `${gear}, low approach`;
    singleReadbackSuffix = 'three green, low approach';
  } else if (clearance === 'stop_on') {
    // SMM 4.28 para 77 (p. 73): "continue with the gear" -> "continuing three/six green" (the owner's ruling, TR-271).
    towerText = `${id}, continue with the gear, stop on`;
    readbackSuffix = `continuing ${gear}`;
    singleReadbackSuffix = 'continuing three green';
  } else if (clearance === 'busy' || clearance === 'continue') {
    towerText = `${id}, continue with the gear, traffic on runway`;
    readbackSuffix = `continuing ${gear}`;
    singleReadbackSuffix = 'continuing three green';
  } else {
    towerText = `${id}, ${actionWord}, check gear, ${winds}`;
    readbackSuffix = gear;
    singleReadbackSuffix = 'three green';
  }
  return {
    towerText,
    readbackText: `${id}, ${readbackSuffix}`,
    singleReadbackSuffix,
    towerPriority,
  };
}

function buildLandingReadbackParts(id, readbackText, singleReadbackSuffix, leadReadbackId = null, wingReadbackId = null) {
  if (leadReadbackId && wingReadbackId) {
    // WFO Annex J 1.f Ex 2 / 1.g Ex 2: single flight 90-deg clearance, individual Lead then #2 readbacks.
    return [
      makePart('pilot', leadReadbackId, 'pilot_landing_readback', `${leadReadbackId}, ${singleReadbackSuffix}`, RADIO_PRIORITY.P3),
      makePart('pilot', wingReadbackId, 'pilot_landing_readback', `${wingReadbackId}, ${singleReadbackSuffix}`, RADIO_PRIORITY.P3),
    ];
  }
  return [makePart('pilot', id, 'pilot_landing_readback', readbackText, RADIO_PRIORITY.P3)];
}

function formatLandingClearanceParts({
  id,
  pilotKind,
  pilotText,
  intent = 'touch_and_go',
  lowApproach = false,
  clearance = 'normal',
  gearPhrase = 'three green',
  trafficReason = null,
  leadReadbackId = null,
  wingReadbackId = null,
  windFromMagDeg,
  windKt,
  proceduresOnly = false,
}) {
  const { towerText, readbackText, singleReadbackSuffix, towerPriority } = resolveLandingClearanceReply({
    id,
    intent,
    lowApproach,
    clearance,
    gearPhrase,
    trafficReason,
    windFromMagDeg,
    windKt,
  });
  return buildExchange([
    makePart('pilot', id, pilotKind, pilotText, RADIO_PRIORITY.P1),
    makePart('tower', 'TOWER', 'tower_landing_clearance', towerText, towerPriority),
    ...buildLandingReadbackParts(id, readbackText, singleReadbackSuffix, leadReadbackId, wingReadbackId),
  ], proceduresOnly);
}

/** Tower follow-up landing clearance when 29L clears after "continue with the gear" (TR-264, TR-270, TR-271). */
export function formatLandingClearanceFollowupExchange({
  id,
  intent = 'touch_and_go',
  lowApproach = false,
  clearance = 'normal',
  gearPhrase = 'three green',
  trafficReason = null,
  leadReadbackId = null,
  wingReadbackId = null,
  windFromMagDeg,
  windKt,
  proceduresOnly = false,
}) {
  const { towerText, readbackText, singleReadbackSuffix, towerPriority } = resolveLandingClearanceReply({
    id,
    intent,
    lowApproach,
    clearance,
    gearPhrase,
    trafficReason,
    windFromMagDeg,
    windKt,
  });
  return buildExchange([
    makePart('tower', 'TOWER', 'tower_landing_clearance', towerText, towerPriority),
    ...buildLandingReadbackParts(id, readbackText, singleReadbackSuffix, leadReadbackId, wingReadbackId),
  ], proceduresOnly);
}

/** Annex J 1.b (p. J-2) takeoff clearance exchange (ready for Phase C Slice 4a wiring). */
export function formatTakeoffExchange({ id, windFromMagDeg, windKt, cleared = true, proceduresOnly = false }) {
  const winds = formatWindsPhrase(windFromMagDeg, windKt);
  const towerText = cleared
    ? `${id}, ${winds}, cleared take-off RWY 29L`
    : `${id}, line up and wait RWY 29L`;
  const readbackText = cleared
    ? `${id}, cleared take-off RWY 29L`
    : `${id}, line up and wait RWY 29L`;
  return buildExchange([
    makePart('pilot', id, 'pilot_takeoff_ready', `Tower, ${id}, at Alpha, ready for departure RWY 29L`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_takeoff_clearance', towerText, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_takeoff_readback', readbackText, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.e (p. J-3) & WFO:S2.304 para 3 control zone entry exchange. */
export function formatZoneEntryExchange({ id, distNm, quad, type = 'overhead break', formationCount = 1, proceduresOnly = false }) {
  const isSi = type === 'straight-in';
  const typePhrase = isSi ? 'straight-in' : 'overhead break';
  const callPt = isSi ? 'left base' : 'initial';
  const distVal = Number.isFinite(distNm) ? Math.max(1, Math.round(distNm)) : 10;
  const quadWord = quad || 'south';
  const formPhrase = formationCount >= 2 ? `formation of ${formationCount === 2 ? 'two' : Math.round(formationCount)}, ` : '';
  return buildExchange([
    makePart('pilot', id, 'pilot_zone_entry', `Tower, ${id}, ${formPhrase}${distVal} ${quadWord}, information Bravo, ${typePhrase}`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_zone_entry', `${id}, call ${callPt} RWY 29L, altimeter 2992`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_zone_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.f.(1)-(3) (pp. J-3-J-4) initial call and Tower sequencing. */
export function formatInitialExchange({ id, fullStop = false, sequence = 1, trafficLoc = null, proceduresOnly = false }) {
  const seq = Math.max(1, Math.round(sequence || 1));
  const traffic = trafficLoc ? `, ${trafficLoc}` : '';
  return buildExchange([
    makePart('pilot', id, 'pilot_initial', `${id}, initial left${fullStop ? ' stop' : ''}`, RADIO_PRIORITY.P1),
    makePart('tower', 'TOWER', 'tower_initial_seq', `${id}, number ${seq}${traffic}`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_initial_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.f.(4)-(6) (p. J-4) & 1.f Ex 2 90° final-turn gear/clearance exchange (supports single flight call + individual Lead/#2 readbacks). */
export function formatFinalTurn90Exchange({
  id,
  intent = 'touch_and_go',
  lowApproach = false,
  clearance = 'normal',
  gearPhrase = 'three green',
  trafficReason = null,
  leadReadbackId = null,
  wingReadbackId = null,
  windFromMagDeg,
  windKt,
  proceduresOnly = false,
}) {
  const isLow = lowApproach || clearance === 'low_approach' || clearance === 'planned_low_approach' || clearance === 'move_over' || clearance === 'left_of_left';
  const actionWord = intent === 'full_stop' ? 'stop left' : 'go left';
  const pilotText = isLow ? `${id}, ${gearPhrase}, low approach` : `${id}, ${gearPhrase}, ${actionWord}`;
  return formatLandingClearanceParts({
    id,
    pilotKind: 'pilot_perch',
    pilotText,
    intent,
    lowApproach: isLow,
    clearance,
    gearPhrase,
    trafficReason,
    leadReadbackId,
    wingReadbackId,
    windFromMagDeg,
    windKt,
    proceduresOnly,
  });
}

/** Annex J 1.g.(1)-(3) (p. J-5), 1.g Ex 2 ("in sequence") & 1.l.(1)-(2) (p. J-9) closed pattern / Catch A Tower gate exchange. */
export function formatClosedExchange({ id, decision = 'cleared', toHighKey = false, inSequence = false, proceduresOnly = false }) {
  const seqSuffix = inSequence ? ' in sequence' : '';
  const pilotSuffix = toHighKey ? ' to high key' : '';
  const towerSuffix = toHighKey ? ', call high key' : '';
  const pilotCall = makePart('pilot', id, 'pilot_closed', `${id}, closed left${seqSuffix}${pilotSuffix}`, RADIO_PRIORITY.P1);
  if (decision === 'extend') {
    return buildExchange([
      pilotCall,
      makePart('tower', 'TOWER', 'tower_closed_extend', `${id}, extend`, RADIO_PRIORITY.P1),
      makePart('pilot', id, 'pilot_closed_readback', `${id}, extend`, RADIO_PRIORITY.P3),
    ], proceduresOnly);
  }
  if (decision === 'cleared_after_extend') {
    return buildExchange([
      makePart('tower', 'TOWER', 'tower_closed_cleared', `${id}, cleared left${towerSuffix}`, RADIO_PRIORITY.P1),
      makePart('pilot', id, 'pilot_closed_readback', `${id}`, RADIO_PRIORITY.P3),
    ], proceduresOnly);
  }
  if (decision === 'unable') {
    return buildExchange([
      makePart('tower', 'TOWER', 'tower_closed_unable', `${id}, unable rejoin`, RADIO_PRIORITY.P1),
      makePart('pilot', id, 'pilot_closed_readback', `${id}`, RADIO_PRIORITY.P3),
    ], proceduresOnly);
  }
  return buildExchange([
    pilotCall,
    makePart('tower', 'TOWER', 'tower_closed_cleared', `${id}, cleared left${towerSuffix}`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_closed_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.g.(4) (p. J-5) closed-pattern mid-runway downwind report. */
export function formatClosedDownwindExchange({ id, fullStop = false, sequence = 1, trafficLoc = null, proceduresOnly = false }) {
  const seq = Math.max(1, Math.round(sequence || 1));
  const traffic = trafficLoc ? `, ${trafficLoc}` : '';
  return buildExchange([
    makePart('pilot', id, 'pilot_downwind', `${id}, downwind${fullStop ? ' stop' : ''}`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_downwind_seq', `${id}, number ${seq}${traffic}`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_downwind_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.h.(1)-(3) (p. J-6) & 1.i (p. J-7) straight-in base / downwind request and Grob SI refusal/approval. */
export function formatStraightInBaseExchange({ id, fullStop = false, approved = true, fromDownwind = false, proceduresOnly = false }) {
  const towerText = approved
    ? `${id}, call final`
    : `${id}, negative straight-in, traffic on final`;
  const pilotCall = fromDownwind
    ? `${id}, downwind, straight-in${fullStop ? ' stop' : ''}`
    : `${id}, left base, straight-in${fullStop ? ' stop' : ''}`;
  return buildExchange([
    makePart('pilot', id, 'pilot_straight_in', pilotCall, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', approved ? 'tower_si_base' : 'tower_si_refused', towerText, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_si_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.h.(4) (p. J-6) straight-in 3 DME final gear/clearance call. Supports `"six green"` for coupled 2-ship SI wing landing. */
export function formatStraightIn3DmeExchange({
  id,
  intent = 'touch_and_go',
  lowApproach = false,
  clearance = 'normal',
  gearPhrase = 'three green',
  trafficReason = null,
  windFromMagDeg,
  windKt,
  proceduresOnly = false,
}) {
  const isLow = lowApproach || clearance === 'low_approach' || clearance === 'move_over' || clearance === 'left_of_left';
  const actionWord = intent === 'full_stop' ? 'stop left' : 'go left';
  const pilotText = isLow ? `${id}, final, ${gearPhrase}, low approach` : `${id}, final, ${gearPhrase}, ${actionWord}`;
  return formatLandingClearanceParts({
    id,
    pilotKind: 'pilot_final',
    pilotText,
    intent,
    lowApproach: isLow,
    clearance,
    gearPhrase,
    trafficReason,
    windFromMagDeg,
    windKt,
    proceduresOnly,
  });
}

/** WFO:S2.406 paras 1-2 & AFM7/8: 2-ship high-speed clean GULAP 10 DME initial contact. */
export function formatGulap10DmeExchange({ id, closed = false, distNm = 10, proceduresOnly = false }) {
  const d = Number.isFinite(distNm) ? Math.max(5, Math.round(distNm)) : 10;
  return buildExchange([
    makePart('pilot', id, 'pilot_gulap_10dme', `Tower, ${id}, formation of two, ${d} miles, GULAP${closed ? ' closed' : ''}`, RADIO_PRIORITY.P1),
    makePart('tower', 'TOWER', 'tower_gulap_10dme', `${id}, call 5 miles RWY 29L, altimeter 2992`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_gulap_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** WFO:S2.406 para 3 / WFO:S2.403: 10->7 DME Tower break-off to overhead break when a PFL is active inside High Key. */
export function formatGulapBreakOffExchange({ id, reason = 'PFL traffic', proceduresOnly = false }) {
  return buildExchange([
    makePart('tower', 'TOWER', 'tower_gulap_breakoff', `${id}, break off GULAP for ${reason}, proceed overhead break RWY 29L`, RADIO_PRIORITY.P0),
    makePart('pilot', id, 'pilot_gulap_readback', `${id}, breaking off for overhead break`, RADIO_PRIORITY.P0),
  ], proceduresOnly);
}

/** WFO:S2.406 paras 3-4: 2-ship high-speed clean GULAP 5 DME clearance (centerline or offset if short-final/runway conflicts). */
export function formatGulap5DmeExchange({
  id,
  closed = false,
  clearance = 'centerline',
  trafficReason = null,
  windFromMagDeg,
  windKt,
  proceduresOnly = false,
}) {
  const winds = formatWindsPhrase(windFromMagDeg, windKt);
  const reasonSuffix = trafficReason ? `, ${trafficReason}` : '';
  let towerText;
  let readbackText;
  let towerPriority = RADIO_PRIORITY.P1;
  if (clearance === 'move_over') {
    towerText = `${id}, cleared GULAP between the runways RWY 29L, ${winds}${reasonSuffix}`;
    readbackText = `${id}, GULAP between the runways`;
    towerPriority = RADIO_PRIORITY.P0;
  } else if (clearance === 'left_of_left') {
    towerText = `${id}, cleared GULAP left of left RWY 29L, ${winds}${reasonSuffix}`;
    readbackText = `${id}, GULAP left of left`;
    towerPriority = RADIO_PRIORITY.P0;
  } else {
    towerText = `${id}, cleared GULAP${closed ? ' closed' : ''} RWY 29L, ${winds}`;
    readbackText = `${id}, cleared GULAP${closed ? ' closed' : ''}`;
  }
  return buildExchange([
    makePart('pilot', id, 'pilot_gulap_5dme', `${id}, 5 miles, GULAP${closed ? ' closed' : ''}`, RADIO_PRIORITY.P1),
    makePart('tower', 'TOWER', 'tower_gulap_clearance', towerText, towerPriority),
    makePart('pilot', id, 'pilot_gulap_readback', readbackText, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** WFO:S2.406 para 4: OHB Initial call when a cleared GULAP Closed flight holds midfield zoom priority -> fly through. */
export function formatInitialGulapFlyThroughExchange({ id, fullStop = false, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_initial', `${id}, initial left${fullStop ? ' stop' : ''}`, RADIO_PRIORITY.P1),
    makePart('tower', 'TOWER', 'tower_fly_through', `${id}, fly through for GULAP traffic`, RADIO_PRIORITY.P0),
    makePart('pilot', id, 'pilot_fly_through_readback', `${id}, flying through`, RADIO_PRIORITY.P0),
  ], proceduresOnly);
}

/** WFO:S2.406 para 3 & Annex J pp. J-4-J-5: coupled 2-ship CT-156 GULAP (and GULAP Closed) clearance call. */
export function formatGulapExchange({
  id,
  closed = false,
  clearance = 'centerline',
  trafficReason = null,
  windFromMagDeg,
  windKt,
  proceduresOnly = false,
}) {
  return formatGulap5DmeExchange({ id, closed, clearance, trafficReason, windFromMagDeg, windKt, proceduresOnly });
}

/** Annex J 1.j (p. J-7) Area PFL zone-entry report (> 9.5 DME). */
export function formatPflAreaExchange({ id, distNm, quad, proceduresOnly = false }) {
  const distVal = Number.isFinite(distNm) ? Math.max(1, Math.round(distNm)) : 10;
  const quadWord = quad || 'southeast';
  return buildExchange([
    makePart('pilot', id, 'pilot_pfl_area', `Tower, ${id}, ${distVal} ${quadWord}, information Bravo, PFL`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_pfl_area', `${id}, call approaching high key RWY 29L, altimeter 2992`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_pfl_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.j (p. J-7) PFL approaching High Key (5-8 DME) or WFO:S2.403 para 1a delay. */
export function formatPflApproachingHkExchange({ id, delayOutsideFive = false, proceduresOnly = false }) {
  const towerText = delayOutsideFive
    ? `${id}, delay outside 5, one inside`
    : `${id}, call high key RWY 29L`;
  const readbackText = delayOutsideFive ? `${id}, delay outside 5` : `${id}`;
  return buildExchange([
    makePart('pilot', id, 'pilot_pfl_approaching_hk', `${id}, approaching high key`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', delayOutsideFive ? 'tower_pfl_delay' : 'tower_pfl_approaching_hk', towerText, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_pfl_readback', readbackText, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Tower release call when a second area PFL held outside 5 DME is cleared inbound to High Key (WFO:S2.403, TR-264). */
export function formatPflReleaseExchange({ id, proceduresOnly = false }) {
  return buildExchange([
    makePart('tower', 'TOWER', 'tower_pfl_release', `${id}, call high key RWY 29L`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_pfl_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** WFO:S2.304 para 3 & the owner ruling (TR-272): split 2-ship formation climbing out to 200 KIAS to rejoin on downwind. */
export function formatFormationRejoinExchange({ id, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_formation_rejoin', `${id}, climbing downwind, rejoining`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_roger', `${id}, roger`, RADIO_PRIORITY.P1),
  ], proceduresOnly);
}

/** Annex J 1.j / 1.k / 1.l (pp. J-7-J-9) High Key call. */
export function formatPflHighKeyExchange({ id, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_pfl_hk', `${id}, high key`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_pfl_hk', `${id}, call low key`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_pfl_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.j (p. J-7) Low Key call and sequencing. */
export function formatPflLowKeyExchange({ id, sequence = 1, trafficLoc = null, proceduresOnly = false }) {
  const seq = Math.max(1, Math.round(sequence || 1));
  const traffic = trafficLoc ? `, ${trafficLoc}` : '';
  return buildExchange([
    makePart('pilot', id, 'pilot_pfl_lk', `${id}, low key`, RADIO_PRIORITY.P1),
    makePart('tower', 'TOWER', 'tower_pfl_lk', `${id}, number ${seq}${traffic}`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_pfl_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.j (p. J-7) Final Key gear & landing clearance exchange (supports stop_on / low_approach for practice PFLs, TR-271). */
export function formatPflFinalKeyExchange({
  id,
  intent = 'touch_and_go',
  lowApproach = false,
  clearance = 'normal',
  trafficReason = null,
  windFromMagDeg,
  windKt,
  proceduresOnly = false,
}) {
  const actionWord = intent === 'full_stop' ? 'stop left' : 'go left';
  return formatLandingClearanceParts({
    id,
    pilotKind: 'pilot_pfl_fk',
    pilotText: `${id}, final key, three green, ${actionWord}`,
    intent,
    lowApproach,
    clearance,
    trafficReason,
    windFromMagDeg,
    windKt,
    proceduresOnly,
  });
}

/** WFO:S2.403 para 1b & Annex J 1.j: PFL orbiting High Key above 6,000 ft MSL. */
export function formatPflOrbitExchange({ id, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_pfl_orbit', `${id}, orbiting high key`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_roger', `${id}, roger`, RADIO_PRIORITY.P1),
  ], proceduresOnly);
}

/** Annex J 1.l (p. J-9) Downwind request for High Key. */
export function formatPflDownwindReqExchange({ id, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_pfl_dw_req', `${id}, downwind, request high key`, RADIO_PRIORITY.P2),
    makePart('tower', 'TOWER', 'tower_pfl_dw_req', `${id}, call high key`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_pfl_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** Annex J 1.k / 1.l (pp. J-8-J-9) & WFO:S2.403 para 1c-1d Simulated in-pattern PFL call (direct Low Key / Final Key, or Tower denial). */
export function formatPflSimulatedExchange({ id, radialDeg, toLowKey = false, denied = false, proceduresOnly = false }) {
  const raw = Number.isFinite(radialDeg) ? wrapDeg360(Math.round(radialDeg)) : 90;
  const rad = String(raw === 0 ? 360 : raw).padStart(3, '0');
  const keyPhrase = toLowKey ? 'low key' : 'final key';
  if (denied) {
    return buildExchange([
      makePart('pilot', id, 'pilot_pfl_sim', `${id}, simulated from the ${rad}, direct ${keyPhrase}`, RADIO_PRIORITY.P0),
      makePart('tower', 'TOWER', 'tower_pfl_denied', `${id}, negative, PFL traffic`, RADIO_PRIORITY.P0),
      makePart('pilot', id, 'pilot_pfl_readback', `${id}`, RADIO_PRIORITY.P3),
    ], proceduresOnly);
  }
  return buildExchange([
    makePart('pilot', id, 'pilot_pfl_sim', `${id}, simulated from the ${rad}, direct ${keyPhrase}`, RADIO_PRIORITY.P0),
    makePart('tower', 'TOWER', 'tower_pfl_sim', `${id}, call ${keyPhrase}`, RADIO_PRIORITY.P1),
    makePart('pilot', id, 'pilot_pfl_readback', `${id}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

/** WFO:S2.401 para 7 Breakout call. */
export function formatBreakoutExchange({ id, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_breakout', `${id}, breaking out`, RADIO_PRIORITY.P0),
    makePart('tower', 'TOWER', 'tower_roger', `${id}, roger`, RADIO_PRIORITY.P0),
  ], proceduresOnly);
}

/** WFO:S2.401 para 9 Fly-through call (pilot-initiated or Tower-ordered). */
export function formatFlyThroughExchange({ id, towerOrdered = false, trafficLoc = 'traffic in the break', proceduresOnly = false }) {
  if (proceduresOnly) {
    return buildExchange([
      makePart('pilot', id, 'pilot_fly_through', `${id}, flying through`, RADIO_PRIORITY.P0),
    ], true);
  }
  if (towerOrdered) {
    const loc = trafficLoc || 'traffic in the break';
    return buildExchange([
      makePart('tower', 'TOWER', 'tower_fly_through', `${id}, fly through, ${loc}`, RADIO_PRIORITY.P0),
      makePart('pilot', id, 'pilot_fly_through_readback', `${id}, flying through`, RADIO_PRIORITY.P0),
    ], false);
  }
  return buildExchange([
    makePart('pilot', id, 'pilot_fly_through', `${id}, flying through`, RADIO_PRIORITY.P0),
    makePart('tower', 'TOWER', 'tower_roger', `${id}, roger`, RADIO_PRIORITY.P0),
  ], false);
}

/** SMM 4.28 para 67 / WFO:S2.401 para 9 / WFO:S2.403: OHB Initial call when active PFL is inside High Key -> Tower directs fly-through. */
export function formatInitialPflFlyThroughExchange({ id, fullStop = false, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_initial', `${id}, initial left${fullStop ? ' stop' : ''}`, RADIO_PRIORITY.P1),
    makePart('tower', 'TOWER', 'tower_fly_through', `${id}, fly through for PFL traffic`, RADIO_PRIORITY.P0),
    makePart('pilot', id, 'pilot_fly_through_readback', `${id}, flying through`, RADIO_PRIORITY.P0),
  ], proceduresOnly);
}

/** Go-around call. */
export function formatGoAroundExchange({ id, proceduresOnly = false }) {
  return buildExchange([
    makePart('pilot', id, 'pilot_go_around', `${id}, going around`, RADIO_PRIORITY.P0),
    makePart('tower', 'TOWER', 'tower_roger', `${id}, roger`, RADIO_PRIORITY.P0),
  ], proceduresOnly);
}

/** TR-255 Tower traffic point-out call with pilot visual/looking response. */
export function formatTowerTrafficExchange({ id, otherId, location = 'in the pattern', cueAck = 'looking', proceduresOnly = false }) {
  const ack = cueAck === 'visual' ? 'visual' : 'looking';
  return buildExchange([
    makePart('tower', 'TOWER', 'tower_traffic_call', `${id}, traffic ${otherId}, ${location}`, RADIO_PRIORITY.P0),
    makePart('pilot', id, 'pilot_traffic_ack', `${id}, ${ack}`, RADIO_PRIORITY.P3),
  ], proceduresOnly);
}

const PFL_AT_OR_PAST_HK_TAGS = new Set(['high_key', 'low_key', 'final_key', 'false_high_key', 'false_low_key']);
const PFL_AT_OR_PAST_HK_PHASES = new Set(['high_key', 'low_key', 'final_key', 'pfl_final']);
const PFL_AT_OR_PAST_HK_DEC_RE = /^(To Low Key|Orbit at High Key|False High Key|To wide Low Key|To Final Key|Wide downwind|False Low Key|To threshold|Final)/i;

/**
 * SMM 4.28 para 67 / WFO:S2.401 para 9 / WFO:S2.403: returns `{ active: true, pfl }` when any active airborne PFL
 * (other than `excludeId`) is at or past High Key.
 */
export function hasPflInsideHighKey(aircraft, excludeId, t, flownOfFn) {
  if (!Array.isArray(aircraft)) return { active: false, pfl: null };
  for (let i = 0; i < aircraft.length; i++) {
    const o = aircraft[i];
    if (!o || o.id === excludeId || isCoupledWingman(o)) continue;
    if (!o.active || o.landed || o.taxi || o.onGround || o.pfl?.done || o.status === 'waiting') continue;
    if (Number.isFinite(o.startsAt) && Number.isFinite(t) && t < o.startsAt) continue;
    const flownPfl = typeof flownOfFn === 'function' ? flownOfFn(o) : (o.flown?.kind === 'pfl' ? o.flown : null);
    if (!o.engineFailed && !flownPfl) continue;
    const atOrPastHk = Boolean(o.radio?.pflHkCalled || o.radio?.pflHkPassed)
      || PFL_AT_OR_PAST_HK_TAGS.has(o.tag)
      || PFL_AT_OR_PAST_HK_PHASES.has(o.phase)
      || PFL_AT_OR_PAST_HK_DEC_RE.test(String(o.pfl?.decision ?? ''))
      || (Number.isFinite(o.x) && Number.isFinite(o.y) && dmeFromThresholdNm(o.x, o.y) <= 2.5 && (o.alt ?? 9999) <= 6200);
    if (atOrPastHk) return { active: true, pfl: o };
  }
  return { active: false, pfl: null };
}

/**
 * SMM 4.28 para 68 / WFO Annex J 1.f.(5): returns true when a lined-up straight-in/final aircraft (`-3.2 NM` to `-600 ft`)
 * arrives within ±45 s (`est.`) of an active PFL inside High Key, requiring Tower to move the straight-in between 29L & 29R.
 */
export function willStraightInConflictWithPfl(siAc, pflAc, rwy = null) {
  if (!siAc || !pflAc || !Number.isFinite(siAc.x) || !Number.isFinite(siAc.y)) return false;
  const th = rwy?.th ?? THRESHOLD_29L;
  const up = rwy?.up ?? DEPARTURE_END_29L;
  const len = rwy?.len ?? RWY_LEN_FT;
  if (!(len > 0)) return false;
  const ux = (up.x - th.x) / len;
  const uy = (up.y - th.y) / len;
  const siFrame = runwayFrameFt(siAc.x, siAc.y, th, ux, uy);
  if (siFrame.alongFt < -3.2 * FT_PER_NM || siFrame.alongFt > -600 || Math.abs(siFrame.acrossFt) > 1500) {
    return false;
  }
  const siGsKt = Math.max(70, siAc.gsKt ?? siAc.groundSpeedKt ?? siAc.iasKt ?? 110);
  const siEtaSec = Math.max(0, -siFrame.alongFt) / ktToFtps(siGsKt);
  const rawPflEta = Math.max(0, ((pflAc.alt ?? 3700) - FIELD_ELEV_FT) / Math.max(15, -(pflAc.climbFtps ?? -25)));
  const pflEtaSec = Math.max(0, Math.min(180, rawPflEta));
  return Math.abs(siEtaSec - pflEtaSec) <= 45;
}

/**
 * Catch A (WFO:S2.401 para 9 CAUTION): checks if ANY other active airborne aircraft (PAT1 or PAT_ASTRA)
 * is currently on `phase === 'initial'` (prior to entering `'break'`) OR actively flying `FLY_THROUGH_FLOWN`.
 */
export function hasUnbrokenInitialTraffic(aircraft, requesterId, t, flownIdOf) {
  if (!Array.isArray(aircraft)) return { blocked: false, blocker: null };
  for (let i = 0; i < aircraft.length; i++) {
    const o = aircraft[i];
    if (!o || o.id === requesterId || isCoupledWingman(o)) continue;
    if (!o.active || o.landed || o.taxi || o.status === 'waiting' || o.onGround) continue;
    if (Number.isFinite(o.startsAt) && t < o.startsAt) continue;
    const fid = typeof flownIdOf === 'function' ? flownIdOf(o) : (o.flown?.route?.id ?? null);
    if (fid === 'FLY_THROUGH_FLOWN' && o.phase !== 'outer_downwind') {
      return { blocked: true, blocker: o };
    }
    const onPatternInitialRoute = o.routeId === 'PAT1'
      || o.routeId === 'PAT_ASTRA'
      || fid === 'ASTRA_OVERHEAD_FLOWN'
      || fid === 'BREAK_LATER_FLOWN'
      || fid === 'MOVE_OVER_BREAK_FLOWN';
    if (onPatternInitialRoute && o.phase === 'initial') {
      // Corridor filter (TR-284, matching computeInitialSequence L838): square & 45° legs also carry phase='initial'
      // 2-3 NM south of centerline; only traffic established on/approaching initial centerline blocks Closed pull-up.
      if (Number.isFinite(o.x) && Number.isFinite(o.y)) {
        const oFrame = runwayFrameFt(o.x, o.y, THRESHOLD_29L, RWY_UX, RWY_UY);
        if (oFrame.acrossFt > 1500 || oFrame.alongFt < -5 * FT_PER_NM || oFrame.alongFt > RWY_LEN_FT + 1500) continue;
      }
      return { blocked: true, blocker: o };
    }
  }
  return { blocked: false, blocker: null };
}

/**
 * Deterministic sequence number (`1`, `2`, `3`...) counting active airborne aircraft ahead of `target`
 * in the circuit/final/break/downwind + `#N-1` traffic location descriptor (the exact aircraft followed).
 */
export function computeInitialSequence(aircraft, target, t) {
  if (!Array.isArray(aircraft) || !target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) {
    return { sequence: 1, trafficLoc: null };
  }
  const tFrame = runwayFrameFt(target.x, target.y, THRESHOLD_29L, RWY_UX, RWY_UY);
  const dwHdg = wrapDeg360(RUNWAY_29L_HDG_DEG + 180);

  const isPflOf = (o) => Boolean(
    o.engineFailed
    || o.flown?.kind === 'pfl'
    || o.phase === 'pfl'
    || o.phase === 'pfl_final'
    || o.phase === 'low_key'
    || o.phase === 'final_key'
    || o.tag === 'low_key'
    || o.tag === 'final_key',
  );
  const rankAndProgress = (o, oFrame) => {
    const isPfl = isPflOf(o);
    const ph = o.phase;
    let oRank = -1;
    if (isPfl) {
      if (
        o.tag === 'final_key'
        || ph === 'final_key'
        || ph === 'pfl_final'
        || (oFrame.alongFt > -1.5 * FT_PER_NM && oFrame.alongFt <= RWY_LEN_FT * 0.5 && (o.alt ?? 9999) <= 3200)
      ) {
        oRank = 4;
      } else if (o.tag === 'low_key' || ph === 'low_key' || o.radio?.pflLkCalled) {
        oRank = 2;
      }
    } else if (ph === 'final' || ph === 'straight_in' || ph === 'gulap') {
      oRank = 4;
    } else if (ph === 'final_turn') {
      oRank = 3;
    } else if (ph === 'downwind' || ph === 'closed_pattern') {
      oRank = 2;
    } else if (ph === 'break') {
      oRank = 1;
    } else if (ph === 'initial') {
      oRank = 0;
    }
    let progressScore = 0;
    if (oRank === 4) progressScore = oFrame.alongFt;
    else if (oRank === 3) progressScore = -Math.abs(wrapDeg180((o.trackDeg ?? o.headingDeg ?? RUNWAY_29L_HDG_DEG) - RUNWAY_29L_HDG_DEG));
    else if (oRank === 2) progressScore = -oFrame.alongFt;
    else if (oRank === 1) progressScore = -Math.abs(wrapDeg180((o.trackDeg ?? o.headingDeg ?? dwHdg) - dwHdg));
    else if (oRank === 0) progressScore = oFrame.alongFt;
    return { oRank, progressScore, isPfl };
  };

  const tInfo = rankAndProgress(target, tFrame);
  const targetRank = tInfo.oRank >= 0 ? tInfo.oRank : (tInfo.isPfl ? 2 : 0);
  const tProgress = tInfo.oRank >= 0
    ? tInfo.progressScore
    : (targetRank === 2 ? -tFrame.alongFt : tFrame.alongFt);

  const ahead = [];
  for (let i = 0; i < aircraft.length; i++) {
    const o = aircraft[i];
    if (!o || o.id === target.id || isCoupledWingman(o)) continue;
    if (!o.active || o.landed || o.taxi || o.onGround || o.pfl?.done || o.status === 'waiting') continue;
    if (Number.isFinite(o.startsAt) && Number.isFinite(t) && t < o.startsAt) continue;
    if (!Number.isFinite(o.x) || !Number.isFinite(o.y)) continue;

    const oFrame = runwayFrameFt(o.x, o.y, THRESHOLD_29L, RWY_UX, RWY_UY);
    const { oRank, progressScore, isPfl } = rankAndProgress(o, oFrame);
    if (oRank < 0) continue;
    // Exclude straight-ins far outside 6 NM or already climbing/past threshold
    if (oRank === 4 && (oFrame.alongFt < -6 * FT_PER_NM || oFrame.alongFt > RWY_LEN_FT * 0.5)) continue;
    // Exclude initial aircraft still out on 45° leg far from extended centerline
    if (oRank === 0 && (oFrame.acrossFt > 1500 || oFrame.alongFt < -5 * FT_PER_NM)) continue;

    const isAhead = oRank > targetRank || (oRank === targetRank && progressScore > tProgress);
    if (isAhead) {
      ahead.push({ o, oRank, progressScore, isPfl });
    }
  }

  if (ahead.length === 0) return { sequence: 1, trafficLoc: null };
  // Sort ascending by rank -> progressScore -> id so ahead[0] is strictly #N-1 (the traffic directly ahead of caller).
  ahead.sort((p, q) =>
    (p.oRank - q.oRank)
    || (p.progressScore - q.progressScore)
    || (p.o.id < q.o.id ? -1 : p.o.id > q.o.id ? 1 : 0));
  const rep = ahead[0];
  let trafficLoc = null;
  if (rep.isPfl) trafficLoc = 'traffic on PFL';
  else if (rep.oRank === 4) {
    trafficLoc = rep.o.phase === 'gulap'
      ? 'traffic on GULAP'
      : (rep.o.phase === 'straight_in' ? 'traffic on straight-in' : 'traffic on final');
  }
  else if (rep.oRank === 3) trafficLoc = 'traffic turning final';
  else if (rep.oRank === 2) trafficLoc = 'traffic on downwind';
  else if (rep.oRank === 1) trafficLoc = 'traffic in the break';
  else trafficLoc = 'traffic on initial';
  return { sequence: ahead.length + 1, trafficLoc };
}
