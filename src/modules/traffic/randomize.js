// Randomize behaviour (the owner's ruling; Traffic spec 4.13): an aircraft rolls the dice at three
// points each lap and may fly something other than the normal circuit.
//
//   - on the upwind after take-off, from the departure end of the runway to 3/4 mile past it: a closed pattern, a
//     closed pattern to High Key (the climb to High Key and the PFL), or carry on (the owner: closed patterns only
//     start on the upwind, before the crosswind turn; the button works from anywhere, the dice only here);
//   - abeam the departure end on the outer downwind: descend for a straight-in, climb to High Key for a PFL, or
//     carry on round the overhead;
//   - on final, about a mile out: touch-and-go, full stop or low approach.
//
// The rolls are seeded: each one is a hash of the run's seed, the callsign and how many rolls that aircraft has
// made, so a rewind replays the same choices and the order aircraft are listed in changes nothing.
//
// The straight-in from the outer downwind is flown once by the circuit's simulated pilot (circuit.js makePilot),
// as the owner gave it (4 Oct 22:44Z; TR-3): down from 3,500 to 2,700 ft from abeam the departure end, then onto the
// straight-in route's base leg (ENT2, the straight-in rejoin), rolling out on base at 140 KIAS; ENT2 then flies the
// final turn at 120 KIAS and the glide path to the runway (SMM 4.5 para 8, 4.7 para 12). With the setting "Straight-in
// turns planned for the wind" (TR-201, on at first) the base turn and ENT2's Gate and final turns are Pattern 1's planned
// turns (circuit.js timeToTurnOnto, TR-95) at a set bank, started where they roll out on the next line in the wind
// (buildStraightInTurns builds ENT2's path for route.js).
//
// Positions in map feet (x east, y north), headings compass degrees true, speeds KIAS. Nothing here reads a
// setting or the page.
import { ktToFtps, FT_PER_NM } from '../../core/units.js';
import { gFromBankDeg, bankDegFromG, limitG, turnRadiusFromBankFt } from '../../core/flight-math.js';
import { iasToTasKt } from './weather.js';
import { legOffsetsFt } from '../../core/geo.js';
import { wrapDeg180 } from '../../core/angles.js';
import { makePilot, bankFor, trackForLine, readyToTurnOnto, timeToTurnOnto, plannedBank, CAPTURE_DONE_DEG, CAPTURE_LEVEL_DEG, lineOf, accelFor, idleDecel, LEVEL_OFF_SEC, HOLD_RADIUS_FT, PILOT_DT } from './circuit.js';
import { windTriangle } from '../../core/wind.js';

/** Every number Randomize uses, each with its source. */
export const RANDOM = Object.freeze({
  /** The upwind roll is made up to this far past the departure end, ft: 3/4 mile (the owner's ruling). */
  upwindWindowFt: 0.75 * FT_PER_NM,
  /** The outer-downwind roll, and the SI pattern's straight-in, start within this far past abeam the departure end, ft
   *  (Pattern 1 point 5; an engineering window: the 0.5 s decision step at 220 KIAS covers about 190 ft). */
  downwindWindowFt: 3000,
  /** The final roll is made this far from the threshold, ft: about a mile (an estimate). */
  finalRollFt: FT_PER_NM,
  /** A low approach goes around this far from the threshold, ft (an estimate: about a quarter mile, low over the runway end). */
  lowApproachFt: 1500,
  /** The straight-in from the outer downwind (TR-3; SMM 4.5 para 8, 4.7 para 12). */
  straightInAltFt: 2700,
  /** The descent to it is flown at 220 KIAS (SMM 4.16 para 36; the owner's ruling). */
  descentKias: 220,
  straightInKias: 140,
  /** Bank in the base turn: 45° (an estimate inside the SMM's 45-60° pattern turns, SMM 4.14 para 33). */
  turnBankDeg: 45,
  /** Steepest descent from pattern height to the straight-in height, ft/s (1,000 ft/min, an estimate). */
  descentFtps: 1000 / 60,
});

/**
 * The odds at each point for `sharePct`, how often an aircraft does something other than the normal circuit
 * (the Randomize setting, 40 percent by default; the owner's ruling): the normal
 * choice (carry on, or a touch-and-go on final) takes the rest, and the others split the share evenly.
 */
export function oddsFor(sharePct = 40) {
  const p = Math.max(0, Math.min(100, Number.isFinite(+sharePct) ? +sharePct : 40)) / 100;
  return {
    upwind: { carry_on: 1 - p, closed_pattern: p / 2, closed_high_key: p / 2 },
    downwind: { carry_on: 1 - p, straight_in: p / 2, high_key: p / 2 },
    final: { touch_and_go: 1 - p, full_stop: p / 2, low_approach: p / 2 },
  };
}

/**
 * One roll, 0 up to (not including) 1, from the run's seed, the callsign and the roll's count: a hash, so the same
 * three always give the same number (mulberry32's mixing, as dice.js).
 */
export function rollFor(seed, id, count) {
  let h = (Math.trunc(+seed) || 0) >>> 0;
  for (const ch of `${id}#${count}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x9e3779b1) >>> 0;
  let t = (h + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** The choice a roll `u` (0 to 1) picks from `odds` ({ choice: share }), in the order they are listed. */
export function pick(odds, u) {
  const entries = Object.entries(odds);
  const total = entries.reduce((s, [, w]) => s + w, 0) || 1;
  let run = 0;
  for (const [choice, w] of entries) {
    run += w / total;
    if (u < run) return choice;
  }
  return entries[entries.length - 1][0];
}

const MOST_STEPS = 6000; // a guard: 10 minutes of flying
/** The planned base turn hands over to ENT2 once rolled out within this of the base leg, ft (TR-201; an engineering choice). */
const ROLLED_OUT_NEAR_FT = 150;
/**
 * When the straight-in's final leg is eased onto the centreline (buildStraightInTurns; TR-207, the co-author's ruling, issue log
 * G-50): only a sideways step under `mostStepFt` (est., the co-author's ruling, issue log G-50) spread over a leg from the
 * roll-out longer than `leastLegFt` (est., the co-author's ruling, issue log G-50). A bigger step, or a shorter leg, is left as
 * flown: the last flown point takes the "Glide path" tag, the path follower closes the step on its way to "Window", and
 * the routes list says so (scene.js routeRows).
 */
export const SI_FINAL_EASE = Object.freeze({ mostStepFt: 5, leastLegFt: 500 });

/**
 * The straight-in from the outer downwind (the owner's ruling), flown from the aircraft's state `from` = { x, y,
 * alt, kias, headingDeg, bankDeg } in a wind: from abeam the departure end along Pattern 1's outer downwind (points 5-6,
 * carried on) down to 2,700 ft at 220 KIAS, then level and slowing at idle toward 140 KIAS (SMM 4.16 para 36);
 * the left turn onto the straight-in route's base leg (`ent2` points 1-2, Entry Mid to Entry Gate, the straight-in
 * rejoin, about a mile past the overhead's base turn as SMM 4.16 para 36 has it), rolling out on base at 140 KIAS. It ends once
 * settled on the base leg, where the straight-in route takes over (its final turn at 120 KIAS and the glide path).
 * The turn onto base (TR-201; the co-author's decision, the owner told; issue log G-25): with `plannedTurn` (the
 * setting "Straight-in turns planned for the wind", on at first) it is Pattern 1's planned turn (circuit.js timeToTurnOnto
 * and plannedBank, TR-95): started when a 45° turn, flown ahead in the day's wind, rolls out on the base leg, so the ground
 * track holds and only where the turn starts moves with the wind; the plan flies the slowing toward 140 KIAS it will fly
 * (in place of TR-67's lead on the mean speed), and it hands over to ENT2 once rolled out on the base leg's track near
 * it. Off, today's way: readyToTurnOnto with the downwind's ground speed only, then the heading-error capture (it
 * overshot and S-turned in a strong wind).
 * Returns the path [{ x, y, alt, kt, g, phase, headingDeg }].
 */
export function buildDownwindStraightIn(points, from, wind, ent2, { plannedTurn = false } = {}) {
  const pilot = makePilot({
    x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg,
    bank: from.bankDeg ?? 0,
    rollRate: from.rollRateDps ?? from.rollRate ?? 0,
    rollAccel: from.rollAccelDps2 ?? from.rollAccel ?? 0,
    climbFtps: from.climbFtps ?? from.climb ?? 0,
    src: 0, phase: 'straight_in',
  }, wind);
  const { s } = pilot;
  pilot.record();
  const downwind = lineOf(points[5], points[6]);
  const base = lineOf(ent2.points[1], ent2.points[2]);
  // The SI Rejoin's own level height (its point 1, TR-213: the Harvard box may move it); 2,700 ft when it has none.
  const levelAltFt = ent2.points[1].alt ?? RANDOM.straightInAltFt;
  let stage = 'downwind', capturing = false, slowing = false;
  for (let n = 0; n < MOST_STEPS; n++) {
    const g = gFromBankDeg(s.bank);
    const tas = ktToFtps(pilot.tasKt());
    // It slows toward 140 KIAS in the turn onto base, so the turn tightens as it goes: lead it on the mean of today's
    // speed and the speed it is slowing to, or it rolls out short of the line (TR-67: on the true-scale map the
    // downwind is too short for it to have slowed before the turn).
    const leadTas = slowing ? (tas + Math.min(tas, ktToFtps(iasToTasKt(RANDOM.straightInKias, s.alt)))) / 2 : tas;
    const R = turnRadiusFromBankFt(leadTas, RANDOM.turnBankDeg);
    const gs = pilot.groundSpeedFtps();
    // Level at 2,700 ft, then let it slow at idle toward 140 KIAS, holding 140 once there (SMM 4.16 para 36: descend at
    // 220 KIAS to 300 ft below pattern height, then level and decelerate; roll out on base below 147).
    if (!slowing && Math.abs(s.alt - levelAltFt) < 30) slowing = true;
    const climb = Math.max(-RANDOM.descentFtps, Math.min(RANDOM.descentFtps, (levelAltFt - s.alt) / LEVEL_OFF_SEC));
    // Until then it holds 220 KIAS (power as needed); then the reduced power lets it slow toward 140, in the turn too.
    const wantKias = slowing ? RANDOM.straightInKias : RANDOM.descentKias;
    const toTarget = (ktToFtps(iasToTasKt(wantKias, s.alt)) - tas) / PILOT_DT;
    const accel = Math.max(idleDecel(s.ias, s.alt, g), Math.min(Math.max(0, accelFor(s.ias, s.alt, g, climb)), toTarget));
    const line = stage === 'downwind' ? downwind : base;
    let bank;
    if (plannedTurn) {
      // TR-201: the planned turn flies on to its roll-out, wings level on the base leg's track (TR-95), then holds the line.
      if (capturing && Math.abs(wrapDeg180(line.trackDeg - pilot.trackDeg())) < CAPTURE_DONE_DEG && Math.abs(s.bank) < CAPTURE_LEVEL_DEG) capturing = false;
      bank = capturing
        ? plannedBank(pilot.headingFor(line.trackDeg), s, RANDOM.turnBankDeg, 'left')
        : bankFor(pilot.headingFor(trackForLine(line, s, HOLD_RADIUS_FT)), s, 30);
      // The turn is planned with the slowing it will fly (circuit.js timeToTurnOnto's `slowing`): at idle (idleDecel, as
      // flown below) toward 140 KIAS from when it is level at 2,700 ft, which may be inside the turn. Planned at today's
      // speed alone it rolled out short wherever it slowed in the turn: some 900 ft short at 60 kt from 299° true, where
      // the tailwind on the downwind brings it to the base line before it has levelled. Replaces TR-67's lead on the mean
      // speed for this turn.
      const toLevelFt = slowing ? 0 : s.alt - levelAltFt;
      const levelOffFt = RANDOM.descentFtps * LEVEL_OFF_SEC; // below this the level-off eases the descent (exponentially)
      const levelInSec = toLevelFt <= 30 ? 0
        : toLevelFt > levelOffFt ? (toLevelFt - levelOffFt) / RANDOM.descentFtps + LEVEL_OFF_SEC * Math.log(levelOffFt / 30)
          : LEVEL_OFF_SEC * Math.log(toLevelFt / 30);
      const slowingPlan = { toKias: RANDOM.straightInKias, afterSec: levelInSec, decel: idleDecel };
      const onBase = ktToFtps(Math.max(10, windTriangle(base.trackDeg, iasToTasKt(RANDOM.straightInKias, s.alt), wind.windFromDeg, wind.windKt).groundSpeedKt));
      if (stage === 'downwind' && timeToTurnOnto(base, s, wind, RANDOM.turnBankDeg, pilot.trackDeg(), R, gs, onBase, slowingPlan)) { stage = 'base'; capturing = true; s.rollingOut = false; pilot.mark({ phase: 'straight_in' }); }
      // Rolled out on the base leg's track (within 2°, wings within 3° of level: still slowing, its crab is still easing),
      // near the line: ENT2 takes over there (sim.js joins it smoothly at its nearest point). Waiting to settle within 30 ft
      // could carry it past the Entry Gate where the base leg is short (60 kt from 299° true).
      else if (stage === 'base' && (!capturing || s.rollingOut) && Math.abs(wrapDeg180(line.trackDeg - pilot.trackDeg())) < 2 && Math.abs(s.bank) < 3
        && Math.abs(legOffsetsFt(base.a, base.b, s).crossFt) < ROLLED_OUT_NEAR_FT) break;
    } else {
      if (capturing && Math.abs(wrapDeg180(line.trackDeg - pilot.trackDeg())) < 15) capturing = false;
      bank = capturing
        ? bankFor(pilot.headingFor(line.trackDeg), s, RANDOM.turnBankDeg, 'left')
        : bankFor(pilot.headingFor(trackForLine(line, s, HOLD_RADIUS_FT)), s, 30);
      if (stage === 'downwind' && readyToTurnOnto(base, s, pilot.trackDeg(), R, gs)) { stage = 'base'; capturing = true; pilot.mark({ phase: 'straight_in' }); }
      else if (stage === 'base' && !capturing && Math.abs(legOffsetsFt(base.a, base.b, s).crossFt) < 30 && Math.abs(s.bank) < 2) break;
    }
    pilot.step(bank, climb, accel);
  }
  pilot.record();
  return pilot.points;
}

/** The straight-in route's points the wind-planned turns fly between, by label (ENT2, the SI Rejoin, and a Grob's copy of it). */
const SI_TURN_LABELS = Object.freeze(['Entry Mid', 'Entry Gate', 'Final', 'Glide path']);

/**
 * Whether a route's turns are flown for the wind (TR-201): the setting "Straight-in turns planned for the wind"
 * (`options.straightInTurnsForWind`, on unless set false: a setup saved before it flies the new way too) and a straight-in
 * route the builder can fly (straightInTurnPoints).
 */
export const straightInTurnsFor = (options) => options?.straightInTurnsForWind !== false;

/**
 * The indices of a straight-in route's "Entry Mid", "Entry Gate", "Final" and "Glide path" points, one after another and
 * both turns to the left (ENT2's shape, and a Grob's copy of it); null for any other route, which keeps its rounded turns.
 */
export function straightInTurnPoints(route) {
  if (route?.kind !== 'entry' || !Array.isArray(route.points)) return null;
  const idx = SI_TURN_LABELS.map((label) => route.points.findIndex((p) => p?.label === label));
  if (idx[0] < 0 || idx.some((i, k) => i !== idx[0] + k)) return null;
  const P = route.points;
  for (const k of [1, 2]) {
    const a = P[idx[k - 1]], b = P[idx[k]], c = P[idx[k + 1]];
    if ((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) <= 0) return null; // a right turn, or none
  }
  return idx;
}

/**
 * A straight-in route's path with its two turns flown for the wind (TR-201; 
 * the co-author's decision, the owner told; issue log G-42): the turn at "Entry Gate" onto the leg to "Final", and the turn at "Final" onto
 * the final centreline, each at a set bank, the bank of that point's G (ENT2's 1.41 g: 45°; a Grob's copy carries its
 * own at "Final", astra-circuit.js astraStraightInTurns), flown as Pattern 1 flies its turns (circuit.js timeToTurnOnto and
 * plannedBank, TR-95): started when the turn, flown ahead in the day's wind, rolls out on the next leg, so the ground track
 * holds and only where each turn starts moves with the wind. Today's rounded turns are fixed ground arcs sized for calm
 * air, so the wind changed their bank instead (56° at the Gate in 210°M 15 kt). The speeds and heights are the route's,
 * evenly between its points as the rounded path has them; the turns are flown at the speed there. Before "Entry Mid" and
 * from "Glide path" on, the route's own points, as the rounded path has them (no turn there). Each path point carries the
 * route point it belongs to (`src`), the turn at a point starting where its `src` begins, as route.js pointDistFt reads it.
 * The roll-out's small sideways step off the centreline is eased out before "Glide path" only when small on a long leg
 * (SI_FINAL_EASE, TR-207). Returns [{ x, y, alt, kt, g, src, phase, tag }] carrying `finalStep` = { stepFt, legFt, eased } (that
 * step, the leg from the roll-out to the last flown point it was or would have been spread over, and whether it was; null
 * when the flying never reached the turn onto final), or null for a route the builder does not fly
 * (straightInTurnPoints).
 */
export function buildStraightInTurns(route, wind) {
  const idx = straightInTurnPoints(route);
  if (!idx) return null;
  const P = route.points, [m, gi, fi, gp] = idx;
  // Q5: preserve explicit route phase ('straight_in' through Entry Gate / base turn, 'final' from Final inward) on every point.
  const phaseAt = (i) => P[i]?.phase ?? (i >= fi ? 'final' : 'straight_in');
  const lines = [lineOf(P[m], P[gi]), lineOf(P[gi], P[fi]), lineOf(P[fi], P[gp])];
  const lens = lines.map((l) => Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y));
  const bankAt = (i) => bankDegFromG(limitG(+P[i].g || 2, 9));
  const pilot = makePilot({ x: P[m].x, y: P[m].y, alt: P[m].alt, ias: P[m].kt, hdg: 0, src: m, phase: phaseAt(m) }, wind);
  const { s } = pilot;
  s.hdg = pilot.headingFor(lines[0].trackDeg);
  /** The route's speed or height at the pilot's place on leg `j`, evenly between the leg's two points. */
  const onLeg = (j, key) => {
    const u = Math.max(0, Math.min(1, legOffsetsFt(lines[j].a, lines[j].b, s).alongFt / Math.max(1, lens[j])));
    return P[m + j][key] + (P[m + j + 1][key] - P[m + j][key]) * u;
  };
  pilot.record();
  let j = 0, capturing = false, finalFrom = null;
  const stepFt = () => pilot.groundSpeedFtps() * PILOT_DT;
  for (let n = 0; n < MOST_STEPS; n++) {
    s.ias = onLeg(j, 'kt');
    s.alt = onLeg(j, 'alt');
    const line = lines[j];
    if (capturing && Math.abs(wrapDeg180(line.trackDeg - pilot.trackDeg())) < CAPTURE_DONE_DEG && Math.abs(s.bank) < CAPTURE_LEVEL_DEG) {
      capturing = false;
      if (j === 2 && finalFrom === null) finalFrom = Math.max(0, pilot.points.length - 1);
    }
    const bank = capturing
      ? plannedBank(pilot.headingFor(line.trackDeg), s, bankAt(m + j), 'left')
      : bankFor(pilot.headingFor(trackForLine(line, s, HOLD_RADIUS_FT)), s, 30);
    if (j < 2) {
      const next = lines[j + 1], nextBank = bankAt(m + j + 1);
      const tasKt = pilot.tasKt();
      const R = turnRadiusFromBankFt(ktToFtps(tasKt), nextBank);
      const onNext = ktToFtps(Math.max(10, windTriangle(next.trackDeg, tasKt, wind.windFromDeg, wind.windKt).groundSpeedKt));
      if (timeToTurnOnto(next, s, wind, nextBank, pilot.trackDeg(), R, pilot.groundSpeedFtps(), onNext)) {
        j++;
        capturing = true;
        s.rollingOut = false;
        pilot.mark({ src: m + j, phase: phaseAt(m + j) });
      }
    } else if (!capturing && legOffsetsFt(line.a, line.b, s).alongFt + stepFt() >= lens[2]) break;
    pilot.step(bank, 0, 0);
  }
  const lastRec = pilot.points.at(-1);
  if (!lastRec || Math.hypot(s.x - lastRec.x, s.y - lastRec.y) > 1) pilot.record();
  // Drop any partial step closer than one step to "Glide path" so the join segment is never a few-foot micro-stub.
  while (pilot.points.length > 2 && pilot.points.at(-1).src === fi && pilot.points.at(-2).src === fi) {
    const rem = lens[2] - legOffsetsFt(lines[2].a, lines[2].b, pilot.points.at(-1)).alongFt;
    if (!(rem > 0 && rem < stepFt())) break;
    pilot.points.pop();
  }
  // Smoothly ease a small residual rollout offset onto the final centreline, as Pattern 1's settleFinalOnCentre does, but
  // only a step under SI_FINAL_EASE.mostStepFt over a leg longer than SI_FINAL_EASE.leastLegFt (TR-207, issue log G-50:
  // the Grob's 30° turn at 60 kt from about 180-220°T settles with as little as 0-50 ft to go, 11 ft off at 219°T, which
  // the ease bent into a kink of up to 40° nothing flies). A bigger step or a shorter leg is left as flown and reported
  // (`finalStep`); the path follower closes it on the way to the next point (below).
  const easeFrom = finalFrom ?? pilot.points.findIndex((q) => q.src === fi);
  const lastFly = pilot.points.length - 1;
  let finalStep = null;
  if (easeFrom >= 0) {
    const startAlong = legOffsetsFt(lines[2].a, lines[2].b, pilot.points[easeFrom]).alongFt;
    const { alongFt: lastAlong, crossFt: miss } = legOffsetsFt(lines[2].a, lines[2].b, pilot.points[lastFly]);
    const eased = Math.abs(miss) < SI_FINAL_EASE.mostStepFt && lastAlong - startAlong > SI_FINAL_EASE.leastLegFt;
    finalStep = { stepFt: Math.round(Math.abs(miss) * 10) / 10, legFt: Math.round(Math.max(0, lastAlong - startAlong)), eased };
    if (eased && Math.abs(miss) > 1e-6) {
      const tau = Math.atan2(lines[2].b.x - lines[2].a.x, lines[2].b.y - lines[2].a.y);
      const cx = Math.cos(tau), cy = -Math.sin(tau);
      for (let k = easeFrom; k <= lastFly; k++) {
        const along = legOffsetsFt(lines[2].a, lines[2].b, pilot.points[k]).alongFt;
        const u = Math.max(0, Math.min(1, (along - startAlong) / (lastAlong - startAlong)));
        const shift = -miss * u * u * (3 - 2 * u);
        pilot.points[k].x += shift * cx;
        pilot.points[k].y += shift * cy;
      }
    }
  }
  const path = [];
  for (let i = 0; i < m; i++) path.push({ x: P[i].x, y: P[i].y, alt: P[i].alt, kt: P[i].kt, g: P[i].g, src: i, phase: phaseAt(i), tag: P[i].tag });
  for (const q of pilot.points) path.push({ x: q.x, y: q.y, alt: q.alt, kt: q.kt, g: P[q.src].g, src: q.src, phase: q.phase ?? phaseAt(q.src), tag: P[q.src].tag });
  // From "Glide path" on, the route's points ahead of where the flying ended. The last flown point becomes "Glide path"
  // (its src, g, phase and tag, without adding a zero-length duplicate) when the flying ended at or past it (a turn that settled
  // late), and when the roll-out's step was left as flown (TR-207): the path then runs from the flown point straight to the
  // next one ("Window", about 1.8 NM on ENT2), so the path follower closes the step along the glide path, not in the few feet
  // before "Glide path". It keeps its flown height and speed, so no height step sits where the step was (issue log G-50).
  const end = path[path.length - 1], endAlong = legOffsetsFt(lines[2].a, lines[2].b, end).alongFt;
  const leftAsFlown = finalStep?.eased === false;
  for (let i = gp; i < P.length; i++) {
    const ahead = legOffsetsFt(lines[2].a, lines[2].b, P[i]).alongFt > endAlong + 1;
    if (i === gp && (!ahead || leftAsFlown)) Object.assign(end, { g: P[i].g, src: i, phase: phaseAt(i), tag: P[i].tag });
    else if (ahead) path.push({ x: P[i].x, y: P[i].y, alt: P[i].alt, kt: P[i].kt, g: P[i].g, src: i, phase: phaseAt(i), tag: P[i].tag });
  }
  path.finalStep = finalStep;
  return path;
}
