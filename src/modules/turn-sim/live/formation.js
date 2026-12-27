// The 2-ship in line abreast, flying on its own (Turn Sim first version, spec
// the design notes). It holds the two aircraft, takes button presses
// (one flown now, one queued), flies them in fixed steps, keeps the ground tracks
// and a rolling record, and judges the picture once both have rolled out.
//
// Aircraft are a list, each with the aircraft it flies off (`ref`), so more
// aircraft can join later without rewriting the logic (spec section 6). Lead is
// the first aircraft and the one the others are judged from.
import { DEG } from '../../../core/angles.js';
import { iasToTasKt } from '../../../core/t6-performance.js';
import { KT_TO_FTPS } from '../../../core/units.js';
import { createEvents } from './events.js';
import { STEP_SEC, makeAircraft, planDone, planDoneBut, copyAircraft } from './flight.js';
import { MANOEUVRES, planManoeuvre, relativeTo, leadTurnSegs, wholeDegree, TURN_BANK_DEG, TURN_G, VERTICAL_MISS_FT } from './manoeuvres.js';
import { flyStep, dryRunT, recordFlight, speedSeg } from './replay.js';
import { setKias } from './planner/pilot.js';
import { resolveErrors, resolveFixTools, applyStartErrors, planWithErrors, liveErrorNominal, outcomeOf, offStandardOutcome, responseOf } from './errors.js';
import { FOUR_SHIP_KEYS, fourShipStart, planFour } from './four-ship/four-ship.js';
import { OFFSET_BOX_KEYS, planOffsetBoxTurn } from './four-ship/offset-box-turns.js';
import { G_WARM, planGWarm } from './four-ship/g-warm.js';
import { classify, judge, judgeFluid4 } from './judge.js';
import { FORMATIONS, FOUR_FORMATIONS, WINGSPAN_FT, pairSlot, setEchelonShift, setCornerShift, sideFor } from './slots.js';
import { LEAD_ROLL, LEAD_ROLL_STATE, FW_MOVE } from './lead-moves.js';
import { leadPointMassOf } from './lead-pilot.js'; // also registers Lead's point-mass pilot step with flight.js (TS-225) for the pointMassLead below
import { throttleAtTorque, powerFrom, withEngine } from './power.js';
import { applyTo, settledOn, withPlace, withChange } from './wingman/wingman.js';
import { stationChange, rejoinPlaces } from './wingman/supervisor.js';
import { createWingmanShell, resetWingmanShell, recordExternalStep, syncShellWithLaw, stepWingmanShell, handOver, withShellPilotBias } from './wingman/shell.js';
import { createPilotBias, activateFixOnManoeuvre, consumeTurnTimingBias } from './wingman/pilot-bias.js';
import { CHANGE_LIMIT_SEC } from './planner/transitions.js';
import { KIAS_LAB, KIAS_OUTSIDE_LAB, REJOIN, RATE_SETS, telegraphRoll, STEADY, FW_WING, TRJ_DECISION_FT_DEFAULT, TRJ_DECISION_FT_RANGE } from './tuning.js';
import { planChangeFour } from './four-ship/four-plan.js';
import { createFourSession } from './four-ship/four-session.js';
import { chooseChange } from './planner/chooser.js';
import { leadTurnInto } from './planner/lead-turn-in.js';
import { FW_TURN_KEYS, TURN_FORMATIONS, FW_MOVES, CLOSE_MOVES, planFormationTurn, planCloseMove, planFluid4Turn, fwLeadPlan, fwMoveWords } from './formation-turns.js';
import { planFwMoveLive, FW_LIVE } from './fw-live.js';
import { settledInFwCone, withFwSide, withFwRejoin, withFwStation, clearFwStation, withLabTurn, clearLabTurn, withLabStation, clearLabStation, settledInLab, withOpenOutLab, settledOpenOutLab } from './wingman/fighting-wing.js';
import { createFluidSession, fluidReadouts, bankDegFor } from './fluid.js';
import { FLUID_MOVES } from './fluid-lead.js';
import { LAG_ROLL_KEY } from './planner/lag-roll.js';
import { MOVE_IN_BAND_KEY, placeNow } from './planner/move-in-band.js';
import { labelFor, gFlownWords } from './formation-words.js';

/**
 * The first version's fixed numbers. Speeds name their kind (rule book): kias is
 * indicated, and the aircraft fly it as true airspeed at the block height.
 */
/** Where #2 starts with startIn 'fw' (TS-233: with Lead wings level he sits 625 ft at 45°, 50 ft below). */
const FW_START = Object.freeze({ slantFt: 625, sweptDeg: 45, heightFt: -50 });

export const LIVE_DEFAULTS = Object.freeze({
  spacingFt: 5000, // the middle of the 4,000 to 6,000 ft band (SMM 16.18 para 49; the owner's ruling)
  wingSide: /** @type {'right' | 'left'} */ ('right'), // #2 on Lead's right
  kias: 220, // SMM 16.18 para 50
  blockFt: 8000, // estimate until the owner gives the low block height
  headingDeg: 0, // Lead flies 000 at the start
  ships: /** @type {2 | 4} */ (2), // 2-ship (the default) or 4-ship (Spread 4, live/four-ship.js)
  check45: true, // the 4-ship delayed 45 flies its check turn (AFM8 brief p.18, SMM Fig 16.34); off: a plain chain (the owner's ruling)
  fluidRangeFt: 600, // fluid manoeuvring distance, 500-1,000 ft (SMM 16.17 para 42); 600 is the owner's pick (19:20Z row 3), an estimate
  fluidBank: /** @type {'gentle' | 'medium' | 'steep'} */ ('medium'), // Lead's level turn bank in fluid manoeuvring: 60/2 (AFM7 brief p.17)
  // #2 in fighting wing, 2-ship (B5, TS-233, TS-244, spec 7e): 'live' continuously on screen (wingman/fighting-wing.js),
  // or 'law' for CLI gauge comparisons (fw-live.js, TS-208); the 4-ship flies live too (TS-266).
  fwWing: /** @type {'law' | 'live'} */ ('live'),
  // #2 in close formation, 2-ship (TS-226, TS-232, TS-244): 'live' continuously on screen, or 'held' for CLI gauge comparisons.
  closeWing: /** @type {'held' | 'live'} */ ('live'),
  // Turning-rejoin Phase 1 -> Phase 2 slant decision point in feet, clamped to 60-250 ft (the owner's ruling; TS-253).
  trjDecisionFt: TRJ_DECISION_FT_DEFAULT,
});

function clampTrjDecisionFt(ft) {
  const n = Number(ft ?? LIVE_DEFAULTS.trjDecisionFt);
  return Number.isFinite(n) ? Math.max(TRJ_DECISION_FT_RANGE[0], Math.min(TRJ_DECISION_FT_RANGE[1], n)) : LIVE_DEFAULTS.trjDecisionFt;
}

/** Spacing the sim will fly at all; outside it a typed value is refused (spec section 5). */
export const SPACING_LIMITS_FT = Object.freeze([1000, 20000]);
/** The SMM's line abreast band (SMM 16.18 para 49); outside it the spacing is flown and flagged. */
const SPACING_BAND_FT = Object.freeze([4000, 6000]);
/** Ground tracks are kept at this interval, for the whole flight (up to the cap). */
const TRACK_EVERY_SEC = 0.25;
const TRACK_MAX_POINTS = 20000; // over 80 minutes at 0.25 s
/** The rolling record holds every step of the last this-many seconds (spec section 6). */
const RECORD_SEC = 600;
const RECORD_MAX = Math.round(RECORD_SEC / STEP_SEC);

/** A change pressed in fluid manoeuvring is planned only with Lead within this of level (TS-86; estimates). */
const FLUID_CHANGE_MAX_BANK_DEG = 90;
const FLUID_CHANGE_MAX_CLIMB_DEG = 30;

/** Math radians from a compass heading in degrees (formation-words.js compassDeg is the other way). */
function headingRadFromCompass(deg) {
  return (90 - deg) * DEG;
}

/** True airspeed (ft/s) for an indicated airspeed at the block height. */
function tasFtpsFor(kias, blockFt) {
  return iasToTasKt(kias, blockFt) * KT_TO_FTPS;
}

/** A typed spacing: { ok, value, flag, reason }. Refused outside SPACING_LIMITS_FT, flagged outside the SMM band. */
export function checkSpacing(ft) {
  const n = Number(ft);
  if (!Number.isFinite(n) || n < SPACING_LIMITS_FT[0] || n > SPACING_LIMITS_FT[1]) {
    return { ok: false, reason: `Spacing must be between ${SPACING_LIMITS_FT[0].toLocaleString('en-CA')} and ${SPACING_LIMITS_FT[1].toLocaleString('en-CA')} ft.` };
  }
  const flag = n < SPACING_BAND_FT[0] || n > SPACING_BAND_FT[1]
    ? `Outside the SMM's ${SPACING_BAND_FT[0].toLocaleString('en-CA')} to ${SPACING_BAND_FT[1].toLocaleString('en-CA')} ft line abreast band (SMM 16.18 para 49); flown anyway.`
    : null;
  return { ok: true, value: n, flag };
}

/**
 * A new formation. options: spacingFt, wingSide ('right' | 'left'), kias, blockFt, headingDeg, ships (2 or 4),
 * and the err* training-error settings and fix* Fix tools (errors.js, 2-ship only for now; rng replaces Math.random for the random error).
 * Returns an object whose `state` is updated in place by step(), press() and reset().
 * @param {Record<string, any>} [options]
 */
export function createFormation(options = {}) {
  /** @type {Record<string, any>} */
  let opts = { ...LIVE_DEFAULTS, ...options, trjDecisionFt: clampTrjDecisionFt(options.trjDecisionFt ?? LIVE_DEFAULTS.trjDecisionFt) };
  const state = {
    tSec: 0,
    aircraft: [],
    current: null, // { key, dir, label, note, firstId, shape, startSec, endSec }
    queued: null, // { key, dir, label }
    plans: {}, // id -> { segments, profile }
    planned: {}, // id -> [[t, x, y, alt], …], each aircraft's path for the manoeuvre being flown
    tracks: {}, // id -> [[t, x, y, alt], …], the whole flight
    judged: null, // the last roll-out's judgement, with the manoeuvre it followed
    refusal: null, // why the last change press was refused (transitions.js), or null
    lastSide: opts.wingSide === 'left' ? 1 : -1, // #2's side as last seen (+1 left, -1 right), for a pair in line astern
    errors: null, // the training error set for #2, or null (errors.js)
    errorOutcome: null, // how the last manoeuvre went with it: carried or fixed
    slot: { fwd: 0, left: 0 }, // where #2 should be in Lead's frame (the SMM picture); the errors' reference
    spacingFt: opts.spacingFt,
    flown: 0, // manoeuvres finished since the start
    fluid: null, // fluid manoeuvring while it runs: { session, readouts, prev } (fluid.js, TS-57), else null
    closeWing: opts.closeWing, // 'live' by default in the app; 'held' retained as a CLI comparison option (TS-244)
    wingmen: {}, // shared per-wingman shells keyed by aircraft id (TS-260, Step 12.6; #2 in 2-ship, ready for #3/#4 in Step 12.10)
    liveWing: null, // mirror of wingmen[2].close when mode === 'close', else null (backward-compatible reader API)
    liveTrace: null, // what he saw and did on the last step (wingman.js trace), for the gauge and the plot page
    fwWing: null, // mirror of wingmen[2].fw when mode === 'fw', else null (backward-compatible reader API)
    fourLive: null, // the four's wingmen while they fly live (four-ship/four-session.js), else null: a planner flies them
    fourTraces: null, // what each of them saw and did on the last step
    fwTrace: null, // what he saw and did on the last step (fighting-wing.js trace), for the gauge
    rev: 0, // counts every call below that may change this state (a step, a press, a setting), so a screen can tell nothing changed (T31p)
  };
  let record = [];
  // The events of a change in flight: the decision point, the picture breaking, a turn pressed mid-change, done (events.js).
  const events = createEvents({ state, startChange: (to, o, midLead) => startChange(to, o, midLead), labelFor });
  const { midPress, turnMidChange, replanAtEvents, inBandAndSteady } = events;

  // #2, #3 and #4 of the 4-ship on the live wingman (Step 12.10).
  const fourLive = createFourSession({ state, options: () => opts, where: () => whereNow() });

  /** Returns #2's shared shell (2-ship), syncing direct external mirror mutations (e.g. gauge --nudge) when present. */
  function getWingShell() {
    let shell = state.wingmen[2] ?? null;
    if (!shell) return null;
    if (shell.mode === 'close' && state.liveWing && shell.close !== state.liveWing) {
      shell = syncShellWithLaw(shell, 'close', state.liveWing);
      state.wingmen[2] = shell;
    } else if (shell.mode === 'fw' && state.fwWing && shell.fw !== state.fwWing) {
      shell = syncShellWithLaw(shell, 'fw', state.fwWing);
      state.wingmen[2] = shell;
    }
    return shell;
  }

  /** Stores #2's shared shell and keeps state.liveWing / state.fwWing mirrors and traces in sync. */
  function setWingShell(shell) {
    if (shell) state.wingmen[2] = shell;
    else delete state.wingmen[2];
    state.liveWing = shell?.mode === 'close' ? shell.close : null;
    state.fwWing = shell?.mode === 'fw' ? shell.fw : null;
    if (shell?.mode !== 'close') state.liveTrace = null;
    if (shell?.mode !== 'fw') state.fwTrace = null;
    return shell;
  }

  /** Returns #2's shared shell in a 2-ship, creating an 'external' shell seeded at the current pose if none exists yet. */
  function ensureWingShell() {
    if (state.aircraft.length !== 2) return null;
    const existing = getWingShell();
    if (existing) return existing;
    const [lead, wing] = state.aircraft;
    const shell = createWingmanShell(wing, leadPointMassOf(lead, opts.blockFt), {
      blockFt: opts.blockFt,
      mode: 'external',
    });
    state.wingmen[2] = shell;
    return shell;
  }

  /** Transitions #2's shared shell to 'external' while capturing the current time-aligned pose so sightBuf never drops frame T (B1, TS-260). */
  function detachToExternal(shell) {
    if (!shell) return null;
    const [lead, wing] = state.aircraft;
    return setWingShell(handOver(shell, 'external', {
      wingAc: wing,
      refSt: lead ? leadPointMassOf(lead, opts.blockFt) : null,
    }));
  }

  /** True when #2's live tactical wingman is active in fighting-wing mode (stationMode === 'fw'; TS-262 Pro Blocker #3). */
  const isLiveFw = () => state.fwWing?.stationMode === 'fw';
  /** True when #2's live tactical wingman is active in line-abreast mode (stationMode === 'lab'; TS-262). */
  const isLiveLab = () => state.fwWing?.stationMode === 'lab';
  /** True when Lead's plan has ongoing foreground/background segments, speedLeg, or profile legs that must not be wiped (TS-262 Pro Gap #1). */
  const hasLeadPlanWork = (p) => Boolean(p && (p.segments?.length || p.speedLeg || p.profile?.length));

  function build() {
    const tas = tasFtpsFor(opts.kias, opts.blockFt);
    const h = headingRadFromCompass(opts.headingDeg);
    const side = opts.wingSide === 'left' ? 1 : -1; // +1 left of Lead
    const left = { x: Math.cos(h + Math.PI / 2), y: Math.sin(h + Math.PI / 2) };
    // Lead rolls at his 90°/s in every programme move that names no roll (TS-222); pointMassLead: the 2-ship's Lead flies his
    // programme on the point mass (TS-225, lead-pilot.js; the switch is lead-moves.js LEAD_PILOT.onePointMass).
    const lead = { ...makeAircraft({ id: 1, xFt: 0, yFt: 0, headingRad: h, kias: opts.kias, tasFtps: tas }), ref: null, name: 'Lead', techRoll: LEAD_ROLL, ...LEAD_ROLL_STATE, pointMassLead: true };
    const wing = {
      ...makeAircraft({ id: 2, xFt: side * left.x * opts.spacingFt, yFt: side * left.y * opts.spacingFt, headingRad: h, kias: opts.kias, tasFtps: tas }),
      ref: 1,
      name: '#2',
    };
    // Start in fighting wing (the owner's ruling; the screen's
    // default, startIn 'fw', 2-ship only): #2 where the live wingman sits with Lead wings level, 625 ft at 45° swept, 50 ft
    // below (TS-233), starting at 200 KIAS with Lead's power set at 65% torque (the owner's ruling; TS-248).
    if (opts.startIn === 'fw' && opts.ships !== 4) {
      const kias = KIAS_OUTSIDE_LAB;
      const tasFw = tasFtpsFor(kias, opts.blockFt);
      const nose = { x: Math.cos(h), y: Math.sin(h) };
      const back = FW_START.slantFt * Math.sin(FW_START.sweptDeg * DEG);
      const out = FW_START.slantFt * Math.cos(FW_START.sweptDeg * DEG);
      const thrFw = Math.max(0, Math.min(1, throttleAtTorque(FW_MOVE.cruiseTorquePct, kias, opts.blockFt)));
      const pwrFw = withEngine(powerFrom(null, thrFw, kias, opts.blockFt), { thr: thrFw });
      Object.assign(lead, makeAircraft({ id: 1, xFt: 0, yFt: 0, headingRad: h, kias, tasFtps: tasFw }), { ref: null, name: 'Lead', techRoll: LEAD_ROLL, ...LEAD_ROLL_STATE, pointMassLead: true, power: pwrFw });
      Object.assign(wing, makeAircraft({ id: 2, xFt: -nose.x * back + side * left.x * out, yFt: -nose.y * back + side * left.y * out, headingRad: h, kias, tasFtps: tasFw }), { ref: 1, name: '#2' });
      wing.altAboveFt = (lead.altAboveFt ?? 0) + FW_START.heightFt;
    }
    state.slot = { fwd: 0, left: side * opts.spacingFt };
    state.errors = opts.ships === 4 ? null : resolveErrors(opts, opts.rng); // training errors are 2-ship only for now
    state.errorOutcome = null;
    if (state.errors) applyStartErrors(lead, wing, state.errors, opts.spacingFt);
    state.tSec = 0;
    state.aircraft = opts.ships === 4
      ? fourShipStart({ spacingFt: opts.spacingFt, wingSide: opts.wingSide, headingRad: h, kias: opts.kias, tasFtps: tas })
      : [lead, wing];
    state.current = null;
    state.queued = null;
    state.plans = Object.fromEntries(state.aircraft.map((a) => [a.id, { segments: [] }]));
    state.planned = {};
    state.tracks = {};
    state.judged = null;
    state.refusal = null;
    state.lastSide = side === 1 ? 1 : -1;
    state.spacingFt = opts.spacingFt;
    state.flown = 0;
    state.fluid = null;
    state.closeWing = opts.closeWing;
    state.wingmen = {};
    state.liveWing = null;
    state.liveTrace = null;
    state.fwWing = null;
    state.fwTrace = null;
    state.fourLive = null;
    state.fourTraces = null;
    record = [];
    keepTrack(true);
    // Keep #2 on the live wingman with pilotBias when training errors are set (Step 12.9, TS-264).
    const initBias = state.errors && state.aircraft.length === 2 ? createPilotBias(state.errors, resolveFixTools(opts)) : null;
    const hasStartOffset = Boolean(state.errors && (state.errors.foreFt || state.errors.spacingFt || state.errors.heightFt || state.errors.speedKias));
    if (state.errors?.fixNow && opts.fwWing !== 'live') startChange('lab', {});
    if (!state.current) {
      startLiveWing();
      if (opts.startIn === 'fw') startFwLiveWing(opts.ships !== 4 ? { key: 'fw', side } : null, initBias);
      else startLabLiveWing(opts.ships !== 4 ? { key: 'lab', side } : null, initBias);
    }
    // Keep #2's shared shell alive from t = 0 even when starting in held/law mode so sightBuf samples continuously (TS-260).
    if (state.aircraft.length === 2 && !state.wingmen[2]) {
      setWingShell(resetWingmanShell(wing, leadPointMassOf(lead, opts.blockFt), {
        blockFt: opts.blockFt,
        mode: 'external',
        pilotBias: initBias,
      }));
    }
    if (state.errors?.fixNow && opts.fwWing === 'live' && state.aircraft.length === 2 && hasStartOffset) {
      startLiveFixNow(opts.startIn === 'fw' ? 'fw' : 'lab', side);
    }
  }

  /**
   * Smart wingman, Fix it: Now on the live wingman (Step 12.9, TS-96, TS-264): dry-runs Lead straight and level with
   * #2's live station generator (`pilotBias.mode === 'fix'`) until ticked Fix-tool axes settle (capped at 75 s),
   * populating the planned line ahead and card outcome on finish.
   */
  function startLiveFixNow(targetKey, side) {
    const [lead, wing] = state.aircraft;
    const shell = getWingShell();
    if (!shell || shell.mode !== 'fw' || !shell.fw) return false;
    const isLab = targetKey === 'lab';
    const leadPlan = isLab
      ? { segments: [], holdKias: KIAS_LAB }
      : { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct };
    const a = copyAircraft(lead);
    const p = { ...leadPlan, segments: [] };
    let sSim = shell;
    let t = state.tSec;
    const every = Math.round(0.25 / STEP_SEC);
    const leadPts = [[t, lead.xFt, lead.yFt, lead.altAboveFt]];
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    for (let i = 1; t - state.tSec < LAB_FIX_SETTLE_CAP_SEC; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.fw;
      t = Math.round((t + STEP_SEC) / STEP_SEC) * STEP_SEC;
      if (i % every === 0) {
        leadPts.push([t, a.xFt, a.yFt, a.altAboveFt]);
        pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      }
      if (isLab ? settledInLab(w) : settledInFwCone(w)) break;
    }
    if (leadPts[leadPts.length - 1][0] < t - 1e-6) {
      leadPts.push([t, a.xFt, a.yFt, a.altAboveFt]);
      pts.push([t, sSim.fw.st.pm.x, sSim.fw.st.pm.y, sSim.fw.st.pm.z - opts.blockFt]);
    }
    const sideWord = side > 0 ? ' left' : ' right';
    const label = `${FORMATIONS[targetKey].label}${sideWord}`;
    state.plans = { [lead.id]: leadPlan, [wing.id]: { segments: [] } };
    state.planned = { [lead.id]: leadPts, [wing.id]: pts };
    state.current = {
      key: `change:${targetKey}`,
      change: {
        to: targetKey,
        side,
        from: targetKey,
        live: true,
        liveHand: false,
        holdsPlan: false,
        rejoining: false,
        rejoinKind: 'none',
        flying: `Fix now to ${label} (live)`,
        maxBankDeg: null,
        four: false,
        offStandard: { mode: 'fix' },
        chooser: null,
        options: {},
      },
      dir: 0,
      label,
      note: `Smart wingman, fix now: #2 flies smoothly back into ${FORMATIONS[targetKey].label.toLowerCase()} using the ticked Fix tools (live).`,
      firstId: null,
      shape: 'abreast',
      startSec: state.tSec,
      endSec: t,
      errorRun: null,
      liveFixNow: true,
    };
    state.judged = null;
    state.refusal = null;
    state.errorOutcome = null;
    return true;
  }

  function keepTrack(force = false) {
    const t = state.tSec;
    const due = force || Math.abs(t / TRACK_EVERY_SEC - Math.round(t / TRACK_EVERY_SEC)) < 1e-6;
    for (const a of state.aircraft) {
      const points = (state.tracks[a.id] ??= []);
      if (!due && points.length) continue;
      points.push([t, a.xFt, a.yFt, a.altAboveFt]);
      if (points.length > TRACK_MAX_POINTS) points.splice(0, points.length - TRACK_MAX_POINTS);
    }
  }

  function keepRecord() {
    record.push({
      t: state.tSec,
      aircraft: state.aircraft.map((a) => ({
        id: a.id, x: a.xFt, y: a.yFt, alt: a.altAboveFt, heading: a.headingRad, bank: a.bankDeg, rollRate: a.rollRateDps, pitch: a.pitchDeg, g: a.g,
      })),
    });
    if (record.length > RECORD_MAX) record.splice(0, record.length - RECORD_MAX);
  }

  function start(key, dir) {
    const m = MANOEUVRES[key] ?? G_WARM;
    const four = state.aircraft.length > 2;
    // In fighting wing and the close formations the turn buttons turn the formation (TS-55, spec section 10.2): Lead turns,
    // the wingmen keep their places (the fighting wing band, or their place in Lead's wing plane).
    const rawWhere = whereNow();
    const where = !four && isLiveFw() && state.trailSide == null
      ? { key: 'fw', side: sideOfTwo() }
      : rawWhere;
    // In Fluid 4 the two elements turn: Lead and #3 in line abreast, #2 and #4 in fighting wing on them (planFluid4Turn).
    const fluid4 = four && where.key === 'fluid4' && FOUR_SHIP_KEYS.includes(key);
    // In the offset box each element flies the line abreast manoeuvre, the rear one after its delay (offset-box-turns.js, TS-135).
    const box = four && where.key === 'offsetBox' && OFFSET_BOX_KEYS.includes(key);
    const turnIn = fluid4 || box || (!isLiveLab() && FW_TURN_KEYS.includes(key) && TURN_FORMATIONS[four ? 4 : 2].includes(where.key)) ? { key: where.key, side: where.side } : null;
    // A turn called while the last tactical turn's reset to speed is still running takes them back to that same speed
    // after it (TS-204; manoeuvres.js backToSpeed reads homeKias).
    for (const a of state.aircraft) {
      const reset = state.plans[a.id]?.segments.find((seg) => seg.background && seg.kind === 'speed');
      if (reset) a.homeKias = reset.toKias;
      else delete a.homeKias;
    }
    const useLiveLabErrors = !four && opts.fwWing === 'live' && Boolean(state.errors && getWingShell()?.pilotBias?.active) && !turnIn && LIVE_LAB_KEYS.includes(key);
    const liveBiasTiming = getWingShell()?.pilotBias?.current?.timingSec ?? 0;
    const kept = four && !turnIn ? fourLive.drop() : null; // a planner flies the wide formations' turns
    const plan = fourLive.turnPlan(turnIn, key, dir) ?? (box
      ? planOffsetBoxTurn(state.aircraft, key, dir, state.tSec, { spacingFt: state.spacingFt ?? opts.spacingFt })
      : fluid4
      ? planFluid4Turn(state.aircraft, key, dir, state.tSec, { blockFt: opts.blockFt })
      : turnIn
      ? planFormationTurn(state.aircraft, turnIn, key, dir, state.tSec, { blockFt: opts.blockFt })
      : key === G_WARM.key
      ? planGWarm(state.aircraft, state.tSec)
      : four
      ? planFour(state.aircraft, key, dir, state.tSec, { check45: opts.check45 !== false })
      : useLiveLabErrors
        ? liveErrorNominal(state.aircraft, key, dir, state.tSec, { ...state.errors, timingSec: liveBiasTiming }, state.slot, resolveFixTools(opts))
        : state.errors && key !== 'breakRejoin'
          ? planWithErrors(state.aircraft, key, dir, state.tSec, state.errors, state.slot, { tools: resolveFixTools(opts), blockFt: opts.blockFt })
          : planManoeuvre(state.aircraft, key, dir, state.tSec));
    if (plan.ok === false) {
      fourLive.takeBack(kept);
      state.refusal = plan.reason;
      return false;
    }
    if (plan.slotAfter) state.slot = plan.slotAfter; // the next press starts after this one ends
    // After a break and rejoin the pair waits in trail; the TRJ from there takes the echelon side #2 broke from (TS-174/175).
    state.trailSide = key === 'breakRejoin' ? plan.side : null;
    state.plans = plan.plans;
    state.planned = {};
    let endSec = state.tSec;
    let leadEndSec = state.tSec;
    const liveFwTurnActive = !four && opts.fwWing === 'live' && turnIn?.key === 'fw';
    const liveCloseTurnActive = !four && state.closeWing === 'live' && Boolean(turnIn && LIVE_CLOSE.includes(turnIn.key));
    for (const a of state.aircraft) {
      const p = state.plans[a.id] ?? { segments: [] };
      if (a.pointMassLead) {
        if (liveFwTurnActive) p.cruiseTorquePct = FW_MOVE.cruiseTorquePct;
        else if (liveCloseTurnActive) p.holdKias = KIAS_OUTSIDE_LAB;
        else p.holdSpeed ??= true;
      }
      state.plans[a.id] = p;
      const run = dryRunT(a, p, state.tSec);
      state.planned[a.id] = run.points;
      // The reset to speed after a tactical turn runs in the background (TS-204): the manoeuvre ends at the roll-out.
      const fg = p.segments.some((seg) => seg.background) ? dryRunT(a, { ...p, segments: p.segments.filter((seg) => !seg.background) }, state.tSec) : run;
      // ... but not before a height leg still being flown (the crossing turns' miss) is done.
      const profileEnd = p.profile?.length ? p.profile[p.profile.length - 1].t1 : 0;
      const thisEnd = Math.max(state.tSec + fg.durationSec, profileEnd);
      if (a.id === state.aircraft[0].id) leadEndSec = thisEnd;
      endSec = Math.max(endSec, thisEnd);
    }
    // Activate Smart wingman 'fix' mode on #2's pilot bias when a manoeuvre is pressed (TS-96, TS-264).
    if (!four && state.errors?.response === 'fix') {
      const curShell = getWingShell();
      if (curShell?.pilotBias?.active && curShell.pilotBias.mode === 'wait') {
        setWingShell(withShellPilotBias(curShell, activateFixOnManoeuvre(curShell.pilotBias)));
      }
    }
    state.current = {
      key,
      dir: m.sided ? dir : 0,
      label: labelFor(key, dir),
      note: plan.note,
      firstId: plan.firstId ?? null,
      shape: turnIn ? 'formation' : m.kind === 'break' || (m.kind === 'together' && m.turnDeg > 30 && m.turnDeg < 180) ? 'trail' : 'abreast',
      formationTurn: turnIn,
      flag: plan.flag ?? null,
      startSec: state.tSec,
      endSec,
      errorRun: plan.errorRun ?? null,
      // G-warm: its steps, and the least and most G any of the four pulled in each (design section 7: G flown against the call).
      gWarm: plan.steps ? { steps: plan.steps, flown: plan.steps.map(() => ({ min: Infinity, max: -Infinity })), spacingAfter: plan.spacingAfter } : null,
    };
    if (four) fourLive.turn(turnIn);
    liveTurn(turnIn);
    liveFwTurn(turnIn);
    liveLabTurn(key, dir, plan, turnIn, leadEndSec);
    state.judged = null;
    state.refusal = null;
    state.errorOutcome = null;
    return true;
  }

  /**
   * With Live chosen at the press (B2, TS-226), a 2-ship close turn in echelon (and Wings level, Reversal) flies Lead's
   * plan only: #2 stays on the live close-in wingman through it, started now from the motion he has if he was not on it.
   * The path drawn ahead is flown ahead at the press, Lead's plan and the wingman's law together on copies, so the drawn
   * path is the flown one (spec 7b.6d item 9, fw-live.js planFwMoveLive's pattern); the turn is done when Lead's plan is
   * done and #2 is settled on his place (or LIVE_TURN_SETTLE_CAP_SEC after Lead's, an estimate). where: { key, side }.
   * B3 (TS-231, spec 7c.2): in every close formation, echelon, route, line astern and the corner.
   */
  function liveTurn(where) {
    const c = state.current;
    if (!c || state.closeWing !== 'live' || state.aircraft.length !== 2 || !LIVE_CLOSE.includes(where?.key)) return;
    const [lead, wing] = state.aircraft;
    let shell = getWingShell();
    if (!shell || shell.mode !== 'close' || !shell.close) {
      shell = setWingShell(handOver(ensureWingShell(), 'close', {
        wingAc: wing,
        refSt: leadPointMassOf(lead, opts.blockFt),
        key: where.key,
        side: where.side || sideOfTwo(),
      }));
    }
    state.plans[wing.id] = { segments: [] };
    const a = copyAircraft(lead);
    const lp = state.plans[lead.id] ?? { segments: [] };
    const p = { segments: lp.segments.map((seg) => ({ ...seg })), profile: lp.profile, holdKias: lp.holdKias ?? KIAS_OUTSIDE_LAB };
    let sSim = shell;
    let t = state.tSec;
    let leadDoneAt = null;
    const every = Math.round(0.25 / STEP_SEC);
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    for (let i = 1; t - state.tSec < 600; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.close;
      t += STEP_SEC;
      if (i % every === 0) pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      if (leadDoneAt === null && planDone(a, p)) leadDoneAt = t;
      if (leadDoneAt !== null && (settledOn(w, leadPointMassOf(a, opts.blockFt)) || t - leadDoneAt >= LIVE_TURN_SETTLE_CAP_SEC)) break;
    }
    pts.push([t, sSim.close.st.pm.x, sSim.close.st.pm.y, sSim.close.st.pm.z - opts.blockFt]);
    state.planned[wing.id] = pts;
    c.endSec = Math.max(c.endSec, t);
    c.liveTurn = true;
  }

  /**
   * A 2-ship turn button pressed in fighting wing with fwWing 'live' (TS-244, TS-264): #2 stays on state.fwWing instead of tearing
   * it down for the old tracker. Lead's plan and #2's law are flown ahead on copies for the drawn path, ending once Lead's
   * plan is done and #2 has settled in the cone (or FW_LIVE.settleSec after Lead's roll-out).
   */
  function liveFwTurn(where) {
    const c = state.current;
    if (!c || opts.fwWing !== 'live' || state.aircraft.length !== 2 || where?.key !== 'fw') return;
    const [lead, wing] = state.aircraft;
    let shell = getWingShell();
    if (!shell || shell.mode !== 'fw' || !shell.fw || shell.stationMode !== 'fw') {
      shell = setWingShell(handOver(ensureWingShell(), 'fw', {
        wingAc: wing,
        refSt: leadPointMassOf(lead, opts.blockFt),
        targetSide: where.side || sideOfTwo(),
      }));
    } else if (shell.fw.customStation) {
      shell = setWingShell(syncShellWithLaw(shell, 'fw', clearFwStation(shell.fw)));
    }
    state.plans[wing.id] = { segments: [] };
    const a = copyAircraft(lead);
    const lp = state.plans[lead.id] ?? { segments: [] };
    const p = { segments: lp.segments.map((seg) => ({ ...seg })), profile: lp.profile, roll: lp.roll, cruiseTorquePct: lp.cruiseTorquePct ?? FW_MOVE.cruiseTorquePct };
    let sSim = shell;
    let t = state.tSec;
    let leadDoneAt = null;
    const every = Math.round(0.25 / STEP_SEC);
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    for (let i = 1; t - state.tSec < 600; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.fw;
      t += STEP_SEC;
      if (i % every === 0) pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      if (leadDoneAt === null && planDone(a, p)) leadDoneAt = t;
      if (leadDoneAt !== null && (settledInFwCone(w) || t - leadDoneAt >= FW_LIVE.settleSec)) break;
    }
    pts.push([t, sSim.fw.st.pm.x, sSim.fw.st.pm.y, sSim.fw.st.pm.z - opts.blockFt]);
    state.planned[wing.id] = pts;
    c.endSec = Math.max(c.endSec, t);
    c.fwLiveWing = true;
  }

  /**
   * One of the 7 2-ship line-abreast tactical turns flown on the live wingman (Step 12.8 TS-262, Step 12.9 TS-264): Lead's plan
   * from planManoeuvre / liveErrorNominal (including his background backToSpeed segment; TS-225, TS-204) is kept untouched while
   * #2 drops his scripted segments and flies lab-turns.js inside the shared stationMode: 'lab' tactical shell. Dry-runs Lead + #2
   * together on copies to populate state.planned[wing.id] and c.endSec.
   */
  function liveLabTurn(key, dir, plan, turnIn, leadEndSec) {
    const c = state.current;
    if (!c || opts.fwWing !== 'live' || state.aircraft.length !== 2 || turnIn || !LIVE_LAB_KEYS.includes(key)) return;
    const [lead, wing] = state.aircraft;
    let shell = getWingShell();
    if (!shell || shell.mode !== 'fw' || !shell.fw || shell.stationMode !== 'lab') {
      const rel0 = relativeTo(lead, wing);
      const initLabState = Math.abs(rel0.left) >= Math.abs(rel0.fwd) ? 'abeam' : (rel0.fwd >= 0 ? 'lead' : 'trail');
      shell = handOver(ensureWingShell(), 'fw', {
        wingAc: wing,
        refSt: leadPointMassOf(lead, opts.blockFt),
        targetSide: sideOfTwo(),
        stationMode: 'lab',
        labState: initLabState,
        labSpacingFt: state.spacingFt,
      });
    }
    const lp = state.plans[lead.id] ?? { segments: [] };
    const targetHeadingRad = key === 'shackle'
      ? wholeDegree(lead.headingRad)
      : key === 'crossTurn'
        ? wholeDegree(lead.headingRad + Math.PI)
        : wholeDegree(lead.headingRad + dir * MANOEUVRES[key].turnDeg * DEG);
    const turnCmd = {
      key,
      dir: MANOEUVRES[key].sided ? dir : 0,
      t0Sec: state.tSec,
      leadHeading0Rad: lead.headingRad,
      targetHeadingRad,
      spacingFt: state.errors?.response === 'fix'
        ? state.spacingFt
        : (key === 'shackle' || key === 'crossTurn')
          ? (Math.abs(relativeTo(lead, wing).left) || state.spacingFt)
          : state.spacingFt,
      setSpacingFt: state.spacingFt, // the formation's set spacing, without #2's training error
      side0: sideOfTwo(),
      leadFirst: plan.firstId === lead.id,
      crossBankDeg: key === 'crossTurn' ? (lp.segments.find((s) => s.kind === 'turn')?.bankDeg ?? 60) : null,
      leadEndSec,
      ...(state.errors ? { timingSec: plan.timingSec ?? shell.pilotBias?.current?.timingSec ?? 0 } : {}),
      ...(c.errorRun?.target ? { fixTarget: c.errorRun.target } : {}),
    };
    shell = setWingShell(syncShellWithLaw(shell, 'fw', withLabTurn(clearLabStation(shell.fw), turnCmd)));
    state.plans[wing.id] = { segments: [] };
    const a = copyAircraft(lead);
    const p = {
      ...lp,
      segments: lp.segments.map((seg) => ({ ...seg })),
      ...(lp.speedLeg ? { speedLeg: { ...lp.speedLeg } } : {}),
    };
    let sSim = shell;
    let t = state.tSec;
    let leadDoneAt = null;
    const settleCapSec = state.errors?.response === 'fix' ? LAB_FIX_SETTLE_CAP_SEC : LAB_TURN_SETTLE_CAP_SEC;
    const every = Math.round(0.25 / STEP_SEC);
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    let cross = { acrossFt: Infinity, upFt: 0 };
    let minSepFt = Infinity;
    for (let i = 1; t - state.tSec < 600; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.fw;
      t = Math.round((t + STEP_SEC) / STEP_SEC) * STEP_SEC;
      if (i % every === 0) pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      const acrossFt = Math.hypot(w.st.pm.x - a.xFt, w.st.pm.y - a.yFt);
      const upFt = w.st.pm.z - opts.blockFt - a.altAboveFt;
      if (acrossFt < cross.acrossFt) cross = { acrossFt, upFt };
      minSepFt = Math.min(minSepFt, Math.hypot(acrossFt, upFt));
      if (leadDoneAt === null && planDoneBut(a, p)) leadDoneAt = t;
      if (leadDoneAt !== null && (settledInLab(w) || t - leadDoneAt >= settleCapSec)) break;
    }
    pts.push([t, sSim.fw.st.pm.x, sSim.fw.st.pm.y, sSim.fw.st.pm.z - opts.blockFt]);
    state.planned[wing.id] = pts;
    c.endSec = Math.max(leadEndSec, t);
    c.labLiveWing = true;
    if (key === 'shackle' || key === 'crossTurn') {
      // The card says how he will really cross, from the turn just flown ahead: a low start may cross under Lead.
      if (Math.abs(cross.upFt - VERTICAL_MISS_FT) > 25) {
        const words = `#2 passes ${Math.round(Math.abs(cross.upFt) / 10) * 10} ft ${cross.upFt < 0 ? 'below' : 'above'}`;
        c.note = c.note.replace(`#2 passes ${VERTICAL_MISS_FT} ft above`, words);
      }
      if (minSepFt < VERTICAL_MISS_FT - 1) c.note += ` #2 passes Lead ${Math.round(minSepFt)} ft away, under the 300 ft minimum (SMM 16.13 para 31).`;
    }
  }

  /** The side #2 is on now, +1 left of Lead, -1 right. */
  function sideOfTwo() {
    const [lead, two] = state.aircraft;
    return Math.sign(relativeTo(lead, two).left) || state.lastSide || -1;
  }

  /** Where the formation is now (judge.js classify, 2- or 4-ship), remembering which side #2 is on. */
  function whereNow() {
    const c = fourLive.at() ?? classify(state.aircraft);
    if (c.side) state.lastSide = c.side;
    return c;
  }

  /**
   * Plans and starts a change of formation from the formation as it is now: transitions.js for the pair,
   * four-plan.js for the four. Returns false, with state.refusal saying why in one line, when there is no safe
   * plan; nothing then changes.
   */
  function startChange(to, changeOptions = {}, midLead = null) {
    if (state.fwWing?.customStation) {
      const s = getWingShell();
      if (s?.mode === 'fw' && s.fw) setWingShell(syncShellWithLaw(s, 'fw', clearFwStation(s.fw)));
      else state.fwWing = clearFwStation(state.fwWing);
    }
    if (to === 'fluid') return startFluid();
    const normOpts = changeOptions.rejoin === 'roll' ? { ...changeOptions, rejoin: 'into' } : changeOptions;
    const rawFrom = whereNow();
    const from = rawFrom.key === 'other' && isLiveFw() && state.trailSide == null ? { key: 'fw', side: sideOfTwo() } : rawFrom;
    const four = state.aircraft.length > 2;
    // B3 (spec 7c.3, TS-231): with Live, a change between the close formations is flown by the live wingman himself.
    if (!four && !midLead && state.closeWing === 'live' && LIVE_CLOSE.includes(from.key) && LIVE_CLOSE.includes(to)) return startLiveChange(from, to, normOpts);
    // TS-241 & TS-244: every 2-ship close-to-fighting-wing move (same-side, cross-side, and line astern) and every live
    // fighting-wing side swap across Lead's six flies on state.fwWing through startLiveFwChange.
    if (!four && !midLead && opts.fwWing === 'live' && to === 'fw' && (LIVE_CLOSE.includes(from.key) || from.key === 'fw')) {
      return startLiveFwChange(from, normOpts);
    }
    // Step 12.8 (TS-263 item 3): 2-ship live open-out into line abreast from fighting wing or close formation.
    if (!four && !midLead && opts.fwWing === 'live' && to === 'lab' && (from.key === 'fw' || LIVE_CLOSE.includes(from.key) || isLiveFw())) {
      return startLiveIntoLab(from, normOpts);
    }
    // B4 & Step 12.8 (spec 7d, TS-239, TS-247, TS-263): live 2-ship straight-ahead and turning rejoins from line abreast
    // (excluding labState === 'lead', where #2 is 5,000 ft ahead of Lead), fighting wing, or post-break trail into close
    // formations or fighting wing.
    const rawRejoin = normOpts.rejoin ?? 'auto';
    const relFrom = !four ? relativeTo(state.aircraft[0], state.aircraft[1]) : null;
    const fromLab = Boolean((from.key === 'lab' || isLiveLab()) && state.fwWing?.labState !== 'lead');
    const aftBehind39 = Boolean(
      relFrom && from.key === 'other' && state.trailSide == null && !isLiveLab()
      && relFrom.fwd < -WINGSPAN_FT && -relFrom.fwd >= Math.abs(relFrom.left) * Math.tan(20 * DEG),
    );
    const fromLiveRejoin = fromLab || from.key === 'fw' || (from.key === 'other' && state.trailSide != null) || aftBehind39;
    const toLiveRejoin = LIVE_CLOSE.includes(to)
      || (fromLab && to === 'fw')
      || (from.key === 'other' && state.trailSide != null && to === 'fw' && rawRejoin !== 'straight');
    if (!four && !midLead && opts.fwWing === 'live' && (to === 'fw' || state.closeWing === 'live') && fromLiveRejoin && toLiveRejoin) {
      return startLiveRejoin(from, to, normOpts);
    }
    if (four && !midLead) {
      const c = fourLive.change(to, normOpts) ?? fourLive.rejoin(to, normOpts);
      if (c?.refused) {
        state.refusal = c.refused;
        return false;
      }
      if (c) {
        Object.assign(state, { current: c, refusal: null, judged: null, errorOutcome: null, trailSide: null });
        return true;
      }
    }
    // A training error set (TS-62): the chooser races "from here" too, from wherever the error put #2.
    // midLead: Lead's own flying when a turn button is pressed mid-change (turnMidChange); otherwise how the press leaves him.
    const mid = midLead ? { lead: { kind: 'carry', plan: midLead } } : state.current ? midPress(state.current) : null;
    const planOpts = { ...normOpts, spacingFt: state.spacingFt, blockFt: opts.blockFt, lastSide: state.lastSide, trailSide: four ? null : state.trailSide ?? null, errors: four ? null : state.errors, mid };
    // The 2-ship: the chooser (chooser.js, TS-76) runs every planner that applies (the turning rejoin, TS-68; the
    // straight-ahead rejoin, TS-72; opening out at full power, TS-88; "from here" after a training error's start or a press
    // mid-move; the tracker alone) and flies the one that passes the pilot's checks quickest; #2's lag roll (TS-71) is its own button and only candidate (TS-94).
    const kept = four ? fourLive.drop() : null;
    const plan = four
      ? planChangeFour(state.aircraft, to, planOpts, state.tSec)
      : chooseChange(state.aircraft, to, planOpts, state.tSec);
    if (!plan.ok) {
      fourLive.takeBack(kept);
      state.refusal = plan.reason;
      return false;
    }
    if (!four && isLiveLab()) {
      const s = getWingShell();
      if (s) detachToExternal(s);
    }
    state.refusal = null;
    state.plans = plan.plans;
    state.planned = {};
    let endSec = state.tSec;
    for (const a of state.aircraft) {
      const p = state.plans[a.id] ?? { segments: [] };
      if (a.pointMassLead) p.holdSpeed ??= true;
      state.plans[a.id] = p;
      const run = dryRunT(a, p, state.tSec);
      state.planned[a.id] = run.points;
      endSec = Math.max(endSec, state.tSec + run.durationSec);
    }
    // The four fly off new references in the new formation (#3 off #2 in fighting wing, #4 off #3): the card reads them.
    if (four) for (const a of state.aircraft) if (a.ref != null) a.ref = plan.refs[a.id];
    state.trailSide = null; // the wait in trail after a break ends with the rejoin (TS-175)
    state.current = {
      key: `change:${to}`,
      // liveHand: a 2-ship change into echelon with Live chosen ends on the live wingman's hand-over test (events.js inBandAndSteady).
      change: { to: plan.to ?? to, side: plan.side, from: plan.from, liveHand: !four && LIVE_CLOSE.includes(plan.to ?? to) && state.closeWing === 'live', holdsPlan: four || Boolean(plan.holdsPlan), rejoining: plan.rejoining, rejoinKind: plan.rejoinKind, flying: plan.flying, maxBankDeg: plan.maxBankDeg, four, offStandard: plan.offStandard ?? null, chooser: plan.chooser ?? null, options: normOpts },
      dir: 0,
      label: plan.label,
      note: plan.note,
      firstId: null,
      shape: 'abreast',
      startSec: state.tSec,
      endSec,
      errorRun: null,
    };
    state.judged = null;
    state.errorOutcome = null;
    return true;
  }

  /**
   * A change between the close formations flown by the live close-in wingman (B3; spec 7c.3-7c.5, TS-231): echelon, route,
   * line astern and the corner, either side. He flies a short list of places in Lead's frame (supervisor.js stationChange)
   * at no more than the jogging pace, flowing through each place on the way and stopping on the last, with the deconfliction
   * guards; Lead flies straight on (at the close formations' speed if he is not at it). The path drawn ahead is flown ahead
   * at the press with the same law (as liveTurn). Done when he is on the last place, in band, closing under 5 kt, his bank
   * within 10° of Lead's and on the new side (events.js). from: { key, side }, the formation he is in.
   */
  function startLiveChange(from, to, changeOptions) {
    const [lead, wing] = state.aircraft;
    const sCur = from.side || state.lastSide || -1;
    const sTo = sideFor(to, changeOptions.side ?? 'keep', sCur);
    if (from.key === to && (to === 'astern' || sTo === sCur)) {
      state.refusal = `Already in ${FORMATIONS[to].label.toLowerCase()}.`;
      return false;
    }
    const places = stationChange(from.key, sCur, to, sTo);
    if (!places.length) {
      state.refusal = 'Nothing to change.';
      return false;
    }
    const curShell0 = ensureWingShell();
    const curShell = curShell0.pilotBias ? withShellPilotBias(curShell0, null) : curShell0;
    const baseShell = curShell.mode === 'close' && curShell.close
      ? curShell
      : handOver(curShell, 'close', {
          wingAc: wing,
          refSt: leadPointMassOf(lead, opts.blockFt),
          key: from.key,
          side: sCur,
        });
    const w1 = withChange(baseShell.close, places, to);
    const nextShell = syncShellWithLaw(baseShell, 'close', w1);
    // Lead holds close-formation cruise power (~57% torque for 200 KIAS at 8,000 ft; TS-248) without chopping power.
    const a = copyAircraft(lead);
    const p = { segments: [], holdKias: KIAS_OUTSIDE_LAB };
    let sSim = nextShell;
    let t = state.tSec;
    const every = Math.round(0.25 / STEP_SEC);
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    let done = false;
    for (let i = 1; t - state.tSec < CHANGE_LIMIT_SEC; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.close;
      t += STEP_SEC;
      if (i % every === 0) pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      if (!w.route && planDone(a, p) && settledOn(w, leadPointMassOf(a, opts.blockFt))) {
        done = true;
        break;
      }
    }
    if (!done) {
      state.refusal = `No safe change from here: #2 does not settle in ${FORMATIONS[to].label.toLowerCase()} inside ${Math.round(CHANGE_LIMIT_SEC / 60)} minutes.`;
      return false;
    }
    pts.push([t, sSim.close.st.pm.x, sSim.close.st.pm.y, sSim.close.st.pm.z - opts.blockFt]);
    setWingShell(nextShell);
    state.liveTrace = null;
    state.refusal = null;
    state.plans = { [lead.id]: { segments: [], holdKias: KIAS_OUTSIDE_LAB }, [wing.id]: { segments: [] } };
    state.planned = { [lead.id]: dryRunT(lead, state.plans[lead.id], state.tSec).points, [wing.id]: pts };
    state.trailSide = null;
    const side = (s) => (s > 0 ? ' left' : ' right');
    const label = `${FORMATIONS[to].label}${to === 'astern' ? '' : side(sTo)}`;
    const fromWord = `${FORMATIONS[from.key].label}${from.key === 'astern' ? '' : side(sCur)}`;
    const via = places.slice(0, -1).map((pl) => `${FORMATIONS[pl.key].label.toLowerCase()}${pl.key === 'astern' ? '' : side(pl.side)}`);
    state.current = {
      key: `change:${to}`,
      change: { to, side: sTo, from: from.key, live: true, liveHand: false, holdsPlan: false, rejoining: false, rejoinKind: 'none', flying: `${fromWord} to ${label} (station change, live)`, maxBankDeg: null, four: false, offStandard: state.errors ? { mode: state.errors.response } : null, chooser: null, options: changeOptions },
      dir: 0,
      label,
      note: `${fromWord} to ${label}: #2 flies it himself${via.length ? ` through ${via.join(', then ')}` : ''}, at no more than a jog (8 ft/s), passing below and behind Lead (SMM 12.20 paras 44-47).`,
      firstId: null,
      shape: 'abreast',
      startSec: state.tSec,
      endSec: t,
      errorRun: null,
      liveChange: true,
    };
    state.judged = null;
    state.errorOutcome = null;
    return true;
  }

  /**
   * A live 2-ship move into fighting wing on state.fwWing:
   *  - from a close formation (TS-241, Technique 8, TS-260): #2 hands over through shell.js handOver() carrying his live
   *    sightBuf, brakeArbiter, and lastOutput cross-fade onto state.fwWing, sets about 30% torque and speed brake, falls back
   *    down the spinner-to-wingtip line past route with a climb, then moves back into the cone onto the 50 ft stack (flowing
   *    across Lead's six for a cross-side or line-astern move);
   *  - from fighting wing to the other side (TS-244; SMM 12.29 para 69): #2 flows live across Lead's six outside 500 ft into
   *    the opposite cone via withFwSide without resetting his state or sight.
   * Lead sets fighting wing's 65% torque (TS-248). The path drawn ahead is flown ahead at the press with the same law.
   */
  function startLiveFwChange(from, changeOptions) {
    const [lead, wing] = state.aircraft;
    const sCur = from.side || state.lastSide || -1;
    const sTo = sideFor('fw', changeOptions.side ?? 'keep', sCur);
    const side = (s) => (s > 0 ? ' left' : ' right');
    const label = `${FORMATIONS.fw.label}${side(sTo)}`;
    const fromWord = `${FORMATIONS[from.key].label}${from.key === 'astern' ? '' : side(sCur)}`;
    const refSt0 = leadPointMassOf(lead, opts.blockFt);
    const curShell0 = ensureWingShell();
    const curShell = curShell0.pilotBias ? withShellPilotBias(curShell0, null) : curShell0;
    let nextShell;
    let flying;
    let note;
    if (from.key === 'fw') {
      if (sTo === sCur) {
        state.refusal = 'Already in fighting wing.';
        return false;
      }
      const baseShell = curShell.mode === 'fw' && curShell.fw && curShell.stationMode === 'fw'
        ? curShell
        : handOver(curShell, 'fw', { wingAc: wing, refSt: refSt0, targetSide: sTo });
      nextShell = syncShellWithLaw(baseShell, 'fw', withFwSide(baseShell.fw, sTo));
      flying = `${fromWord} to ${label} (side swap, live)`;
      note = `${fromWord} to ${label}: Lead holds ${FW_MOVE.cruiseTorquePct}% torque while #2 flows across Lead's six outside 500 ft into the opposite cone, keeping his live fighting-wing state (SMM 12.29 para 69).`;
    } else {
      nextShell = handOver(curShell, 'fw', {
        wingAc: wing,
        refSt: refSt0,
        targetSide: sTo,
        moveOut: { fromKey: from.key, fromSide: from.key === 'astern' ? 0 : sCur, side: sTo },
      });
      flying = `${fromWord} to ${label} (moving out, live)`;
      note = `${fromWord} to ${label}: Lead sets ${FW_MOVE.cruiseTorquePct}% torque while #2 sets about 30% torque and speed brake, falls back down the spinner-to-wingtip line past route with a climb, then moves straight back into the cone onto the 50 ft stack (SMM 12.27 para 57).`;
    }
    const a = copyAircraft(lead);
    const p = { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct };
    let sSim = nextShell;
    let t = state.tSec;
    const every = Math.round(0.25 / STEP_SEC);
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    let done = false;
    for (let i = 1; t - state.tSec < CHANGE_LIMIT_SEC; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.fw;
      t += STEP_SEC;
      if (i % every === 0) pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      if (planDone(a, p) && !w.moveOut && !w.sideSwap && (!sTo || w.lastSeen?.levelSide === sTo) && settledInFwCone(w, sTo)) {
        done = true;
        break;
      }
    }
    if (!done) {
      state.refusal = `No safe change from here: #2 does not settle in fighting wing inside ${Math.round(CHANGE_LIMIT_SEC / 60)} minutes.`;
      return false;
    }
    pts.push([t, sSim.fw.st.pm.x, sSim.fw.st.pm.y, sSim.fw.st.pm.z - opts.blockFt]);
    setWingShell(nextShell);
    state.fwTrace = null;
    state.refusal = null;
    state.plans = { [lead.id]: { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct }, [wing.id]: { segments: [] } };
    state.planned = { [lead.id]: dryRunT(lead, state.plans[lead.id], state.tSec).points, [wing.id]: pts };
    state.trailSide = null;
    state.current = {
      key: 'change:fw',
      change: { to: 'fw', side: sTo, from: from.key, live: true, liveHand: false, holdsPlan: false, rejoining: false, rejoinKind: 'none', flying, maxBankDeg: null, four: false, offStandard: state.errors ? { mode: state.errors.response } : null, chooser: null, options: changeOptions },
      dir: 0,
      label,
      note,
      firstId: null,
      shape: 'abreast',
      startSec: state.tSec,
      endSec: t,
      errorRun: null,
      fwLiveWing: true,
    };
    state.judged = null;
    state.errorOutcome = null;
    return true;
  }

  /**
   * A live 2-ship open-out into line abreast from fighting wing or close formation (Step 12.8, TS-263 item 3;
   * SMM 16.18 para 51, TS-88, TS-204, TS-241): Lead accelerates straight ahead to 220 KIAS at <= 80% torque while #2
   * flies T8 moving-out (from close formation, via shell.js 0.5 s cross-fade) directly into into-lab.js at ~365 ft slant,
   * or straight into into-lab.js from fighting wing, settling live in stationMode: 'lab', labState: 'abeam'.
   */
  function startLiveIntoLab(from, changeOptions = {}) {
    const [lead, wing] = state.aircraft;
    const sCur = from.side || sideOfTwo();
    const sTo = sideFor('lab', changeOptions.side ?? 'keep', sCur) || sCur;
    const spacingFt = changeOptions.spacingFt ?? state.spacingFt;
    const fromClose = LIVE_CLOSE.includes(from.key);
    const refSt0 = leadPointMassOf(lead, opts.blockFt);
    const curShell0 = ensureWingShell();
    const curShell = curShell0.pilotBias ? withShellPilotBias(curShell0, null) : curShell0;
    let nextShell;
    if (fromClose) {
      nextShell = handOver(curShell, 'fw', {
        wingAc: wing,
        refSt: refSt0,
        targetSide: sTo,
        moveOut: { fromKey: from.key, fromSide: from.key === 'astern' ? 0 : sCur, side: sTo, intoLab: true },
        openOutLab: { side: sTo, spacingFt },
      });
    } else {
      const baseShell = curShell.mode === 'fw' && curShell.fw
        ? curShell
        : handOver(curShell, 'fw', { wingAc: wing, refSt: refSt0, targetSide: sTo });
      nextShell = syncShellWithLaw(baseShell, 'fw', withOpenOutLab(baseShell.fw, {
        targetSide: sTo,
        spacingFt,
        fromClose: false,
      }));
    }
    const leadSegs = Math.abs(lead.kias - KIAS_LAB) > 0.5
      ? [speedSeg(lead.kias, KIAS_LAB, opts.blockFt)]
      : [];
    const leadPlan = { segments: leadSegs.map((s) => ({ ...s })), holdKias: KIAS_LAB };
    const a = copyAircraft(lead);
    const p = { segments: leadSegs.map((s) => ({ ...s })), holdKias: KIAS_LAB };
    let sSim = nextShell;
    let t = state.tSec;
    const every = Math.round(0.25 / STEP_SEC);
    const leadPts = [[t, lead.xFt, lead.yFt, lead.altAboveFt]];
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    const maxSec = 120;
    for (let i = 1; t - state.tSec < maxSec; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.fw;
      t = Math.round((t + STEP_SEC) / STEP_SEC) * STEP_SEC;
      if (i % every === 0) {
        leadPts.push([t, a.xFt, a.yFt, a.altAboveFt]);
        pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      }
      if (planDone(a, p) && settledOpenOutLab(w)) break;
    }
    if (leadPts[leadPts.length - 1][0] < t - 1e-6) {
      leadPts.push([t, a.xFt, a.yFt, a.altAboveFt]);
      pts.push([t, sSim.fw.st.pm.x, sSim.fw.st.pm.y, sSim.fw.st.pm.z - opts.blockFt]);
    }
    const sideWord = (s) => (s > 0 ? ' left' : ' right');
    const label = `${FORMATIONS.lab.label}${sideWord(sTo)}`;
    const fromLabel = FORMATIONS[from.key]?.label ?? 'Fighting wing';
    const fromWord = `${fromLabel}${from.key === 'astern' ? '' : sideWord(sCur)}`;
    const flying = `${fromWord} to ${label} (opening out, live)`;
    const note = fromClose
      ? `${fromWord} to ${label}: Lead accelerates to ${KIAS_LAB} KIAS at <= 80% torque while #2 moves out down the spinner-to-wingtip line, then opens out at MAX power with a dive back to Lead's height in line abreast (SMM 16.18 para 51).`
      : `${fromWord} to ${label}: Lead accelerates to ${KIAS_LAB} KIAS at <= 80% torque while #2 sets MAX power, angles out and trades height for speed, then turns parallel at Lead's height in line abreast (SMM 16.18 para 51).`;
    setWingShell(nextShell);
    state.fwTrace = null;
    state.refusal = null;
    state.plans = { [lead.id]: leadPlan, [wing.id]: { segments: [] } };
    state.planned = { [lead.id]: leadPts, [wing.id]: pts };
    state.trailSide = null;
    state.current = {
      key: 'change:lab',
      change: {
        to: 'lab',
        side: sTo,
        from: from.key,
        live: true,
        liveHand: false,
        holdsPlan: false,
        rejoining: false,
        rejoinKind: 'none',
        flying,
        maxBankDeg: null,
        four: false,
        offStandard: state.errors ? { mode: state.errors.response } : null,
        chooser: null,
        options: changeOptions,
      },
      dir: 0,
      label,
      note,
      firstId: null,
      shape: 'abreast',
      startSec: state.tSec,
      endSec: t,
      errorRun: null,
      liveIntoLab: { side: sTo, spacingFt },
    };
    state.judged = null;
    state.errorOutcome = null;
    return true;
  }

  /**
   * Shared Phase 1 -> Phase 2 hand-off at the rejoin decision gate (B4; spec 7d, TS-234, TS-247, TS-253, TS-254, TS-260):
   * used identically in the dry-run (startLiveRejoin) and live step() through shell.js handOver() so the path drawn ahead
   * equals the path flown (drawnMax = 0 ft).
   */
  function captureRejoinToCloseShell(leadAc, wingAc, shell, rjSpec) {
    const fwState = shell.fw;
    const captureSide = fwState.rejoinCaptureSide ?? (rjSpec.sTo || rjSpec.turnSide || 1);
    const targetSide = rjSpec.to === 'astern' ? 0 : (rjSpec.sTo || captureSide);
    const refSt = leadPointMassOf(leadAc, opts.blockFt);
    const rel = relativeTo(leadAc, wingAc);
    const captureRel = { fwd: rel.fwd, left: rel.left, up: (wingAc.altAboveFt ?? 0) - (leadAc.altAboveFt ?? 0) };
    const places = rejoinPlaces(rjSpec.to, captureSide, targetSide, rjSpec.kind, captureRel);
    return handOver(shell, 'close', {
      wingAc,
      refSt,
      key: rjSpec.to,
      side: targetSide || captureSide || 1,
      places,
      rejoin: true,
    });
  }

  /**
   * A live 2-ship straight-ahead rejoin (SARJ) or turning rejoin (HTRJ/TRJ) from line abreast, fighting wing, or post-break
   * trail (B4 & Step 12.8; spec 7d, SMM 12.24-12.27, 16.20 para 65b, TS-181-TS-187, TS-239, TS-247, TS-253, TS-263): Phase 1
   * flies on state.fwWing (htrj / sarj / trj / rejoin-overshoot) and hands at the decision gate onto state.liveWing with
   * rejoinPlaces (or settles cleanly into trail-cone fighting wing when to === 'fw').
   */
  function startLiveRejoin(from, to, changeOptions = {}) {
    state.refusal = null;
    state.errorOutcome = null;
    const [lead, wing] = state.aircraft;
    const fromLab = Boolean((from.key === 'lab' || isLiveLab()) && state.fwWing?.labState !== 'lead');
    const trail = !fromLab && from.key === 'other' && state.trailSide != null;
    const rawKind = changeOptions.rejoin === 'roll' ? 'into' : (changeOptions.rejoin ?? 'auto');
    const kind = rawKind === 'straight' ? 'sarj' : 'trj';
    const rel0 = relativeTo(lead, wing);
    const fromSide = trail
      ? state.trailSide
      : (from.side || (Math.abs(rel0.left) > 5 ? Math.sign(rel0.left) : 0) || state.fwWing?.job?.side || sideOfTwo());
    const away = kind === 'trj' && changeOptions.turn === 'away';
    const turnSide = kind === 'trj'
      ? (away ? -fromSide : fromSide)
      : (to === 'astern' ? fromSide : sideFor(to, changeOptions.side ?? 'keep', fromSide));
    const sTo = to === 'astern' ? 0 : sideFor(to, changeOptions.side ?? 'keep', kind === 'trj' ? turnSide : fromSide);
    const decisionFt = clampTrjDecisionFt(changeOptions.decisionFt ?? opts.trjDecisionFt ?? LIVE_DEFAULTS.trjDecisionFt);
    const rjSpec = { kind, to, sTo, turnSide, fromSide, away, trail, fromLab, spacingFt: state.spacingFt, decisionFt };

    const curShell0 = ensureWingShell();
    const curShell = curShell0.pilotBias ? withShellPilotBias(curShell0, null) : curShell0;
    const nextShell0 = curShell.mode === 'fw' && curShell.fw
      ? syncShellWithLaw(curShell, 'fw', withFwRejoin(curShell.fw, rjSpec))
      : handOver(curShell, 'fw', {
          wingAc: wing,
          refSt: leadPointMassOf(lead, opts.blockFt),
          targetSide: turnSide || fromSide,
          fwRejoin: rjSpec,
          ...(fromLab ? { stationMode: 'lab', labSpacingFt: state.spacingFt } : {}),
        });
    const every = Math.round(0.25 / STEP_SEC);

    const runDryPass = (leadSegs, maxSteps, recordPts, stopAt) => {
      const leadSim = copyAircraft(lead);
      const wingSim = copyAircraft(wing);
      const leadPlanSim = { segments: leadSegs.map((s) => ({ ...s })), holdKias: KIAS_OUTSIDE_LAB };
      let shellSim = nextShell0;
      let tSim = state.tSec;
      const leadPts = recordPts ? [[tSim, leadSim.xFt, leadSim.yFt, leadSim.altAboveFt]] : null;
      const wingPts = recordPts ? [[tSim, wingSim.xFt, wingSim.yFt, wingSim.altAboveFt]] : null;
      let done = false;
      for (let step = 1; step <= maxSteps; step++) {
        const refSt = leadPointMassOf(leadSim, opts.blockFt);
        flyStep(leadSim, leadPlanSim, tSim);
        let closeTrace = null;
        if (shellSim.mode === 'fw') {
          let nextSim = stepWingmanShell(shellSim, refSt).shell;
          let fwNext = nextSim.fw;
          if (to === 'fw' && !fwNext.rejoin && !fwNext.sideSwap && sTo && fwNext.job?.side !== sTo) {
            fwNext = withFwSide(fwNext, sTo);
            nextSim = syncShellWithLaw(nextSim, 'fw', fwNext);
          }
          shellSim = nextSim;
          applyTo(wingSim, fwNext);
          if (to !== 'fw' && fwNext.rejoinCaptureReady) {
            shellSim = captureRejoinToCloseShell(leadSim, wingSim, shellSim, rjSpec);
          }
        } else if (shellSim.mode === 'close') {
          const r = stepWingmanShell(shellSim, refSt);
          shellSim = r.shell;
          closeTrace = r.trace;
          applyTo(wingSim, shellSim.close);
        }
        tSim = Math.round((tSim + STEP_SEC) / STEP_SEC) * STEP_SEC;
        if (recordPts && step % every === 0) {
          leadPts.push([tSim, leadSim.xFt, leadSim.yFt, leadSim.altAboveFt]);
          wingPts.push([tSim, wingSim.xFt, wingSim.yFt, wingSim.altAboveFt]);
        }
        const fwSim = shellSim.mode === 'fw' ? shellSim.fw : null;
        const closeSim = shellSim.mode === 'close' ? shellSim.close : null;
        if (stopAt(step, tSim, leadSim, wingSim, leadPlanSim, fwSim, closeSim, closeTrace)) {
          done = true;
          break;
        }
      }
      if (recordPts && leadPts[leadPts.length - 1][0] < tSim - 1e-6) {
        leadPts.push([tSim, leadSim.xFt, leadSim.yFt, leadSim.altAboveFt]);
        wingPts.push([tSim, wingSim.xFt, wingSim.yFt, wingSim.altAboveFt]);
      }
      return { done, endSec: tSim, leadPts, wingPts };
    };

    const makeFinishTest = () => {
      let relPrev = null;
      return (_step, tSim, leadSim, wingSim, leadPlanSim, fwSim, closeSim) => {
        if (to === 'fw') {
          return Boolean(
            fwSim && fwSim.stationMode === 'fw' && !fwSim.moveOut && !fwSim.sideSwap && !fwSim.rejoin
            && (!sTo || fwSim.lastSeen?.levelSide === sTo)
            && planDone(leadSim, leadPlanSim)
            && settledInFwCone(fwSim, sTo)
            && (!fromLab || (Math.abs(wingSim.kias - leadSim.kias) <= 1.5 && Math.abs(wingSim.bankDeg) <= 4)),
          );
        }
        if (fwSim || !closeSim || (closeSim.route && closeSim.route.i < closeSim.route.places.length - 1)) return false;
        if (!planDone(leadSim, leadPlanSim)) return false;
        const rel = relativeTo(leadSim, wingSim);
        const prev = relPrev;
        relPrev = { fwd: rel.fwd, left: rel.left, up: wingSim.altAboveFt - leadSim.altAboveFt, tSec: tSim };
        if (!prev) return false;
        const dtSec = Math.max(STEP_SEC, tSim - prev.tSec);
        const closureFtps = Math.hypot(rel.fwd - prev.fwd, rel.left - prev.left, relPrev.up - prev.up) / dtSec;
        if (closureFtps > STEADY.closureKt * KT_TO_FTPS) return false;
        if (Math.abs(wingSim.bankDeg - leadSim.bankDeg) > STEADY.bankOffDeg) return false;
        if (sTo !== 0 && Math.sign(rel.left) !== sTo) return false;
        if (!settledOn(closeSim, leadPointMassOf(leadSim, closeSim.blockFt))) return false;
        return judge([leadSim, wingSim], { key: to, side: sTo }, { spacingFt: state.spacingFt }).inBand;
      };
    };

    let leadSegs;
    let pass;
    let turnedDeg = 0;

    // Lead sets close-formation 200 KIAS cruise power (~57% torque at 8,000 ft; TS-248) rather than chopping to 20% torque in front of #2.
    if (kind === 'sarj') {
      leadSegs = [];
      const sarjCapSec = Math.max(CHANGE_LIMIT_SEC, FW_WING.sarj.maxRunSec);
      const maxSteps = Math.round((sarjCapSec + 60) / STEP_SEC);
      pass = runDryPass(leadSegs, maxSteps, true, makeFinishTest());
      if (!pass.done) {
        state.refusal = `No safe straight-ahead rejoin from here: #2 does not settle in ${FORMATIONS[to].label.toLowerCase()} inside ${Math.round(sarjCapSec / 60)} minutes.`;
        return false;
      }
    } else {
      const pre = [];
      const into = leadTurnInto({ lead, pre, s: turnSide, bankDeg: REJOIN.leadBankDeg, t0: state.tSec, record: recordFlight, holdSpeed: false, holdKias: KIAS_OUTSIDE_LAB });
      const longSegs = [...pre, ...leadTurnSegs(lead.headingRad, turnSide, 4 * 170 * DEG, REJOIN.leadBankDeg, false)];
      const trjCapSec = Math.max(CHANGE_LIMIT_SEC, FW_WING.trj.maxRunSec);
      const maxSteps1 = Math.round(trjCapSec / STEP_SEC);
      let inStep = null;
      let bestLastStep = null;
      let bestLastDev = Infinity;
      let bestCloseStep = null;
      let bestCloseDev = Infinity;
      let firstFwFreeStep = null;
      let prevPlaceI = null; // the place the trace was read against: a step that moves on to a new place still reports the old one's deviation

      runDryPass(longSegs, maxSteps1, false, (step, _tSim, leadSim1, _wingSim1, _leadPlanSim1, fwSim1, closeSim1, closeTrace) => {
        if (to === 'fw') {
          const fwReadyForRollout = Boolean(
            fwSim1 && !fwSim1.sideSwap && (!fwSim1.rejoin || (fromLab && fwSim1.picker?.activeId === 'trj')),
          );
          if (fwReadyForRollout) {
            if (!fwSim1.rejoin && firstFwFreeStep === null) firstFwFreeStep = step;
            const s1 = fwSim1.lastSeen;
            const expectedSide = fwSim1.rejoin ? (fwSim1.rejoin.turnSide || sTo) : sTo;
            const inConeTurn = Boolean(
              s1 && (!expectedSide || s1.levelSide === expectedSide)
              && s1.slant >= (fromLab ? 660 : 525) && s1.slant <= 920
              && s1.sweepDeg >= 31 && s1.sweepDeg <= 59
              && Math.abs(s1.closure) <= FW_WING.trj.fwDoneClosureFtps,
            );
            if ((!fwSim1.rejoin && settledInFwCone(fwSim1, sTo)) || inConeTurn) {
              inStep = step;
              return true;
            }
          }
          return false;
        }
        if (closeSim1 && closeTrace) {
          const devFt = Math.hypot(closeTrace.dev.plane, closeTrace.dev.line, closeTrace.dev.along);
          const rateFtps = Math.hypot(closeTrace.rate.plane, closeTrace.rate.line, closeTrace.rate.along);
          if (devFt < bestCloseDev) {
            bestCloseDev = devFt;
            bestCloseStep = step;
          }
          const placeI = closeSim1.route ? closeSim1.route.i : Infinity;
          const movedOn = prevPlaceI !== null && placeI !== prevPlaceI;
          prevPlaceI = placeI;
          // movedOn: this step's trace is still against the place he just left (flowing through Route onto the
          // spinner-to-wingtip line would otherwise read as settled on the last place and roll Lead out early)
          const onLast = !movedOn && (!closeSim1.route || closeSim1.route.i >= closeSim1.route.places.length - 1);
          if (onLast && devFt < bestLastDev) {
            bestLastDev = devFt;
            bestLastStep = step;
          }
          if (onLast && (!closeSim1.route || settledOn(closeSim1, leadPointMassOf(leadSim1, opts.blockFt)) || (devFt <= 3 && rateFtps <= 1.5))) {
            inStep = step;
            return true;
          }
        }
        return false;
      });

      const settleStep = to === 'fw' ? (inStep ?? firstFwFreeStep) : (inStep ?? bestLastStep ?? bestCloseStep);
      if (settleStep == null) {
        state.refusal = `No safe turning rejoin from here: #2 does not reach ${FORMATIONS[to].label.toLowerCase()} inside ${Math.round(trjCapSec / 60)} minutes.`;
        return false;
      }
      // Lead's roll-out once #2 is in: the close formation telegraph (TS-209, "the roll-out is the same"; rates.js
      // telegraphRoll), never quicker than the gentler route roll-out when he ends in route. The echelon turn's quicker roll
      // (about 17°/s here) left #2 rising through Lead's plane and bunting to 0.5 G with 14° of bank the other way.
      const tRoll = telegraphRoll(REJOIN.leadBankDeg);
      const rollOutRoll = to === 'route'
        ? { maxRateDps: Math.min(tRoll.maxRateDps, RATE_SETS.close.routeRoll.maxRateDps), maxAccelDps2: Math.min(tRoll.maxAccelDps2, RATE_SETS.close.routeRoll.maxAccelDps2) }
        : tRoll;
      // planTo rolls him out on the heading Lead had turned by the step it is given, so the roll-out is centred on it; aim
      // it half a roll-out later so Lead starts rolling out as #2 arrives (the owner's ruling), not seconds before. Roll-out time for the bank at the roll's rate and build-up.
      const bankAbs = Math.abs(REJOIN.leadBankDeg);
      const rr = rollOutRoll.maxRateDps;
      const ra = rollOutRoll.maxAccelDps2;
      const rollOutSec = bankAbs > (rr * rr) / ra ? bankAbs / rr + rr / ra : 2 * Math.sqrt(bankAbs / ra);
      const lp = into.planTo(Math.max(20, settleStep + Math.round(rollOutSec / 2 / STEP_SEC)), rollOutRoll);
      leadSegs = lp.segments;
      turnedDeg = Math.round(lp.turned / DEG);
      pass = runDryPass(leadSegs, settleStep + Math.round(60 / STEP_SEC), true, makeFinishTest());
      if (!pass.done) {
        state.refusal = `No safe turning rejoin from here: #2 does not settle in ${FORMATIONS[to].label.toLowerCase()} after Lead's roll-out.`;
        return false;
      }
    }

    const sideWord = (s) => (s > 0 ? ' left' : ' right');
    const label = `${FORMATIONS[to].label}${to === 'astern' ? '' : sideWord(sTo)}`;
    const fromLabel = fromLab ? FORMATIONS.lab.label : (FORMATIONS[from.key]?.label ?? 'Aft');
    const fromWord = trail ? 'Trail after the break' : `${fromLabel}${sideWord(fromSide)}`;
    const howWord = kind === 'sarj'
      ? 'straight-ahead rejoin, live'
      : fromLab && !away
        ? 'hot turning rejoin, live'
        : `turning rejoin${away ? ' away' : ''}, live`;
    const flying = `${fromWord} to ${label} (${howWord})`;
    const note = kind === 'sarj'
      ? `${fromWord} to ${label}: live straight-ahead rejoin. Lead eases to ${KIAS_OUTSIDE_LAB} KIAS cruise power straight ahead while #2 collapses onto Lead's six, bids out around 500 ft onto the 30° line, and flows through the decision gate onto his slot (SMM 12.26 paras 62-63).`
      : `${fromWord} to ${label}: live ${fromLab && !away ? 'hot ' : ''}turning rejoin${away ? ' (Lead turning away)' : ''}. Lead holds ${REJOIN.leadBankDeg}° of bank (${turnedDeg}°) at ${KIAS_OUTSIDE_LAB} KIAS cruise power until #2 reaches his slot, then rolls out smoothly while #2 settles (SMM 16.20 para 65b, 12.24 paras 54-59).`;

    setWingShell(nextShell0);
    state.fwTrace = null;
    state.plans = { [lead.id]: { segments: leadSegs.map((s) => ({ ...s })), holdKias: KIAS_OUTSIDE_LAB }, [wing.id]: { segments: [] } };
    state.planned = { [lead.id]: pass.leadPts, [wing.id]: pass.wingPts };
    state.trailSide = null;
    state.current = {
      key: `change:${to}`,
      change: {
        to,
        side: sTo,
        from: fromLab ? 'lab' : from.key,
        live: true,
        liveHand: false,
        holdsPlan: false,
        rejoining: true,
        rejoinKind: kind === 'sarj' ? 'straight' : 'into',
        flying,
        maxBankDeg: null,
        four: false,
        offStandard: state.errors ? { mode: state.errors.response } : null,
        chooser: null,
        options: changeOptions,
      },
      dir: 0,
      label,
      note,
      firstId: null,
      shape: 'abreast',
      startSec: state.tSec,
      endSec: pass.endSec,
      errorRun: null,
      liveRejoin: rjSpec,
      fwLiveWing: to === 'fw',
    };
    state.judged = null;
    return true;
  }

  /**
   * One of Lead's fighting wing moves with #2 on the live wingman's fighting wing technique (B5, TS-233, TS-244; spec 7e):
   * Lead flies his plan (formation-turns.js fwLeadPlan), #2 carries his continuous state.fwWing state on off what he sees of
   * Lead each step (fighting-wing.js), and Lead never waits for him (spec 7e.10). Once Lead's plan and height profile are
   * done, the move finishes as soon as #2 has settled in the cone (capped at FW_LIVE.settleSec), keeping state.fwWing alive.
   */
  function pressFwLive(key, dir, _c, refuse) {
    const [lead, wing] = state.aircraft;
    const bankDeg = bankDegFor(opts.fluidBank);
    const lp = fwLeadPlan(lead, key, dir, state.tSec, bankDeg, opts.blockFt);
    if (!lp.ok) return refuse(lp.reason);
    const leadPlan = { segments: lp.segments.map((x) => ({ ...x })), profile: lp.profile, roll: lp.roll, cruiseTorquePct: lp.cruiseTorquePct };
    const curShell0 = ensureWingShell();
    const curShell = state.errors?.response === 'fix' && curShell0.pilotBias?.active && curShell0.pilotBias.mode === 'wait'
      ? withShellPilotBias(curShell0, activateFixOnManoeuvre(curShell0.pilotBias))
      : curShell0;
    const baseShell = curShell.mode === 'fw' && curShell.fw && curShell.stationMode === 'fw'
      ? curShell
      : handOver(curShell, 'fw', {
          wingAc: wing,
          refSt: leadPointMassOf(lead, opts.blockFt),
          targetSide: sideOfTwo(),
        });
    const rawFw = baseShell.fw;
    const baseFw = rawFw.customStation ? clearFwStation(rawFw) : rawFw;
    const w0 = baseFw.rejoin ? { ...baseFw, rejoin: null, rejoinCaptureReady: false, rejoinCaptureSide: null } : baseFw;
    const nextShell = w0 === rawFw ? baseShell : syncShellWithLaw(baseShell, 'fw', w0);
    // The path ahead, flown ahead: Lead's plan and #2's law together on copies.
    const a = copyAircraft(lead);
    const p = { segments: leadPlan.segments.map((x) => ({ ...x })), profile: leadPlan.profile, roll: leadPlan.roll, cruiseTorquePct: leadPlan.cruiseTorquePct };
    let sSim = nextShell;
    let t = state.tSec;
    let doneAt = null;
    const leadDone = () => {
      if (!planDone(a, p)) return false;
      const legs = p.profile ?? [];
      if (a.pmLead && a.pmLead.plan === p) {
        return legs.every((leg) => (!leg.table && !leg.dive && leg.toFt !== leg.fromFt ? a.pmLead.hold?.doneLeg === leg : t >= leg.t1))
          && !a.pmLead.hold?.climb && Math.abs(a.climbFtps ?? 0) < 1;
      }
      return legs.every((leg) => t >= leg.t1) && !p.levelOff && Math.abs(a.climbFtps ?? 0) < 1;
    };
    const every = Math.round(0.25 / STEP_SEC);
    const leadPts = [[t, lead.xFt, lead.yFt, lead.altAboveFt]];
    const pts = [[t, wing.xFt, wing.yFt, wing.altAboveFt]];
    for (let i = 1; t - state.tSec < FW_LIVE.maxSec; i++) {
      const refSt = leadPointMassOf(a, opts.blockFt);
      flyStep(a, p, t);
      sSim = stepWingmanShell(sSim, refSt).shell;
      const w = sSim.fw;
      t += STEP_SEC;
      if (i % every === 0) {
        leadPts.push([t, a.xFt, a.yFt, a.altAboveFt]);
        pts.push([t, w.st.pm.x, w.st.pm.y, w.st.pm.z - opts.blockFt]);
      }
      if (doneAt === null && leadDone()) doneAt = t;
      if (doneAt !== null && (settledInFwCone(w) || t - doneAt >= FW_LIVE.settleSec)) break;
    }
    leadPts.push([t, a.xFt, a.yFt, a.altAboveFt]);
    pts.push([t, sSim.fw.st.pm.x, sSim.fw.st.pm.y, sSim.fw.st.pm.z - opts.blockFt]);
    setWingShell(nextShell);
    state.fwTrace = null;
    state.plans = { [lead.id]: leadPlan, [wing.id]: { segments: [] } };
    state.planned = { [lead.id]: leadPts, [wing.id]: pts };
    const label = `${FW_MOVES[key].label}${FW_MOVES[key].sided ? (dir > 0 ? ' left' : ' right') : ''}`;
    state.current = {
      key: `fw:${key}`, dir: FW_MOVES[key].sided ? dir : 0, label,
      note: `Fighting wing: Lead flies ${fwMoveWords(key, dir, bankDeg)}. #2 flies it live: he reads Lead 0.4 s late, steers by pursuit on Lead's path, and his guard keeps him outside 500 ft slant, making the miss below Lead (above only if already more than 100 ft above). Lead never waits.`,
      firstId: null, shape: 'formation', formationTurn: { key: 'fw', side: state.lastSide }, fwMove: true, fwLive: null, fwLiveWing: true,
      flag: null, startSec: state.tSec, endSec: t, errorRun: null, gWarm: null,
    };
    state.queued = null;
    state.judged = null;
    state.refusal = null;
    state.errorOutcome = null;
    return 'started';
  }

  /**
   * Fluid manoeuvring (spec section 10.3, TS-57): from fighting wing only, 2-ship only for now. The session flies both
   * aircraft until Terminate brings #2 back to his fighting wing slot. Returns false with state.refusal when it can't start.
   */
  function startFluid() {
    if (state.aircraft.length > 2) {
      state.refusal = 'Fluid manoeuvring for the 4-ship comes later.';
      return false;
    }
    if (!isLiveFw() && whereNow().key !== 'fw') {
      state.refusal = 'Fluid manoeuvring starts from fighting wing; change to fighting wing first.';
      return false;
    }
    const [lead, wing] = state.aircraft;
    const session = createFluidSession(lead, wing, state.tSec, { blockFt: opts.blockFt, rangeFt: opts.fluidRangeFt, bank: opts.fluidBank });
    const shell = ensureWingShell();
    if (shell) detachToExternal(shell);
    else {
      state.liveWing = null;
      state.liveTrace = null;
      state.fwWing = null;
      state.fwTrace = null;
    }
    state.fluid = { session, readouts: null, prev: null };
    state.plans = Object.fromEntries(state.aircraft.map((a) => [a.id, { segments: [] }]));
    state.planned = session.planned();
    state.current = {
      key: 'fluid',
      fluid: true,
      dir: 0,
      label: 'Fluid manoeuvring',
      note: 'Lead turns away from #2 at 30°, then at MAX; #2 collapses into the cone.',
      firstId: null,
      shape: 'formation',
      startSec: state.tSec,
      endSec: Infinity,
      errorRun: null,
    };
    state.judged = null;
    state.refusal = null;
    state.errorOutcome = null;
    return true;
  }

  /**
   * A Change formation press in fluid manoeuvring or its Terminate (the owner's ruling; TS-86): the session ends and the change is planned from where the
   * pair is, like any press mid-move (TS-78). Refused, with fluid going on, only while Lead is far from level (a loop's
   * top, a wingover): planned from there the change would start from an attitude the planners don't fly.
   */
  function changeFromFluid(to, options) {
    const lead = state.aircraft[0];
    const climbDeg = Math.atan2(lead.climbFtps ?? 0, Math.max(lead.tasFtps, 1)) / DEG;
    if (Math.abs(lead.bankDeg) > FLUID_CHANGE_MAX_BANK_DEG || Math.abs(climbDeg) > FLUID_CHANGE_MAX_CLIMB_DEG) {
      state.refusal = 'Lead is in the vertical; press again once he is back near level.';
      return 'refused';
    }
    const f = state.fluid;
    const cur = state.current;
    state.fluid = null;
    state.current = null;
    if (startChange(to, options)) return 'started';
    state.fluid = f;
    state.current = cur;
    return 'refused';
  }

  /** The end of fluid manoeuvring: back in fighting wing, judged against its band (spec section 10 table). */
  function finishFluid() {
    state.fluid = null;
    state.plans = Object.fromEntries(state.aircraft.map((a) => [a.id, { segments: [] }]));
    const j = judge(state.aircraft, { key: 'fw' }, { spacingFt: state.spacingFt });
    state.judged = { label: 'Fluid manoeuvring, terminated', shape: 'formation', labels: j.inBand ? ['IN POSITION'] : j.labels, text: j.text, tone: j.tone };
    state.current = null;
    state.planned = {};
    state.flown++;
    whereNow();
    startLiveWing();
    startFwLiveWing();
  }

  function finish() {
    const [lead, wing] = state.aircraft;
    // A change into a close formation, fighting wing, or line abreast hands #2 to the live wingman there (B3, TS-244, TS-262), whatever the classifier reads at the line.
    const into = state.current.change && LIVE_CLOSE.includes(state.current.change.to) ? { key: state.current.change.to, side: state.current.change.side } : null;
    const intoFw = state.current.change?.to === 'fw' ? { key: 'fw', side: state.current.change.side } : null;
    const intoLab = state.current.change?.to === 'lab' ? { key: 'lab', side: state.current.change.side } : null;
    // The four hold the formation they have just flown to or turned in, whatever the classifier reads at the line.
    const fourInto = state.aircraft.length !== 4 ? null
      : fourLive.at() ?? (state.current.change ? { key: state.current.change.to, side: state.current.change.side } : null);
    const wasLabTurn = Boolean(state.current.labLiveWing);
    const wasFwTurn = Boolean(state.current.fwLiveWing);
    if (state.current.change) {
      // A change of formation is judged against the target formation's band in the spec table (section 10; the four:
      // design section 7, each link against the aircraft it flies off).
      const c = state.current.change;
      const j = judge(state.aircraft, { key: c.to, side: c.side }, { spacingFt: state.spacingFt });
      state.judged = { label: state.current.label, shape: 'formation', labels: j.inBand ? ['IN POSITION'] : j.labels, text: j.text, tone: j.tone, ...(c.four ? { ships: j.ships } : {}) };
      // A change flown from a training error's start (TS-62) says on the card how #2 dealt with it.
      if (c.offStandard) state.errorOutcome = offStandardOutcome(c.offStandard, j.inBand, state.current.label);
      // A line abreast move in the band (TS-98) leaves #2 off the 5,000 ft picture; the next turn treats that as where he
      // starts from, and Smart wingman fixes it there or carries it, as for a set error (the owner's ruling: the next move ends in position).
      if (state.current.key === `change:${MOVE_IN_BAND_KEY}` && c.to === 'lab') {
        const at = placeNow(lead, wing);
        const side = Math.sign(state.slot.left) || 1;
        state.errors = { ...(state.errors ?? { timingSec: 0, speedKias: 0, random: false }), foreFt: at.fwd - state.slot.fwd, spacingFt: side * at.left - Math.abs(state.slot.left), heightFt: at.alt, response: responseOf(opts), fixNow: false };
        const s0 = getWingShell();
        if (s0 && opts.fwWing === 'live') {
          setWingShell(withShellPilotBias(s0, createPilotBias(state.errors, resolveFixTools(opts))));
        }
      }
    } else if (state.current.gWarm) {
      // G-warm ends in line abreast at the tightened gap (AFM8 brief p.16 item 5); that gap is the four's from now on.
      const g = state.current.gWarm;
      state.spacingFt = g.spacingAfter;
      state.judged = { label: state.current.label, ...judge(state.aircraft, { shape: 'abreast' }, { spacingFt: state.spacingFt }), gFlown: gFlownWords(g) };
    } else if (state.current.formationTurn) {
      // A turn in fighting wing or a close formation ends judged against that formation (spec section 10 table; the four, link by link).
      const ft = state.current.formationTurn;
      const four = state.aircraft.length > 2;
      // Fluid 4: the elements against the line abreast roll-out, the wingmen in the cone on their leaders (judgeFluid4).
      const f4 = ft.key === 'fluid4' ? judgeFluid4(state.aircraft, MANOEUVRES[state.current.key]?.kind === 'together' && MANOEUVRES[state.current.key].turnDeg > 30 && MANOEUVRES[state.current.key].turnDeg < 180 ? 'trail' : 'abreast', state.spacingFt) : null;
      const at4 = fourLive.at();
      const j = f4 ? { inBand: f4.labels[0] === 'IN POSITION', labels: f4.labels, text: `Fluid 4: ${f4.labels.join(', ')}.`, tone: f4.labels[0] === 'IN POSITION' ? 'good' : 'caution', ships: f4.ships } : judge(state.aircraft, { key: ft.key, side: ft.key === 'offsetBox' ? sideOfTwo() : at4?.side ?? ft.side }, { spacingFt: state.spacingFt }); // the box's turns swap #2's side (TS-135)
      state.judged = { label: state.current.label, shape: 'formation', labels: j.inBand ? ['IN POSITION'] : j.labels, text: j.text, tone: j.tone, ...(four ? { ships: j.ships } : {}) };
      if (four && ft.key === 'offsetBox') {
        const [L, , three, fourShip] = state.aircraft;
        const s = sideOfTwo();
        const r3 = relativeTo(L, three);
        const r4 = relativeTo(L, fourShip);
        const slotAcross = s * state.spacingFt / 2;
        const fourInSlot = Math.abs(r4.left - slotAcross) < Math.abs(r3.left - slotAcross);
        if (fourInSlot) {
          fourShip.ref = 1;
          three.ref = 4;
        } else {
          three.ref = 1;
          fourShip.ref = 3;
        }
      }
    } else {
      state.judged = { label: state.current.label, ...judge(state.aircraft, { shape: state.current.shape }, { spacingFt: state.spacingFt }) };
      if (state.current.errorRun) {
        if (state.current.errorRun.peakG > 3.05 && !state.current.errorRun.flags.some((f) => f.includes('3 G'))) {
          state.current.errorRun.flags.push(`flies ${state.current.errorRun.peakG.toFixed(1)} G, more than the 3 G standard (SMM 16.18 para 50)`);
        }
        state.errorOutcome = outcomeOf(state.current.errorRun, lead, wing, state.current.label);
        // After a full-power turn the speed is still coming back (TS-204) and #2's fix is planned to that end: judged again then.
        const resetting = state.aircraft.some((a) => state.plans[a.id]?.segments.some((seg) => seg.background));
        if (resetting && !wasLabTurn) state.errorOutcome.rejudge = { run: state.current.errorRun, label: state.current.label };
      }
    }
    state.current = null;
    state.planned = {};
    state.flown++;
    if (wasLabTurn && isLiveLab()) {
      let s = getWingShell();
      if (s?.mode === 'fw' && s.fw?.labTurn) {
        const rel = relativeTo(lead, wing);
        const nextLabState = Math.abs(rel.left) >= Math.abs(rel.fwd) ? 'abeam' : (rel.fwd >= 0 ? 'lead' : 'trail');
        s = setWingShell(syncShellWithLaw(s, 'fw', clearLabTurn(s.fw, nextLabState)));
      }
      if (s?.pilotBias?.active && s.pilotBias.current?.timingSec) {
        setWingShell(withShellPilotBias(s, consumeTurnTimingBias(s.pilotBias)));
      }
    } else if (wasFwTurn && isLiveFw()) {
      const s = getWingShell();
      if (s?.pilotBias?.active && s.pilotBias.current?.timingSec) {
        setWingShell(withShellPilotBias(s, consumeTurnTimingBias(s.pilotBias)));
      }
    }
    whereNow();
    if (state.queued) {
      const next = state.queued;
      state.queued = null;
      if (next.change) startChange(next.change.to, next.change.options);
      else {
        const why = refuseMove(next.key, next.dir);
        if (why) state.refusal = why;
        else start(next.key, next.dir);
      }
    }
    fourLive.hold(fourInto);
    startLiveWing(into);
    if (!intoLab) startFwLiveWing(intoFw);
    if (!intoFw) startLabLiveWing(intoLab);
    if (!state.current && (state.liveWing || isLiveFw()) && state.plans[lead.id]?.holdSpeed) {
      state.plans[lead.id] = { ...state.plans[lead.id], holdSpeed: false };
    }
  }

  /**
   * With Live chosen at the last press (B1, TS-226), the pair idle in a close formation (echelon in B1 and B2; route, line
   * astern and the corner since B3, TS-231): the close-in wingman flies #2 from here, from the motion the manoeuvre left him
   * (wingman.js startFrom, bumpless: spec 7b.6d item 2). What is left of #2's plan (the held poses' tail) is dropped, so the
   * next press plans him from where he is. The next press hands him back (step()). into: { key, side }, the close formation
   * a change has just ended in (else where the classifier says the pair is).
   */
  function startLiveWing(into = null) {
    if (state.closeWing !== 'live' || state.aircraft.length !== 2 || state.current || state.fluid || state.liveWing) return;
    const where = into ?? whereNow();
    if (!LIVE_CLOSE.includes(where.key)) return;
    const [lead, wing] = state.aircraft;
    state.plans[wing.id] = { segments: [] };
    state.plans[lead.id] = { segments: [], holdKias: KIAS_OUTSIDE_LAB };
    const refSt = leadPointMassOf(lead, opts.blockFt);
    const side = where.side || sideOfTwo();
    const existing = getWingShell();
    const nextShell = existing
      ? handOver(existing, 'close', { wingAc: wing, refSt, key: where.key, side })
      : resetWingmanShell(wing, refSt, { blockFt: opts.blockFt, mode: 'close', key: where.key, side });
    setWingShell(nextShell);
  }

  /**
   * Continuous live #2 in fighting wing (TS-244, TS-260, TS-264; spec 7e): when the pair is idle in fighting wing with fwWing 'live',
   * #2 stays on state.fwWing (carrying any active pilotBias across training-error runs) and Lead holds fighting wing's 65% torque
   * (TS-248). If fighting-wing mode is already running, its state and sight are preserved across finish().
   */
  function startFwLiveWing(into = null, pilotBias = undefined) {
    if (opts.fwWing !== 'live' || state.aircraft.length !== 2 || state.current || state.fluid) return;
    if (isLiveLab() && !into) return;
    const [lead, wing] = state.aircraft;
    if (isLiveFw()) {
      state.plans[wing.id] = { segments: [] };
      state.plans[lead.id] = { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct };
      return;
    }
    const where = into ?? whereNow();
    if (where.key !== 'fw') return;
    state.plans[wing.id] = { segments: [] };
    state.plans[lead.id] = { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct };
    const refSt = leadPointMassOf(lead, opts.blockFt);
    const targetSide = where.side || sideOfTwo();
    const existing = getWingShell();
    const nextShell = existing
      ? handOver(existing, 'fw', { wingAc: wing, refSt, targetSide, ...(pilotBias !== undefined ? { pilotBias } : {}) })
      : resetWingmanShell(wing, refSt, { blockFt: opts.blockFt, mode: 'fw', targetSide, ...(pilotBias !== undefined ? { pilotBias } : {}) });
    setWingShell(nextShell);
  }

  /**
   * Continuous live #2 in line abreast (Step 12.8 TS-262, Step 12.9 TS-264): when the 2-ship is idle in LAB with fwWing 'live',
   * #2 stays on stationMode: 'lab' (including post-In place 90 trail/lead and training-error pilotBias) while preserving any ongoing
   * Lead background backToSpeed segment or speed profile (Pro Gap #1).
   */
  function startLabLiveWing(into = null, pilotBias = undefined) {
    if (opts.fwWing !== 'live' || state.aircraft.length !== 2 || state.current || state.fluid) return;
    if (isLiveFw() && !into) return;
    const [lead, wing] = state.aircraft;
    if (isLiveLab()) {
      state.plans[wing.id] = { segments: [] };
      if (!hasLeadPlanWork(state.plans[lead.id])) state.plans[lead.id] = { segments: [], holdKias: KIAS_LAB };
      return;
    }
    const where = into ?? whereNow();
    if (where.key !== 'lab') return;
    state.plans[wing.id] = { segments: [] };
    if (!hasLeadPlanWork(state.plans[lead.id])) state.plans[lead.id] = { segments: [], holdKias: KIAS_LAB };
    const refSt = leadPointMassOf(lead, opts.blockFt);
    const targetSide = where.side || sideOfTwo();
    const existing = getWingShell();
    const nextShell = existing
      ? handOver(existing, 'fw', {
          wingAc: wing,
          refSt,
          targetSide,
          stationMode: 'lab',
          labState: 'abeam',
          labSpacingFt: state.spacingFt,
          ...(pilotBias !== undefined ? { pilotBias } : {}),
        })
      : resetWingmanShell(wing, refSt, {
          blockFt: opts.blockFt,
          mode: 'fw',
          targetSide,
          stationMode: 'lab',
          labState: 'abeam',
          labSpacingFt: state.spacingFt,
          ...(pilotBias !== undefined ? { pilotBias } : {}),
        });
    setWingShell(nextShell);
  }

  /**
   * With nothing being flown, every aircraft straight and level and its plan done, a wingman holds Lead's heading as a
   * pilot holds his place: a change counts as done once he is in his band and steady (under 5 kt against his place), so he
   * can finish a fraction of a degree off Lead's heading, and flown on straight that took him across the formation (the owner's ruling: after route to echelon "drift all the way into the lead aircraft"). Within IDLE_TRIM.offRad of
   * Lead's heading he eases onto it at IDLE_TRIM.rateRad a second, too slow to see, and onto his speed the same way.
   */
  function holdStationIdle() {
    if (state.current || state.fluid || state.fourLive) return;
    const lead = state.aircraft[0];
    // The heading trim runs through a reset to speed after a tactical turn too (TS-204); the speed trim waits for its end.
    if (lead.bankDeg !== 0 || !planDoneBut(lead, state.plans[lead.id])) return;
    for (const a of state.aircraft.slice(1)) {
      if ((state.liveWing || state.fwWing) && a.id === 2) continue; // the live wingman holds his own place (B1, TS-244)
      if (a.bankDeg !== 0 || !planDoneBut(a, state.plans[a.id])) continue;
      if (holdCloseSide(lead, a)) {
        if (planDone(lead, state.plans[lead.id]) && planDone(a, state.plans[a.id])) holdCloseFore(lead, a);
        continue;
      }
      const off = Math.atan2(Math.sin(a.headingRad - lead.headingRad), Math.cos(a.headingRad - lead.headingRad));
      if (Math.abs(off) > IDLE_TRIM.offRad) continue;
      const trim = IDLE_TRIM.rateRad * STEP_SEC;
      a.headingRad = Math.abs(off) <= trim ? lead.headingRad : a.headingRad - Math.sign(off) * trim;
      // and his speed the same way, so he doesn't creep fore or aft
      const dk = a.kias - lead.kias;
      const kTrim = IDLE_TRIM.ktps * STEP_SEC;
      if (!planDone(lead, state.plans[lead.id]) || !planDone(a, state.plans[a.id])) continue;
      if (holdCloseFore(lead, a)) continue;
      if (dk !== 0 && Math.abs(dk) <= IDLE_TRIM.offKt) setKias(a, Math.abs(dk) <= kTrim ? lead.kias : a.kias - Math.sign(dk) * kTrim);
    }
  }

  /**
   * Held #2 idle in a close formation (the pair): he holds his place fore and aft as well as Lead's speed, at any speed
   * difference. The tracker can end a Held change 2 kt fast, in band and steady by its own test, and the speed trim
   * above acted only within 2 kt and never on where he was: at 1.95 kt he crept 18 ft forward, nose over Lead's tail in
   * line astern, and at 2.03 kt he never stopped (232 ft in a minute, through Lead; found in B3, 14 Oct 2026). His speed
   * eases toward Lead's plus CLOSE_HOLD.ktPerFt for each foot he is behind his place (at most CLOSE_HOLD.maxKt), at
   * CLOSE_HOLD.ktps. Returns true when it held him (the plain trim then stays out).
   */
  function holdCloseFore(lead, a) {
    if (state.aircraft.length !== 2) return false;
    const where = whereNow();
    if (!LIVE_CLOSE.includes(where.key)) return false;
    const place = pairSlot(where.key, where.side || sideOfTwo());
    const behindFt = place.fwd - relativeTo(lead, a).fwd; // + when he is behind his place
    if (Math.abs(behindFt) > CLOSE_HOLD.withinFt) return false;
    const want = lead.kias + Math.max(-CLOSE_HOLD.maxKt, Math.min(CLOSE_HOLD.maxKt, CLOSE_HOLD.ktPerFt * behindFt));
    const step = CLOSE_HOLD.ktps * STEP_SEC;
    const d = want - a.kias;
    if (d !== 0) setKias(a, Math.abs(d) <= step ? want : a.kias + Math.sign(d) * step);
    return true;
  }

  /**
   * Held #2 idle in a close formation, sideways (with holdCloseFore): his heading eases toward Lead's plus a fraction of a
   * degree toward his place, CLOSE_HOLD.radPerFt for each foot out of it (at most CLOSE_HOLD.maxRad), at the idle trim's
   * rate. A change ended a fraction of a degree off Lead's heading and the trim, slow to keep it unseen, let him creep
   * 19 ft across in a minute from line astern (B3, 14 Oct 2026). Returns true when it held him.
   */
  function holdCloseSide(lead, a) {
    if (state.aircraft.length !== 2) return false;
    const where = whereNow();
    if (!LIVE_CLOSE.includes(where.key)) return false;
    const place = pairSlot(where.key, where.side || sideOfTwo());
    const rel = relativeTo(lead, a);
    if (Math.hypot(place.fwd - rel.fwd, place.left - rel.left) > CLOSE_HOLD.withinFt) return false;
    // further left (+) wanted: a heading left of Lead's (headingRad counts anticlockwise, manoeuvres.js unit)
    const want = lead.headingRad + Math.max(-CLOSE_HOLD.maxRad, Math.min(CLOSE_HOLD.maxRad, CLOSE_HOLD.radPerFt * (place.left - rel.left)));
    const d = Math.atan2(Math.sin(want - a.headingRad), Math.cos(want - a.headingRad));
    const step = IDLE_TRIM.rateRad * STEP_SEC;
    a.headingRad = Math.abs(d) <= step ? want : a.headingRad + Math.sign(d) * step;
    return true;
  }

  /** Why a manoeuvre can't be flown from where the formation is now, or null (spec sections 8 and 10: line abreast only). */
  function refuseMove(key, dir) {
    const where = whereNow().key;
    const four = state.aircraft.length > 2;
    // Break and rejoin: the 2-ship, from echelon only (TS-175).
    if (key === 'breakRejoin') return four ? 'Break and rejoin is a 2-ship start for now.' : where === 'echelon' ? null : 'Break and rejoin starts from echelon; change to echelon first.';
    if (four && key === G_WARM.key) return where === 'spread4' ? null : 'G-warm starts from Spread 4; change to Spread 4 first.';
    // The turns fly in fighting wing (TS-55) and the close formations too (spec section 10.2).
    if (!isLiveLab() && FW_TURN_KEYS.includes(key) && (isLiveFw() || TURN_FORMATIONS[four ? 4 : 2].includes(where))) return null;
    // Fluid 4: Spread 4's five turns, flown by the two elements (the owner's ruling; card 04:59Z "Spread 4's five").
    if (four && where === 'fluid4') return FOUR_SHIP_KEYS.includes(key) ? null : `${labelFor(key, dir)} is not flown in Fluid 4.`;
    // The offset box: Spread 4's five and the shackle (SMM 16.41 para 112; TS-135).
    if (four && where === 'offsetBox') return OFFSET_BOX_KEYS.includes(key) ? null : `${labelFor(key, dir)} is not flown in the offset box.`;
    if (four) return MOVES_FROM_FOUR.includes(where) ? null : `${labelFor(key, dir)} flies in Spread 4 only; change to Spread 4 first.`;
    if (isLiveLab() && LIVE_LAB_KEYS.includes(key)) return null;
    return MOVES_FROM.includes(where) ? null : `${labelFor(key, dir)} flies in line abreast only; change formation first.`;
  }

  build();

  return {
    state,
    /** The rolling record of every step (newest last), for the spacing graph and the export later. */
    record: () => record,
    /** The options the formation was built with. */
    options: () => ({ ...opts }),
    /** Back to the start; any options given replace the current ones. */
    reset(next = {}) {
      state.rev += 1;
      opts = { ...opts, ...next };
      if ('trjDecisionFt' in next) opts.trjDecisionFt = clampTrjDecisionFt(next.trjDecisionFt);
      build();
    },
    /**
     * The echelon setting (TS-230; slots.js): feet along the spinner-to-wingtip line from echelon's place, + down it. A live
     * close-in wingman flies to the new place at once; planned flying takes it at the next press. Returns the setting.
     */
    setEchelonShift(ft) {
      state.rev += 1;
      const v = setEchelonShift(ft);
      const s = getWingShell();
      if (s?.mode === 'close' && s.close) {
        setWingShell(syncShellWithLaw(s, 'close', withPlace(s.close, pairSlot(s.close.key, s.close.side)))); // route and the corner move with echelon (TS-230, TS-231)
      }
      return v;
    },
    /**
     * The Corner setting { fwd, up } (slots.js CORNER_SHIFT; the owner's ruling): a live #2 in the corner flies to the new
     * place at once; planned flying takes it at the next press. Returns the setting.
     */
    setCornerShift(shift) {
      state.rev += 1;
      const v = setCornerShift(shift);
      const s = getWingShell();
      if (s?.mode === 'close' && s.close) {
        setWingShell(syncShellWithLaw(s, 'close', withPlace(s.close, pairSlot(s.close.key, s.close.side))));
      }
      return v;
    },
    /** Changes options read when a manoeuvre is planned (or CLI comparison flags while idle), without starting again. */
    setOptions(next = {}) {
      state.rev += 1;
      opts = { ...opts, ...next };
      if ('trjDecisionFt' in next) {
        opts.trjDecisionFt = clampTrjDecisionFt(next.trjDecisionFt);
        const s = getWingShell();
        if (s?.mode === 'fw' && s.fw?.rejoin?.kind === 'trj') {
          setWingShell(syncShellWithLaw(s, 'fw', { ...s.fw, rejoin: { ...s.fw.rejoin, decisionFt: opts.trjDecisionFt } }));
        }
        if (state.current?.liveRejoin?.kind === 'trj') {
          state.current.liveRejoin = { ...state.current.liveRejoin, decisionFt: opts.trjDecisionFt };
        }
      }
      // "#2 in close formation" or fighting wing switched while nothing is being flown takes effect at once (CLI gauge flags).
      if ('closeWing' in next && !state.current && !state.fluid) {
        state.closeWing = opts.closeWing;
        if (opts.closeWing === 'live') startLiveWing();
        else if (state.liveWing) {
          const s = getWingShell();
          if (s) detachToExternal(s);
          else {
            state.liveWing = null;
            state.liveTrace = null;
          }
        }
      }
      if ('fwWing' in next && !state.current && !state.fluid) {
        if (opts.fwWing === 'live') {
          startFwLiveWing();
          startLabLiveWing();
        } else if (state.fwWing) {
          const s = getWingShell();
          if (s) detachToExternal(s);
          else {
            state.fwWing = null;
            state.fwTrace = null;
          }
        }
      }
    },
    /** Re-seeds state.fwWing via a fresh shell after debug-scenarios.js placeWing teleports #2 (TS-244, TS-253, TS-260). */
    syncFwWing({ holdStation = false } = {}) {
      state.rev += 1;
      if (opts.fwWing !== 'live' || state.aircraft.length !== 2 || state.fluid) return;
      const [lead, wing] = state.aircraft;
      if (!state.current) {
        state.plans[wing.id] = { segments: [] };
        state.plans[lead.id] = { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct };
      }
      const refSt = leadPointMassOf(lead, opts.blockFt);
      const prevBias = getWingShell()?.pilotBias ?? null;
      let shell = resetWingmanShell(wing, refSt, {
        blockFt: opts.blockFt,
        mode: 'fw',
        targetSide: sideOfTwo(),
        pilotBias: prevBias,
      });
      if (holdStation) {
        const rel = relativeTo(lead, wing);
        const alt = (wing.altAboveFt ?? 0) - (lead.altAboveFt ?? 0);
        const fw = withFwStation(shell.fw, { fwd: rel.fwd, left: rel.left, alt, side: Math.sign(rel.left) || sideOfTwo(), holdInPlace: true });
        shell = syncShellWithLaw(shell, 'fw', fw);
      }
      setWingShell(shell);
      state.fwTrace = null;
    },
    /** Re-seeds state.fwWing in LAB mode via a fresh shell after formation-gauge.mjs placeLabWing teleports #2 (Step 12.8, TS-262). */
    syncLabWing() {
      state.rev += 1;
      if (opts.fwWing !== 'live' || state.aircraft.length !== 2 || state.fluid) return;
      const [lead, wing] = state.aircraft;
      if (!state.current) {
        state.plans[wing.id] = { segments: [] };
        if (!hasLeadPlanWork(state.plans[lead.id])) {
          state.plans[lead.id] = { segments: [], holdKias: KIAS_LAB };
        }
      }
      const refSt = leadPointMassOf(lead, opts.blockFt);
      const rel = relativeTo(lead, wing);
      const labState = Math.abs(rel.left) >= Math.abs(rel.fwd) ? 'abeam' : (rel.fwd >= 0 ? 'lead' : 'trail');
      const prevBias = getWingShell()?.pilotBias ?? null;
      const shell = resetWingmanShell(wing, refSt, {
        blockFt: opts.blockFt,
        mode: 'fw',
        stationMode: 'lab',
        labState,
        labSpacingFt: state.spacingFt,
        targetSide: sideOfTwo(),
        pilotBias: prevBias,
      });
      setWingShell(shell);
      state.fwTrace = null;
    },
    /**
     * Direct 2-ship live fighting-wing station move from clicking in the cone or adjusting relative altitude (TS-253):
     * flies #2 horizontally and vertically simultaneously on state.fwWing (routing safely >= 500 ft behind Lead's six when
     * crossing sides) without setting a blocking state.current, and holds that station until Lead manoeuvres.
     * Returns 'started' when handled on state.fwWing, or false so line-abreast / 4-ship callers fall back to moveInBand.
     */
    setFwStation({ fwd, left, alt, side, slantFt, sweepDeg, upFt } = {}) {
      state.rev += 1;
      if (opts.fwWing !== 'live' || state.aircraft.length !== 2 || state.fluid) return false;
      const where = whereNow();
      if (!isLiveFw() && where.key !== 'fw') return false;
      if (!isLiveFw()) startFwLiveWing({ key: 'fw', side: where.side || sideOfTwo() });
      const shell = getWingShell();
      if (!isLiveFw() || !shell || shell.mode !== 'fw' || !shell.fw) return false;
      const [lead, wing] = state.aircraft;
      if (state.current && (state.current.change?.to === 'fw' || state.current.key === `change:${MOVE_IN_BAND_KEY}`)) {
        state.current = null;
      }
      state.plans[wing.id] = { segments: [] };
      if (!state.current) {
        state.plans[lead.id] = { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct };
        state.planned = {};
      }
      const sTo = side === 'left' || side === 1
        ? 1
        : side === 'right' || side === -1
          ? -1
          : left != null
            ? (left >= 0 ? 1 : -1)
            : sideOfTwo();
      const targetAlt = alt ?? upFt ?? (wing.altAboveFt - lead.altAboveFt);
      let targetFwd = fwd;
      let targetLeft = left;
      if ((targetFwd == null || targetLeft == null) && Number.isFinite(slantFt)) {
        const sw = Number.isFinite(sweepDeg) ? sweepDeg * DEG : 45 * DEG;
        const rHoriz = Math.max(Math.sqrt(Math.max(0, slantFt * slantFt - targetAlt * targetAlt)), 0.6 * slantFt);
        targetFwd = -rHoriz * Math.sin(sw);
        targetLeft = sTo * rHoriz * Math.cos(sw);
      }
      state.lastSide = sTo;
      const fw = withFwStation(shell.fw, { fwd: targetFwd, left: targetLeft, alt: targetAlt, side: sTo });
      setWingShell(syncShellWithLaw(shell, 'fw', fw));
      state.refusal = null;
      return 'started';
    },
    /**
     * Direct 2-ship live line-abreast station move from clicking in the LAB box or adjusting relative altitude (TS-262, TS-263):
     * flies #2 horizontally and vertically simultaneously on the live line-abreast station generator without setting a blocking
     * state.current, preserving any ongoing Lead background backToSpeed segment. Returns 'started' when handled live, or false
     * so 4-ship / non-live callers fall back to planMoveInBand.
     */
    setLabStation({ fwd, left, alt, side, upFt } = {}) {
      state.rev += 1;
      if (opts.fwWing !== 'live' || state.aircraft.length !== 2 || state.fluid) return false;
      const where = whereNow();
      if (!isLiveLab() && where.key !== 'lab') return false;
      if (!isLiveLab()) startLabLiveWing({ key: 'lab', side: where.side || sideOfTwo() });
      const shell = getWingShell();
      if (!isLiveLab() || !shell || shell.mode !== 'fw' || !shell.fw) return false;
      const [lead, wing] = state.aircraft;
      if (state.current && (state.current.change?.to === 'lab' || state.current.key === `change:${MOVE_IN_BAND_KEY}`)) {
        state.current = null;
      }
      state.plans[wing.id] = { segments: [] };
      if (!state.current) {
        if (!hasLeadPlanWork(state.plans[lead.id])) state.plans[lead.id] = { segments: [], holdKias: KIAS_LAB };
        state.planned = {};
      }
      const sTo = side === 'left' || side === 1
        ? 1
        : side === 'right' || side === -1
          ? -1
          : left != null
            ? (left >= 0 ? 1 : -1)
            : sideOfTwo();
      const targetAlt = alt ?? upFt ?? ((wing.altAboveFt ?? 0) - (lead.altAboveFt ?? 0));
      const spacingFt = left != null && Number.isFinite(Number(left)) ? Math.abs(Number(left)) : state.spacingFt;
      state.lastSide = sTo;
      const fw = withLabStation(shell.fw, { fwd, left, alt: targetAlt, side: sTo, spacingFt });
      setWingShell(syncShellWithLaw(shell, 'fw', fw));
      state.refusal = null;
      return 'started';
    },
    /**
     * A button press. Flown at once when nothing is being flown; a turn button while #2 is changing formation (2-ship) is
     * flown at once too, the change planned again around it (turnMidChange); otherwise queued and flown the moment the
     * current manoeuvre ends (a later press replaces the queued one). Returns 'started' or 'queued'.
     */
    press(key, dir = 1) {
      state.rev += 1;
      state.closeWing = opts.closeWing;
      if (state.fluid) {
        state.refusal = 'In fluid manoeuvring Lead flies the fluid buttons; Terminate first.';
        return 'refused';
      }
      const four = state.aircraft.length > 2;
      if (key === G_WARM.key && !four) throw new Error('G-warm is a four-ship manoeuvre for now (it starts from Spread 4)');
      if (!MANOEUVRES[key] && key !== G_WARM.key) throw new Error(`No manoeuvre called ${key}`);
      if (four && !OFFSET_BOX_KEYS.includes(key) && key !== G_WARM.key) throw new Error(`${key} is not a four-ship manoeuvre`); // the shackle only in the offset box (refuseMove)
      // The manoeuvres are line abreast manoeuvres (spec sections 8 and 10); the turn buttons also fly in fighting wing and the close formations (10.2).
      if (!state.current) {
        const why = refuseMove(key, dir);
        if (why) {
          state.refusal = why;
          return 'refused';
        }
      }
      if (!state.current || (fourLive.waiting() && !refuseMove(key, dir))) return start(key, dir) ? 'started' : 'refused';
      if (!four && turnMidChange(key, dir)) return 'started';
      state.queued = { key, dir, label: labelFor(key, dir) };
      return 'queued';
    },
    /**
     * A "Change formation" press (spec section 10, transitions.js): to is 'lab', 'fw', 'echelon', 'route' or 'astern';
     * for the four (spec section 8, four-plan.js) one of slots.js FOUR_FORMATIONS' keys;
     * options: { side: 'keep' | 'left' | 'right', rejoin: 'into' | 'straight' }. Flown at once when nothing is being
     * flown, otherwise queued like a manoeuvre. Returns 'started', 'queued' or 'refused' (state.refusal says why).
     */
    change(to, options = {}) {
      state.rev += 1;
      state.closeWing = opts.closeWing;
      if (state.fluid) return changeFromFluid(to, options);
      if (state.current) {
        const four = state.aircraft.length > 2;
        const label = (four ? FOUR_FORMATIONS[to]?.label : FORMATIONS[to]?.label) ?? to;
        state.queued = { key: `change:${to}`, dir: 0, label, change: { to, options } };
        return 'queued';
      }
      return startChange(to, options) ? 'started' : 'refused';
    },
    /**
     * #2's lag roll to fighting wing on Lead's other side (spec section 10.8, lag-roll.js, TS-71): 2-ship, from fighting wing
     * or echelon (TS-78), Lead straight and level. Flown at once when nothing is being flown, otherwise queued like a change. Returns 'started',
     * 'queued' or 'refused' (state.refusal says why).
     */
    lagRoll() {
      state.rev += 1;
      if (state.fluid) {
        state.refusal = 'Terminate fluid manoeuvring first; the lag roll starts from fighting wing or echelon.';
        return 'refused';
      }
      if (state.current) {
        state.queued = { key: `change:${LAG_ROLL_KEY}`, dir: 0, label: 'Lag roll', change: { to: LAG_ROLL_KEY, options: {} } };
        return 'queued';
      }
      return startChange(LAG_ROLL_KEY, {}) ? 'started' : 'refused';
    },
    /**
     * Which formation the aircraft are in now: for the pair { key: 'lab' | 'fw' | 'echelon' | 'route' | 'astern' | 'other', side },
     * for the four one of slots.js FOUR_FORMATIONS or 'other', with #2's side.
     */
    // While Lead flies a fighting wing move it is fighting wing, even with #2 collapsed toward Lead's six (TS-70).
    where: () => (state.fluid ? { key: 'fluid', side: state.lastSide } : state.current?.fwMove ? { key: 'fw', side: state.lastSide, manoeuvring: true } : classify(state.aircraft)),
    /**
     * One of Lead's buttons in fighting wing (formation-turns.js FW_MOVES: levelTurn, wingsLevel, reversal, climb, descend;
     * spec section 10.7, TS-70), 2-ship: flown at once, planned again from where the pair is. Also while a change to
     * fighting wing is still flown, once #2 is in the cone: that change ends there (the owner's ruling). dir +1 left, -1 right.
     * Returns 'started' or 'refused' (state.refusal says why).
     */
    pressFw(key, dir = 1) {
      state.rev += 1;
      const refuse = (why) => {
        state.refusal = why;
        return 'refused';
      };
      if (!FW_MOVES[key]) throw new Error(`No fighting wing move called ${key}`);
      if (state.fluid) return refuse('In fluid manoeuvring Lead flies the fluid buttons; Terminate first.');
      const c = state.current;
      if (c && !c.fwMove && c.change?.to !== 'fw') return refuse(`Wait for ${c.label} to finish.`);
      if (!c?.fwMove && !isLiveFw() && whereNow().key !== 'fw') return refuse('These are fighting wing moves; change to fighting wing first.');
      // The wingmen on the live law (fw-live.js, TS-202, TS-206, TS-208), carrying on their live states from the move being
      // flown when there is one. The only law for these moves since the owner flew it (12 Oct 2026: "Live fighting wing is
      // fine. make it the default and get rid of it"); the tracker's (formation-turns.js planFwMove) is no longer called.
      // B5 (spec 7e, TS-233): the 2-ship with fwWing 'live' flies #2 on the live wingman's fighting wing technique.
      if (state.aircraft.length === 2 && opts.fwWing === 'live') return pressFwLive(key, dir, c, refuse);
      const live = fourLive.fwMove(key, dir, bankDegFor(opts.fluidBank));
      if (live?.refused) return refuse(live.refused);
      if (live) {
        Object.assign(state, { current: live, queued: null, judged: null, refusal: null, errorOutcome: null });
        return 'started';
      }
      const ws0 = c?.fwLive ? c.fwLive[Math.round((state.tSec - c.startSec) / STEP_SEC) - 1] ?? null : null;
      const plan = planFwMoveLive(state.aircraft, key, dir, state.tSec, { blockFt: opts.blockFt, bankDeg: bankDegFor(opts.fluidBank), ws0 });
      if (!plan.ok) return refuse(plan.reason);
      state.plans = plan.plans;
      state.planned = {};
      let endSec = state.tSec;
      for (const a of state.aircraft) {
        const run = dryRunT(a, state.plans[a.id], state.tSec);
        state.planned[a.id] = run.points;
        endSec = Math.max(endSec, state.tSec + run.durationSec);
      }
      const label = `${FW_MOVES[key].label}${FW_MOVES[key].sided ? (dir > 0 ? ' left' : ' right') : ''}`;
      state.current = {
        key: `fw:${key}`, dir: FW_MOVES[key].sided ? dir : 0, label, note: plan.note, firstId: null, shape: 'formation',
        formationTurn: { key: 'fw', side: state.lastSide }, fwMove: true, fwLive: plan.wsTrack ?? null, flag: null, startSec: state.tSec, endSec, errorRun: null, gWarm: null,
      };
      state.queued = null;
      state.judged = null;
      state.refusal = null;
      state.errorOutcome = null;
      return 'started';
    },
    /**
     * Lead's Wings level or Reversal in a 2-ship close formation (formation-turns.js CLOSE_MOVES, planCloseMove): flown at
     * once, also part way through a close turn, which it replaces. Returns 'started' or 'refused' (state.refusal says why).
     */
    pressClose(key) {
      state.rev += 1;
      const refuse = (why) => {
        state.refusal = why;
        return 'refused';
      };
      if (!CLOSE_MOVES[key]) throw new Error(`No close formation move called ${key}`);
      if (state.fluid) return refuse('In fluid manoeuvring Lead flies the fluid buttons; Terminate first.');
      const c = state.current;
      if (c && !(c.formationTurn && c.formationTurn.key !== 'fw')) return refuse(`Wait for ${c.label} to finish.`);
      const where = c ? c.formationTurn : whereNow();
      const plan = planCloseMove(state.aircraft, where, key, state.tSec);
      if (!plan.ok) return refuse(plan.reason);
      state.plans = plan.plans;
      if (state.closeWing === 'live' && state.aircraft.length === 2 && state.plans[state.aircraft[0].id]) {
        state.plans[state.aircraft[0].id].holdKias = KIAS_OUTSIDE_LAB;
      }
      state.planned = {};
      let endSec = state.tSec;
      for (const a of state.aircraft) {
        const run = dryRunT(a, state.plans[a.id], state.tSec);
        state.planned[a.id] = run.points;
        endSec = Math.max(endSec, state.tSec + run.durationSec);
      }
      state.current = {
        key, dir: 0, label: CLOSE_MOVES[key].label, note: plan.note, firstId: null, shape: 'formation',
        formationTurn: where, closeMove: true, flag: null, startSec: state.tSec, endSec, errorRun: null, gWarm: null,
      };
      liveTurn(where);
      state.queued = null;
      state.judged = null;
      state.refusal = null;
      state.errorOutcome = null;
      return 'started';
    },
    /**
     * A Lead button in fluid manoeuvring (fluid-lead.js FLUID_MOVES: levelTurn, wingsLevel, reversal, climb, descend, loop, terminate); dir +1
     * left, -1 right. Returns 'started', 'queued' (the entry is still flown) or 'refused' (state.refusal says why).
     */
    pressFluid(key, dir = 1) {
      state.rev += 1;
      if (!state.fluid) {
        state.refusal = 'Fluid manoeuvring is not running; start it from fighting wing.';
        return 'refused';
      }
      if (!FLUID_MOVES[key]) throw new Error(`No fluid manoeuvre called ${key}`);
      const r = state.fluid.session.press(key, dir);
      if (typeof r === 'object') {
        state.refusal = r.refused;
        return 'refused';
      }
      state.refusal = null;
      state.planned = state.fluid.session.planned();
      return r;
    },
    /**
     * Fluid manoeuvring settings, taken at once while it runs: { rangeFt (500-1,000), bank ('gentle' | 'medium' | 'steep') }.
     * (`wing`, the Planned or Live choice, went with the planned wingman, TS-199: #2 is the live wingman, TS-194.)
     */
    setFluid(next = {}) {
      state.rev += 1;
      if (next.rangeFt !== undefined) opts.fluidRangeFt = next.rangeFt;
      if (next.bank !== undefined) opts.fluidBank = next.bank;
      if (state.fluid) {
        if (next.rangeFt !== undefined) state.fluid.session.setRange(next.rangeFt);
        if (next.bank !== undefined) state.fluid.session.setBank(next.bank);
      }
    },
    /** Drops the queued press, if any. */
    clearQueue() {
      state.rev += 1;
      state.queued = null;
    },
    /** Flies one fixed step. */
    step() {
      state.rev += 1;
      if (state.fluid) {
        const f = state.fluid;
        const [lead, wing] = state.aircraft;
        f.prev = { lead: { ...lead }, wing: { ...wing } };
        f.session.step(lead, wing);
        if (state.aircraft.length === 2) {
          state.wingmen[2] = recordExternalStep(ensureWingShell(), wing, leadPointMassOf(lead, opts.blockFt));
        }
        state.tSec = Math.round((state.tSec + STEP_SEC) / STEP_SEC) * STEP_SEC;
        f.readouts = fluidReadouts(lead, wing, f.prev, opts.blockFt, f.session.now().key);
        state.planned = f.session.planned();
        keepTrack();
        keepRecord();
        if (f.session.done) finishFluid();
        return true;
      }
      // ctx: the live formation, so a line's tracker run-in is planned again at the hand-over (replay.js flyStep, step 2)
      const ctx = { live: true, aircraft: state.aircraft, plans: state.plans };
      // A press hands #2 back from the live close-in wingman: the planners start from where he is (B1),
      // keeping the shared wingman shell alive in 'external' mode so sightBuf keeps sampling (TS-260).
      if (state.liveWing && state.current && !state.current.liveTurn && !state.current.liveChange && !state.current.liveRejoin) {
        const s = getWingShell();
        if (s) detachToExternal(s);
        else {
          state.liveWing = null;
          state.liveTrace = null;
        }
      }
      // A planned press (lag roll, move in the band, error fallback) hands #2 back from state.fwWing;
      // idle, live LAB turns, live FW moves, liveRejoin, liveIntoLab, and liveFixNow keep him on it (TS-244, TS-247, TS-262, TS-263, TS-264), keeping the shared shell alive in 'external' mode (TS-260).
      if (state.fwWing && state.current && !state.current.fwLiveWing && !state.current.labLiveWing && !state.current.liveRejoin && !state.current.liveIntoLab && !state.current.liveFixNow) {
        const s = getWingShell();
        if (s) detachToExternal(s);
        else {
          state.fwWing = null;
          state.fwTrace = null;
        }
      }
      const shell = getWingShell();
      if (state.fourLive) fourLive.step(ctx);
      else if (state.fwWing && shell?.mode === 'fw') {
        // The live tactical wingman (fighting wing B5 and line abreast Step 12.8): Lead flies his step; #2 flies off what he saw of Lead before it.
        const [lead, wing] = state.aircraft;
        const refSt = leadPointMassOf(lead, opts.blockFt);
        flyStep(lead, state.plans[lead.id] ?? (state.plans[lead.id] = { segments: [] }), state.tSec, ctx);
        const r = stepWingmanShell(shell, refSt);
        let nextShell = r.shell;
        let fwNext = nextShell.fw;
        const rj = state.current?.liveRejoin;
        if (rj?.to === 'fw' && !fwNext.rejoin && !fwNext.sideSwap && rj.sTo && fwNext.job?.side !== rj.sTo) {
          fwNext = withFwSide(fwNext, rj.sTo);
          nextShell = syncShellWithLaw(nextShell, 'fw', fwNext);
        }
        setWingShell(nextShell);
        state.fwTrace = r.trace;
        applyTo(wing, fwNext);
        if (state.current?.errorRun && state.current.labLiveWing) {
          state.current.errorRun.peakG = Math.max(state.current.errorRun.peakG ?? 1, wing.g ?? 1);
        }
        if (rj && rj.to !== 'fw' && fwNext.rejoinCaptureReady) {
          setWingShell(captureRejoinToCloseShell(lead, wing, nextShell, rj));
        }
      } else if (state.liveWing && shell?.mode === 'close') {
        // The live close-in wingman (B1): Lead flies his step; #2 flies off what he saw of Lead before it (wingman.js).
        const [lead, wing] = state.aircraft;
        const refSt = leadPointMassOf(lead, opts.blockFt);
        flyStep(lead, state.plans[lead.id] ?? (state.plans[lead.id] = { segments: [] }), state.tSec, ctx);
        const r = stepWingmanShell(shell, refSt);
        setWingShell(r.shell);
        state.liveTrace = r.trace;
        applyTo(wing, r.shell.close);
      } else {
        for (const a of state.aircraft) flyStep(a, state.plans[a.id] ?? (state.plans[a.id] = { segments: [] }), state.tSec, ctx);
      }
      holdStationIdle();
      if (!state.fwWing && !state.liveWing && state.aircraft.length === 2) {
        state.wingmen[2] = recordExternalStep(ensureWingShell(), state.aircraft[1], leadPointMassOf(state.aircraft[0], opts.blockFt));
      }
      state.tSec = Math.round((state.tSec + STEP_SEC) / STEP_SEC) * STEP_SEC;
      keepTrack();
      keepRecord();
      const g = state.current?.gWarm;
      if (g) {
        const i = g.steps.findIndex((st) => state.tSec > st.t0 && state.tSec <= st.t1);
        if (i >= 0) for (const a of state.aircraft) {
          g.flown[i].min = Math.min(g.flown[i].min, a.g);
          g.flown[i].max = Math.max(g.flown[i].max, a.g);
        }
      }
      const rejudge = state.errorOutcome?.rejudge;
      if (rejudge && state.aircraft.every((a) => planDone(a, state.plans[a.id]))) state.errorOutcome = outcomeOf(rejudge.run, state.aircraft[0], state.aircraft[1], rejudge.label);
      // In a live close turn, station change, live LAB turn, live rejoin, live Into-LAB, or liveFixNow #2 has no plan: his end is the fly-ahead's, settled on his place (B2, B3, B4, Step 12.8, Step 12.9).
      const flownOut = (a) => ((state.current.liveTurn || state.current.liveChange || state.current.fwLiveWing || state.current.labLiveWing || state.current.liveRejoin || state.current.liveIntoLab || state.current.liveFixNow) && a.id === 2) || planDoneBut(a, state.plans[a.id]);
      const labTurnSettled = Boolean(
        state.current?.labLiveWing && isLiveLab()
        && planDoneBut(state.aircraft[0], state.plans[state.aircraft[0].id])
        && settledInLab(state.fwWing),
      );
      const liveIntoLabSettled = Boolean(
        state.current?.liveIntoLab && state.fwWing
        && planDone(state.aircraft[0], state.plans[state.aircraft[0].id])
        && settledOpenOutLab(state.fwWing),
      );
      if (state.current?.liveFour) {
        if (fourLive.done()) finish();
      } else if (state.current && (labTurnSettled || liveIntoLabSettled || state.aircraft.every((a) => flownOut(a) && (state.tSec >= state.current.endSec - STEP_SEC / 2)))) finish();
      else if (state.current && inBandAndSteady()) finish();
      else if (state.current) replanAtEvents();
      return true;
    },
  };
}

/** The close formations the live close-in wingman flies (B1-B2 echelon; B3 route, line astern and the corner, TS-231). */
const LIVE_CLOSE = Object.freeze(['echelon', 'route', 'astern', 'corner']);
/** The 7 2-ship line-abreast tactical turns flown on the live wingman (Step 12.8, TS-262; breakRejoin stays on planManoeuvre). */
const LIVE_LAB_KEYS = Object.freeze(['delayed90', 'delayed45', 'check', 'inPlace90', 'hook', 'shackle', 'crossTurn']);

/** A live close turn ends once #2 is settled on his place, or this long after Lead's plan is done (B2; estimate). */
const LIVE_TURN_SETTLE_CAP_SEC = 15;
/** A live LAB turn ends once Lead's foreground plan is done and #2 is settled in LAB, or this long after Lead finishes (TS-262; estimate). */
const LAB_TURN_SETTLE_CAP_SEC = 55;
/** A live Smart-ON training-error roll-out or Fix-Now settle cap (TS-264; estimate). */
const LAB_FIX_SETTLE_CAP_SEC = 120;

/** An idle wingman within offRad of Lead's heading and offKt of his speed eases onto them at rateRad and ktps a second (holdStationIdle; estimates). */
const IDLE_TRIM = Object.freeze({ offRad: 1 * DEG, rateRad: 0.1 * DEG, offKt: 2, ktps: 0.2 });
/**
 * Held #2's fore and aft hold in the pair's close formations (holdCloseFore; estimates): 0.1 kt for each foot behind his place
 * (16 ft off asks 1.6 kt, about 2.7 ft/s back), at most 2 kt, his speed moving 0.5 kt a second; within 30 ft of the place (a Held change can be called done with the tracker still
 * rolling out, which once carried him 16 ft across line astern).
 */
const CLOSE_HOLD = Object.freeze({ ktPerFt: 0.1, maxKt: 2, ktps: 0.5, withinFt: 30,
  // sideways: about 0.1 ft/s of drift back for each foot out at 200 KIAS (0.1 / 340 ft/s a radian per foot), at most 0.3°
  radPerFt: 0.1 / 340, maxRad: 0.3 * DEG });

/** The formations the manoeuvre buttons fly from: line abreast, or a picture that is none of the close ones (after an in-place turn). */
const MOVES_FROM = ['lab', 'other'];
/** The same for the four: Spread 4, or a wide picture that is none of the formations (a column after an in-place turn). */
const MOVES_FROM_FOUR = ['spread4', 'other'];

/**
 * The fixed line under Setup: line abreast's speed and turns, fighting wing's 65% torque (TS-248), the close formations'
 * 200 KIAS cruise power, and Lead's roll limit (90°/s, TS-222).
 */
export function fixedLine(opts = LIVE_DEFAULTS) {
  return `${opts.kias} KIAS and ${TURN_G} G turns (${Math.round(TURN_BANK_DEG)}° bank) in line abreast, ${FW_MOVE.cruiseTorquePct}% torque in fighting wing, ${KIAS_OUTSIDE_LAB} KIAS in close formation · ${opts.blockFt.toLocaleString('en-CA')} ft · still air · Lead rolls up to ${LEAD_ROLL.maxRateDps}°/s`;
}
