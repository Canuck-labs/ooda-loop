// What the screen hands the map (specs/SPEC-traffic.md: The screen): the routes with their
// drawn path and turn data, the leg lengths with the middle of each leg, the aircraft, the
// conflicts and the trails, and the one line each route gets in the routes list.
//
// Pure: it reads the engine's setup and state and returns plain data. It changes nothing
// and works out no flight math of its own (radius, bank and the drawn path are the engine's).
import { DEFAULT_ROUTE_OPTIONS, FLOWN_KINDS, simRouteOptions, routePath, drawPath, drawPathFrom, closestDistFt, legDistances, pointTurn, turnAtPoint, computeWindPerch, generateWindAdjustedTrack, flownBuildOf, straightInFinalStepOf } from './route.js';
import { buildDownwindStraightIn, straightInTurnsFor } from './randomize.js';
import { temperatureKey } from './weather.js';
import { ASTRA_POINT, astraFor, isAstraRoute } from './astra-design.js';
import { harvardFor } from './harvard-design.js';
import { buildAstraStraightIn, astraStraightInRouteFor } from './astra-circuit.js';
import { legOffsetsFt } from '../../core/geo.js';
import { gFromBankDeg } from '../../core/flight-math.js';

const isShowing = (route) => route.visible !== false;

/**
 * Pattern 1's line without the runway part (the owner's ruling): from the departure end round to the window, drawn open. For drawing only; the aircraft
 * still fly the whole circuit. A track without the departure end and the window marked comes back whole.
 */
function windowToDeparture(track) {
  if (!Array.isArray(track)) return { path: track, cut: false };
  const from = track.findIndex((p) => p.src === 1);
  const to = track.findIndex((p) => p.phase === 'final');
  if (from < 0 || to <= from) return { path: track, cut: false };
  // The whole circuit's lowest height (the threshold) goes with it: the 3D view sets its ground there (view3d groundFt).
  const lowFt = Math.min(...track.map((p) => p.alt).filter(Number.isFinite));
  return { path: track.slice(from, to + 1), cut: true, lowFt };
}

/** The SI pattern's line on the map (the owner's ruling): its id, name and colour as the routes list shows them. */
export const SI_PATTERN = Object.freeze({ id: 'SI_PATTERN', name: 'SI pattern', kind: 'entry', color: '#ffa657' });
/** The SI pattern's line meets the SI Rejoin this far past where the straight-in joins it, ft (drawing only; an engineering choice). */
const SI_DRAW_EASE_FT = 1000;
const siLines = new WeakMap(); // Pattern 1's route → { key, ent2, path }: flown once per wind, not every frame

/**
 * The line an SI-pattern aircraft flies (Traffic spec 4.15, TR-61), for drawing only: Pattern 1 as the sim flies it in
 * this wind (its built circuit, issue log G-51) from the threshold round to abeam the departure end, then the straight-in
 * the sim flies from there in this wind (randomize.js buildDownwindStraightIn, the same code the aircraft use: down to
 * 2,700 ft at 220 KIAS, onto the SI Rejoin's base),
 * then the SI Rejoin from where that straight-in joins it (its nearest point, as sim.js joins it: TR-201, issue log G-25;
 * it was drawn from its Entry Gate, so a straight-in that settled past the Gate doubled back) to the runway, as the sim
 * flies it in this wind (its turns planned for the wind with the setting on, TR-201). Null without Pattern 1 and the SI
 * Rejoin (ENT2).
 */
export function siPatternPath(routes, windFromDeg = 360, windKt = 0, options = DEFAULT_ROUTE_OPTIONS) {
  const pat = routes.find((r) => r.id === 'PAT1'), ent2 = routes.find((r) => r.id === 'ENT2');
  if (!pat || !ent2 || pat.points.length < 7 || ent2.points.length < 3) return null;
  // Kept while nothing the flown line reads changes: the wind, the day's temperature (true airspeeds), TR-201's setting,
  // and Pattern 1's and the SI Rejoin's points and the Harvard design (TR-213). The design moves both routes' points in
  // place (harvard-design.js placeHarvardPoints), so the routes themselves are the same objects: keyed on the routes
  // alone, a moved SI base leg kept the old line while the aircraft flew the new one (the co-author's ruling).
  const key = JSON.stringify([windFromDeg, windKt, temperatureKey(), straightInTurnsFor(options), harvardFor(pat).key, pat.points, ent2.points]);
  const kept = siLines.get(pat);
  if (kept && kept.key === key && kept.ent2 === ent2) return kept.path;
  const a = pat.points[5], b = pat.points[6]; // abeam the departure end, then the outer downwind
  const legHeadingDeg = ((Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI + 360) % 360;
  const flyOptions = { ...simRouteOptions({ routeOptions: options }), windFromDeg, windKt };
  // The lap round to abeam the departure end is Pattern 1's own path as the sim flies it in this wind (route.js routePath:
  // the built circuit, the Overhead break's line), to the first place on its outer downwind at or past abeam point 5,
  // where sim.js siPatternTick starts the straight-in. It was Pattern 1's points 1-6 with rounded corners in calm air,
  // which cut the crosswind end inside the flown circuit on a diagonal line nobody flies (issue log G-51).
  const lap = routePath(pat, flyOptions).points;
  const abeam = lap.findIndex((q) => q.phase === 'outer_downwind' && legOffsetsFt(a, b, q).alongFt >= 0);
  let round, from;
  if (abeam > 0) {
    const q = lap[abeam];
    round = lap.slice(0, abeam);
    from = { x: q.x, y: q.y, alt: q.alt ?? a.alt ?? 3500, kias: q.kt ?? a.kt ?? 220, headingDeg: Number.isFinite(q.headingDeg) ? q.headingDeg : legHeadingDeg, bankDeg: q.bankDeg ?? 0 };
  } else {
    // A Pattern 1 the circuit is not built for (no outer downwind): its points with rounded corners, from point 5.
    round = drawPath({ id: 'SI_ROUND', name: 'SI pattern', kind: 'entry', points: pat.points.slice(0, 6) }, options);
    from = { x: a.x, y: a.y, alt: a.alt ?? 3500, kias: a.kt ?? 220, headingDeg: legHeadingDeg, bankDeg: 0 };
  }
  const flown = buildDownwindStraightIn(pat.points, from, { windFromDeg, windKt }, ent2, { plannedTurn: straightInTurnsFor(options) });
  // Drawn from a little past the join, so the line eases onto the route as the aircraft's join does (path-follower.js
  // startJoin) instead of stepping sideways onto it.
  const home = flown.length ? drawPathFrom(ent2, closestDistFt(ent2, flown[flown.length - 1], flyOptions) + SI_DRAW_EASE_FT, flyOptions) : [];
  const path = [...round.map((p) => ({ x: p.x, y: p.y, alt: p.alt })), ...flown.map((p) => ({ x: p.x, y: p.y, alt: p.alt })), ...home];
  siLines.set(pat, { key, ent2, path });
  return path;
}

/** The Grob's SI pattern line on the map (issue log G-23; the co-author's ruling): its row. */
export const GROB_SI_PATTERN = Object.freeze({ id: 'GROB_SI_PATTERN', name: 'Grob SI pattern', kind: 'entry', color: '#e3b341' });
const grobSiLines = new WeakMap(); // the Grob pattern route → { key, ent2, pat1, path }: flown once per wind and design

/**
 * The line a Grob on its SI pattern flies (TR-183, TR-186 (N1), TR-187; spec 4.19 item 11), for drawing only, as
 * siPatternPath draws the CT-156's: its lap from touchdown round to abeam its departure end on its pattern downwind (its
 * route's flown lap, route.js flownBuildOf, to the first point where the sim's Grob starts down: sim.js
 * astraDescentDue), then the straight-in the sim flies from there in this wind (astra-circuit.js buildAstraStraightIn,
 * the same code the Grob uses: down to its straight-in height, slowing, the turn onto base), then the straight-in route
 * it really flies from where it joins it (astra-circuit.js astraStraightInRouteFor, the sim's own rule: ENT2 itself, its
 * own copy with its 30° turn onto final when the straight-in's turns are planned for the wind, TR-201, or its design's
 * moved copy, TR-187), easing on as the SI pattern's line does. Null without a Grob pattern that builds, ENT2, or Pattern 1.
 */
export function grobSiPatternPath(routes, windFromDeg = 360, windKt = 0, options = DEFAULT_ROUTE_OPTIONS) {
  const pat = routes.find((r) => isAstraRoute(r) && r.kind === 'pattern' && Array.isArray(r.points));
  const ent2 = routes.find((r) => r.id === 'ENT2'), pat1 = routes.find((r) => r.id === 'PAT1') ?? null;
  if (!pat || !ent2 || !pat1 || ent2.points.length < 3) return null;
  const flyOptions = { ...simRouteOptions({ routeOptions: options }), windFromDeg, windKt };
  const design = astraFor(pat);
  const planned = straightInTurnsFor(options);
  const key = `${windFromDeg}_${windKt}_${temperatureKey()}_${planned}_${design.key}_${JSON.stringify(ent2.points)}_${JSON.stringify(pat1.points[12] ?? null)}_${JSON.stringify(pat.points[ASTRA_POINT.window] ?? null)}`;
  const kept = grobSiLines.get(pat);
  if (kept && kept.key === key) return kept.path;
  const lap = flownBuildOf(pat, flyOptions)?.track;
  const th = design.points[ASTRA_POINT.threshold], dep = design.points[ASTRA_POINT.departureEnd];
  const si = astraStraightInRouteFor(ent2, pat1, design.numbers, `${pat.id}:SI_DRAWN`, pat.id, planned, pat);
  if (!lap?.length || !th || !dep || !si) return null;
  const runwayFt = Math.hypot(dep.x - th.x, dep.y - th.y);
  const abeam = lap.findIndex((q) => q.phase === 'outer_downwind' && legOffsetsFt(th, dep, q).alongFt <= runwayFt);
  if (abeam < 0) return null;
  const a = lap[abeam];
  const flight = buildAstraStraightIn(design.points, { x: a.x, y: a.y, alt: a.alt, kias: a.kt, headingDeg: a.headingDeg, bankDeg: a.bankDeg ?? 0 }, { windFromDeg, windKt }, design.numbers, si);
  if (!flight?.length) return null;
  const home = drawPathFrom(si, closestDistFt(si, flight[flight.length - 1], flyOptions) + SI_DRAW_EASE_FT, flyOptions);
  const path = [...lap.slice(0, abeam), ...flight, ...home].map((p) => ({ x: p.x, y: p.y, alt: p.alt }));
  grobSiLines.set(pat, { key, path });
  return path;
}

/** Where a route joins, as the routes list says it: "→ Overhead break P8" for an entry, "P6 → P1" for a split (points from 1). */
export function routeLink(route, routes) {
  if (route.kind === 'entry') {
    const pattern = routes.find((r) => r.id === route.attachTo);
    return pattern ? `→ ${pattern.name} P${route.mergeIndex + 1}` : 'Not linked';
  }
  if (route.kind === 'split') {
    const joined = routes.some((r) => r.id === route.attachTo) && routes.some((r) => r.id === route.sourceRoute);
    return joined ? `P${route.sourceIndex + 1} → P${route.mergeIndex + 1}` : 'Not linked';
  }
  return '';
}

// ── The Grob's design on screen (grob-pattern-plan.md "When data fails"; TR-171) ─────────────────────────────────────────

const warned = new Set();
/** The sim never stops for a bad design: its message goes to the console once, however often the screen asks. */
function warnOnce(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`Grob design: ${message}`);
}

/**
 * What the Grob's build says about its design, for the screen: null for any other route and for a design with nothing to
 * say (the starting design, in any wind to 35 kt), else { problem, flagged, tightLegs, windowMissFt, finalTurnBankDeg }.
 * `problem` (the build's, route.js flownBuildOf) is a design the builder cannot fly: the route is not offered.
 * `flagged` is the design check's list of numbers it replaced with the starting design's (astra-design.js astraFor, kept
 * with the route, the one list the builder flew from; the check is not run again here). `tightLegs` are the build's turns
 * too tight to fly at their speed (TR-171). `windowMissFt` is how far the final turn still rolled out from the window when
 * that is more than WINDOW_MISS_FT (a turn that cannot make the window, TR-190), else 0. `windowMissBy`, on a route saved
 * before the lap (V2.490, seven points) whose build gives each path's miss, says which missed: 'lap', 'overhead' or 'both'
 * (null otherwise), so a good overhead does not read as a bad one (G-49). Nothing here is worked out again: it is read.
 */
export function designNotesOf(route, options = DEFAULT_ROUTE_OPTIONS) {
  if (!isAstraRoute(route) || !Array.isArray(route.points)) return null;
  const built = flownBuildOf(route, options);
  const problem = built?.problem ?? null;
  const flagged = astraFor(route).flagged;
  const tightLegs = built?.tightLegs ?? [];
  const windowMissFt = built?.windowMissFt > WINDOW_MISS_FT ? built.windowMissFt : 0;
  if (!problem && !flagged.length && !tightLegs.length && !windowMissFt) return null;
  const by = built?.windowMissByPath;
  const windowMissBy = windowMissFt && by
    ? (by.lap > WINDOW_MISS_FT && by.overhead > WINDOW_MISS_FT ? 'both' : by.lap > WINDOW_MISS_FT ? 'lap' : 'overhead')
    : null;
  return { problem, flagged, tightLegs, windowMissFt, windowMissBy, finalTurnBankDeg: built?.finalTurnBankDeg };
}

/**
 * What an aircraft on this route shows on its tag (map2d.js getPflBadge): { designFlag } when the design has a replaced number
 * (a small flag), { tooTight } when a leg is too tight to fly ("[TOO TIGHT]", TR-171), { missesWindow } when the final turn
 * cannot roll out at the window ("[MISSES WINDOW]", TR-190), with { missesWindowBy } naming the path that missed on a
 * route saved before the lap (G-49); null when none. Takes `designNotesOf`'s answer.
 */
export function designMarksOf(notes) {
  if (!notes || (!notes.flagged.length && !notes.tightLegs.length && !notes.windowMissFt)) return null;
  return {
    designFlag: notes.flagged.length > 0, tooTight: notes.tightLegs.length > 0, missesWindow: notes.windowMissFt > 0,
    ...(notes.windowMissBy ? { missesWindowBy: notes.windowMissBy } : {}),
  };
}

/** The message of a design the builder cannot fly, or null; logged once. The Type list leaves the Grob out while there is one (aircraft.js). */
export function designProblemOf(route, options = DEFAULT_ROUTE_OPTIONS) {
  const problem = isAstraRoute(route) && Array.isArray(route.points) ? flownBuildOf(route, options)?.problem ?? null : null;
  if (problem) warnOnce(problem);
  return problem;
}

/**
 * The lines the routes list shows under the Grob's row: each number the checker replaced (its own sentence), or the
 * message of a design that is not offered. Empty for every other route and a design with nothing to say.
 */
export function designNoteLines(route, options = DEFAULT_ROUTE_OPTIONS) {
  const notes = designNotesOf(route, options);
  if (!notes) return [];
  if (notes.problem) { warnOnce(notes.problem); return [`Grob design: ${notes.problem}`]; }
  if (!notes.flagged.length) return [];
  return notes.flagged.length === 1
    ? [`Grob design: ${notes.flagged[0]}`]
    : [`Grob design: ${notes.flagged.length} numbers replaced by the starting design's:`, ...notes.flagged];
}

/** A turn counts as flown banked from this bank, degrees (a display choice: it keeps a too-tight leg's yellow on its turn, not the straight before it). */
const BANKED_DEG = 5;

/**
 * A final turn counts as missing the window when it still rolls out further than this from it, ft (an estimate, a display
 * choice: the shared ±100 ft margin; the starting design misses by 13 ft or less from calm to 35 kt). The owner, TR-190: it
 * shows like a too-tight turn.
 */
const WINDOW_MISS_FT = 100;

/**
 * The parts of the Grob's lap drawn yellow (TR-171): for each of the build's too-tight legs, and the final turn when it
 * cannot make the window (`missesWindow`, TR-190), the stretches of its flown lap that are in the leg's phases and banked.
 * [[{ x, y, alt }, ...], ...]; empty when there is none.
 */
function tightRunsOf(built, missesWindow = false) {
  const runs = [];
  const phases = new Set((built?.tightLegs ?? []).flatMap((leg) => leg.phases));
  if (missesWindow) phases.add('final_turn');
  if (!phases.size) return runs;
  let run = [];
  for (const q of built?.track ?? []) {
    if (phases.has(q.phase) && Math.abs(q.bankDeg ?? 0) >= BANKED_DEG) run.push({ x: q.x, y: q.y, alt: q.alt });
    else { if (run.length > 1) runs.push(run); run = []; }
  }
  if (run.length > 1) runs.push(run);
  return runs;
}

/**
 * The Turn data layer's turn at route point `i`: pointTurn's, except at the Grob's Perch and Window, which read the bank the
 * build solved for the final turn (finalTurnBankDeg) instead of the 30° the design aims for, which the route points' G carries.
 */
function turnLabelAt(route, i, options, notesBank) {
  const turn = pointTurn(route, i, options);
  if (turn && notesBank && (i === ASTRA_POINT.perch || i === ASTRA_POINT.window)) return turnAtPoint({ ...route.points[i], g: gFromBankDeg(notesBank) }, options);
  return turn;
}

/**
 * One row per route for the routes list (layout.js setRoutes). The Grob's row carries `notes` (designNoteLines) when its
 * design has a replaced number or is not offered, and ENT2's or the Grob's when its straight-in's step onto the final
 * centreline was left as flown (finalStepLines, TR-207). `options` are the route options the build is read with (the calm
 * default unless given). A replaced number does not depend on the wind; a build that fails or never reaches the runway
 * can, so index.js passes the run's own options.
 */
export const routeRows = (routes, options = DEFAULT_ROUTE_OPTIONS) => routes.map((r) => {
  const notes = [...designNoteLines(r, options), ...finalStepLines(r, routes, options)];
  return { id: r.id, name: r.name, kind: r.kind, color: r.color, link: routeLink(r, routes), visible: isShowing(r), ...(notes.length ? { notes, notOffered: Boolean(designProblemOf(r, options)) } : {}) };
});

/** A step left as flown is said under the row from this, ft (a display choice: under a foot is nothing to see). */
const FINAL_STEP_SAID_FT = 1;
const grobFinalSteps = new WeakMap(); // the Grob pattern route → { key, step }: its straight-in copy's, once per wind and design

/**
 * The line the routes list shows under a straight-in's row when its wind-planned turn onto final (TR-201) rolled out
 * further off the centreline than the ease takes out, so the step was left for the path follower to close on the way to
 * the window (randomize.js SI_FINAL_EASE, TR-207; issue log G-50): ENT2's own row for the CT-156, and the Grob pattern's
 * row for the Grob's own copy of it (astra-circuit.js astraStraightInRouteFor, the sim's rule). In the run's wind, as the
 * design notes are. Empty for every other route, with the turns not planned for the wind, or for a step that was eased.
 */
function finalStepLines(route, routes, options) {
  const words = (who, f) => `${who}in this wind it is still ${Math.round(f.stepFt)} ft off the centreline at "Glide path", ${f.legFt.toLocaleString('en-US')} ft after rolling out of the turn onto final: too much to ease out there (est. limits), so it is left as flown and closes on the way to the window.`;
  const said = (f) => f && !f.eased && f.stepFt >= FINAL_STEP_SAID_FT;
  if (route?.kind === 'entry' && !isAstraRoute(route)) {
    const f = straightInFinalStepOf(route, options);
    return said(f) ? [words('Straight-in: ', f)] : [];
  }
  if (!isAstraRoute(route) || route.kind !== 'pattern' || !Array.isArray(route.points) || !straightInTurnsFor(options)) return [];
  const ent2 = routes.find((r) => r.id === 'ENT2'), pat1 = routes.find((r) => r.id === 'PAT1') ?? null;
  if (!ent2) return [];
  const design = astraFor(route);
  const key = `${options.windFromDeg ?? 360}_${options.windKt ?? 0}_${options.flyRoundedTurns !== false}_${temperatureKey()}_${design.key}_${JSON.stringify(ent2.points)}_${JSON.stringify(pat1?.points?.[12] ?? null)}_${JSON.stringify(route.points[ASTRA_POINT.window] ?? null)}`;
  let kept = grobFinalSteps.get(route);
  if (!kept || kept.key !== key) {
    const si = astraStraightInRouteFor(ent2, pat1, design.numbers, `${route.id}:SI_STEP`, route.id, true, route);
    kept = { key, step: si ? straightInFinalStepOf(si, options) : null };
    grobFinalSteps.set(route, kept);
  }
  return said(kept.step) ? [words('Grob straight-in: ', kept.step)] : [];
}

/** The points of a route where a choice is made: a pattern's first point, and every point a split leaves from (0-based). */
export function decisionPoints(route, routes) {
  const points = new Set();
  if (route.kind !== 'pattern') return points;
  points.add(0);
  for (const other of routes) if (other.kind === 'split' && other.sourceRoute === route.id) points.add(other.sourceIndex);
  return points;
}

/** Each leg's length with the middle of the leg, for the map to write it at: [{ routeId, x, y, ft }]. Routes that are hidden have none. */
export const legMarks = (routes) =>
  routes.filter(isShowing).flatMap((route) => legDistances(route).map(({ routeId, x, y, ft }) => ({ routeId, x, y, ft })));

/**
 * Each route as drawn, with its wind-adjusted track (TR-151). Building the circuit's track for the wind is the heaviest work on the
 * screen (measured 12 Oct 2026: 73% of Traffic's time, rebuilt for every route on every frame by both the 2D map and the 3D view),
 * yet it changes only when the routes, their options or the wind change, so the last answer is kept until one of those does.
 */
let drawnCache = { key: '', routes: [] };
function drawnRoutes(setup, options, windKt, windFromDeg) {
  const key = JSON.stringify([setup.routes, options, windKt, windFromDeg, temperatureKey()]); // the day's temperature too (true airspeeds size the turns, as route.js's cache has it)
  if (key === drawnCache.key) return drawnCache.routes;
  // The options the sim flies with (sim.js routeOptions): the route options plus the day's wind. A route a builder flies
  // (the Grob's, a known `flown` kind, as route.js's FLOWN_BUILDERS has them) is drawn from this same build, so its line
  // lies on the flown path in any wind (plan Step 5e item 2).
  const flownOptions = simRouteOptions(setup); // the sim's own copy, so the drawn build is the flown build (a wind given only in routeOptions included)
  const routes = setup.routes.map((route) => {
    const decisions = decisionPoints(route, setup.routes);
    const isPat1 = route.id === 'PAT1' && route.points?.length >= 4;
    const isPat1Wind = isPat1 && windKt > 0;
    const pat1 = isPat1 && route.points.length > 1 ? windowToDeparture(generateWindAdjustedTrack(route, windFromDeg, windKt, options)) : null;
    const calm = isShowing(route) && isPat1Wind ? windowToDeparture(generateWindAdjustedTrack(route, 360, 0, options)) : null;
    const built = isAstraRoute(route) && Array.isArray(route.points) ? flownBuildOf(route, flownOptions) : null; // the Grob's build, the one its line is drawn from
    const designNotes = designNotesOf(route, flownOptions);
    return {
      id: route.id, name: route.name, kind: route.kind, color: route.color, visible: isShowing(route),
      ...(route.design ? { design: route.design } : {}),
      points: route.points.map((p, i) => ({ ...p, decision: decisions.has(i), ...turnLabelAt(route, i, options, built?.finalTurnBankDeg) })),
      designNotes,
      tightRuns: isShowing(route) && (designNotes?.tightLegs.length || designNotes?.windowMissFt) ? tightRunsOf(built, designNotes.windowMissFt > 0 && designNotes.windowMissBy !== 'overhead') : undefined,
      path: isShowing(route) && route.points.length > 1
        ? (isPat1 ? pat1.path : drawPath(route, (FLOWN_KINDS.includes(route.flown) || route.kind === 'entry') ? flownOptions : options))
        : undefined,
      calmPath: calm ? calm.path : undefined,
      open: Boolean(pat1?.cut), // drawn as an open line, not a loop
      lowFt: pat1?.lowFt, // the hidden runway part's height, so the ground stays at the threshold
      windPerch: isShowing(route) && isPat1Wind ? computeWindPerch(route, windFromDeg, windKt, options) : null,
    };
  });
  drawnCache = { key, routes };
  return routes;
}

/**
 * The scene map2d draws (see the top of map2d.js). `state` is `sim.state()`, `trailOf` is
 * `sim.trailOf`, and the setup gives the routes and their options.
 */
export function buildScene({ setup, state, selectedRouteId, trailOf }) {
  const options = setup.routeOptions ?? DEFAULT_ROUTE_OPTIONS;
  const windKt = setup.windKt ?? 0;
  const windFromDeg = setup.windFromDeg ?? 360;
  const routes = [...drawnRoutes(setup, options, windKt, windFromDeg)]; // a fresh list: callers add to it (TR-151)
  for (const a of state.aircraft ?? []) {
    if (a.pflRoute?.points?.length > 1) {
      const isSelected = selectedRouteId === `PFL_${a.id}` || selectedRouteId === a.id;
      routes.push({
        id: `PFL_${a.id}`,
        name: `PFL Glide (${a.id})`,
        kind: 'pfl',
        color: '#38bdf8',
        visible: Boolean(isSelected || options?.layerPflPath),
        points: a.pflRoute.points,
        path: a.pflRoute.points,
      });
    }
  }
  const trails = Object.create(null); // keyed by callsign: a callsign like __proto__ is an ordinary key here
  for (const a of state.aircraft ?? []) trails[a.id] = typeof trailOf === 'function' ? trailOf(a.id) : [];
  // A Grob on a route whose design is flagged or has a too-tight leg carries it for its tag (map2d.js getPflBadge): a copy with
  // the mark added, only for those aircraft; every other aircraft is the sim's own object.
  const marks = new Map();
  for (const r of routes) { const mark = designMarksOf(r.designNotes); if (mark) marks.set(r.id, mark); }
  const aircraft = marks.size ? (state.aircraft ?? []).map((a) => (marks.has(a.routeId) ? { ...a, ...marks.get(a.routeId) } : a)) : state.aircraft ?? [];
  // The Grob's window (its design's point, astra-design.js), so the 3D view can stand its own window box there when the
  // design has moved it away from the Harvard's (the co-author's ruling; stays active when pattern lines are hidden, TR-278).
  const grob = setup.routes.find((r) => isAstraRoute(r) && r.kind === 'pattern' && Array.isArray(r.points));
  const grobWindow = grob ? astraFor(grob).points?.[ASTRA_POINT.window] ?? null : null;
  return { routes, selectedRouteId, aircraft, conflicts: state.conflicts, stackedCrossings: state.stackedCrossings ?? [], trails, legs: legMarks(setup.routes), windFromDeg, windKt, t: state.t, grobWindow };
}
