// The small pieces between the screen's settings and the sim's setup (Traffic spec: route options,
// conflict limits, wind and the day's temperature). Split out of index.js so they are tested on their own.
//
// The sim reads its limits and route options from the setup it flies, so the screen copies its
// settings across whenever one changes. The numbers are
// checked against their ranges on the way: whatever a setting holds, the setup only gets a
// number the sim can use.
import { DEFAULTS, LIMITS } from './defaults.js';
import { fieldTempFor, setFieldTemperature, placeStraightInDescent } from './weather.js';

/**
 * A number held to its range; anything that is not a finite number becomes `fallback`.
 * @param {unknown} value
 * @param {readonly number[]} range [least, most]
 * @param {number} fallback
 */
export function within(value, range, fallback) {
  const [least, most] = range;
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(most, Math.max(least, value)) : fallback;
}

/**
 * Copies the traffic settings the engine reads into the setup: the conflict and caution
 * distances (`setup.conflictLimits`), the stacked-crossing distances (`setup.stackedLimits`), the Grob straight-in's spacing
 * (`setup.grobStraightInSpacingFt`), "planned height stack: neither gives way" (`setup.plannedStackNoMove`), "procedures only" (`setup.proceduresOnly`), the route options (`setup.routeOptions`), and wind.
 * @param {{ conflictLimits?: any, stackedLimits?: any, grobStraightInSpacingFt?: number, routeOptions?: any, windFromDeg?: number, windKt?: number, deconflict?: boolean, plannedStackNoMove?: boolean, grobInitialMoveOver?: boolean, siCatchUpLowApproach?: boolean, grobLaterBreakFromRollout?: boolean, harvardLaterBreak?: boolean, proceduresOnly?: boolean, pfl?: any, randomize?: boolean, randomizeSharePct?: number, fieldTempC?: number, routes?: any[] }} setup
 * @param {Record<string, any>} values the traffic settings (settings.get())
 */
export function applyToSetup(setup, values) {
  const distance = (key) => within(values[key], LIMITS[key], DEFAULTS[key]);
  setup.conflictLimits = {
    latFt: distance('conflictLatFt'),
    vertFt: distance('conflictVertFt'),
    cautionLatFt: distance('cautionLatFt'),
    cautionVertFt: distance('cautionVertFt'),
  };
  // The stacked-crossing limits (TR-192): a hot-spot event only, never a conflict or caution.
  setup.stackedLimits = { latFt: distance('stackedLatFt'), vertFt: distance('stackedVertFt') };
  // The Grob's straight-in, approved by spacing behind the CT-156 straight-ins (TR-184).
  setup.grobStraightInSpacingFt = distance('grobStraightInSpacingFt');
  setup.deconflict = values.autoDeconflict === true;
  // A planned height stack: neither gives way (TR-199, the co-author's decision, the owner told); off flies every caution's move as before.
  setup.plannedStackNoMove = values.plannedStackNoMove !== false;
  // The co-author's rules of 2 Nov 2026 (the owner told): a Grob on initial moves over and breaks (TR-209); a CT-156 catching a
  // Grob on a straight-in final moves over for a low approach (TR-210). Off flies the move before each.
  setup.grobInitialMoveOver = values.grobInitialMoveOver !== false;
  setup.siCatchUpLowApproach = values.siCatchUpLowApproach !== false;
  // Grob break-later: count the leader from its roll-out to the perch (TR-211, the co-author's decision, the owner told; G-48).
  setup.grobLaterBreakFromRollout = values.grobLaterBreakFromRollout !== false;
  // Harvard break-later for spacing (TR-212, the co-author's decision, the owner told; G-57); off, no CT-156 breaks later, as before.
  setup.harvardLaterBreak = values.harvardLaterBreak !== false;
  // "Procedures only" (TR-185): no approval by spacing for a Grob's straight-in (sim.js astraStraightInApproval).
  setup.proceduresOnly = values.proceduresOnly === true;
  // Verbatim Annex J CH 3 (310.8 MHz) radio engine + Catch A closed pattern gate (TR-263) + Active CH 3 queue (TR-264).
  setup.vhfClearanceQueue = values.vhfClearanceQueue === true;
  setup.annexJRadio = values.annexJRadio === true || setup.vhfClearanceQueue;
  // PFL settings (TR-214, TR-215 ratified by the owner; EFIG p.406 wind-shifted keys): read by pfl-geometry.js / pfl-flight.js.
  setup.pfl = {
    pflHold120: values.pflHold120 !== false,
    pflFirstStageFt: within(values.pflFirstStageFt, LIMITS.pflFirstStageFt, DEFAULTS.pflFirstStageFt),
    pflEjectAtLowKey: values.pflEjectAtLowKey !== false,
    pflKeysIntoWind: values.pflKeysIntoWind !== false,
  };
  setup.randomize = values.randomizeBehaviour === true;
  setup.randomizeSharePct = within(values.randomizeSharePct, LIMITS.randomizeSharePct, DEFAULTS.randomizeSharePct);
  setup.routeOptions = {
    flyRoundedTurns: values.flyRoundedTurns === true,
    radiusFromG: values.radiusFromG === true,
    manualRadiusFt: within(values.manualRadiusFt, LIMITS.manualRadiusFt, DEFAULTS.manualRadiusFt),
    trueArcs: setup.routeOptions?.trueArcs !== false, // SMM true arcs: the standard overhead break and final turn, with or without wind
    // The straight-in's turns planned for the wind (TR-201, the co-author's decision, the owner told); off flies today's base turn and fixed arcs.
    straightInTurnsForWind: values.straightInTurnsForWind !== false,
  };
  if (values.windFromDeg !== undefined) setup.windFromDeg = within(values.windFromDeg, LIMITS.windFromDeg, DEFAULTS.windFromDeg);
  if (values.windKt !== undefined) setup.windKt = within(values.windKt, LIMITS.windKt, DEFAULTS.windKt);
  // The day's temperature at the field (TR-77): a Weather preset, or the box when it is "Set the temperature".
  setup.fieldTempC = fieldTempFor(values.weather, within(values.fieldTempC, LIMITS.fieldTempC, DEFAULTS.fieldTempC));
  setFieldTemperature(setup.fieldTempC); // so the routes drawn before the next step use it too
  placeStraightInDescent(setup.routes); // and the straight-in's descent point with it (TR-80)
}

/** The settings aren't remembered between visits yet (profiles are a later task), so they live in memory. */
export function memoryStore() {
  const docs = new Map();
  return { get: (name, fallback) => (docs.has(name) ? docs.get(name) : fallback), set: (name, value) => docs.set(name, value) };
}

/**
 * Wraps a frame's work so that if it throws, `pause()` runs first and the error is thrown again:
 * the bar never keeps saying Running over a sim that has stopped, and the error is not hidden.
 * @template {any[]} A
 * @param {(...args: A) => void} work
 * @param {() => void} pause
 * @returns {(...args: A) => void}
 */
export function pauseOnThrow(work, pause) {
  return (...args) => {
    try {
      work(...args);
    } catch (err) {
      pause();
      throw err;
    }
  };
}
