// Move #2 anywhere in the band (the owner's ruling; refactor PR 3 piece; decision TS-98): when #2 is in position, the
// Position control (transitions-panel.js) moves him to a spot in the band, and the sim flies it as a move: the tracker
// takes him to that spot, Lead flying straight. Since V2.108 the spot is clicked in the band's box on the picture and its
// height set on a slider (TS-104, the owner's ruling, wording confirmed 02:54Z); the box and the click's nearest edge are here. Every move
// after it plans from where he is (chooser.js "from here", TS-94) and the judge says IN POSITION anywhere in the band,
// so "in position" is the band, not where he started (the owner's ruling). The band is the judge's (judge.js, TS-80): this file asks the judge, it keeps no second copy of the numbers.
// It changes no flight physics and no planner: the move is one tracker phase (tracker.js), at the close-in closure in the
// close bands and, since V2.145, with no closure cap and a hard dive or climb in line abreast and fighting wing (TS-128).
// Written by the review (turn-sim-review/move-in-band/), folded into V2.95 (TS-98).
import { DEG } from '../../../../core/angles.js';
import { relativeTo } from '../manoeuvres.js';
import { recordFlight, speedSeg } from '../replay.js';
import { CHANGE_LIMIT_SEC } from './transitions.js';
import { judge, classify } from '../judge.js';
import { FORMATIONS, FW_BAND } from '../slots.js';
import { IN_POSITION } from '../bands.js';
import { SWEEP_MAX_DEG } from '../judge.js';
import { KIAS_LAB, KIAS_OUTSIDE_LAB, TURNING_REJOIN, MIN_POSITIVE_G, PLACE_HEIGHT } from '../tuning.js';
import { onClosure } from './closures.js';
import { trackPhases, phase, climbCostKtps, PLAN_MAX_SEC } from './tracker.js';
import { fullPowerKtps, slowKtps } from '../slow-down.js';
import { SMOOTHER_PEAK, SMOOTHER_CURVE_PEAK, smoothLegSec, diveShape, diveMinSec } from '../flight.js';
import { G_FTPS2 } from '../../../../core/units.js';

/** The chooser key for the move (formation.change(MOVE_IN_BAND_KEY, { target })), like the lag roll's. */
export const MOVE_IN_BAND_KEY = 'moveInBand';

/** The formations the control works in (2-ship). Fluid has its own flying. */
export const MOVE_IN_BAND_FORMATIONS = Object.freeze(['fw', 'lab', 'echelon', 'route', 'astern']);

/** The formations with a click-to-place box (TS-104): the tactical bands. Echelon, route and line astern have none (their band is ±5 ft). */
export const PLACE_BOX_FORMATIONS = Object.freeze(['fw', 'lab']);

export { PLACE_HEIGHT };

/**
 * The box's outline in Lead's frame, on #2's side (side +1 left, -1 right): [{ fwd, left }]. Fighting wing: the cone,
 * 500-1,000 ft from Lead, 30-60° back from his 3/9 line (SMM 12.29 para 69; FW_BAND). Line abreast: 4,000-6,000 ft out,
 * 0-10° back (SMM 16.18 para 49; IN_POSITION.labBandFt, SWEEP_MAX_DEG).
 */
export function placeBoxOutline(key, side, steps = 12) {
  const s = side >= 0 ? 1 : -1;
  if (key === 'fw') {
    const [rMin, rMax] = FW_BAND.rangeFt;
    const [dMin, dMax] = FW_BAND.sweepDeg;
    const at = (r, d) => ({ fwd: -r * Math.sin(d * DEG), left: s * r * Math.cos(d * DEG) });
    const out = [];
    for (let i = 0; i <= steps; i++) out.push(at(rMax, dMin + ((dMax - dMin) * i) / steps));
    for (let i = steps; i >= 0; i--) out.push(at(rMin, dMin + ((dMax - dMin) * i) / steps));
    return out;
  }
  if (key === 'lab') {
    const [aMin, aMax] = IN_POSITION.labBandFt;
    const t = Math.tan(SWEEP_MAX_DEG * DEG);
    return [{ fwd: 0, left: s * aMin }, { fwd: 0, left: s * aMax }, { fwd: -aMax * t, left: s * aMax }, { fwd: -aMin * t, left: s * aMin }];
  }
  return [];
}

/**
 * The nearest spot in the box to a clicked spot `p` ({ fwd, left } in Lead's frame), on #2's side: { fwd, left, atEdge }.
 * atEdge says the click was outside the box and was moved to its nearest edge (TS-104: "the card says so").
 */
export function nearestInBox(key, side, p) {
  const s = side >= 0 ? 1 : -1;
  const across = s * p.left;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  let place = { fwd: p.fwd, left: p.left };
  if (key === 'fw') {
    const [rMin, rMax] = FW_BAND.rangeFt;
    const [dMin, dMax] = FW_BAND.sweepDeg;
    const r = clamp(Math.hypot(p.fwd, p.left), rMin, rMax);
    const d = clamp(Math.atan2(-p.fwd, across) / DEG, dMin, dMax);
    place = { fwd: -r * Math.sin(d * DEG), left: s * r * Math.cos(d * DEG) };
  } else if (key === 'lab') {
    const [aMin, aMax] = IN_POSITION.labBandFt;
    const a = clamp(across, aMin, aMax);
    place = { fwd: clamp(p.fwd, -a * Math.tan(SWEEP_MAX_DEG * DEG), 0), left: s * a };
  }
  const atEdge = Math.hypot(place.fwd - p.fwd, place.left - p.left) > 0.5;
  return { ...place, atEdge };
}

/** A move in a close band (echelon, route, line astern) climbs or descends at no more than this rate (feet per second; 2,000 ft/min, an estimate: brisk, not a zoom), over the time the move across takes when that is longer. */
const MOVE_ALT_RATE_FTPS = 2000 / 60;

/**
 * In line abreast and fighting wing a move around the box is flown hard (the owner's ruling; TS-128): the height change takes the shortest smooth
 * leg whose push and pull stay within TURNING_REJOIN.diveGs[0] of level flight (or 1 - MIN_POSITIVE_G = 0.5 G pushover when
 * descending upright, TS-250), whose steepest climb or dive is no more than vsShare of his true airspeed, and that the energy
 * allows (the owner's ruling: no climb or dive rate cap, physics only): a climb may trade climbSwingKt of his speed and beyond that
 * climbs at what full power gives at the slower speed; a dive may gain diveSwingKt (220 KIAS to about 300, under the 316 KIAS
 * limit) and beyond that descends at what idle and the boards take off (slow-down.js). Or the time the move across takes, when
 * that is longer (TS-253). Across, he closes with no closure cap (closures.js FREE_MOVE_FT; the owner's ruling). All estimates.
 */
const OPEN_MOVE = Object.freeze({ vsShare: 0.8, climbSwingKt: 40, diveSwingKt: 80 });

/**
 * A big height loss in the box is flown as a pilot flies it (TS-129; 
 * the owner's ruling): he rolls past 90°, pulls the nose down inverted at inG g below level flight, rolls upright in the steady dive and
 * pulls out at outG g above it (flight.js diveShape). Only where it makes sense (the owner's ruling): a loss of at least minFt, near where he is (the move across no more than acrossPerFt
 * feet per foot of loss; a long move across stays a descending turn), whose steady dive is at least minShare of his true
 * airspeed; anything else stays a smooth push over. All estimates.
 */
const DIVE_ROLL = Object.freeze({ inG: 3, outG: 3, minFt: 500, minShare: 0.3, acrossPerFt: 1 });

/** The seconds a hard height change of dAlt feet (up positive) takes for wing (OPEN_MOVE above). blockFt: the height block; across: the move across, feet. */
function openMoveAltSec(dAlt, wing, blockFt, across = 0) {
  const h = Math.abs(dAlt);
  if (!(h > 0)) return 0;
  // Upright pushovers keep >= +0.5 G (MIN_POSITIVE_G, TS-250); steep close-in dives use DIVE_ROLL (rolled inverted).
  const maxPushPullG = dAlt < 0 ? 1 - MIN_POSITIVE_G : TURNING_REJOIN.diveGs[0];
  const byG = Math.sqrt((SMOOTHER_CURVE_PEAK * h) / (maxPushPullG * G_FTPS2));
  const bySpeed = (SMOOTHER_PEAK * h) / (OPEN_MOVE.vsShare * wing.tasFtps);
  // A big dive (DIVE_ROLL) is flown inverted and pulled through, so its shortest time is the dive shape's.
  const byDive = dAlt < 0 && h >= DIVE_ROLL.minFt && !(across > DIVE_ROLL.acrossPerFt * h) ? diveMinSec(h, DIVE_ROLL.inG, DIVE_ROLL.outG, OPEN_MOVE.vsShare * wing.tasFtps) : null;
  // Energy: knots per second per foot per second of climb, so a swing of k knots is k / per feet of height.
  const per = climbCostKtps(wing, 1);
  const up = dAlt > 0;
  // Sustained full-power climb (TS-128: full power climb rate) or idle-boards descent:
  const sustainFtps = (up ? fullPowerKtps(wing.kias, blockFt) : slowKtps('idleBoards', wing.kias + OPEN_MOVE.diveSwingKt, blockFt)) / per;
  const byEnergy = h / Math.max(sustainFtps, 1);
  return Math.max(byDive ?? Math.max(byG, bySpeed), byEnergy);
}

/** #2's place now in Lead's frame: { fwd, left, alt } (alt above Lead, negative below), the control's starting point. */
export function placeNow(lead, wing) {
  const rel = relativeTo(lead, wing);
  return { fwd: rel.fwd, left: rel.left, alt: wing.altAboveFt - lead.altAboveFt };
}

/**
 * The move: #2 from where he is to `target` ({ fwd, left, alt } in Lead's frame), Lead flying straight at the formation's
 * speed. planGoTo's shape (transitions.js) so chooser.js scores it like any candidate (TS-94) and formation.js flies it
 * like any change; `to` and `side` are the formation #2 is in, so the judge and the card read the formation, not the move.
 * options: { spacingFt, blockFt, formation? (else classified), side? }.
 */
export function planMoveInBand(pair, target, options = {}, t0 = 0) {
  const [lead, wing] = pair;
  const spacingFt = options.spacingFt ?? 6000;
  const blockFt = options.blockFt ?? 8000;
  const where = classify([lead, wing]);
  const key = options.formation ?? where.key;
  if (!MOVE_IN_BAND_FORMATIONS.includes(key)) return { ok: false, reason: `Move in the band works in ${MOVE_IN_BAND_FORMATIONS.map((k) => FORMATIONS[k].label.toLowerCase()).join(', ')}; #2 is ${where.key === 'other' ? 'between formations' : `in ${FORMATIONS[where.key]?.label.toLowerCase() ?? where.key}`}.` };
  const side = options.side ?? (key === 'astern' ? 0 : where.side || Math.sign(relativeTo(lead, wing).left) || -1);
  if (!target || ![target.fwd, target.left, target.alt].every(Number.isFinite)) return { ok: false, reason: 'No spot to move to.' };
  const now = placeNow(lead, wing);
  if (Math.hypot(target.fwd - now.fwd, target.left - now.left, target.alt - now.alt) < 1) return { ok: false, reason: 'Already there.' };

  const targetKias = key === 'lab' ? KIAS_LAB : KIAS_OUTSIDE_LAB;
  const leadPlan = { segments: Math.abs(lead.kias - targetKias) > 0.5 ? [speedSeg(lead.kias, targetKias, blockFt)] : [] };
  // One tracker leg at the close-in closure (the Rates setting; closures.js onClosure), ending settled on the spot.
  // Position and height together (the owner's ruling; TS-253): measure the actual horizontal travel duration in both close
  // and open bands so the vertical leg spans at least the horizontal move time and both finish simultaneously.
  const open = PLACE_BOX_FORMATIONS.includes(key);
  const closeIn = !open;
  const refs = { [lead.id]: recordFlight(lead, leadPlan, t0) };
  const dAlt = Math.abs(target.alt - now.alt);
  const dHoriz = Math.hypot(target.fwd - now.fwd, target.left - now.left);
  const level = dAlt > 0 && dHoriz >= 1
    ? trackPhases({ refs, wing0: wing, t0, phases: onClosure([phase({ fwd: target.fwd, left: target.left, alt: now.alt }, { tactical: open })], { closeIn }), blockFt, stopWhenSettled: true }).run
    : null;
  const across = level?.ok ? level.durationSec : (open && dHoriz >= 1 ? dHoriz / 140 : 0);
  const tries = dAlt > 0 ? (open ? [openMoveAltSec(target.alt - now.alt, wing, blockFt, dHoriz), ...(target.alt > now.alt ? [dAlt / MOVE_ALT_RATE_FTPS] : [])] : [dAlt / MOVE_ALT_RATE_FTPS]) : [0];
  // A big loss (DIVE_ROLL) steep enough is rolled inverted and pulled down, then rolled out and pulled through near the spot.
  const bigDive = (sec) => {
    if (!(target.alt < now.alt - DIVE_ROLL.minFt) || Math.hypot(target.fwd - now.fwd, target.left - now.left) > DIVE_ROLL.acrossPerFt * dAlt) return {};
    const shape = diveShape(sec, dAlt, DIVE_ROLL.inG, DIVE_ROLL.outG);
    return shape && shape.vd >= DIVE_ROLL.minShare * wing.tasFtps ? { dive: { inG: DIVE_ROLL.inG, outG: DIVE_ROLL.outG } } : {};
  };
  // A substantial climb uses trapezoidal climb profile (1 G pitch up into climb, steady full-power climb, 0.5 G pushover):
  const bigClimb = (sec) => {
    if (!(target.alt > now.alt + 300)) return {};
    const shape = diveShape(sec, dAlt, 1, 0.5);
    return shape ? { climb: { inG: 1, outG: 0.5 } } : {};
  };
  let best = null;
  for (const t of tries) {
    const rawSec = Math.max(t, dAlt > 0 ? across : 0);
    const hardRaw = open && t !== dAlt / MOVE_ALT_RATE_FTPS ? { altRateFtps: Infinity, ...bigDive(rawSec), ...bigClimb(rawSec) } : (target.alt > now.alt + 300 ? bigClimb(rawSec) : {});
    // Any symmetric smootherstep leg (neither inverted dive nor trapezoidal bigClimb) keeps >= +0.5 G upright pushover (TS-250).
    const uprightFloorSec = dAlt > 0 && !hardRaw.dive && !hardRaw.climb ? smoothLegSec(dAlt, 1 - MIN_POSITIVE_G) : 0;
    const altSec = Math.max(rawSec, uprightFloorSec);
    const hard = altSec > rawSec
      ? (open && t !== dAlt / MOVE_ALT_RATE_FTPS ? { altRateFtps: Infinity, ...bigDive(altSec), ...bigClimb(altSec) } : (target.alt > now.alt + 300 ? bigClimb(altSec) : {}))
      : hardRaw;
    const phases = onClosure([phase({ fwd: target.fwd, left: target.left, alt: target.alt }, { tactical: open, ...(altSec > 0 ? { altSec, holdUntil: t0 + altSec, ...hard } : {}) })], { closeIn });
    // The run goes on past settled to match Lead's speed and heading (the tracker's align), so #2 holds the spot afterwards;
    // until V2.108 it stopped at settled and drifted on at up to a couple of feet a second (seen in the V2.108 dry run).
    const flown = trackPhases({ refs, wing0: wing, t0, phases, blockFt, stopWhenSettled: false });
    if (flown.run.ok && (!best || flown.run.durationSec < best.run.durationSec)) best = flown;
  }
  const { run, profile } = best ?? { run: { ok: false } };
  // In the tactical boxes a big climb takes what the engine needs, not the change limit (planners do their best, 
  // the owner's ruling): the T-6 at 220 KIAS climbs about 850 ft/min at full power for good (slow-down.js), so 3,800 ft is minutes.
  if (!run.ok || !run.points?.length || run.durationSec > (open ? PLAN_MAX_SEC : CHANGE_LIMIT_SEC)) return { ok: false, reason: 'No safe move to that spot: it does not settle.' };
  const judged = judge([run.end.lead, run.end.wing], { key, side }, { spacingFt });

  const label = `${FORMATIONS[key].label}${key === 'astern' ? '' : side > 0 ? ' left' : ' right'}`;
  const dirWords = [];
  if (Math.abs(target.fwd - now.fwd) >= 1) dirWords.push(`${Math.round(Math.abs(target.fwd - now.fwd))} ft ${target.fwd > now.fwd ? 'forward' : 'back'}`);
  if (Math.abs(target.left - now.left) >= 1) dirWords.push(`${Math.round(Math.abs(target.left - now.left))} ft ${Math.abs(target.left) > Math.abs(now.left) ? 'out' : 'in'}`);
  if (Math.abs(target.alt - now.alt) >= 1) dirWords.push(`${Math.round(Math.abs(target.alt - now.alt))} ft ${target.alt > now.alt ? 'up' : 'down'}`);
  return {
    ok: true,
    label,
    flying: `${label}: #2 moving in the band`,
    from: key,
    fromSide: side,
    to: key,
    side,
    plans: {
      [lead.id]: { segments: leadPlan.segments.map((x) => ({ ...x })) },
      [wing.id]: { segments: [{ kind: 'bankTrack', points: run.points }], profile },
    },
    note: `${label}: #2 moves ${dirWords.join(', ')} in the band, Lead straight${leadPlan.segments.length ? ` at ${targetKias} KIAS` : ''}; the next move plans from there and anywhere in the band is IN POSITION.`,
    rejoinKind: 'none',
    laneFwdFt: run.laneFwdFt,
    maxBankDeg: run.maxBankDeg,
    judged,
    endSec: t0 + run.durationSec,
    rejoining: false,
    moveInBand: { target, from: now },
  };
}
