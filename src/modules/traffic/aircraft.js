// The right column of the Traffic Sim (specs/SPEC-traffic.md: The screen; task 6): the
// spawner, the aircraft list and the conflicts. The spawner turns a press on a spot into a call to
// the engine's `sim.spawn` and says in plain words when it can't; the list and the conflicts
// show the engine's state as the text readouts.js makes. Names and callsigns go in as text,
// never as HTML.
//
// It builds pieces to put in the layout's slots and holds no traffic data of its own.
import { h, clear } from '../../ui-kit/dom.js';
import { formatNumber } from '../../ui-kit/hud.js';
import { createPanel } from '../../ui-kit/panel.js';
import { TYPE_COLORS } from './sim.js';
import { aircraftRows, conflictLines, noConflictsText } from './readouts.js';
import { LIMITS } from './defaults.js';
import { MOST_AIRCRAFT } from './profile.js';
import { getPflBadge } from './map2d.js';

/** The spawner's number boxes as the person sees them, by setting (for the line that names the box to fix). */
const BOX_NAMES = Object.freeze({ spawnStartPoint: 'Start at point', spawnDelayS: 'Delay', pairGapS: 'Pair gap' });

import { SPAWN_TYPES, typeProfile, numbersAreEstimates } from './types.js';
import { ASTRA_POINT } from './astra-circuit.js';
import { conflictSpawnPlan } from './scenario-timing.js';
import { onProfileAltFt } from './nav-plans.js';
import { legDistances, pointDistFt, DEFAULT_ROUTE_OPTIONS, simRouteOptions } from './route.js';
import { designProblemOf } from './scene.js';
import { FT_PER_NM } from '../../core/units.js';
import { runwayFrameFt } from './airfield.js';
export { SPAWN_TYPES };

export const PILOT_SPAWN_PRESETS = Object.freeze([
  { id: 'custom', label: 'Preset: (Custom point)', routeId: '', point: 1 },
  { id: 'closed', label: 'Preset Point - Closed Pattern (2,400 ft, 140 kt)', routeId: 'PAT1', point: 2 },
  { id: 'initial', label: 'Initial (3,500 ft, 220 kt, Run-in)', routeId: 'PAT1', point: 9 },
  { id: 'downwind', label: 'Inner Downwind (3,500 ft, 140 kt)', routeId: 'PAT1', point: 11 },
  { id: 'perch', label: 'Perch (3,500 ft, 120 kt, Final turn)', routeId: 'PAT1', point: 12 },
  { id: 'final2m', label: '2-Mile Final (2,700 ft, 120 kt, Straight-in)', routeId: 'ENT2', point: 4 },
  { id: 'final1m', label: '1-Mile Final (2,120 ft, 100 kt, Short final)', routeId: 'PAT1', point: 13 },
  { id: 'takeoff', label: 'Takeoff (RWY 29L Threshold, 100 kt)', routeId: 'PAT1', point: 1 },
  { id: 'rejoin45', label: 'Rejoin 45° Line (OHB Rejoin, 3,500 ft, 220 kt)', routeId: 'ENT1', point: 1 },
  { id: 'rejoinStraight', label: 'Rejoin Straight-In Line (SI Rejoin, 2,700 ft, 140 kt)', routeId: 'ENT2', point: 1 },
]);

/**
 * The spots offered for a route, when not every point of it (the owner's ruling: for the overhead break only "Initial",
 * "In the break", "Downwind" and "Perch"; Base waits until its start is settled). `point` counts from 1 on the
 * built-in Moose Jaw Overhead break: 9 Final Entry (the run-in), 10 Break, 11 Break exit (the inner downwind,
 * 140 kt), 12 Perch. The same spots the code's Initial and Inner Downwind presets use.
 */
export const SPOT_CHOICES = Object.freeze({
  PAT1: Object.freeze([
    { label: 'Initial', point: 9 },
    { label: 'In the break', point: 10 },
    { label: 'Downwind', point: 11 },
    { label: 'Perch', point: 12 },
  ]),
  // The CT-102B Astra II's pattern (spec 4.19 item 6, plan Step 5c Phase 3): the same four spots as the overhead break's,
  // from its own route points (astra-circuit.js ASTRA_POINT), and the take-off from the runway. Downwind is where its
  // break rolls out. The outer pattern's five (spec 4.19 item 11, V2.490) are offered only when the route has their
  // points (spotChoices), so a setup saved with the seven-point route keeps its old spots.
  PAT_ASTRA: Object.freeze([
    { label: 'Initial', point: ASTRA_POINT.initial + 1 },
    { label: 'In the break', point: ASTRA_POINT.break + 1 },
    { label: 'Downwind', point: ASTRA_POINT.downwind + 1 },
    { label: 'Perch', point: ASTRA_POINT.perch + 1 },
    { label: 'Take-off', point: ASTRA_POINT.threshold + 1 },
    { label: 'Upwind', point: ASTRA_POINT.upwind + 1 },
    { label: 'Crosswind', point: ASTRA_POINT.crosswind + 1 },
    { label: 'Pattern downwind', point: ASTRA_POINT.outerDownwind + 1 },
    { label: 'Square leg', point: ASTRA_POINT.ninetyToInitial + 1 },
    { label: '45° leg', point: ASTRA_POINT.fortyFiveToInitial + 1 },
  ]),
});

/** True for a type that flies a pattern of its own (the CT-102B's PAT_ASTRA), not Pattern 1 (types.js patternRouteId). */
export const hasOwnPattern = (type) => typeProfile(type).patternRouteId !== 'PAT1';

/** The spots for a route: its SPOT_CHOICES (those it has), or every point by its own name. [{ label, point }] */
export function spotChoices(route) {
  const count = route?.points?.length ?? 0;
  const chosen = SPOT_CHOICES[route?.id]?.filter((c) => c.point <= count);
  if (chosen?.length) return chosen.map((c) => ({ ...c }));
  return Array.from({ length: count }, (_, i) => ({ label: route.points[i].label || route.points[i].tag || `Point ${i + 1}`, point: i + 1 }));
}

/**
 * Routes whose start is chosen by distance back along the line instead of by spot buttons (the owner's ruling: the
 * OHB Rejoin, "how many miles back on the rejoin line", in whole miles; the engine starts it partway along a
 * leg, sim.spawn backFt, approved by the owner).
 */
export const MILES_BACK_ROUTES = Object.freeze(['ENT1', 'ENT2']);

/**
 * The miles boxes (the owner's ruling, in 0.1 NM steps), each a distance back along the route
 * (sim.spawn backFt, TR-66) from where the rejoin joins the pattern, as a pilot counts it: the OHB Rejoin from its
 * Merge (its last point, on initial); the SI Rejoin from its base turn (`fromPoint` 2, the Entry Mid, where it turns
 * base; the owner's ruling). The most is the rejoin line's length to that point; the least keeps it a rejoin.
 * "Miles on final": from the threshold (the SI Rejoin's end), 0.75 NM, the Window (3/4 mile), out to 4.1 NM, the
 * SI Rejoin's Final point where it has rolled out after base (route file). `fallback` is the box's first value.
 */
export const MILES_BOXES = Object.freeze({
  ENT1: Object.freeze({ label: 'Miles back from the Merge', least: 0.5, fallback: 9 }),
  ENT2: Object.freeze({ label: 'Miles back from the base turn', least: 0.5, fallback: 5, fromPoint: 2 }),
  final: Object.freeze({ label: 'Miles on final', routeId: 'ENT2', least: 0.75, most: 4.1, fallback: 2 }),
});
export const MILES_STEP_NM = 0.1;

/** Each start spot of a route but its last, with how far back from the last it is along the legs: [{ point, nm }], farthest first. */
export function milesBack(route) {
  const legs = legDistances(route);
  const out = [];
  let back = 0;
  for (let i = legs.length - 1; i >= 0; i--) {
    back += legs[i].ft;
    out.unshift({ point: i + 1, nm: Math.round((back / FT_PER_NM) * 10) / 10 });
  }
  return out;
}

/**
 * "SI pattern" in the Route list (the owner's ruling): Downwind, Base and Final. Downwind is the overhead break's
 * Abeam departure end (point 6) with the aircraft's pattern set to SI, so it flies the straight-in from there; Base
 * (the SI Rejoin's Entry Mid, the base leg the straight-in joins) and Final start on the SI Rejoin, which flies the SI
 * pattern lap after lap already (TR-61).
 */
export const SI_PATTERN_CHOICE = 'si-pattern';
export const SI_SPOTS = Object.freeze([
  Object.freeze({ label: 'Downwind', routeId: 'PAT1', point: 6, pattern: 'si' }),
  Object.freeze({ label: 'Base', routeId: 'ENT2', point: 2 }),
  Object.freeze({ label: 'Final', routeId: 'ENT2', point: 4 }),
]);

/**
 * A Grob's two choices in the Route list (the co-author's ruling, issue log G-53, TR-206): "Astra OHB", its own pattern (the
 * route PAT_ASTRA, whose name stays "Astra Pattern" everywhere else), and "Astra SI", its straight-in (sim.js
 * astraStraightInOf: ENT2 itself or its own copy with its 30° turn onto final; TR-183, TR-187, TR-201), after which it
 * flies the SI pattern lap after lap round its own pattern, as one started on the SI Rejoin does (TR-61). Its spots:
 * Downwind is its pattern downwind with its pattern set to SI, so it starts down abeam the departure end if approved
 * (TR-184), as the CT-156's SI pattern Downwind; the others are on the straight-in route, found by their labels.
 */
export const ASTRA_SI_CHOICE = 'astra-si';
export const ASTRA_OHB_REJOIN_CHOICE = 'astra-ohb-rejoin';
export const ASTRA_SI_REJOIN_CHOICE = 'astra-si-rejoin';
export const OWN_PATTERN_LABEL = 'Astra OHB';
export const ASTRA_SI_LABEL = 'Astra SI';
export const ASTRA_OHB_REJOIN_LABEL = 'Astra OHB Rejoin';
export const ASTRA_SI_REJOIN_LABEL = 'Astra SI Rejoin';
export const HOLD_SHORT_ALPHA_CHOICE = 'hold-short-alpha';
export const HOLD_SHORT_ALPHA_LABEL = 'Hold short Alpha (29L)';
export const TWO_SHIP_CHOICES = Object.freeze({
  'two-ship-ohb-stream': Object.freeze({ mode: 'ohb_stream', label: '2-Ship OHB-Stream', routeId: 'ENT1', defaultMiles: 5 }),
  'two-ship-gulap': Object.freeze({ mode: 'gulap', label: '2-Ship GULAP', routeId: 'ENT_GULAP', defaultMiles: 10 }),
  'two-ship-gulap-closed': Object.freeze({ mode: 'gulap_closed', label: '2-Ship GULAP Closed', routeId: 'ENT_GULAP', defaultMiles: 10 }),
  'two-ship-si-wing-landing': Object.freeze({ mode: 'si_wing_landing', label: '2-Ship SI Wing Landing', routeId: 'ENT2', defaultMiles: 5 }),
});
export const ASTRA_SI_SPOTS = Object.freeze([
  Object.freeze({ label: 'Downwind', onPattern: true, point: ASTRA_POINT.outerDownwind + 1, pattern: 'si' }),
  Object.freeze({ label: 'Base', at: 'Entry Mid' }),
  Object.freeze({ label: 'Entry gate', at: 'Entry Gate' }),
  Object.freeze({ label: 'Final', at: 'Final' }),
]);

/** The Route list's last choice: an aircraft gliding in from the training area with the engine out (the owner's ruling). */
export const PFL_FROM_AREA = 'pfl-area';

/** Per-aircraft Pilot skill override options shown inside the selected card when a non-Ideal profile is active (TR-259). */
const PILOT_OVERRIDE_OPTIONS = Object.freeze([
  ['default', 'Preset default'],
  ['ideal', 'Ideal [OFF]'],
  ['phase2_solo', 'Phase 2 Solo (P2)'],
  ['phase3_solo', 'Phase 3 Solo (P3)'],
  ['new_ip', 'New IP (IP-N)'],
  ['exp_ip', 'Experienced IP (IP-E)'],
]);

/** How often the list and the conflicts are rewritten while the run is playing. */
const LIST_EVERY_MS = 100;

/** The route the spawner starts on: the first entry, or the first pattern when there is none (the spec's Defaults table). */
export function defaultSpawnRouteId(routes) {
  const visible = routes.filter((r) => r?.kind !== 'split');
  const pool = visible.length > 0 ? visible : routes;
  return (pool.find((r) => r?.kind === 'entry') ?? pool.find((r) => r?.kind === 'pattern') ?? pool[0])?.id ?? '';
}

/** The route the spawner's setting names, or the default when that route isn't there. */
export const spawnRouteId = (value, routes) => (routes.some((r) => r.id === value) ? value : defaultSpawnRouteId(routes));

/**
 * What the spawner's boxes ask for, checked in plain words before the engine is called.
 * `values` is the traffic settings. Returns { spec: { type, routeId, startPoint, delaySec } }
 * for the engine, or { problem } saying what to change.
 */
export function spawnSpec(values, routes, { ownStraightInId = null } = {}) {
  if (!routes.length) return { problem: 'There are no routes to fly yet. Make one with + New route.' };
  const routeId = spawnRouteId(values.spawnRoute, routes);
  const route = routes.find((r) => r.id === routeId);
  // Type and route are tied (spec 4.19 item 6): a route flown by one type only gets that type; a type with a pattern of
  // its own is never put on another route but its own straight-in (`ownStraightInId`, the Astra SI: TR-206).
  if (!route.type && hasOwnPattern(values.spawnType) && route.id !== ownStraightInId) return { problem: `The ${values.spawnType} flies its own pattern: choose it in the Route list.` };
  const { spawnStartPoint: startPoint, spawnDelayS: delaySec } = values;
  if (!Number.isInteger(startPoint) || startPoint < 1) return { problem: 'The start point is a whole number from 1: point 1 is the first point.' };
  if (startPoint > route.points.length) return { problem: `${route.name} has ${route.points.length} points: choose a start point from 1 to ${route.points.length}.` };
  const [, mostDelay] = LIMITS.spawnDelayS;
  if (!Number.isFinite(delaySec) || delaySec < 0 || delaySec > mostDelay) return { problem: `The delay is a number of seconds from now, from 0 to ${feet(mostDelay)}.` };
  return { spec: { type: route.type ?? values.spawnType, routeId, startPoint, delaySec } };
}

/** The second aircraft of a pair: the same as the first, `pairGapS` seconds later, or { problem } when that gap doesn't make sense. */
export function pairSpec(spec, values) {
  const gap = values.pairGapS, [, mostDelay] = LIMITS.spawnDelayS;
  if (!Number.isFinite(gap) || gap < 0 || spec.delaySec + gap > mostDelay) return { problem: `The gap between a pair is a number of seconds from 0 up to ${feet(mostDelay - spec.delaySec)} more than the delay.` };
  return { spec: { ...spec, delaySec: spec.delaySec + gap } };
}

/** A problem the engine reported, in words a pilot can act on. */
export const engineProblem = (err) => (err instanceof RangeError ? `That aircraft could not be added: ${err.message}.` : 'That aircraft could not be added.');

const feet = (n) => formatNumber(n);

/**
 * The detail line of an aircraft's card: "2,500 ft · 120 kt" while flying (the owner's ruling: no ground speed, no crab,
 * no "Flying", the normal case), "Waiting, starts at 2:17", or "1,880 ft, Landed". Heights to the nearest 10 ft
 * (the owner's ruling).
 */
export function detailText(row) {
  const alt = feet(Math.round(row.altFt / 10) * 10);
  if (row.status === 'waiting') return `${row.statusText}, ${row.startsText}`;
  if (row.status === 'flying') return `${alt} ft · ${row.kt} kt`;
  return `${alt} ft, ${row.statusText}`;
}


/**
 * controls, settings: the ui-kit controls bound to the traffic settings, and those settings.
 * timers: the module's scheduler (`after`), so a pending line is cancelled when the module closes.
 * sim, setup: the engine's sim and the setup it flies. clock: the playback clock, held still while Spawn a conflict is
 * worked out in the background (optional). onChange(): called after the run changed
 * (an aircraft was added or cleared), so the screen can redraw.
 * onSelectAircraft: optional callback called when an aircraft row is clicked.
 * onCockpitCamera: optional callback called with an aircraft's id when its card's Camera button is pressed.
 * Returns { elements: { spawner, aircraft, conflicts }, update(state, { playing, now }), routesChanged() }.
 */
export function createAircraftPanel({ controls, timers, settings, sim, setup, clock = null, onChange, onSelectAircraft = null, onCockpitCamera = null }) {
  // ---- the spawner ----------------------------------------------------------
  // the owner's ruling: Type and Route, then a button for each spot on the route; one press adds an aircraft there.
  // The delay and pairs sit under "Advanced settings". "PFL from area" is the Route list's last choice and
  // brings up its own boxes instead of the spots.
  const message = h('p', { class: 'spawn-message', role: 'status' });
  const say = (text) => {
    if (message.textContent !== text) message.textContent = text;
  };

  const flownRoutes = () => {
    const valid = setup.routes.filter((r) => r && r.kind !== 'split');
    return valid.length > 0 ? valid : setup.routes;
  };
  const currentRoute = () => {
    const routes = flownRoutes();
    return routes.find((r) => r.id === spawnRouteId(settings.get().spawnRoute, routes));
  };

  /** A spot's name and what an aircraft starts with there ("Departure End (Closed Pattern)", 2400, 140). */
  const spotOf = (route, i) => {
    const p = route.points[i];
    const isClosed = route.id === 'PAT1' && i === 1;
    return { label: `${p.label || p.tag || `Point ${i + 1}`}${isClosed ? ' (Closed Pattern)' : ''}`, alt: isClosed ? 2400 : (p.alt ?? 2500), kt: isClosed ? 140 : (p.kt ?? 120) };
  };

  let pflChosen = false; // "PFL from area" is picked in the Route list; it is not a route the setting can hold
  let alphaChosen = false; // "Hold short Alpha (29L)" spawns at F2 hold bar ready for RWY 29L takeoff (TR-265)
  let siChosen = false; // "SI pattern" is picked: its spots are on two routes (SI_SPOTS)
  let astraSiChosen = false; // "Astra SI" is picked: a Grob's straight-in (ASTRA_SI_SPOTS, TR-206)
  let astraOhbRejoinChosen = false; // "Astra OHB Rejoin": Grob OHB rejoin line (3,000 ft / 180 KIAS; the owner's ruling)
  let astraSiRejoinChosen = false; // "Astra SI Rejoin": Grob SI rejoin line (2,700 ft / 140->100->80 KIAS; the owner's ruling)
  let twoShipChoice = null; // 2-ship CT-156 Harvard recovery choice key (TR-268)
  // Type and route are tied (spec 4.19 item 6): picking the Astra pattern sets the Type to CT-102B; picking CT-102B shows
  // its own pattern plus its OHB/SI rejoins and Astra SI; picking any other route puts the Type back to CT-156.
  const typeOfChoice = (value) => setup.routes.find((r) => r.id === value)?.type ?? null;
  /** The chosen type's own pattern (PAT_ASTRA for the CT-102B), or null for a type that flies Pattern 1. */
  const ownPatternId = () => (hasOwnPattern(settings.get().spawnType) ? typeProfile(settings.get().spawnType).patternRouteId : null);
  /** The straight-in the chosen type's own pattern flies (sim.js astraStraightInOf), or null: what Astra SI / SI Rejoin spawn on. */
  const ownStraightIn = () => {
    const id = ownPatternId();
    return id && setup.routes.some((r) => r.id === id) ? (sim.astraStraightInRoute?.(id) ?? null) : null;
  };
  /** The OHB rejoin the chosen type's own pattern flies (sim.js astraOhbRejoinOf), or null: what Astra OHB Rejoin spawns on. */
  const ownOhbRejoin = () => {
    const id = ownPatternId();
    return id && setup.routes.some((r) => r.id === id) ? (sim.astraOhbRejoinRoute?.(id) ?? null) : null;
  };
  const routeSelect = h('select', {
    id: 'traffic-spawn-route',
    onchange: () => {
      pflChosen = routeSelect.value === PFL_FROM_AREA;
      alphaChosen = routeSelect.value === HOLD_SHORT_ALPHA_CHOICE;
      siChosen = routeSelect.value === SI_PATTERN_CHOICE;
      astraSiChosen = routeSelect.value === ASTRA_SI_CHOICE;
      astraOhbRejoinChosen = routeSelect.value === ASTRA_OHB_REJOIN_CHOICE;
      astraSiRejoinChosen = routeSelect.value === ASTRA_SI_REJOIN_CHOICE;
      twoShipChoice = Object.hasOwn(TWO_SHIP_CHOICES, routeSelect.value) ? routeSelect.value : null;
      const astraSpecial = astraSiChosen || astraOhbRejoinChosen || astraSiRejoinChosen;
      const tiedType = pflChosen || alphaChosen || siChosen || twoShipChoice ? null : astraSpecial ? settings.get().spawnType : typeOfChoice(routeSelect.value);
      const type = tiedType ?? (hasOwnPattern(settings.get().spawnType) ? 'CT-156' : settings.get().spawnType);
      if (!pflChosen && !alphaChosen && !siChosen && !astraSpecial && !twoShipChoice) settings.update({ spawnRoute: routeSelect.value, spawnStartPoint: 1, ...(type !== settings.get().spawnType ? { spawnType: type } : {}) });
      else if (!alphaChosen && type !== settings.get().spawnType) settings.update({ spawnType: type });
      showRouteParts();
      conflictButtonFollows();
    },
  });
  /**
   * The routes the Route list offers for the chosen type: a type with its own pattern, only that pattern; otherwise all.
   * Never a route whose design the builder cannot fly (scene.js designProblemOf), so it cannot be picked and spawned.
   */
  const routesForType = () => {
    const type = settings.get().spawnType;
    const all = setup.routes.filter((r) => r && r.kind !== 'split' && !designProblemOf(r, simRouteOptions(setup)));
    if (!hasOwnPattern(type)) return all;
    return all.filter((r) => r.id === typeProfile(type).patternRouteId);
  };
  /** A type is offered only while the setup has the route it flies (spec 4.19 item 8: a missing Astra route hides the Astra). */
  // Not while its design is one the builder cannot fly (scene.js designProblemOf: the message is on the route's row and in the console).
  const typeAvailable = (type) => !hasOwnPattern(type) || setup.routes.some((r) => r.id === typeProfile(type).patternRouteId && !designProblemOf(r, simRouteOptions(setup)));
  const fillRoutes = () => {
    clear(routeSelect);
    const ownPattern = hasOwnPattern(settings.get().spawnType);
    // A type's own pattern shows as "Astra OHB" here only (TR-206); the route keeps its name everywhere else.
    for (const route of routesForType()) routeSelect.appendChild(h('option', { value: route.id }, ownPattern ? OWN_PATTERN_LABEL : route.name));
    const hasSi = !ownPattern && SI_SPOTS.every((s) => setup.routes.some((r) => r.id === s.routeId));
    if (hasSi) routeSelect.appendChild(h('option', { value: SI_PATTERN_CHOICE }, 'SI pattern'));
    else siChosen = false;
    if (ownPattern && ownStraightIn()) routeSelect.appendChild(h('option', { value: ASTRA_SI_CHOICE }, ASTRA_SI_LABEL));
    else astraSiChosen = false;
    if (ownPattern && ownOhbRejoin()) routeSelect.appendChild(h('option', { value: ASTRA_OHB_REJOIN_CHOICE }, ASTRA_OHB_REJOIN_LABEL));
    else astraOhbRejoinChosen = false;
    if (ownPattern && ownStraightIn()) routeSelect.appendChild(h('option', { value: ASTRA_SI_REJOIN_CHOICE }, ASTRA_SI_REJOIN_LABEL));
    else astraSiRejoinChosen = false;
    if (!ownPattern) routeSelect.appendChild(h('option', { value: PFL_FROM_AREA }, 'PFL from area'));
    else pflChosen = false;
    const hasAlphaPattern = setup.routes.some((r) => r?.kind === 'pattern');
    if (hasAlphaPattern) routeSelect.appendChild(h('option', { value: HOLD_SHORT_ALPHA_CHOICE }, HOLD_SHORT_ALPHA_LABEL));
    else alphaChosen = false;
    const isHarvardType = settings.get().spawnType === 'CT-156';
    const hasPat1 = setup.routes.some((r) => r?.id === 'PAT1' && !designProblemOf(r, simRouteOptions(setup)));
    if (isHarvardType && hasPat1) {
      for (const [key, spec] of Object.entries(TWO_SHIP_CHOICES)) {
        const entryRoute = spec.routeId === 'ENT_GULAP'
          ? true
          : setup.routes.find((r) => r?.id === spec.routeId && !designProblemOf(r, simRouteOptions(setup)));
        if (entryRoute) routeSelect.appendChild(h('option', { value: key }, spec.label));
        else if (twoShipChoice === key) twoShipChoice = null;
      }
    } else {
      twoShipChoice = null;
    }
    routeSelect.value = twoShipChoice
      ? twoShipChoice
      : pflChosen ? PFL_FROM_AREA
      : alphaChosen ? HOLD_SHORT_ALPHA_CHOICE
      : siChosen ? SI_PATTERN_CHOICE
      : astraSiChosen ? ASTRA_SI_CHOICE
      : astraOhbRejoinChosen ? ASTRA_OHB_REJOIN_CHOICE
      : astraSiRejoinChosen ? ASTRA_SI_REJOIN_CHOICE
      : spawnRouteId(settings.get().spawnRoute, ownPattern ? routesForType() : flownRoutes());
  };

  // The advanced choices: a delay before the aircraft starts, and adding a pair. Closed until asked for.
  const pairBox = h('input', { id: 'traffic-spawn-pair', type: 'checkbox', onchange: () => showSpotsHint() });
  const pairChoice = h('div', { class: 'control control-checkbox' }, pairBox, h('label', { for: pairBox.id }, 'Add a pair (a second aircraft on the same spot, later by the pair gap)'));
  const advanced = h(
    'details',
    { class: 'spawner-advanced' },
    h('summary', {}, 'Advanced settings'),
    controls.number('spawnDelayS', { label: 'Delay', unit: 's', min: LIMITS.spawnDelayS[0], max: LIMITS.spawnDelayS[1], step: 1 }),
    pairChoice,
    controls.number('pairGapS', { label: 'Pair gap', unit: 's', min: 0, max: LIMITS.spawnDelayS[1], step: 1 }),
  );

  // The spots of the chosen route, one button each; the line above says what a press does with today's choices.
  const spotsHint = h('p', { class: 'spawn-spots-hint' });
  const spots = h('div', { class: 'spawn-spots', role: 'group', 'aria-label': 'Spots on the route' });
  function showSpotsHint() {
    const { spawnDelayS: delay, pairGapS: gap } = settings.get();
    const what = pairBox.checked ? `a pair, ${gap} s apart,` : 'an aircraft';
    const when = delay > 0 ? `in ${delay} s` : 'now';
    const milesRoute = astraOhbRejoinChosen || astraSiRejoinChosen || (!siChosen && !astraSiChosen && !alphaChosen && !twoShipChoice && MILES_BACK_ROUTES.includes(currentRoute()?.id));
    const text = twoShipChoice
      ? `Choose how far back, then + Spawn adds a coupled 2-ship CT-156 flight ${when}.`
      : alphaChosen
        ? `Press + Spawn to add ${what} holding short at Alpha (29L) ${when}.`
        : milesRoute
          ? `Choose how far back, then + Spawn adds ${what} there ${when}.`
          : `Press a spot to add ${what} there ${when}.`;
    if (spotsHint.textContent !== text) spotsHint.textContent = text;
  }
  function fillSpots() {
    clear(spots);
    if (twoShipChoice && Object.hasOwn(TWO_SHIP_CHOICES, twoShipChoice)) {
      const spec = TWO_SHIP_CHOICES[twoShipChoice];
      const route = spec.routeId === 'ENT_GULAP' ? null : setup.routes.find((r) => r?.id === spec.routeId);
      const opts = setup.routeOptions ?? DEFAULT_ROUTE_OPTIONS;
      const routeMaxNm = spec.routeId === 'ENT_GULAP'
        ? 10
        : (route ? Math.floor((pointDistFt(route, Math.max(0, route.points.length - 1), opts) / FT_PER_NM) * 10) / 10 : 9);
      const least = 0.75;
      const top = Math.max(least, routeMaxNm);
      const inputId = `traffic-spawn-miles-${spec.mode}`;
      const nmInput = h('input', { id: inputId, type: 'number', min: String(least), max: String(top), step: String(MILES_STEP_NM), inputmode: 'decimal', value: String(Math.min(spec.defaultMiles, top)) });
      const go = h('button', {
        type: 'button',
        class: 'button primary spawn-spot',
        title: `${spec.label} (CT-156 2-ship recovery)`,
        onclick: () => {
          const nm = Number(nmInput.value);
          if (!Number.isFinite(nm) || nm < least || nm > top) return say(`${spec.label}: enter a number from ${least} to ${top}.`);
          spawnTwoShipFlight(spec, Math.round(nm * 10) / 10);
        },
      }, '+ Spawn');
      guardButton(go, ['spawnDelayS']);
      spots.appendChild(h('div', { class: 'control control-number spawn-miles' },
        h('label', { for: inputId }, spec.mode === 'ohb_stream' ? 'Miles back from Merge' : 'Miles back from RWY 29L'),
        h('div', { class: 'spawn-miles-row' }, nmInput, h('span', { class: 'spawn-miles-range' }, `${least} to ${top} NM`), go),
      ));
      showSpotsHint();
      return;
    }
    if (alphaChosen) {
      const go = h('button', {
        type: 'button',
        class: 'button primary spawn-spot',
        title: 'Hold-Short Alpha on F2 connector (250 ft from RWY 29L centreline)',
        onclick: () => spawnAlpha(),
      }, '+ Spawn');
      guardButton(go, ['spawnDelayS']);
      spots.appendChild(go);
      showSpotsHint();
      return;
    }
    if (siChosen) {
      for (const choice of SI_SPOTS) {
        if (choice.label === 'Final') continue; // on final it is the miles box below
        const route = setup.routes.find((r) => r.id === choice.routeId);
        if (!route?.points?.[choice.point - 1]) continue;
        const spot = spotOf(route, choice.point - 1);
        const button = h('button', { type: 'button', class: 'button spawn-spot', dataset: { point: String(choice.point) }, title: `${choice.label}: ${feet(spot.alt)} ft, ${spot.kt} kt`, onclick: () => spawnSi(choice) }, choice.label);
        guardButton(button, ['spawnDelayS']);
        spots.appendChild(button);
      }
      const final = MILES_BOXES.final;
      const ent2 = setup.routes.find((r) => r.id === final.routeId);
      if (ent2) milesField(final, ent2, final.most);
      showSpotsHint();
      return;
    }
    if (astraSiChosen) {
      // Astra SI (TR-206): its pattern downwind, set to SI, and spots on its straight-in by their labels.
      const pat = setup.routes.find((r) => r.id === ownPatternId()), si = ownStraightIn();
      for (const choice of ASTRA_SI_SPOTS) {
        const route = choice.onPattern ? pat : si;
        const point = choice.onPattern ? choice.point : (route?.points?.findIndex((p) => p?.label === choice.at) ?? -1) + 1;
        if (!route?.points?.[point - 1]) continue;
        const spot = spotOf(route, point - 1);
        const button = h('button', { type: 'button', class: 'button spawn-spot', dataset: { point: String(point) }, title: `${choice.label}: ${feet(spot.alt)} ft, ${Math.round(spot.kt)} kt`, onclick: () => spawnSi({ routeId: route.id, point, pattern: choice.pattern }) }, choice.label);
        guardButton(button, ['spawnDelayS']);
        spots.appendChild(button);
      }
      showSpotsHint();
      return;
    }
    if (astraOhbRejoinChosen || astraSiRejoinChosen) {
      const route = astraOhbRejoinChosen ? ownOhbRejoin() : ownStraightIn();
      const box = astraOhbRejoinChosen ? MILES_BOXES.ENT1 : MILES_BOXES.ENT2;
      if (route) {
        const opts = setup.routeOptions ?? DEFAULT_ROUTE_OPTIONS;
        const most = box.fromPoint ? pointDistFt(route, box.fromPoint - 1, opts) / FT_PER_NM : (milesBack(route)[0]?.nm ?? box.fallback);
        milesField(box, route, Math.floor(most * 10) / 10);
      }
      showSpotsHint();
      return;
    }
    const route = currentRoute();
    if (MILES_BACK_ROUTES.includes(route?.id)) {
      const box = MILES_BOXES[route.id];
      const opts = setup.routeOptions ?? DEFAULT_ROUTE_OPTIONS;
      const most = box.fromPoint ? pointDistFt(route, box.fromPoint - 1, opts) / FT_PER_NM : (milesBack(route)[0]?.nm ?? box.fallback);
      milesField(box, route, Math.floor(most * 10) / 10);
      showSpotsHint();
      return;
    }
    for (const choice of spotChoices(route)) {
      const spot = spotOf(route, choice.point - 1);
      const button = h('button', {
        type: 'button',
        class: 'button spawn-spot',
        dataset: { point: String(choice.point) },
        title: `${spot.label}: ${feet(spot.alt)} ft, ${spot.kt} kt`,
        onclick: () => spawnAt(choice.point),
      }, choice.label);
      guardButton(button, ['spawnDelayS']);
      spots.appendChild(button);
    }
  }

  // The spawner keeps its own choice of route: picking a route on the left doesn't change it (#45).
  function spawn(pair, extra = {}) {
    // `extra.routeId` and `extra.startPoint` start it on a route other than the Route list's (the SI pattern's spots).
    const { routeId: onRoute, startPoint: atPoint, ...more } = extra;
    // A type's own straight-in or OHB rejoin is no route of the setup's: offered here too.
    const ownExtra = astraOhbRejoinChosen ? ownOhbRejoin() : (astraSiChosen || astraSiRejoinChosen) ? ownStraightIn() : null;
    const routes = ownExtra && !flownRoutes().some((r) => r.id === ownExtra.id) ? [...flownRoutes(), ownExtra] : flownRoutes();
    const asked = spawnSpec(onRoute ? { ...settings.get(), spawnRoute: onRoute, spawnStartPoint: atPoint } : settings.get(), routes, { ownStraightInId: ownExtra?.id ?? null });
    if (asked.problem) return say(asked.problem);
    asked.spec = { ...asked.spec, ...more };
    const second = pair ? pairSpec(asked.spec, settings.get()) : null;
    if (second?.problem) return say(second.problem);
    // A saved profile holds MOST_AIRCRAFT at most (PR-04): stop here, in the same words Save would use.
    const total = sim.state().aircraft.length + (second ? 2 : 1);
    if (total > MOST_AIRCRAFT) return say(`Nothing was added: that would make ${total} aircraft (the most is ${MOST_AIRCRAFT}). Clear finished aircraft or remove some first.`);
    try {
      const ids = [sim.spawn(asked.spec)];
      if (second) ids.push(sim.spawn(second.spec)); // the same route, as the spawner has it
      say(`Added ${ids.join(' and ')}.`);
      onChange();
      return ids;
    } catch (err) {
      if (!(err instanceof RangeError)) console.error('Adding an aircraft failed:', err);
      say(engineProblem(err));
    }
    onChange();
    return [];
  }

  /** An SI pattern spot: an aircraft (or a pair) there, its pattern set to SI where the spot says so. */
  function spawnSi(choice) {
    if (pairBox.checked && controls.invalid().includes('pairGapS')) return say('Nothing was added: fix the Pair gap box first.');
    const ids = spawn(pairBox.checked, { routeId: choice.routeId, startPoint: choice.point }) ?? [];
    if (choice.pattern) for (const id of ids) sim.setPattern?.(id, choice.pattern);
  }

  /**
   * A miles box and its + Spawn (MILES_BOXES): a number from `box.least` to `most` NM in 0.1 NM steps; + Spawn adds an
   * aircraft (or a pair) that far back from `route`'s last point along it. A figure outside the range is said in words.
   */
  function milesField(box, route, most) {
    const id = `traffic-spawn-miles-${route.id}-${box === MILES_BOXES.final ? 'final' : 'line'}`;
    const top = Math.round(Math.max(box.least, most) * 10) / 10;
    const input = h('input', { id, type: 'number', min: String(box.least), max: String(top), step: String(MILES_STEP_NM), inputmode: 'decimal', value: String(Math.min(box.fallback, top)) });
    const range = h('span', { class: 'spawn-miles-range' }, `${box.least} to ${top} NM`);
    const go = h('button', { type: 'button', class: 'button primary spawn-spot', onclick: () => {
      const nm = Number(input.value);
      if (!Number.isFinite(nm) || nm < box.least || nm > top) return say(`${box.label}: enter a number from ${box.least} to ${top}.`);
      // From the box's point back up the line: past it, the route's own end lies that much further on.
      const opts = setup.routeOptions ?? DEFAULT_ROUTE_OPTIONS;
      const beyondFt = box.fromPoint ? pointDistFt(route, route.points.length - 1, opts) - pointDistFt(route, box.fromPoint - 1, opts) : 0;
      spawnBack(Math.round(nm * 10) / 10, route.id, beyondFt);
    } }, '+ Spawn');
    guardButton(go, ['spawnDelayS']);
    spots.appendChild(h('div', { class: 'control control-number spawn-miles' }, h('label', { for: id }, box.label), h('div', { class: 'spawn-miles-row' }, input, range, go)));
  }

  /** + Spawn on a miles box: an aircraft (or a pair) `nm` back along route `routeId` from `beyondFt` before its end. */
  function spawnBack(nm, routeId, beyondFt = 0) {
    if (pairBox.checked && controls.invalid().includes('pairGapS')) return say('Nothing was added: fix the Pair gap box first.');
    spawn(pairBox.checked, { routeId, startPoint: 1, backFt: beyondFt + nm * FT_PER_NM });
  }

  /** A spot was pressed: an aircraft (or a pair, from Advanced settings) at that spot of the chosen route. */
  function spawnAt(point) {
    // The pair gap is read only for a pair: a refused gap holds back a pair, not a single aircraft (TR-14).
    if (pairBox.checked && controls.invalid().includes('pairGapS')) return say('Nothing was added: fix the Pair gap box first.');
    settings.update({ spawnStartPoint: point });
    spawn(pairBox.checked);
  }

  /** Spawns an aircraft (or a pair) holding short at Alpha on F2 ready for RWY 29L takeoff (TR-265). */
  function spawnAlpha() {
    if (!sim.spawnAtAlpha) return say('Hold-Short Alpha spawn is not available.');
    if (pairBox.checked && controls.invalid().includes('pairGapS')) return say('Nothing was added: fix the Pair gap box first.');
    const { spawnDelayS: delay, pairGapS: gap, spawnType: type } = settings.get();
    const needed = pairBox.checked ? 2 : 1;
    const total = sim.state().aircraft.length + needed;
    if (total > MOST_AIRCRAFT) return say(`Nothing was added: that would make ${total} aircraft (the most is ${MOST_AIRCRAFT}). Clear finished aircraft or remove some first.`);
    if (typeof sim.alphaSlotsFree === 'function' && sim.alphaSlotsFree() < needed) {
      const free = sim.alphaSlotsFree();
      return say(`Nothing was added: Hold-Short Alpha only has ${free} free queue ${free === 1 ? 'slot' : 'slots'} left.`);
    }
    try {
      const ids = [sim.spawnAtAlpha({ type, delaySec: delay })];
      if (pairBox.checked) ids.push(sim.spawnAtAlpha({ type, delaySec: delay + Math.max(0, gap ?? 0) }));
      say(`Added ${ids.join(' and ')} at Hold short Alpha (29L).`);
      onChange();
      return ids;
    } catch (err) {
      if (!(err instanceof RangeError)) console.error('Adding an aircraft at Alpha failed:', err);
      say(engineProblem(err));
    }
    onChange();
    return [];
  }

  /** Spawns a coupled 2-ship CT-156 Harvard recovery flight (TR-268, TR-284). */
  function spawnTwoShipFlight(spec, milesBack) {
    if (!sim.spawnTwoShip) return say('2-ship recovery spawn is not available.');
    const stNow = sim.state();
    const total = stNow.aircraft.length + 2;
    if (total > MOST_AIRCRAFT) return say(`Nothing was added: that would make ${total} aircraft (the most is ${MOST_AIRCRAFT}). Clear finished aircraft or remove some first.`);
    const { spawnDelayS: rawDelay } = settings.get();
    let delay = Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : 0;
    let staggered = false;
    if (spec.mode === 'gulap' || spec.mode === 'gulap_closed') {
      // Decision #5c (TR-284): auto-stagger back-to-back UI GULAP spawns (+18 s / ~1.5 NM clear) so two flights
      // never spawn overlapped at identical 10 DME coordinates.
      const STAGGER_SEC = 18;
      const effNm = Number.isFinite(milesBack) ? milesBack : spec.defaultMiles;
      const existingGulaps = stNow.aircraft.filter((ac) => (
        ac.active && !ac.landed && ac.formation?.role === 'lead'
        && (ac.formation.mode === 'gulap' || ac.formation.mode === 'gulap_closed')
        && (ac.routeId === 'ENT_GULAP' || ac.phase === 'gulap')
      ));
      const tNow = stNow.t ?? 0;
      const gSpeedNmps = 251 / 3600; // 251 KIAS GULAP (FORMATION_DEFAULTS.gulapKias); ground speed taken as IAS (est.)
      const pat1 = setup.routes.find((r) => r?.id === 'PAT1');
      const th = pat1?.points?.[0];
      const up = pat1?.points?.[1];
      const rwyLen = th && up ? Math.hypot(up.x - th.x, up.y - th.y) : 0;
      // Miles from 29L threshold along the runway line (each flight's own position; pre-start flights sit at their spawn point).
      const milesOut = (g) => {
        if (!(rwyLen > 0) || !Number.isFinite(g.x) || !Number.isFinite(g.y)) return null;
        const along = runwayFrameFt(g.x, g.y, th, (up.x - th.x) / rwyLen, (up.y - th.y) / rwyLen).alongFt;
        return -along / FT_PER_NM;
      };
      for (let guard = 0; guard < 12; guard++) {
        const launchT = tNow + delay;
        const clash = existingGulaps.some((g) => {
          const nmNow = milesOut(g);
          if (nmNow == null) return false;
          const flyingFrom = Math.max(tNow, g.startsAt ?? 0);
          const estNm = nmNow - Math.max(0, launchT - flyingFrom) * gSpeedNmps;
          return Math.abs(estNm - effNm) < 1.5;
        });
        if (!clash) break;
        delay += STAGGER_SEC;
        staggered = true;
      }
    }
    try {
      const res = sim.spawnTwoShip({ mode: spec.mode, milesBack, delaySec: delay });
      say(staggered
        ? `Added ${res.leadId} and ${res.wingId} (${spec.label}, staggered +${Math.round(delay)} s for GULAP spacing).`
        : `Added ${res.leadId} and ${res.wingId} (${spec.label}).`);
      onChange();
      return [res.leadId, res.wingId];
    } catch (err) {
      if (!(err instanceof RangeError)) console.error('Adding 2-ship recovery failed:', err);
      say(engineProblem(err));
    }
    onChange();
    return [];
  }

  // Spawn a conflict (the owner's ruling): a new aircraft on the spawner's route, started where and when it will
  // meet the selected aircraft, so that one of them has to manage it (scenario-timing.js conflictSpawnPlan).
  const routeName = (id) => (
    astraOhbRejoinChosen && id === ownOhbRejoin()?.id ? ASTRA_OHB_REJOIN_LABEL
      : astraSiRejoinChosen && id === ownStraightIn()?.id ? ASTRA_SI_REJOIN_LABEL
      : astraSiChosen && id === ownStraightIn()?.id ? ASTRA_SI_LABEL
      : id === ownPatternId() ? OWN_PATTERN_LABEL
      : setup.routes.find((r) => r.id === id)?.name ?? id
  );
  /** The type the conflict's aircraft is: the route's own (the Astra pattern's CT-102B), else the Type chosen, else the CT-156. */
  const conflictType = (routeId) => typeOfChoice(routeId) ?? (hasOwnPattern(settings.get().spawnType) ? 'CT-156' : settings.get().spawnType);
  function spawnConflict() {
    const targetId = selectedAircraftId;
    const target = sim.state().aircraft.find((a) => a.id === targetId);
    if (!target || target.status !== 'flying') return say('Spawn a conflict: select a flying aircraft first.');
    if (sim.state().aircraft.length + 1 > MOST_AIRCRAFT) return say(`Nothing was added: the most is ${MOST_AIRCRAFT} aircraft. Clear finished aircraft or remove some first.`);
    // The SI pattern's conflicts come in on the SI Rejoin (its base and final); any other choice is its own route.
    // Astra SI / Astra OHB Rejoin / Astra SI Rejoin come in on the Grob's own rejoin route, as a CT-102B.
    const astraSpecial = astraSiChosen || astraOhbRejoinChosen || astraSiRejoinChosen;
    const ownExtra = astraOhbRejoinChosen ? ownOhbRejoin() : (astraSiChosen || astraSiRejoinChosen) ? ownStraightIn() : null;
    if (astraSpecial && !ownExtra) return say('Spawn a conflict: the Grob has no rejoin route to fly in this setup.');
    const routeId = ownExtra ? ownExtra.id : siChosen ? 'ENT2' : spawnRouteId(settings.get().spawnRoute, flownRoutes());
    // The messages name the type that is added (spec 4.19 item 6: either type onto either route; plan Step 5c Phase 4).
    const type = ownExtra ? settings.get().spawnType : conflictType(routeId);
    // The planner finds the route among the setup's (scenario-timing.js): the Grob's own copy is added for it there.
    const planSetup = ownExtra && !setup.routes.some((r) => r.id === ownExtra.id) ? { ...setup, routes: [...setup.routes, ownExtra] } : setup;
    // Two of a kind on one route fly the same path at the same speed, so they meet only by starting on top of each other,
    // which the 1 NM rule forbids (issue log G-43): say so at once rather than work for a minute and find nothing. No other
    // route is tried for it (the co-author's ruling, TR-205): the run carries on.
    if (target.routeId === routeId && target.type === type) return say(`Spawn a conflict: a ${type} on ${routeName(routeId)} can't meet ${targetId} on its own ${planSetup.routes.find((r) => r.id === routeId)?.kind === 'pattern' ? 'pattern' : 'route'}; try another route. The run carries on.`);
    if (planning) return say('Spawn a conflict: still working out the last one.');
    say(`Working out where a ${type} on ${routeName(routeId)} meets ${targetId}…`);
    // It flies everyone ahead on a copy of the run, about a minute on the Busy circuit, so it runs in the background
    // (conflict-plan-worker.js) and the page stays usable; the run is held still meanwhile, as it was when the page froze
    // (issue log G-24). Where a worker can't be made, it runs here as before, a moment later so the line above shows.
    planning = true;
    const snapT = sim.t;
    const wasRunning = clock?.mode === 'running';
    if (wasRunning) { clock.pause(); onChange(); }
    planConflict(targetId, routeId, type, planSetup).then((plan) => {
      planning = false;
      if (wasRunning && clock.mode === 'paused') clock.play();
      if (sim.t !== snapT) return say('Spawn a conflict: the run moved while it was being worked out. Press it again.');
      // None found: say so plainly and let the run carry on, to press again later (the co-author's ruling, issue log G-43).
      if (!plan) { onChange(); return say(`Spawn a conflict: none calculated for now for a ${type} on ${routeName(routeId)} against ${targetId}. The run carries on; press it again later, or try another route.`); }
      try {
        // Anywhere along the route (TR-66), not only at its spots (the owner's ruling).
        const id = sim.spawn({ type, routeId, startPoint: 1, backFt: plan.backFt, delaySec: plan.delaySec });
        const route = planSetup.routes.find((r) => r.id === routeId);
        const after = route?.points?.[plan.startPoint - 1]?.label ?? `point ${plan.startPoint}`;
        const nm = (plan.backFt / FT_PER_NM).toFixed(1);
        const toEnd = routeId === 'ENT2' || routeId.endsWith(':SI')
          ? 'from the threshold'
          : routeId === 'ENT1' || routeId.endsWith(':OHB')
            ? 'back from the Merge'
            : 'before the end of the route';
        const when = plan.delaySec > 0 ? `in ${Math.round(plan.delaySec)} s` : 'now';
        say(`Added ${id}, a ${type}, on ${routeName(routeId)}, ${nm} NM ${toEnd} (past ${after}), ${when}: it meets ${targetId} in about ${Math.round(plan.inSec)} s.`);
      } catch (err) {
        if (!(err instanceof RangeError)) console.error('Adding an aircraft failed:', err);
        say(engineProblem(err));
      }
      onChange();
    });
  }

  let planning = false; // a Spawn a conflict being worked out: one at a time
  let planWorker = null; // made on first use, kept for the next press
  let planAsk = 0;
  const planWaiting = new Map(); // id -> { resolve, here }: here() works it out on the page instead
  /** conflictSpawnPlan in the background worker (null when no start meets, or when it fails, said in the console). */
  function planConflict(targetId, routeId, type, planSetup = setup) {
    const here = () => new Promise((resolve) => timers.after(0, () => {
      try { resolve(conflictSpawnPlan(sim, planSetup, targetId, routeId, { type })); } catch (err) { console.error('Spawn a conflict failed:', err); resolve(null); }
    }));
    if (typeof Worker === 'undefined') return here();
    let request;
    try {
      request = structuredClone({ snapshot: sim.snapshot(), setup: planSetup, targetId, routeId, type });
    } catch {
      return here(); // something in the setup can't be copied: work it out here, as before
    }
    if (!planWorker) {
      try {
        planWorker = new Worker(new URL('./conflict-plan-worker.js', import.meta.url), { type: 'module' });
      } catch {
        return here();
      }
      planWorker.onmessage = (event) => {
        const waiting = planWaiting.get(event.data?.id);
        if (!waiting) return;
        planWaiting.delete(event.data.id);
        if (!event.data.ok) console.error('Spawn a conflict failed:', event.data.reason);
        waiting.resolve(event.data.ok ? event.data.plan : null);
      };
      planWorker.onerror = (event) => {
        event.preventDefault?.();
        console.error('Spawn a conflict: the background worker failed; working it out on the page instead.');
        for (const waiting of planWaiting.values()) waiting.here().then(waiting.resolve); // not "No start", which would be untrue
        planWaiting.clear();
        planWorker.terminate();
        planWorker = null;
      };
    }
    const id = ++planAsk;
    return new Promise((resolve) => {
      planWaiting.set(id, { resolve, here });
      planWorker.postMessage({ id, ...request });
    });
  }

  function clearFinished() {
    const cleared = sim.clearFinished();
    say(cleared ? `Cleared ${cleared} finished aircraft.` : 'No finished aircraft to clear.');
    onChange();
  }

  const callsignBadge = h('span', { class: 'traffic-callsign-badge' }, sim.nextCallsign ? `Next: ${sim.nextCallsign()}` : '');

  // Red (the owner's ruling). Not ready, it is marked so rather than switched off, so its hover text shows: "Select a pattern
  // and aircraft" (the owner's ruling); a press then says the same.
  const CONFLICT_NOT_READY = 'Select a pattern and aircraft';
  const conflictButton = h('button', { type: 'button', class: 'button spawn-conflict', 'aria-disabled': 'true', title: CONFLICT_NOT_READY, onclick: () => (conflictButton.getAttribute('aria-disabled') === 'true' ? say(`Spawn a conflict: ${CONFLICT_NOT_READY.toLowerCase()} first.`) : spawnConflict()) }, 'Spawn a conflict');
  // The button waits for a selected aircraft (the owner's ruling) and a route to put the new one on.
  const conflictButtonFollows = () => {
    const on = Boolean(selectedAircraftId) && !pflChosen && !alphaChosen;
    conflictButton.setAttribute('aria-disabled', String(!on));
    conflictButton.title = on ? `A new aircraft on the route above, timed to meet ${selectedAircraftId}` : CONFLICT_NOT_READY;
  };

  // PFL from area: an aircraft already gliding with the engine out, somewhere in the training area. Its boxes show
  // when it is chosen in the Route list, in place of the spots.
  const pflBox = (id, label, unit, value, min, max) => {
    const input = h('input', { id, type: 'number', value: String(value), min: String(min), max: String(max), step: '1', inputmode: 'numeric' });
    return { input, element: h('div', { class: 'control control-number' }, h('label', { for: id }, `${label} (${unit})`), input) };
  };
  const pflRadial = pflBox('traffic-pfl-radial', 'Radial', '°T', 180, 0, 360);
  const pflDist = pflBox('traffic-pfl-dist', 'Distance', 'NM', 5, 1, 30);
  const pflAlt = pflBox('traffic-pfl-alt', 'Altitude', 'ft MSL', 7500, 3000, 15000);
  const spawnPfl = () => {
    const [radialDeg, distNm, altFt] = [pflRadial, pflDist, pflAlt].map((b) => Number(b.input.value));
    if (![radialDeg, distNm, altFt].every(Number.isFinite)) return say('PFL from area: radial, distance and altitude must be numbers.');
    if (sim.state().aircraft.length + 1 > MOST_AIRCRAFT) return say(`Nothing was added: the most is ${MOST_AIRCRAFT} aircraft. Clear finished aircraft or remove some first.`);
    try {
      const id = sim.spawnPflFromArea({ type: settings.get().spawnType, radialDeg, distNm, altFt });
      say(`Added ${id}: engine out, inbound to High Key.`);
    } catch (err) {
      if (!(err instanceof RangeError)) console.error('Adding a PFL aircraft failed:', err);
      say(engineProblem(err));
    }
    onChange();
  };
  // On profile (the owner's ruling): the start height from which this radial and distance cross High Key inside its
  // 5,000-6,000 ft window in today's wind, worked out by flying the sim's own PFL (nav-plans.js onProfileAltFt).
  const onProfile = () => {
    const [radialDeg, distNm] = [pflRadial, pflDist].map((b) => Number(b.input.value));
    if (![radialDeg, distNm].every(Number.isFinite)) return say('On profile: radial and distance must be numbers.');
    say('Working out a start on profile…');
    timers.after(0, () => {
      let found = null;
      try {
        found = onProfileAltFt(radialDeg, distNm, { windFromDeg: setup.windFromDeg ?? 360, windKt: setup.windKt ?? 0 }, setup.settings);
      } catch (err) {
        console.error('On profile failed:', err);
        return say('On profile could not be worked out.');
      }
      if (found.problem) return say(`On profile: ${found.problem}`);
      pflAlt.input.value = String(found.altFt);
      say(`On profile: from ${feet(found.altFt)} ft it crosses High Key at ${feet(found.highKeyFt)} ft in today's wind. Press + Spawn PFL.`);
    });
  };
  const pflFields = h(
    'div',
    { class: 'spawner-pfl', hidden: true },
    pflRadial.element,
    pflDist.element,
    pflAlt.element,
    h('div', { class: 'spawn-buttons' },
      h('button', { type: 'button', class: 'button', title: 'Sets the altitude so it crosses High Key between 5,000 and 6,000 ft in the wind set now', onclick: onProfile }, 'On profile'),
      h('button', { type: 'button', class: 'button danger', onclick: spawnPfl }, '+ Spawn PFL')),
  );

  /** The spots for a route, or the PFL boxes for "PFL from area". */
  function showRouteParts() {
    spotsHint.hidden = pflChosen;
    spots.hidden = pflChosen;
    advanced.hidden = pflChosen; // the delay and pairs are for the spots
    pflFields.hidden = !pflChosen;
    if (!pflChosen) fillSpots();
  }

  // Type: the CT-156 and the CT-102B Astra II, the Astra only while the setup has its pattern (typeAvailable).
  const typeField = controls.select('spawnType', { label: 'Type', options: SPAWN_TYPES.map((type) => [type, type]) });
  const typeSelect = typeField.querySelector?.('select') ?? null;
  const offerTypes = () => {
    SPAWN_TYPES.forEach((type, i) => {
      const option = typeSelect?.options?.[i];
      if (option) { option.hidden = !typeAvailable(type); option.disabled = !typeAvailable(type); }
    });
    if (!typeAvailable(settings.get().spawnType)) settings.update({ spawnType: 'CT-156' });
  };
  // The Type changed: the Route list follows (a type with its own pattern starts on it; back to a CT-156 route otherwise).
  let shownType = settings.get().spawnType;
  const typeFollows = (values) => {
    if (values.spawnType === shownType) return;
    shownType = values.spawnType;
    if (values.spawnType !== 'CT-156') twoShipChoice = null;
    const own = hasOwnPattern(values.spawnType) ? typeProfile(values.spawnType).patternRouteId : null;
    const current = setup.routes.find((r) => r.id === values.spawnRoute);
    if (own && values.spawnRoute !== own) settings.update({ spawnRoute: own, spawnStartPoint: 1 });
    else if (!own && current?.type) settings.update({ spawnRoute: defaultSpawnRouteId(setup.routes.filter((r) => !r.type)), spawnStartPoint: 1 });
    fillRoutes();
    showRouteParts();
    conflictButtonFollows();
  };

  // "Spawn aircraft" opens and closes like Traffic settings, closed at first (the owner's ruling).
  const spawnPanel = createPanel({ title: 'Spawn aircraft', collapsed: true });
  spawnPanel.element.classList.add('panel-pop'); // stands out as clickable (the owner's ruling)
  const spawnerBody = h(
    'section',
    { class: 'spawner', 'aria-label': 'Spawn aircraft' },
    h('div', { class: 'spawner-head' }, callsignBadge),
    typeField,
    h('div', { class: 'control control-select' }, h('label', { for: routeSelect.id }, 'Route'), routeSelect),
    spotsHint,
    spots,
    pflFields,
    h('div', { class: 'spawn-buttons' }, conflictButton, h('button', { type: 'button', class: 'button', onclick: clearFinished }, 'Clear finished')),
    advanced,
    message,
  );
  spawnPanel.body.append(spawnerBody);
  const spawner = spawnPanel.element;

  // TR-14: no spot button acts while a box it reads refuses what was typed (the setting would keep its last good
  // value, which the person can't see). The box shows its own message; the spawner's line names the box too.
  function guardButton(button, keys) {
    button.addEventListener('click', (event) => {
      // The guard has run by the end of the click: if it held the action back, say which box to fix.
      timers.after(0, () => {
        if (!event.defaultPrevented) return;
        const bad = keys.filter((k) => controls.invalid().includes(k)).map((k) => BOX_NAMES[k]);
        if (bad.length) say(`Nothing was added: fix the ${bad.join(' and ')} box first.`);
      });
    }, true); // registered first, so it sees the click before the guard stops it
    controls.guard(button, keys);
  }

  offerTypes();
  fillRoutes();
  showRouteParts();
  showSpotsHint();
  settings.subscribe?.((values) => {
    typeFollows(values ?? settings.get());
    showSpotsHint();
  });

  // ---- the aircraft list and the conflicts ------------------------------------
  const listBody = h('ul', { class: 'aircraft-list' });
  const emptyNote = h('p', { class: 'aircraft-empty' }, 'No aircraft yet. Press a spot under Spawn to add one.');
  // The list stays on one screen (the owner's ruling): rows that would run past the bottom of the window wait
  // behind a "More" button, which opens the whole list (and closes it again). The selected aircraft always shows.
  let showAll = false;
  const moreButton = h('button', {
    type: 'button',
    class: 'button aircraft-more',
    hidden: true,
    onclick: () => {
      showAll = !showAll;
      fold();
    },
  }, 'More');
  function fold() {
    const lis = [...(listBody.children || listBody.childNodes || [])];
    for (const li of lis) li.hidden = false;
    moreButton.hidden = true;
    const room = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : null;
    if (room === null || !listBody.getBoundingClientRect) return; // no screen to measure (tests)
    const limit = room - 44; // leave room for the button itself
    const past = lis.filter((li) => (li.getBoundingClientRect?.().bottom ?? 0) > limit
      && li.dataset?.aircraftId !== selectedAircraftId
      && li.dataset?.wingId !== selectedAircraftId);
    if (!past.length) return;
    moreButton.hidden = false;
    if (showAll) {
      moreButton.textContent = 'Show fewer';
      return;
    }
    for (const li of past) li.hidden = true;
    moreButton.textContent = `More (${past.length})`;
  }
  const aircraft = h('section', { class: 'aircraft', 'aria-label': 'Aircraft' }, h('h3', { class: 'traffic-subtitle' }, 'Aircraft'), listBody, moreButton, emptyNote);

  const conflictBody = h('ul', { class: 'conflict-list' });
  const noConflicts = h('p', { class: 'conflict-none' }, noConflictsText);
  const conflicts = h('section', { class: 'conflicts', 'aria-label': 'Conflicts' }, h('h3', { class: 'traffic-subtitle' }, 'Conflicts'), conflictBody, noConflicts);

  let shown = { list: '', conflicts: '' };
  let last = -Infinity;
  let selectedAircraftId = null;
  // Which menu each aircraft card shows (the owner's ruling): 'pattern', 'landing' or 'manoeuvres' (the default).
  const cardMenus = new Map();

  function setSelected(id) {
    selectedAircraftId = id;
    conflictButtonFollows();
    for (const li of (listBody.children || listBody.childNodes || [])) {
      const isTarget = Boolean(id) && (li.dataset?.aircraftId === id || li.dataset?.wingId === id);
      li.classList?.toggle?.('is-selected', isTarget);
      const classes = (li.getAttribute?.('class') || '').split(' ').filter((c) => c && c !== 'is-selected');
      if (isTarget) classes.push('is-selected');
      li.setAttribute?.('class', classes.join(' '));
      // Only the selected card shows its menu and buttons (the owner's ruling); switched in place, nothing rebuilt.
      const actions = findChildWithClass(li, 'aircraft-actions');
      if (actions) actions.hidden = !isTarget;
    }
    fold();
  }

  function findChildWithClass(parent, cls) {
    if (parent.querySelector) {
      const el = parent.querySelector('.' + cls);
      if (el) return el;
    }
    for (const child of (parent.childNodes || [])) {
      const c = child.getAttribute?.('class') || child.className || '';
      if (c.split(' ').includes(cls)) return child;
      const found = findChildWithClass(child, cls);
      if (found) return found;
    }
    return null;
  }

  const makeActionButton = (label, title, actionFn, isActive = false, extraClass = '', disabled = false) => {
    let lastTime = 0;
    const trigger = (e) => {
      if (e && e.button !== undefined && e.button !== 0) return;
      e?.stopPropagation?.();
      const now = Date.now();
      if (now - lastTime < 250) return;
      lastTime = now;
      actionFn(e);
    };
    return h(
      'button',
      {
        type: 'button',
        class: `button-tiny${extraClass ? ' ' + extraClass : ''}${isActive ? ' is-active' : ''}${disabled ? ' disabled' : ''}`,
        disabled,
        title,
        onpointerdown: trigger,
        onclick: trigger,
      },
      label,
    );
  };

  /** Pairs active/waiting 2-ship Lead+Wing rows sharing flightId into one grouped Flight card (TR-272). */
  function groupFlightRows(rows) {
    const byFlight = new Map();
    for (const r of rows) {
      const fid = r.flightId;
      if (!fid) continue;
      if (!byFlight.has(fid)) byFlight.set(fid, []);
      byFlight.get(fid).push(r);
    }
    const items = [];
    const consumed = new Set();
    for (const r of rows) {
      if (consumed.has(r.id)) continue;
      const group = r.flightId ? byFlight.get(r.flightId) : null;
      if (group && group.length === 2) {
        const lead = group.find((m) => m.formation?.role === 'lead') ?? group[0];
        const wing = group.find((m) => m !== lead) ?? group[1];
        consumed.add(lead.id);
        consumed.add(wing.id);
        items.push({
          kind: 'flight',
          id: lead.id,
          wingId: wing.id,
          lead,
          wing,
          flightId: r.flightId,
          flightCallsign: lead.flightCallsign || wing.flightCallsign || `${lead.id} Flight`,
        });
      } else {
        consumed.add(r.id);
        items.push({ kind: 'solo', id: r.id, row: r });
      }
    }
    return items;
  }

  function wingDetailText(wing) {
    const f = wing.formation;
    const sepFt = Number.isFinite(f?.sep3dFt) ? f.sep3dFt : null;
    const sepText = sepFt == null ? '' : (sepFt >= 1000 ? `${(sepFt / FT_PER_NM).toFixed(2)} NM` : `${Math.round(sepFt)} ft`);
    const sideWord = (f?.side ?? -1) === 1 ? 'Echelon L' : 'Echelon R';
    const stageText = wing.status === 'waiting'
      ? wing.startsText
      : f?.phase === 'station_change'
        ? 'Station Change'
        : f?.phase === 'rejoining'
          ? (f.rejoinPhase === 'sarj' ? 'SARJ' : f.rejoinPhase === 'trj' ? 'TRJ' : 'Rejoining')
          : f?.wingLandingRollout
            ? 'Wing Rollout'
            : f?.coupled
              ? sideWord
              : `${wing.altFt} ft · ${wing.kt} kt`;
    const parts = [`#2 ${wing.id}`];
    if (sepText && wing.status === 'flying') parts.push(sepText);
    if (stageText) parts.push(stageText);
    if (f?.boards && wing.status === 'flying') parts.push('Boards');
    return parts.join(' · ');
  }

  /** Writes the state into the list and the conflicts, changing only what is different. */
  function write(state) {
    const rows = aircraftRows(state, setup);
    const items = groupFlightRows(rows);
    const pilotProfileNow = setup?.pilotProfile ?? 'ideal';
    const profileActive = Boolean(pilotProfileNow && pilotProfileNow !== 'ideal');
    const pilotBrainOn = profileActive && Boolean(setup?.flyingDeviations || setup?.oodaPerception);
    const overrides = setup?.pilotOverrides ?? null;
    const listKey = JSON.stringify([
      selectedAircraftId,
      pilotProfileNow,
      pilotBrainOn,
      rows.map((r) => [
        r.id, r.type, r.routeName, r.status, r.color, r.config, getPflBadge(r), r.command, r.engineFailed, r.intent, r.pattern,
        r.phase === 'final' || r.phase === 'short_final' || r.leg >= 13 || (r.altFt <= 2200 && r.kt <= 110),
        cardMenus.get(r.id),
        r.pilotSkillBadge,
        r.pilotSkillId,
        r.formationBadge,
        r.formationPhaseBadge,
        r.formation?.phase ?? null,
        Boolean(r.formation?.coupled),
        r.formation?.mode ?? null,
        Boolean(r.formation?.wingLandingRollout),
        overrides && Object.hasOwn(overrides, r.id) ? overrides[r.id] : 'default',
      ]),
    ]);
    if (listKey !== shown.list) {
      shown.list = listKey;
      clear(listBody);
      if (callsignBadge && sim.nextCallsign) {
        const next = `Next: ${sim.nextCallsign()}`;
        if (callsignBadge.textContent !== next) callsignBadge.textContent = next;
      }
      for (const item of items) {
        const isFlight = item.kind === 'flight';
        const row = isFlight ? item.lead : item.row;
        const wing = isFlight ? item.wing : null;
        const swatch = h('span', { class: 'aircraft-swatch', 'aria-hidden': 'true' });
        swatch.style.setProperty('--ac', row.color);
        // The callsign and the tag only (the owner's ruling: no "CT-156 on Overhead break" beside "[OHB]"); the type and
        // route are in the tooltip. An aircraft with no tag yet (waiting) shows its route in brackets.
        const pflBadge = getPflBadge(row) ?? `[${row.routeName}]`;
        // A PFL in yellow (the owner's ruling); a crash short stays red.
        const badgeClass = pflBadge === '[CRASH SHORT]' ? 'pfl-badge badge-crash' : (row.engineFailed || pflBadge.startsWith('[PFL')) ? 'pfl-badge badge-pfl' : 'pfl-badge';
        const skillPill = pilotBrainOn && row.pilotSkillBadge
          ? h('span', { class: `pilot-skill-badge skill-${row.pilotSkillId}`, title: `Pilot skill: ${row.pilotSkillBadge}` }, row.pilotSkillBadge)
          : null;
        const phaseBadgeText = isFlight ? (wing.formationPhaseBadge || row.formationPhaseBadge) : row.formationBadge;
        const formationPill = phaseBadgeText
          ? h('span', { class: 'pilot-skill-badge badge-formation', title: `2-ship CT-156 (${row.formation?.mode ?? ''})` }, phaseBadgeText)
          : null;
        const titleLabel = isFlight ? item.flightCallsign : row.id;
        const nameChildren = [swatch, h('strong', {}, titleLabel), ...(formationPill ? [' ', formationPill] : []), ...(skillPill ? [' ', skillPill] : []), ' ', h('span', { class: badgeClass }, pflBadge)];
        if (isFlight) {
          const camBtns = [];
          if (row.status === 'flying' && onCockpitCamera) {
            const leadCam = makeActionButton('🎥 Lead', `Camera: 3D cockpit of ${row.id} (Lead)`, () => onCockpitCamera(row.id), false, 'aircraft-camera aircraft-camera-flight');
            leadCam.setAttribute('aria-label', `Camera in ${row.id}'s cockpit`);
            camBtns.push(leadCam);
          }
          if (wing.status === 'flying' && onCockpitCamera) {
            const wingCam = makeActionButton('🎥 #2', `Camera: 3D cockpit of ${wing.id} (#2 Padlock Lead)`, () => onCockpitCamera(wing.id), false, 'aircraft-camera aircraft-camera-flight');
            wingCam.setAttribute('aria-label', `Camera in ${wing.id}'s cockpit`);
            camBtns.push(wingCam);
          }
          const removeBtn = makeActionButton('✕', `Remove ${item.flightCallsign}`, () => {
            sim.remove(row.id, { flight: true });
            onChange?.();
          }, false, 'aircraft-remove');
          removeBtn.setAttribute('aria-label', `Remove ${item.flightCallsign}`);
          nameChildren.push(h('span', { class: 'aircraft-flight-cams' }, ...camBtns, removeBtn));
        } else {
          // Camera: the 3D view from this aircraft's cockpit (the owner's ruling), on every flying card, as a little
          // video camera picture (02:11Z).
          if (row.status === 'flying' && onCockpitCamera) {
            const cameraBtn = makeActionButton('🎥', `Camera: the 3D view from ${row.id}'s cockpit`, () => onCockpitCamera(row.id), false, 'aircraft-camera');
            cameraBtn.setAttribute('aria-label', `Camera in ${row.id}'s cockpit`);
            nameChildren.push(cameraBtn);
          }
          // Remove this one aircraft (TR-R19), as a small ✕; going back to before brings it back.
          const removeBtn = makeActionButton('✕', `Remove ${row.id}`, () => {
            sim.remove(row.id);
            onChange?.();
          }, false, 'aircraft-remove');
          removeBtn.setAttribute('aria-label', `Remove ${row.id}`);
          nameChildren.push(removeBtn);
        }
        const children = [
          // " · est." while the type's numbers are estimates (spec 4.19 item 5).
          h('span', { class: 'aircraft-name', title: `${titleLabel}: ${row.type} on ${row.routeName}${row.config ? ` (${row.config})` : ''}${numbersAreEstimates(row.type) ? ' · est.' : ''}${row.tooTight ? ' · a turn of its pattern is too tight to fly at its speed' : ''}${row.missesWindow ? ' · its final turn cannot roll out at the window' : ''}${row.designFlag ? ' · ⚑ a number of its design was replaced (see its route in Setup)' : ''}` }, ...nameChildren),
          ' ',
          h('span', { class: 'aircraft-detail' }, detailText(row)),
          ...(isFlight ? [h('span', { class: 'aircraft-detail aircraft-detail-wing' }, wingDetailText(wing))] : []),
        ];
        const makePilotOverrideRow = () => {
          if (!profileActive) return null;
          const curVal = overrides && Object.hasOwn(overrides, row.id) ? overrides[row.id] : 'default';
          const selId = `aircraft-pilot-skill-${row.id}`;
          const sel = h(
            'select',
            {
              id: selId,
              class: 'aircraft-pilot-select',
              'aria-label': `Pilot skill override for ${row.id}`,
              onclick: (e) => { e?.stopPropagation?.(); },
              onchange: (e) => {
                e?.stopPropagation?.();
                const next = e.target?.value || 'default';
                if (next === 'default') {
                  if (setup.pilotOverrides && Object.hasOwn(setup.pilotOverrides, row.id)) {
                    delete setup.pilotOverrides[row.id];
                    if (Object.keys(setup.pilotOverrides).length === 0) delete setup.pilotOverrides;
                  }
                } else {
                  if (!setup.pilotOverrides || typeof setup.pilotOverrides !== 'object') setup.pilotOverrides = {};
                  setup.pilotOverrides[row.id] = next;
                }
                sim.forgetHistory?.();
                onChange?.();
              },
            },
            ...PILOT_OVERRIDE_OPTIONS.map(([val, label]) => h('option', { value: val }, label)),
          );
          sel.value = curVal;
          return h('div', { class: 'aircraft-pilot-override' }, h('label', { for: selId }, 'Pilot skill'), sel);
        };
        if (row.status === 'flying') {
          const breakoutBtn = makeActionButton(
            'Breakout',
            'Breakout: climb immediately to 3,500 ft, vector south to breakout point, and rejoin via entry gate',
            () => {
              sim.command(row.id, 'breakout');
              onChange?.();
            },
            row.command === 'breakout',
          );
          const closedBankSelect = h(
            'select',
            {
              class: 'aircraft-closed-bank-select',
              'aria-label': `Closed pattern bank angle for ${row.id}`,
              onchange: (e) => {
                e?.stopPropagation?.();
              },
            },
            h('option', { value: '45' }, '45°'),
            h('option', { value: '50' }, '50°'),
            h('option', { value: '60' }, '60°'),
          );
          closedBankSelect.value = String(row.closedPatternBankDeg || settings.get().closedPatternBankDeg || 50);

          const closedPatternBtn = makeActionButton(
            'Closed Pattern',
            'Closed Pattern: climb to 3,500 ft, 140 kt, selected bank turn into downwind',
            () => {
              const bankDeg = Number(closedBankSelect.value) || 50;
              sim.command(row.id, 'closed_pattern', { bankDeg });
              onChange?.();
            },
            row.command === 'closed_pattern',
          );
          const highKeyBtn = makeActionButton(
            'High Key',
            'High Key: fly over threshold facing down the runway at 5,000 ft, then glide PFL profile',
            () => {
              sim.command(row.id, 'climb_high_key');
              onChange?.();
            },
            row.command === 'climb_high_key' || row.command === 'climb_low_key',
          );
          const pflBtn = makeActionButton(
            'PFL',
            'PFL (Current Position): engine failure here; zoom if above 150 KIAS, glide at 125 KIAS clean (120 with the gear) to the PFL circle, or direct to the runway, or eject',
            () => {
              sim.command(row.id, 'pfl_current');
              onChange?.();
            },
            row.command === 'pfl_current' || row.engineFailed,
          );
          // Go-around only works after the window (when slowing to 100 knots)
          const canGoAround = row.phase === 'final' || row.phase === 'short_final' ||
            (row.leg >= 13) || (row.altFt <= 2200 && row.kt <= 110);
          const goAroundBtn = makeActionButton(
            'Go-around',
            canGoAround
              ? 'Go-around: abort landing, climb to 2,500 ft, accelerate to 220 kt and re-enter pattern'
              : 'Go-around available only on final approach after the window (slowing to 100 kt)',
            () => {
              if (!canGoAround) return;
              sim.command(row.id, 'go_around');
              onChange?.();
            },
            row.command === 'go_around' || row.command === 'low_approach' || row.command === 'move_over',
            '',
            !canGoAround,
          );
          // The card's menu (the owner's ruling): pick Pattern, Landing behaviour or Manoeuvres and that menu's buttons show.
          // A type with its own pattern (the Astra) has Pattern (OHB and SI: since map ticket 24 it flies its straight-in onto
          // the CT-156's base, TR-183, approved by spacing, TR-184), Landing behaviour, and Manoeuvres with the Breakout only
          // (since map ticket 23 it breaks out like the CT-156, TR-182): Closed pattern, High Key and PFL are the CT-156's
          // (spec 4.19 item 6, TR-R20); Remove stays.
          const ownPattern = hasOwnPattern(row.type);
          const chosen = cardMenus.get(row.id);
          const menu = ownPattern ? (chosen === 'manoeuvres' || chosen === 'pattern' ? chosen : 'landing') : chosen ?? 'manoeuvres';
          const menuSelect = h(
            'select',
            {
              class: 'aircraft-menu-select',
              'aria-label': `Menu for ${row.id}`,
              onclick: (e) => {
                e?.stopPropagation?.();
              },
              onchange: (e) => {
                e?.stopPropagation?.();
                cardMenus.set(row.id, e.target?.value || 'manoeuvres');
                write(state);
              },
            },
            h('option', { value: 'pattern' }, 'Pattern'), h('option', { value: 'landing' }, 'Landing behaviour'), h('option', { value: 'manoeuvres' }, 'Manoeuvres'),
          );
          menuSelect.value = menu;
          // Pattern: OHB, or the SI pattern lap after lap (Traffic spec 4.15); takes effect at the next outer downwind.
          const patternButtons = [['ohb', 'OHB', 'OHB: fly the overhead pattern each lap'], ['si', 'SI', `SI: descend from abeam the departure end to ${ownPattern ? 'the straight-in height' : '2,700 ft'} and fly the straight-in each lap`]]
            .map(([value, label, title]) => makeActionButton(label, title, () => {
              sim.setPattern?.(row.id, value);
              onChange?.();
            }, row.pattern === value));
          // Landing behaviour: what it does at the end of final.
          const landingButtons = [['touch_and_go', 'Touch & Go'], ['full_stop', 'Full Stop'], ['go_around', 'Go-around']]
            .map(([value, label]) => makeActionButton(label, `Landing behaviour: ${label}`, () => {
              sim.setIntent?.(row.id, value);
              onChange?.();
            }, (row.intent || 'touch_and_go') === value, 'aircraft-landing'));
          const buttons = menu === 'pattern' ? patternButtons
            : menu === 'landing' ? landingButtons
              : row.onGround ? []
                : ownPattern ? [breakoutBtn]
                  : [breakoutBtn, h('span', { class: 'aircraft-split' }, closedPatternBtn, closedBankSelect), highKeyBtn, pflBtn, ...(canGoAround ? [goAroundBtn] : [])];

          const pilotOverrideRow = makePilotOverrideRow();

          children.push(
            h(
              'div',
              {
                class: 'aircraft-actions',
                hidden: selectedAircraftId !== row.id, // only the selected card shows its controls (the owner's ruling)
                onclick: (e) => {
                  e?.stopPropagation?.();
                },
              },
              h('span', { class: 'aircraft-menu' }, menuSelect, h('span', { class: 'aircraft-menu-arrow', 'aria-hidden': 'true' }, '▾')), // a box with its own arrow, so it reads as a menu (the owner's ruling)
              ...buttons,
              ...(pilotOverrideRow ? [pilotOverrideRow] : []),
            ),
          );
        } else if (row.status === 'waiting' && profileActive) {
          const pilotOverrideRow = makePilotOverrideRow();
          if (pilotOverrideRow) {
            children.push(
              h(
                'div',
                {
                  class: 'aircraft-actions',
                  hidden: selectedAircraftId !== row.id,
                  onclick: (e) => { e?.stopPropagation?.(); },
                },
                pilotOverrideRow,
              ),
            );
          }
        }
        const isSelected = Boolean(selectedAircraftId) && (selectedAircraftId === row.id || (isFlight && selectedAircraftId === wing.id));
        const actionsEl = children.find((c) => c?.getAttribute?.('class')?.includes?.('aircraft-actions') || c?.className?.includes?.('aircraft-actions'));
        if (actionsEl) actionsEl.hidden = !isSelected;
        listBody.appendChild(
          h(
            'li',
            {
              class: `aircraft-row status-${row.status}${isFlight ? ' is-flight' : ''}${row.engineFailed ? ' has-engine-fail' : ''}${isSelected ? ' is-selected' : ''}`,
              dataset: isFlight ? { aircraftId: row.id, wingId: wing.id } : { aircraftId: row.id },
              onpointerdown: (e) => {
                if (e?.target && (e.target.tagName === 'BUTTON' || e.target.tagName === 'SELECT')) return;
                setSelected(row.id);
                onSelectAircraft?.(row.id);
              },
              onclick: (e) => {
                if (e?.target && (e.target.tagName === 'BUTTON' || e.target.tagName === 'SELECT')) return;
                setSelected(row.id);
                onSelectAircraft?.(row.id);
              },
            },
            ...children,
          ),
        );
      }
      emptyNote.hidden = items.length > 0;
      fold();
    } else {
      // In-place update: altitude and speed numbers update smoothly without destroying button DOM
      const lis = listBody.childNodes || listBody.children || [];
      for (let i = 0; i < items.length; i++) {
        const li = lis[i];
        const item = items[i];
        if (!li || !item) continue;
        const leadRow = item.kind === 'flight' ? item.lead : item.row;
        const detailSpan = findChildWithClass(li, 'aircraft-detail');
        if (detailSpan) {
          const txt = detailText(leadRow);
          if (detailSpan.textContent !== txt) detailSpan.textContent = txt;
        }
        if (item.kind === 'flight') {
          const wingSpan = findChildWithClass(li, 'aircraft-detail-wing');
          if (wingSpan) {
            const wtxt = wingDetailText(item.wing);
            if (wingSpan.textContent !== wtxt) wingSpan.textContent = wtxt;
          }
        }
      }
    }
    const lines = conflictLines(state);
    const conflictKey = JSON.stringify(lines.map((l) => l.text));
    if (conflictKey !== shown.conflicts) {
      shown.conflicts = conflictKey;
      clear(conflictBody);
      for (const line of lines) conflictBody.appendChild(h('li', { class: `conflict-line level-${line.level}` }, line.text));
      noConflicts.hidden = lines.length > 0;
    }
  }

  return {
    elements: { spawner, aircraft, conflicts },
    /**
     * Shows the engine's state. While the run is playing it rewrites the lists at most every
     * 100 ms (`now` is the time in ms); paused, every call writes at once.
     */
    update(state, { playing = false, now = 0 } = {}) {
      if (playing && now - last < LIST_EVERY_MS) return;
      last = now;
      write(state);
    },
    /** The routes changed (one was made, renamed or removed): the spawner's route list follows. */
    routesChanged() {
      offerTypes();
      fillRoutes();
      showRouteParts();
    },
    selectAircraft: setSelected,
    selectedAircraft: () => selectedAircraftId,
  };
}
