// The Harvard's (CT-156's) Pattern 1 as one design, so it can be adjusted as the Grob's is (the co-author's ruling; TR-213, which unlocks
// what TR-170 kept locked, the owner told). The editor is the Grob's box made for either aircraft (grob-editor.js
// HARVARD_EDITOR); the saved designs are astra-designs.js's list, kept under their own name.
//
// A design is a plain list of inputs, each with its value, unit, kind, range, source and " · est." where it is an
// estimate, in the Grob's shape (astra-design.js ASTRA_START_DESIGN), so the same box, list and file code read it. Two
// kinds of input:
//   - the lines on the ground (the downwind's distance out, where the square leg sits, where the 45 joins initial, the
//     window and the break point): they move Pattern 1's own route points (placeHarvardPoints), the points the circuit is
//     flown from (circuit.js buildCircuit), and any other route's point that sat on the same spot (the OHB rejoin's Entry
//     Gate and Merge, the SI rejoin's Window), so the rejoins still join it. The Grob's route is never moved: its lines
//     are its own design's (astra-design.js HARVARD_WAY_BACK reads the built-in data, not the setup).
//   - the numbers the break, the final turn and the final are flown with (harvardFor's `numbers`, circuit.js
//     CT156_INNER's shape): they go to buildCircuit and buildExtendedDownwind for Pattern 1.
// Pattern height, pattern speed and climb speed are not inputs yet: they set the deconfliction's stack and the rejoins in
// many places (traffic future.md).
//
// HARVARD_START_DESIGN is the pattern exactly as the code flies it without a design: the numbers are CIRCUIT's and
// CT156_INNER's (each with its manual page), the lines Pattern 1's own points in the built-in data. A route with no
// design flies CT156_INNER itself, so nothing flies differently until a design is flown.
//
// When data fails: a design missing a number, or with one out of its range, or whose lines are out of order, flies the
// starting design's number there and lists it in `flagged` (as the Grob's does, TR-R39). A design from a file is
// untrusted: it is checked only against this file's ranges.
//
// Positions are map feet, x east and y north. "Before the threshold" is along the runway away from the departure end;
// "out" is across the centreline toward the pattern's side. Speeds KIAS; heights ft MSL on the altimeter.
import { FT_PER_NM } from '../../core/units.js';
import { legOffsetsFt } from '../../core/geo.js';
import { THRESHOLD_DATA_ELEV_FT, NUMBER_BASE_PAST_THRESHOLD_FT, PATTERN_ALT_FT } from './airfield.js';
import { CIRCUIT, CT156_INNER } from './circuit.js';
import { HARVARD_WAY_BACK, HARVARD_STRAIGHT_IN, isAstraRoute } from './astra-design.js';
import { interceptOutAtTrueAltFt, placeStraightInDescent } from './weather.js';
import MOOSE_JAW from './data/moose-jaw.json' with { type: 'json' };

/** Pattern 1's route id, and which of its points the design moves (data/moose-jaw.json PAT1; circuit.js buildCircuit reads them). */
export const HARVARD_ROUTE_ID = 'PAT1';
export const HARVARD_POINT = Object.freeze({
  threshold: 0, departureEnd: 1, crosswind: 4, abeamDeparture: 5, downwind: 6, corner: 7, finalEntry: 8,
  break: 9, breakExit: 10, perch: 11, window: 12,
});
const POINT_COUNT = HARVARD_POINT.window + 1;

/** True for Pattern 1 with all its points (a compact one, a setup saved before the routes were redrawn, is not adjusted). */
export const isHarvardRoute = (route) => route?.id === HARVARD_ROUTE_ID && Array.isArray(route.points) && route.points.length >= POINT_COUNT;

/** The window in the built-in data, in NM before the base of the numbers (Pattern 1's "Window", about 0.75 NM). */
const DATA_WINDOW_NM = (() => {
  const pts = MOOSE_JAW.routes?.find((r) => r.id === HARVARD_ROUTE_ID)?.points ?? [];
  if (pts.length < POINT_COUNT) return 0.75;
  return (-legOffsetsFt(pts[0], pts[1], pts[HARVARD_POINT.window]).alongFt + NUMBER_BASE_PAST_THRESHOLD_FT) / FT_PER_NM;
})();

/**
 * The SI rejoin as the built-in data has it (data/moose-jaw.json ENT2), in Pattern 1's runway frame: how far out from the
 * centreline it starts ("Entry Start", about 9.8 NM), is level at the straight-in height ("Entry Mid", about 4.6 NM) and
 * turns final ("Entry Gate"). Its base leg's distance and height are astra-design.js HARVARD_STRAIGHT_IN's.
 */
export const SI_ROUTE_ID = 'ENT2';
export const SI_POINT = Object.freeze({ start: 0, level: 1, gate: 2, final: 3, glide: 4, window: 5 });
const DATA_SI = (() => {
  const pat = MOOSE_JAW.routes?.find((r) => r.id === HARVARD_ROUTE_ID)?.points ?? [];
  const pts = MOOSE_JAW.routes?.find((r) => r.id === SI_ROUTE_ID)?.points ?? [];
  if (pat.length < 2 || pts.length <= SI_POINT.window) return null;
  const off = (p) => legOffsetsFt(pat[0], pat[1], p);
  return Object.freeze({ startOutFt: Math.abs(off(pts[SI_POINT.start]).crossFt), levelOutFt: Math.abs(off(pts[SI_POINT.level]).crossFt), gateOutFt: Math.abs(off(pts[SI_POINT.gate]).crossFt) });
})();
/** The least gap, ft, between where the straight-in settles on final and where the 3° path from its height starts (an engineering choice, the Grob's: astra-design.js). */
const SI_FINAL_GAP_FT = 1000;

// Ranges are sanity guards, engineering choices (estimates), not limits on the flying (the rule book: references, not walls).
// Speeds: about the T-6A's clean stall (85 KIAS) to its pattern speed and a little over. Banks: up to 80°, the most
// the stall line lets it fly at pattern speed; the turns past the SMM's figures are flown and the source says so.
const KIAS = Object.freeze([85, 250]);
const deepFreeze = (o) => { Object.values(o).forEach((v) => v && typeof v === 'object' && deepFreeze(v)); return Object.freeze(o); };

/**
 * The starting design: Pattern 1 as flown without a design. Each input { label, value, unit, kind, range, source, est }.
 * `marks` is empty (the Grob's design has marks; the shared list and file code read the same shape).
 */
export const HARVARD_START_DESIGN = deepFreeze({
  name: 'Harvard pattern (as published)',
  inputs: {
    breakPastThresholdFt: { label: 'Break: where it starts with a 10 kt headwind', value: CIRCUIT.breakPastThresholdFt, unit: 'ft', kind: 'past the threshold (later with more headwind, earlier with less)', range: [0, 7000], source: 'SMM 4.17 para 39 and 4.18 para 42; owner\'s ruling', est: false },
    breakBankDeg: { label: 'Break: bank', value: CT156_INNER.breakBankDeg, unit: '°', kind: 'bank', range: [30, 80], source: 'SMM 4.17 para 39: 60° and 2 G', est: false },
    downwindOutFt: { label: 'Downwind: distance out', value: HARVARD_WAY_BACK?.downwindOutFt ?? 12180, unit: 'ft', kind: 'across the centreline (about 2.0 NM)', range: [6000, 30000], source: 'Pattern 1\'s route points; owner\'s ruling', est: false },
    squareLegFt: { label: 'Base: where the square leg sits', value: HARVARD_WAY_BACK?.squareLegFt ?? 19550, unit: 'ft', kind: 'before the threshold (about 3.2 NM, on the OHB rejoin line)', range: [8000, 40000], source: 'Pattern 1\'s route points; owner\'s ruling', est: false },
    fortyFiveMeetsFt: { label: 'Initial: where the 45 joins it, on the extended centreline', value: HARVARD_WAY_BACK?.fortyFiveMeetsFt ?? 15780, unit: 'ft', kind: 'before the threshold (about 2.6 NM)', range: [6000, 36000], source: 'Pattern 1\'s route points; owner\'s ruling', est: false },
    finalTurnKias: { label: 'Speed at the perch and round the final turn', value: CT156_INNER.finalTurnKias, unit: 'kt', kind: 'indicated (KIAS)', range: KIAS, source: 'SMM 4.17 para 41, 4.19 para 43: 120 KIAS', est: false },
    finalTurnBankDeg: { label: 'Final turn: bank', value: CT156_INNER.finalTurnBankDeg, unit: '°', kind: 'bank (the perch is searched so the turn rolls out at the window)', range: [15, 60], source: 'SMM 4.19 paras 43-48: up to 45°; 35° nominal', est: false },
    windowNm: { label: 'Final: where the final turn rolls out, on the 3° path (the window)', value: Math.round(DATA_WINDOW_NM * 1000) / 1000, unit: 'NM', kind: 'before the base of the numbers, on the centreline', range: [0.3, 2], source: 'Pattern 1\'s route points; owner\'s ruling', est: false },
    thresholdKias: { label: 'Threshold speed', value: CT156_INNER.thresholdKias, unit: 'kt', kind: 'indicated (KIAS)', range: [80, 160], source: 'SMM 4.1 para 1; owner\'s ruling: 100 KIAS', est: false },
    // Map ticket 44 (the co-author's ruling): a set circuit downwind, the final turn's bank solved to reach the window.
    circuitDownwindRule: { label: 'Circuit downwind: how its distance out is set', value: 'searched-perch', allowed: ['searched-perch', 'set-distance'], flown: ['searched-perch', 'set-distance'], source: 'Searched perch: as published. Set distance: co-author\'s ruling', est: false },
    circuitDownwindOutFt: { label: 'Circuit downwind: distance out (flown with "set distance")', value: 4000, unit: 'ft', kind: 'across the centreline', range: [1500, 10000], source: 'Worked out by the sim in calm air', est: true },
    // Map ticket 45 (the co-author's ruling): the Grob's crosswind rules, today's by default.
    crosswindTurnRule: { label: 'Crosswind turn: its rule (on reaching pattern height and speed, or at a point along the upwind)', value: 'height-and-speed', allowed: ['height-and-speed', 'ground-point'], flown: ['height-and-speed', 'ground-point'], source: 'Owner\'s ruling: on reaching 220 KIAS at pattern height', est: false },
    crosswindTurnAlongFt: { label: 'Crosswind turn: the point along the upwind (flown only with that rule)', value: 24000, unit: 'ft', kind: 'past the threshold, on the extended centreline', range: [7000, 40000], source: 'Worked out by the sim in calm air', est: true },
    // Map tickets 46 and 47 (the co-author's ruling): the heights, the SI base leg and where the SI is level.
    patternAltFt: { label: 'Pattern height', value: PATTERN_ALT_FT, unit: 'ft', kind: 'MSL, on the altimeter', range: [2500, 6000], source: 'Owner\'s ruling: 3,500 ft (SMM 4.14 and the EFIG say 3,000)', est: false },
    straightInAltFt: { label: 'Straight-in height: base and final are flown at it to the 3° path', value: HARVARD_STRAIGHT_IN?.altFt ?? 2700, unit: 'ft', kind: 'MSL, on the altimeter', range: [2300, 5000], source: 'Owner\'s ruling: 2,700 ft', est: false },
    straightInBaseFt: { label: 'Straight-in base leg: where it sits', value: HARVARD_STRAIGHT_IN?.baseFt ?? 23660, unit: 'ft', kind: 'before the threshold (about 3.9 NM)', range: [12000, 48000], source: 'Straight-in route points; owner\'s ruling', est: false },
    straightInLevelOutFt: { label: 'Straight-in: where it is level at its height, out along the SI rejoin line', value: DATA_SI?.levelOutFt ?? 27978, unit: 'ft', kind: 'from the extended centreline (about 4.6 NM)', range: [8000, 55000], source: 'Straight-in route points; owner\'s ruling', est: false },
    breakoutAltFt: { label: 'Breakout height', value: 4500, unit: 'ft', kind: 'MSL, on the altimeter', range: [3500, 5500], source: 'Owner\'s ruling: 4,500 ft', est: false },
  },
  marks: {},
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fits = (def, v) => (def.allowed ? def.allowed.includes(v) : typeof v === 'number' && Number.isFinite(v) && v >= def.range[0] && v <= def.range[1]);
const withUnit = (def, n) => (!def.unit ? String(n) : def.unit === '°' ? `${n}°` : `${n} ${def.unit}`);
const said = (v) => (typeof v === 'number' ? String(v) : typeof v === 'string' ? `"${v.slice(0, 40)}"` : v === undefined ? 'missing' : `a ${typeof v}`);
const group = (n) => n.toLocaleString('en-US');
const round = (def, n) => (def.unit === 'ft' ? Math.round(n) : Math.round(n * 1000) / 1000);
/** True when the design flies its set circuit downwind (map ticket 44). */
export const setsCircuitDownwind = (v) => v.circuitDownwindRule === 'set-distance';

/** How far out the corner of the square leg and the 45° leg lies, ft: the data's 45° leg keeps its angle (HARVARD_WAY_BACK). */
export function cornerOutFt(v) {
  const h = HARVARD_WAY_BACK;
  if (!h) return 0;
  return h.cornerOutFt * (v.squareLegFt - v.fortyFiveMeetsFt) / (h.squareLegFt - h.fortyFiveMeetsFt);
}

/**
 * Checks a design (`raw`, untrusted: { inputs: { key: { value } } }) against the starting design's ranges. Returns
 * { values, marks, flagged, problem }, as astra-design.js checkAstraDesign does: `values` one number per input, the
 * starting design's where `raw`'s is missing, out of range or out of order; `flagged` says each replaced one in words.
 */
export function checkHarvardDesign(raw) {
  const flagged = [];
  const given = isPlain(raw) && isPlain(raw.inputs) ? raw.inputs : null;
  const out = {};
  for (const [key, def] of Object.entries(HARVARD_START_DESIGN.inputs)) {
    const entry = given?.[key];
    const value = isPlain(entry) ? entry.value : undefined;
    if (fits(def, value)) { out[key] = value; continue; }
    out[key] = def.value;
    const outside = def.allowed ? `not one of ${def.allowed.join(', ')}` : `outside ${def.range[0]} to ${withUnit(def, def.range[1])}`;
    flagged.push(`${def.label}: ${said(value)}${value === undefined ? '' : ` is ${outside}`}; the starting design's ${typeof def.value === 'number' ? withUnit(def, round(def, def.value)) : def.value} is flown.`);
  }
  let values = out;
  const start = HARVARD_START_DESIGN.inputs;
  const ft = (def, n) => withUnit(def, Math.round(n));
  // The way back in order: the square leg, then the 45, then initial (the 45 joins nearer the threshold, by at least
  // 1,000 ft: an engineering choice so the 45° leg has some length), and the corner inside the downwind.
  const outOfOrder = values.fortyFiveMeetsFt > values.squareLegFt - 1000;
  if (outOfOrder || cornerOutFt(values) >= values.downwindOutFt - 1000) {
    const why = outOfOrder
      ? `the 45 (${ft(start.fortyFiveMeetsFt, values.fortyFiveMeetsFt)}) must join initial at least 1,000 ft nearer the threshold than the square leg (${ft(start.squareLegFt, values.squareLegFt)})`
      : `the corner of the square leg and the 45 lies ${group(Math.round(cornerOutFt(values)))} ft out, not at least 1,000 ft inside the downwind (${ft(start.downwindOutFt, values.downwindOutFt)})`;
    flagged.push(`The way back is out of order: ${why}; the starting design's square leg, 45 and downwind are flown.`);
    values = { ...values, squareLegFt: start.squareLegFt.value, fortyFiveMeetsFt: start.fortyFiveMeetsFt.value, downwindOutFt: start.downwindOutFt.value };
  }
  // The window is on final, inside where initial starts (the final turn rolls out there from the perch).
  if (values.windowNm * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT >= values.fortyFiveMeetsFt - 2000) {
    flagged.push(`${start.windowNm.label} (${values.windowNm} NM) is not at least 2,000 ft inside where the 45 joins initial; the starting design's ${round(start.windowNm, start.windowNm.value)} NM is flown.`);
    values = { ...values, windowNm: start.windowNm.value };
  }
  // The straight-in under the pattern, and level before it turns base and after it leaves "Entry Start".
  if (values.straightInAltFt > values.patternAltFt - 200) {
    flagged.push(`${start.straightInAltFt.label} (${ft(start.straightInAltFt, values.straightInAltFt)}) is not at least 200 ft under the pattern height (${ft(start.patternAltFt, values.patternAltFt)}); the starting design's ${ft(start.straightInAltFt, start.straightInAltFt.value)} is flown.`);
    values = { ...values, straightInAltFt: start.straightInAltFt.value };
  }
  if (DATA_SI && (values.straightInLevelOutFt < DATA_SI.gateOutFt + 2000 || values.straightInLevelOutFt > DATA_SI.startOutFt - 2000)) {
    flagged.push(`${start.straightInLevelOutFt.label} (${ft(start.straightInLevelOutFt, values.straightInLevelOutFt)}) is not between "Entry Gate" (${group(Math.round(DATA_SI.gateOutFt))} ft) and "Entry Start" (${group(Math.round(DATA_SI.startOutFt))} ft) with 2,000 ft to spare; the starting design's ${ft(start.straightInLevelOutFt, start.straightInLevelOutFt.value)} is flown.`);
    values = { ...values, straightInLevelOutFt: start.straightInLevelOutFt.value };
  }
  // Moved with its base leg, "Final" (where the turns from base settle on final) stays at least SI_FINAL_GAP_FT outside the
  // 3° point from its height, measured on a standard day (as the Grob's: astra-design.js checkAstraDesign).
  const si = HARVARD_STRAIGHT_IN;
  const glideOutFt = (alt) => interceptOutAtTrueAltFt(Math.tan(3 * Math.PI / 180), alt);
  const finalGapOf = (v) => si.finalOutFt + (v.straightInBaseFt - si.baseFt) - glideOutFt(v.straightInAltFt);
  if (si && finalGapOf(values) < SI_FINAL_GAP_FT) {
    flagged.push(`The straight-in base leg (${ft(start.straightInBaseFt, values.straightInBaseFt)}) and height (${ft(start.straightInAltFt, values.straightInAltFt)}) leave ${group(Math.round(finalGapOf(values)))} ft on final before the 3° path starts, under ${group(SI_FINAL_GAP_FT)} ft; the starting design's two are flown.`);
    values = { ...values, straightInBaseFt: start.straightInBaseFt.value, straightInAltFt: start.straightInAltFt.value };
  }
  return { values: Object.freeze(values), marks: Object.freeze({}), flagged: Object.freeze(flagged), problem: null };
}

/** The design a route flies: its own, or the starting design. */
export const harvardDesignOf = (route) => route?.design ?? HARVARD_START_DESIGN;

/** The numbers Pattern 1's break, final turn and final are flown with (circuit.js CT156_INNER's shape), from a design's checked values. */
export function harvardNumbersOf(v) {
  return Object.freeze({
    ...CT156_INNER,
    breakBankDeg: v.breakBankDeg,
    finalTurnKias: v.finalTurnKias,
    finalTurnBankDeg: v.finalTurnBankDeg,
    thresholdKias: v.thresholdKias,
    touchdownKias: Math.min(v.thresholdKias, CIRCUIT.touchdownKias),
    breakPastThresholdFt: v.breakPastThresholdFt,
    patternAltFt: v.patternAltFt,
    breakoutAltFt: v.breakoutAltFt,
    crosswindTurnRule: v.crosswindTurnRule,
    crosswindTurnAlongFt: v.crosswindTurnAlongFt,
    // The set circuit downwind (map ticket 44): the break rolls out on it and the bank is solved (astra-circuit.js solveFinalTurn).
    ...(setsCircuitDownwind(v) ? { circuitDownwindOutFt: v.circuitDownwindOutFt, downwindLine: true } : {}),
  });
}

const memoByRoute = new WeakMap();
/**
 * What Pattern 1 flies (route.js, sim.js): { values, flagged, problem, numbers, key }. A route with no design flies
 * CT156_INNER itself and its key is '' (so a setup that never flew a design is cached and flown exactly as before).
 */
export function harvardFor(route) {
  const design = route?.design ?? null;
  if (!design) return START_RESULT;
  const memo = memoByRoute.get(route);
  const raw = JSON.stringify(design.inputs ?? null);
  if (memo && memo.design === design && memo.raw === raw) return memo.result;
  const check = checkHarvardDesign(design);
  const result = Object.freeze({ ...check, numbers: harvardNumbersOf(check.values), key: JSON.stringify(check.values) });
  memoByRoute.set(route, { design, raw, result });
  return result;
}
const START_RESULT = Object.freeze({ ...checkHarvardDesign(HARVARD_START_DESIGN), numbers: CT156_INNER, key: '' });

/**
 * Where a design's lines put Pattern 1's points, from the route's runway (its points 0 and 1) and the side its downwind is
 * on (point 6). Returns { points: { [index]: { x, y, alt? } }, siBase: null } for the indices it moves, or null without a
 * runway. `pts` are the route's points now: the break exit and the perch keep their place relative to the break and
 * the window, so they move with them.
 */
export function harvardPointsOf(v, pts) {
  const th = pts?.[0], dep = pts?.[1];
  if (!th || !dep || !(Math.hypot(dep.x - th.x, dep.y - th.y) > 0)) return null;
  const tau = Math.atan2(dep.x - th.x, dep.y - th.y);
  const ux = Math.sin(tau), uy = Math.cos(tau), nx = Math.cos(tau), ny = -Math.sin(tau); // legOffsetsFt's along and cross
  const at = (along, cross) => ({ x: Math.round((th.x + along * ux + cross * nx) * 10) / 10, y: Math.round((th.y + along * uy + cross * ny) * 10) / 10 });
  const off = (p) => legOffsetsFt(th, dep, p);
  const P = HARVARD_POINT;
  const side = Math.sign(pts[P.downwind] ? off(pts[P.downwind]).crossFt : -1) || -1;
  const out = {};
  for (const i of [P.crosswind, P.abeamDeparture]) if (pts[i]) out[i] = at(off(pts[i]).alongFt, side * v.downwindOutFt);
  out[P.downwind] = at(-v.squareLegFt, side * v.downwindOutFt);
  out[P.corner] = at(-v.squareLegFt, side * cornerOutFt(v));
  out[P.finalEntry] = at(-v.fortyFiveMeetsFt, 0);
  if (pts[P.break]) {
    const was = off(pts[P.break]).alongFt;
    out[P.break] = at(v.breakPastThresholdFt, 0);
    if (pts[P.breakExit]) { const e = off(pts[P.breakExit]); out[P.breakExit] = at(e.alongFt + v.breakPastThresholdFt - was, e.crossFt); }
  }
  const win = pts[P.window];
  if (win) {
    const was = off(win).alongFt;
    const along = -(v.windowNm * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT);
    // On the same glide path the window had, through the base of the numbers.
    const wasFromAim = -was + NUMBER_BASE_PAST_THRESHOLD_FT;
    const slope = wasFromAim > 0 ? (win.alt - THRESHOLD_DATA_ELEV_FT) / wasFromAim : Math.tan(3 * Math.PI / 180);
    out[P.window] = { ...at(along, 0), alt: Math.round((THRESHOLD_DATA_ELEV_FT + slope * (-along + NUMBER_BASE_PAST_THRESHOLD_FT)) * 10) / 10 };
    if (pts[P.perch]) { const p = off(pts[P.perch]); out[P.perch] = at(p.alongFt + along - was, setsCircuitDownwind(v) ? side * v.circuitDownwindOutFt : p.crossFt); }
  }
  // Pattern height (map ticket 46): every point flown at the pattern height now (the break's, 3,500 ft as published) takes the design's.
  const wasAlt = pts[P.break]?.alt;
  for (let i = P.departureEnd + 1; i < P.window; i++) {
    if (!pts[i] || !Number.isFinite(wasAlt) || Math.abs(pts[i].alt - wasAlt) > 1) continue;
    out[i] = { ...(out[i] ?? { x: pts[i].x, y: pts[i].y }), alt: v.patternAltFt };
  }
  // The straight-in's handles (not Pattern 1's points): its base leg where it turns final, and where it is level.
  if (DATA_SI) {
    out.siBase = at(-v.straightInBaseFt, side * DATA_SI.gateOutFt);
    out.siLevel = at(-v.straightInBaseFt, side * v.straightInLevelOutFt);
  }
  out.xwind = at(v.crosswindTurnAlongFt, 0); // the crosswind turn's ground point, for its map handle (the co-author's ruling)
  return { points: out, side };
}

/**
 * Puts Pattern 1's points where its design says (harvardPointsOf), and moves any other route's point that sat on one
 * of them (within a foot) to the same new place: the OHB rejoin's Entry Gate and Merge, the SI rejoin's Window; the OHB
 * rejoin's points further out on the square leg's line move along the runway with it. The
 * Grob's route is left alone (its lines are its own design's). `routes` is the setup's routes, changed in place.
 */
export function placeHarvardPoints(routes) {
  const pat = (routes ?? []).find(isHarvardRoute);
  if (!pat) return;
  const v = harvardFor(pat).values;
  const made = harvardPointsOf(v, pat.points);
  if (!made) return;
  const wasAlt = pat.points[HARVARD_POINT.break]?.alt; // the pattern height before this design
  // The square leg as it lies now, before anything moves: the OHB rejoin comes in along it from outside the downwind.
  const th = pat.points[0], dep = pat.points[1];
  const wasSquare = legOffsetsFt(th, dep, pat.points[HARVARD_POINT.downwind]);
  const nowSquare = legOffsetsFt(th, dep, made.points[HARVARD_POINT.downwind]);
  const moves = [];
  for (const [i, q] of Object.entries(made.points)) {
    const p = pat.points[i];
    if (!p) continue; // the straight-in's handle spots
    moves.push({ from: { x: p.x, y: p.y }, to: q });
    p.x = q.x;
    p.y = q.y;
    if (q.alt !== undefined) p.alt = q.alt;
  }
  for (const route of routes) {
    if (route === pat || isAstraRoute(route) || !Array.isArray(route.points)) continue;
    for (const p of route.points) {
      const m = moves.find((mv) => Math.abs(mv.from.x - p.x) < 1 && Math.abs(mv.from.y - p.y) < 1);
      if (!m) {
        // A rejoin point on the square leg carried on out past the downwind (the OHB rejoin's Entry Start and Mid) moves
        // along the runway with the square leg, so the rejoin stays one straight line onto it.
        const o = legOffsetsFt(th, dep, p);
        if (Math.abs(o.alongFt - wasSquare.alongFt) < 1 && Math.sign(o.crossFt) === Math.sign(wasSquare.crossFt) && Math.abs(o.crossFt) > Math.abs(wasSquare.crossFt)) {
          const tau = Math.atan2(dep.x - th.x, dep.y - th.y), d = nowSquare.alongFt - wasSquare.alongFt;
          p.x = Math.round((p.x + d * Math.sin(tau)) * 10) / 10;
          p.y = Math.round((p.y + d * Math.cos(tau)) * 10) / 10;
        }
        // A rejoin point at the old pattern height takes the new one (the OHB rejoin; the SI rejoin's "Entry Start").
        if ((route.id === 'ENT1' || route.id === SI_ROUTE_ID) && Number.isFinite(wasAlt) && Math.abs(p.alt - wasAlt) <= 1) p.alt = v.patternAltFt;
        continue;
      }
      p.x = m.to.x;
      p.y = m.to.y;
      if (m.to.alt !== undefined) p.alt = m.to.alt;
    }
  }
  placeStraightIn(routes.find((r) => r.id === SI_ROUTE_ID), v, th, dep, made.side);
  placeStraightInDescent(routes); // the 3° point from the straight-in's height (TR-80)
}

/**
 * The SI rejoin (map tickets 46 and 47): its line, base leg and turn onto final ("Entry Start" to "Final") moved along
 * the runway to the design's base leg; "Entry Mid" out along that line to where it is level; the straight-in height on
 * "Entry Mid", "Entry Gate", "Final" and "Glide path". `th`, `dep`: Pattern 1's runway; `side`: its pattern's side.
 */
function placeStraightIn(si, v, th, dep, side) {
  if (!si || !Array.isArray(si.points) || si.points.length <= SI_POINT.window) return;
  const P = SI_POINT, pts = si.points;
  const tau = Math.atan2(dep.x - th.x, dep.y - th.y);
  const ux = Math.sin(tau), uy = Math.cos(tau), nx = Math.cos(tau), ny = -Math.sin(tau);
  const d = -v.straightInBaseFt - legOffsetsFt(th, dep, pts[P.gate]).alongFt;
  for (const i of [P.start, P.level, P.gate, P.final]) {
    pts[i].x = Math.round((pts[i].x + d * ux) * 10) / 10;
    pts[i].y = Math.round((pts[i].y + d * uy) * 10) / 10;
  }
  const level = legOffsetsFt(th, dep, pts[P.level]);
  const across = side * v.straightInLevelOutFt - level.crossFt;
  pts[P.level].x = Math.round((pts[P.level].x + across * nx) * 10) / 10;
  pts[P.level].y = Math.round((pts[P.level].y + across * ny) * 10) / 10;
  for (const i of [P.level, P.gate, P.final, P.glide]) pts[i].alt = v.straightInAltFt;
}
