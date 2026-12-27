// The breakout for the Traffic Sim (Traffic spec 1a items 15-18 and 22, TR-R34): ENT1's geometry and the
// breakout flown once by the circuit's simulated pilot. Positions in map feet (x east, y north), headings
// compass degrees true, speeds KIAS. The old live controller (stepBreakout) was removed on 
// the owner's ruling.

import { compassDegFromVector, wrapDeg360 } from '../../core/angles.js';
import { bankDegFromG } from '../../core/flight-math.js';
import { stallLimitG } from '../../core/t6-performance.js';
import { FT_PER_NM } from '../../core/units.js';
import { makePilot, bankFor, flyPowerClimb, CIRCUIT, PILOT_DT } from './circuit.js';
import { flyRejoin, EVADE } from './evade.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, RUNWAY_29L_HDG_DEG } from './airfield.js';
import { legOffsetsFt } from '../../core/geo.js';

// ── The breakout, flown once (Traffic spec 1a items 15-18 and 22, TR-R34) ──────
// the owner's ruling: like the closed pattern, the breakout is flown once
// by the circuit's simulated pilot from where the aircraft is, and the path follower flies the result.
//   1. A climbing turn at the closed-pattern bank setting (45-60°, default 50°) toward the breakout point
//      2 NM south of the pattern, climbing to 4,500 ft at full power (circuit.js powerClimb: the climb from
//      excess thrust at the turn's real G, speeding up toward 220 KIAS as the old breakout did).
//   2. Past the breakout point, the rejoin (evade.js flyRejoin): back to a gate 2 NM before the end of the
//      line it rejoins, turning onto it and settling at the line's height and 220 KIAS. That line is ENT1's
//      leg into the Entry Gate (TR-R34: at pattern height, at least 1 NM out), or a straight-in's own first
//      leg (the owner's card, Q7).

/** The breakout climbs to this height, ft MSL (TR-R34; the owner's ruling, TR-Q20). */
const BREAKOUT_ALT_FT = 4500;
/** A breakout needed so as not to collide (the deconfliction's last-moment one) may bank up to this, degrees (the owner's ruling); never past the stall line. */
export const BREAKOUT_TRAFFIC_BANK_DEG = 80;
/** Safe climb-ahead gate before turning into a breakout near the runway, ft MSL (the owner's ruling). */
export const BREAKOUT_RUNWAY_SAFE_ALT_FT = 2500;
/** Speed in an avoidance climbing turn, KIAS: sporty climb (the owner's ruling; Vy best rate). */
export const AVOID_CLIMB_KIAS = 140;
/** Within this of the breakout point, the climbing turn is over and it holds its track until level, ft (as the old controller, an estimate). */
const BREAKOUT_REACHED_FT = 2500;
const MOST_SEC = 600; // a guard: no breakout climb lasts this long

/**
 * The CT-156's breakout numbers, buildBreakout's default (each the constant above, or the circuit's): the height it
 * climbs to, its climb speed, the speed it speeds up to as it levels off, its performance set (none: the pilot's own,
 * the T-6A's), the rejoin's (evade.js flyRejoin: none, so 220 KIAS and settled on the line, as before) and the hold
 * level before the climb (none: it climbs from the start, as before).
 */
export const BREAKOUT_NUMBERS = Object.freeze({
  altFt: BREAKOUT_ALT_FT,
  climbKias: AVOID_CLIMB_KIAS,
  patternKias: CIRCUIT.patternKias,
  perf: undefined,
  rejoin: undefined,
  holdLevel: undefined,
  staggerSlot: 0,
  alterHeadingDeg: 0,
  holdAlterSec: 0,
  initialPhase: 'breakout',
});

/**
 * The nearest place to `p` on `lines` ([{ a, b }], each a straight leg): sideways off a leg it is alongside, or the
 * nearer end of one it is past (core geo.js legOffsetsFt). Returns { ft, x, y }: how far, and where.
 */
function nearestOnLines(p, lines) {
  let best = { ft: Infinity, x: p.x, y: p.y };
  for (const { a, b } of lines) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const along = Math.max(0, Math.min(len, legOffsetsFt(a, b, p).alongFt));
    const x = len ? a.x + (b.x - a.x) * along / len : a.x, y = len ? a.y + (b.y - a.y) * along / len : a.y;
    const ft = Math.hypot(p.x - x, p.y - y);
    if (ft < best.ft) best = { ft, x, y };
  }
  return best;
}

/**
 * Sideways clear of `lines` by `clearFt` (TR-193 (1)): at least that far from the nearest place on them and tracking
 * away from it, so one still turning back across the track holds level until it is past (`trackDeg`, compass degrees).
 */
function clearOfLines(p, trackDeg, lines, clearFt) {
  const near = nearestOnLines(p, lines);
  if (near.ft < clearFt) return false;
  const r = trackDeg * Math.PI / 180;
  return Math.sin(r) * (p.x - near.x) + Math.cos(r) * (p.y - near.y) > 0;
}

/**
 * Flies the breakout from `from` = { x, y, alt, kias, headingDeg, bankDeg } in `wind`, turning at up to
 * `bankDeg` (never past the stall line: core stallLimitG, a little inside it), then rejoins leg `leg` of
 * `rejoinRoute` (see above). `turnDir` 'left' or 'right' sets which way the first turn goes (an aircraft on
 * the rejoin line turns away from the pattern: the owner's ruling); null takes the shorter way.
 * Near the runway / after takeoff, it climbs straight ahead on runway heading to 2,500 ft MSL past the departure
 * end at 140 KIAS (the owner's ruling).
 * Returns the path [{ x, y, alt, kt, g, phase, headingDeg }]: phase 'breakout', then 'rejoin'.
 * `numbers` (optional, BREAKOUT_NUMBERS by default: the CT-156's, so every CT-156 call flies exactly as before, TR-R37)
 * gives another type its own: the Grob's from its design (TR-182; sim.js startAstraBreakout). The rejoin's height is
 * the rejoin line's own (its points' heights). `numbers.holdLevel` = { altFt, clearFt, lines } (optional; none for the
 * CT-156): it turns away as before but holds `altFt` level at its pattern speed (`patternKias`) until it is `clearFt`
 * sideways clear of `lines` ([{ a, b }], the track of the traffic above it) and tracking away from them (clearOfLines),
 * then climbs; once clear it stays clear. The Grob from its way-back legs, under the CT-156's same track (the owner,
 * TR-193 (1)). `numbers.staggerSlot` (RULE-03, the owner's ruling) shifts the breakout arc ~1 NM farther south and
 * rejoins 1 NM farther out on the rejoin line per active same-fleet breakout while keeping 4,000 / 4,500 ft altitudes intact.
 */
export function buildBreakout(from, wind, rejoinRoute, leg, bankDeg = 50, turnDir = null, numbers = BREAKOUT_NUMBERS) {
  const k = { ...BREAKOUT_NUMBERS, ...numbers };
  const stallG = k.perf?.stallLimitG ?? stallLimitG;
  const env = { windFromDeg: wind?.windFromDeg ?? 360, windKt: wind?.windKt ?? 0 };
  const start = { x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg, src: 0, phase: k.initialPhase || 'breakout', bank: from.bankDeg ?? 0, rollRate: from.rollRateDps ?? 0, climbFtps: from.climbFtps ?? from.climb ?? 0 };
  if (k.perf) start.perf = k.perf;
  const pilot = makePilot(start, env);
  const { s } = pilot;
  s.bank = from.bankDeg ?? 0;
  s.rollRate = from.rollRateDps ?? 0;
  pilot.record();

  // Runway geometry for climb-ahead check near departure
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const rwyTrack = compassDegFromVector(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const fromOffsets = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, from);
  // Scope runway climb-ahead strictly to the 29L corridor box (TR-284): distant < 2,500 ft breakouts
  // (such as WFO:S2.406 10->7 DME GULAP PFL break-offs at 2,400 ft) must turn toward ENT1 immediately,
  // never flying 8-10 NM straight down centerline over the active runway and PFL airspace.
  const nearRunway = fromOffsets.alongFt >= -2000 && fromOffsets.alongFt <= rwyLen + 1000 && Math.abs(fromOffsets.crossFt) < 2500;

  // TR-242 (the owner's ruling): fan concurrent same-fleet breakouts perpendicular to the breakout bearing
  // strictly into the south/outward breakout sector (~18-25 deg spread, never north toward Pattern 1 outer downwind).
  const staggerSlot = Math.max(0, Math.min(3, k.staggerSlot ?? 0));
  const southRad = (rwyTrack - 90) * Math.PI / 180;
  const sx = Math.sin(southRad), sy = Math.cos(southRad);
  let targetPt = BREAKOUT_PT;
  if (staggerSlot > 0) {
    const rwyUx = (DEPARTURE_END_29L.x - THRESHOLD_29L.x) / rwyLen;
    const rwyUy = (DEPARTURE_END_29L.y - THRESHOLD_29L.y) / rwyLen;
    const bx = BREAKOUT_PT.x - from.x, by = BREAKOUT_PT.y - from.y;
    const bLen = Math.hypot(bx, by);
    let px = sx, py = sy;
    if (bLen > 100) {
      const p1x = -by / bLen, p1y = bx / bLen;
      const dotS = p1x * sx + p1y * sy;
      if (Math.abs(dotS) > 0.2) {
        const sign = dotS >= 0 ? 1 : -1;
        px = sign * p1x;
        py = sign * p1y;
      } else {
        const sign = (p1x * rwyUx + p1y * rwyUy) >= 0 ? 1 : -1;
        px = sign * p1x;
        py = sign * p1y;
      }
    }
    const perpFt = staggerSlot * EVADE.breakoutStaggerSouthFt;
    const extraSouthFt = staggerSlot * 0.45 * EVADE.breakoutStaggerSouthFt;
    targetPt = {
      x: BREAKOUT_PT.x + perpFt * px + extraSouthFt * sx,
      y: BREAKOUT_PT.y + perpFt * py + extraSouthFt * sy,
    };
  }

  if (Number.isFinite(k.alterHeadingDeg) && k.alterHeadingDeg !== 0) {
    // TR-242 (the owner's ruling): Option A PFL-style re-plan off the old rail — honors nearRunway climb-ahead
    // and Grob holdLevel clearance first, then smoothly alters heading clear and flies a fresh flyRejoin (zero elastic snap-back).
    let clearedGate = !nearRunway;
    let holdingLevel = Boolean(k.holdLevel?.lines?.length);
    let clearTrack = null;
    const holdSteps = Math.max(1, Math.round((k.holdAlterSec > 0 ? k.holdAlterSec : 16) / PILOT_DT));
    const maxBank = Math.min(bankDeg, 45);
    let alteredSteps = 0;
    for (let n = 0; n < MOST_SEC / PILOT_DT && alteredSteps < holdSteps; n++) {
      const offsets = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, s);
      if (!clearedGate && s.alt >= BREAKOUT_RUNWAY_SAFE_ALT_FT && offsets.alongFt >= rwyLen) clearedGate = true;
      if (holdingLevel && clearOfLines(s, pilot.trackDeg(), k.holdLevel.lines, k.holdLevel.clearFt)) holdingLevel = false;
      const targetKias = (holdingLevel || s.alt >= k.altFt - 150) ? k.patternKias : k.climbKias;
      let bank;
      if (!clearedGate) {
        bank = bankFor(pilot.headingFor(rwyTrack), s, 5);
      } else {
        if (clearTrack === null) clearTrack = wrapDeg360(pilot.trackDeg() + k.alterHeadingDeg);
        const bankMax = Math.min(maxBank, bankDegFromG(Math.max(1.01, 0.9 * stallG(s.ias))));
        bank = bankFor(pilot.headingFor(clearTrack), s, bankMax);
        alteredSteps++;
      }
      flyPowerClimb(pilot, bank, targetKias, holdingLevel ? k.holdLevel.altFt : k.altFt);
    }
  } else {
    let heldTrack = null;
    let clearedGate = false;
    let holdingLevel = Boolean(k.holdLevel?.lines?.length);
    for (let n = 0; n < MOST_SEC / PILOT_DT; n++) {
      const offsets = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, s);
      const pastRunway = offsets.alongFt >= rwyLen;
      if (s.alt >= BREAKOUT_RUNWAY_SAFE_ALT_FT && pastRunway) clearedGate = true;

      if (heldTrack === null && Math.hypot(targetPt.x - s.x, targetPt.y - s.y) <= BREAKOUT_REACHED_FT) {
        heldTrack = pilot.trackDeg();
      }
      if (heldTrack !== null && s.alt >= k.altFt - 50) break;

      // Held level under the traffic above until clear of its track (TR-193 (1); `holdLevel`, none for the CT-156).
      if (holdingLevel && clearOfLines(s, pilot.trackDeg(), k.holdLevel.lines, k.holdLevel.clearFt)) holdingLevel = false;
      // 140 KIAS sporty climb (the owner's ruling); accelerate toward pattern speed (220 KIAS) once leveling off near 4,500 ft
      const targetKias = (holdingLevel || heldTrack !== null || s.alt >= k.altFt - 100) ? k.patternKias : k.climbKias;
      let bank;
      if (nearRunway && !clearedGate) {
        // Climb straight ahead to 2,500 ft past the runway, wings level (the owner's ruling)
        bank = bankFor(pilot.headingFor(rwyTrack), s, 5);
      } else {
        // Realistic bank angle in the climbing turn (SMM 4.16: 30-45°; capped at 45° if departing near runway)
        // The envelope gate (gateRoll in pilot.step) holds bank within the dynamic stall bank and G-onset ceiling.
        const allowedBank = nearRunway ? Math.min(bankDeg, 45) : bankDeg;
        const bankMax = Math.min(allowedBank, bankDegFromG(Math.max(1.01, 0.9 * stallG(s.ias))));
        bank = heldTrack === null
          ? bankFor(pilot.headingFor(compassDegFromVector(targetPt.x - s.x, targetPt.y - s.y)), s, bankMax, turnDir)
          : bankFor(pilot.headingFor(heldTrack), s, 30);
      }
      flyPowerClimb(pilot, bank, targetKias, holdingLevel ? k.holdLevel.altFt : k.altFt);
    }
  }
  pilot.mark({ phase: 'rejoin' });
  const rejoinNumbers = staggerSlot > 0
    ? { ...(k.rejoin ?? {}), rejoinOutExtraFt: (k.rejoin?.rejoinOutExtraFt ?? 0) + staggerSlot * EVADE.breakoutStaggerRejoinExtraFt }
    : k.rejoin;
  flyRejoin(pilot, rejoinRoute, leg, rejoinNumbers);
  pilot.record();
  return pilot.points;
}

/** The leg of an entry that ends at its Entry Gate (ENT1's Mid to Gate), or its first leg if it has none. */
export function gateLegOf(route) {
  const i = route?.points?.findIndex((p) => p.tag === 'entry_gate' || /gate/i.test(p.label ?? '')) ?? -1;
  return i >= 1 ? i - 1 : 0;
}

// ── Ground Truth Geometry Constants ──────────────────────────────────────────
// True feet (TR-67): ENT1 runs north up the inner rejoin line, the overhead pattern's base leg 3.22 NM out from the
// 29L threshold (EFIG Fig 3-10 and p.209; the owner's ruling). Its points
// match data/moose-jaw.json.
/** The breakout point: 2 NM (12,152 ft) south of Pattern 1's abeam-the-departure-end point (as the old geometry). */
export const BREAKOUT_PT = Object.freeze({ x: -9395, y: -22160 });
const ENTRY_MID_PT = Object.freeze({ x: 6592, y: -36696 });
const ENTRY_GATE_PT = Object.freeze({ x: 14145, y: -22820 });

// ENT1 Path vector and track heading (the base leg, 028.6° true)
const DX_ENT1 = ENTRY_GATE_PT.x - ENTRY_MID_PT.x;
const DY_ENT1 = ENTRY_GATE_PT.y - ENTRY_MID_PT.y;
const LEN_ENT1 = Math.hypot(DX_ENT1, DY_ENT1);   // 15,798 ft (2.6 NM)
export const ENT1_TRACK_DEG = (Math.atan2(DX_ENT1, DY_ENT1) * 180 / Math.PI + 360) % 360;

// Unit vectors along and perpendicular to ENT1 track
const UX_ENT1 = DX_ENT1 / LEN_ENT1;
const UY_ENT1 = DY_ENT1 / LEN_ENT1;

/** 2 NM before the Entry Gate along ENT1. */
export const REJOIN_INTERCEPT_PT = Object.freeze({ x: Math.round(ENTRY_GATE_PT.x - 2 * FT_PER_NM * UX_ENT1), y: Math.round(ENTRY_GATE_PT.y - 2 * FT_PER_NM * UY_ENT1) });

// Canonical ENT1 route definition (the same points as data/moose-jaw.json)
export const ENT1_ROUTE = Object.freeze({
  id: 'ENT1',
  name: 'OHB Rejoin',
  kind: 'entry',
  visible: true,
  color: '#bc8cff',
  attachTo: 'PAT1',
  mergeIndex: 7,
  points: Object.freeze([
    Object.freeze({ label: 'Entry Start', x: -8616.0, y: -64637.5, alt: 3500, kt: 220, g: 2, phase: 'entry', tag: 'entry_start' }),
    Object.freeze({ label: 'Entry Mid', x: 6592.2, y: -36695.9, alt: 3500, kt: 220, g: 2, phase: 'entry', tag: 'entry_mid' }),
    Object.freeze({ label: 'Entry Gate', x: 14144.5, y: -22820.1, alt: 3500, kt: 220, g: 2, phase: 'entry', tag: 'entry_gate' }),
    Object.freeze({ label: 'Merge', x: 18107.7, y: -15538.8, alt: 3500, kt: 220, g: 2, phase: 'initial', tag: 'merge' }),
  ]),
});

/**
 * Calculates signed cross-track distance in feet from ENT1 track.
 * Positive = right of track (East/South-East), Negative = left of track (West/North-West).
 * @param {{x: number, y: number}} pt
 * @returns {number} Signed cross-track distance in feet
 */
export function calcCrossTrackENT1(pt) {
  const vx = (pt.x ?? 0) - ENTRY_MID_PT.x;
  const vy = (pt.y ?? 0) - ENTRY_MID_PT.y;
  return vx * UY_ENT1 - vy * UX_ENT1;
}
