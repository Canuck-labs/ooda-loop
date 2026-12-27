// Automatic deconfliction for the Traffic Sim: who gives way, and with which move (the owner's ruling).
//
// Two layers. Layer 1, by the book: once two aircraft would get inside the caution distance within the rules'
// look-ahead, the right-of-way table below picks the one that gives way and the manual's move for it. Layer 2,
// by skill: if the red (conflict distance) is still coming within the skill's look-ahead, the one giving way
// flinches out of the way and then breaks out (on final it goes around), and the one with right of way also
// acts at the last moment (SMM 4.28 para 69); a PFL only banks away and keeps its glide (the owner's card, Q3).
//
// This file only decides. It reads a frozen copy of the aircraft taken before anyone moves this tick, changes
// nothing, and gives the same answer whatever order the aircraft are listed in, so a rewind replays the same.
// sim.js starts the moves through the same functions the buttons use.
//
// Two types, two patterns (Traffic spec 4.19 item 6; plan Step 5c Phase 4; TR-159, a working answer not yet confirmed
// with the owner). A type with a pattern of its own (the CT-102B Astra II, 500 ft below the CT-156's, on about the same ground; TR-174) has its
// own moves (MOVES_BY_TYPE: its own go-around, the bank-away flinch and, since map ticket 23, its own breakout; the spacing
// extension is sim.js's), and between
// the two patterns the aircraft established in its own pattern at its own height has right of way over one climbing or
// coming down through the other's (acrossPatterns). Between two CT-156s nothing here changes.
import { posOnRoute, posOnResolvedPath, routePath, pointDistFt, routeLengthFt, isClosedRoute } from './route.js';
import { sideStepAt, ownKiasAt } from './path-follower.js';
import { ktToFtps, FT_PER_NM } from '../../core/units.js';
import { wrapDeg180, wrapDeg360, compassDegToHeadingRad, compassDegFromVector, unitVectorFromCompassDeg, headingCrossAngleDeg, relativeBearingDeg } from '../../core/angles.js';
import { legOffsetsFt } from '../../core/geo.js';
import { firstEntrySampled } from '../../core/closest-approach.js';
import { windTriangle } from '../../core/wind.js';
import { iasToTasKt, windowOf, DEFAULT_WINDOW_OUT_FT } from './weather.js';
import { typeProfile } from './types.js';
import { PATTERN_ALT_FT, THRESHOLD_DATA_ELEV_FT, linedUp } from './airfield.js';
import { astraFor, isAstraRoute, ASTRA_START_VALUES, ASTRA_BREAKOUT_ALT_FT, HARVARD_STRAIGHT_IN, straightInOf } from './astra-design.js';
import { BREAKOUT_NUMBERS } from './breakout.js';
import { CIRCUIT } from './circuit.js';
import { harvardFor, isHarvardRoute } from './harvard-design.js';
import {
  FLOWN_ID, ON_FINAL, IN_PATTERN, CAN_MOVE, BANK_AWAY_ONLY, ACTIVE_SEPARATION_STANDINGS,
  LEVEL_WANDER_PHASES, manoeuvreStandingOf, labelForDeconflict,
} from './manoeuvres.js';
import { FORMATION_DEFAULTS, isFormationProtectedPair, isCoupledWingman } from './formation-recovery.js';

/** Every number the deconfliction uses, each with its source (design section 4). */
export const DECONFLICT = Object.freeze({
  /** Rules act once the caution distance would be broken within this, s (the owner's card, Q2, 4 Oct 11:23Z). */
  rulesLookAheadSec: 15,
  /** The skill acts once the red would be broken within this, s (the owner's card, Q2). */
  skillLookAheadSec: 6,
  /** The aircraft with right of way acts at this, s, if the red is still coming (the owner's card, Q2; SMM 4.28 para 69). */
  holderLookAheadSec: 3,
  /** Predicted positions every this, s (straight between them, so nothing slips through). Engineering choice. */
  sampleSec: 1,
  /** Decide every this many sim steps (0.5 s; divides the 200-step snapshot interval). Engineering choice. */
  decideEverySteps: 10,
  /** "Higher" means at least this much higher, ft (the shared ±100 ft margin, the design notes). An estimate. */
  higherByFt: 100,
  /** With no path to follow, a prediction runs straight on (design section 2.2). */
  straightLineSec: 15,
  /**
   * "Level at one of its procedure's set heights" means within this of it, ft, for a planned height stack (plannedStack):
   * the co-author's ruling (ticket 42, the reviewer's call 8; TR-186's ±50 ft for the numbers).
   */
  plannedHeightFt: 50,
  /** Minimum vertical separation for level procedural stacks to stay procedurally deconflicted (BUG-03, the owner's ruling: <= 200 ft breaks out). */
  levelStackMinVertFt: 200,
});

/**
 * Airborne parachute right-of-way bubble & avoidance (the owner's ruling; TR-247):
 * 500x500 ft bubble matching TR-Q11 caution distance, 15 s look-ahead, ~600 ft horizontal bank-away side-step (est.).
 */
export const PARACHUTE_AVOID = Object.freeze({ latFt: 500, vertFt: 500, sideStepFt: 600, lookAheadSec: 15 });

/** Level-off ripple tolerance (ft) on planned 200 ft vertical stacks (2,700 ft SI over 2,500 ft level climb-out; Rev 2 Q5). Never exempts < 100 ft Aviation NMAC. */
export const LEVEL_STACK_RIPPLE_FT = 15;

/** Minimum vertical clearance above a strictly level initial required to exempt a descending final_turn / final crossing (TR-241, est., the owner's ruling). */
const ABOVE_DESCENDING_CLEAR_FT = 300;

/** TR-260 Catch B: departure-corridor lower/upper standings (`lo` moves over beneath `hi`, never swapping onto blind upper aircraft). */
const DEP_LO_STANDINGS = Object.freeze(new Set(['climb_out', 'going_around']));
const DEP_HI_STANDINGS = Object.freeze(new Set(['climb_out', 'going_around', 'initial', 'fly_through']));
const isDownwindStand = (s) => s === 'inner_downwind' || s === 'outer_downwind';

/**
 * Effective rules, skill, and right-of-way holder look-ahead (s) after subtracting an optional late look-out delay
 * (`reactionDelaySec`, default 0; Rev 2 Q4 / Trap 4). Safe non-zero floors prevent paralyzing last-moment evasion.
 */
export function effectiveLookAhead(reactionDelaySec = 0) {
  const d = Number.isFinite(reactionDelaySec) && reactionDelaySec > 0 ? reactionDelaySec : 0;
  return {
    rulesSec: Math.max(6, DECONFLICT.rulesLookAheadSec - d),
    skillSec: Math.max(3, DECONFLICT.skillLookAheadSec - d),
    holderSec: Math.max(1.5, DECONFLICT.holderLookAheadSec - 0.5 * d),
  };
}

/**
 * Low-wing belly/wing occlusion threshold (deg below rolled wing plane; TR-222, est. — keeps 0.75 NM Window at
 * 18.1 deg visible while occluding 34-47 deg stacked Grobs beneath downwind/perch).
 */
export const LOW_WING_BLIND_CONE_DEG = 22; // est.

/**
 * Whether `target` sits inside `viewer`'s low-wing belly blind cone (TR-222, est.): projects the relative vector into
 * `viewer`'s rolled body frame (`path-follower.js` sign convention: right bank positive, left bank negative; `pitchDeg`
 * omitted so headless SHA-1 parity stays exact). Never occludes traffic within 150 ft vertically or above `viewer`.
 */
export function isOccludedByLowWing(viewer, target, coneDeg = LOW_WING_BLIND_CONE_DEG) {
  if (!viewer || !target) return false;
  const dx = target.x - viewer.x;
  const dy = target.y - viewer.y;
  const dz = target.alt - viewer.alt;
  if (![dx, dy, dz].every(Number.isFinite) || dz > -150) return false;
  const dist3d = Math.hypot(dx, dy, dz);
  if (!(dist3d > 1)) return false;
  const hdgRad = ((viewer.headingDeg ?? viewer.trackDeg ?? 0) * Math.PI) / 180;
  const right = dx * Math.cos(hdgRad) - dy * Math.sin(hdgRad);
  const bankRad = ((viewer.bankDeg ?? 0) * Math.PI) / 180;
  // path-follower.js convention: right bank positive, left bank negative -> dorsal normal = [sin(bankRad), cos(bankRad)].
  const zBody = right * Math.sin(bankRad) + dz * Math.cos(bankRad);
  const belowWingDeg = -Math.asin(Math.max(-1, Math.min(1, zBody / dist3d))) * (180 / Math.PI);
  return belowWingDeg > coneDeg;
}

/**
 * The heights an aircraft's procedures set, ft MSL, for a planned height stack (TR-199; RULE-04b aligns live decide()
 * with TR-217's strictly level 2,500 ft climb-out/go-around under 3,000 ft initial, while BUG-03's > 200 ft cutoff
 * guarantees 2,500 vs 2,700 ft is never exempted).
 */
function setHeightsOf(ownMoves, pattern, ownPatternFt, { includeClimbOutLevel = false, includeGulapLevels = false } = {}) {
  const climbLevelFt = includeClimbOutLevel
    ? (ownMoves
      ? (isAstraRoute(pattern) ? astraFor(pattern).numbers.climbOutLevelAltFt : CIRCUIT.goAroundAltFt)
      : CIRCUIT.goAroundAltFt)
    : null;
  const gulapHeights = includeGulapLevels && !ownMoves
    ? [FORMATION_DEFAULTS.gulapEntry5DmeAltFt, FORMATION_DEFAULTS.gulapEntry10DmeAltFt]
    : [];
  if (ownMoves) {
    const v = isAstraRoute(pattern) ? astraFor(pattern).values : ASTRA_START_VALUES;
    return [ownPatternFt ?? v.patternAltFt, straightInOf(v).altFt, v.breakoutAltFt ?? ASTRA_BREAKOUT_ALT_FT, climbLevelFt].filter(Number.isFinite);
  }
  const harvard = isHarvardRoute(pattern) ? harvardFor(pattern).values : null; // a Harvard design's heights (TR-213)
  return [ownPatternFt ?? PATTERN_ALT_FT, harvard?.straightInAltFt ?? HARVARD_STRAIGHT_IN?.altFt, harvard?.breakoutAltFt ?? BREAKOUT_NUMBERS.altFt, climbLevelFt, ...gulapHeights].filter(Number.isFinite);
}

/** The set height `z` is level at (within `tolFt`, default DECONFLICT.plannedHeightFt), or null. */
function setHeightAt(heights, z, tolFt = DECONFLICT.plannedHeightFt) {
  let best = null, bestErr = Infinity;
  for (const h of heights) {
    const err = Math.abs(z - h);
    if (err <= tolFt && err < bestErr) { best = h; bestErr = err; }
  }
  return best;
}

/** Max vertical speed (ft/s) still considered strictly level for hot-spot planned-stack checks (~180 ft/min, an engineering choice). */
const LEVEL_CLIMB_MAX_FTPS = 3;

/** Nominal altitude (ft MSL) with active vertical wander bias stripped (`FPO-D3`, `TR-252`). */
function nominalAltOf(ac) {
  const bias = ac.altBiasCurrentFt;
  return (Number.isFinite(bias) && bias !== 0) ? ac.alt - bias : ac.alt;
}

/** Nominal climb rate (ft/s) with pilot vertical wander rate stripped (`FPO-D3`, `TR-252` / `TR-254`). */
function nominalClimbOf(ac) {
  const pRate = ac.pilot?.appliedAltRateFtps ?? ac.pilot?.altRateFtps;
  const rawClimb = Number.isFinite(ac.climbFtps) ? ac.climbFtps : 0;
  return (Number.isFinite(pRate) && pRate !== 0) ? rawClimb - pRate : rawClimb;
}

/**
 * Detailed instantaneous, level-gated planned-stack check for hot-spot diagnostics (the owner, 1-2 Dec 2026; reuses TR-199's
 * setHeightsOf and DECONFLICT.plannedHeightFt = 50 ft): returns { planned, heightA, heightB, nominalSepFt }.
 * Q5 / BUG-17 sync: also recognizes (a) a lower Straight-In level or descending along its 3° glide path >= 250 ft
 * below a higher strictly level aircraft (e.g. OHB Grob 3,000 ft over SI Grob 2,700 ft -> glide path), and
 * (b) Q2b a lower final_turn actively descending away (> 200 ft below) beneath a strictly level higher initial.
 * TR-252 (`FPO-D3`): procedural height matching and level-rate checks use nominal altitude / nominal climb rate while
 * vertical separation (`vertFt`) and clearance cutoffs stay strictly on true altitude.
 */
export function plannedStackInfo(a, b, patternA, patternB, { includeClimbOutLevel = false } = {}) {
  if (!a || !b || !Number.isFinite(a.alt) || !Number.isFinite(b.alt)) {
    return { planned: false, heightA: null, heightB: null, nominalSepFt: 0 };
  }
  const matchedHeight = (ac, pat) => {
    if (Math.abs(nominalClimbOf(ac)) > LEVEL_CLIMB_MAX_FTPS) return null;
    if (ac.phase === 'final_turn' || ac.phase === 'final') return null;
    if (!includeClimbOutLevel && ac.phase === 'climb') return null;
    const patId = typeProfile(ac.type).patternRouteId;
    const ownMoves = patId !== 'PAT1';
    const ownPatternFt = patternHeightFt(patId, pat);
    const includeGulapLevels = ac.phase === 'gulap' || ac.routeId === 'ENT_GULAP';
    const heights = setHeightsOf(ownMoves, pat, ownPatternFt, { includeClimbOutLevel, includeGulapLevels });
    return setHeightAt(heights, nominalAltOf(ac));
  };
  const ha = matchedHeight(a, patternA);
  const hb = matchedHeight(b, patternB);
  // Diagnostic Q5 ripple guard includes 200 ft nominal stacks (2,700 ft SI over 2,500 ft climb-out, >= 185 ft true);
  // stacks > 200 ft (e.g. 300/500 ft) MUST still break on trueVertFt <= 200 ft (BUG-03) so biased level pairs never hide cautions.
  if (ha !== null && hb !== null && ha !== hb) {
    const nomSepFt = Math.abs(ha - hb);
    const trueVertFt = Math.abs(a.alt - b.alt);
    const trueClear = nomSepFt > DECONFLICT.levelStackMinVertFt
      ? trueVertFt > DECONFLICT.levelStackMinVertFt
      : nomSepFt === DECONFLICT.levelStackMinVertFt && trueVertFt >= DECONFLICT.levelStackMinVertFt - LEVEL_STACK_RIPPLE_FT;
    if (trueClear) {
      return { planned: true, heightA: ha, heightB: hb, nominalSepFt: nomSepFt };
    }
  }
  const isSiAircraft = (ac) => ac.phase === 'straight_in'
    || ac.phase === 'gulap'
    || ac.flown?.route?.id === FLOWN_ID.STRAIGHT_IN
    || ac.routeId === 'ENT2'
    || ac.routeId === 'ENT_GULAP'
    || (typeof ac.routeId === 'string' && ac.routeId.endsWith(':SI'));
  const checkDescendingVsLevel = (desc, lvl, hLvl) => {
    if (hLvl === null) return false;
    const descClimb = desc.climbFtps ?? 0;
    if (descClimb > 1) return false; // climbing -> never a planned descending stack
    const dz = desc.alt - lvl.alt; // signed: negative when descending aircraft is below level aircraft
    // BUG-17 / Q5: lower Straight-In (level on final before glide path OR descending on 3° glide path) >= 250 ft below level higher aircraft.
    if (isSiAircraft(desc) && (-dz) >= 250 && desc.alt <= hLvl - 250) return true;
    // Q2b / TR-241 (the owner, 2 & 4 Dec 2026): non-climbing final_turn or final vs strictly level initial:
    // clear when > 200 ft below initial (descending away) OR > 300 ft above initial.
    if (lvl.phase === 'initial' && Math.abs(nominalClimbOf(lvl)) <= 5 && (desc.phase === 'final_turn' || desc.phase === 'final')) {
      if (dz < -DECONFLICT.levelStackMinVertFt || dz > ABOVE_DESCENDING_CLEAR_FT) return true;
    }
    return false;
  };
  if (checkDescendingVsLevel(a, b, hb)) {
    return { planned: true, heightA: Math.round(a.alt), heightB: hb, nominalSepFt: Math.round(Math.abs(a.alt - b.alt)) };
  }
  if (checkDescendingVsLevel(b, a, ha)) {
    return { planned: true, heightA: ha, heightB: Math.round(b.alt), nominalSepFt: Math.round(Math.abs(a.alt - b.alt)) };
  }
  return { planned: false, heightA: ha, heightB: hb, nominalSepFt: 0 };
}

/** Instantaneous, level-gated planned-stack predicate (see plannedStackInfo). */
export function isPlannedStackPair(a, b, patternA, patternB, opts = {}) {
  return plannedStackInfo(a, b, patternA, patternB, opts).planned;
}

/**
 * A planned height stack (TR-199; BUG-03 the owner's ruling: level procedural stacks stay deconflicted unless vertical
 * separation closes <= 200 ft; BUG-17: a lower straight-in descending along its published 3 deg glide path away from a
 * higher level initial stays procedurally deconflicted while vertical sep >= 250 ft; Q2b / TR-241 the owner 2 & 4 Dec 2026:
 * a non-climbing final_turn or final crossing a strictly level initial stays clear when > 200 ft below OR > 300 ft above
 * throughout the actual < caution.latFt horizontal crossing window; RULE-04b: strictly level 2,500 ft climb-out/go-around
 * under 3,000 ft initial stays deconflicted while 2,500 vs 2,700 ft [200 ft] is never exempted).
 */
function plannedStack(p, q, caution, tCaution) {
  const n = Math.min(p.track.length, q.track.length);
  if (n === 0) return false;
  let last = Math.min(n - 1, Math.floor(tCaution / DECONFLICT.sampleSec) + 1);
  for (let i = last + 1; i < n; i++) {
    const a = p.track[i], b = q.track[i];
    if (Math.hypot(a.x - b.x, a.y - b.y) <= caution.latFt && Math.abs(a.z - b.z) <= caution.vertFt) last = i;
  }

  // Case 2b (Q2b / TR-241, the owner 2 & 4 Dec 2026): evaluate final_turn / final vs strictly level initial
  // BEFORE global minVertFt <= 200 reject, using 4x sub-segment linear interpolation (0.25 s sub-steps) across
  // the actual < caution.latFt horizontal crossing window so fast closing passes (~506 ft/s) cannot jump over it.
  const isFinalOrTurn = (f) => f.standing === 'final_turn' || f.standing === 'final';
  const checkFinalTurnOrFinalVsInitial = (desc, init) => {
    if (init.standing !== 'initial' || !isFinalOrTurn(desc)) return null;
    const hInit = setHeightAt(init.setHeightsFt, init.nominalAltFt ?? init.track[0].z, DECONFLICT.plannedHeightFt);
    if (hInit === null) return false;
    const SUB_STEPS = 4;
    let crossMinDz = Infinity, crossMaxDz = -Infinity, crossCount = 0, maxCrossIdx = last;
    let closestLat = Infinity, closestDz = 0, closestIdx = 0;
    const evalSub = (dx, dy, dz, idx) => {
      const lat = Math.hypot(dx, dy);
      if (lat < closestLat) { closestLat = lat; closestDz = dz; closestIdx = idx; }
      if (lat <= caution.latFt) {
        crossCount++;
        if (dz < crossMinDz) crossMinDz = dz;
        if (dz > crossMaxDz) crossMaxDz = dz;
        if (idx > maxCrossIdx) maxCrossIdx = idx;
      }
    };
    for (let i = 0; i < n - 1; i++) {
      const d0 = desc.track[i], d1 = desc.track[i + 1];
      const i0 = init.track[i], i1 = init.track[i + 1];
      for (let s = 0; s < SUB_STEPS; s++) {
        const u = s / SUB_STEPS;
        const dx = (d0.x + (d1.x - d0.x) * u) - (i0.x + (i1.x - i0.x) * u);
        const dy = (d0.y + (d1.y - d0.y) * u) - (i0.y + (i1.y - i0.y) * u);
        const dz = (d0.z + (d1.z - d0.z) * u) - (i0.z + (i1.z - i0.z) * u);
        evalSub(dx, dy, dz, s === 0 ? i : i + 1);
      }
    }
    const df = desc.track[n - 1], inf = init.track[n - 1];
    evalSub(df.x - inf.x, df.y - inf.y, df.z - inf.z, n - 1);
    const checkEnd = Math.min(n - 1, Math.max(last, crossCount > 0 ? maxCrossIdx : closestIdx));
    let initMin = Infinity, initMax = -Infinity;
    for (let i = 0; i <= checkEnd; i++) {
      const iz = init.track[i].z;
      if (iz < initMin) initMin = iz;
      if (iz > initMax) initMax = iz;
      if (i >= 1 && desc.track[i].z > desc.track[i - 1].z + 10) return false; // climbing -> never exempt
    }
    if ((initMax - initMin) > 30) return false; // initial must remain strictly level
    const minDz = crossCount > 0 ? crossMinDz : closestDz;
    const maxDz = crossCount > 0 ? crossMaxDz : closestDz;
    if (maxDz < -DECONFLICT.levelStackMinVertFt) return true; // already > 200 ft below initial and descending away
    if (minDz > ABOVE_DESCENDING_CLEAR_FT) return true; // stays > 300 ft above initial across entire < 500 ft lateral crossing
    return false;
  };
  const ftInitA = checkFinalTurnOrFinalVsInitial(p, q);
  if (ftInitA !== null) return ftInitA;
  const ftInitB = checkFinalTurnOrFinalVsInitial(q, p);
  if (ftInitB !== null) return ftInitB;

  let pMin = Infinity, pMax = -Infinity, qMin = Infinity, qMax = -Infinity, minVertFt = Infinity;
  for (let i = 0; i <= last; i++) {
    const pz = p.track[i].z, qz = q.track[i].z;
    if (pz < pMin) pMin = pz;
    if (pz > pMax) pMax = pz;
    if (qz < qMin) qMin = qz;
    if (qz > qMax) qMax = qz;
    const dv = Math.abs(pz - qz);
    if (dv < minVertFt) minVertFt = dv;
  }
  // BUG-03: if predicted vertical separation closes <= 200 ft, NEVER exempt (trigger breakout/evasion!).
  if (minVertFt <= DECONFLICT.levelStackMinVertFt) return false;

  // Case 1: Both aircraft fly level (<= 30 ft ripple over look-ahead) near distinct procedural heights (> 200 ft nominal sep).
  // Allows up to 160 ft offset from nominal height so temporary/student altitude wander still stays deconflicted while > 200 ft apart (BUG-03).
  const pLevel = (pMax - pMin) <= 30;
  const qLevel = (qMax - qMin) <= 30;
  if (pLevel && qLevel) {
    const hp = setHeightAt(p.setHeightsFt, p.nominalAltFt ?? p.track[0].z, 160);
    const hq = setHeightAt(q.setHeightsFt, q.nominalAltFt ?? q.track[0].z, 160);
    if (hp !== null && hq !== null && hp !== hq && Math.abs(hp - hq) > DECONFLICT.levelStackMinVertFt) {
      return true;
    }
  }

  // Case 2 (BUG-17): Lower aircraft on published 3 deg straight-in glide path descending AWAY from a higher strictly level aircraft
  // (e.g. 2,700 ft SI pitching down beneath 3,000 ft Grob initial or 3,500 ft Harvard initial) — never break out UP into the higher ship!
  const checkSiGlideUnder = (lo, hi, hiLevel) => {
    if (!hiLevel || (lo.standing !== 'straight_in' && lo.phase !== 'gulap')) return false;
    const hHi = setHeightAt(hi.setHeightsFt, hi.nominalAltFt ?? hi.track[0].z, DECONFLICT.plannedHeightFt);
    if (hHi === null) return false;
    // Lower aircraft must stay strictly below higher aircraft (>= 250 ft vertical) and non-climbing (descending or level on 3 deg path).
    if (lo.track[0].z >= hHi - 200 || minVertFt < 250) return false;
    for (let i = 1; i <= last; i++) {
      if (lo.track[i].z > lo.track[i - 1].z + 10) return false; // climbing -> NOT a descending glide path
    }
    return true;
  };
  if (checkSiGlideUnder(p, q, qLevel) || checkSiGlideUnder(q, p, pLevel)) return true;
  return false;
}

/**
 * Each pattern's own height, ft MSL, by the pattern's route (the type's `patternRouteId`, types.js; `pattern` the route
 * itself, when known): Pattern 1 at 3,500 ft (airfield.js PATTERN_ALT_FT, TR-R4); the Astra pattern at its design's
 * height (astra-design.js; the starting design's 3,000 ft, the co-author, TR-156), so a design flown at another height moves the
 * right of way with it (map ticket 05). With no route given, the Astra pattern's is the starting design's. Any other
 * route has none.
 */
function patternHeightFt(patternId, pattern) {
  if (isAstraRoute(pattern)) return astraFor(pattern).values.patternAltFt;
  if (patternId === 'PAT1') return isHarvardRoute(pattern) ? harvardFor(pattern).values.patternAltFt : PATTERN_ALT_FT; // a Harvard design's (TR-213)
  if (patternId === 'PAT_ASTRA') return ASTRA_START_VALUES.patternAltFt;
  return undefined;
}

/** Where each aircraft stands, for the right-of-way table: delegated to single-source-of-truth manoeuvres.js (Lean Option B). */
function standingOf(a, route, ownMoves = false) {
  return manoeuvreStandingOf(a, route, ownMoves);
}

/** Can act at the last moment (decide's skill layer). */
const canEvade = (f) => (CAN_MOVE.has(f.standing) || BANK_AWAY_ONLY.has(f.standing)) && (!f.busy || Boolean(f.holdIdle));

/**
 * Bug #4 (TR-284, the owner's ruling): zero auto-breakouts from start of 3° approach through runway &
 * climb-out to crosswind (including closed_pattern and low < 2,500 ft or pastWindow final_turn).
 */
export const isNoAutoBreakout = (f) => (
  f.standing === 'final'
  || (f.standing === 'straight_in' && f.finalLeg !== false)
  || (f.standing === 'final_turn' && (f.pastWindow === true || f.alt < 2500))
  || f.standing === 'climb_out'
  || f.standing === 'going_around'
  || f.standing === 'crosswind'
  || f.standing === 'closed_pattern'
);

/**
 * Whether a frozen aircraft is past its pattern Window on final (Q1, the owner's ruling; TR-284):
 * centerline 'go_around' / 'move_over' fires on final; pre-Window high final_turn conflicts break out.
 */
const isPastWindowFinal = (f) => (f.standing === 'final' && f.pastWindow !== false)
  || (f.standing === 'straight_in' && f.finalLeg !== false && f.pastWindow === true)
  || (f.standing === 'final_turn' && (f.pastWindow === true || f.alt < 2500));

/**
 * The move for an aircraft that must get out of the way (Q1, the owner's ruling; TR-284 Bug #4):
 * 'move_over' / 'go_around' on final, 'breakout' strictly in pre-final pattern/rejoin.
 */
const skillMove = (f) => (isPastWindowFinal(f) ? 'go_around' : 'breakout');

/**
 * Giving way by Layer 1 rules (Q1, Q2b, BUG-18, BUG-20, RULE-01, RULE-06, TR-284 Bug #4):
 *  - climb_out (ALL altitudes, no 2,500 ft cap): < 100 ft AGL -> null; offsetClimb -> 'hold_offset';
 *    inDepartureCorridor & not already moved over -> 'move_over'; else 'bank_away' (never 'breakout').
 *  - crosswind / going_around: 'hold_offset' if offsetClimb, else 'bank_away' (never 'breakout').
 *  - closed_pattern: 'bank_away' (never 'breakout').
 *  - initial (Q2b): Grob 'move_over_break' when enabled else 'fly_through'; Harvard 'fly_through'.
 *  - break: 'fly_through'.
 *  - final / lined-up straight-in (finalLeg !== false) / low or pastWindow final_turn: ALWAYS 'move_over' (never 'breakout').
 */
const giveWayMove = (g, h, options = {}) => {
  if (g.standing === 'climb_out') {
    if (g.alt < THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt) return null;
    if (g.offsetClimb) return 'hold_offset';
    if (g.inDepartureCorridor && !g.alreadyMovedOver) return 'move_over';
    return 'bank_away';
  }
  if (g.standing === 'crosswind' || g.standing === 'going_around') {
    return g.offsetClimb ? 'hold_offset' : 'bank_away';
  }
  if (g.standing === 'closed_pattern') return 'bank_away';
  if (g.standing === 'initial') {
    return (options.grobInitialMoveOver !== false && g.ownMoves) ? 'move_over_break' : 'fly_through';
  }
  if (g.standing === 'break') return 'fly_through';
  if (g.standing === 'final' || (g.standing === 'straight_in' && g.finalLeg !== false)) return 'move_over';
  if (g.standing === 'final_turn' && (g.pastWindow === true || g.alt < 2500)) return 'move_over';
  const hOnFinalOrPfl = h.standing === 'pfl' || h.standing === 'final_turn' || h.standing === 'final'
    || h.standing === 'going_around' || (h.standing === 'straight_in' && h.finalLeg !== false);
  const base = skillMove(g);
  return base === 'go_around' && hOnFinalOrPfl ? 'move_over' : base;
};

/**
 * The last-moment move (TR-284 Bug #4): PFL, going_around, move_over_break, breakout, fly_through, climb_out,
 * crosswind, closed_pattern, and climb_high_key bank away (never flinch -> breakout in the forbidden zone);
 * final, lined-up straight-in, and low/pastWindow final_turn move over toward 29R; anyone else flinches then breaks out.
 */
const evasiveMove = (f) => {
  if (f.standing === 'climb_out' && f.alt < THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt) return null;
  if (f.standing === 'pfl' || f.standing === 'going_around' || f.standing === 'move_over_break'
    || f.standing === 'breakout' || f.standing === 'fly_through' || f.standing === 'climb_out'
    || f.standing === 'crosswind' || f.standing === 'closed_pattern'
    || f.standing === 'climb_high_key') return moveFor(f, 'bank_away');
  const doMoveOver = isPastWindowFinal(f)
    || f.standing === 'final'
    || (f.standing === 'straight_in' && f.finalLeg !== false);
  return moveFor(f, doMoveOver ? 'move_over' : 'flinch');
};

/**
 * The moves by type (Traffic spec 4.19 item 6; TR-159; BUG-01: CT-102B keeps dedicated 'fly_through'; BUG-10 & RULE-04a:
 * CT-102B enables 'climb_breakout' straight through to 4,000 ft so Grob fly-throughs give way cleanly to outer downwind).
 */
const MOVES_BY_TYPE = Object.freeze({
  go_around: 'go_around', low_approach: 'low_approach', move_over: 'move_over', fly_through: 'fly_through', move_over_break: 'move_over_break',
  flinch: 'bank_away', bank_away: 'bank_away',
  breakout: 'breakout', climb_breakout: 'climb_breakout',
});
const moveFor = (f, move) => (f.ownMoves ? (MOVES_BY_TYPE[move] ?? null) : move);

/** The words for a move in a rule's text. */
const MOVE_WORDS = Object.freeze({ breakout: 'breakout', climb_breakout: 'climb and breakout', low_approach: 'low approach', move_over: 'move-over', fly_through: 'fly-through', go_around: 'go-around', move_over_break: 'move-over and break' });

/**
 * A row of the table given by type (MOVES_BY_TYPE): the giver's move for its type.
 * BUG-16: never swap a Layer 1 move onto right-of-way `holder` when `giver` is already executing an active Layer 1
 * separation move (breakout, going_around, move_over_break, fly_through) — kills 0.5 s mutual-breakout swaps (6/9 collisions).
 * BUG-20: never issue Layer 1 moves to an aircraft still on takeoff roll (< 100 ft AGL).
 */
function byType(row, giver, holder, swap = true, options = {}) {
  if (!row.move || (giver.standing === 'climb_out' && giver.alt < THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt)) {
    return { ...row, move: null };
  }
  // TR-242 (the owner's ruling): centerline climb-out has right of way over an offset move-over returning to centerline.
  // TR-260 Catch B: airborne lower departure-corridor aircraft (`>= 100 ft AGL`) moves over beneath higher stacked traffic.
  // Allow both `hold_offset` and departure-corridor `move_over` even while still in `going_around`; never swap onto the holder.
  const isDepMoveOver = row.move === 'move_over'
    && Boolean(giver.inDepartureCorridor)
    && DEP_LO_STANDINGS.has(giver.standing)
    && giver.alt >= THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt;
  if ((row.move === 'hold_offset' && giver.offsetClimb) || isDepMoveOver) return { ...row, move: row.move };
  const busyNow = !CAN_MOVE.has(giver.standing);
  const move = busyNow ? null : moveFor(giver, row.move);
  if (move) return { ...row, move };
  // BUG-16: if giver is already separating (e.g. entered breakout/go_around 0.5 s ago), do NOT swap onto holder.
  if (ACTIVE_SEPARATION_STANDINGS.has(giver.standing)) return { ...row, move: null };
  if (swap && CAN_MOVE.has(holder.standing)) {
    const other = moveFor(holder, giveWayMove(holder, giver, options));
    const why = busyNow ? 'can\'t be told a move now' : `has no ${MOVE_WORDS[row.move] ?? row.move}`;
    if (other) return { giver: holder.id, holder: giver.id, move: other, rule: `${row.rule}; the ${giver.type ?? 'aircraft'} ${why}, so the other gives way` };
  }
  return { ...row, move: null };
}

/**
 * TR-159 (Traffic spec 4.19 item 6; review Q4 (a); a working answer, not yet confirmed with the owner), between two
 * aircraft flying different patterns, after the rows that match (PFL, fly-through, joining, straight-in). Heights are
 * each one's own pattern height (patternHeightFt) within the shared ±100 ft margin (DECONFLICT.higherByFt):
 *  - one climbing or coming down through the other's pattern (100 ft or more off its own height, on the other's side),
 *    and not past its perch (final turn or final) or on a 2,700 ft straight-in (BUG-18), gives way to one that is not
 *    (excluded when BOTH aircraft are below both pattern altitudes, BUG-18);
 *  - one past its perch (final turn or final) has right of way over one that is not;
 *  - one established in its own pattern at its own height has right of way over one that is not;
 *  - both established, each in its own pattern at its own height: nobody gives way by the book (giver null).
 */
function acrossPatterns(a, b, options = {}) {
  const pick = (giver, holder, move, rule) => ({ giver: giver.id, holder: holder.id, move, rule });
  const nomA = a.nominalAltFt ?? a.alt;
  const nomB = b.nominalAltFt ?? b.alt;
  const minPatFt = Math.min(a.ownPatternFt, b.ownPatternFt);
  const bothBelowPatterns = nomA < minPatFt - DECONFLICT.higherByFt && nomB < minPatFt - DECONFLICT.higherByFt;
  const through = (f, o) => !bothBelowPatterns
    && f.standing !== 'final' && f.standing !== 'final_turn' && f.standing !== 'straight_in'
    && Math.sign(o.ownPatternFt - f.ownPatternFt) * ((f.nominalAltFt ?? f.alt) - f.ownPatternFt) >= DECONFLICT.higherByFt;
  const established = (f) => f.onOwnPattern && !f.joining && IN_PATTERN.has(f.standing) && Math.abs((f.nominalAltFt ?? f.alt) - f.ownPatternFt) < DECONFLICT.higherByFt;
  const pastPerch = (f) => f.standing === 'final_turn' || f.standing === 'final';
  // On climb-out (TR-163 engineering rule), default live app uses Layer 1 bank_away above 100 ft AGL; in Rev 2 strict
  // SMM baseline (`options.climbOutRuleBankAway === false`, Gate 2 G2 Option A), Layer 1 returns null (no invented pilot
  // rule; convergence logs as Tier 2b Tower HITL demand while Layer 2 keeps bank_away instead of 60 deg flinch).
  const climbOutMove = (g) => (options.climbOutRuleBankAway !== false && g.alt >= THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt ? 'bank_away' : null);
  const giveWay = (g, h, rule) => pick(g, h, g.standing === 'climb_out' ? climbOutMove(g) : giveWayMove(g, h, options), rule);
  const ta = through(a, b), tb = through(b, a);
  if (ta !== tb) return ta ? giveWay(a, b, 'through the other pattern gives way') : giveWay(b, a, 'through the other pattern gives way');
  if (ta) return null;
  const pa = pastPerch(a), pb = pastPerch(b);
  if (pa !== pb) return pa ? giveWay(b, a, 'past the perch has right of way') : giveWay(a, b, 'past the perch has right of way');
  if (pa) return null;
  const ea = established(a), eb = established(b);
  if (ea && eb) {
    const dz = nomA - nomB;
    let g, h;
    if (Math.abs(dz) >= DECONFLICT.higherByFt) [g, h] = dz > 0 ? [a, b] : [b, a];
    else if (isDownwindStand(a.standing) && isDownwindStand(b.standing)
      && Number.isFinite(a.rwyAlongFt) && Number.isFinite(b.rwyAlongFt)
      && Math.abs(a.rwyAlongFt - b.rwyAlongFt) > 1) {
      [g, h] = a.rwyAlongFt > b.rwyAlongFt ? [a, b] : [b, a];
    } else if ((a.standing === 'outer_downwind') !== (b.standing === 'outer_downwind')) {
      [g, h] = a.standing === 'outer_downwind' ? [a, b] : [b, a];
    } else {
      [g, h] = a.id > b.id ? [a, b] : [b, a];
    }
    return giveWay(g, h, 'each established in its own pattern — single giver yields');
  }
  if (ea !== eb) return ea ? giveWay(b, a, 'established in its own pattern has right of way') : giveWay(a, b, 'established in its own pattern has right of way');
  return null;
}

/**
 * Who gives way between two frozen aircraft, and how. Returns { giver, holder, move, rule } with giver and
 * holder ids, or { giver: null, rule } when no one can (two PFLs). The same answer whichever is `p` or `q`.
 */
export function rightOfWay(p, q, options = {}) {
  const [a, b] = p.id < q.id ? [p, q] : [q, p];
  const { row, swap } = bookRow(a, b, options);
  if (!row.giver) return row;
  const [g, h] = row.giver === a.id ? [a, b] : [b, a];
  return byType(row, g, h, swap, options);
}

/**
 * Two frozen aircraft on the same final (TR-195, Rev 2 G5): each past its perch (final_turn, final, or lined up on a
 * straight-in final) to the same runway threshold (`finalFrom`), and not dead level along it.
 */
// Two patterns' thresholds this close are the same runway's (an engineering choice: a moved design's point rounding).
const SAME_THRESHOLD_FT = 50;
function sameFinal(a, b) {
  const fa = a.finalFrom, fb = b.finalFrom;
  if (!fa || !fb || Math.hypot(fa.x - fb.x, fa.y - fb.y) > SAME_THRESHOLD_FT) return false;
  const ra = Number.isFinite(fa.remFt) ? fa.remFt : fa.ft;
  const rb = Number.isFinite(fb.remFt) ? fb.remFt : fb.ft;
  return ra !== rb || a.standing !== b.standing;
}

/**
 * Of two aircraft on the same final, the one behind: prefers actual remaining path distance (`remFt`) so an extended
 * final rolled out far behind a tight final_turn is never misordered (Rev 2 G5), falling back to standing/straight-line.
 */
function behindOnFinal(a, b) {
  const fa = a.finalFrom, fb = b.finalFrom;
  if (Number.isFinite(fa.remFt) && Number.isFinite(fb.remFt) && fa.remFt !== fb.remFt) {
    return fa.remFt > fb.remFt ? a : b;
  }
  if (a.standing !== b.standing) return a.standing === 'final_turn' ? a : b;
  return fa.ft > fb.ft ? a : b;
}

/**
 * A CT-156 (a type flying Pattern 1) catching up a Grob (a type with its own pattern), both lined up on final of a
 * straight-in (the co-author's ruling, issue log G-52, TR-210): the CT-156, if it is the one behind (further from the
 * threshold), else null. Each one's `siFinalFt` is set by freeze only for a straight-in lined up on final.
 */
function siCatchUp(a, b) {
  if (!Number.isFinite(a.siFinalFt) || !Number.isFinite(b.siFinalFt) || a.ownMoves === b.ownMoves) return null;
  const [harvard, grob] = a.ownMoves ? [b, a] : [a, b];
  return harvard.siFinalFt > grob.siFinalFt ? { harvard, grob } : null;
}

/** The table's row for two frozen aircraft `a` and `b` (in callsign order), before the moves by type: { row, swap }. */
function bookRow(a, b, options = {}) {
  const pick = (giver, holder, move, rule, swap = true) => ({ row: { giver: giver.id, holder: holder.id, move, rule }, swap });
  const sa = a.standing, sb = b.standing;
  // R3, R6: the PFL keeps right of way. Two PFLs never meet by rule (WFO S2 art 403 para 1d).
  if (sa === 'pfl' || sb === 'pfl') {
    if (sa === sb) return { row: { giver: null, rule: 'two PFLs' } };
    const [g, h] = sa === 'pfl' ? [b, a] : [a, b];
    // TR-284 Artifact #8: a fly-through vs a descending PFL above it must NEVER climb_breakout straight up into the PFL.
    const move = g.standing === 'initial' || g.standing === 'break' ? 'fly_through'
      : g.standing === 'fly_through' ? 'bank_away' : giveWayMove(g, h, options);
    return pick(g, h, move, 'PFL has right of way');
  }
  // R2: downwind has right of way over a fly-through, which climbs straight ahead above pattern height and
  // then breaks out (WFO S2 art 401 para 9 Note 1; SMM 4.28 para 67; the owner's card, Q4; BUG-10 & BUG-16: swap=false).
  const downwind = (s) => s === 'inner_downwind' || s === 'outer_downwind';
  if (sa === 'fly_through' && downwind(sb)) return pick(a, b, 'climb_breakout', 'downwind over fly-through', false);
  if (sb === 'fly_through' && downwind(sa)) return pick(b, a, 'climb_breakout', 'downwind over fly-through', false);
  // TR-242 (the owner's ruling): centerline climb-out / runway pass ALWAYS has right of way over an offset
  // move-over / left-of-left aircraft (+897 / -897 ft) returning to 29L centerline; never break out the centerline ship.
  if (a.offsetClimb !== b.offsetClimb) {
    const [offAc, clAc] = a.offsetClimb ? [a, b] : [b, a];
    if (clAc.standing === 'climb_out' || clAc.standing === 'going_around' || clAc.standing === 'initial' || clAc.standing === 'fly_through') {
      return pick(offAc, clAc, 'hold_offset', 'centerline climb-out has right of way over offset return', false);
    }
  }
  // TR-260 Catch B: in the departure corridor (`alongFt >= 0`, `|crossFt| < 1,500`, aligned within 45 deg of 29L),
  // a safely airborne lower departure/go-around (`>= 100 ft AGL`) moves over beneath higher stacked traffic; never swap onto blind upper ship.
  const isDepUnder = (lo, hi) => DEP_LO_STANDINGS.has(lo.standing)
    && Boolean(lo.inDepartureCorridor)
    && lo.alt >= THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt
    && DEP_HI_STANDINGS.has(hi.standing)
    && Boolean(hi.inRunwayCorridor)
    && ((hi.nominalAltFt ?? hi.alt) - (lo.nominalAltFt ?? lo.alt)) >= DECONFLICT.higherByFt;
  if (isDepUnder(a, b)) return pick(a, b, a.alreadyMovedOver ? null : 'move_over', 'lower departure-corridor aircraft moves over beneath higher traffic', false);
  if (isDepUnder(b, a)) return pick(b, a, b.alreadyMovedOver ? null : 'move_over', 'lower departure-corridor aircraft moves over beneath higher traffic', false);
  // Against all other traffic, a fly-through holds course until clear of the runway corridor (TR-223); Layer 2 bank_away still protects both aircraft.
  if (sa === 'fly_through' || sb === 'fly_through') {
    return { row: { giver: null, rule: 'fly-through holds course until clear' }, swap: false };
  }
  // R1 (SMM 4.5 para 8, 4.15 para 35; TR-242 the owner's ruling): aircraft established in the pattern (or on SI base/final
  // north of the Outer Downwind T-intersection) ALWAYS have right of way over rejoin-line aircraft (`joining`), for both Grob & Harvard (`swap: false`).
  const hasPatternRow = (s) => IN_PATTERN.has(s) || s === 'straight_in';
  if (sa === 'joining' && hasPatternRow(sb)) return pick(a, b, 'breakout', 'pattern over joining', false);
  if (sb === 'joining' && hasPatternRow(sa)) return pick(b, a, 'breakout', 'pattern over joining', false);
  // R4, R5: the perch is the point of no return (the owner's card, Q1). Before it the aircraft about to perch
  // breaks out; past it the straight-in moves over toward 29R ONLY when lined up on finalLeg (BUG-18: else breakout).
  if (sa === 'straight_in' || sb === 'straight_in') {
    if (sa === 'straight_in' && sb === 'straight_in') {
      // A CT-156 catching up a Grob on final of a straight-in (TR-210): move over, low approach.
      const catchUp = options.siCatchUpLowApproach ? siCatchUp(a, b) : null;
      if (catchUp) return pick(catchUp.harvard, catchUp.grob, 'move_over', 'catching a Grob on the straight-in final: move over, low approach');
      // BUG-18 (AIF 26-02 Amdt 2 para 3h.ii; TR-284 Bug #4): mixed SI gives Harvard priority; lined-up Grob moves over, pre-final breaks out.
      if (a.ownMoves !== b.ownMoves && !sameFinal(a, b)) {
        const [harvard, grob] = a.ownMoves ? [b, a] : [a, b];
        return pick(grob, harvard, grob.finalLeg !== false ? 'move_over' : 'breakout', 'Harvard straight-in priority (AIF 3h.ii)', false);
      }
    } else {
      const [s, o] = sa === 'straight_in' ? [a, b] : [b, a];
      const siMove = s.finalLeg !== false ? 'move_over' : 'breakout';
      if (o.standing === 'inner_downwind' && o.perchAnyway) return pick(s, o, siMove, 'aircraft perching ahead did not extend');
      if (o.standing === 'inner_downwind') return pick(o, s, 'breakout', 'straight-in over an aircraft about to perch');
      if (o.standing === 'final_turn' || o.standing === 'final') {
        if (!(sameFinal(a, b) && behindOnFinal(a, b) === o)) return pick(s, o, siMove, 'final turn over straight-in');
      }
    }
  }
  // TR-195 (the owner's ruling): on the same final the one behind gives way, whoever it is, before acrossPatterns
  // and the tie-breakers below (so a leading Harvard on straight-in final is never told to go around ahead of a trailing Grob).
  if (sameFinal(a, b)) {
    const g = behindOnFinal(a, b), h = g === a ? b : a;
    return pick(g, h, giveWayMove(g, h, options), 'on the same final the one behind goes around');
  }
  // Q1 (the owner's ruling): past the perch (final_turn / final) has right of way over initial / break
  // for ALL pairs (same-fleet & mixed) before height / right-of-way tie-breakers (fixes G10 final_turn vs G4 initial).
  const pastPerch = (f) => f.standing === 'final_turn' || f.standing === 'final';
  const onInitOrBreak = (f) => f.standing === 'initial' || f.standing === 'break';
  if (pastPerch(a) && onInitOrBreak(b)) return pick(b, a, giveWayMove(b, a, options), 'past the perch has right of way', false);
  if (pastPerch(b) && onInitOrBreak(a)) return pick(a, b, giveWayMove(a, b, options), 'past the perch has right of way', false);
  // Between the two patterns (TR-159): established over through, established over joining (acrossPatterns). These rows
  // name who gives way, so its type's move is not handed to the other (byType `swap` false).
  if (a.patternId !== b.patternId && Number.isFinite(a.ownPatternFt) && Number.isFinite(b.ownPatternFt)) {
    const across = acrossPatterns(a, b, options);
    if (across) return { row: across, swap: false };
  }
  // No rule (the owner's ruling): the higher aircraft moves; at the same height, overtaking aircraft gives way (BUG-21:
  // HCA < 70 deg, est.), converging aircraft on the right has right of way, and true head-on (HCA >= 150 deg, est.) uses callsign order.
  const dz = (a.nominalAltFt ?? a.alt) - (b.nominalAltFt ?? b.alt);
  if (Math.abs(dz) >= DECONFLICT.higherByFt) {
    const [g, h] = dz > 0 ? [a, b] : [b, a];
    return pick(g, h, giveWayMove(g, h, options), 'higher aircraft moves');
  }
  const hA = compassDegToHeadingRad(a.trackDeg), hB = compassDegToHeadingRad(b.trackDeg);
  const hca = headingCrossAngleDeg(hA, hB);
  if (Number.isFinite(hca) && hca < 70) {
    // BUG-21: same-direction in-trail overtake (CAR 602.19 est. < 70 deg HCA): trailing aircraft yields to aircraft ahead.
    const aAheadOfB = Math.abs(relativeBearingDeg({ x: b.x, y: b.y, hdg: hB }, a)) < 90;
    const bAheadOfA = Math.abs(relativeBearingDeg({ x: a.x, y: a.y, hdg: hA }, b)) < 90;
    if (bAheadOfA !== aAheadOfB) {
      const [g, h] = bAheadOfA ? [a, b] : [b, a];
      return pick(g, h, giveWayMove(g, h, options), 'overtaking aircraft gives way');
    }
  }
  if (!Number.isFinite(hca) || hca < 150) {
    const rightOf = (from, to) => {
      const brg = Math.atan2(to.x - from.x, to.y - from.y) * 180 / Math.PI;
      const rel = wrapDeg180(brg - from.trackDeg);
      return rel > 0 && rel < 180;
    };
    const aSeesRight = rightOf(a, b), bSeesRight = rightOf(b, a);
    if (aSeesRight !== bSeesRight) {
      const [g, h] = aSeesRight ? [a, b] : [b, a];
      return pick(g, h, giveWayMove(g, h, options), 'aircraft on the right has right of way');
    }
  }
  return pick(b, a, giveWayMove(b, a, options), 'same height, head-on: callsign order');
}

/** How far a straight-in at `a` tracking `trackDeg` is short of the threshold `th` when lined up on final toward `dep`, ft; else undefined. */
function straightInFinalFt(a, trackDeg, th, dep) {
  if (![th?.x, th?.y, dep?.x, dep?.y].every(Number.isFinite)) return undefined;
  const len = Math.hypot(dep.x - th.x, dep.y - th.y);
  if (!(len > 0)) return undefined;
  const ux = (dep.x - th.x) / len, uy = (dep.y - th.y) / len;
  const alongFt = (a.x - th.x) * ux + (a.y - th.y) * uy, acrossFt = Math.abs((a.x - th.x) * uy - (a.y - th.y) * ux);
  const offDeg = Math.abs(wrapDeg180(trackDeg - Math.atan2(ux, uy) * 180 / Math.PI));
  return alongFt < 0 && linedUp(acrossFt, offDeg, { maxAcrossFt: 2000, maxOffDeg: 30 }) ? -alongFt : undefined;
}

/**
 * Freezes what the decision needs from each aircraft and predicts where it will be every second over the
 * rules' look-ahead: along its path when it has one (`pathOf(a)` gives { route, options } or null), straight on
 * otherwise. `patternOf(a)` gives the pattern route its type flies lap after lap (sim.js patternFor), for that
 * pattern's height; without it each pattern's own is used (patternHeightFt). Aircraft with a non-finite number are
 * left out (design section 5): never an error.
 */
export function freeze(aircraft, pathOf, routeOf, patternOf = () => null, options = {}) {
  const out = [];
  const lookAhead = effectiveLookAhead(options.reactionDelaySec);
  const n = Math.round(lookAhead.rulesSec / DECONFLICT.sampleSec);
  for (const a of aircraft) {
    if (!a.active || a.landed || a.taxi || a.ground || a.onGround || a.status === 'waiting') continue;
    const gsFtps = ktToFtps(a.gsKt ?? a.groundSpeedKt ?? a.iasKt ?? 0);
    // BUG-12: advance path sampling along true path ground speed (never joinGsKt!) so freeze() never double-counts startJoin velocity.
    const pathGsFtps = ktToFtps(a.pathGsKt ?? a.gsKt ?? a.groundSpeedKt ?? a.iasKt ?? 0);
    const trackDeg = a.trackDeg ?? a.headingDeg;
    if (![a.x, a.y, a.alt, gsFtps, pathGsFtps, trackDeg].every(Number.isFinite)) continue;
    const climb = Number.isFinite(a.climbFtps) ? a.climbFtps : 0;
    const nominalAltFt = nominalAltOf(a);
    const nominalClimbFtps = nominalClimbOf(a);
    const path = pathOf(a);
    const route = routeOf(a);
    const track = [];
    let builtFromPath = false;
    // A coupled #2 is predicted along Lead's path at Lead's distance (sim.js pathOf returns `{ ...lp, distFt: lead.distFt }`),
    // so #2's own routeId/distFt never change; every other aircraft uses its own distFt (TR-284, the review P2 #18).
    const pathDistFt = Number.isFinite(path?.distFt) ? path.distFt : a.distFt;
    if (path && Number.isFinite(pathDistFt)) {
      // Along the path at true path ground speed; any non-sideStep gap closes over the join (or 5 s, an estimate),
      // while an active bank-away sideStep is propagated accurately via sideStepAt (Rev 2 G2 — prevents phantom 5 s snap-back).
      const rp = routePath(path.route, path.options);
      const rpts = path.route.points;
      const p0 = posOnResolvedPath(rp, rpts, pathDistFt);
      const st = a.sideStep;
      const step0 = st ? sideStepAt(st).d : 0;
      const latX = Number.isFinite(a.pilot?.latOffX) && a.pilot.latOffX !== 0 ? a.pilot.latOffX : 0;
      const latY = Number.isFinite(a.pilot?.latOffY) && a.pilot.latOffY !== 0 ? a.pilot.latOffY : 0;
      const offX = latX ? a.x - p0.x - (st ? st.ux * step0 : 0) - latX : a.x - p0.x - (st ? st.ux * step0 : 0);
      const offY = latY ? a.y - p0.y - (st ? st.uy * step0 : 0) - latY : a.y - p0.y - (st ? st.uy * step0 : 0);
      // TR-284 Artifact #1: if an aircraft is > 1,500 ft (est.) off its nominal path point with no active joinOffset
      // (stale distFt on an off-rail formation/rejoin aircraft), NEVER project a 5-second Mach-2 snap-back beam!
      if (a.joinOffset || Math.hypot(offX, offY) <= 1500) {
        builtFromPath = true;
        // Persistent student altitude-hold wander (TR-225) is separated from transient join/ripple offZ so Layer 1
        // predicts true wandered altitude on level legs (>= 2,550 ft) without altering bit-exact arithmetic when biasZ === 0.
        const biasZ = Number.isFinite(a.altBiasCurrentFt) && a.altBiasCurrentFt !== 0 ? a.altBiasCurrentFt : 0;
        const offZ = biasZ ? a.alt - ((p0.alt ?? a.alt) + biasZ) : a.alt - (p0.alt ?? a.alt);
        const closeSec = a.joinOffset ? Math.max(1, (a.joinOffset.T ?? 5) - (a.joinOffset.t ?? 0)) : 5;
        // Past the end of a path that ends (a straight-in at the runway, a flown move) it runs straight on along
        // the last leg, as it really does (down the runway, or onto its next route), rather than stopping there.
        const endFt = isClosedRoute(path.route) ? Infinity : rp.lengthFt;
        const at = (d) => {
          if (d <= endFt) return posOnResolvedPath(rp, rpts, d);
          const e = posOnResolvedPath(rp, rpts, endFt), r = (e.headingDeg ?? trackDeg) * Math.PI / 180;
          return { ...e, x: e.x + (d - endFt) * Math.sin(r), y: e.y + (d - endFt) * Math.cos(r) };
        };
        const wind = options.wind;
        const hasWind = Number.isFinite(wind?.windKt) && wind.windKt > 0 && Number.isFinite(wind?.windFromDeg);
        const kiasAt = (d, p) => {
          const dOwn = rp.closed && rp.lengthFt > 0 ? ((d % rp.lengthFt) + rp.lengthFt) % rp.lengthFt : d;
          const own = ownKiasAt(a, path.route, dOwn);
          if (Number.isFinite(own)) return own;
          if (Number.isFinite(p?.kt)) return p.kt;
          if (Number.isFinite(a.iasKt)) return a.iasKt;
          return null;
        };
        // TR-241: O(1) fast path on calm air or steady straight segments; step local windTriangle GS on turning/speed-changing legs.
        let useWindStep = false;
        if (hasWind) {
          const dMid = pathDistFt + pathGsFtps * lookAhead.rulesSec * 0.5;
          const dEnd = pathDistFt + pathGsFtps * lookAhead.rulesSec;
          const pMid = at(dMid);
          const pEnd = at(dEnd);
          const h0 = Number.isFinite(p0.headingDeg) ? p0.headingDeg : trackDeg;
          const k0 = kiasAt(pathDistFt, p0);
          const kMid = kiasAt(dMid, pMid);
          const kEnd = kiasAt(dEnd, pEnd);
          const sameSteadySeg = pEnd.seg === p0.seg && pMid.seg === p0.seg
            && Math.abs(wrapDeg180((Number.isFinite(pMid.headingDeg) ? pMid.headingDeg : h0) - h0)) < 2
            && Math.abs(wrapDeg180((Number.isFinite(pEnd.headingDeg) ? pEnd.headingDeg : h0) - h0)) < 2
            && Number.isFinite(k0) && Number.isFinite(kMid) && Number.isFinite(kEnd)
            && Math.abs(kMid - k0) < 2
            && Math.abs(kEnd - k0) < 2;
          useWindStep = !sameSteadySeg;
        }
        let dCur = pathDistFt;
        for (let i = 0; i <= n; i++) {
          const tSec = i * DECONFLICT.sampleSec;
          const p = useWindStep ? (i === 0 && pathDistFt <= endFt ? p0 : at(dCur)) : at(pathDistFt + pathGsFtps * tSec);
          const k = Math.max(0, 1 - tSec / closeSec);
          const stT = st ? st.t + tSec : 0;
          const sd = st ? ((st.holdUntilClear && !st.returning) || stT < st.outSec + st.backSec ? sideStepAt({ ...st, t: stT }).d : 0) : 0;
          const pAlt = Number.isFinite(p.alt) ? p.alt : a.alt;
          const needPhase = biasZ !== 0 || latX !== 0 || latY !== 0;
          const pPhase = needPhase
            ? (p.phase
              ?? (path.route.points?.length ? path.route.points[Math.min(p.seg ?? 0, path.route.points.length - 1)]?.phase : undefined)
              ?? a.phase)
            : undefined;
          let z;
          if (biasZ === 0) {
            z = pAlt + offZ * k;
          } else {
            const persistBias = a.flown?.kind !== 'pfl' && LEVEL_WANDER_PHASES.has(pPhase) && pAlt >= 2550;
            z = pAlt + (persistBias ? biasZ : biasZ * k) + offZ * k;
          }
          let tx, ty;
          if (latX === 0 && latY === 0) {
            tx = p.x + offX * k + (st ? st.ux * sd : 0);
            ty = p.y + offY * k + (st ? st.uy * sd : 0);
          } else {
            const persistLat = a.flown?.kind !== 'pfl'
              && pPhase !== 'final' && pPhase !== 'flare' && pPhase !== 'tg_roll' && pPhase !== 'taxi'
              && pAlt > THRESHOLD_DATA_ELEV_FT + 50;
            const latMult = persistLat ? 1 : k;
            tx = p.x + offX * k + latX * latMult + (st ? st.ux * sd : 0);
            ty = p.y + offY * k + latY * latMult + (st ? st.uy * sd : 0);
          }
          track.push({
            x: tx,
            y: ty,
            z,
          });
          if (useWindStep && i < n) {
            const localTrackDeg = Number.isFinite(p.headingDeg) ? p.headingDeg : trackDeg;
            const rawKias = kiasAt(dCur, p);
            const localKias = Number.isFinite(rawKias) ? rawKias : 120;
            const localTasKt = Math.max(1, iasToTasKt(localKias, pAlt));
            const wt = windTriangle(localTrackDeg, localTasKt, wind.windFromDeg, wind.windKt);
            const localGsFtps = ktToFtps(wt.canHoldTrack ? Math.max(wt.groundSpeedKt, 10) : 10);
            dCur += localGsFtps * DECONFLICT.sampleSec;
          }
        }
      }
    }
    if (!builtFromPath) {
      const r = trackDeg * Math.PI / 180;
      for (let i = 0; i <= n; i++) {
        const tSec = Math.min(i * DECONFLICT.sampleSec, DECONFLICT.straightLineSec);
        track.push({ x: a.x + gsFtps * Math.sin(r) * tSec, y: a.y + gsFtps * Math.cos(r) * tSec, z: a.alt + climb * tSec });
      }
    }
    if (!track.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z))) continue;
    // Its type's pattern and moves (types.js patternRouteId; TR-159): a type with a pattern of its own has its own moves.
    const patternId = typeProfile(a.type).patternRouteId;
    const ownMoves = patternId !== 'PAT1';
    const fid = a.flown?.route?.id;
    const pattern = patternOf(a);
    const th = pattern?.points?.[0];
    const dep = pattern?.points?.[1];
    const ownPatternFt = patternHeightFt(patternId, pattern);
    // Q1 (the owner's ruling) & TR-242 (the owner's ruling): runway frame for Window, Outer Downwind T-intersection, and offset climb-out.
    const hasRwyFrame = Number.isFinite(th?.x) && Number.isFinite(th?.y) && Number.isFinite(dep?.x) && Number.isFinite(dep?.y)
      && Math.hypot(dep.x - th.x, dep.y - th.y) > 0;
    const rwyOff = hasRwyFrame ? legOffsetsFt(th, dep, a) : null;
    const ownOuterOutFt = isAstraRoute(pattern)
      ? astraFor(pattern).values.patternDownwindOutFt
      : (hasRwyFrame && pattern?.points?.[5] ? Math.abs(legOffsetsFt(th, dep, pattern.points[5]).crossFt) : null);
    let standing = standingOf(a, route, ownMoves);
    const isSiJoinTarget = a.flown?.joinId === 'ENT2' || String(a.flown?.joinId ?? '').endsWith(':SI');
    const isBreakoutRejoin = fid === FLOWN_ID.BREAKOUT && a.phase === 'rejoin';
    const isOhbEntry = !fid && route?.kind === 'entry' && +route.mergeIndex > 0;
    const isSiEntry = !fid && route?.kind === 'entry' && !(+route.mergeIndex > 0);
    if (hasRwyFrame && Number.isFinite(ownOuterOutFt) && Number.isFinite(rwyOff?.crossFt)) {
      // TR-242 (the owner's ruling): Rejoin lines end at each fleet's Outer Downwind T-intersection (-12,180 ft Harvard,
      // -9,142 ft Grob default; +150 ft est. boundary buffer). South of it = 'joining'; north of it = normal pattern / SI base.
      const southOfT = rwyOff.crossFt < -ownOuterOutFt + 150;
      if (isOhbEntry || (isBreakoutRejoin && !isSiJoinTarget)) {
        standing = southOfT ? 'joining' : 'outer_downwind';
      } else if (isSiEntry || (isBreakoutRejoin && isSiJoinTarget)) {
        standing = southOfT ? 'joining' : 'straight_in';
      }
    }
    const isOffsetMove = (fid === FLOWN_ID.MOVE_OVER || fid === FLOWN_ID.LOW_APPROACH) && Math.abs(a.flown?.sideFt ?? 0) >= 250;
    const offsetClimb = Boolean(isOffsetMove && (a.phase === 'go_around' || a.phase === 'climb') && rwyOff && Math.abs(rwyOff.crossFt) >= 200);
    const rwyHdgDeg = hasRwyFrame ? compassDegFromVector(dep.x - th.x, dep.y - th.y) : null;
    const rwyTrackDiffDeg = rwyHdgDeg !== null ? Math.abs(wrapDeg180(trackDeg - rwyHdgDeg)) : Infinity;
    const rwyAlongFt = rwyOff ? rwyOff.alongFt : undefined;
    const rwyCrossFt = rwyOff ? rwyOff.crossFt : undefined;
    const inDepartureCorridor = Boolean(hasRwyFrame && rwyOff && rwyOff.alongFt >= 0 && Math.abs(rwyOff.crossFt) < 1500 && rwyTrackDiffDeg <= 45);
    const inRunwayCorridor = Boolean(hasRwyFrame && rwyOff && rwyOff.alongFt >= -3000 && Math.abs(rwyOff.crossFt) < 1500 && rwyTrackDiffDeg <= 45);
    const alreadyMovedOver = (fid === FLOWN_ID.MOVE_OVER && (!rwyOff || Math.abs(rwyOff.crossFt) >= 200 || (a.distFt ?? 0) < 1500))
      || Boolean(fid === FLOWN_ID.LOW_APPROACH && a.flown?.depHold && (a.distFt ?? 0) < (a.flown?.depHoldEndFt ?? 0));
    const joining = ownMoves && fid === FLOWN_ID.ASTRA_OVERHEAD && (standing === 'initial' || standing === 'break');
    // A straight-in lined up on final (TR-210, siCatchUp, BUG-18, RULE-06): distance short of threshold when aligned on final.
    const siFinalFt = standing === 'straight_in' ? straightInFinalFt(a, trackDeg, th, dep) : undefined;
    // BUG-18 & TR-284 Bug #4: use geometric alignment (`Number.isFinite(siFinalFt)`) uniformly (including
    // STRAIGHT_IN_FLOWN once aligned on final) so finalLeg, siFinalFt, finalFrom, and siCatchUp never disagree.
    const finalLeg = standing === 'straight_in'
      ? (Number.isFinite(th?.x) && Number.isFinite(dep?.x) ? Number.isFinite(siFinalFt)
        : (route?.points?.length >= 2 && Number.isFinite(a.distFt)
          ? a.distFt >= pointDistFt(route, route.points.length - 2, path?.options) : undefined))
      : undefined;
    // Past its perch (final turn, final, or lined up on straight-in final), the runway it is landing on and how far
    // it is from it (TR-195, sameFinal, Rev 2 G5, BUG-22 signed alongFt past threshold).
    let finalFrom = null;
    if (Number.isFinite(th?.x) && Number.isFinite(th?.y)) {
      if (standing === 'final' || standing === 'final_turn') {
        const ft = Number.isFinite(dep?.x) && Number.isFinite(dep?.y)
          ? -legOffsetsFt(th, dep, a).alongFt
          : Math.hypot(a.x - th.x, a.y - th.y);
        let remFt = ft;
        if (standing === 'final_turn' && path && Number.isFinite(a.distFt)) {
          if (isClosedRoute(path.route)) {
            const len = routeLengthFt(path.route, path.options);
            const mod = len > 0 ? ((a.distFt % len) + len) % len : 0;
            const endPt = len > 0 ? posOnRoute(path.route, len, path.options) : null;
            const tdOffsetFt = endPt ? Math.hypot(endPt.x - th.x, endPt.y - th.y) : 0;
            remFt = mod > len * 0.5 ? Math.max(0, len - mod - tdOffsetFt) : ft;
          } else {
            const endFt = routeLengthFt(path.route, path.options);
            const endPt = posOnRoute(path.route, endFt, path.options);
            const endAlong = Number.isFinite(dep?.x) && Number.isFinite(dep?.y)
              ? legOffsetsFt(th, dep, endPt).alongFt
              : -Math.hypot(endPt.x - th.x, endPt.y - th.y);
            remFt = endAlong > 0
              ? Math.max(0, endFt - a.distFt - endAlong)
              : Math.max(0, endFt - a.distFt) + Math.hypot(endPt.x - th.x, endPt.y - th.y);
          }
        }
        finalFrom = { x: th.x, y: th.y, ft, remFt };
      } else if (standing === 'straight_in' && Number.isFinite(siFinalFt)) {
        finalFrom = { x: th.x, y: th.y, ft: siFinalFt, remFt: siFinalFt };
      }
    }
    const winOutFt = windowOf(pattern ?? route)?.outFt ?? DEFAULT_WINDOW_OUT_FT;
    const pastWindow = rwyOff
      ? (rwyOff.alongFt >= -winOutFt && Math.abs(rwyOff.crossFt) < 1500)
      : (standing === 'final' ? true : a.alt <= 2400);
    // Only active short-evasion states silence Layer 1/Layer 2 via `busy` (TR-223); long moves (breakout, go_around,
    // move_over_break, fly_through) and preventive CAR 602.19 human-OODA sideSteps (`fromOoda`, TR-241) keep Layer 2 bank_away active.
    const holdIdle = Boolean(a.sideStep?.holdUntilClear && !a.sideStep.returning && a.sideStep.t >= a.sideStep.outSec);
    const busy = Boolean(a.sideStep && !a.sideStep.fromOoda) || fid === FLOWN_ID.FLINCH || fid === FLOWN_ID.CLIMB;
    const boAtT = a.spacing?.breakoutStartedAtT;
    const recentBreakout = Boolean(Number.isFinite(boAtT) && Number.isFinite(options.simTime) && (options.simTime - boAtT) >= 0 && (options.simTime - boAtT) <= 3.0);
    out.push({
      id: a.id, x: a.x, y: a.y, alt: a.alt, nominalAltFt, climbFtps: climb, nominalClimbFtps, trackDeg, headingDeg: a.headingDeg ?? trackDeg, bankDeg: a.bankDeg ?? 0,
      gsFtps, phase: a.phase ?? null, standing, onGround: Boolean(a.taxi || a.ground || a.onGround), engineFailed: Boolean(a.engineFailed),
      avoidingChuteId: a.sideStep?.withChute ?? null, offsetClimb, rwyAlongFt, rwyCrossFt, inDepartureCorridor, inRunwayCorridor, alreadyMovedOver,
      extendingDownwind: fid === FLOWN_ID.EXTEND,
      finalLeg, pastWindow, perchAnyway: a.landing?.perchRoll === 'perch', busy, holdIdle, recentBreakout, track,
      type: a.type, patternId, ownMoves, ownPatternFt, onOwnPattern: route?.id === patternId, joining, finalFrom, siFinalFt,
      // RULE-04b: align live decide() with TR-217 by including strictly level 2,500 ft climb-out/go-around (guarded by > 200 ft cutoff in plannedStack).
      // TR-271: include GULAP 2,200 / 2,400 ft MSL heights so overhead 3,000 ft Grobs & 3,500 ft Harvards stay procedurally stacked above GULAP.
      setHeightsFt: setHeightsOf(ownMoves, pattern, ownPatternFt, {
        includeClimbOutLevel: true,
        includeGulapLevels: a.phase === 'gulap' || a.routeId === 'ENT_GULAP',
      }),
      ...(a.formation ? {
        formation: {
          flightId: a.formation.flightId,
          role: a.formation.role,
          partnerId: a.formation.partnerId,
          mode: a.formation.mode,
          phase: a.formation.phase ?? null,
          coupled: Boolean(a.formation.coupled),
          splitAtT: a.formation.splitAtT ?? -1,
          splitCleared: Boolean(a.formation.splitCleared),
        },
      } : {}),
    });
  }
  return out.sort((p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));
}

/**
 * Evaluates pair `(p, q)` against the caution look-ahead cylinder, planned-stack exemption, and right-of-way table.
 * Shared cleanly by `decide()` and `findUnawareConflictsForTower()` so conflict detection has zero duplicate math.
 */
function assessPairCaution(p, q, caution, maxSec, options) {
  if (p.onGround || q.onGround || p.ground || q.ground) return null;
  if (isFormationProtectedPair(p, q, options?.simTime)) return null;
  const reachFt = (p.gsFtps + q.gsFtps) * maxSec + caution.latFt;
  if (Math.hypot(p.x - q.x, p.y - q.y) > reachFt) return null; // cannot meet within the look-ahead
  const tCaution = firstEntrySampled(p.track, q.track, caution, DECONFLICT.sampleSec);
  if (tCaution === null || tCaution > maxSec) return null; // nothing close: nothing happens
  const planned = Boolean(options.plannedStackNoMove) && plannedStack(p, q, caution, tCaution);
  const row = rightOfWay(p, q, options);
  const giver = row.giver === p.id ? p : row.giver === q.id ? q : null;
  const holder = giver === p ? q : giver === q ? p : null;
  const isPflPair = p.standing === 'pfl' || q.standing === 'pfl';
  const isHoldOffset = row.move === 'hold_offset';
  const isDepMoveOver = row.move === 'move_over'
    && Boolean(giver?.inDepartureCorridor)
    && DEP_LO_STANDINGS.has(giver?.standing)
    && giver.alt >= THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt;
  const canGiveWay = Boolean(giver && (CAN_MOVE.has(giver.standing) || (isHoldOffset && giver.offsetClimb) || isDepMoveOver));
  return { tCaution, planned, row, giver, holder, isPflPair, isHoldOffset, isDepMoveOver, canGiveWay };
}

/**
 * The decisions for this tick from the frozen aircraft: [{ id, move, layer, rule, with }], at most one per
 * aircraft, earliest conflict first. `limits` = { latFt, vertFt, cautionLatFt, cautionVertFt }.
 * `options.plannedStackNoMove` (TR-199), `options.grobInitialMoveOver` (TR-209), `options.siCatchUpLowApproach` (TR-210),
 * `options.climbOutRuleBankAway` (Rev 2 G2, default true), `options.reactionDelaySec` (Rev 2 Q4/Trap 4, default 0),
 * `options.lowWingBlindSpot` (TR-222, default false), `options.oodaPerception` + `options.awareness` (`FPO-S4`/`TR-255`).
 */
export function decide(frozen, limits, options = {}) {
  const caution = { latFt: limits.cautionLatFt, vertFt: limits.cautionVertFt };
  const red = { latFt: limits.latFt, vertFt: limits.vertFt };
  const lookAhead = effectiveLookAhead(options.reactionDelaySec);
  const oodaGate = Boolean(options.oodaPerception && options.awareness);
  const wanted = [];
  for (let i = 0; i < frozen.length; i++) {
    for (let j = i + 1; j < frozen.length; j++) {
      const p = frozen[i], q = frozen[j];
      if (p.onGround || q.onGround || p.ground || q.ground) continue;
      if (isFormationProtectedPair(p, q, options?.simTime)) continue;
      const assessed = assessPairCaution(p, q, caution, lookAhead.rulesSec, options);
      if (!assessed) continue;
      const { tCaution, planned, row, giver, holder, isPflPair, isHoldOffset, isDepMoveOver, canGiveWay } = assessed;
      // Under OODA perception ON (`FPO-D6`, `FPO-F14`), gate Layer 1 on tracked+decided awareness (exempting PFL & hold_offset).
      // When OODA perception is OFF, execute the exact untouched V2.601 path (`FPO-F23`).
      const giverBlocked = oodaGate
        ? (!isPflPair && !isHoldOffset && giver && holder && !options.awareness.canActL1(giver.id, holder.id))
        : (options.lowWingBlindSpot === true && !isHoldOffset && !isDepMoveOver && giver && holder && isOccludedByLowWing(giver, holder));
      // TR-260 Catch D: never emit a second downwind breakout/flinch against a partner that entered breakout <= 3 s ago.
      const giverDownwindSuppressed = Boolean(
        giver && holder && isDownwindStand(giver.standing) && holder.recentBreakout
        && (row.move === 'breakout' || row.move === 'flinch' || row.move === 'climb_breakout'),
      );
      // Layer 1: the one giving way flies the manual's move (its type's: a null move is none it can be given). Coupled #2 stays on Lead's wing.
      if (!planned && !giverBlocked && !giverDownwindSuppressed && canGiveWay && row.move && !giver.busy && !isCoupledWingman(giver)) {
        const l1Move = (
          options.grobExtendUnderHarvardFinal === 'extend_past_clear'
          && row.move === 'breakout'
          && giver.ownMoves
          && !holder.ownMoves
          && giver.extendingDownwind
          && giver.standing === 'inner_downwind'
          && (holder.standing === 'final_turn' || holder.standing === 'final')
        ) ? 'extend_past_clear' : row.move;
        wanted.push({ t: tCaution, id: giver.id, move: l1Move, layer: 'rules', rule: row.rule, with: holder.id });
        continue;
      }
      // Layer 2: the red still coming. The one giving way acts within the skill's look-ahead if it still can;
      // the one with right of way (or both, when no one gives way) acts at the last moment.
      // Under OODA perception ON (`FPO-F14`), require tracked OR >= startleSec visible awareness (PFL stays ungated).
      const tRed = firstEntrySampled(p.track, q.track, red, DECONFLICT.sampleSec);
      if (tRed === null) continue;
      const downwindPair = isDownwindStand(p.standing) && isDownwindStand(q.standing);
      let pairDownwindBreakoutId = null;
      if (giver && tRed <= lookAhead.skillSec && canEvade(giver) && !isCoupledWingman(giver)) {
        if (!oodaGate || isPflPair || options.awareness.canActL2(giver.id, holder.id)) {
          let mv = evasiveMove(giver);
          if (mv && isDownwindStand(giver.standing) && holder?.recentBreakout && (mv === 'flinch' || mv === 'breakout')) {
            mv = tRed <= lookAhead.holderSec ? moveFor(giver, 'bank_away') : null;
          }
          if (mv) {
            if (downwindPair && (mv === 'flinch' || mv === 'breakout')) pairDownwindBreakoutId = giver.id;
            wanted.push({
              t: tRed,
              id: giver.id,
              move: mv,
              layer: 'skill',
              rule: row.rule,
              with: holder.id,
              emergencyBankAway: tRed <= lookAhead.holderSec ? moveFor(giver, 'bank_away') : null,
            });
          }
        }
      }
      if (tRed <= lookAhead.holderSec) {
        for (const h of holder ? [holder] : [p, q]) {
          const other = h === p ? q : p;
          if (canEvade(h) && !isCoupledWingman(h) && (!oodaGate || isPflPair || options.awareness.canActL2(h.id, other.id))) {
            let mv = evasiveMove(h);
            const suppressSecond = (pairDownwindBreakoutId !== null && pairDownwindBreakoutId !== h.id && isDownwindStand(h.standing))
              || (isDownwindStand(h.standing) && other.recentBreakout);
            if (mv && suppressSecond && (mv === 'flinch' || mv === 'breakout')) {
              mv = moveFor(h, 'bank_away');
            }
            if (mv) {
              if (downwindPair && pairDownwindBreakoutId === null && (mv === 'flinch' || mv === 'breakout')) {
                pairDownwindBreakoutId = h.id;
              }
              wanted.push({
                t: tRed,
                id: h.id,
                move: mv,
                layer: 'skill',
                rule: row.rule,
                with: other.id,
                emergencyBankAway: moveFor(h, 'bank_away'),
              });
            }
          }
        }
      }
    }
  }
  wanted.sort((x, y) => x.t - y.t || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const seen = new Set();
  const byId = new Map(frozen.map((f) => [f.id, f]));
  const downwindBrokeOutIds = new Set();
  const out = [];
  for (const w of wanted) {
    if (seen.has(w.id)) continue;
    let effMove = w.move;
    const f = byId.get(w.id);
    const other = byId.get(w.with);
    // Belt-and-suspenders Bug #4 invariant (TR-284): NEVER emit breakout/flinch/climb_breakout inside the
    // final/runway/climb-out/crosswind/closed_pattern forbidden zone.
    if (f && isNoAutoBreakout(f) && (effMove === 'breakout' || effMove === 'flinch' || effMove === 'climb_breakout')) {
      if (f.standing === 'climb_out' && f.alt < THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt) continue;
      if (f.standing === 'final' || (f.standing === 'straight_in' && f.finalLeg !== false) || f.standing === 'final_turn') {
        effMove = 'move_over';
      } else if (f.offsetClimb) {
        effMove = 'hold_offset';
      } else if (f.standing === 'climb_out' && f.inDepartureCorridor && !f.alreadyMovedOver) {
        effMove = 'move_over';
      } else {
        effMove = moveFor(f, 'bank_away');
      }
      if (!effMove) continue;
    }
    const isBreak = effMove === 'breakout' || effMove === 'flinch' || effMove === 'climb_breakout';
    const isDw = Boolean(f && isDownwindStand(f.standing));
    const partnerAlreadyBreaking = Boolean(
      isDw && isBreak && other && (downwindBrokeOutIds.has(other.id) || other.recentBreakout),
    );
    if (partnerAlreadyBreaking) {
      if (w.layer === 'skill' && w.emergencyBankAway) {
        seen.add(w.id);
        out.push({ id: w.id, move: w.emergencyBankAway, layer: w.layer, rule: w.rule, with: w.with });
      }
      continue;
    }
    seen.add(w.id);
    if (isDw && isBreak) downwindBrokeOutIds.add(w.id);
    out.push({ id: w.id, move: effMove, layer: w.layer, rule: w.rule, with: w.with });
  }
  return out;
}

/**
 * Pure Tower Cab Eyes detector (`FPO-D5`, `TR-255`): returns earliest-first non-planned conflicting pairs
 * (`tCaution <= 15 s`, excluding PFL & `hold_offset`) whose eligible Layer 1 give-way pilot is not yet L1-aware,
 * so Tower can issue billed Purple Tier 2a `tower_traffic_call` point-outs.
 */
export function findUnawareConflictsForTower(frozen, limits, options = {}) {
  if (!options?.awareness || (!options.awareness.isTracked && !options.awareness.canActL1)) return [];
  const caution = { latFt: limits.cautionLatFt, vertFt: limits.cautionVertFt };
  const maxSec = Math.min(DECONFLICT.rulesLookAheadSec, effectiveLookAhead(options.reactionDelaySec).rulesSec);
  const out = [];
  for (let i = 0; i < frozen.length; i++) {
    for (let j = i + 1; j < frozen.length; j++) {
      const assessed = assessPairCaution(frozen[i], frozen[j], caution, maxSec, options);
      if (!assessed) continue;
      const { tCaution, planned, row, giver, holder, isPflPair, isHoldOffset, canGiveWay } = assessed;
      if (planned || isPflPair || isHoldOffset || !giver || !holder || !canGiveWay || !row.move || giver.busy) continue;
      const alreadyTracked = options.awareness.isTracked
        ? options.awareness.isTracked(giver.id, holder.id)
        : options.awareness.canActL1(giver.id, holder.id);
      if (!alreadyTracked) {
        out.push({ tCaution, giverId: giver.id, holderId: holder.id, rule: row.rule });
      }
    }
  }
  out.sort((a, b) => (
    a.tCaution - b.tCaution
    || (a.giverId < b.giverId ? -1 : a.giverId > b.giverId ? 1 : 0)
    || (a.holderId < b.holderId ? -1 : a.holderId > b.holderId ? 1 : 0)
  ));
  return out;
}

/**
 * Read-only Tier 2b Ad-Hoc Tower HITL Demand detector (Rev 2 Aim 2 / Q3 / G2; BUG-27 hardened): identifies
 * non-procedural conflicts that today's SMM / 2 CFFTS rules cannot settle cleanly without a Tower controller
 * (fast-behind-slow climb-out overtake aligned within 35 deg and closing, and mixed-speed fast-behind-slow catch-up on final).
 */
export function detectAdHocHitlDemands(frozen, limits, options = {}) {
  const caution = { latFt: limits.cautionLatFt, vertFt: limits.cautionVertFt };
  const lookAhead = effectiveLookAhead(options.reactionDelaySec);
  const reachFt = (p, q) => (p.gsFtps + q.gsFtps) * lookAhead.rulesSec + caution.latFt;
  const demands = [];
  for (let i = 0; i < frozen.length; i++) {
    for (let j = i + 1; j < frozen.length; j++) {
      const p = frozen[i], q = frozen[j];
      if (p.onGround || q.onGround || p.ground || q.ground) continue;
      if (isFormationProtectedPair(p, q, options?.simTime)) continue;
      if (Math.hypot(p.x - q.x, p.y - q.y) > reachFt(p, q)) continue;
      const tCaution = firstEntrySampled(p.track, q.track, caution, DECONFLICT.sampleSec);
      if (tCaution === null || tCaution > lookAhead.rulesSec) continue;
      // 1. Climb-out overtake (BUG-27): both airborne on true climb_out, tracks aligned <= 35 deg, faster behind slower and closing.
      if (p.standing === 'climb_out' && q.standing === 'climb_out'
        && p.alt >= THRESHOLD_DATA_ELEV_FT + 50 && q.alt >= THRESHOLD_DATA_ELEV_FT + 50) {
        const hP = compassDegToHeadingRad(p.trackDeg), hQ = compassDegToHeadingRad(q.trackDeg);
        const hca = headingCrossAngleDeg(hP, hQ);
        if (Number.isFinite(hca) && hca <= 35) {
          const [fast, slow] = p.gsFtps >= q.gsFtps ? [p, q] : [q, p];
          const hFast = fast === p ? hP : hQ;
          const slowAhead = Math.abs(relativeBearingDeg({ x: fast.x, y: fast.y, hdg: hFast }, slow)) < 90;
          const closingFtps = fast.gsFtps - slow.gsFtps;
          if (slowAhead && (closingFtps >= 15 || (p.ownMoves !== q.ownMoves && closingFtps >= 5))) {
            demands.push({
              kind: 'climb_out_overtake',
              actorId: fast.id,
              otherId: slow.id,
              rule: 'fast aircraft overtaking slower aircraft on climb-out (Tower HITL needed)',
            });
            continue;
          }
        }
      }
      // 2. Mixed-speed final catch-up: different fleets both established past perch / on final, faster aircraft behind.
      if (p.ownMoves !== q.ownMoves && sameFinal(p, q)) {
        const behind = behindOnFinal(p, q);
        const ahead = behind === p ? q : p;
        if (behind.gsFtps - ahead.gsFtps >= 15) {
          demands.push({
            kind: 'mixed_final_catchup',
            actorId: behind.id,
            otherId: ahead.id,
            rule: 'faster aircraft catching slower type on final (Tower spacing needed)',
          });
        }
      }
    }
  }
  return demands;
}

/**
 * Airborne parachute right-of-way (the owner's ruling; TR-247):
 * Any airborne parachute has absolute right of way (500x500 ft bubble matching TR-Q11, 15 s look-ahead).
 * Powered aircraft on final (`final`, `final_turn`, or lined-up `straight_in`, not engine-failed) go around;
 * all other airborne aircraft perform a smooth horizontal bank-away side-step (~600 ft clear, est.) and rejoin their route once clear.
 */
export function decideParachuteAvoidance(frozen, parachutes, options = {}) {
  if (!frozen?.length || !parachutes?.length) return [];
  const lookAheadSec = Number.isFinite(options.lookAheadSec) ? options.lookAheadSec : PARACHUTE_AVOID.lookAheadSec;
  const bubble = {
    latFt: Number.isFinite(options.latFt) ? options.latFt : PARACHUTE_AVOID.latFt,
    vertFt: Number.isFinite(options.vertFt) ? options.vertFt : PARACHUTE_AVOID.vertFt,
  };
  const sideStepFt = Number.isFinite(options.sideStepFt) ? options.sideStepFt : PARACHUTE_AVOID.sideStepFt;
  const sampleAt = (track, tSec) => {
    const last = track.length - 1;
    const f = Math.max(0, Math.min(last, tSec / DECONFLICT.sampleSec));
    const i0 = Math.min(last, Math.floor(f));
    const i1 = Math.min(last, i0 + 1);
    const u = f - i0;
    const a = track[i0], b = track[i1];
    return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, z: a.z + (b.z - a.z) * u };
  };
  const wanted = [];
  for (const ch of parachutes) {
    if (!ch || !ch.track?.length) continue;
    const chGs = Number.isFinite(ch.gsFtps) ? ch.gsFtps : 0;
    for (const p of frozen) {
      if (!p || p.onGround || p.standing === 'on_ground' || !p.track?.length || p.avoidingChuteId === ch.id) continue;
      if (p.standing === 'climb_out' && p.alt < THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt) continue;
      const pGs = Number.isFinite(p.gsFtps) ? p.gsFtps : 0;
      const reach = (pGs + chGs) * lookAheadSec + bubble.latFt;
      if (Math.hypot(p.x - ch.x, p.y - ch.y) > reach) continue;
      const tHit = firstEntrySampled(p.track, ch.track, bubble, DECONFLICT.sampleSec);
      if (tHit === null || tHit > lookAheadSec) continue;
      const phase = p.phase ?? p.standing;
      const onFinal = phase === 'final' || phase === 'final_turn'
        || (phase === 'straight_in' && p.standing !== 'joining' && p.finalLeg !== false);
      if (onFinal && !p.engineFailed) {
        wanted.push({ t: tHit, id: p.id, move: 'go_around', layer: 'rules', rule: 'parachute_avoidance', with: ch.id });
        continue;
      }
      const pAtHit = sampleAt(p.track, tHit);
      const chAtHit = sampleAt(ch.track, tHit);
      const lastP = p.track.length - 1;
      const i0 = lastP > 0 ? Math.max(0, Math.min(lastP - 1, Math.floor(tHit / DECONFLICT.sampleSec))) : 0;
      let vx = lastP > 0 ? p.track[i0 + 1].x - p.track[i0].x : 0;
      let vy = lastP > 0 ? p.track[i0 + 1].y - p.track[i0].y : 0;
      let vMag = Math.hypot(vx, vy);
      if (vMag < 1e-6) {
        const u = unitVectorFromCompassDeg(p.trackDeg ?? p.headingDeg ?? 0);
        vx = u.x;
        vy = u.y;
        vMag = 1;
      }
      // Right-hand perpendicular to velocity in (x east, y north): (vy, -vx).
      const dotRight = (chAtHit.x - pAtHit.x) * vy - (chAtHit.y - pAtHit.y) * vx;
      const side = Math.abs(dotRight) <= 1e-6 * vMag ? 1 : (dotRight > 0 ? -1 : 1);
      const dirDeg = wrapDeg360(compassDegFromVector(vx, vy) + 90 * side);
      wanted.push({
        t: tHit,
        id: p.id,
        move: 'parachute_sidestep',
        side,
        dirDeg,
        clearFt: sideStepFt,
        layer: 'rules',
        rule: 'parachute_avoidance',
        with: ch.id,
      });
    }
  }
  wanted.sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || (a.with < b.with ? -1 : a.with > b.with ? 1 : 0));
  const seen = new Set();
  return wanted.filter((w) => (seen.has(w.id) ? false : (seen.add(w.id), true)));
}

/**
 * TR-260 Catch C: checks whether releasing a held `sideStep` (`holdUntilClear && !returning`) onto its pattern
 * rail stays clear of all traffic (`cautionLatFt x cautionVertFt`, 500x500 ft; respecting planned height stacks
 * and any other aircraft already released onto its return trajectory this tick via `trackOverrides`).
 */
export function checkSideStepReturnClear(aFrozen, aRaw, frozen, limits, options = {}, trackOverrides = null) {
  const st = aRaw?.sideStep;
  if (!aFrozen?.track?.length || !st?.holdUntilClear || st.returning) return { clear: true, returnTrack: null };
  const caution = { latFt: limits.cautionLatFt, vertFt: limits.cautionVertFt };
  const returnTrack = aFrozen.track.map((pt, idx) => {
    const tSec = idx * DECONFLICT.sampleSec;
    const tRet = st.outSec + tSec;
    const sdRet = tRet < st.outSec + st.backSec ? sideStepAt({ ...st, returning: 1, t: tRet }).d : 0;
    const deltaD = sdRet - st.peakFt;
    return { x: pt.x + st.ux * deltaD, y: pt.y + st.uy * deltaD, z: pt.z };
  });
  const aRetFrozen = { ...aFrozen, track: returnTrack };
  for (let i = 0; i < frozen.length; i++) {
    const q = frozen[i];
    if (q.id === aFrozen.id || isFormationProtectedPair(aFrozen, q, options?.simTime)) continue;
    const qTrack = trackOverrides?.get(q.id) ?? q.track;
    const tEntry = firstEntrySampled(returnTrack, qTrack, caution, DECONFLICT.sampleSec);
    if (tEntry === null) continue;
    const qCmp = qTrack === q.track ? q : { ...q, track: qTrack };
    if (options.plannedStackNoMove && plannedStack(aRetFrozen, qCmp, caution, tEntry)) continue;
    return { clear: false, returnTrack: null, blockedBy: q.id };
  }
  return { clear: true, returnTrack };
}

/**
 * TR-260 Catch C: checks whether an offset `MOVE_OVER` / `LOW_APPROACH` aircraft returning toward 29L centerline
 * would cross into non-planned centerline/departure traffic (`cautionLatFt x cautionVertFt`), under both Tower ON and OFF.
 */
export function checkCenterlineReturnClear(aFrozen, frozen, limits, rwy, options = {}) {
  if (!aFrozen?.track?.length || !rwy?.th || !rwy?.up) return { clear: true, blockedBy: null };
  const startCross = Number.isFinite(aFrozen.rwyCrossFt) ? aFrozen.rwyCrossFt : legOffsetsFt(rwy.th, rwy.up, aFrozen).crossFt;
  if (Math.abs(startCross) < 200) return { clear: true, blockedBy: null };
  const caution = { latFt: limits.cautionLatFt, vertFt: limits.cautionVertFt };
  for (let i = 0; i < frozen.length; i++) {
    const q = frozen[i];
    if (q.id === aFrozen.id || q.offsetClimb || isFormationProtectedPair(aFrozen, q, options?.simTime)) continue;
    const qOnCorridor = q.inRunwayCorridor
      || (Number.isFinite(q.rwyCrossFt) && Math.abs(q.rwyCrossFt) < 500 && q.standing !== 'crosswind' && q.standing !== 'outer_downwind');
    if (!qOnCorridor) continue;
    const tEntry = firstEntrySampled(aFrozen.track, q.track, caution, DECONFLICT.sampleSec);
    if (tEntry === null) continue;
    if (options.plannedStackNoMove && plannedStack(aFrozen, q, caution, tEntry)) continue;
    const k = Math.min(aFrozen.track.length - 1, Math.round(tEntry / DECONFLICT.sampleSec) + 2);
    const crossAt = legOffsetsFt(rwy.th, rwy.up, aFrozen.track[k]).crossFt;
    if (Math.abs(crossAt) < Math.abs(startCross) - 100 || Math.abs(crossAt) <= 350) {
      return { clear: false, blockedBy: q.id, inSec: tEntry };
    }
  }
  return { clear: true, blockedBy: null };
}

/** The words on the tag beside an aircraft the deconfliction / Tower / spacing moved (BUG-04 single choke point via manoeuvres.js). */
export function deconflictLabel(move, layer, withId = null, rule = null) {
  return labelForDeconflict(move, layer, withId, rule);
}
