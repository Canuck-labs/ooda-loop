// The flying for the Traffic Pattern Sim: the roster, the step and its order, the commands,
// rewind, conflicts, the runway, taxi and ejection. Every aircraft rides a path on the path
// follower (path-follower.js): its route's, or one flown once by the simulated pilot
// (circuit.js) for a go-around, a closed pattern, a climb to High Key, a PFL, a breakout or
// an evasion (Traffic spec, "Flying the aircraft"). V6 line numbers in the comments below are
// history: V6 is a source of ideas only.
//
// Pure: it never reads the page, a setting, the clock or Math.random. It takes a setup
// (see the README) and a seed, and every choice comes from the seeded dice, so the same
// seed gives the same run.
//
// One fixed step: time moves in whole 0.05 s steps of sim time. V6 moved aircraft by
// the frame time (at most 0.05 s) times the speed, so a run came out differently at
// different frame rates and speeds. `stepTo` takes as many whole steps as fit in the
// time it is asked for and stops there, so the caller keeps the remainder; at 1x and
// 20 frames a second it is V6's own run, and it is the same on every screen.
//
// Going back (Rewind, -10 s, task 9, bug #46): every 10 s of sim time the run keeps a snapshot
// of everything a later step depends on (the aircraft, the clock and the dice). `seek` goes to
// any moment by restoring the nearest snapshot before it and flying on from there, so any
// rewind costs at most 10 s of stepping and lands exactly where the forward run was: same
// numbers, same dice, same trails. V6 rebuilt the whole run from 0 at every rewind frame, at
// speed times the real distance, and re-rolled every choice.
//
// Spawning and removing aircraft (Clear finished too) are timed events (RW-01, RW-02): each is recorded at the step
// it happened in, the snapshots up to that step stay valid, and a replay applies it at that step exactly as the live
// run did. So going back to before a spawn or a removal shows the run as it was, and going forward again flies it
// in the same steps. Only an edit of the routes themselves (`forgetHistory`) makes the past be flown again from 0,
// and the events stay in that replay. The dice are still shared (per-aircraft dice are task 12).
import { ktToFtps, KT_TO_FTPS, ftpsToKt, FT_PER_NM, G_FTPS2 } from '../../core/units.js';
import { createDice } from './dice.js';
import { simRouteOptions, isClosedRoute, routeLengthFt, pointDistFt, posOnRoute, closestDistFt, routePath, flownBuildOf } from './route.js';
import { tickAircraft, PFL_HEADLESS_ROUTE_OPTIONS } from './tick-aircraft.js';
import { startJoin, flownOf, groupOf, clearPfl, ownKiasAt, trackAt } from './path-follower.js';
import { makePflFromArea } from './nav-plans.js';
import { startPflFlight, resumePflFlight, PFL_ROUTE_OPTIONS } from './pfl.js';
import { ASTRA_POINT, ASTRA_OUTER_POINTS } from './astra-circuit.js';
import { astraFor, placeAstraPoints } from './astra-design.js';
import { placeHarvardPoints } from './harvard-design.js';
import { DECONFLICT, deconflictLabel } from './deconflict.js';
import { isPilotProfileActive } from './pilot-profiles.js';
import { initPilotState, clearSpacingPassDraws, advancePilotLap } from './pilot-brain.js';
import { FLOWN_ID } from './manoeuvres.js';
import { EVADE } from './evade.js';
import { rollFor } from './randomize.js';
import { behaviourOf, behaviourLabel, CONFIG } from './behaviour.js';
import { buildTaxiOutAlpha } from './taxi.js';
import {
  PATTERN_ALT_FT,
  RUNWAY_29L_HDG_DEG,
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  FIELD_ELEV_FT,
  THRESHOLD_DATA_ELEV_FT,
  HOLD_ALPHA_MAX_QUEUE,
  trueToMagnetic,
  runwayFrameFt,
  linedUp,
  holdShortSlotPos,
} from './airfield.js';
import { gFromBankDeg, turnRateFromBankRadPerSec } from '../../core/flight-math.js';
import {
  iasToTasKt,
  setFieldTemperature,
  placeStraightInDescent,
  temperatureKey,
  STANDARD_FIELD_TEMP_C,
  windowOf as routeWindowOf,
} from './weather.js';
import { TYPE_FALLBACK_KT, TYPE_COLORS, typeProfile, numbersAreEstimates, perfFor } from './types.js';
import { windVectorFtps } from '../../core/wind.js';
import { degToRad, wrapDeg180, wrapDeg360, compassDegFromVector } from '../../core/angles.js';
import { dmeFromThresholdNm, formatPflSimulatedExchange, hasPflInsideHighKey } from './annex-j-radio.js';
import { buildGulapRunInRoute, isCoupledWingman, isFormationProtectedPair } from './formation-recovery.js';
import { cloneFormPhys } from './formation-physics.js';
import { createSimRadio, NO_RADIO } from './sim-radio.js';
import { createSimFormation } from './sim-formation.js';
import { createSimTower, HOLD_F2_STEP_FT } from './sim-tower.js';
import { createSimManoeuvres } from './sim-manoeuvres.js';
import { createSimSpacing } from './sim-spacing.js';

/** The step, in seconds of sim time. */
export const STEP_SEC = 0.05;

/**
 * Per-aircraft objects a step changes in place, copied into each snapshot so a rewind never shares one with the live run:
 * the named groups of state (path-follower.js groupOf), the join's blend and the side-step (path-follower.js, `t` advances).
 */
const GROUPS = Object.freeze(['random', 'spacing', 'landing', 'pfl', 'joinOffset', 'sideStep', 'hitlTag', 'ooda', 'pilot', 'seenFirst', 'seenLast', 'visSince', 'radio', 'ground', 'formation']);

/** Each aircraft type's colour: the one table in types.js (plan Step 5c Phase 1), kept exported here under its old name. */
export { TYPE_COLORS };

/** The conflict limits when a setup gives none: red 200 ft and 200 ft, caution 500 ft and 500 ft (the built-in profile's). */
const DEFAULT_CONFLICT_LIMITS = Object.freeze({ latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 });

/**
 * The stacked-crossing limits when a setup gives none: 1,500 ft sideways and 600 ft in height (estimates, the review
 * reviewer's from the ticket 21 measurements; TR-192). The screen's own come from defaults.js through glue.js.
 */
const DEFAULT_STACKED_LIMITS = Object.freeze({ latFt: 1500, vertFt: 600 });

/** Trails: a point every 0.5 s of sim time for the last 2 minutes, whatever the frame rate. */
/**
 * The landing tag (T+GO, STOP, GO AROUND) shows only once lined up and no more than this above the window's height, ft
 * (an estimate: 300 ft), so the initial at pattern height over the same line keeps its own tag (TR-94).
 */
const FINAL_TAG_ABOVE_WINDOW_FT = 300;

const TRAIL_EVERY_STEPS = 10;

const TRAIL_POINTS = 240;

/** Guard against a step count that could never finish (a caller passing a bad time). */
const MOST_STEPS_AT_ONCE = 1e7;

/** A snapshot every 10 s of sim time (200 steps). */
const SNAPSHOT_EVERY_STEPS = 200;

/**
 * The most snapshots kept. An hour is 361; past this many the run keeps every other one
 * (every 20 s, then 40 s, ...), so a very long run's memory stays bounded and a rewind is still quick.
 */
const MOST_SNAPSHOTS = 720;

const NO_ROUTES = 'the setup needs at least one route';

// The running count (TR-185, TR-192; map ticket 26), for the run in progress whatever "procedures only" says: each
// pair's entry into the conflict (red) limits, once an encounter (stackedTick), the breakouts the sim's own rules start
// (breakoutByRule; never one a person presses), and the collisions, per pair (collisionTick). The stacked crossings are
// stackedLog's. Kept in every snapshot like the stacked crossings, so a rewind and replay give the same numbers and
// never count twice; zeroed when the run starts again (fromBase).
const NO_TALLY = Object.freeze({
  conflicts: 0, breakouts: 0, collisions: 0,
  touchAndGos: 0, fullStops: 0, completedLaps: 0, lapDurationSumSec: 0, harvardLandings: 0, grobLandings: 0,
});

const NO_PILOT_STATS = Object.freeze({
  perchSpreadSumSq: 0,
  perchSpreadCount: 0,
  altErrSumSq: 0,
  altErrSamples: 0,
  unstableGoArounds: 0,
});

const NO_PFL_STATS = Object.freeze({
  pflStarted: 0,
  pflLanded: 0,
  pflGoAround: 0,
  pflEjected: 0,
});

const NO_GROUND_STATS = Object.freeze({
  groundDepartureCount: 0,
  holdShortWaitSumSec: 0,
  holdShortWaitSamples: 0,
  holdShortMaxWaitSec: 0,
  lineUpWaitCount: 0,
});

const NO_FORMATION_STATS = Object.freeze({
  formationPairCount: 0,
  ohbStreamCount: 0,
  gulapCount: 0,
  gulapClosedCount: 0,
  siWingLandCount: 0,
});

/**
 * A sim of the setup's routes and aircraft. It needs at least one route while there are aircraft
 * (a `RangeError` otherwise; V6's Delete route refuses the last one). `setup.routes`, `setup.routeOptions` and
 * `setup.conflictLimits` are read each step, so a route edited while it runs is flown
 * as edited (as in V6). The seed makes the run repeatable.
 */
export function createSim(setup, { seed: firstSeed = 1, maxSnapshots = MOST_SNAPSHOTS, headless = false, hotSpotLog = null, noRunwayBusy = false, noEjectOnCollision = false } = {}) {
  setFieldTemperature(setup.fieldTempC); // the day's temperature (weather.js, TR-77)
  if (setup.routes?.some((r) => r.id === 'PAT1' && r.design)) placeHarvardPoints(setup.routes); // custom Harvard design (TR-213)
  placeStraightInDescent(setup.routes); // the straight-in starts down at today's 3° intercept (TR-80)
  placeAstraPoints(setup.routes); // the Grob route's points where its design puts them (astra-design.js; plan Step 5e item 1)
  const headlessRouteOpt = headless ? Object.freeze({ ...simRouteOptions(setup), frozenRoutes: true, skipDrawnAttitude: true }) : null;
  const routeOptions = headless ? () => headlessRouteOpt : () => simRouteOptions(setup); // the one copy (route.js), shared with the planner and the drawn routes
  const flownRouteOptions = headless ? PFL_HEADLESS_ROUTE_OPTIONS : PFL_ROUTE_OPTIONS;

  // Per-instance simulation context shared across sim.js and its 5 domain modules (zero module-level mutable state).
  const ctx = {
    setup,
    headless,
    hotSpotLog,
    noRunwayBusy,
    noEjectOnCollision,
    STEP_SEC,
    DEFAULT_CONFLICT_LIMITS,
    DEFAULT_STACKED_LIMITS,
    NO_ROUTES,
    flownRouteOptions,
    seed: firstSeed,
    expectedTempDevC: Number.isFinite(setup.fieldTempC) ? setup.fieldTempC - STANDARD_FIELD_TEMP_C : 0,
    dice: createDice(firstSeed),
    t: 0,
    steps: 0,
    aircraft: [],
    stackedLog: [],
    stackedOpen: new Map(),
    tally: { ...NO_TALLY },
    pilotStats: { ...NO_PILOT_STATS },
    pflStats: { ...NO_PFL_STATS },
    groundStats: { ...NO_GROUND_STATS },
    formationStats: { ...NO_FORMATION_STATS },
    radio: { ...NO_RADIO },
    towerPairLastT: {},
    commsLog: [],
    radioQueue: [],
    hadPilotBrain: false,
  };

  // What a replay from 0 starts from: the aircraft the run began with, unflown, and the timed events after that.
  let base = [];

  let events = []; // { step, kind: 'spawn', rec } | { step, kind: 'remove', ids }, in step order

  let job = null; // a replay being done in slices (`seekStepsSlice`): { target, stale }

  let nextEvent = 0; // how many events have been applied: those at or before `steps`

  const history = new Map(); // step -> snapshot (taken before the events at that step)

  let every = SNAPSHOT_EVERY_STEPS;

  function recordLanding(a, isFullStop) {
    if (isFullStop) ctx.tally.fullStops++; else ctx.tally.touchAndGos++;
    if (fliesPattern1(a)) ctx.tally.harvardLandings++; else ctx.tally.grobLandings++;
    if (Number.isFinite(a._lapStartSec)) {
      const dur = ctx.t - a._lapStartSec;
      if (dur >= 60 && dur <= 1200) { ctx.tally.completedLaps++; ctx.tally.lapDurationSumSec += dur; }
    }
    a._lapStartSec = isFullStop ? undefined : ctx.t;
    if (a.landing?.intentLocked) delete a.landing.intentLocked;
    if (a.pilot) advancePilotLap(a.pilot);
    if (a.radio) ctx.resetPerLapRadioFlags(a);
    ctx.purgeQueuedExchangesFor(a.id);
    if (!isFullStop && a.formation?.role === 'wing' && !a.formation.coupled) {
      a.formation.tgDone = true;
    }
    if (a.formation?.role === 'lead' && !a.formation.coupled && a.formation.splitDone) {
      ctx.startPostTgFormationRejoin(a);
    }
  }

  // Unified Pilot Brain & stochastic deviations (TR-253 / TR-255): zero overhead and zero attached keys when Ideal [OFF].
  const pilotBrainActive = () => Boolean(isPilotProfileActive(setup.pilotProfile) && (setup.flyingDeviations || setup.oodaPerception));

  const oodaPerceptionActive = () => Boolean(isPilotProfileActive(setup.pilotProfile) && setup.oodaPerception);

  const vhfQueueActive = () => Boolean(setup.vhfClearanceQueue);

  const annexJRadioActive = () => Boolean(setup.annexJRadio || setup.vhfClearanceQueue);

  const anyRadioActive = () => annexJRadioActive() || oodaPerceptionActive();

  const pilotSeedOf = () => (Number.isFinite(setup.pilotSeed) ? setup.pilotSeed : (Number.isFinite(setup.seed) ? setup.seed : ctx.seed));

  const legacyBlindSpotOn = () => isPilotProfileActive(setup.pilotProfile) || setup.lowWingBlindSpot === true;

  let lastSyncProfile = undefined;

  let lastSyncDev = false;

  let lastSyncOoda = false;

  let lastSyncAnnexJ = false;

  let lastSyncVhfQueue = false;

  let lastHadOverrides = false;

  // The settings a PFL reads (pfl-flight.js): the setup's, with the final's rule the screen's settings set (glue.js applyToSetup; TR-214, TR-215).
  const pflSettings = () => ({ ...(setup.settings ?? {}), ...(setup.pfl ?? {}) });

  // Track PFL-relevant environment (wind, field temperature, setup.pfl) with zero allocations so any live
  // mid-flight change re-plans active glides once without double-replanning during rewind/replay/reset.
  let lastPflWindFrom = setup.windFromDeg ?? 360;

  let lastPflWindKt = setup.windKt ?? 0;

  let lastPflTempC = setup.fieldTempC;

  let lastPflHold120 = (setup.pfl?.pflHold120 ?? setup.settings?.pflHold120) !== false;

  let lastPflFirstStageFt = setup.pfl?.pflFirstStageFt ?? setup.settings?.pflFirstStageFt;

  let lastPflEjectAtLowKey = (setup.pfl?.pflEjectAtLowKey ?? setup.settings?.pflEjectAtLowKey) !== false;

  let lastPflKeysIntoWind = (setup.pfl?.pflKeysIntoWind ?? setup.settings?.pflKeysIntoWind) !== false;

  function syncPflEnv() {
    lastPflWindFrom = setup.windFromDeg ?? 360;
    lastPflWindKt = setup.windKt ?? 0;
    lastPflTempC = setup.fieldTempC;
    lastPflHold120 = (setup.pfl?.pflHold120 ?? setup.settings?.pflHold120) !== false;
    lastPflFirstStageFt = setup.pfl?.pflFirstStageFt ?? setup.settings?.pflFirstStageFt;
    lastPflEjectAtLowKey = (setup.pfl?.pflEjectAtLowKey ?? setup.settings?.pflEjectAtLowKey) !== false;
    lastPflKeysIntoWind = (setup.pfl?.pflKeysIntoWind ?? setup.settings?.pflKeysIntoWind) !== false;
  }

  function pflEnvChanged() {
    const wFrom = setup.windFromDeg ?? 360;
    const wKt = setup.windKt ?? 0;
    const temp = setup.fieldTempC;
    const hold120 = (setup.pfl?.pflHold120 ?? setup.settings?.pflHold120) !== false;
    const firstStage = setup.pfl?.pflFirstStageFt ?? setup.settings?.pflFirstStageFt;
    const ejectLk = (setup.pfl?.pflEjectAtLowKey ?? setup.settings?.pflEjectAtLowKey) !== false;
    const shiftKeys = (setup.pfl?.pflKeysIntoWind ?? setup.settings?.pflKeysIntoWind) !== false;
    if (
      Object.is(wFrom, lastPflWindFrom) &&
      Object.is(wKt, lastPflWindKt) &&
      Object.is(temp, lastPflTempC) &&
      hold120 === lastPflHold120 &&
      Object.is(firstStage, lastPflFirstStageFt) &&
      ejectLk === lastPflEjectAtLowKey &&
      shiftKeys === lastPflKeysIntoWind
    ) return false;
    lastPflWindFrom = wFrom;
    lastPflWindKt = wKt;
    lastPflTempC = temp;
    lastPflHold120 = hold120;
    lastPflFirstStageFt = firstStage;
    lastPflEjectAtLowKey = ejectLk;
    lastPflKeysIntoWind = shiftKeys;
    return true;
  }

  function replanActivePfls({ clearHistory = false } = {}) {
    if (!pflEnvChanged()) return;
    ctx.expectedTempDevC = Number.isFinite(setup.fieldTempC) ? setup.fieldTempC - STANDARD_FIELD_TEMP_C : 0;
    setFieldTemperature(setup.fieldTempC);
    if (clearHistory) {
      history.clear();
      every = SNAPSHOT_EVERY_STEPS;
    }
    const env = windNow();
    const settings = pflSettings();
    for (const a of ctx.aircraft) {
      if (!a.active || a.landed || ctx.t < a.startsAt) continue;
      if (flownOf(a, 'pfl') && !a.pfl?.done) {
        resumePflFlight(a, env, settings);
      } else {
        const hk = flownOf(a, 'high_key');
        if (hk) hk.settings = settings;
      }
    }
  }

  // Memoized dynamic 10 NM extended-centerline GULAP route (WFO:S2.406, TR-271) + Grob own straight-in / OHB rejoin lookup.
  let gulapRouteCache = null;

  function gulapRouteOf() {
    const rwy = circuitRunway();
    if (!rwy) return null;
    const key = `${rwy.th.x.toFixed(1)},${rwy.th.y.toFixed(1)}:${rwy.up.x.toFixed(1)},${rwy.up.y.toFixed(1)}`;
    if (gulapRouteCache?.key !== key) gulapRouteCache = { key, route: buildGulapRunInRoute(rwy) };
    return gulapRouteCache.route;
  }

  const routeById = (id) => (id === 'ENT_GULAP' ? gulapRouteOf() : null)
    ?? setup.routes.find((r) => r.id === id)
    ?? ctx.ownStraightInById(id)
    ?? ctx.ownOhbRejoinById(id);

  /** The route an aircraft is on now; V6 falls back to the first route if it has gone. */
  const routeOf = (a) => routeById(a.routeId) || setup.routes[0];

  /**
   * The pattern an aircraft flies lap after lap (plan Step 5c Phase 3; review section 1, `patternFor`): its type's
   * route (types.js patternRouteId), Pattern 1 for the CT-156 and every type without its own, PAT_ASTRA for the
   * CT-102B Astra II. Every per-aircraft lookup that was `routeById('PAT1')` reads this, so a CT-156's answer is the
   * same route as before. With `orFirst`, a type that flies Pattern 1 falls back, as those lookups did, to the first
   * pattern when the setup has no PAT1, never to a pattern tied to another type; a type with its own pattern never
   * falls back onto a CT-156's (null when its route is missing: spec 4.19 item 8).
   */
  function patternFor(a, orFirst = false) {
    const id = typeProfile(a?.type).patternRouteId;
    const own = routeById(id);
    if (own || id !== 'PAT1' || !orFirst) return own ?? null;
    return setup.routes.find((r) => r.kind === 'pattern' && !r.type) ?? null;
  }

  /** True for an aircraft whose type flies Pattern 1 (the CT-156 and every type without a pattern of its own). */
  const fliesPattern1 = (a) => typeProfile(a?.type).patternRouteId === 'PAT1';

  /** The Astra's pattern, flown by astra-circuit.js (route.js FLOWN_BUILDERS). */
  const isAstraPattern = (r) => r?.flown === 'ct102b-overhead';

  /** A pattern's window point: Pattern 1's point 12, the Astra pattern's ASTRA_POINT.window from its design (astra-design.js). */
  const windowOf = (pat) => (isAstraPattern(pat) ? astraFor(pat).points[ASTRA_POINT.window] : pat?.points?.[12]);

  /** The Astra pattern's perch today (the perch search's, in today's wind), or where its design starts the search when it is drawn, not flown. */
  const astraPerchOf = (pat) => flownBuildOf(pat, routeOptions())?.perch ?? astraFor(pat).points[ASTRA_POINT.perch] ?? pat.points[ASTRA_POINT.perch];

  /** The Astra pattern's build when it has its lap's points (astra-circuit.js ASTRA_OUTER_POINTS) and was flown, else null. */
  const astraOuterOf = (route) => {
    if (!isAstraPattern(route) || (route.points?.length ?? 0) < ASTRA_OUTER_POINTS) return null;
    const built = flownBuildOf(route, routeOptions());
    return built?.track?.length ? built : null;
  };

  // ── Aircraft ───────────────────────────────────────────────────────────────

  /** The aircraft's state for a move flown from where it is (strips active altitude/speed wander bias so followRoute never double-counts them, TR-225 / TR-254). */
  const stateOf = (a) => ({
    x: a.x, y: a.y, alt: a.alt - (a.altBiasCurrentFt ?? 0),
    kias: ctx.nominalKiasOf(a, 220),
    headingDeg: a.headingDeg ?? RUNWAY_29L_HDG_DEG,
    bankDeg: a.bankDeg ?? 0, rollRateDps: a.rollRateDps ?? 0, rollAccelDps2: a.rollAccelDps2 ?? 0,
    climbFtps: (Number.isFinite(a.climbFtps) ? a.climbFtps : 0) - (a.altBiasCurrentFt ? a.pilot?.appliedAltRateFtps ?? 0 : 0),
  });

  const windNow = () => ({ windFromDeg: setup.windFromDeg ?? 360, windKt: setup.windKt ?? 0 });

  /** Places an Area PFL aircraft with true wind-drifted trackDeg and ground speed before startPflFlight so startJoin sees zero velocity step. */
  function placeAreaPflStart(a, from, env) {
    setFieldTemperature(setup.fieldTempC);
    const tasFtps = ktToFtps(iasToTasKt(from.iasKt, from.alt));
    const hdgRad = degToRad(from.headingDeg);
    const w = windVectorFtps(env.windFromDeg, env.windKt);
    const vx = tasFtps * Math.sin(hdgRad) + w.x;
    const vy = tasFtps * Math.cos(hdgRad) + w.y;
    const gFtps = Math.hypot(vx, vy);
    const trkDeg = gFtps > 1e-6 ? compassDegFromVector(vx, vy) : from.headingDeg;
    const gsKt = Math.max(10, gFtps / KT_TO_FTPS);
    Object.assign(a, {
      x: from.x,
      y: from.y,
      alt: from.alt,
      iasKt: from.iasKt,
      kt: from.iasKt,
      headingDeg: from.headingDeg,
      trackDeg: trkDeg,
      crabDeg: wrapDeg180(from.headingDeg - trkDeg),
      gsKt,
      groundSpeedKt: gsKt,
      bankDeg: 0,
      rollRateDps: 0,
      rollAccelDps2: 0,
      climbFtps: 0,
    });
  }

  /** The aircraft's closed-pattern bank: its own choice, else the setting, else 50°. */
  const closedBankOf = (a) => a.closedPatternBankDeg ?? setup.settings?.closedPatternBankDeg ?? 50;

  /**
   * Sanitizes optional 10 Mile Lake arrival spread (Q5, the owner's ruling): strictly AT OR ABOVE pattern altitude
   * (`altOffsetFt >= 0`, never lower), converging smoothly to the published rejoin line/alt/speed over `settleSec`.
   */
  function sanitizeArrivalSpread(sp) {
    if (!sp || typeof sp !== 'object') return null;
    const crossFt = Number.isFinite(sp.crossFt) ? sp.crossFt : 0;
    const altOffsetFt = Number.isFinite(sp.altOffsetFt) ? Math.max(0, sp.altOffsetFt) : 0;
    const ktOffset = Number.isFinite(sp.ktOffset) ? sp.ktOffset : 0;
    const settleSec = Number.isFinite(sp.settleSec) && sp.settleSec > 0 ? sp.settleSec : 0;
    if (!(settleSec > 0)) return null;
    if (Math.abs(crossFt) < 1 && altOffsetFt < 1 && Math.abs(ktOffset) < 0.5) return null;
    return Object.freeze({ crossFt, altOffsetFt, ktOffset, settleSec });
  }

  /**
   * Puts an aircraft at the start of its route, as V6's `resetAircraftToStarts` does (line 411), and
   * clears `landed` as that does. (V6's Reset button, `reset`, line 239, left `landed` set.)
   */
  function toStart(a) {
    const route = routeById(a.startRouteId) || setup.routes[0];
    if (!route) throw new RangeError(NO_ROUTES);
    a.routeId = route.id;
    a.active = true;
    a.landed = false;
    delete a.joinOffset;
    delete a.ground;
    delete a.taxiOut;
    a.intent = a.intent ?? (route?.landOdds === 1 ? 'full_stop' : 'touch_and_go');
    if (a.alpha) {
      delete a.flown;
      delete a.rejoinRouteId;
      delete a.ownSpeeds;
      delete a.sideStep;
      delete a.spacing;
      delete a.taxi;
      delete a.taxiS;
      delete a.taxiHeldSec;
      a.distFt = 0;
      a.lastLap = -1;
      a.splitTaken = {};
      a.trail = [];
      a.command = null;
      a.engineFailed = false;
      ctx.clearPilotAwareness(a);
      if (a.ooda !== undefined) delete a.ooda;
      if (!annexJRadioActive() && a.radio !== undefined) delete a.radio;
      const slot = holdShortSlotPos(a.alpha.slotIdx ?? 0);
      const plan = buildTaxiOutAlpha(slot.slotIdx);
      const profile = typeProfile(a.type);
      const perf = perfFor(a.type);
      const onGearDeg = perf.pitch?.onGearDeg ?? 2.5;
      const pat = patternFor(a, true) ?? (fliesPattern1(a) ? setup.routes[0] : null);
      a.routeId = pat?.id ?? a.startRouteId;
      a.taxiOut = plan;
      a.ground = {
        stage: 'hold_short',
        slotIdx: slot.slotIdx,
        slotPosFt: slot.slotIdx * HOLD_F2_STEP_FT,
        advancing: false,
        advanceDistFt: 0,
        advanceGsFtps: 0,
        waitStartT: a.startsAt,
        clearedT: null,
        waitRecorded: false,
        luawCounted: false,
        rollTimeSec: 0,
        rollGsFtps: 0,
        rollAlongFt: plan.lineupAlongFt,
        readyCalled: false,
        clearedCalled: false,
        luawCalled: false,
        waitAfterLineUp: false,
        liftoffKias: profile.id === 'CT-102B' ? 70 : 85,
        taxiOutS: 0,
        targetPattern: a.alpha.targetPattern === 'si' ? 'si' : 'ohb',
        targetRouteId: pat?.id ?? a.startRouteId,
      };
      a.x = slot.x;
      a.y = slot.y;
      a.alt = FIELD_ELEV_FT;
      a.iasKt = 0;
      a.gsKt = 0;
      a.headingDeg = slot.headingDeg;
      a.trackDeg = slot.headingDeg;
      a.bankDeg = 0;
      a.rollRateDps = 0;
      a.rollAccelDps2 = 0;
      a.climbFtps = 0;
      a.crabDeg = 0;
      a.pitchDeg = onGearDeg;
      a.pitchRateDps = 0;
      a.phase = 'hold_short';
      a.config = CONFIG.gearTakeOffFlap;
      a.tag = 'hold_short';
      if (a.alpha.targetPattern === 'si') a.patternChoice = 'si';
      ctx.syncPilotOnAircraft(a, pilotBrainActive(), pilotBrainActive() && setup.flyingDeviations ? 1 : 0, pilotBrainActive() && setup.oodaPerception ? 1 : 0);
      return a;
    }
    if (Number.isFinite(a.backFt)) {
      // A start partway along a leg (the owner's ruling: the OHB Rejoin in whole miles back): `backFt` back from the
      // route's last point along the line it flies; startIndex becomes the spot it starts after.
      const lastIndex = route.points.length - 1;
      a.distFt = Math.max(0, pointDistFt(route, lastIndex, routeOptions()) - a.backFt);
      if (astraOuterOf(route)) {
        // The Astra's lap passes its points out of order (astra-circuit.js ASTRA_POINT): the spot is the one it is on.
        a.startIndex = posOnRoute(route, a.distFt, routeOptions()).seg;
      } else {
        let after = 0;
        while (after < lastIndex - 1 && pointDistFt(route, after + 1, routeOptions()) <= a.distFt) after++;
        a.startIndex = after;
      }
    } else {
      a.distFt = pointDistFt(route, Math.min(+a.startIndex || 0, route.points.length - 1), routeOptions());
    }
    a.lastLap = -1;
    a.splitTaken = {};
    a.trail = [];
    a.command = null;
    a.engineFailed = false;
    // Student altitude-hold wander (TR-225, est.): auto-zeroed when a non-ideal Pilot Profile is active (FPO-F15/F16).
    if (!isPilotProfileActive(setup.pilotProfile) && setup.altWanderShare > 0 && setup.altWanderFt > 0) {
      if (rollFor(ctx.seed, `${a.id}:altWander`, 1) < setup.altWanderShare) {
        a.altBiasFt = (rollFor(ctx.seed, `${a.id}:altWanderSign`, 1) < 0.5 ? -1 : 1) * setup.altWanderFt;
        a.altBiasCurrentFt = 0;
      } else {
        delete a.altBiasFt;
        delete a.altBiasCurrentFt;
      }
    } else if (a.altBiasFt !== undefined || a.altBiasCurrentFt !== undefined) {
      delete a.altBiasFt;
      delete a.altBiasCurrentFt;
    }
    if (pilotBrainActive()) {
      const pState = initPilotState(setup.pilotProfile, a.id, setup.pilotOverrides?.[a.id] ?? null);
      if (pState) {
        pState.deviationsOn = setup.flyingDeviations ? 1 : 0;
        a.pilot = pState;
        ctx.hadPilotBrain = true;
      } else {
        delete a.pilot;
      }
    } else if (a.pilot !== undefined) {
      delete a.pilot;
    }
    ctx.clearPilotAwareness(a);
    if (a.ooda !== undefined) delete a.ooda;
    if (!annexJRadioActive() && a.radio !== undefined) delete a.radio;

    // Continuous 3D Cartesian vector state initialization (Slice A & B)
    const p = posOnRoute(route, a.distFt, routeOptions());
    a.x = p.x;
    a.y = p.y;
    a.alt = p.alt ?? a.fallbackAlt;
    a.iasKt = p.kt ?? a.fallbackKt;
    a.headingDeg = p.headingDeg;
    a.bankDeg = 0;
    a.rollRateDps = 0;
    a.rollAccelDps2 = 0;
    const startWp = route.points?.[a.startIndex];
    const isClosedPatternStart = !a.area && route.id === 'PAT1' && (startWp?.tag === 'departure_end' || a.startIndex === 1 || /closed\s*pattern/i.test(startWp?.label || ''));
    if (isClosedPatternStart) {
      a.alt = 2400;
      a.iasKt = 140;
      a.headingDeg = RUNWAY_29L_HDG_DEG;
      a.x = route.points[a.startIndex]?.x ?? DEPARTURE_END_29L.x;
      a.y = route.points[a.startIndex]?.y ?? DEPARTURE_END_29L.y;
      a.closedPatternBankDeg = closedBankOf(a);
      ctx.startClosedPattern(a);
    } else {
      const isBrkPoint = route.id === 'PAT1' && (startWp?.tag === 'break' || a.startIndex === 9 || p.seg === 9 || a.startIndex === 2 || p.seg === 2 || /break/i.test(startWp?.label || ''));
      a.phase = p.phase || (isBrkPoint ? 'break' : 'initial');
      // The Astra's Initial and Break are not on its lap: it flies the overhead from there, then joins the lap's downwind.
      // (Its square leg and 45° leg are on the lap, its one way back since map ticket 21, TR-176.)
      const bySpot = isAstraPattern(route) && !Number.isFinite(a.backFt);
      if (bySpot && (+a.startIndex === ASTRA_POINT.initial || +a.startIndex === ASTRA_POINT.break)) ctx.startAstraOverhead(a, route);
    }
    // A Grob started on its straight-in (the spawner's Astra SI, issue log G-53) flies its own speeds along it, as one joining it does.
    // Computed BEFORE applying arrivalSpread so ownSpeeds stays on the published profile and joinOffset.kt0 is never double-counted.
    if (!fliesPattern1(a) && !a.area) ctx.setOwnSpeeds(a, route, a.distFt);
    // Q5 (the owner's ruling): realistic 10 Mile Lake arrival funnel (±crossFt, +altOffsetFt >= 0, ±ktOffset)
    // smoothly converging onto the published rejoin line, pattern altitude, and speed over settleSec via quintic joinOffset.
    const spread = sanitizeArrivalSpread(a.arrivalSpread);
    if (spread && !isClosedPatternStart && !a.area && !a.flown) {
      const trkDeg = trackAt(route, a.distFt, routeOptions());
      const rad = trkDeg * Math.PI / 180;
      const nx = Math.cos(rad), ny = -Math.sin(rad); // compass right-hand normal (x east, y north)
      const x0 = nx * spread.crossFt, y0 = ny * spread.crossFt;
      const alt0 = Math.max(0, spread.altOffsetFt);
      const baseKt = ownKiasAt(a, route, a.distFt) ?? a.iasKt ?? a.fallbackKt;
      const nextIas = Math.max(60, baseKt + spread.ktOffset);
      const kt0 = nextIas - baseKt;
      a.x += x0;
      a.y += y0;
      a.alt += alt0;
      a.iasKt = nextIas;
      a.joinOffset = { x: x0, y: y0, x0, y0, vx0: 0, vy0: 0, ax0: 0, ay0: 0, alt0, vz0: 0, kt0, t: 0, T: spread.settleSec };
    }
    a.trackDeg = a.headingDeg;
    a.crabDeg = 0;
    a.gsKt = a.iasKt;
    a.tag = startWp?.tag ?? p.tag ?? route.points?.[p.seg]?.tag;
    // An aircraft that starts in the training area with its engine failed: at its radial, distance and height,
    // 125 KIAS heading for the field, then the PFL (Traffic spec 4.5 and 5.2).
    if (a.area) {
      const { spawn: from } = makePflFromArea(a.area.radialDeg, a.area.distNm, a.area.altFt);
      const env = windNow();
      placeAreaPflStart(a, from, env);
      startPflFlight(a, env, { settings: pflSettings(), fromArea: true });
      a.command = 'pfl_current';
      ctx.pflStats.pflStarted++;
    }
    return a;
  }

  /**
   * A new aircraft (V6 `makeAircraft`, line 234), started but not yet flown. Like V6's it notes,
   * once, the height of its start point (2,500 ft if that has none), for a route with no legs.
   */
  function makeAircraft({ id, type, routeId, startIndex, startsAt, intent, area = null, backFt, arrivalSpread = null, alpha = null, formation = null }) {
    const spread = sanitizeArrivalSpread(arrivalSpread);
    return toStart({ id, type, color: TYPE_COLORS[type] || '#fff', fallbackKt: TYPE_FALLBACK_KT[type] ?? 120, fallbackAlt: (routeById(routeId) || setup.routes[0])?.points[startIndex]?.alt || 2500, startRouteId: routeId, startIndex, startsAt, intent, ...(area ? { area: { ...area } } : {}), ...(alpha ? { alpha: { ...alpha } } : {}), ...(Number.isFinite(backFt) ? { backFt } : {}), ...(spread ? { arrivalSpread: spread } : {}), ...(formation ? { formation: { ...formation } } : {}) });
  }

  /** An aircraft from a `setup.aircraft` entry. */
  const aircraftFromSpec = (spec) => makeAircraft({ id: spec.id, type: spec.type, routeId: spec.routeId, startIndex: spec.startIndex, startsAt: spec.startsAtSec, intent: spec.intent, area: spec.area, backFt: spec.backFt, arrivalSpread: spec.arrivalSpread, alpha: spec.alpha, formation: spec.formation });

  /** What an aircraft is before it flies: enough to make it again with `toStart`. */
  const baseOf = (a) => ({ id: a.id, type: a.type, color: a.color, fallbackKt: a.fallbackKt, fallbackAlt: a.fallbackAlt, startRouteId: a.startRouteId, startIndex: a.startIndex, startsAt: a.startsAt, intent: a.intent, ...(a.area ? { area: { ...a.area } } : {}), ...(a.alpha ? { alpha: { ...a.alpha } } : {}), ...(Number.isFinite(a.backFt) ? { backFt: a.backFt } : {}), ...(a.arrivalSpread ? { arrivalSpread: { ...a.arrivalSpread } } : {}), ...(a.formation ? { formation: { ...a.formation } } : {}) });

  const freshFrom = (rec) => toStart({ ...rec, ...(rec.alpha ? { alpha: { ...rec.alpha } } : {}), ...(rec.arrivalSpread ? { arrivalSpread: { ...rec.arrivalSpread } } : {}), ...(rec.formation ? { formation: { ...rec.formation } } : {}) });

  /** A callsign is in use if an aircraft has it now or a spawn still to come (the run was rewound past it) will give it. */
  function inUse(id) {
    if (ctx.aircraft.some((a) => a.id === id)) return true;
    for (let i = nextEvent; i < events.length; i++) if (events[i].kind === 'spawn' && events[i].rec.id === id) return true;
    return false;
  }

  /** V6's `nextCallsign` (line 233): the first A1, A2, … not in use. */
  function nextCallsign() {
    let n = 1;
    while (inUse('A' + n)) n++;
    return 'A' + n;
  }

  /** Where an aircraft is, and the height and speed set there (V6 `acPos` and `acProfile`, lines 243 and 244). */
  const whereIs = (a, route = routeOf(a)) => posOnRoute(route, a.distFt, routeOptions());

  // ── One step ───────────────────────────────────────────────────────────────

  /** The circuit's runway as the pattern draws it: threshold, upwind end and length. */
  function circuitRunway() {
    const pat = setup.routes.find((r) => r.id === 'PAT1');
    const th = pat?.points?.[0], up = pat?.points?.[1];
    if (!th || !up) return null;
    return { th, up, len: Math.hypot(up.x - th.x, up.y - th.y) };
  }

  /**
   * True while an aircraft is lined up with the runway (on final or over it, heading along it, within
   * 2,000 ft of the centreline and 3 NM of the threshold) and short of the upwind end.
   */
  function beforeUpwindEnd(a) {
    const rwy = circuitRunway();
    if (!rwy) return false;
    const ux = (rwy.up.x - rwy.th.x) / rwy.len, uy = (rwy.up.y - rwy.th.y) / rwy.len;
    const { alongFt: along, acrossFt: across } = runwayFrameFt(a.x ?? 0, a.y ?? 0, rwy.th, ux, uy);
    const rwyTrack = (Math.atan2(ux, uy) * 180 / Math.PI + 360) % 360;
    const off = Math.abs((((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack) % 360 + 540) % 360 - 180);
    return linedUp(across, off, { maxAcrossFt: 2000, maxOffDeg: 60 }) && along > -3 * FT_PER_NM && along < rwy.len;
  }

  /**
   * The inner downwind of Pattern 1 as built today: where the break rolls out and the perch, from the
   * built circuit (they move with the wind), or the route's own Break exit and Perch points.
   */
  function innerDownwind(pat) {
    const built = routePath(pat, routeOptions()).points;
    const rollout = built.find((p) => p.tag === 'break_rollout') ?? pat.points[10];
    const perch = built.find((p) => p.tag === 'perch') ?? pat.points[11];
    return rollout && perch ? { rollout, perch } : null;
  }

  /** Frozen tag writer (BUG-04, BUG-30): never mutates spacing.deconflict in place, keeping rewind snapshots exact. */
  function setDeconflictTag(a, rec) {
    const withId = rec.with ?? null;
    const label = rec.label ?? deconflictLabel(rec.move, rec.layer, withId, rec.rule ?? null);
    groupOf(a, 'spacing').deconflict = Object.freeze({ ...rec, with: withId, label });
  }

  function clearDeconflictTag(a) {
    if (a.spacing?.deconflict) delete a.spacing.deconflict;
  }

  /**
   * One step of the sim, in this order (refactor step 4: the order is read here, in one place):
   *  1. every half second (DECONFLICT.decideEverySteps), HALF_SECOND_TICKS: the SI pattern, Randomize, the
   *     deconfliction, the runway-busy go-around;
   *  2. each aircraft in turn, aircraftTick: taxi, or its path, end a flown path, the route's decisions and
   *     end, a closed pattern waiting for the upwind end;
   *  3. collisions (collisionTick), from where each aircraft was before the step;
   *  4. a snapshot every so often (remember).
   */
  const HALF_SECOND_TICKS = [
    () => ctx.pilotBrainTick(),
    () => ctx.pilotOodaAndRadioTick(),
    () => ctx.annexJRadioTick(),
    () => ctx.processHoldShortAlphaTick(),
    () => ctx.siPatternTick(),
    () => { if (setup.randomize) ctx.randomizeTick(); },
    () => { if (setup.deconflict) ctx.deconflictTick(); },
    () => ctx.runwayBusyTick(),
  ];

  const _beforeBuf = { count: 0, ac: [], x: [], y: [], alt: [] };

  function stepOnce() {
    if (headless) {
      if (temperatureKey() !== ctx.expectedTempDevC) setFieldTemperature(setup.fieldTempC);
    } else {
      setFieldTemperature(setup.fieldTempC); // set each step, so two sims in one page each fly their own day
      placeStraightInDescent(setup.routes);
      placeAstraPoints(setup.routes); // kept with the Grob's design, as the straight-in's point is kept with the day
    }
    replanActivePfls({ clearHistory: !headless });
    ctx.t += STEP_SEC; // added up one step at a time, as V6 does, so the clock is V6's to the last digit
    ctx.steps++;
    const opt = routeOptions();
    const wind = windNow();
    const curProfile = setup.pilotProfile;
    const curDev = Boolean(setup.flyingDeviations);
    const curOoda = Boolean(setup.oodaPerception);
    const curAnnexJ = annexJRadioActive();
    const curVhfQueue = vhfQueueActive();
    const curOverrides = Boolean(setup.pilotOverrides);
    if (curProfile !== lastSyncProfile || curDev !== lastSyncDev || curOoda !== lastSyncOoda || curAnnexJ !== lastSyncAnnexJ || curVhfQueue !== lastSyncVhfQueue || curOverrides || lastHadOverrides) {
      if (pilotBrainActive() || ctx.hadPilotBrain) ctx.syncPilotBrainState();
      ctx.syncAnnexJRadioState();
      lastSyncProfile = curProfile;
      lastSyncDev = curDev;
      lastSyncOoda = curOoda;
      lastSyncAnnexJ = curAnnexJ;
      lastSyncVhfQueue = curVhfQueue;
      lastHadOverrides = curOverrides;
    }
    if (curAnnexJ || ctx.radioQueue.length > 0) ctx.drainRadioQueue();
    if (ctx.steps % DECONFLICT.decideEverySteps === 0) for (const tick of HALF_SECOND_TICKS) tick();
    ctx.updateAlphaQueueSlots();
    const before = positionsNow();
    let preStepLeadMap = null;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (!a.active || ctx.t < a.startsAt) continue;
      const f = a.formation;
      if (!f || f.role !== 'lead') continue;
      if (!(f.coupled || f.phase === 'rejoining' || f.phase === 'station_change')) continue;
      if (!preStepLeadMap) preStepLeadMap = new Map();
      if (a.formPhys?.leadSt) {
        preStepLeadMap.set(a.id, {
          preSt: a.formPhys.leadSt,
          preShift: { x: a.formPhys.windShift?.x ?? 0, y: a.formPhys.windShift?.y ?? 0 },
        });
      } else {
        preStepLeadMap.set(a.id, {
          prePose: {
            x: a.x, y: a.y, alt: a.alt, iasKt: a.iasKt, gsKt: a.gsKt,
            headingDeg: a.headingDeg, trackDeg: a.trackDeg, bankDeg: a.bankDeg,
            rollRateDps: a.rollRateDps, climbFtps: a.climbFtps,
          },
        });
      }
    }
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (isCoupledWingman(a) || a.formation?.pendingPullUp || a.formPhys?.kind === 'rejoin_lead' || a.formPhys?.kind === 'coupled_climb_lead' || a.formPhys?.kind === 'rejoin_wing' || ctx.isCoupledLeadPhysicsActive(a)) continue;
      aircraftTick(a, wind, opt);
    }
    ctx.formationAfterStepTick(wind, preStepLeadMap);
    ctx.collisionTick(before);
    ctx.stackedTick();
    if (!headless && ctx.steps % every === 0 && !history.has(ctx.steps)) remember();
  }

  /** Where each flying aircraft is, for the collision check after the step. */
  function positionsNow() {
    let c = 0;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (a.active && !a.landed && a.ground?.stage !== 'hold_short' && ctx.t >= a.startsAt && Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.alt)) {
        _beforeBuf.ac[c] = a;
        _beforeBuf.x[c] = a.x;
        _beforeBuf.y[c] = a.y;
        _beforeBuf.alt[c] = a.alt;
        c++;
      }
    }
    _beforeBuf.count = c;
    return _beforeBuf;
  }

  /** Holds a second area PFL safely outside 5 DME on a smooth level orbit while awaiting Tower release (WFO:S2.403 para 1a, TR-264). */
  function stepDelayedPflOrbit(a, wind) {
    const rwy = circuitRunway();
    const th = rwy?.th ?? THRESHOLD_29L;
    const altFt = Math.max(THRESHOLD_DATA_ELEV_FT + 1000, a.alt ?? 5000);
    const iasKt = a.iasKt ?? 125;
    const tasKt = iasToTasKt(iasKt, altFt);
    const tasFtps = ktToFtps(tasKt);
    const dmeNm = dmeFromThresholdNm(a.x, a.y);
    const outbDeg = wrapDeg360(compassDegFromVector(a.x - th.x, a.y - th.y));
    const curHdg = a.headingDeg ?? outbDeg;
    const diffOut = wrapDeg180(outbDeg - curHdg);
    const bankTarget = dmeNm < 5.5
      ? (Math.abs(diffOut) <= 12 ? 0 : Math.sign(diffOut || 1) * 30)
      : 30;
    const maxBankStep = 45 * STEP_SEC;
    const bankDeg = (a.bankDeg ?? 0) + Math.max(-maxBankStep, Math.min(maxBankStep, bankTarget - (a.bankDeg ?? 0)));
    const turnRadSec = turnRateFromBankRadPerSec(tasFtps, bankDeg);
    const nextHdg = wrapDeg360(curHdg + (turnRadSec * 180 / Math.PI) * STEP_SEC);
    const hdgRad = degToRad(nextHdg);
    const wv = windVectorFtps(wind.windFromDeg ?? 360, wind.windKt ?? 0);
    const vx = tasFtps * Math.sin(hdgRad) + wv.x;
    const vy = tasFtps * Math.cos(hdgRad) + wv.y;
    a.x += vx * STEP_SEC;
    a.y += vy * STEP_SEC;
    a.alt = altFt;
    a.iasKt = iasKt;
    a.tasKt = tasKt;
    a.headingDeg = nextHdg;
    a.bankDeg = bankDeg;
    const gsFtps = Math.hypot(vx, vy);
    a.trackDeg = gsFtps > 1 ? compassDegFromVector(vx, vy) : nextHdg;
    a.gsKt = ftpsToKt(gsFtps);
    a.groundSpeedKt = a.gsKt;
    a.crabDeg = wrapDeg180(nextHdg - a.trackDeg);
    a.climbFtps = 0;
  }

  /** One aircraft's step: taxi, or its path; then the end of a flown path, the route's decisions and end. */
  function aircraftTick(a, wind, opt) {
    if (!a.active || ctx.t < a.startsAt) return;
    if (a.ground) {
      ctx.groundTick(a, wind, opt);
      recordTrail(a);
      return;
    }
    if (a.taxi) {
      ctx.taxiTick(a);
      recordTrail(a);
      return;
    }
    if (a.radio?.pflDelayed && !a.pfl?.done && vhfQueueActive() && setup.proceduresOnly !== true) {
      stepDelayedPflOrbit(a, wind);
      recordTrail(a);
      return;
    }
    const route = routeOf(a);
    const beforeDist = a.distFt;
    const hadFlown = Boolean(a.flown);
    const sideStepping = Boolean(a.sideStep);
    const prevPhase = a.phase;
    if (!a.landed && !a.taxi && a.formation?.role === 'lead' && a.formation.appliedLeadLatFt) {
      const rwyLat = circuitRunway();
      if (rwyLat) {
        const uxLat = (rwyLat.up.x - rwyLat.th.x) / rwyLat.len;
        const uyLat = (rwyLat.up.y - rwyLat.th.y) / rwyLat.len;
        a.x -= uyLat * a.formation.appliedLeadLatFt;
        a.y += uxLat * a.formation.appliedLeadLatFt;
      }
      a.formation.prevAppliedLeadLatFt = a.formation.appliedLeadLatFt;
      a.formation.appliedLeadLatFt = 0;
    } else if (a.formation?.role === 'lead' && (a.landed || a.taxi) && a.formation.prevAppliedLeadLatFt) {
      a.formation.prevAppliedLeadLatFt = 0;
    }
    const prevClimbFtps = Number.isFinite(a.climbFtps) ? a.climbFtps : null;
    tickAircraft(a, STEP_SEC, wind, route, opt);
    // Cockpit G-meter feed (TR-284): combine turn load factor and vertical pull G without altering path-follower a.g.
    const bankG = gFromBankDeg(a.bankDeg ?? 0);
    if (prevClimbFtps !== null && Number.isFinite(a.climbFtps) && !a.taxi && !a.ground && !a.landed) {
      const cosBank = Math.max(0.25, Math.cos(degToRad(a.bankDeg ?? 0)));
      const vertG = (a.climbFtps - prevClimbFtps) / (STEP_SEC * G_FTPS2);
      const instG = Math.max(-1.5, Math.min(7.0, bankG + vertG / cosBank));
      a.loadG = Number.isFinite(a.loadG) ? a.loadG + 0.4 * (instG - a.loadG) : instG;
    } else {
      a.loadG = (a.taxi || a.ground || a.landed) ? 1 : bankG;
    }
    if (a.pilot?.spacingDrawn && (a.phase === 'break' || (a.phase === 'downwind' && prevPhase !== 'downwind'))) {
      clearSpacingPassDraws(a.pilot);
    }
    if (a.pilot && (a.phase === 'climb' || a.phase === 'climb_out' || a.phase === 'crosswind' || a.phase === 'outer_downwind'
      || a.phase === 'go_around' || a.phase === 'breakout' || a.phase === 'closed_pattern' || a.phase === 'touch_and_go')) {
      advancePilotLap(a.pilot);
    }
    // A PFL's bank away has ended, its height charged: re-plan the glide from where it really is (TR-55).
    if (sideStepping && !a.sideStep && flownOf(a, 'pfl') && !a.pfl?.done) resumePflFlight(a, wind, pflSettings());
    ctx.flownEnded(a);
    // BUG-11: if a flown path ended on this step, goAroundEnded/pflEnded already transitioned a.routeId and started a join;
    // never evaluate checkDecisions/handleRouteEnd against the stale pre-step `route` (prevents 35,187-ft breakout teleport).
    if (route && !hadFlown && !a.flown && !a.pfl?.endedThisStep) {
      const len = routeLengthFt(route, opt);
      if (route.kind === 'pattern' && a.distFt >= beforeDist) {
        ctx.checkDecisions(a, beforeDist, a.distFt);
      }
      if (a.active && len && a.distFt >= len && !isClosedRoute(route)) {
        ctx.handleRouteEnd(a, a.distFt - len);
      } else if (a.active) {
        ctx.joinWhenAligned(a, route, opt);
      }
    }

    // A closed pattern asked for short of the upwind end pulls up once past it (TR-R33, or High Key per TR-261),
    // routed through Catch A Tower HITL gate when Annex J radio is active (TR-263). Also steps GULAP Closed extendUpwind.
    if (a.active && a.landing?.pendingClosed && (!beforeUpwindEnd(a) || a.flown?.extendUpwind)) {
      const toHighKey = Boolean(a.landing.pendingClosedToHighKey);
      if (annexJRadioActive()) {
        const cleared = ctx.processClosedPatternGate(a, { toHighKey });
        if (!cleared && a.landing?.closedExtending && a.phase === 'crosswind' && !a.flown?.extendUpwind) {
          ctx.startClosedExtendUpwind(a);
        }
      } else if (toHighKey) {
        ctx.startHighKeyClimb(a);
      } else {
        ctx.startClosedPattern(a);
      }
    }

    if (a.pfl) delete a.pfl.endedThisStep;
    recordTrail(a);
  }

  /** A trail point every TRAIL_EVERY_STEPS steps, the oldest dropped past TRAIL_POINTS. */
  function recordTrail(a) {
    if (headless || ctx.steps % TRAIL_EVERY_STEPS !== 0) return;
    a.trail.push({ x: a.x, y: a.y });
    if (a.trail.length > TRAIL_POINTS) a.trail.shift();
  }

  // ── Timed events ───────────────────────────────────────────────────────────

  function applyEvent(ev) {
    if (ev.kind === 'spawn') {
      const ac = freshFrom(ev.rec);
      ctx.aircraft.push(ac);
      if (isCoupledWingman(ac)) ctx.snapWingToLeadIfReady(ac);
    } else {
      for (let k = 0; k < ev.ids.length; k++) {
        const remAc = ctx.aircraft.find((a) => a.id === ev.ids[k]);
        if (remAc?.formation?.coupled) {
          const partner = ctx.formationPartner(remAc);
          if (partner && isCoupledWingman(partner)) ctx.handOffOrphanWingman(partner, remAc);
          else ctx.decoupleFormation(remAc, { splitAtT: ctx.t });
        }
      }
      ctx.aircraft = ctx.aircraft.filter((a) => !ev.ids.includes(a.id));
    }
  }

  /** Applies the events that belong at this step (after the step's own snapshot, which is taken before them). */
  function applyDue() {
    while (nextEvent < events.length && events[nextEvent].step <= ctx.steps) applyEvent(events[nextEvent++]);
  }

  /** One step, then whatever was done at the end of it. */
  function advance() {
    stepOnce();
    applyDue();
  }

  /** An edit made now, at this step: the snapshots up to here stay, the later ones no longer say what the run was. */
  function happen(ev) {
    if (headless) { applyEvent(ev); return; }
    events.splice(nextEvent, 0, { step: ctx.steps, ...ev });
    for (const step of history.keys()) if (step > ctx.steps) history.delete(step);
    applyDue();
  }

  /** The aircraft the run has once every event has happened, unflown (what Reset and a saved profile keep). */
  function rosterAtEnd() {
    let list = base.map((rec) => ({ ...rec, ...(rec.arrivalSpread ? { arrivalSpread: { ...rec.arrivalSpread } } : {}) }));
    for (const ev of events) {
      if (ev.kind === 'spawn') list.push({ ...ev.rec, ...(ev.rec.arrivalSpread ? { arrivalSpread: { ...ev.rec.arrivalSpread } } : {}) });
      else list = list.filter((rec) => !ev.ids.includes(rec.id));
    }
    return list;
  }

  // ── Snapshots ──────────────────────────────────────────────────────────────

  /** Fresh copies of an aircraft's in-place objects (GROUPS), so a snapshot and the live run never share one. */
  const copyGroups = (rec) => Object.fromEntries(GROUPS.filter((g) => rec[g]).map((g) => [g, { ...rec[g] }]));

  /** Everything a later step depends on. The trail is kept flat (x, y, x, y, ...): it is up to 240 points an aircraft. */
  function takeSnapshot() {
    const keepRadio = anyRadioActive() || ctx.radio.callCount > 0 || ctx.radio.steppedOnCount > 0 || ctx.commsLog.length > 0 || ctx.radioQueue.length > 0;
    const keepPilotStats = pilotBrainActive() || ctx.pilotStats.altErrSamples > 0 || ctx.pilotStats.perchSpreadCount > 0 || ctx.pilotStats.unstableGoArounds > 0;
    const keepPflStats = ctx.pflStats.pflStarted > 0 || ctx.pflStats.pflLanded > 0 || ctx.pflStats.pflGoAround > 0 || ctx.pflStats.pflEjected > 0;
    const keepGroundStats = ctx.groundStats.groundDepartureCount > 0 || ctx.groundStats.holdShortWaitSamples > 0 || ctx.groundStats.lineUpWaitCount > 0;
    const keepFormationStats = ctx.formationStats.formationPairCount > 0;
    return {
      t: ctx.t, steps: ctx.steps, dice: ctx.dice.getState(),
      aircraft: ctx.aircraft.map((a) => {
        const { trail, splitTaken, formPhys, ...rest } = a;
        const flat = new Float64Array(trail.length * 2);
        trail.forEach((p, i) => { flat[2 * i] = p.x; flat[2 * i + 1] = p.y; });
        return {
          ...rest,
          ...copyGroups(rest),
          ...(formPhys ? { formPhys: cloneFormPhys(formPhys) } : {}),
          splitTaken: { ...splitTaken },
          trail: flat,
        };
      }),
      // The stacked crossings so far (each event frozen, so shared) and the episodes open now (copied).
      stacked: { log: ctx.stackedLog.slice(), open: [...ctx.stackedOpen].map(([key, ep]) => [key, { ...ep }]) },
      tally: { ...ctx.tally }, // the running count so far (TR-185)
      ...(keepRadio ? {
        radioState: {
          radio: { ...ctx.radio },
          towerPairLastT: { ...ctx.towerPairLastT },
          commsLog: ctx.commsLog.slice(),
          ...(ctx.radioQueue.length ? { radioQueue: ctx.radioQueue.map((q) => ({ ...q })) } : {}),
        },
      } : {}),
      ...(keepPilotStats ? { pilotStatsState: { ...ctx.pilotStats } } : {}),
      ...(keepPflStats ? { pflStatsState: { ...ctx.pflStats } } : {}),
      ...(keepGroundStats ? { groundStatsState: { ...ctx.groundStats } } : {}),
      ...(keepFormationStats ? { formationStatsState: { ...ctx.formationStats } } : {}),
    };
  }

  function putBack(snap) {
    ctx.t = snap.t;
    ctx.steps = snap.steps;
    nextEvent = events.findIndex((ev) => ev.step >= ctx.steps);
    if (nextEvent < 0) nextEvent = events.length;
    ctx.dice.setState(snap.dice);
    ctx.aircraft = snap.aircraft.map(({ trail, splitTaken, formPhys, ...rest }) => ({
      ...rest,
      ...copyGroups(rest),
      ...(formPhys ? { formPhys: cloneFormPhys(formPhys) } : {}),
      splitTaken: { ...splitTaken },
      trail: Array.from({ length: trail.length / 2 }, (_, i) => ({ x: trail[2 * i], y: trail[2 * i + 1] })),
    }));
    ctx.stackedLog = (snap.stacked?.log ?? []).map((ev) => Object.freeze({ ...ev }));
    ctx.stackedOpen = new Map((snap.stacked?.open ?? []).map(([key, ep]) => [key, { ...ep }]));
    ctx.tally = { ...NO_TALLY, ...snap.tally };
    if (snap.radioState) {
      ctx.radio = { ...NO_RADIO, ...snap.radioState.radio };
      ctx.towerPairLastT = { ...snap.radioState.towerPairLastT };
      ctx.commsLog = (snap.radioState.commsLog ?? []).slice();
      ctx.radioQueue = (snap.radioState.radioQueue ?? []).map((q) => ({ ...q }));
    } else {
      ctx.radio = { ...NO_RADIO };
      ctx.towerPairLastT = {};
      ctx.commsLog = [];
      ctx.radioQueue = [];
    }
    ctx.pilotStats = snap.pilotStatsState ? { ...NO_PILOT_STATS, ...snap.pilotStatsState } : { ...NO_PILOT_STATS };
    ctx.pflStats = snap.pflStatsState ? { ...NO_PFL_STATS, ...snap.pflStatsState } : { ...NO_PFL_STATS };
    ctx.groundStats = snap.groundStatsState ? { ...NO_GROUND_STATS, ...snap.groundStatsState } : { ...NO_GROUND_STATS };
    ctx.formationStats = snap.formationStatsState ? { ...NO_FORMATION_STATS, ...snap.formationStatsState } : { ...NO_FORMATION_STATS };
    ctx.hadPilotBrain = ctx.aircraft.some((a) => Boolean(a.pilot || a.seenFirst || a.seenLast || a.visSince)) || Boolean(snap.radioState) || Boolean(snap.pilotStatsState);
    lastSyncProfile = undefined;
    lastSyncDev = false;
    lastSyncOoda = Boolean(snap.radioState);
    lastSyncAnnexJ = Boolean(snap.radioState && ctx.aircraft.some((a) => Boolean(a.radio)));
    lastSyncVhfQueue = vhfQueueActive();
    lastHadOverrides = false;
  }

  /** Keeps a snapshot of this moment, and thins the history out if it has grown past its limit. */
  function remember() {
    if (headless) return;
    history.set(ctx.steps, takeSnapshot());
    if (history.size <= maxSnapshots) return;
    every *= 2;
    for (const step of history.keys()) if (step % every !== 0) history.delete(step);
  }

  /** The run's beginning again from `base`: every aircraft at its start, the dice from the seed. */
  function fromBase() {
    ctx.t = 0;
    ctx.steps = 0;
    ctx.dice = createDice(ctx.seed);
    ctx.expectedTempDevC = Number.isFinite(setup.fieldTempC) ? setup.fieldTempC - STANDARD_FIELD_TEMP_C : 0;
    setFieldTemperature(setup.fieldTempC);
    syncPflEnv();
    ctx.hadPilotBrain = pilotBrainActive();
    lastSyncProfile = undefined;
    lastSyncDev = false;
    lastSyncOoda = false;
    lastSyncAnnexJ = false;
    lastSyncVhfQueue = false;
    lastHadOverrides = false;
    ctx.radio = { ...NO_RADIO };
    ctx.towerPairLastT = {};
    ctx.commsLog = [];
    ctx.radioQueue = [];
    ctx.pilotStats = { ...NO_PILOT_STATS };
    ctx.pflStats = { ...NO_PFL_STATS };
    ctx.groundStats = { ...NO_GROUND_STATS };
    ctx.formationStats = { ...NO_FORMATION_STATS };
    ctx.aircraft = base.map(freshFrom);
    ctx.snapAllCoupledWingmen();
    nextEvent = 0;
    ctx.stackedLog = [];
    ctx.stackedOpen = new Map();
    ctx.tally = { ...NO_TALLY };
    if (hotSpotLog) hotSpotLog.reset();
    // A replay from 0 is the run as the setup is now: any snapshot kept from before (or from flying on live after the edit) says something else.
    history.clear();
    every = SNAPSHOT_EVERY_STEPS;
    remember();
    applyDue();
  }

  /** Reset and rebuild: a new run from 0 with `list` as its aircraft, no events and a fresh history. */
  function startOver(list) {
    job = null;
    base = list.map((rec) => ({ ...rec }));
    events = [];
    history.clear();
    every = SNAPSHOT_EVERY_STEPS;
    fromBase();
  }

  /** A route, point or option was edited: the snapshots no longer say what the run was. (Spawns and removals don't come here: they are timed events.) */
  function forgetHistory() {
    history.clear();
    every = SNAPSHOT_EVERY_STEPS;
    if (job) {
      job.stale = true; // a replay half done was flown on the old setup
      syncPflEnv();
    } else {
      replanActivePfls();
    }
  }

  /** Goes back to the nearest snapshot at or before `wanted`, or to the run's beginning when there is none. */
  function restoreNearest(wanted) {
    let best = -1;
    for (const step of history.keys()) if (step <= wanted && step > best) best = step;
    if (best >= 0) {
      putBack(history.get(best));
      applyDue();
    } else fromBase();
  }

  /** Flies on, or goes back, to a step (a whole number of steps from 0). */
  function goToStep(wanted) {
    if (!Number.isInteger(wanted)) throw new RangeError(`seekSteps needs a whole number of steps, not ${wanted}`);
    wanted = Math.max(0, wanted);
    if (Math.abs(wanted - ctx.steps) > MOST_STEPS_AT_ONCE) throw new RangeError(`going to step ${wanted} is too far`);
    const stale = job?.stale;
    job = null;
    if (stale) fromBase();
    else if (wanted < ctx.steps) restoreNearest(wanted);
    while (ctx.steps < wanted) advance();
    return ctx.t;
  }

  /** Like `goToStep`, but takes at most `most` steps and says whether it has arrived; asked again for the same step, it carries on. */
  function goToStepSlice(wanted, most) {
    if (!Number.isInteger(wanted)) throw new RangeError(`seekStepsSlice needs a whole number of steps, not ${wanted}`);
    if (!Number.isInteger(most) || most < 1) throw new RangeError(`seekStepsSlice needs a whole number of steps to take, not ${most}`);
    wanted = Math.max(0, wanted);
    if (!job || job.target !== wanted) {
      if (Math.abs(wanted - ctx.steps) > MOST_STEPS_AT_ONCE) throw new RangeError(`going to step ${wanted} is too far`);
      job = { target: wanted, stale: job?.stale ?? false };
    }
    if (job.stale) {
      job.stale = false;
      fromBase();
    } else if (wanted < ctx.steps) restoreNearest(wanted);
    for (let n = 0; n < most && ctx.steps < wanted; n++) advance();
    if (ctx.steps === wanted) job = null;
    return ctx.steps === wanted;
  }

  /** Finishes a replay that was left between slices, so an edit is made at the moment it was going to. */
  function settle() {
    if (job) goToStep(job.target);
  }

  // ── What the screen asks ───────────────────────────────────────────────────

  function statusOf(a) {
    if (!a.active) {
      if (a.status === 'crashed') return 'crashed';
      if (a.status === 'ejected') return 'ejected';
      return a.landed ? 'landed' : 'done';
    }
    return ctx.t < a.startsAt ? 'waiting' : 'flying';
  }

  /** Any two aircraft that are flying and inside the red or caution limits (V6 `conflicts`, line 459). */
  function findConflicts(flying) {
    const limits = setup.conflictLimits ?? DEFAULT_CONFLICT_LIMITS;
    const out = [];
    for (let i = 0; i < flying.length; i++) {
      for (let j = i + 1; j < flying.length; j++) {
        if (isFormationProtectedPair(flying[i], flying[j], ctx.t)) continue;
        const vertFt = Math.abs(flying[i].alt - flying[j].alt);
        // Too far apart in height for either limit: no need to work out the distance (same answer as V6's).
        if (vertFt >= limits.vertFt && vertFt >= limits.cautionVertFt) continue;
        const latFt = Math.hypot(flying[i].x - flying[j].x, flying[i].y - flying[j].y);
        const conflict = latFt < limits.latFt && vertFt < limits.vertFt;
        const caution = latFt < limits.cautionLatFt && vertFt < limits.cautionVertFt;
        if (conflict || caution) out.push({ a: flying[i].id, b: flying[j].id, latFt, vertFt, level: conflict ? 'conflict' : 'caution' });
      }
    }
    return out;
  }

  Object.assign(
    ctx,
    {
      routeOptions, pilotBrainActive, oodaPerceptionActive, vhfQueueActive, annexJRadioActive, anyRadioActive, pilotSeedOf, legacyBlindSpotOn, pflSettings, routeById, routeOf, patternFor, fliesPattern1, isAstraPattern, windowOf, astraPerchOf, astraOuterOf, stateOf, windNow, closedBankOf, whereIs, circuitRunway, beforeUpwindEnd, innerDownwind, setDeconflictTag, clearDeconflictTag, recordLanding, recordTrail, settle, inUse, nextCallsign, baseOf, makeAircraft, happen,
    },
    createSimRadio(ctx),
    createSimFormation(ctx),
    createSimTower(ctx),
    createSimManoeuvres(ctx),
    createSimSpacing(ctx),
  );

  const sim = {
    /** Sim time in seconds; always a whole number of steps. */
    get t() { return ctx.t; },
    get seed() { return ctx.seed; },
    /** How many whole steps the run has taken (t is these added up). */
    get steps() { return ctx.steps; },
    setup,

    /** Flies on in whole steps of 0.05 s up to `tSec` (not past it) and returns how many it took. To go back, use `seek`. */
    stepTo(tSec) {
      settle();
      if (!Number.isFinite(tSec)) throw new RangeError(`stepTo needs a time in seconds, not ${tSec}`);
      const wanted = Math.floor(tSec / STEP_SEC + 1e-9);
      if (wanted - ctx.steps > MOST_STEPS_AT_ONCE) throw new RangeError(`stepTo ${tSec} s is too far ahead`);
      let taken = 0;
      while (ctx.steps < wanted) { advance(); taken++; }
      return taken;
    },

    /**
     * Goes to the moment `tSec`, forward or back (not before 0): the nearest snapshot before it, then whole steps on.
     * The run there is exactly the one the forward run had, dice and trails included. Returns the sim time.
     */
    seek(tSec) {
      if (!Number.isFinite(tSec)) throw new RangeError(`seek needs a time in seconds, not ${tSec}`);
      return goToStep(Math.floor(tSec / STEP_SEC + 1e-9));
    },

    /** Like `seek`, but by a whole number of steps from 0, which is exact at any length of run (a time in seconds is added up from steps, so it can be a hair under). */
    seekSteps: goToStep,

    /**
     * `seekSteps(n)` in slices: flies at most `most` steps toward step `n` (from the nearest snapshot before it, when
     * going back) and returns true once it is there. The screen calls it once a frame while it says "Replaying…", so
     * the first step back after an edit (a replay from 0, seconds at 30 aircraft and an hour) doesn't freeze the page.
     * Until it returns true the run is part way (`t`, `state()` say where); an edit made then (a spawn, a removal) first
     * finishes the replay, and a route edit starts it again from 0.
     */
    seekStepsSlice: goToStepSlice,

    /** Where the run is, to keep and `restore` later: the aircraft, the time and the dice. Read only. */
    snapshot: takeSnapshot,

    /** Puts the run back to a `snapshot` of a sim made from this setup and seed. The history starts again from there. */
    restore(snap) {
      if (!snap || !Array.isArray(snap.aircraft) || !Number.isInteger(snap.steps) || !Number.isFinite(snap.t)) throw new TypeError('restore needs a snapshot from sim.snapshot()');
      job = null;
      events = [];
      putBack(snap);
      base = ctx.aircraft.map(baseOf);
      syncPflEnv();
      forgetHistory();
      remember();
    },

    /**
     * How many steps `seekSteps(n)` would fly: the steps ahead, or from the nearest snapshot before `n` (all of
     * them from 0 once an edit has made the snapshots stale). The screen says "Replaying…" before a long one.
     */
    replayCost(n) {
      const wanted = Math.max(0, n);
      if (wanted >= ctx.steps) return wanted - ctx.steps;
      let best = 0;
      for (const step of history.keys()) if (step <= wanted && step > best) best = step;
      return wanted - best;
    },

    /** How many snapshots the run holds now (about one every 10 s of sim time). */
    historySize: () => history.size,

    /** Tells the run that the setup was edited (a point, a link, an option): going back then flies the edited setup from 0. */
    forgetHistory,

    /** Back to 0 s, every aircraft (spawned ones too) at its start, the dice from the seed again. */
    reset() {
      startOver(rosterAtEnd());
    },

    /**
     * Starts again from `setup.aircraft` (a profile was loaded, or its aircraft changed), at 0 s, with
     * the dice from `seed` (default: the one it has).
     */
    rebuild({ seed: next = ctx.seed } = {}) {
      if (!Number.isFinite(next)) throw new RangeError(`the seed must be a number, not ${next}`);
      ctx.seed = next;
      startOver((setup.aircraft ?? []).map((spec) => baseOf(aircraftFromSpec(spec))));
    },

    /**
     * Adds an aircraft. `type` is a V6 type name (default CT-156), `routeId` a route (default the first),
     * `startPoint` counts from 1 as on screen (default 1; past the last point it is the last), `delaySec`
     * is from now (default 0). Returns its callsign. `id` picks the callsign. `backFt`, when given, starts it that
     * far back from the route's last point along the line instead of at a start point (the OHB Rejoin's miles back).
     * `arrivalSpread`, when given (Q5), applies a smooth convergence funnel ({ crossFt, altOffsetFt >= 0, ktOffset, settleSec }).
     * @param {{ type?: string, routeId?: string, startPoint?: number, delaySec?: number, id?: string, intent?: string, backFt?: number, arrivalSpread?: { crossFt?: number, altOffsetFt?: number, ktOffset?: number, settleSec?: number } }} [spec]
     */
    spawn({ type: askedType, routeId, startPoint = 1, delaySec = 0, id, intent, backFt, arrivalSpread } = {}) {
      settle();
      const route = routeId === undefined ? setup.routes[0] : routeById(routeId);
      if (!route && !setup.routes.length) throw new RangeError(NO_ROUTES);
      if (!route) throw new RangeError(`unknown route ${routeId}`);
      // A route tied to a type (the Astra pattern, spec 4.19 item 6) is flown by that type only, and it is the type
      // when none is asked for; any other route, the CT-156 unless asked.
      const type = askedType ?? route.type ?? 'CT-156';
      if (!TYPE_COLORS[type]) throw new RangeError(`unknown aircraft type ${type}`);
      if (route.type && typeProfile(type).id !== route.type) throw new RangeError(`${route.name} is flown by the ${route.type} only, not a ${type}`);
      if (!Number.isInteger(startPoint) || startPoint < 1) throw new RangeError(`the start point counts from 1, not ${startPoint}`);
      if (!Number.isFinite(delaySec)) throw new RangeError(`the delay must be a number of seconds, not ${delaySec}`);
      if (backFt !== undefined && !(Number.isFinite(backFt) && backFt >= 0)) throw new RangeError(`the distance back must be a number of feet from 0, not ${backFt}`);
      if (id !== undefined && inUse(id)) throw new RangeError(`callsign ${id} is in use`);
      const spread = sanitizeArrivalSpread(arrivalSpread);
      const rec = baseOf(makeAircraft({ id: id ?? nextCallsign(), type, routeId: route.id, startIndex: startPoint - 1, startsAt: ctx.t + delaySec, intent, backFt, arrivalSpread: spread }));
      happen({ kind: 'spawn', rec });
      return rec.id;
    },

    /**
     * A new aircraft already in an engine-out glide at a point in the training area (Phase 2.5):
     * `radialDeg` °T and `distNm` NM from the field, `altFt` MSL, at 125 KIAS heading back toward the field,
     * then the PFL command flies its glide (Traffic spec 4.5). Returns its callsign.
     * @param {{ type?: string, radialDeg?: number, distNm?: number, altFt?: number, id?: string, intent?: string }} [spec]
     */
    spawnPflFromArea({ type = 'CT-156', radialDeg = 180, distNm = 5, altFt = 7500, id, intent } = {}) {
      settle();
      if (!TYPE_COLORS[type]) throw new RangeError(`unknown aircraft type ${type}`);
      const route = setup.routes.find((r) => r.kind === 'pattern' && (!r.type || typeProfile(type).id === r.type))
        ?? setup.routes.find((r) => r.kind === 'pattern')
        ?? setup.routes[0];
      if (!route && !setup.routes.length) throw new RangeError(NO_ROUTES);
      if (id !== undefined && inUse(id)) throw new RangeError(`callsign ${id} is in use`);
      const radNum = Number.isFinite(radialDeg) ? radialDeg : 180;
      const distNum = Number.isFinite(distNm) ? distNm : 5;
      const altNum = Number.isFinite(altFt) ? altFt : 7500;
      const cleanIntent = intent === 'full_stop' || intent === 'touch_and_go' || intent === 'go_around' ? intent : undefined;
      const area = {
        radialDeg: ((radNum % 360) + 360) % 360,
        distNm: Math.max(1, Math.min(30, distNum)),
        altFt: Math.max(3000, Math.min(15000, altNum)),
      };
      const rec = {
        id: id ?? nextCallsign(),
        type,
        color: TYPE_COLORS[type] || '#fff',
        fallbackKt: TYPE_FALLBACK_KT[type] ?? 120,
        fallbackAlt: route.points[0]?.alt || 2500,
        startRouteId: route.id,
        startIndex: 0,
        startsAt: ctx.t,
        intent: cleanIntent,
        area,
      };
      happen({ kind: 'spawn', rec });
      return rec.id;
    },

    /**
     * Spawns an aircraft holding short at Alpha (`F2` connector) ready for RWY 29L departure (`TR-265`).
     * @param {{ id?: string, type?: string, pattern?: 'ohb' | 'si', intent?: string, slotIdx?: number, delaySec?: number }} [opts]
     */
    spawnAtAlpha({ id, type = 'CT-156', pattern = 'ohb', intent, slotIdx, delaySec = 0 } = {}) {
      settle();
      if (!TYPE_COLORS[type]) throw new RangeError(`unknown aircraft type ${type}`);
      if (!Number.isFinite(delaySec) || delaySec < 0) throw new RangeError(`the delay must be a number of seconds from 0, not ${delaySec}`);
      if (id !== undefined && inUse(id)) throw new RangeError(`callsign ${id} is in use`);
      const profile = typeProfile(type);
      const route = (profile.patternRouteId ? routeById(profile.patternRouteId) : null)
        ?? setup.routes.find((r) => r.kind === 'pattern' && (!r.type || profile.id === r.type))
        ?? setup.routes.find((r) => r.kind === 'pattern')
        ?? setup.routes[0];
      if (!route && !setup.routes.length) throw new RangeError(NO_ROUTES);
      let chosenSlot = Number.isInteger(slotIdx) ? Math.max(0, Math.min(HOLD_ALPHA_MAX_QUEUE - 1, slotIdx)) : -1;
      if (chosenSlot < 0) {
        chosenSlot = ctx.maxOccupiedAlphaSlot() + 1;
        if (chosenSlot >= HOLD_ALPHA_MAX_QUEUE) throw new RangeError(`Hold-Short Alpha queue is full (${HOLD_ALPHA_MAX_QUEUE} aircraft)`);
      }
      const cleanIntent = intent === 'full_stop' || intent === 'touch_and_go' || intent === 'go_around' ? intent : 'touch_and_go';
      const targetPattern = pattern === 'si' ? 'si' : 'ohb';
      const rec = baseOf(makeAircraft({
        id: id ?? nextCallsign(),
        type,
        routeId: route.id,
        startIndex: 0,
        startsAt: ctx.t + delaySec,
        intent: cleanIntent,
        alpha: { slotIdx: chosenSlot, targetPattern },
      }));
      happen({ kind: 'spawn', rec });
      return rec.id;
    },

    /** Number of free tail slots remaining in Hold-Short Alpha's F2 queue (`0..HOLD_ALPHA_MAX_QUEUE`). */
    alphaSlotsFree() {
      return Math.max(0, HOLD_ALPHA_MAX_QUEUE - (ctx.maxOccupiedAlphaSlot() + 1));
    },

    /**
     * Spawns a coupled 2-ship CT-156 Harvard recovery formation (`TR-268`, Spec 4.23):
     * `'ohb_stream'`, `'gulap'`, `'gulap_closed'`, or `'si_wing_landing'`.
     */
    spawnTwoShip(opts) {
      return ctx.spawnTwoShip(opts);
    },

    /**
     * A point was added to or deleted from route `routeId`: every aircraft that starts on it starts at
     * the same place as before. `mapIndex(oldIndex) → newIndex` (0-based) says where each point number
     * went; it moves the start point of each aircraft on that route (spawned ones and the setup's own).
     * An aircraft that has not left yet is put at its moved start; one that is flying keeps its distance
     * along the route, as V6's does, and takes the new start when it is next reset.
     */
    remapStarts(routeId, mapIndex) {
      settle();
      const moved = (i) => {
        const to = mapIndex(+i || 0);
        if (!Number.isInteger(to) || to < 0) throw new RangeError(`a start point cannot move to ${to}`);
        return to;
      };
      const wanted = ctx.aircraft.filter((a) => a.startRouteId === routeId).map((a) => [a, moved(a.startIndex)]);
      const specs = (setup.aircraft ?? []).filter((spec) => spec.routeId === routeId).map((spec) => [spec, moved(spec.startIndex)]);
      // The starts a replay from 0 uses (the run's own and the spawns still to come) move the same way.
      const records = [...base, ...events.filter((ev) => ev.kind === 'spawn').map((ev) => ev.rec)].filter((rec) => rec.startRouteId === routeId).map((rec) => [rec, moved(rec.startIndex)]);
      for (const [rec, to] of records) rec.startIndex = to;
      for (const [a, to] of wanted) {
        a.startIndex = to;
        if (ctx.t < a.startsAt) toStart(a);
      }
      for (const [spec, to] of specs) spec.startIndex = to;
      forgetHistory();
    },

    /** Removes an aircraft (or whole 2-ship flight when options.flight === true) from the run, rewind-safe. */
    remove(id, options = {}) {
      settle();
      const target = ctx.aircraft.find((a) => a.id === id);
      if (!target) return false;
      const ids = [id];
      if (options?.flight && target.formation?.partnerId) {
        const partner = ctx.aircraft.find((a) => a.id === target.formation.partnerId);
        if (partner) ids.push(partner.id);
      }
      happen({ kind: 'remove', ids });
      return true;
    },

    /** Removes every aircraft that has landed or is done (V6 "Clear inactive"), from this step on. A replay removes those same aircraft at the same step. Returns how many it removed. */
    clearFinished() {
      settle();
      const ids = ctx.aircraft.filter((a) => !a.active).map((a) => a.id);
      if (ids.length) happen({ kind: 'remove', ids });
      return ids.length;
    },

    /** The aircraft as `setup.aircraft` has them, so a profile can be saved with what was spawned. */
    aircraftSpecs() {
      return rosterAtEnd().map((rec) => ({ id: rec.id, type: rec.type, routeId: rec.startRouteId, startIndex: rec.startIndex, startsAtSec: rec.startsAt, ...(rec.area ? { area: { ...rec.area } } : {}), ...(rec.alpha ? { alpha: { ...rec.alpha } } : {}), ...(rec.area && rec.intent ? { intent: rec.intent } : {}), ...(Number.isFinite(rec.backFt) ? { backFt: rec.backFt } : {}), ...(rec.arrivalSpread ? { arrivalSpread: { ...rec.arrivalSpread } } : {}), ...(rec.formation ? { formation: { ...rec.formation } } : {}) }));
    },

    /** Where the dice are in their sequence (a number that changes with every roll). */
    diceState() { return ctx.dice.getState(); },

    /** An aircraft's trail: `[{ x, y }]`, a point every 0.5 s for the last 2 minutes, oldest first. */
    trailOf(id) {
      return ctx.aircraft.find((a) => a.id === id)?.trail.slice() ?? [];
    },

    /**
     * Issues an in-flight command to an aircraft: 'breakout', 'engine_fail', 'go_around', 'low_approach', 'move_over', 'touch_and_go', 'closed_pattern'.
     */
    command(aircraftId, action, options = {}) {
      settle();
      const a = ctx.aircraft.find((ac) => ac.id === aircraftId);
      if (!a || a.ground) return false;
      if (isCoupledWingman(a)) {
        if (a.taxi && action === 'touch_and_go') return false;
        if (action !== 'touch_and_go') ctx.decoupleFormation(a, { splitAtT: ctx.t });
      } else if (a.formation?.coupled && a.formation.role === 'lead' && (action === 'engine_fail' || action === 'pfl_current')) {
        // TR-272 (Branch 6): coupled flights manoeuvre together on breakout/go-around/move-over/touch-and-go;
        // only emergency PFL/engine failure splits #2 off Lead.
        const partner = ctx.formationPartner(a);
        if (partner && isCoupledWingman(partner)) ctx.handOffOrphanWingman(partner, a);
        else ctx.decoupleFormation(a, { splitAtT: ctx.t });
      }
      // On the ground after a landing for the stop: only a touch-and-go, and only while still rolling on the runway.
      if (a.taxi) {
        if (action !== 'touch_and_go' || a.taxiS >= a.taxi.turnS) return false;
        delete a.taxi;
        delete a.taxiS;
        delete a.taxiHeldSec;
      }
      // A new command stops a flown go-around or closed pattern: back onto Pattern 1 where the aircraft is, then
      // the command. A breakout or a deconfliction move just stops; the command flies from where it is. A
      // touch-and-go in the air only sets the next landing, so the flown path carries on.
      if (action !== 'touch_and_go') {
        clearDeconflictTag(a);
        if (a.spacing) {
          if (action !== 'breakout') delete a.spacing.breakoutStartedAtT;
          delete a.spacing.offsetHeld;
        }
        delete a.sideStep;
        delete a.hitlTag;
        const activeMove = flownOf(a, 'move');
        const keepExtendForClosed = action === 'closed_pattern' && beforeUpwindEnd(a) && activeMove?.route?.id === FLOWN_ID.EXTEND;
        if (activeMove && !keepExtendForClosed) {
          if (action === 'breakout') {
            // Preserve activeMove so startBreakout / startAstraBreakout retain SI rejoin target and Grob holdLevel (BUG-22/24, Stage 0.5).
            if (!activeMove.then) a.routeId = patternFor(a, true)?.id ?? a.routeId;
            if (a.ownSpeeds) delete a.ownSpeeds;
          } else if (!activeMove.then) {
            ctx.goAroundEnded(a);
          } else {
            delete a.flown;
            delete a.rejoinRouteId;
            if (a.ownSpeeds) delete a.ownSpeeds;
            a.command = null;
            // If closed_pattern defers pull-up until upwind end, re-anchor distFt smoothly at current position so
            // aircraftTick never teleports back to the stale pre-manoeuvre distFt.
            if (action === 'closed_pattern' && beforeUpwindEnd(a)) {
              const r = routeOf(a) ?? patternFor(a, true);
              if (r) {
                const opt = routeOptions();
                a.routeId = r.id;
                startJoin(a, r, closestDistFt(r, a, opt, { byHeight: true, trackDeg: a.trackDeg ?? a.headingDeg }), windNow(), opt);
                if (r.kind === 'pattern') a.lastLap = 0;
                a.phase = posOnRoute(r, a.distFt, opt).phase || a.phase;
              }
            }
          }
        }
        // A later command cancels a closed pattern still waiting for the upwind end: the newest order wins.
        if (a.landing) {
          a.landing.pendingClosed = false;
          a.landing.pendingClosedToHighKey = false;
          delete a.landing.closedExtending;
          if (!keepExtendForClosed) delete a.landing.intentLocked;
        }
        if (a.radio) a.radio.closedExtendLogged = 0;
      }
      // A new command stops the flown climb to High Key; the command then flies from where the aircraft is.
      if (flownOf(a, 'high_key')) { delete a.flown; a.command = null; }
      // A new command stops the flown PFL glide; the command then flies from where the aircraft is.
      if (action !== 'touch_and_go' && action !== 'pfl_current' && action !== 'engine_fail') {
        if (flownOf(a, 'pfl')) delete a.flown;
        if (a.pfl) delete a.pfl.done;
        a.engineFailed = false;
        clearPfl(a);
        a.config = undefined;
      }
      if (action === 'breakout') {
        ctx.startBreakout(a);
      } else if (action === 'closed_pattern') {
        a.closedPatternBankDeg = options?.bankDeg ?? closedBankOf(a);
        const toHighKey = options?.toHighKey === true;
        // The pull-up starts at or after the upwind end of the runway (TR-R33, WFO art 402): an aircraft
        // on final or on the runway touches and goes, and pulls up once past the upwind end.
        if (beforeUpwindEnd(a)) {
          const lnd = groupOf(a, 'landing');
          lnd.pendingClosed = true;
          lnd.pendingClosedToHighKey = toHighKey;
          delete lnd.closedExtending;
          a.intent = 'touch_and_go';
          a.landed = false;
          a.active = true;
        } else {
          const rwy = circuitRunway();
          const ux = rwy ? (rwy.up.x - rwy.th.x) / rwy.len : 0;
          const uy = rwy ? (rwy.up.y - rwy.th.y) / rwy.len : 0;
          const rwyTrack = rwy ? compassDegFromVector(ux, uy) : RUNWAY_29L_HDG_DEG;
          const offRwy = rwy && Number.isFinite(a.x) && Number.isFinite(a.y) ? runwayFrameFt(a.x, a.y, rwy.th, ux, uy) : null;
          const hdgOff = Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack));
          const inUpwindDepartureCorridor = Boolean(
            offRwy
            && offRwy.alongFt >= (rwy.len - 200)
            && Math.abs(offRwy.acrossFt) < 2000
            && hdgOff < 60,
          );
          if (annexJRadioActive() && inUpwindDepartureCorridor) {
            ctx.processClosedPatternGate(a, { toHighKey });
          } else if (toHighKey) {
            ctx.startHighKeyClimb(a);
          } else {
            ctx.startClosedPattern(a);
          }
        }
      } else if (action === 'climb_high_key') {
        ctx.startHighKeyClimb(a);
      } else if (action === 'engine_fail' || action === 'pfl_current') {
        const isPracticeSim = action === 'pfl_current' && options?.practice === true;
        // WFO:S2.403 paras 1c-1d (TR-271): Tower refuses simultaneous simulated/practice PFL when another PFL is already active inside High Key;
        // real "Fail engine" emergencies (practice !== true) ALWAYS execute with priority #1.
        if (isPracticeSim && setup.proceduresOnly !== true && hasPflInsideHighKey(ctx.aircraft, a.id, ctx.t, (o) => flownOf(o, 'pfl')).active) {
          if (annexJRadioActive()) {
            ctx.emitAnnexJExchange(formatPflSimulatedExchange({
              id: a.id,
              radialDeg: trueToMagnetic(compassDegFromVector(a.x ?? 0, a.y ?? 0)),
              toLowKey: false,
              denied: true,
              proceduresOnly: false,
            }), a);
          }
          if (!headless && history.has(ctx.steps)) history.set(ctx.steps, takeSnapshot());
          return false;
        }
        // The PFL button: an engine failure where the aircraft is, flown as Traffic spec 4.5 says (pfl.js).
        const env = windNow();
        // Gear and flap already down stay down (the owner's ruling): the glide starts in today's configuration.
        const startConfig = a.engineFailed ? a.config : sim.state().aircraft.find((b) => b.id === a.id)?.config;
        if (!(a.engineFailed || flownOf(a, 'pfl') || flownOf(a, 'high_key'))) ctx.pflStats.pflStarted++;
        if (a.altBiasCurrentFt) a.altBiasCurrentFt = 0;
        if (a.pilot) {
          ctx.clearPilotFlightBiases(a.pilot);
          clearSpacingPassDraws(a.pilot);
          advancePilotLap(a.pilot);
        }
        startPflFlight(a, env, {
          settings: pflSettings(),
          startConfig,
          practice: isPracticeSim,
          fromArea: Boolean(options?.fromArea || a.area),
        });
        a.command = action;
        if (annexJRadioActive()) {
          ctx.resetPflRadioFlags(a);
          if (!(options?.fromArea || a.area)) {
            groupOf(a, 'radio').pflSimCalled = 1;
            const toLowKey = /^(To Low Key|Wide downwind|To wide Low Key|False Low Key|Low Key)/i.test(String(a.pfl?.decision ?? ''));
            ctx.emitAnnexJExchange(formatPflSimulatedExchange({
              id: a.id,
              radialDeg: trueToMagnetic(compassDegFromVector(a.x ?? 0, a.y ?? 0)),
              toLowKey,
              denied: false,
              proceduresOnly: setup.proceduresOnly === true,
            }), a);
          }
        }
      } else if (action === 'go_around') {
        ctx.startGoAround(a);
      } else if (action === 'low_approach') {
        ctx.startLowApproach(a, options?.sideFt ?? 0);
      } else if (action === 'move_over') {
        ctx.startMoveOver(a, options?.sideFt ?? EVADE.moveOverFt);
      } else if (action === 'touch_and_go') {
        // Touch-and-go (Traffic spec 1a item 21), with no jump to the threshold: in the air it makes the next
        // landing a touch-and-go; on the runway it rolls on and takes off from where it is.
        a.intent = 'touch_and_go';
        if (a.landed) {
          a.landed = false;
          a.active = true;
          delete a.status;
          a.engineFailed = false;
          ctx.goFromRunway(a);
        }
      }
      if (!headless && history.has(ctx.steps)) history.set(ctx.steps, takeSnapshot());
      return true;
    },

    /** Sets the landing intent for an active aircraft (mirrored across a 2-ship flight; TR-272). */
    setIntent(aircraftId, intent, options = {}) {
      settle();
      const a = ctx.aircraft.find((ac) => ac.id === aircraftId);
      if (!a) return false;
      const targets = [a];
      if (a.formation?.flightId) {
        const p = ctx.formationPartner(a);
        if (p && p.active && !p.landed) targets.push(p);
      }
      for (let i = 0; i < targets.length; i++) {
        const tgt = targets[i];
        tgt.intent = intent;
        if (options?.lock === true) {
          groupOf(tgt, 'landing').intentLocked = true;
          if (tgt.random) tgt.random.lowApproach = false;
        } else if (options?.lock === false && tgt.landing?.intentLocked) {
          delete tgt.landing.intentLocked;
        }
      }
      if (!headless && history.has(ctx.steps)) history.set(ctx.steps, takeSnapshot());
      return true;
    },

    /** Sets the pattern an aircraft flies each lap: 'ohb' or 'si' (mirrored across a 2-ship flight; TR-272). */
    setPattern(aircraftId, pattern) {
      settle();
      const a = ctx.aircraft.find((ac) => ac.id === aircraftId);
      if (!a || (pattern !== 'ohb' && pattern !== 'si')) return false;
      a.patternChoice = pattern;
      if (a.formation?.flightId) {
        const p = ctx.formationPartner(a);
        if (p && p.active && !p.landed) p.patternChoice = pattern;
      }
      return true;
    },

    /** The straight-in a Grob on pattern `patternId` flies (astraStraightInOf: ENT2 or its own copy), or null: the spawner's Astra SI (issue log G-53). */
    astraStraightInRoute(patternId) {
      return ctx.astraStraightInOf(routeById(patternId)) ?? null;
    },

    /** The OHB rejoin a Grob on pattern `patternId` flies (astraOhbRejoinOf: PAT_ASTRA:OHB), or null (the owner's ruling). */
    astraOhbRejoinRoute(patternId) {
      return ctx.astraOhbRejoinOf(routeById(patternId)) ?? null;
    },

    /** Lightweight airborne-roster summary for headless Monte Carlo turnover (excludes rolling-out/taxiing aircraft). */
    activeRoster() {
      let harvardsAirborne = 0, grobsAirborne = 0, harvardsWaiting = 0, grobsWaiting = 0, harvardsGround = 0, grobsGround = 0, pflAirborne = 0, pflPending = 0;
      const airborne = [];
      for (const a of ctx.aircraft) {
        if (!a.active) continue;
        const isHarvard = fliesPattern1(a);
        if (ctx.t < a.startsAt) {
          if (isHarvard) harvardsWaiting++; else grobsWaiting++;
          continue;
        }
        if (a.landed || a.taxi) continue;
        if (a.ground) {
          if (isHarvard) harvardsGround++; else grobsGround++;
          continue;
        }
        if (isHarvard) harvardsAirborne++; else grobsAirborne++;
        const isPfl = Boolean(a.engineFailed || flownOf(a, 'pfl') || flownOf(a, 'high_key'));
        const isPendingPfl = Boolean(a.landing?.pendingClosedToHighKey);
        if (isPfl) pflAirborne++;
        if (isPendingPfl) pflPending++;
        airborne.push({
          id: a.id,
          type: a.type,
          x: a.x,
          y: a.y,
          alt: a.alt,
          routeId: a.routeId,
          phase: a.phase,
          ...(isPfl ? { isPfl: true } : {}),
          ...(isPendingPfl ? { pendingClosedToHighKey: true } : {}),
          intent: a.intent ?? 'touch_and_go',
          flownKind: a.flown?.kind ?? null,
          flownId: a.flown?.route?.id ?? null,
          hasDeconflict: Boolean(a.spacing?.deconflict || a.sideStep),
        });
      }
      return { harvardsAirborne, grobsAirborne, harvardsWaiting, grobsWaiting, harvardsGround, grobsGround, pflAirborne, pflPending, airborne };
    },

    /** Cumulative PFL start and outcome counters (snapshot/restore safe). */
    pflStats() {
      return { ...ctx.pflStats };
    },

    /** Cumulative Hold-Short Alpha departure & wait-time counters (snapshot/restore safe, TR-266). */
    groundStats() {
      const samples = ctx.groundStats.holdShortWaitSamples;
      return {
        groundDepartureCount: ctx.groundStats.groundDepartureCount,
        holdShortWaitSumSec: ctx.groundStats.holdShortWaitSumSec,
        holdShortWaitSamples: samples,
        holdShortMeanWaitSec: samples > 0 ? ctx.groundStats.holdShortWaitSumSec / samples : 0,
        holdShortMaxWaitSec: ctx.groundStats.holdShortMaxWaitSec,
        lineUpWaitCount: ctx.groundStats.lineUpWaitCount,
      };
    },

    /** Resets peak hold-short wait duration at measurement warmup boundary without touching baseline snapshots. */
    resetGroundMaxWait() {
      ctx.groundStats.holdShortMaxWaitSec = 0;
    },

    /** Cumulative 2-ship CT-156 recovery formation counters (snapshot/restore safe, TR-268). */
    formationStats() {
      return { ...ctx.formationStats };
    },

    /** Cumulative landing and circuit-lap throughput counters for Monte Carlo / Phase 2 optimizer guardrails (Rev 2 Trap 5). */
    throughput() {
      return {
        touchAndGos: ctx.tally.touchAndGos,
        fullStops: ctx.tally.fullStops,
        completedLaps: ctx.tally.completedLaps,
        lapDurationSumSec: ctx.tally.lapDurationSumSec,
        harvardLandings: ctx.tally.harvardLandings,
        grobLandings: ctx.tally.grobLandings,
        breakouts: ctx.tally.breakouts,
        collisions: ctx.tally.collisions,
      };
    },

    /** Bounded recent CYMJ VHF comms log entries (read-only snapshot copy). */
    comms() {
      return ctx.commsLog.slice();
    },

    /** Read-only CYMJ VHF radio bus utilization, queue wait & WFO saturation counters (`FPO-D4`, `FPO-D5`, `TR-263`, `TR-264`). */
    radioStats() {
      const qwCount = ctx.radio.queueWaitCount ?? 0;
      const qwSum = ctx.radio.queueWaitSumSec ?? 0;
      return {
        busySec: ctx.radio.busySec,
        callCount: ctx.radio.callCount,
        steppedOnCount: ctx.radio.steppedOnCount,
        commsBusyPct: ctx.t > 0 ? Math.min(100, (ctx.radio.busySec / ctx.t) * 100) : 0,
        closedExtends: ctx.radio.closedExtends,
        closedUnables: ctx.radio.closedUnables,
        meanQueueWaitSec: qwCount > 0 ? qwSum / qwCount : 0,
        maxQueueWaitSec: ctx.radio.maxQueueWaitSec ?? 0,
        queueWaitSumSec: qwSum,
        queueWaitCount: qwCount,
        unseqFlyThroughs: ctx.radio.unseqFlyThroughs ?? 0,
        unclearedGoArounds: ctx.radio.unclearedGoArounds ?? 0,
        pflDelays: ctx.radio.pflDelays ?? 0,
      };
    },

    /** Read-only run-scoped pilot flight-deviation & OODA KPI counters (`FPO-S7`, `TR-257`). */
    pilotStats() {
      return {
        altRmsFt: ctx.pilotStats.altErrSamples > 0 ? Math.sqrt(ctx.pilotStats.altErrSumSq / ctx.pilotStats.altErrSamples) : 0,
        perchSpreadFt: ctx.pilotStats.perchSpreadCount > 0 ? Math.sqrt(ctx.pilotStats.perchSpreadSumSq / ctx.pilotStats.perchSpreadCount) : 0,
        unstableGoArounds: ctx.pilotStats.unstableGoArounds,
        altErrSamples: ctx.pilotStats.altErrSamples,
        perchSpreadCount: ctx.pilotStats.perchSpreadCount,
      };
    },

    nextCallsign,

    /** What is where right now. */
    state() {
      const rwy = circuitRunway();
      const pat1Window = routeById('PAT1')?.points?.[12];
      // BUG-04 & BUG-30: single tag precedence across all 6 action sources (ephemeral bank-away overlay -> active
      // deconfliction/Tower/spacing -> timed Grob SI Tower badge -> non-invasive live HITL demand tag).
      const activeTagOf = (a) => {
        if (a.sideStep?.tag) return a.sideStep.tag;
        const d = a.spacing?.deconflict;
        if (d?.label) {
          const isOffsetPass = Math.abs(a.flown?.sideFt ?? 0) >= 250;
          const stale = ((d.move === 'breakout' || d.move === 'climb_breakout') && a.phase === 'rejoin')
            || ((d.move === 'go_around' || d.move === 'unstable_go_around' || (d.move === 'low_approach' && !isOffsetPass)) && a.phase !== 'go_around')
            || (d.move === 'fly_through' && (a.phase === 'crosswind' || a.phase === 'outer_downwind'))
            || ((d.move === 'move_over' || d.move === 'move_over_left' || (d.move === 'low_approach' && isOffsetPass))
              && (a.phase === 'crosswind' || a.phase === 'outer_downwind'));
          if (!stale) return d.label;
        }
        const si = a.landing?.siApproval;
        if (si && ctx.t <= si.untilT && si.with && (!si.approved || si.judgedTraffic)) {
          return deconflictLabel(si.approved ? 'si_cleared' : 'si_refused', 'tower', si.with);
        }
        if (a.hitlTag && ctx.t <= a.hitlTag.untilT) return a.hitlTag.label;
        return null;
      };
      // The behaviour tag (behaviour.js, TR-60): where the aircraft stands against the runway, for a straight-in's final.
      // The window is its own pattern's: Pattern 1's for a CT-156, the Astra pattern's (0.5 NM, spec 4.19) for an Astra.
      const tagOf = (a, route, kt, alt, x, y, leg, activeTag) => {
        const winPat = fliesPattern1(a) ? routeById('PAT1') : (patternFor(a) ?? routeById('PAT1'));
        const winInfo = winPat ? routeWindowOf(winPat) : null;
        const win = winInfo?.pt ?? (fliesPattern1(a) ? pat1Window : windowOf(patternFor(a)) ?? pat1Window);
        const windowFt = Number.isFinite(winInfo?.outFt) ? winInfo.outFt : (rwy && win ? Math.hypot(win.x - rwy.th.x, win.y - rwy.th.y) : NaN);
        const profile = typeProfile(a.type);
        let onFinal = false, toThresholdFt = NaN, crossFt = null;
        if (rwy && Number.isFinite(x) && Number.isFinite(y)) {
          const ux = (rwy.up.x - rwy.th.x) / rwy.len, uy = (rwy.up.y - rwy.th.y) / rwy.len;
          const { alongFt: along, acrossFt: across } = runwayFrameFt(x, y, rwy.th, ux, uy);
          crossFt = across;
          const off = Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? 0) - compassDegFromVector(ux, uy)));
          // Low as well as lined up: an aircraft on initial at pattern height over the same line is not landing yet
          const low = Number.isFinite(alt) && alt <= (winInfo?.altFt ?? win?.alt ?? PATTERN_ALT_FT) + FINAL_TAG_ABOVE_WINDOW_FT;
          const overRunway = along >= 0 && along <= rwy.len && across < 500 && low;
          onFinal = (along < 0 && linedUp(across, off, { maxAcrossFt: 2000, maxOffDeg: 30 }) && low) || overRunway;
          toThresholdFt = along >= 0 ? 0 : Math.hypot(x - rwy.th.x, y - rwy.th.y);
        }
        const b = behaviourOf({ ...a, kt, alt, leg, siPattern: ctx.onSiPattern(a) }, { route, fieldElevFt: FIELD_ELEV_FT, onFinal, toThresholdFt, windowFt, tagWord: profile.tagWord, crossFt });
        const estimate = numbersAreEstimates(a.type);
        return {
          label: behaviourLabel(b, activeTag, { estimate }) ?? activeTag ?? null,
          config: b?.config,
        };
      };
      const list = ctx.aircraft.map((a) => {
        const route = routeOf(a);
        const p = whereIs(a);
        const iasKt = a.iasKt ?? (p.kt ?? a.fallbackKt);
        const altFt = a.landed ? (a.alt ?? p.alt ?? FIELD_ELEV_FT) : (a.alt ?? (p.alt ?? a.fallbackAlt));
        const x = a.x ?? p.x;
        const y = a.y ?? p.y;
        const headingDeg = a.headingDeg ?? p.headingDeg;
        const activeTag = ctx.t < a.startsAt ? null : activeTagOf(a);
        const tag = ctx.t < a.startsAt ? null : tagOf({ ...a, trackDeg: a.trackDeg ?? headingDeg }, route, iasKt, altFt, x, y, p.seg !== undefined ? p.seg + 1 : 1, activeTag);
        const rawG = (a.taxi || a.ground || a.landed)
          ? 1
          : (a.formPhys && Number.isFinite(a.formation?.actualG)
            ? a.formation.actualG
            : (Number.isFinite(a.loadG) ? a.loadG : gFromBankDeg(a.bankDeg ?? 0)));
        const loadG = Number.isFinite(rawG) ? rawG : 1;
        const torquePct = Number.isFinite(a.formation?.torquePct)
          ? a.formation.torquePct
          : (Number.isFinite(a.torquePct) ? a.torquePct : null);
        return {
          id: a.id, type: a.type, color: a.color, routeId: a.routeId,
          mode: 'RAIL', // every aircraft rides a path; kept for readers of the state
          x, y, alt: altFt, kt: iasKt,
          headingDeg,
          bankDeg: a.bankDeg ?? 0,
          pitchDeg: a.pitchDeg ?? null,
          g: loadG,
          rollRateDps: Number.isFinite(a.rollRateDps) ? a.rollRateDps : 0,
          pitchRateDps: Number.isFinite(a.pitchRateDps) ? a.pitchRateDps : 0,
          ...(torquePct !== null ? { torquePct } : {}),
          climbFtps: Number.isFinite(a.climbFtps) ? a.climbFtps : 0, // on the altimeter; the 3D aim line reads it (TR-78)
          phase: a.phase ?? 'initial',
          tag: a.tag ?? p.tag ?? route?.points?.[p.seg]?.tag,
          trackDeg: a.trackDeg ?? a.headingDeg ?? p.headingDeg,
          crabDeg: a.crabDeg ?? 0,
          // The crosswind wing-down, drawn only (path-follower.js drawHeadingOf/drawBankOf; TR-143), while it is this step's.
          ...(a.drawOf === a.headingDeg && Number.isFinite(a.drawHeadingDeg)
            ? { drawHeadingDeg: a.drawHeadingDeg, drawBankDeg: a.drawBankDeg, drawOf: headingDeg }
            : {}),
          groundSpeedKt: a.gsKt ?? iasKt,
          leg: p.seg !== undefined ? p.seg + 1 : 1, distFt: a.distFt,
          status: statusOf(a), startsAt: a.startsAt,
          active: a.active,
          landed: Boolean(a.landed),
          onGround: Boolean(a.taxi || a.ground),
          groundStage: a.ground ? a.ground.stage : null,
          ...(a.ground ? { groundSlot: a.ground.slotIdx, groundAdvancing: Boolean(a.ground.advancing) } : {}),
          collided: Boolean(a.collided),
          engineFailed: Boolean(a.engineFailed),
          command: a.command ?? null,
          intent: a.intent ?? 'touch_and_go',
          pattern: ctx.onSiPattern(a) ? 'si' : 'ohb',
          closedPatternBankDeg: a.closedPatternBankDeg,
          config: a.config ?? tag?.config,
          pflSegment: a.pfl?.segment ?? null,
          pflDecision: a.pfl?.decision ?? null,
          pflMarginFt: a.pfl?.marginFt ?? null,
          pflMarginTag: a.pfl?.marginTag ?? null,
          pflFlight: Boolean(flownOf(a, 'pfl')),
          pflRoute: flownOf(a, 'pfl')?.route ?? null,
          highKeyFlight: Boolean(flownOf(a, 'high_key')),
          ejectAt: a.ejectAt ?? null,
          deconflict: activeTag,
          behaviour: tag?.label ?? null,
          ...(a.formation ? { formation: { ...a.formation } } : {}),
        };
      });
      // An aircraft rolling out or taxiing is shown but is never in a conflict with one flying over it.
      // The stacked crossings recorded so far (stackedTick; TR-192): hot-spot events, never a conflict or caution.
      // The running count for the run so far (TR-185, TR-192; map ticket 26), and whether "procedures only" is on.
      const count = { conflicts: ctx.tally.conflicts, stackedCrossings: ctx.stackedLog.length, breakouts: ctx.tally.breakouts, collisions: ctx.tally.collisions, proceduresOnly: setup.proceduresOnly === true };
      return { t: ctx.t, aircraft: list, conflicts: findConflicts(list.filter((a) => a.status === 'flying' && !a.onGround)), stackedCrossings: ctx.stackedLog.slice(), tally: count };
    },
  };

  base = (setup.aircraft ?? []).map((spec) => baseOf(aircraftFromSpec(spec)));
  ctx.aircraft = base.map(freshFrom);
  ctx.snapAllCoupledWingmen();
  remember(); // the run at 0 s: the snapshot every rewind can fall back on
  return sim;
}
