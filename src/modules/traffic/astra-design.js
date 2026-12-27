// The Grob's pattern as one definition (Traffic plan Step 5e item 1; grob-pattern-plan.md step 1a, "The definition:
// what is an input"; map ticket 06). The aircraft is the CT-102B Astra II (Grob G 120TP): the Grob to the owner, the
// Astra in the code.
//
// A design is one plain list of the inputs that shape the Grob's pattern. Each input has its value, its unit and the
// kind of speed, height or distance it is, its source, `est: true` while it is an estimate or a working answer (shown
// " · est." on screen, TR-R39), its question on the team sheet (grob-pattern-questions.md) and the range, or the names, a
// design may set it to. It is plain data so a design can later be kept by name and saved to a file (TR-177).
// Everything that flies or judges the Grob reads it: its builder (astra-circuit.js, through route.js's flown path, whose
// cache key holds the design: map ticket 04), its go-around and spacing extension (sim.js), its pattern height in the
// right-of-way rules (deconflict.js, map ticket 05) and the route's points on the map and the spawner's spots
// (placeAstraPoints).
//
// ASTRA_START_DESIGN is the starting design: the pattern as the code flew it before this file (V2.490), so nothing flies
// differently, except where a later ruling changed it: the 45° break (TR-174) and the final turn's bank solved from the
// geometry (TR-169, TR-179), plan Step 5e item 3, map ticket 08. Results are not inputs (grob-pattern-plan.md): the
// circuit downwind's distance out, the final turn's bank flown, where the break, the perch and the crosswind turn fall in
// the day's wind, the speeds between the set points and all timing (astra-circuit.js buildAstraCircuit gives the first
// two, and `tightLegs`, TR-171). Map ticket 21 (plan Step 5e item 5) took the AIF's and the owner's ruled pattern: the
// pattern downwind ½ NM inside the Harvard's (AIF 26-02 Amdt 2 para 3g.ii), the Harvard's 90-45 back to the initial, 500
// ft below (TR-176), its window (TR-180), and three more inputs, each defaulting to the ruled value (TR-187, TR-188): the
// crosswind turn's rule, where the square leg sits and where the 45 joins initial. The Harvard's lines are read from
// Pattern 1's own route points (data/moose-jaw.json PAT1: "Downwind", "45° leg", "Final Entry"; HARVARD_WAY_BACK), never
// copied: the defaults fly them exactly, and a moved one moves its line along the runway and takes the Grob off the
// Harvard's track only there. Map ticket 13 (plan Step 5e item 9) took the team's numbers the owner ruled in (TR-186),
// their " · est." flags off: 100 KIAS at the perch, round the final turn and to the window, 80 KIAS at the threshold
// (out of the break about 115 KIAS is the break curve's result, circuit.js breakKias), the straight-in's two speeds as
// inputs (TR-186 (N1)), and the go-around straight ahead to 3,000 ft and round the lap (TR-186 (18)); the pattern height
// and initial speed cite AIF 26-02 Amdt 2 para 2c. The climb speed and the performance set stay estimates (TR-186 (29,
// 31)). The co-author's rule (TR-196, 30 Oct 2026, a working answer pending the owner, so " · est."): the climb-out and the
// go-around level at the CT-156's go-around height, 2,500 ft, until past the departure end, then climb on to pattern
// height (climbOutLevel, climbOutLevelAltFt; "straight-to-pattern-height" keeps the straight climb flown before it).
// the co-author's decision (TR-198, 30 Oct 2026, the owner told, " · est."): level there, it speeds up at full power to the pattern
// downwind speed, 180 KIAS, then climbs on at it (climbOutLevelSpeed; "hold-climb-speed" keeps the climb speed level).
// G-35 (TR-197, a working answer pending the owner): a later break for spacing may start as late as the departure end,
// as the CT-156's (TR-84), in place of TR-194's earlier cap, which "fixed-distance" keeps (latestBreak, latestBreakFixedFt).
//
// When data fails (grob-pattern-plan.md "When data fails"; TR-R39): a design missing a number, or with one outside its
// range, flies the starting design's number there and lists it in `flagged`. A design the builder cannot fly (a named
// choice not built yet, the starting design itself broken, or a pattern that never reaches the runway:
// astra-circuit.js buildAstraRoute) carries a `problem`; its route is then drawn and flown with rounded corners as a
// damaged route is (route.js) and the sim keeps running. A design from a file is untrusted: it is checked only against
// this file's ranges and names, never its own.
//
// The route's points (data/moose-jaw.json PAT_ASTRA) keep only the runway (points 0 and 1, the threshold and the
// departure end, as Pattern 1's). Every other point's place, and every point's height and speed, is drawn from the
// design (astraPointsOf), in map feet rounded to a tenth as the route data is typed, so the starting design gives
// exactly the points the file holds. The file still holds them because a saved setup's check needs every point
// (profile.js); placeAstraPoints writes the design's over them.
//
// Positions are map feet, x east and y north. Along the runway is from the threshold toward the departure end; "out" is
// across the centreline toward the pattern's side. Speeds KIAS; heights ft MSL on the altimeter.
import { FT_PER_NM } from '../../core/units.js';
import { THRESHOLD_DATA_ELEV_FT, NUMBER_BASE_PAST_THRESHOLD_FT } from './airfield.js';
import { CIRCUIT } from './circuit.js';
import { perfFor } from './types.js';
import { interceptOutAtTrueAltFt } from './weather.js';
import { legOffsetsFt } from '../../core/geo.js';
import MOOSE_JAW from './data/moose-jaw.json' with { type: 'json' };

/**
 * Which point of the Astra route (data/moose-jaw.json, PAT_ASTRA) is which. Points 0 to 6 are the inner pattern's (V2.487);
 * 7 to 11 the lap's (V2.490, spec 4.19 item 11), added after them so a start saved by its index keeps its place. The lap
 * after a touch-and-go passes 0, 1, 7, 8, 9, 10, 11, 5, 6, 2, 3, 4: since map ticket 21 one way back, the 90-45 (TR-176),
 * so `ninetyToInitial` (10) is the square leg, where the 90 onto it is, and `fortyFiveToInitial` (11) the 45° leg, at its
 * corner with the square leg (the names kept so a start saved by its index keeps its place). Point 9 places the pattern
 * downwind on the ground (astra-circuit.js outerLines); 10 and 11 sit on the way back's lines (wayBackLinesOf); 2, 6, 7
 * and 8 are spots for the map and the spawner only (the pilot starts the crosswind turn by its rule, so it moves with the
 * wind and the day).
 */
export const ASTRA_POINT = Object.freeze({
  threshold: 0, departureEnd: 1, downwind: 2, perch: 3, window: 4, initial: 5, break: 6,
  upwind: 7, crosswind: 8, outerDownwind: 9, ninetyToInitial: 10, fortyFiveToInitial: 11,
});
/** How many points the Astra route has with its outer pattern. */
const POINT_COUNT = ASTRA_POINT.fortyFiveToInitial + 1;

/** The `flown` value of a route the Astra's builder flies (route.js FLOWN_BUILDERS). */
export const ASTRA_FLOWN = 'ct102b-overhead';
/** True for a route flown by the Astra's builder from its design. */
export const isAstraRoute = (route) => route?.flown === ASTRA_FLOWN;

/** The final's glide path, degrees, to the base of the numbers (SMM 4.7 para 12), as Pattern 1's window and weather.js approachLine. */
const GLIDE_PATH_DEG = 3;

// Ranges are sanity guards, engineering choices (estimates), not limits on the flying. Speeds: the CT-102B's stall (68
// KIAS clean, 59 with landing flap) to its never-exceed speed (240 KIAS), core ct102b-performance.js (estimates). Banks:
// up to 80°, about its +6 G in a level turn. Heights: from about 500 ft above the field (1,892 ft) to 6,000 ft.
const CLEAN_KIAS = Object.freeze([68, 240]);
const FLAP_KIAS = Object.freeze([59, 240]);
const BANK_DEG = Object.freeze([10, 80]);

/**
 * The Harvard's lines the Grob's starting design flies (TR-176, TR-188; AIF 26-02 Amdt 2 paras 3f.ii and 3g.ii), read from
 * Pattern 1's own route points in the built-in data (data/moose-jaw.json PAT1), found by their labels, in its own runway's
 * frame (its points 0 and 1, 29L, as the Grob's): its downwind ("Downwind", how far out), its square leg ("Downwind" to
 * "45° leg": Pattern 1's base, on the OHB rejoin line, ENT1, whose Entry Gate and Merge they are) and its 45° leg ("45°
 * leg" to "Final Entry", carried on to the extended centreline, where the initial starts). Plain map feet:
 *   downwindOutFt      the Harvard's downwind, across the centreline (about 2.0 NM);
 *   squareLegFt        the square leg, before the threshold (where it leaves the downwind, about 3.2 NM);
 *   fortyFiveMeetsFt   where the 45° leg meets the extended centreline, before the threshold (about 2.6 NM);
 *   square, leg45      each line as two points { a, b }, flown from a toward b;
 *   th, dep            Pattern 1's runway, the frame the distances are in.
 * Null when the data has no such points (the Grob route is then not offered: checkAstraDesign's problem).
 */
export const HARVARD_WAY_BACK = (() => {
  const pts = MOOSE_JAW.routes?.find((r) => r.id === 'PAT1')?.points ?? [];
  const byLabel = (label) => pts.find((p) => p.label === label);
  const th = pts[0], dep = pts[1], downwind = byLabel('Downwind'), corner = byLabel('45° leg'), entry = byLabel('Final Entry');
  if (!th || !dep || !downwind || !corner || !entry) return null;
  const off = (p) => legOffsetsFt(th, dep, p);
  const c = off(corner), e = off(entry);
  const xy = (p) => Object.freeze({ x: p.x, y: p.y });
  return deepFreeze({
    downwindOutFt: Math.abs(off(downwind).crossFt),
    squareLegFt: -off(downwind).alongFt,
    // The 45° leg carried on to the centreline: along it by the share of its offset still to go.
    fortyFiveMeetsFt: -(c.alongFt + (e.alongFt - c.alongFt) * c.crossFt / (c.crossFt - e.crossFt)),
    // The corner of the square leg and the 45° leg, across the centreline (about 3,890 ft): the 45° leg's slope is this
    // over (squareLegFt − fortyFiveMeetsFt), so a moved pair's corner lies at that share of its own gap.
    cornerOutFt: Math.abs(c.crossFt),
    square: { a: xy(downwind), b: xy(corner) },
    leg45: { a: xy(corner), b: xy(entry) },
    th: xy(th), dep: xy(dep),
  });
})();

/**
 * The Harvard's straight-in the Grob's starting design flies from base to the runway (TR-183; AIF 26-02 Amdt 2 paras 3g.i
 * and 3h), read from the SI rejoin's own route points in the built-in data (data/moose-jaw.json ENT2), found by their labels,
 * in Pattern 1's runway frame: its base leg ("Entry Mid" to "Entry Gate", square to the runway, carried on out to "Entry
 * Start" as its rejoin line) and the first point of its final ("Final", on the extended centreline). Plain map feet:
 *   baseFt      the base leg, before the threshold (about 3.9 NM);
 *   finalOutFt  the "Final" point, before the threshold (about 3.0 NM), where the two 45° turns from base settle on final;
 *   altFt       its height on base ("Entry Mid", 2,700 ft MSL).
 * Null when the data has no such points (the Grob's straight-in is then not flown).
 */
export const HARVARD_STRAIGHT_IN = (() => {
  const pat = MOOSE_JAW.routes?.find((r) => r.id === 'PAT1')?.points ?? [];
  const pts = MOOSE_JAW.routes?.find((r) => r.id === 'ENT2')?.points ?? [];
  const byLabel = (label) => pts.find((p) => p.label === label);
  const th = pat[0], dep = pat[1], mid = byLabel('Entry Mid'), gate = byLabel('Entry Gate'), fin = byLabel('Final');
  if (!th || !dep || !mid || !gate || !fin) return null;
  const off = (p) => legOffsetsFt(th, dep, p);
  return deepFreeze({ baseFt: -(off(mid).alongFt + off(gate).alongFt) / 2, finalOutFt: -off(fin).alongFt, altFt: mid.alt });
})();

/**
 * The least gap, ft, between where the straight-in settles on final ("Final", moved with its base turn) and where it
 * starts down the 3° path at its height (an engineering choice): a design whose base turn or height leaves less flies
 * the starting design's two, flagged (checkAstraDesign).
 */
const STRAIGHT_IN_FINAL_GAP_FT = 1000;

/**
 * The height the Grob's breakout levels at, ft MSL (the owner, TR-193 (2)): inside the outer breakout area (3,500 to
 * 4,500 ft, AIF 26-02 Amdt 2 para 3i), 500 ft under the CT-156's 4,500 ft breakout (breakout.js). It aims at the same
 * breakout point. Not a design input: the owner's ruling, the same for every design.
 */
export const ASTRA_BREAKOUT_ALT_FT = 4000;

/**
 * The climb-out's and go-around's two ways (the co-author's rule, TR-196, a working answer pending the owner): level off at
 * climbOutLevelAltFt until past the departure end, then on to pattern height; or straight to pattern height, as flown
 * before it (TR-186 (14, 18)). The design input climbOutLevel holds which.
 */
export const CLIMB_OUT_LEVEL = 'level-until-departure-end';
export const CLIMB_OUT_STRAIGHT = 'straight-to-pattern-height';

/**
 * The speed the climb-out and the go-around fly once level at the level-off height (the co-author's decision, TR-198, the owner
 * told): CLIMB_OUT_LEVEL_ACCELERATE, full power on toward the pattern downwind speed (outerKias, 180 KIAS, TR-186 (14)),
 * since the lap (around the box) is next, then on up to pattern height at it, speed then height as the CT-156's go-around
 * (circuit.js flyOuter); or CLIMB_OUT_LEVEL_HOLD, the climb speed held level (power back), as flown with TR-196 before it.
 * The design input climbOutLevelSpeed holds which. Only with the level-off (CLIMB_OUT_LEVEL), and only where the lap is
 * next (a route saved with only the inner pattern's seven points keeps its climbing turn at the climb speed).
 */
export const CLIMB_OUT_LEVEL_ACCELERATE = 'accelerate-to-pattern-speed';

/**
 * The final turn's two ways (the co-author's decision, TR-200, the owner told; ticket 43): FINAL_TURN_SET, the Harvard's way: a set
 * bank (finalTurnBankDeg, 30°) at the final turn's speed, from a perch searched with the shared search (circuit.js
 * findPerch) so that turn rolls out on the 3° path at the window, the Grob heading for the perch from the break's roll-out;
 * or FINAL_TURN_SOLVED, as built before it (TR-179): the perch on the circuit downwind where the 45° break rolls out and
 * the bank solved to roll out at the window (astra-circuit.js solveFinalTurn). The design input finalTurnRule holds which.
 */
export const FINAL_TURN_SET = 'set-bank-searched-perch';
export const FINAL_TURN_SOLVED = 'solved-from-break-rollout';
export const CLIMB_OUT_LEVEL_HOLD = 'hold-climb-speed';

/**
 * The latest a Grob's later break for spacing may start (sim.js latestBreakAlongFt), two ways: LATEST_BREAK_CLIMB_OUT,
 * where its own climb-out as flown is still 500 ft below pattern height, never past the departure end (the CT-156's
 * limit, TR-84; G-35, a working answer pending the owner, TR-197): with the level-off at 2,500 ft until past the departure
 * end (TR-196) that is the departure end; or LATEST_BREAK_FIXED, a set distance past the threshold (latestBreakFixedFt,
 * the owner's "Cap at ~4,300 ft along", TR-194, the cap flown before TR-197). The design input latestBreak holds which.
 */
export const LATEST_BREAK_CLIMB_OUT = 'climb-out-or-departure-end';
export const LATEST_BREAK_FIXED = 'fixed-distance';

/** The Harvard's downwind less ½ NM, to the foot (AIF 26-02 Amdt 2 para 3g.ii): about 9,140 ft, 1.5 NM. */
const HARVARD_OUT_LESS_HALF_NM_FT = Math.round((HARVARD_WAY_BACK?.downwindOutFt ?? 0) - FT_PER_NM / 2);
/** The perch search's first try, NM short of the threshold: where it lands in calm air (the sim's build, map ticket 21; an estimate). */
const PERCH_SHORT_NM = 0.85;
/** Where the crosswind turn starts in calm air by the speed rule, ft past the threshold (the sim's build, map ticket 21; an estimate). */
const CROSSWIND_POINT_FT = 16500;

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}

/**
 * The starting design: today's pattern (spec 4.19, as flown at V2.490; grob-pattern-plan.md's inputs table). Each input
 * { label, value, unit, kind, range | allowed, source, est, sheet }; a named choice also lists the names the builder flies
 * today (`flown`) and any it once offered and no longer does (`retired`: the go-around's onto the circuit downwind, TR-186
 * (18); the way back's own 90 or 45, TR-176), which a saved design may still hold (astra-designs.js, TR-189's note). `marks` place the spots on the map that are not inputs (they move nothing the pilot flies).
 */
export const ASTRA_START_DESIGN = deepFreeze({
  name: 'Starting design',
  inputs: {
    runway: { label: 'Runway', value: '29L', allowed: ['29L'], source: 'Owner\'s ruling', est: false, sheet: '1' },
    side: { label: 'Side of the runway', value: 'left', allowed: ['left'], source: 'Owner\'s ruling', est: false, sheet: '2' },
    patternAltFt: { label: 'Pattern height: the initial, both downwinds, and the top of the climb-out and the go-around', value: 3000, unit: 'ft', kind: 'MSL, on the altimeter', range: [2400, 6000], source: 'AIF 26-02 Amdt 2 para 2c: "3000\' ASL ... in both traffic patterns"; the Grob team', est: false, sheet: '6, 8, 14, 15, 18' },
    initialKias: { label: 'Initial speed (the break starts at it)', value: 180, unit: 'kt', kind: 'indicated (KIAS)', range: CLEAN_KIAS, source: 'AIF 26-02 Amdt 2 para 2c: "180KIAS in both traffic patterns"; the Grob team', est: false, sheet: '6' },
    breakRule: { label: 'Break: where', value: 'ct156-headwind', allowed: ['ct156-headwind'], flown: ['ct156-headwind'], source: 'SMM 4.17 para 39 and 4.18 para 42, as the Harvard', est: true, sheet: '7' },
    breakPastThresholdFt: { label: 'Break: where it starts with a 10 kt headwind', value: CIRCUIT.breakPastThresholdFt, unit: 'ft', kind: 'past the threshold (later with more headwind)', range: [0, 6000], source: 'SMM 4.17 para 39 and 4.18 para 42, as the Harvard', est: true },
    breakBankDeg: { label: 'Break: bank', value: 45, unit: '°', kind: 'bank', range: BANK_DEG, source: 'Owner\'s ruling', est: false, sheet: '7' },
    perchShortNm: { label: 'Perch: where the search starts, short of the threshold (the perch moves with the wind)', value: PERCH_SHORT_NM, unit: 'NM', kind: 'before the threshold, abeam', range: [0, 2], source: 'Worked out by the sim in calm air', est: true, sheet: '10' },
    perchOutFt: { label: 'Perch: where the search starts, out from the centreline (the perch flown is the search\'s answer; with the bank solved, on the circuit downwind where the break rolls out)', value: 4200, unit: 'ft', kind: 'across the centreline', range: [1000, 12000], source: 'Worked out by the sim in calm air', est: true, sheet: '10' },
    finalTurnKias: { label: 'Speed at the perch and round the final turn (the circuit downwind slows to it, the window is flown at it)', value: 100, unit: 'kt', kind: 'indicated (KIAS)', range: FLAP_KIAS, source: 'The Grob team', est: false, sheet: '10, 11, 12, 30' },
    finalTurnRule: { label: 'Final turn: a set bank from a searched perch, as the Harvard (or the bank solved from the break\'s roll-out, as built)', value: FINAL_TURN_SET, allowed: [FINAL_TURN_SET, FINAL_TURN_SOLVED], flown: [FINAL_TURN_SET, FINAL_TURN_SOLVED], source: 'Co-author\'s ruling: a wind-corrected perch, as the Harvard', est: true, sheet: '10, 11' },
    finalTurnBankDeg: { label: 'Final turn: the bank (flown, from the searched perch; with the bank solved from the break\'s roll-out, the bank it aims for)', value: 30, unit: '°', kind: 'bank', range: BANK_DEG, source: 'Owner\'s ruling', est: false, sheet: '10' },
    finalRollOutNm: { label: 'Final: where the final turn rolls out, on the 3° path (the window)', value: 0.75, unit: 'NM', kind: 'before the base of the numbers, on the centreline', range: [0.2, 2], source: 'Owner\'s ruling; AIF 26-02 Amdt 2 para 3f.i', est: false, sheet: '12' },
    thresholdKias: { label: 'Threshold speed (slowing to it from the window)', value: 80, unit: 'kt', kind: 'indicated (KIAS)', range: FLAP_KIAS, source: 'The Grob team', est: false, sheet: '12' },
    climbKias: { label: 'Climb-out speed, at full power, up to the level-off height (the climb-out after a touch-and-go and the go-around; level there it speeds up to the pattern downwind speed, climbOutLevelSpeed)', value: 100, unit: 'kt', kind: 'indicated (KIAS)', range: CLEAN_KIAS, source: 'Estimate from the Grob\'s performance numbers', est: true, sheet: '14, 29' },
    climbOutLevel: { label: 'Climb-out and go-around: level off until past the departure end, then on to pattern height', value: CLIMB_OUT_LEVEL, allowed: [CLIMB_OUT_LEVEL, CLIMB_OUT_STRAIGHT], flown: [CLIMB_OUT_LEVEL, CLIMB_OUT_STRAIGHT], source: 'Co-author\'s ruling, not yet confirmed by the owner', est: true, sheet: '14, 18' },
    climbOutLevelSpeed: { label: 'Climb-out and go-around: once level at the level-off height, speed up to the pattern downwind speed (the lap is next), then on to pattern height at it', value: CLIMB_OUT_LEVEL_ACCELERATE, allowed: [CLIMB_OUT_LEVEL_ACCELERATE, CLIMB_OUT_LEVEL_HOLD], flown: [CLIMB_OUT_LEVEL_ACCELERATE, CLIMB_OUT_LEVEL_HOLD], source: 'Co-author\'s ruling, not yet confirmed by the owner', est: true, sheet: '14, 18' },
    climbOutLevelAltFt: { label: 'Climb-out and go-around: the level-off height (held until past the departure end; one already above it holds where it is)', value: CIRCUIT.goAroundAltFt, unit: 'ft', kind: 'MSL, on the altimeter', range: [2400, 6000], source: 'Co-author\'s ruling, not yet confirmed by the owner', est: true, sheet: '14, 18' },
    crosswindTurnRule: { label: 'Crosswind turn: its rule (on reaching a speed, or at a ground point along the upwind)', value: 'height-and-speed', allowed: ['height-and-speed', 'ground-point'], flown: ['height-and-speed', 'ground-point'], source: 'The Grob team; AIF 26-02 Amdt 2 para 3e', est: false, sheet: '14' },
    crosswindTurnAlongFt: { label: 'Crosswind turn: the ground point, along the upwind (flown only with the ground-point rule)', value: CROSSWIND_POINT_FT, unit: 'ft', kind: 'past the threshold, on the extended centreline', range: [7000, 40000], source: 'Worked out by the sim in calm air', est: true, sheet: '14' },
    patternDownwindOutFt: { label: 'Pattern downwind: distance out', value: HARVARD_OUT_LESS_HALF_NM_FT, unit: 'ft', kind: 'across the centreline (about 1.5 NM)', range: [2000, 18000], source: 'AIF 26-02 Amdt 2 para 3g.ii', est: false, sheet: '15' },
    patternDownwindKias: { label: 'Pattern speed: the upwind\'s end, crosswind, pattern downwind and the way back', value: 180, unit: 'kt', kind: 'indicated (KIAS)', range: CLEAN_KIAS, source: 'The Grob team; AIF 26-02 Amdt 2 para 2c', est: false, sheet: '15' },
    outerTurnBankDeg: { label: 'Bank of the lap\'s turns: crosswind, onto the pattern downwind, the way back', value: 45, unit: '°', kind: 'bank', range: BANK_DEG, source: 'Co-author\'s choice, approved by the owner', est: false, sheet: '15, 16' },
    wayBack: { label: 'Back to the initial: the 90-45 (90° onto the square leg, 45° onto the 45° leg, 45° onto initial), one way', value: 'harvard-90-45', allowed: ['harvard-90-45'], flown: ['harvard-90-45'], retired: ['own-90-or-45'], source: 'Owner\'s ruling: the Harvard\'s 90-45, 500 ft below', est: false, sheet: '16' },
    squareLegFt: { label: 'OHB base turn: where the square leg sits', value: HARVARD_WAY_BACK?.squareLegFt ?? 0, unit: 'ft', kind: 'before the threshold (the Harvard\'s, about 3.2 NM, on the OHB rejoin line)', range: [6000, 36000], source: 'Owner\'s ruling: the Harvard\'s 90-45, 500 ft below', est: false, sheet: '16' },
    fortyFiveLegMeetsFt: { label: 'Initial: where the 45 joins it, on the extended centreline', value: HARVARD_WAY_BACK?.fortyFiveMeetsFt ?? 0, unit: 'ft', kind: 'before the threshold (the Harvard\'s, about 2.6 NM)', range: [6000, 36000], source: 'Owner\'s ruling: the Harvard\'s 90-45, 500 ft below', est: false, sheet: '6, 16' },
    straightInBaseFt: { label: 'Straight-in base turn: where its base leg sits', value: HARVARD_STRAIGHT_IN?.baseFt ?? 0, unit: 'ft', kind: 'before the threshold (the Harvard\'s straight-in base, about 3.9 NM)', range: [12000, 48000], source: 'Owner\'s ruling: the Harvard\'s', est: false, sheet: '16' },
    straightInAltFt: { label: 'Straight-in height: the descent abeam the departure end levels at it, and base and final are flown at it to the 3° path', value: 2700, unit: 'ft', kind: 'MSL, on the altimeter', range: [2300, 4500], source: 'AIF 26-02 Amdt 2 para 3g.i', est: false, sheet: '16' },
    straightInRejoinKias: { label: 'Straight-in: entry speed on the rejoin line', value: 140, unit: 'kt', kind: 'indicated (KIAS)', range: CLEAN_KIAS, source: 'Owner\'s ruling', est: true },
    straightInGlideKias: { label: 'Straight-in: speed at the 3° point and on to the window (it slows evenly to it from its level-off, through base)', value: 100, unit: 'kt', kind: 'indicated (KIAS)', range: FLAP_KIAS, source: 'The Grob team', est: false, sheet: '16' },
    straightInThresholdKias: { label: 'Straight-in: threshold speed (slowing to it from the window)', value: 80, unit: 'kt', kind: 'indicated (KIAS)', range: FLAP_KIAS, source: 'The Grob team', est: false, sheet: '16' },
    breakoutAltFt: { label: 'Breakout height', value: ASTRA_BREAKOUT_ALT_FT, unit: 'ft', kind: 'MSL, on the altimeter', range: [3500, 5500], source: 'Owner\'s ruling; AIF 26-02 Amdt 2 para 3i', est: false },
    goAround: { label: 'Go-around: path', value: 'straight-ahead-then-lap', allowed: ['straight-ahead-then-lap'], flown: ['straight-ahead-then-lap'], retired: ['straight-ahead-then-circuit-downwind'], source: 'The Grob team', est: false, sheet: '18' },
    latestBreak: { label: 'Breaking later for spacing: the latest the break may start', value: LATEST_BREAK_CLIMB_OUT, allowed: [LATEST_BREAK_CLIMB_OUT, LATEST_BREAK_FIXED], flown: [LATEST_BREAK_CLIMB_OUT, LATEST_BREAK_FIXED], source: 'Co-author\'s ruling, not yet confirmed by the owner', est: true, sheet: '26, 27' },
    latestBreakFixedFt: { label: 'Breaking later for spacing: the latest break, past the threshold (flown only with the fixed-distance choice)', value: 4300, unit: 'ft', kind: 'past the threshold, along the runway', range: [2000, 12000], source: 'Owner\'s ruling', est: true, sheet: '26, 27' },
    climbingTurnBankDeg: { label: 'Climbing turn onto the circuit downwind (a route saved before the lap, V2.490, only): bank', value: 30, unit: '°', kind: 'bank', range: BANK_DEG, source: 'Owner\'s ruling', est: false, sheet: '18' },
    climbingTurnKias: { label: 'Climbing turn onto the circuit downwind (a route saved before the lap, V2.490, only): speed', value: 90, unit: 'kt', kind: 'indicated (KIAS)', range: CLEAN_KIAS, source: 'Estimate', est: true, sheet: '18' },
    performance: { label: 'Performance: climb, acceleration, slowing at idle, stall speeds', value: 'CT-102B', allowed: ['CT-102B'], flown: ['CT-102B'], source: 'Public figures, unchecked, and estimates', est: true, sheet: '29 to 31' },
  },
  marks: {
    upwindAlongFt: { label: 'Upwind spot', value: 9419, unit: 'ft', kind: 'past the threshold, on the centreline', range: [0, 40000], source: 'where the upwind is in calm air (V2.490), for the map only', est: true },
    crosswindAlongFt: { label: 'Crosswind spot, halfway out', value: 21602, unit: 'ft', kind: 'past the threshold', range: [0, 60000], source: 'where the crosswind leg is in calm air (V2.490), for the map only', est: true },
    patternDownwindAlongFt: { label: 'Pattern downwind spot', value: 7250, unit: 'ft', kind: 'past the threshold (about abeam the departure end)', range: [-36000, 40000], source: 'the route\'s point (V2.490), for the map only', est: true },
  },
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fits = (def, v) => (def.allowed ? def.allowed.includes(v) : typeof v === 'number' && Number.isFinite(v) && v >= def.range[0] && v <= def.range[1]);
const withUnit = (def, n) => (!def.unit ? String(n) : def.unit === '°' ? `${n}°` : `${n} ${def.unit}`);
const rangeWords = (def) => (def.allowed ? `not one of ${def.allowed.join(', ')}` : `outside ${def.range[0]} to ${withUnit(def, def.range[1])}`);
/** A value from an untrusted design, safe and short in a message. */
const said = (v) => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : typeof v === 'string' ? `"${v.slice(0, 40)}"` : v === undefined ? 'missing' : `a ${typeof v}`);

/**
 * Checks a design (`raw`, untrusted: { inputs: { key: { value, ... } }, marks: { ... } }) against the starting design's
 * ranges and names. Returns { values, marks, flagged, problem }: `values` and `marks` hold one number or name per key,
 * the starting design's where `raw`'s is missing or out of range; `flagged` says, in words, each one that was replaced;
 * `problem` (or null) says why the builder cannot fly it: a named choice not built yet, or the starting design itself
 * out of its own range (nothing to fall back to). A missing mark (a spot on the map, not an input) takes the starting
 * design's without a flag; one out of range is flagged.
 */
export function checkAstraDesign(raw) {
  const flagged = [];
  let problem = null;
  const read = (section) => {
    const out = {};
    const given = isPlain(raw) && isPlain(raw[section]) ? raw[section] : null;
    for (const [key, def] of Object.entries(ASTRA_START_DESIGN[section])) {
      const entry = given?.[key];
      const value = isPlain(entry) ? entry.value : undefined;
      if (fits(def, value)) { out[key] = value; continue; }
      out[key] = def.value;
      if (!fits(def, def.value)) problem ??= `The starting design's ${def.label.toLowerCase()} (${said(def.value)}) is ${rangeWords(def)}, so the Grob route can't be flown.`;
      // The starting design's value to the foot: some are computed from Pattern 1's points (19549.97... ft).
      else if (value !== undefined || section === 'inputs') flagged.push(`${def.label}: ${said(value)}${value === undefined ? '' : ` is ${rangeWords(def)}`}; the starting design's ${withUnit(def, typeof def.value === 'number' ? Math.round(def.value) : def.value)} is flown.`);
    }
    return Object.freeze(out);
  };
  let values = read('inputs');
  const marks = read('marks');
  // The way back's two lines must come in order: the 45° leg joins the centreline nearer the threshold than the square
  // leg sits (the square leg, then the 45, then initial; TR-176). Otherwise both fly the starting design's, flagged.
  const { squareLegFt: sq, fortyFiveLegMeetsFt: meet } = ASTRA_START_DESIGN.inputs;
  if (values.fortyFiveLegMeetsFt >= values.squareLegFt && sq.value > meet.value) {
    const ft = (def, n) => withUnit(def, Math.round(n));
    flagged.push(`${meet.label} (${ft(meet, values.fortyFiveLegMeetsFt)}) is not nearer the threshold than the square leg (${ft(sq, values.squareLegFt)}); the starting design's ${ft(sq, sq.value)} and ${ft(meet, meet.value)} are flown.`);
    values = Object.freeze({ ...values, squareLegFt: sq.value, fortyFiveLegMeetsFt: meet.value });
  }
  // And their corner must lie inside the pattern downwind: the Grob turns off the downwind onto the square leg and flies
  // it toward the centreline, so a 45° leg whose corner is further out than the downwind is behind it and never reached
  // (the lap then never settles on its initial). The corner's distance out is the Harvard's slope times the pair's gap
  // (HARVARD_WAY_BACK.cornerOutFt). Flagged; the starting design's square leg and 45 are flown, and its pattern downwind
  // too if the design's is inside even those.
  const h = HARVARD_WAY_BACK;
  const cornerOutOf = (v) => (h ? h.cornerOutFt * (v.squareLegFt - v.fortyFiveLegMeetsFt) / (h.squareLegFt - h.fortyFiveMeetsFt) : 0);
  if (h && cornerOutOf(values) >= values.patternDownwindOutFt) {
    const { patternDownwindOutFt: dw } = ASTRA_START_DESIGN.inputs;
    const ft = (def, n) => withUnit(def, Math.round(n));
    const fixDownwind = cornerOutOf({ squareLegFt: sq.value, fortyFiveLegMeetsFt: meet.value }) >= values.patternDownwindOutFt;
    flagged.push(`The corner of the square leg (${ft(sq, values.squareLegFt)}) and the 45 (${ft(meet, values.fortyFiveLegMeetsFt)}) lies ${Math.round(cornerOutOf(values))} ft out, outside the pattern downwind (${ft(dw, values.patternDownwindOutFt)}), so the 45° leg would never be reached; the starting design's ${ft(sq, sq.value)} and ${ft(meet, meet.value)}${fixDownwind ? ` and ${ft(dw, dw.value)}` : ''} are flown.`);
    values = Object.freeze({ ...values, squareLegFt: sq.value, fortyFiveLegMeetsFt: meet.value, ...(fixDownwind ? { patternDownwindOutFt: dw.value } : {}) });
  }
  // The straight-in's base turn and height (TR-187): moved with its base turn, it settles on final ("Final") at least
  // STRAIGHT_IN_FINAL_GAP_FT before the 3° path from its height starts, or it would start down before it is on final.
  // Measured on a standard day (the 3° point lies further out on a hot day: weather.js interceptOutFt, and the sim's own
  // build keeps it short of "Final", astra-circuit.js astraStraightInRoute). Otherwise both fly the starting design's, flagged.
  const si = HARVARD_STRAIGHT_IN;
  const glideOutFt = (alt) => interceptOutAtTrueAltFt(Math.tan(GLIDE_PATH_DEG * Math.PI / 180), alt); // standard day: true = altimeter
  const finalGapOf = (v) => si.finalOutFt + (v.straightInBaseFt - si.baseFt) - glideOutFt(v.straightInAltFt);
  if (si && finalGapOf(values) < STRAIGHT_IN_FINAL_GAP_FT) {
    const { straightInBaseFt: sb, straightInAltFt: sa } = ASTRA_START_DESIGN.inputs;
    const ft = (def, n) => withUnit(def, Math.round(n));
    flagged.push(`The straight-in base turn (${ft(sb, values.straightInBaseFt)}) and height (${ft(sa, values.straightInAltFt)}) leave ${Math.round(finalGapOf(values))} ft on final before the 3° path starts, under ${STRAIGHT_IN_FINAL_GAP_FT} ft; the starting design's ${ft(sb, sb.value)} and ${ft(sa, sa.value)} are flown.`);
    values = Object.freeze({ ...values, straightInBaseFt: sb.value, straightInAltFt: sa.value });
  }
  for (const [key, def] of Object.entries(ASTRA_START_DESIGN.inputs)) {
    if (def.flown && !def.flown.includes(values[key])) problem ??= `${def.label}: ${said(values[key])} is not built yet, so the Grob route is not offered.`;
  }
  return { values, marks, flagged: Object.freeze(flagged), problem };
}

/** The starting design, checked: one number or name per input (ASTRA_START_DESIGN's values). */
export const ASTRA_START_VALUES = checkAstraDesign(ASTRA_START_DESIGN).values;

/**
 * The way back's two lines from a design's checked values (TR-176, TR-188): the Harvard's square leg and 45° leg
 * (HARVARD_WAY_BACK), each moved along the runway by how far the design's squareLegFt and fortyFiveLegMeetsFt are from the
 * Harvard's (further from the threshold for more), so the starting design's are the Harvard's lines exactly. Returns
 * { square, leg45 }, each { a, b } flown from a toward b, or null with no Harvard lines in the data.
 */
export function wayBackLinesOf(v) {
  const h = HARVARD_WAY_BACK;
  if (!h) return null;
  const len = Math.hypot(h.dep.x - h.th.x, h.dep.y - h.th.y);
  const ux = (h.dep.x - h.th.x) / len, uy = (h.dep.y - h.th.y) / len;
  const moved = (line, outFt) => (outFt === 0 ? line : Object.freeze({
    a: Object.freeze({ x: line.a.x - ux * outFt, y: line.a.y - uy * outFt }),
    b: Object.freeze({ x: line.b.x - ux * outFt, y: line.b.y - uy * outFt }),
  }));
  return Object.freeze({ square: moved(h.square, v.squareLegFt - h.squareLegFt), leg45: moved(h.leg45, v.fortyFiveLegMeetsFt - h.fortyFiveMeetsFt) });
}

/** Where the lines through p1→p2 and p3→p4 cross (standard plane geometry), or null when they run parallel. */
function crossingOf(p1, p2, p3, p4) {
  const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d;
  return { x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t };
}

/** Target touch-and-go / full-stop touchdown and rotation airspeeds, KIAS (est., scaled below CT-156's 85 / 95 KIAS). */
export const ASTRA_TOUCHDOWN_KIAS = 67;
export const ASTRA_TG_ROTATE_KIAS = 75;

/**
 * The numbers the Astra's builder flies with (astra-circuit.js; circuit.js flyInner's shape, CT156_INNER, plus the climb,
 * its level-off until past the departure end (`climbOutLevelAltFt`, climbOutLevelOf, TR-196; null for the straight
 * climb) and whether it speeds up there to the pattern downwind speed (`climbOutLevelAccelerates`, TR-198), the climbing turn and the lap's turns), from a design's checked values. `latestBreak` and `latestBreakFixedFt`:
 * the latest a later break for spacing may start (TR-197; sim.js latestBreakAlongFt). `downwindLine` false, the CT-156's own
 * setting: the break rolls out heading for the wind-adjusted perch and the downwind flies straight at it (TR-174), so the
 * circuit downwind lies wherever the 45° break rolls out. `finalTurnRule` (TR-200): the bank set and the perch searched
 * (FINAL_TURN_SET), or the bank solved (FINAL_TURN_SOLVED). `finalTurnBankDeg` is the bank the final turn flies (set) or aims for; the
 * builder solves the bank it flies (astra-circuit.js solveFinalTurn). `crosswindTurnRule` and `crosswindTurnAlongFt`: when
 * the crosswind turn starts (TR-187). `wayBack`: the square leg's and the 45° leg's lines (wayBackLinesOf; TR-176,
 * TR-188). `breakoutAltFt`: the height its breakout levels at (ASTRA_BREAKOUT_ALT_FT, TR-193). `straightIn`: its
 * straight-in (straightInOf; TR-183, TR-187). `src`: the route points each piece starts at (ASTRA_POINT).
 */
export function astraNumbersOf(v) {
  return Object.freeze({
    patternAltFt: v.patternAltFt,
    patternKias: v.initialKias,
    breakPastThresholdFt: v.breakPastThresholdFt,
    breakBankDeg: v.breakBankDeg,
    finalTurnKias: v.finalTurnKias,
    finalTurnBankDeg: v.finalTurnBankDeg,
    finalTurnRule: v.finalTurnRule,
    thresholdKias: v.thresholdKias,
    touchdownKias: Math.min(v.thresholdKias, ASTRA_TOUCHDOWN_KIAS),
    tgRotateKias: ASTRA_TG_ROTATE_KIAS,
    climbKias: v.climbKias,
    climbOutLevelAltFt: climbOutLevelOf(v),
    climbOutLevelAccelerates: v.climbOutLevelSpeed === CLIMB_OUT_LEVEL_ACCELERATE,
    latestBreak: v.latestBreak,
    latestBreakFixedFt: v.latestBreakFixedFt,
    climbingTurnBankDeg: v.climbingTurnBankDeg,
    climbingTurnKias: v.climbingTurnKias,
    outerTurnBankDeg: v.outerTurnBankDeg,
    outerKias: v.patternDownwindKias,
    crosswindTurnRule: v.crosswindTurnRule,
    crosswindTurnAlongFt: v.crosswindTurnAlongFt,
    wayBack: wayBackLinesOf(v),
    breakoutAltFt: v.breakoutAltFt,
    straightIn: straightInOf(v),
    perf: perfFor(v.performance),
    downwindLine: false,
    src: Object.freeze({ break: ASTRA_POINT.break, downwind: ASTRA_POINT.downwind, perch: ASTRA_POINT.perch, window: ASTRA_POINT.window }),
  });
}

/**
 * The height a design's climb-out and go-around level at until past the departure end, ft MSL (TR-196): its
 * climbOutLevelAltFt, never above its pattern height; null when it climbs straight to pattern height (CLIMB_OUT_STRAIGHT).
 */
export function climbOutLevelOf(v) {
  return v.climbOutLevel === CLIMB_OUT_LEVEL ? Math.min(v.climbOutLevelAltFt, v.patternAltFt) : null;
}

/**
 * The straight-in a design flies (TR-183, TR-186 (N1), TR-187; map ticket 24), from its checked values: { altFt, shiftFt,
 * onHarvards, glideKias, thresholdKias }. `altFt` is the height it descends to abeam the departure end and flies base and
 * final at, to the 3° path; `shiftFt` how far its base leg, and the two 45° turns onto final, lie further from the
 * threshold than the Harvard's (HARVARD_STRAIGHT_IN); `onHarvards` true when it is the Harvard's own, base to runway (the
 * starting design's: the sim then flies the SI rejoin route itself, ENT2, never a copy); the speeds are the design's
 * straightInGlideKias and straightInThresholdKias (TR-186 (N1), map ticket 13; before, a frozen ASTRA_STRAIGHT_IN_KIAS).
 */
export function straightInOf(v) {
  // Within a foot is the Harvard's own (a number typed in to the foot, as the panel shows it, is not a moved base).
  const movedFt = HARVARD_STRAIGHT_IN ? v.straightInBaseFt - HARVARD_STRAIGHT_IN.baseFt : 0;
  const shiftFt = Math.abs(movedFt) < 1 ? 0 : movedFt;
  return Object.freeze({
    altFt: v.straightInAltFt,
    shiftFt,
    onHarvards: shiftFt === 0 && v.straightInAltFt === HARVARD_STRAIGHT_IN?.altFt && v.straightInRejoinKias === 140,
    rejoinKias: v.straightInRejoinKias,
    glideKias: v.straightInGlideKias,
    thresholdKias: v.straightInThresholdKias,
    touchdownKias: Math.min(v.straightInThresholdKias, ASTRA_TOUCHDOWN_KIAS),
  });
}

/** The starting design's numbers: the builder's default (astra-circuit.js). */
export const ASTRA_START_NUMBERS = astraNumbersOf(ASTRA_START_VALUES);

/** Map feet to the tenth, as the route data is typed. */
const tenth = (ft) => Math.round(ft * 10) / 10;

/**
 * The Astra route's points from a design's checked values `v` and marks `m`, on the runway from `th` (the threshold) to
 * `dep` (the departure end): [{ x, y, alt, kt }] in ASTRA_POINT's order, the first `count` of them (a route saved with
 * the inner pattern's seven points keeps its seven). Each point's place, height and speed:
 *   0, 1  the runway: the threshold at the field's height and the threshold speed, the departure end at the climb-out's
 *         level-off height (climbOutLevelOf, TR-196; pattern height for the straight climb) and the climb speed;
 *   2     the circuit downwind's spot: abeam the departure end, perchOutFt out (where the break rolls out in calm air);
 *   3     the perch search's start (perchShortNm abeam, perchOutFt out), at the final turn's speed;
 *   4     the window: finalRollOutNm before the base of the numbers, on the 3° path, at the final turn's speed;
 *   5     the initial: where the 45° leg meets the extended centreline, fortyFiveLegMeetsFt before the threshold, at the
 *         initial speed;
 *   6     the break's spot: where the CT-156's rule breaks in a 10 kt headwind (CIRCUIT.breakPastThresholdFt);
 *   7, 8  the upwind and crosswind spots (marks), the crosswind halfway out to the pattern downwind;
 *   9     the pattern downwind, patternDownwindOutFt out (its line is parallel to the runway, astra-circuit.js outerLines);
 *   10    the square leg (wayBackLinesOf), where it crosses the pattern downwind: the 90 onto it;
 *   11    the 45° leg, at its corner with the square leg (the Harvard's "45° leg" point, ENT1's Merge, by default).
 *         With no Harvard lines in the data (the route then not offered), 10 and 11 sit squareLegFt before the
 *         threshold, halfway out and on the centreline.
 * Every other point at pattern height; 7 at the climb speed, 8 to 11 at the pattern speed.
 */
export function astraPointsOf(v, m, th, dep, count = POINT_COUNT) {
  const len = Math.hypot(dep.x - th.x, dep.y - th.y);
  const ux = (dep.x - th.x) / len, uy = (dep.y - th.y) / len;
  const toSide = v.side === 'left' ? 1 : -1; // left of the runway direction is (-uy, ux)
  const at = (alongFt, outFt) => ({ x: tenth(th.x + ux * alongFt - uy * outFt * toSide), y: tenth(th.y + uy * alongFt + ux * outFt * toSide) });
  const level = v.patternAltFt;
  const windowFromNumbersFt = v.finalRollOutNm * FT_PER_NM;
  const windowAlt = Math.round(THRESHOLD_DATA_ELEV_FT + Math.tan(GLIDE_PATH_DEG * Math.PI / 180) * windowFromNumbersFt);
  const halfOut = v.patternDownwindOutFt / 2;
  const lines = wayBackLinesOf(v);
  const p9 = at(m.patternDownwindAlongFt, v.patternDownwindOutFt);
  const tenthOf = (p, or) => (p ? { x: tenth(p.x), y: tenth(p.y) } : or);
  const ninety = tenthOf(lines && crossingOf(lines.square.a, lines.square.b, p9, { x: p9.x + ux, y: p9.y + uy }), at(-v.squareLegFt, halfOut));
  const corner = tenthOf(lines && crossingOf(lines.square.a, lines.square.b, lines.leg45.a, lines.leg45.b), at(-v.squareLegFt, 0));
  const points = [
    { x: th.x, y: th.y, alt: THRESHOLD_DATA_ELEV_FT, kt: v.thresholdKias },
    { x: dep.x, y: dep.y, alt: climbOutLevelOf(v) ?? level, kt: v.climbKias },
    { ...at(len, v.perchOutFt), alt: level, kt: v.finalTurnKias },
    { ...at(-v.perchShortNm * FT_PER_NM, v.perchOutFt), alt: level, kt: v.finalTurnKias },
    { ...at(-(windowFromNumbersFt - NUMBER_BASE_PAST_THRESHOLD_FT), 0), alt: windowAlt, kt: v.finalTurnKias },
    { ...at(-v.fortyFiveLegMeetsFt, 0), alt: level, kt: v.initialKias },
    { ...at(v.breakPastThresholdFt, 0), alt: level, kt: v.initialKias },
    { ...at(m.upwindAlongFt, 0), alt: level, kt: v.climbKias },
    { ...at(m.crosswindAlongFt, halfOut), alt: level, kt: v.patternDownwindKias },
    { ...p9, alt: level, kt: v.patternDownwindKias },
    { ...ninety, alt: level, kt: v.patternDownwindKias },
    { ...corner, alt: level, kt: v.patternDownwindKias },
  ];
  const out = points.slice(0, count);
  // Not a route point: where the pattern downwind meets the straight-in's base leg (square to the runway), where the Grob
  // turns base for its straight-in (TR-187), for the editor's map handle (grob-editor.js HANDLES, 'siBase').
  out.siBase = at(-v.straightInBaseFt, v.patternDownwindOutFt);
  // Nor this: the crosswind turn's ground point on the extended centreline, for its map handle (the co-author's ruling).
  out.xwind = at(v.crosswindTurnAlongFt, 0);
  return out;
}

/**
 * The design a route flies: one given to the route itself (`route.design`, from step 2's editor or a saved design, TR-177;
 * a saved setup carries none yet, profile.js), else the starting design.
 */
export const astraDesignOf = (route) => route?.design ?? ASTRA_START_DESIGN;

const memoByRoute = new WeakMap();
/** Every value of a design as given, inputs then marks, so a number changed in place is seen. */
function rawValuesOf(design) {
  const out = [];
  for (const section of ['inputs', 'marks']) {
    const given = isPlain(design) && isPlain(design[section]) ? design[section] : null;
    for (const key of Object.keys(ASTRA_START_DESIGN[section])) out.push(isPlain(given?.[key]) ? given[key].value : undefined);
  }
  return out;
}

/**
 * The Astra route's design, checked, and what it gives: { values, marks, flagged, problem, numbers, points, key }, where
 * `numbers` are the builder's, `points` the route's points from the design (astraPointsOf; as many as the route has, on
 * its own runway, points 0 and 1), and `key` one string of every checked value for route.js's path cache. Worked out
 * once per route and kept until its design, a value in it or its runway changes. Read only.
 */
export function astraFor(route) {
  const design = astraDesignOf(route);
  const pts = route?.points ?? [];
  const th = pts[0], dep = pts[1];
  const count = Math.min(pts.length, POINT_COUNT);
  const memo = route ? memoByRoute.get(route) : null;
  if (memo && memo.design === design && memo.count === count && memo.th === th && memo.dep === dep
    && memo.thx === th?.x && memo.thy === th?.y && memo.depx === dep?.x && memo.depy === dep?.y
    && (design === ASTRA_START_DESIGN || rawValuesOf(design).every((v, i) => Object.is(v, memo.raw[i])))) return memo.result;
  const check = checkAstraDesign(design);
  const runway = th && dep && Number.isFinite(th.x + th.y + dep.x + dep.y) && (th.x !== dep.x || th.y !== dep.y);
  const result = Object.freeze({
    values: check.values,
    marks: check.marks,
    flagged: check.flagged,
    problem: check.problem ?? (runway ? null : 'The Grob route has no runway (its first two points), so it is not offered.'),
    numbers: astraNumbersOf(check.values),
    points: Object.freeze(runway ? astraPointsOf(check.values, check.marks, th, dep, count) : []),
    key: JSON.stringify([check.values, check.marks]),
  });
  if (route) memoByRoute.set(route, { design, count, th, dep, thx: th?.x, thy: th?.y, depx: dep?.x, depy: dep?.y, raw: rawValuesOf(design), result });
  return result;
}

/**
 * Puts each Astra route's points where its design says (astraFor's `points`): the place, height and speed of every point
 * it has, its labels and G kept. `routes` is the setup's routes, changed in place (as weather.js placeStraightInDescent
 * places the straight-in's), so the map, the spawner's spots and the readouts show the design the aircraft fly.
 */
export function placeAstraPoints(routes) {
  for (const route of routes ?? []) {
    if (!isAstraRoute(route) || !Array.isArray(route.points)) continue;
    const made = astraFor(route).points;
    for (let i = 0; i < made.length; i++) {
      const p = route.points[i], q = made[i];
      if (!p) continue;
      if (p.x !== q.x) p.x = q.x;
      if (p.y !== q.y) p.y = q.y;
      if (p.alt !== q.alt) p.alt = q.alt;
      if (p.kt !== q.kt) p.kt = q.kt;
    }
  }
}
