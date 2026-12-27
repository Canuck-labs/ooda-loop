// Unified Pilot OODA & stochastic flying deviations, final spacing & later-break planning,
// path projection, automatic deconfliction tick, mid-air collision detection, and stacked-crossing log.
// Per-instance factory (`createSimSpacing(ctx)`); holds zero module-level mutable state.
import { ktToFtps, FT_PER_NM } from '../../core/units.js';
import { isClosedRoute, posOnRoute, posOnResolvedPath, routePath, flownBuildOf } from './route.js';
import { startSideStep, flownOf, groupOf, ownKiasAt, trackAt } from './path-follower.js';
import { buildExtendedDownwind, buildLaterBreak, PILOT_DT, CIRCUIT } from './circuit.js';
import { ASTRA_DOWNWIND_JOIN_PAST_ROLLOUT_FT, buildAstraExtendedDownwind, buildAstraLaterBreak, ASTRA_POINT } from './astra-circuit.js';
import { astraFor, LATEST_BREAK_FIXED, ASTRA_BREAKOUT_ALT_FT } from './astra-design.js';
import { harvardFor, isHarvardRoute } from './harvard-design.js';
import {
  DECONFLICT,
  PARACHUTE_AVOID,
  freeze,
  decide,
  decideParachuteAvoidance,
  detectAdHocHitlDemands,
  findUnawareConflictsForTower,
  deconflictLabel,
  isOccludedByLowWing,
  checkSideStepReturnClear,
  checkCenterlineReturnClear,
  isNoAutoBreakout,
} from './deconflict.js';
import { ejectionAt } from './ejection.js';
import { assessBreakoutOoda, updateCircuitAwareness, isPilotTracked, isPilotAwareL1, isPilotAwareL2, stampPilotCue } from './pilot-ooda.js';
import { isPilotProfileActive, PILOT_PROFILES, PILOT_SHARED, UNSTABLE_GATES } from './pilot-profiles.js';
import {
  initPilotState,
  tickPilotBrain,
  resolveSkillId,
  ensureSpacingPassDraws,
  clearSpacingPassDraws,
  perceivedSpacingFt,
  ensureLapGeometryDraws,
  STREAM_ID,
  keyedUniform,
} from './pilot-brain.js';
import { FLOWN_ID, POLICY_DEFAULTS, LEVEL_WANDER_PHASES } from './manoeuvres.js';
import { buildClimbAhead, EVADE, spacingExtensionFt, extendLimitFt } from './evade.js';
import { rollFor } from './randomize.js';
import { BEHAVIOUR } from './behaviour.js';
import {
  PATTERN_ALT_FT,
  RUNWAY_29L_HDG_DEG,
  FIELD_ELEV_FT,
  THRESHOLD_DATA_ELEV_FT,
  NUMBER_BASE_PAST_THRESHOLD_FT,
  trueToMagnetic,
  runwayFrameFt,
  linedUp,
} from './airfield.js';
import { legOffsetsFt } from '../../core/geo.js';
import { closestApproach } from '../../core/closest-approach.js';
import { iasToTasKt, windowOf as routeWindowOf, approachLine } from './weather.js';
import { perfFor } from './types.js';
import { windTriangle } from '../../core/wind.js';
import { wrapDeg180, wrapDeg360, compassDegFromVector } from '../../core/angles.js';
import { locationDescriptor, formatLandingClearanceFollowupExchange, formatTowerTrafficExchange } from './annex-j-radio.js';
import {
  FORMATION_DEFAULTS,
  isCoupledFlightPair,
  isCoupledWingman,
  isCoupledWingLandingRolloutPair,
  isFormationClosePhysicsPair,
  isFormationProtectedPair,
} from './formation-recovery.js';
import { NO_RADIO } from './sim-radio.js';

/**
 * A Grob's later break (breakLaterTick) goes no later than where its own pattern's climb-out is still this far below
 * pattern height, ft (the owner, TR-194: "Cap at ~4,300 ft along", where the straight climb was 500 ft below in calm air, an
 * estimate), so one holding its initial at pattern height stays this far over a Grob climbing out beneath it; and never
 * past the departure end (TR-84; TR-197). With the level-off (TR-196) the climb-out is this far below to the departure end.
 */
const LATER_BREAK_CLIMB_OUT_BELOW_FT = 500;

/**
 * Two aircraft touch when they pass this close, ft, centre to centre in three dimensions: Fight Sim's mid-air hitbox
 * (CT-156 wingspan 33.4 ft, length 33.3 ft; turn-fight/energy/setup.js), used by Traffic's collision (TR-116).
 */
const COLLISION_HITBOX_FT = 35;

/** Phases that end an inner-downwind -> final pass and clear per-pass perchRoll/shortExtRoll (BUG-28). */
const CLEAR_SPACING_ROLL_PHASES = new Set(['climb', 'climb_out', 'closed_pattern', 'touch_and_go', 'go_around', 'breakout', 'initial', 'outer_downwind', 'crosswind', 'rollout', 'taxi', 'full_stop']);

/** Look before the crosswind turn: how long before it, s, and how near the turn may take it to another aircraft, ft (estimates). */
const CROSSWIND_LOOK = Object.freeze({ beforeTurnSec: 2, latFt: 700, vertFt: 300 });

/** Phases that end an initial or downwind spacing pass for Pilot Brain per-pass draws (`FPO-F16`: keeps 'initial' intact, clears on 'break'). */
const CLEAR_SPACING_PILOT_PHASES = new Set(['break', 'climb', 'climb_out', 'closed_pattern', 'touch_and_go', 'go_around', 'breakout', 'outer_downwind', 'crosswind', 'rollout', 'taxi', 'full_stop', 'flinch', 'evade', 'climb_high_key']);

export function createSimSpacing(ctx) {
  const { setup, STEP_SEC, flownRouteOptions, hotSpotLog, DEFAULT_CONFLICT_LIMITS, noEjectOnCollision, DEFAULT_STACKED_LIMITS } = ctx;

  function clearPilotAwareness(a) {
    if (a.seenFirst !== undefined) delete a.seenFirst;
    if (a.seenLast !== undefined) delete a.seenLast;
    if (a.visSince !== undefined) delete a.visSince;
  }

  function syncPilotOnAircraft(a, active, devFlag, oodaFlag) {
    if (active) {
      const ov = setup.pilotOverrides?.[a.id] ?? null;
      if (!a.pilot) {
        const pState = initPilotState(setup.pilotProfile, a.id, ov);
        if (pState) a.pilot = pState;
      } else {
        const wantSkill = resolveSkillId(setup.pilotProfile, a.pilot.callHash, ov);
        if (!wantSkill) {
          delete a.pilot;
          delete a.altBiasFt;
        } else if (a.pilot.skillId !== wantSkill) {
          a.pilot.skillId = wantSkill;
        }
      }
      if (a.pilot) {
        a.pilot.deviationsOn = devFlag;
        if (!devFlag) {
          a.pilot.altErrFt = 0;
          a.pilot.altRateFtps = 0;
          a.pilot.altW = 0;
          a.pilot.winAltErrFt = 0;
          a.pilot.winAltRateFtps = 0;
          a.pilot.winAltW = 0;
          a.pilot.winAltCurrentFt = 0;
          a.pilot.unstableCheckedWin = 0;
          a.pilot.unstableCheckedShort = 0;
          a.pilot.latErrFt = 0;
          a.pilot.latRateFtps = 0;
          a.pilot.latW = 0;
          a.pilot.speedErrKt = 0;
          a.pilot.speedRateKtps = 0;
          a.pilot.speedW = 0;
          a.pilot.lapDrawn = 0;
          a.pilot.breakErrFt = 0;
          a.pilot.perchErrFt = 0;
          a.pilot.dwWidthErrFt = 0;
          a.pilot.pilotBreakDone = 0;
          a.pilot.pilotPerchDone = 0;
          if (a.altBiasFt !== undefined) delete a.altBiasFt;
        }
        if (!oodaFlag) {
          if (a.pilot.lastRadioPhase !== undefined) delete a.pilot.lastRadioPhase;
          a.pilot.spacingDrawn = 0;
          a.pilot.spacingRangeErr = 0;
          a.pilot.spacingClosureErr = 0;
          a.pilot.spacingBlunder = 0;
        }
      }
      if (!oodaFlag || !a.pilot) clearPilotAwareness(a);
    } else {
      if (a.pilot) {
        delete a.pilot;
        delete a.altBiasFt;
      }
      clearPilotAwareness(a);
    }
  }

  function syncPilotBrainState() {
    const active = ctx.pilotBrainActive();
    const devFlag = active && setup.flyingDeviations ? 1 : 0;
    const oodaFlag = active && setup.oodaPerception ? 1 : 0;
    for (let i = 0; i < ctx.aircraft.length; i++) syncPilotOnAircraft(ctx.aircraft[i], active, devFlag, oodaFlag);
    if (!oodaFlag && !ctx.annexJRadioActive()) {
      ctx.radio = { ...NO_RADIO };
      ctx.towerPairLastT = {};
      ctx.commsLog = [];
      ctx.radioQueue = [];
    }
    ctx.hadPilotBrain = active;
  }

  function clearPilotLateral(pilot) {
    pilot.latErrFt = 0;
    pilot.latRateFtps = 0;
    pilot.latBiasCurrentFt = 0;
    pilot.latOffX = 0;
    pilot.latOffY = 0;
  }

  function clearPilotFlightBiases(pilot) {
    clearPilotLateral(pilot);
    pilot.speedErrKt = 0;
    pilot.speedRateKtps = 0;
    pilot.speedBiasCurrentKt = 0;
    pilot.appliedSpeedBiasKt = 0;
    pilot.appliedAltRateFtps = 0;
    pilot.winAltErrFt = 0;
    pilot.winAltRateFtps = 0;
    pilot.winAltW = 0;
    pilot.winAltCurrentFt = 0;
    pilot.unstableCheckedWin = 0;
    pilot.unstableCheckedShort = 0;
  }

  function nominalKiasOf(a, fallback = 220) {
    const rawKias = a.iasKt ?? a.kt ?? fallback;
    const spdBias = a.pilot?.appliedSpeedBiasKt ?? a.pilot?.speedBiasCurrentKt;
    return (Number.isFinite(spdBias) && spdBias !== 0) ? rawKias - spdBias : rawKias;
  }

  function unstableGoAroundTick() {
    if (!(ctx.pilotBrainActive() && setup.flyingDeviations)) return;
    const rwy = ctx.circuitRunway();
    if (!rwy) return;
    const rwyTrack = compassDegFromVector(rwy.up.x - rwy.th.x, rwy.up.y - rwy.th.y);
    const shortOutFt = UNSTABLE_GATES.shortFinalNm * FT_PER_NM;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (a.spacing?.deconflict?.move === 'unstable_go_around' && (a.phase !== 'go_around' || !flownOf(a, 'move'))) {
        ctx.clearDeconflictTag(a);
      }
      if (!a.active || a.landed || a.taxi || a.ground || a.onGround || ctx.t < a.startsAt || !a.pilot || a.engineFailed || flownOf(a, 'pfl') || isCoupledWingman(a)) continue;
      if (
        a.phase === 'go_around' || a.phase === 'climb'
        || a.command === 'go_around' || a.command === 'low_approach'
        || a.command === 'move_over' || a.command === 'fly_through'
        || a.command === 'breakout'
      ) continue;
      if (a.phase !== 'final' && a.phase !== 'straight_in') continue;
      if (!Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      const off = legOffsetsFt(rwy.th, rwy.up, a);
      const outFt = -off.alongFt;
      const crossErrFt = Math.abs(off.crossFt);
      if (!(outFt > 200)) continue;
      const trk = a.trackDeg ?? a.headingDeg ?? rwyTrack;
      if (Math.abs(wrapDeg180(trk - rwyTrack)) > 45) continue;
      const winOutFt = (routeWindowOf(ctx.patternFor(a) ?? ctx.routeOf(a)).windowNm ?? UNSTABLE_GATES.windowNm) * FT_PER_NM;
      const altErrFt = a.altBiasCurrentFt || 0;
      const speedErrKt = a.pilot.appliedSpeedBiasKt || 0;
      let tripped = false;
      if (outFt <= winOutFt && outFt > shortOutFt && !a.pilot.unstableCheckedWin) {
        a.pilot.unstableCheckedWin = 1;
        if (
          Math.abs(altErrFt) > UNSTABLE_GATES.windowAltErrFt
          || speedErrKt > UNSTABLE_GATES.windowSpeedOverKt
          || crossErrFt > UNSTABLE_GATES.windowCrossErrFt
        ) {
          tripped = true;
        }
      } else if (outFt <= shortOutFt && outFt > 200 && !a.pilot.unstableCheckedShort) {
        a.pilot.unstableCheckedShort = 1;
        if (
          altErrFt > UNSTABLE_GATES.shortFinalAltHighFt
          || speedErrKt > UNSTABLE_GATES.shortFinalSpeedOverKt
          || crossErrFt > UNSTABLE_GATES.shortFinalCrossErrFt
        ) {
          tripped = true;
        }
      }
      if (tripped) {
        ctx.startGoAround(a);
        if (flownOf(a, 'move')?.route?.id === FLOWN_ID.GO_AROUND) {
          ctx.setDeconflictTag(a, { move: 'unstable_go_around', layer: 'pilot', rule: 'unstable approach go-around' });
          ctx.pilotStats.unstableGoArounds += 1;
        }
      }
    }
  }

  function pilotBrainTick() {
    if (!ctx.pilotBrainActive()) return;
    const tickIndex = Math.round(ctx.steps / DECONFLICT.decideEverySteps);
    const pSeed = ctx.pilotSeedOf();
    const flags = {
      flyingDeviations: Boolean(setup.flyingDeviations),
      oodaPerception: Boolean(setup.oodaPerception),
    };
    const dtTick = STEP_SEC * DECONFLICT.decideEverySteps;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (!a.active || a.landed || a.taxi || a.ground || ctx.t < a.startsAt || !a.pilot || isCoupledWingman(a)) continue;
      tickPilotBrain(a.pilot, dtTick, a.phase, tickIndex, pSeed, flags);
      if (flags.flyingDeviations) {
        if (a.phase === 'initial' || a.phase === 'downwind') ensureLapGeometryDraws(a.pilot, pSeed);
        if (LEVEL_WANDER_PHASES.has(a.phase) && !a.engineFailed && Number.isFinite(a.alt) && (a.alt - (a.altBiasCurrentFt ?? 0)) >= 2550) {
          const b = Number.isFinite(a.altBiasCurrentFt) ? a.altBiasCurrentFt : 0;
          ctx.pilotStats.altErrSumSq += b * b;
          ctx.pilotStats.altErrSamples++;
        }
      }
    }
    if (flags.flyingDeviations) unstableGoAroundTick();
  }

  function pilotOodaAndRadioTick() {
    if (!ctx.oodaPerceptionActive()) return;
    const tickIndex = Math.round(ctx.steps / DECONFLICT.decideEverySteps);
    const pSeed = ctx.pilotSeedOf();
    const dtTick = STEP_SEC * DECONFLICT.decideEverySteps;
    const oodaAircraft = ctx.aircraft.some((x) => x.ground) ? ctx.aircraft.filter((x) => !x.ground) : ctx.aircraft;
    updateCircuitAwareness(oodaAircraft, ctx.t, dtTick, tickIndex, pSeed);
    if (ctx.annexJRadioActive()) return;

    // CYMJ single-channel VHF pilot self-calls (both Tower ON & OFF when oodaPerception is ON, FPO-D4).
    const airborne = [];
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (a.active && !a.landed && !a.taxi && !a.ground && ctx.t >= a.startsAt && a.pilot && Number.isFinite(a.x) && Number.isFinite(a.y)) {
        airborne.push(a);
      }
    }
    if (airborne.length === 0) return;
    airborne.sort((p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));
    const txSec = PILOT_SHARED.radioTxDurationSec ?? 3.0;
    const cueRangeFt = (PILOT_SHARED.radioCueRadiusNm ?? 3.0) * FT_PER_NM;
    const cueRangeSq = cueRangeFt * cueRangeFt;

    for (let i = 0; i < airborne.length; i++) {
      const a = airborne[i];
      const prev = a.pilot.lastRadioPhase;
      const cur = a.phase ?? '';
      a.pilot.lastRadioPhase = cur;
      if (isCoupledWingman(a) || prev === undefined || cur === prev) continue;
      let kind = null;
      let text = null;
      if (cur === 'initial') {
        kind = 'pilot_initial';
        text = `${a.id}, initial 29L`;
      } else if (cur === 'final_turn') {
        kind = 'pilot_perch';
        text = `${a.id}, perch, gear down`;
      } else if (cur === 'straight_in' && prev !== 'straight_in' && prev !== 'final') {
        kind = 'pilot_straight_in';
        text = `${a.id}, straight-in 29L`;
      } else if (cur === 'final' && prev !== 'final_turn' && prev !== 'straight_in') {
        kind = 'pilot_final';
        text = `${a.id}, final 29L`;
      }
      if (!kind) continue;
      if (ctx.t < ctx.radio.busyUntilT) {
        // Stepped-on overlapping transmission on single CYMJ VHF bus: garbled cue, do NOT cue pilots.
        ctx.radio.steppedOnCount++;
        const nextUntil = Math.max(ctx.radio.busyUntilT, ctx.t + txSec);
        ctx.radio.busySec += Math.max(0, nextUntil - ctx.radio.busyUntilT);
        ctx.radio.busyUntilT = nextUntil;
        ctx.pushCommsLog({ t: ctx.t, untilT: ctx.t + txSec, speaker: a.id, role: 'pilot', kind, text, steppedOn: true });
      } else {
        ctx.radio.busyUntilT = ctx.t + txSec;
        ctx.radio.txId = a.id;
        ctx.radio.txRole = 'pilot';
        ctx.radio.txText = text;
        ctx.radio.busySec += txSec;
        ctx.radio.callCount++;
        ctx.pushCommsLog({ t: ctx.t, untilT: ctx.t + txSec, speaker: a.id, role: 'pilot', kind, text, steppedOn: false });
        for (let j = 0; j < airborne.length; j++) {
          if (i === j) continue;
          const b = airborne[j];
          const dx = b.x - a.x, dy = b.y - a.y;
          if (dx * dx + dy * dy > cueRangeSq) continue;
          if (!b.pilot.distracted || keyedUniform(pSeed, (b.pilot.callHash ^ a.pilot.callHash) >>> 0, STREAM_ID.ACQ + 100, tickIndex) < 0.5) {
            stampPilotCue(b, a.id, ctx.t);
          }
        }
      }
    }
  }

  /**
   * Where an aircraft will be along the centreline, ft from the threshold, `sec` from now: walked along the path
   * it is following at its route's speeds in today's wind (the wind triangle's ground speed on each leg), wrapping
   * modulo endFt on closed pattern routes (BUG-15: fixes Lap 2+ blindness in breakLaterTick), then straight on
   * toward the threshold at its last speed once an open path ends. Sampled each second over the next five minutes.
   */
  function leaderTrack(a, alongOf) {
    const path = pathOf(a);
    const wind = ctx.windNow();
    const samples = [alongOf(a)];
    const rp = path ? routePath(path.route, path.options) : null;
    const rpts = path ? path.route.points : null;
    const endFt = rp ? rp.lengthFt : 0;
    const closed = Boolean(path && isClosedRoute(path.route) && endFt > 0);
    let d = Number.isFinite(path?.distFt) ? path.distFt : (a.distFt ?? 0);
    if (closed) d = ((d % endFt) + endFt) % endFt;
    let gs = ktToFtps(a.gsKt ?? a.iasKt ?? 120), here = samples[0];
    let pCur = rp && d < endFt ? posOnResolvedPath(rp, rpts, d) : null;
    const ensureUpTo = (targetIdx) => {
      while (samples.length <= targetIdx) {
        if (rp && (closed || d < endFt)) {
          const p = pCur ?? posOnResolvedPath(rp, rpts, d);
          const wt = windTriangle(p.headingDeg ?? 0, iasToTasKt(ownKiasAt(a, path.route, d) ?? p.kt ?? a.iasKt ?? 120, p.alt ?? a.alt), wind.windFromDeg, wind.windKt);
          gs = ktToFtps(Math.max(40, wt.groundSpeedKt));
          d += gs;
          if (closed && d >= endFt) d -= endFt;
          const pNext = posOnResolvedPath(rp, rpts, closed ? d : Math.min(d, endFt));
          here = alongOf(pNext);
          pCur = (closed || d < endFt) ? pNext : null;
        } else here -= gs;
        samples.push(here);
      }
    };
    return (sec) => {
      const k = Math.max(0, Math.min(299, Math.floor(sec)));
      ensureUpTo(k + 1);
      return samples[k] + (samples[k + 1] - samples[k]) * Math.max(0, Math.min(1, sec - k));
    };
  }

  /**
   * Spacing on final (TR-R18, TR-58; the owner's ruling): an aircraft on Pattern 1's inner downwind
   * that would roll out on final less than EVADE.finalSpacingFt from traffic on final extends its downwind to turn
   * in behind it, and breaks out only if the extension would reach the overhead pattern's base and 45° leg.
   * Traffic on final is anyone lined up with the runway and heading for it, within reach of the longest extension.
   */
  /** Base final/downwind spacing target (ft), honoring opt-in `setup.finalSpacingFt` (TR-275). */
  function baseFinalSpacingFt() {
    return (Number.isFinite(setup.finalSpacingFt) && setup.finalSpacingFt > 0) ? setup.finalSpacingFt : EVADE.finalSpacingFt;
  }

  /** True iff `follower` is #2 in a post-split formation stream (`split_sequence`) spacing behind its own Lead. */
  function isSplitStreamWingBehindLead(follower, leader) {
    const ff = follower?.formation;
    const lf = leader?.formation;
    return Boolean(
      ff && lf
      && !ff.coupled && !lf.coupled
      && ff.role === 'wing' && lf.role === 'lead'
      && ff.flightId && ff.flightId === lf.flightId
      && ff.phase === 'split_sequence',
    );
  }

  /** Effective spacing target (ft) for `follower` behind `leader`, honoring opt-in `setup.dissimilarFinalSpacingFt` (WFO:S2.404, TR-275) and 3.0 s stream trail for a `split_sequence` wingman behind its own Lead (SMM 12.33 pp. 220-221). */
  function spacingTargetFor(follower, leader, finalGsFtps = 200) {
    if (isSplitStreamWingBehindLead(follower, leader)) {
      const trailSec = Number.isFinite(follower.formation?.trailSec) && follower.formation.trailSec > 0
        ? follower.formation.trailSec
        : FORMATION_DEFAULTS.trailSec;
      // SMM 12.33 pp. 220-221: 3.0 s stream trail (~600 ft min floor est. at 120 KIAS) so #2 stays in stream behind an extending Lead.
      return Math.max(600, Math.round(trailSec * Math.max(100, finalGsFtps)));
    }
    const base = baseFinalSpacingFt();
    const diss = Number.isFinite(setup.dissimilarFinalSpacingFt) && setup.dissimilarFinalSpacingFt > 0
      ? setup.dissimilarFinalSpacingFt
      : 0;
    return (diss > 0 && ctx.fliesPattern1(follower) && leader && !ctx.fliesPattern1(leader)) ? Math.max(base, diss) : base;
  }

  function spacingTick() {
    const pat = ctx.routeById('PAT1');
    const rwy = ctx.circuitRunway();
    if (!pat || !rwy || !pat.points[12]) return;
    const opt = ctx.routeOptions();
    const perch = routePath(pat, opt).points.find((p) => p.tag === 'perch');
    if (!perch) return;
    const th = rwy.th, ux = (rwy.up.x - th.x) / rwy.len, uy = (rwy.up.y - th.y) / rwy.len;
    const live = ctx.aircraft.filter((a) => a.active && !a.landed && !a.ground && ctx.t >= a.startsAt && Number.isFinite(a.x) && Number.isFinite(a.y));
    const alongOf = (p) => -runwayFrameFt(p.x, p.y, th, ux, uy).alongFt;
    const oodaOn = ctx.oodaPerceptionActive();
    const pilotDevOn = ctx.pilotBrainActive() && Boolean(setup.flyingDeviations);
    const pSeed = (oodaOn || pilotDevOn) ? ctx.pilotSeedOf() : 0;

    // BUG-28: clear per-pass perchRoll & shortExtRoll BEFORE early exit, keeping both alive through
    // `downwind`, `final_turn`, and `final` so deconflict.js & hotspot-log.js attribute downstream escalations accurately.
    for (const f of live) {
      if (f.landing && CLEAR_SPACING_ROLL_PHASES.has(f.phase)) {
        if (f.landing.perchRoll !== undefined) delete f.landing.perchRoll;
        if (f.landing.shortExtRoll !== undefined) delete f.landing.shortExtRoll;
      }
      if (f.pilot?.spacingDrawn && (CLEAR_SPACING_PILOT_PHASES.has(f.phase) || f.engineFailed || flownOf(f, 'pfl'))) {
        clearSpacingPassDraws(f.pilot);
      }
    }

    // BUG-22: sort inner-downwind followers closest-to-perch first (largest alongOf) so ship #1 extends and pushes its
    // new EXTEND_FLOWN into `leaders[]` immediately before ship #2 plans its slot in the same 0.5 s tick.
    const followers = live
      .filter((f) => {
        if (isCoupledWingman(f)) return false;
        const fp = ctx.patternFor(f);
        return Boolean(fp && f.routeId === fp.id && f.phase === 'downwind' && !f.spacing?.deconflict && !f.flown && !f.sideStep);
      })
      .sort((a, b) => alongOf(b) - alongOf(a));
    if (!followers.length) return;

    const rwyTrack = compassDegFromVector(ux, uy);
    const windowFt = routeWindowOf(pat).outFt;
    // TR-181's limit, "the base leg of either pattern" (TR-193 (3), the owner: the review reviewer's patch 26): the nearer
    // of Pattern 1's square leg and 45 and each Grob design's (astra-design.js wayBack; TR-188 lets a design move them),
    // for both types. Only a design at least one Grob is flying counts (TR-202). Pass custom `numbers` (BUG-22).
    const flown = (r) => live.some((a) => ctx.patternFor(a) === r);
    const activeAstraRoutes = setup.routes.filter((r) => ctx.isAstraPattern(r) && flown(r));
    const grobLines = activeAstraRoutes.map((r) => astraFor(r).numbers.wayBack).filter(Boolean)
      .flatMap((wb) => [[6, wb.square], [7, wb.leg45]]);
    const limitOf = (from, numbers = null) => Math.min(extendLimitFt(pat.points, from, numbers), ...grobLines.map(([i, line]) => {
      const pts = [pat.points[0], pat.points[1]];
      pts[i] = line.a; pts[i + 1] = line.b;
      return extendLimitFt(pts, from, numbers);
    }));
    const pat1Numbers = routePath(pat, opt).points.numbers ?? harvardFor(pat).numbers;
    const limitFt = limitOf(perch, pat1Numbers);
    const baseSpacingFt = baseFinalSpacingFt();
    const maxSpacingFt = Math.max(
      baseSpacingFt,
      Number.isFinite(setup.dissimilarFinalSpacingFt) && setup.dissimilarFinalSpacingFt > 0 ? setup.dissimilarFinalSpacingFt : 0,
    );
    const maxWindowFt = Math.max(windowFt, ...activeAstraRoutes.map((r) => routeWindowOf(r).outFt));
    const reachFt = maxWindowFt + maxSpacingFt + (Number.isFinite(limitFt) ? Math.max(0, limitFt) : 3 * FT_PER_NM);
    const wind = ctx.windNow();

    const evalMultiSpacing = (askBase, list, minFor, limFt) => {
      if (!list.length) return 0;
      const firstMin = minFor(list[0]);
      let uniform = true;
      for (let i = 1; i < list.length; i++) {
        if (minFor(list[i]) !== firstMin) { uniform = false; break; }
      }
      if (uniform) {
        return firstMin === EVADE.finalSpacingFt
          ? spacingExtensionFt({ ...askBase, leaders: list, limitFt: limFt })
          : spacingExtensionFt({ ...askBase, leaders: list, minSpacingFt: firstMin, limitFt: limFt });
      }
      let e = 0;
      const dwGs = Math.max(askBase.downwindGsFtps, 1);
      for (let guard = 0; guard < 16; guard++) {
        let bump = 0;
        for (let i = 0; i < list.length; i++) {
          const l = list[i];
          const req = spacingExtensionFt({
            ...askBase,
            rolloutSec: askBase.rolloutSec + e / dwGs,
            rolloutFt: askBase.rolloutFt + e,
            leaders: [l],
            minSpacingFt: minFor(l),
            limitFt: Math.max(0, limFt - e),
          });
          if (req === null) return null;
          if (req > bump) bump = req;
        }
        if (bump === 0) return e;
        e += bump;
        if (e > limFt) return null;
      }
      return null;
    };

    const extendMetaOf = (a) => {
      const move = flownOf(a, 'move');
      if (move?.route?.id !== FLOWN_ID.EXTEND) return null;
      const rp = routePath(move.route, flownRouteOptions);
      const rpts = move.route.points;
      const endFt = rp.lengthFt;
      let d = a.distFt ?? 0;
      for (let sec = 0; sec <= 240; sec++) {
        const p = posOnResolvedPath(rp, rpts, Math.min(d, endFt));
        if (p.phase === 'final' || d >= endFt) return { rolloutSec: sec, rolloutFt: alongOf(p) };
        const wt = windTriangle(p.headingDeg ?? 0, iasToTasKt(p.kt ?? a.iasKt ?? 120, p.alt ?? a.alt), wind.windFromDeg, wind.windKt);
        d += ktToFtps(Math.max(40, wt.groundSpeedKt));
      }
      return { rolloutSec: null, rolloutFt: alongOf(a) };
    };

    const leaders = [];
    for (const a of live) {
      if (isCoupledWingman(a) || flownOf(a, 'move')?.route?.id === FLOWN_ID.BREAKOUT) continue;
      const { alongFt: along, acrossFt: across } = runwayFrameFt(a.x, a.y, th, ux, uy);
      const off = Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack));
      // W-01 (TR-284): resolve each leader's glide slope from its own fleet's pattern Window/approachLine.
      const leaderLine = approachLine(ctx.patternFor(a) ?? pat);
      const glideFt = THRESHOLD_DATA_ELEV_FT + leaderLine.slope * (-along + NUMBER_BASE_PAST_THRESHOLD_FT);
      const onInitial = a.phase === 'initial' && a.routeId === ctx.patternFor(a)?.id;
      const isClearedGulapLeader = Boolean(
        (a.phase === 'gulap' || a.routeId === 'ENT_GULAP')
        && !a.formation?.gulapBrokeOff
        && along < 0 && -along <= 5.5 * FT_PER_NM
        && linedUp(across, off, { maxAcrossFt: 1500, maxOffDeg: 35 }),
      );
      const landing = isClearedGulapLeader
        || (!onInitial && linedUp(across, off, { maxAcrossFt: 2000, maxOffDeg: 30 }) && along < 0 && -along <= reachFt && a.alt <= glideFt + 500);
      const extending = a.flown?.route.id === FLOWN_ID.EXTEND;
      // Turning final in its own pattern: Pattern 1 for a CT-156, the Astra pattern for an Astra (both types lead and follow, spec 4.19 item 6).
      const turningFinal = a.routeId === ctx.patternFor(a)?.id && a.phase === 'final_turn' && !flownOf(a, 'move');
      if (!landing && !extending && !turningFinal) continue;
      const extMeta = extending ? extendMetaOf(a) : null;
      leaders.push({
        a,
        distAt: leaderTrack(a, alongOf),
        isExtending: extending,
        downwindAlongFt: alongOf(a),
        rolloutSec: extMeta?.rolloutSec ?? null,
        rolloutFt: extMeta?.rolloutFt ?? null,
      });
    }
    if (!leaders.length) return;
    const ct156 = {
      perch, windowFt, limitFt, numbers: pat1Numbers,
      extend: (from, e, join, bankComp = 1.0) => buildExtendedDownwind(pat.points, from, wind.windFromDeg, wind.windKt, perch, e, join, pat1Numbers, bankComp),
    };
    const followerPattern = (fp) => {
      if (fp === pat) return ct156;
      if (!ctx.isAstraPattern(fp)) return null;
      const aBuilt = flownBuildOf(fp, opt);
      const aPerch = aBuilt?.perch;
      const winInfo = routeWindowOf(fp);
      const win = winInfo?.pt ?? ctx.windowOf(fp);
      if (!aPerch || !win) return null;
      const astra = astraFor(fp); // its points and numbers from its design (astra-design.js)
      const numbers = aBuilt.numbers ?? astra.numbers;
      return {
        perch: aPerch, windowFt: winInfo.outFt, limitFt: limitOf(aPerch, numbers), numbers,
        extend: (from, e, join, bankComp = 1.0) => buildAstraExtendedDownwind(astra.points, from, wind.windFromDeg, wind.windKt, aPerch, e, join, numbers, bankComp),
      };
    };

    const fpOwnCache = oodaOn ? new Map() : null;
    const getFollowerOwn = (fp) => {
      if (!fpOwnCache) return followerPattern(fp);
      let cached = fpOwnCache.get(fp.id);
      if (cached === undefined) {
        cached = followerPattern(fp) ?? null;
        fpOwnCache.set(fp.id, cached);
      }
      return cached;
    };

    for (const f of followers) {
      const fp = ctx.patternFor(f);
      const fAlongFt = alongOf(f);
      // In the stream, Lead settles his downwind first: #2 fixed on his own turn could otherwise turn final inside a Lead who
      // then extends, and the pair is left out of each other's conflict checks after the split.
      const ownLead = ctx.formationPartner(f);
      if (isSplitStreamWingBehindLead(f, ownLead) && ownLead.active && ownLead.phase === 'downwind'
        && ownLead.flown?.route?.id !== FLOWN_ID.EXTEND && alongOf(ownLead) > fAlongFt) continue;
      // #2 in the stream always turns final behind his own Lead. He never fits in ahead of him, however big the gap looks.
      const followOwnLead = (l) => (isSplitStreamWingBehindLead(f, l.a)
        && !(l.a.phase === 'downwind' && l.downwindAlongFt < fAlongFt) ? { ...l, mustFollow: true } : l);
      const useOodaSpacing = oodaOn && Boolean(f.pilot);
      let hasAware = false;
      let hasUnsightedSi = false;
      if (useOodaSpacing) {
        for (let i = 0; i < leaders.length; i++) {
          const l = leaders[i];
          if (l.a === f) continue;
          const ownLeadInSplit = isSplitStreamWingBehindLead(f, l.a);
          if (!ownLeadInSplit && isFormationProtectedPair(f, l.a, ctx.t)) continue;
          if (l.isExtending && l.a.phase === 'downwind' && l.downwindAlongFt < fAlongFt - 200 && l.rolloutSec == null) continue;
          if (ownLeadInSplit || isPilotAwareL1(f, l.a.id, ctx.t)) { hasAware = true; break; }
          if (!hasUnsightedSi && ctx.isStraightIn(ctx.routeOf(l.a))) hasUnsightedSi = true;
        }
        if (!hasAware && (!hasUnsightedSi || f.landing?.perchRoll === 'perch')) continue;
      }
      const own = getFollowerOwn(fp);
      if (!own) continue;
      if (useOodaSpacing && !hasAware && (alongOf(own.perch) - fAlongFt) > 1200) continue;
      // Flown once without extending, all the way to the threshold: when and where it would roll out, and how fast
      // it then comes down final (the circuit's own final, which it joins).
      const plain = own.extend(ctx.stateOf(f), 0, own.windowFt);
      if (plain.rolloutSec == null) continue;
      let rolloutFt;
      let extendFt = null;
      let leader = null;
      let usedShortExtend = false;
      let shortTargetFt = 1000;
      let oodaSpacingMeta = null;
      let oodaBlunderRule = false;

      if (useOodaSpacing) {
        // Probabilistic 2,000 ft spacing under Pilot Eyes (FPO-D7, FPO-F16): filter leaders through L1 awareness,
        // keeping a split_sequence #2 visually locked onto its own Lead at the 3.0 s stream-trail floor (SMM 12.33).
        const rawAhead = leaders.filter((l) => {
          if (l.a === f) return false;
          if (!isSplitStreamWingBehindLead(f, l.a) && isFormationProtectedPair(f, l.a, ctx.t)) return false;
          if (l.isExtending && l.a.phase === 'downwind' && l.downwindAlongFt < fAlongFt - 200 && (l.rolloutSec == null || l.rolloutSec > plain.rolloutSec)) {
            return false;
          }
          return true;
        }).map(followOwnLead);
        if (!rawAhead.length) continue;
        const ahead = [];
        const unsightedSi = [];
        for (let i = 0; i < rawAhead.length; i++) {
          const l = rawAhead[i];
          if (isSplitStreamWingBehindLead(f, l.a) || isPilotAwareL1(f, l.a.id, ctx.t)) ahead.push(l);
          else if (ctx.isStraightIn(ctx.routeOf(l.a))) unsightedSi.push(l);
        }
        rolloutFt = alongOf(plain.rollout);
        const finalGsFtps = rolloutFt / Math.max(1, plain.endSec - plain.rolloutSec);
        const askBase = { rolloutSec: plain.rolloutSec, rolloutFt, downwindGsFtps: ktToFtps(f.gsKt ?? f.iasKt ?? 120), finalGsFtps };
        let draw = null;
        let perceivedMinFt = baseSpacingFt;
        let perceivedAhead = null;
        let minForOoda = () => baseSpacingFt;
        if (ahead.length > 0) {
          draw = ensureSpacingPassDraws(f.pilot, pSeed);
          const prof = Object.hasOwn(PILOT_PROFILES, f.pilot.skillId) ? PILOT_PROFILES[f.pilot.skillId] : null;
          minForOoda = (l) => {
            const target = spacingTargetFor(f, l.a, finalGsFtps);
            if (isSplitStreamWingBehindLead(f, l.a)) return target;
            return draw ? perceivedSpacingFt(target, draw.rangeErr) : target;
          };
          perceivedMinFt = draw ? perceivedSpacingFt(baseSpacingFt, draw.rangeErr) : baseSpacingFt;
          perceivedAhead = ahead.map((l) => {
            if (isSplitStreamWingBehindLead(f, l.a)) return l;
            const mixed = (prof?.spacing && ctx.fliesPattern1(f) && !ctx.fliesPattern1(l.a)) ? prof.spacing.mixedBias : 0;
            const scale = Math.max(0.5, Math.min(1.6, 1 + (draw?.closureErr ?? 0) + mixed));
            return scale === 1 ? l : { ...l, perceivedRateScale: scale };
          });
          extendFt = evalMultiSpacing(askBase, perceivedAhead, minForOoda, Math.max(0, own.limitFt));
        } else {
          extendFt = 0;
        }
        if (extendFt === 0) {
          // Emergent unseen-leader "perch anyway" (FPO-F16): only right near the perch (<= 1,200 ft before perch)
          // when still unaware of a conflicting straight-in and no sighted leader forced an extension.
          if (unsightedSi.length > 0 && f.landing?.perchRoll !== 'perch' && (alongOf(own.perch) - fAlongFt) <= 1200) {
            let conflictUnsighted = null;
            let maxUnsightedScore = -1;
            for (let i = 0; i < unsightedSi.length; i++) {
              const u = unsightedSi[i];
              const uTarget = spacingTargetFor(f, u.a);
              const req = uTarget === EVADE.finalSpacingFt
                ? spacingExtensionFt({ ...askBase, leaders: [u], limitFt: Math.max(0, own.limitFt) })
                : spacingExtensionFt({ ...askBase, leaders: [u], minSpacingFt: uTarget, limitFt: Math.max(0, own.limitFt) });
              if (req !== 0) {
                const score = req === null ? Infinity : req;
                if (score > maxUnsightedScore) { maxUnsightedScore = score; conflictUnsighted = u; }
              }
            }
            if (conflictUnsighted) {
              const lg = groupOf(f, 'landing');
              const hadRoll = lg.perchRoll !== undefined;
              lg.perchRoll = 'perch';
              if (!hadRoll && hotSpotLog) {
                hotSpotLog.onSpacing(ctx.t, f, conflictUnsighted.a, 'perch_anyway', {
                  rule: 'perched ahead of unsighted straight-in',
                  meta: { pilotError: 'unsighted_perch' },
                });
              }
            }
          }
          continue;
        }
        const pickLeader = (list, minFn) => {
          if (list.length === 1) return list[0];
          let best = list[0];
          let maxSingle = -1;
          for (let i = 0; i < list.length; i++) {
            const l = list[i];
            const single = spacingExtensionFt({ ...askBase, leaders: [l], minSpacingFt: minFn(l), limitFt: Math.max(0, own.limitFt) });
            const score = single === null ? Infinity : single;
            if (score > maxSingle) { maxSingle = score; best = l; }
          }
          return best;
        };
        leader = pickLeader(perceivedAhead, minForOoda);
        let effectiveMinFt = minForOoda(leader);
        if (ctx.isStraightIn(ctx.routeOf(leader.a))) {
          const lg = groupOf(f, 'landing');
          if (lg.perchRoll === 'perch') continue;
          if (draw?.blunder) {
            const hadRoll = lg.perchRoll !== undefined;
            lg.perchRoll = 'perch';
            if (!hadRoll && hotSpotLog) {
              hotSpotLog.onSpacing(ctx.t, f, leader.a, 'perch_anyway', {
                rule: 'spacing misjudgement ahead of straight-in',
                meta: { pilotError: 'spacing_blunder' },
              });
            }
            continue;
          }
        } else if (draw?.blunder) {
          const blunderMinFor = (l) => (isSplitStreamWingBehindLead(f, l.a)
            ? minForOoda(l)
            : Math.max(800, minForOoda(l) * 0.5));
          const blunderExtendFt = evalMultiSpacing(askBase, perceivedAhead, blunderMinFor, Math.max(0, own.limitFt));
          if (blunderExtendFt === 0) continue;
          if (blunderExtendFt !== null && (extendFt === null || blunderExtendFt < extendFt)) {
            extendFt = blunderExtendFt;
            oodaBlunderRule = true;
            leader = pickLeader(perceivedAhead, blunderMinFor);
            effectiveMinFt = blunderMinFor(leader);
          }
        }
        oodaSpacingMeta = {
          perceivedMinFt: Math.round(effectiveMinFt),
          ...(oodaBlunderRule ? { pilotError: 'spacing_blunder' } : {}),
        };
      } else {
        // BUG-22: exclude EXTEND_FLOWN ships still flying downwind BEHIND `f` whose rollout is later than `f`'s (S02 fix),
        // while preserving same-tick and ahead-on-downwind EXTEND_FLOWN leaders and low-wing blind-cone checks.
        const ahead = leaders.filter((l) => {
          if (l.a === f) return false;
          const ownLeadInSplit = isSplitStreamWingBehindLead(f, l.a);
          if (!ownLeadInSplit && isFormationProtectedPair(f, l.a, ctx.t)) return false;
          if (!ownLeadInSplit && ctx.legacyBlindSpotOn() && isOccludedByLowWing(f, l.a)) return false;
          if (l.isExtending && l.a.phase === 'downwind' && l.downwindAlongFt < fAlongFt - 200 && (l.rolloutSec == null || l.rolloutSec > plain.rolloutSec)) {
            return false;
          }
          return true;
        }).map(followOwnLead);
        if (!ahead.length) continue;
        rolloutFt = alongOf(plain.rollout);
        const finalGsFtps = rolloutFt / Math.max(1, plain.endSec - plain.rolloutSec);
        const askBase = { rolloutSec: plain.rolloutSec, rolloutFt, downwindGsFtps: ktToFtps(f.gsKt ?? f.iasKt ?? 120), finalGsFtps };
        const ask = { ...askBase, leaders: ahead };
        const minForIdeal = (l) => spacingTargetFor(f, l.a, finalGsFtps);
        extendFt = evalMultiSpacing(askBase, ahead, minForIdeal, Math.max(0, own.limitFt));
        if (extendFt === 0) continue;
        // BUG-27 & BUG-04: pick the actual constraining #N-1 leader (largest individual extension, Infinity if forcing breakout),
        // never spawn-array order!
        leader = ahead[0];
        let maxSingleExt = -1;
        for (const l of ahead) {
          const lTarget = minForIdeal(l);
          const single = lTarget === EVADE.finalSpacingFt
            ? spacingExtensionFt({ ...ask, leaders: [l], limitFt: Math.max(0, own.limitFt) })
            : spacingExtensionFt({ ...ask, leaders: [l], minSpacingFt: lTarget, limitFt: Math.max(0, own.limitFt) });
          const score = single === null ? Infinity : single;
          if (score > maxSingleExt) { maxSingleExt = score; leader = l; }
        }
        // Behind a straight-in, default one in four doesn't extend (TR-74); Rev 2 passes setup.perchAnywayShare (0, 0.10, 0.25).
        // Auto-zeroed when a non-ideal Pilot Profile is active (FPO-F15/F16).
        if (ctx.isStraightIn(ctx.routeOf(leader.a))) {
          const lg = groupOf(f, 'landing');
          const hadRoll = lg.perchRoll !== undefined;
          const perchShare = isPilotProfileActive(setup.pilotProfile)
            ? 0
            : (Number.isFinite(setup.perchAnywayShare) ? setup.perchAnywayShare : EVADE.perchAnywayShare);
          lg.perchRoll ??= perchShare > 0 && rollFor(ctx.seed, `${f.id}:perch`, lg.perchRolls = (lg.perchRolls ?? 0) + 1) < perchShare ? 'perch' : 'extend';
          if (!hadRoll && lg.perchRoll === 'perch' && hotSpotLog) {
            hotSpotLog.onSpacing(ctx.t, f, leader.a, 'perch_anyway', { rule: 'perched anyway ahead of straight-in' });
          }
          if (lg.perchRoll === 'perch') continue;
        }
        // Mixed-final closing-speed misjudgement (TR-225, est.): inner-downwind Harvard behind a slower Grob rolls once
        // per downwind pass; when 'short', targets shortExtendTargetFt (default 1,000 ft, est.) instead of 2,000 ft.
        if (!isPilotProfileActive(setup.pilotProfile) && setup.shortExtendShare > 0 && ctx.fliesPattern1(f) && !ctx.fliesPattern1(leader.a)) {
          const lg = groupOf(f, 'landing');
          const hadShortRoll = lg.shortExtRoll !== undefined;
          lg.shortExtRoll ??= rollFor(ctx.seed, `${f.id}:shortExt`, lg.shortExtRolls = (lg.shortExtRolls ?? 0) + 1) < setup.shortExtendShare ? 'short' : 'normal';
          if (lg.shortExtRoll === 'short') {
            const targetSpacingFt = Number.isFinite(setup.shortExtendTargetFt) && setup.shortExtendTargetFt > 0 ? setup.shortExtendTargetFt : 1000;
            shortTargetFt = targetSpacingFt;
            const shortExtendFt = spacingExtensionFt({ ...ask, minSpacingFt: targetSpacingFt, limitFt: Math.max(0, own.limitFt) });
            if (shortExtendFt === 0) {
              if (!hadShortRoll && hotSpotLog) {
                hotSpotLog.onSpacing(ctx.t, f, leader.a, 'short_extend', {
                  rule: 'short extension behind slower Grob (est. closing-speed misjudgement)',
                  cause: 'short_extend',
                  meta: { extendFt: 0, targetSpacingFt, pilotError: 'short_extend' },
                });
              }
              continue;
            }
            if (shortExtendFt !== null && (extendFt === null || shortExtendFt < extendFt)) {
              extendFt = shortExtendFt;
              usedShortExtend = true;
            }
          }
        }
      }
      const devExtend = pilotDevOn && Boolean(f.pilot);
      let reqExtendFt = extendFt;
      let bankComp = 1.0;
      let pilotPerchErrFt = 0;
      if (devExtend && extendFt !== null) {
        ensureLapGeometryDraws(f.pilot, pSeed);
        const prof = Object.hasOwn(PILOT_PROFILES, f.pilot.skillId) ? PILOT_PROFILES[f.pilot.skillId] : null;
        bankComp = prof?.geom?.bankComp ?? 1.0;
        const rawPerchErrFt = Number.isFinite(f.pilot.perchErrFt) ? f.pilot.perchErrFt : 0;
        const isSplitWing = Boolean(f.formation && !f.formation.coupled && f.formation.role === 'wing' && f.formation.phase === 'split_sequence');
        pilotPerchErrFt = isSplitWing ? Math.max(0, rawPerchErrFt) : rawPerchErrFt;
        reqExtendFt = Math.max(-800, Math.min(Math.max(0, own.limitFt), extendFt + pilotPerchErrFt));
      }
      let flight = reqExtendFt === null ? null : own.extend(ctx.stateOf(f), reqExtendFt, undefined, bankComp);
      // The final turn rolls out a little short of a full extension: make up the shortfall once.
      const shortFt = (flight && reqExtendFt > 0) ? rolloutFt + reqExtendFt - alongOf(flight.rollout) : 0;
      if (shortFt > 50) {
        reqExtendFt = Math.ceil((reqExtendFt + shortFt) / 100) * 100;
        flight = reqExtendFt <= own.limitFt ? own.extend(ctx.stateOf(f), reqExtendFt, undefined, bankComp) : null;
      }
      if (!flight) {
        if (devExtend) f.pilot.pilotPerchDone = 1;
        // No room to extend: it breaks out (TR-181): the CT-156 by its own breakout, the Grob by the same procedure with
        // its own numbers, rejoining its own lap (TR-182; startAstraBreakout).
        const move = 'breakout';
        ctx.breakoutByRule(f);
        ctx.setDeconflictTag(f, { move, layer: 'rules', rule: 'spacing on final: no room to extend', with: leader.a.id });
        if (hotSpotLog) hotSpotLog.onDeconflict(ctx.t, f, leader.a, { move, layer: 'rules', rule: 'spacing on final: no room to extend', with: leader.a.id });
        continue;
      }
      if (devExtend) {
        if (!f.pilot.pilotPerchDone) {
          ctx.pilotStats.perchSpreadSumSq += pilotPerchErrFt * pilotPerchErrFt;
          ctx.pilotStats.perchSpreadCount++;
          f.pilot.pilotPerchDone = 1;
        }
        if (!(reqExtendFt > 0)) {
          ctx.beginManoeuvre(f, FLOWN_ID.EXTEND, 'Pilot perch variation', flight.track, { then: 'final', phase: 'downwind' });
          const varRolloutFt = alongOf(flight.rollout);
          ctx.setDeconflictTag(f, {
            move: 'pilot_variation',
            layer: 'pilot',
            rule: 'pilot perch variation',
            with: null,
            extendFt: reqExtendFt,
            rolloutFt: varRolloutFt,
          });
          leaders.push({
            a: f,
            distAt: leaderTrack(f, alongOf),
            isExtending: true,
            downwindAlongFt: fAlongFt,
            rolloutSec: flight.rolloutSec,
            rolloutFt: varRolloutFt,
          });
          continue;
        }
        extendFt = reqExtendFt;
      }
      ctx.beginManoeuvre(f, FLOWN_ID.EXTEND, 'Extended downwind', flight.track, { then: 'final', phase: 'downwind' });
      const newRolloutFt = alongOf(flight.rollout);
      ctx.setDeconflictTag(f, {
        move: 'extend_downwind',
        layer: 'rules',
        rule: usedShortExtend ? 'short extension behind slower Grob (est. closing-speed misjudgement)' : 'spacing on final',
        with: leader.a.id,
        extendFt,
        rolloutFt: newRolloutFt,
      });
      // BUG-22: immediately expose this new EXTEND_FLOWN to later downwind followers processed in the same 0.5 s tick.
      leaders.push({
        a: f,
        distAt: leaderTrack(f, alongOf),
        isExtending: true,
        downwindAlongFt: fAlongFt,
        rolloutSec: flight.rolloutSec,
        rolloutFt: newRolloutFt,
      });
      if (hotSpotLog) {
        if (usedShortExtend) {
          hotSpotLog.onSpacing(ctx.t, f, leader.a, 'extend_downwind', {
            rule: 'short extension behind slower Grob (est. closing-speed misjudgement)',
            cause: 'short_extend',
            meta: { extendFt: Math.round(extendFt), targetSpacingFt: shortTargetFt, pilotError: 'short_extend' },
          });
        } else if (oodaSpacingMeta) {
          hotSpotLog.onSpacing(ctx.t, f, leader.a, 'extend_downwind', {
            rule: oodaBlunderRule ? 'spacing misjudgement on final' : 'spacing on final',
            meta: { extendFt: Math.round(extendFt), ...oodaSpacingMeta },
          });
        } else {
          hotSpotLog.onSpacing(ctx.t, f, leader.a, 'extend_downwind', { rule: 'spacing on final', meta: { extendFt: Math.round(extendFt) } });
        }
      }
      // Tier 2b Ad-Hoc HITL Demand (Rev 2 Aim 2, BUG-27): only log stacked_downwind_tie when two EXTEND_FLOWN ships
      // actually contend for overlapping final slots (within finalSpacingFt rollout gap, e.g. under low-wing blind cone),
      // never for orderly conga-line extensions. Also attach live UI hitlTag (BUG-04/30).
      for (const other of leaders) {
        if (other.a === f || !other.isExtending) continue;
        const slotOverlap = Number.isFinite(other.rolloutFt) && Math.abs(other.rolloutFt - newRolloutFt) < baseSpacingFt;
        if (!slotOverlap || Math.hypot(f.x - other.a.x, f.y - other.a.y) > 3000) continue;
        f.hitlTag = Object.freeze({ kind: 'stacked_downwind_tie', with: other.a.id, label: deconflictLabel('stacked_downwind_tie', 'hitl', other.a.id), untilT: ctx.t + 5 });
        if (hotSpotLog?.onTowerHitlDemand) {
          hotSpotLog.onTowerHitlDemand(ctx.t, f, other.a, 'stacked_downwind_tie', {
            rule: 'two downwind aircraft contending for the same final slot (Tower sequencing needed)',
            meta: { leaderId: leader.a.id, extendFt: Math.round(extendFt) },
          });
        }
      }
    }
  }

  /**
   * Solo per-lap perch variation & tight-downwind bankComp final-turn overshoot (`FPO-D9`, `FPO-F17`, `FPO-F18`, `FPO-F19`).
   * Runs only when `flyingDeviations` is active (zero OFF cost) and triggers late (`~3 s` before earliest perch)
   * so `spacingTick()` stays unblocked for earlier downwind traffic. Never emits `[SPACING: ...]` or Tier 0 Green logs.
   */
  function pilotPerchVariationTick() {
    if (!(ctx.pilotBrainActive() && setup.flyingDeviations)) return;
    const pat = ctx.routeById('PAT1');
    const rwy = ctx.circuitRunway();
    if (!pat || !rwy || !pat.points[12]) return;
    const opt = ctx.routeOptions();
    const perch = routePath(pat, opt).points.find((p) => p.tag === 'perch');
    if (!perch) return;
    const th = rwy.th, ux = (rwy.up.x - th.x) / rwy.len, uy = (rwy.up.y - th.y) / rwy.len;
    const alongOf = (p) => -runwayFrameFt(p.x, p.y, th, ux, uy).alongFt;
    const pSeed = ctx.pilotSeedOf();
    const wind = ctx.windNow();
    const pat1Numbers = routePath(pat, opt).points.numbers ?? harvardFor(pat).numbers;
    const ct156Own = {
      perch,
      extend: (from, e, join, bankComp = 1.0) => buildExtendedDownwind(pat.points, from, wind.windFromDeg, wind.windKt, perch, e, join, pat1Numbers, bankComp),
    };
    const astraOwnCache = new Map();
    const ownFor = (fp) => {
      if (fp === pat) return ct156Own;
      if (!ctx.isAstraPattern(fp)) return null;
      if (astraOwnCache.has(fp.id)) return astraOwnCache.get(fp.id);
      const aBuilt = flownBuildOf(fp, opt);
      const aPerch = aBuilt?.perch;
      const win = ctx.windowOf(fp);
      if (!aPerch || !win) { astraOwnCache.set(fp.id, null); return null; }
      const astra = astraFor(fp);
      const numbers = aBuilt.numbers ?? astra.numbers;
      const own = {
        perch: aPerch,
        extend: (from, e, join, bankComp = 1.0) => buildAstraExtendedDownwind(astra.points, from, wind.windFromDeg, wind.windKt, aPerch, e, join, numbers, bankComp),
      };
      astraOwnCache.set(fp.id, own);
      return own;
    };
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const f = ctx.aircraft[i];
      if (!f.active || f.landed || ctx.t < f.startsAt || f.phase !== 'downwind' || !f.pilot || f.pilot.pilotPerchDone || f.flown || f.sideStep || f.spacing?.deconflict || f.engineFailed || isCoupledWingman(f)) continue;
      if (f.formation && !f.formation.coupled && f.formation.role === 'wing' && f.formation.phase === 'split_sequence') continue;
      if (!Number.isFinite(f.x) || !Number.isFinite(f.y)) continue;
      const fp = ctx.patternFor(f);
      if (!fp || f.routeId !== fp.id) continue;
      const own = ownFor(fp);
      if (!own) continue;
      ensureLapGeometryDraws(f.pilot, pSeed);
      const perchErrFt = Number.isFinite(f.pilot.perchErrFt) ? f.pilot.perchErrFt : 0;
      const intendedPerchAlong = alongOf(own.perch) + perchErrFt;
      if (alongOf(f) < Math.min(alongOf(own.perch), intendedPerchAlong) - 700) continue;
      const prof = Object.hasOwn(PILOT_PROFILES, f.pilot.skillId) ? PILOT_PROFILES[f.pilot.skillId] : null;
      const bankComp = prof?.geom?.bankComp ?? 1.0;
      const latBiasFt = Number.isFinite(f.pilot.latBiasCurrentFt) ? f.pilot.latBiasCurrentFt : 0;
      const crossDispFt = Math.abs(legOffsetsFt(rwy.th, rwy.up, f).crossFt - legOffsetsFt(rwy.th, rwy.up, own.perch).crossFt);
      const needsVariation = Math.abs(perchErrFt) >= 100 || (bankComp < 0.999 && Math.max(Math.abs(latBiasFt), crossDispFt) >= 80);
      ctx.pilotStats.perchSpreadSumSq += perchErrFt * perchErrFt;
      ctx.pilotStats.perchSpreadCount++;
      f.pilot.pilotPerchDone = 1;
      if (needsVariation) {
        const flight = own.extend(ctx.stateOf(f), perchErrFt, undefined, bankComp);
        if (flight?.track?.length >= 2) {
          ctx.beginManoeuvre(f, FLOWN_ID.EXTEND, 'Pilot perch variation', flight.track, { then: 'final', phase: 'downwind' });
          ctx.setDeconflictTag(f, {
            move: 'pilot_variation',
            layer: 'pilot',
            rule: 'pilot perch variation',
            with: null,
            extendFt: perchErrFt,
          });
        }
      }
    }
  }

  /**
   * The latest a Grob's later break may start, ft past the threshold (TR-194): where the lap as built (`built.track`, from
   * touchdown) is first on its climb-out within LATER_BREAK_CLIMB_OUT_BELOW_FT of pattern height; the departure end
   * (`runwayFt`, TR-84) if its climb-out never gets there, and never past it (G-35, TR-197, a working answer pending
   * the owner): with the level-off at 2,500 ft until past the departure end (TR-196) the climb-out is 500 ft below all the
   * way, so the cap is the departure end, as the CT-156's (TR-84). With the design's `latestBreak` set to
   * LATEST_BREAK_FIXED it is a set distance (latestBreakFixedFt, 4,300 ft: TR-194's cap, the owner's "Cap at ~4,300 ft
   * along"), never past the departure end either. Kept with the build (it changes only with the wind or design).
   */
  function latestBreakAlongFt(built, th, dep, runwayFt) {
    if (latestBreakCache.has(built)) return latestBreakCache.get(built);
    const k = built.numbers;
    let alongFt;
    if (k?.latestBreak === LATEST_BREAK_FIXED && Number.isFinite(k.latestBreakFixedFt)) alongFt = Math.min(runwayFt, k.latestBreakFixedFt);
    else {
      const topFt = Number.isFinite(k?.patternAltFt) ? k.patternAltFt - LATER_BREAK_CLIMB_OUT_BELOW_FT : NaN;
      const at = Number.isFinite(topFt) ? built.track.find((q) => q.phase === 'climb' && q.alt >= topFt) : null;
      alongFt = at ? Math.min(runwayFt, legOffsetsFt(th, dep, at).alongFt) : runwayFt;
    }
    latestBreakCache.set(built, alongFt);
    return alongFt;
  }

  const latestBreakCache = new WeakMap();

  /**
   * Pattern 1 as built for the run (route.js: circuit.js buildCircuit's track in today's wind), in the shape breakLaterTick
   * reads from a Grob's build (TR-212): { track, perch, breakAlongFt, numbers, downwindJoin }. The break point is where the
   * built track's break starts (its first 'break' point, buildCircuit's breakAlongFt as flown), the perch its 'perch'
   * point (as spacingTick and innerDownwind read it), the numbers it was built with (a Harvard design's, TR-213; CT156_INNER
   * otherwise), and the join for a later break just past
   * where the built break rolls out (ASTRA_DOWNWIND_JOIN_PAST_ROLLOUT_FT, the Grob's: joined any earlier, the nearest
   * part of Pattern 1 would be its break, not its downwind). Null when the route is not flown as built (rounded corners).
   * Kept with the track (it changes only with the wind, the temperature or the route).
   */
  function pattern1BuildOf(pat) {
    const track = pat ? routePath(pat, ctx.routeOptions()).points : null;
    if (!track?.length) return null;
    if (pattern1Builds.has(track)) return pattern1Builds.get(track);
    const th = pat.points[0], dep = pat.points[1];
    const brk = track.find((q) => q.tag === 'break'), perch = track.find((q) => q.tag === 'perch'), rollout = track.find((q) => q.tag === 'break_rollout');
    const view = brk && perch && rollout && th && dep ? {
      track, perch, breakAlongFt: legOffsetsFt(th, dep, brk).alongFt, numbers: track.numbers ?? harvardFor(pat).numbers,
      downwindJoin: { alongFt: legOffsetsFt(th, dep, rollout).alongFt - ASTRA_DOWNWIND_JOIN_PAST_ROLLOUT_FT },
    } : null;
    pattern1Builds.set(track, view);
    return view;
  }

  const pattern1Builds = new WeakMap();

  /**
   * Breaking later for spacing (the owner's ruling on the team's answers, TR-186 (26, 27): "a 2,000 ft spacing target on the
   * initial, the downwind and final, met by breaking later and perching later as needed"; map ticket 13). The perching
   * later is spacingTick's extension, for both types as before. This is the breaking later: for a type with its own
   * pattern (the Grob), and since the co-author's decision of 2 Nov 2026 19:35Z (issue log G-57, the owner told; TR-212, an exception
   * to TR-R37 he chose; setup.harvardLaterBreak, on unless turned off, off as before) for a CT-156 on Pattern 1 the same
   * way, with Pattern 1 as built for the run (pattern1BuildOf) and its own pieces (circuit.js buildLaterBreak), after
   * which it joins Pattern 1 on its downwind, where the extension (TR-58) still works. A Grob on its initial, settled on the centreline
   * before its break point (on its lap, or on the overhead it flies from its Initial spot), that would roll out on its
   * circuit downwind less than the spacing (EVADE.finalSpacingFt, 2,000 ft, the same aim as on final) behind another
   * aircraft of its own pattern on that downwind flies on along the initial and breaks later (astra-circuit.js
   * buildAstraLaterBreak), then joins its lap on the circuit downwind, where spacingTick can still make it perch later.
   * It is decided as spacingTick decides the extension, with the same code (evade.js spacingExtensionFt, leaderTrack),
   * measured along the circuit downwind instead of final: each one's distance still to go to the perch (along the runway,
   * from today's built perch), the follower's from where its own path rolls out of its break; breaking later by E rolls
   * out E further from the perch and E ÷ (its ground speed on the initial) later. One not yet on the circuit downwind
   * when the follower rolls out (behind it) or already past its perch (turning final; spacing on final takes over) is
   * clear. Only aircraft of its own pattern count: a CT-156's circuit downwind is 500 ft above (AIF 26-02 Amdt 2 para
   * 3f.i), a stacked crossing (TR-192), not a spacing to keep (an interpretation of TR-186 (26), for the owner's look).
   * The break moves no later than where its own pattern's climb-out is still 500 ft below pattern height (the owner, TR-194)
   * and never past the departure end (TR-84; G-35, TR-197, a working answer pending the owner): read off the lap as built in
   * this wind (`built.track`, its climb from touchdown; latestBreakAlongFt). With the level-off at 2,500 ft until past the
   * departure end (TR-196) that is the departure end; flown straight to 3,000 ft (climbOutLevel) it was about 4,400 ft
   * past the threshold in calm air (the owner's "about 4,300 ft", an estimate), sooner into a headwind, which climbs more
   * steeply over the ground; the design's `latestBreak` set to a fixed distance flies TR-194's 4,300 ft. The review measured six Grobs 800 ft apart on the initial: breaking
   * as late as the departure end, the last ones held 3,000 ft over a Grob climbing out 251 ft below. By TR-251 (the owner's ruling), the latest an aircraft may break later is the departure end of the runway (`latestBreakAlongFt`, capped at
   * `runwayFt`); when even breaking at the departure end cannot achieve 2,000 ft downwind spacing (`wantFt === null`), it
   * turns into a fly-through (`startFlyThrough(f)`) rather than cramming a break onto downwind. With no climb-out in the build (it
   * never reaches that height on the centreline) the departure end stays the limit (TR-84). For a CT-156 the same reading
   * of Pattern 1's own climb-out gives the departure end in every wind: its touch-and-go climb-out reaches 3,000 ft (500 ft
   * below its 3,500 ft) only about 8,350 to 15,100 ft past the threshold, past the 7,250 ft runway (calm to 60 kt).
   */
  function breakLaterTick() {
    const wind = ctx.windNow();
    const fpTrackCache = new Map();
    const oodaOn = ctx.oodaPerceptionActive();
    const pilotDevOn = ctx.pilotBrainActive() && Boolean(setup.flyingDeviations);
    const pSeed = (oodaOn || pilotDevOn) ? ctx.pilotSeedOf() : 0;
    for (const f of ctx.aircraft) {
      // A CT-156 (any type flying Pattern 1) too, since the co-author's decision of 2 Nov 2026 19:35Z (issue log G-57, the owner
      // told; TR-212; setup.harvardLaterBreak, on unless turned off): the same test and spacing, on Pattern 1 as built.
      const p1 = ctx.fliesPattern1(f);
      if ((p1 && setup.harvardLaterBreak === false) || !f.active || f.landed || ctx.t < f.startsAt || f.phase !== 'initial' || f.engineFailed || isCoupledWingman(f)) continue;
      if (f.spacing?.deconflict || f.sideStep || !Number.isFinite(f.x) || !Number.isFinite(f.y)) continue;
      const fp = ctx.patternFor(f);
      const built = p1 ? pattern1BuildOf(fp) : ctx.astraOuterOf(fp);
      if (!built?.perch || !Number.isFinite(built.breakAlongFt)) continue;
      // On its lap, or (a Grob) on the overhead from its Initial spot (startAstraOverhead), nothing else.
      if (f.flown ? p1 || flownOf(f, 'move')?.route?.id !== FLOWN_ID.ASTRA_OVERHEAD : f.routeId !== fp.id) continue;
      const th = fp.points[ASTRA_POINT.threshold], dep = fp.points[ASTRA_POINT.departureEnd];
      const runwayFt = Math.hypot(dep.x - th.x, dep.y - th.y);
      const rwyTrack = compassDegFromVector(dep.x - th.x, dep.y - th.y);
      const here = legOffsetsFt(th, dep, f);
      // Settled on the initial (within 300 ft of centreline, 15° of track, and <= 15° bank wings-level, BUG-15),
      // still 200 ft or more short of its break point.
      if (Math.abs(here.crossFt) > 300 || Math.abs(wrapDeg180((f.trackDeg ?? f.headingDeg ?? rwyTrack) - rwyTrack)) > 15 || Math.abs(f.bankDeg ?? 0) > 15) continue;
      if (here.alongFt > built.breakAlongFt - 200) continue;
      // Both fleets break on the first PILOT_DT step at or past breakAlongFt (BUG-15: apply stepFt cap to CT-102B too).
      const stepFt = ktToFtps(f.gsKt ?? f.iasKt ?? (p1 ? CIRCUIT.patternKias : 180)) * PILOT_DT;
      const rawLatestBreakFt = latestBreakAlongFt(built, th, dep, runwayFt);
      const maxLaterFt = Math.max(0, rawLatestBreakFt - built.breakAlongFt - stepFt);
      const latestBreakFt = rawLatestBreakFt - stepFt;
      const doPilotBreak = pilotDevOn && Boolean(f.pilot) && !f.pilot.pilotBreakDone;
      let intendedBreakFt = built.breakAlongFt;
      if (doPilotBreak) {
        ensureLapGeometryDraws(f.pilot, pSeed);
        intendedBreakFt = Math.max(0, Math.min(latestBreakFt, built.breakAlongFt + f.pilot.breakErrFt));
      }
      let fpCache = fpTrackCache.get(fp.id);
      if (!fpCache) {
        const perch = legOffsetsFt(th, dep, built.perch);
        const side = Math.sign(perch.crossFt) || -1; // the pattern's side of the centreline
        const patternAltFt = p1 ? built.numbers.patternAltFt : astraFor(fp).values.patternAltFt;
        const downwindTrack = wrapDeg360(rwyTrack + 180);
        const circuitOutFt = Math.abs(perch.crossFt);
        const rollout = p1 || setup.grobLaterBreakFromRollout !== false ? built.track.find((q) => q.tag === 'break_rollout') : null;
        const rolloutOutFt = rollout ? legOffsetsFt(th, dep, rollout).crossFt * side : circuitOutFt;
        const nearOutFt = Math.min(circuitOutFt, rolloutOutFt), farOutFt = Math.max(circuitOutFt, rolloutOutFt);
        const patternDownwindOutFt = !rollout ? NaN : p1 ? legOffsetsFt(th, dep, fp.points[5]).crossFt * side : astraFor(fp).values.patternDownwindOutFt;
        const offDownwindFt = (out) => (out < nearOutFt ? nearOutFt - out : out > farOutFt ? out - farOutFt : 0);
        const toPerch = (p) => {
          if (p.phase === 'final_turn' || p.phase === 'final') return -1;
          const o = legOffsetsFt(th, dep, p);
          const remFt = o.alongFt - perch.alongFt;
          if (!(remFt > 0)) return -1;
          const out = o.crossFt * side, hdg = p.trackDeg ?? p.headingDeg;
          const offFt = offDownwindFt(out);
          const on = offFt < 1500 && !(offFt >= Math.abs(out - patternDownwindOutFt)) && Math.abs((p.alt ?? 0) - patternAltFt) < 300 && Number.isFinite(hdg) && Math.abs(wrapDeg180(hdg - downwindTrack)) < 45;
          return on ? remFt : -1;
        };
        fpCache = { toPerch, tracks: new Map() };
        fpTrackCache.set(fp.id, fpCache);
      }
      const getTrack = (ac) => {
        let fn = fpCache.tracks.get(ac.id);
        if (!fn) {
          fn = leaderTrack(ac, fpCache.toPerch);
          fpCache.tracks.set(ac.id, fn);
        }
        return fn;
      };
      const leaders = [];
      for (const g of ctx.aircraft) {
        if (g === f || !g.active || g.landed || ctx.t < g.startsAt || ctx.patternFor(g) !== fp || !Number.isFinite(g.x) || isCoupledWingman(g) || isFormationProtectedPair(f, g, ctx.t)) continue;
        if (flownOf(g, 'move')?.route?.id === FLOWN_ID.BREAKOUT) continue;
        if (oodaOn && f.pilot && !isPilotAwareL1(f, g.id, ctx.t)) continue;
        leaders.push({ a: g, distAt: getTrack(g) });
      }
      const baseSpacingFt = baseFinalSpacingFt();
      let wantFt = 0;
      let leader = null;
      let perceivedMinFt = baseSpacingFt;
      if (leaders.length > 0) {
        const own = getTrack(f);
        let rolloutSec = 0;
        while (rolloutSec < 290 && !(own(rolloutSec) > 0)) rolloutSec++;
        if (own(rolloutSec) > 0) {
          const rolloutFt = own(rolloutSec);
          let perchSec = rolloutSec;
          while (perchSec < 299 && own(perchSec + 1) > 0) perchSec++;
          const ask = {
            rolloutSec, rolloutFt, leaders,
            downwindGsFtps: ktToFtps(f.gsKt ?? f.iasKt ?? 180),
            finalGsFtps: rolloutFt / Math.max(1, perchSec + 1 - rolloutSec),
          };
          if (oodaOn && f.pilot) {
            const draw = ensureSpacingPassDraws(f.pilot, pSeed);
            perceivedMinFt = draw ? perceivedSpacingFt(baseSpacingFt, draw.rangeErr) : baseSpacingFt;
            const rateScale = draw ? Math.max(0.5, Math.min(1.6, 1 + draw.closureErr)) : 1;
            const perceivedLeaders = rateScale === 1 ? leaders : leaders.map((l) => ({ ...l, perceivedRateScale: rateScale }));
            const pAsk = perceivedLeaders === leaders ? ask : { ...ask, leaders: perceivedLeaders };
            wantFt = spacingExtensionFt({ ...pAsk, minSpacingFt: perceivedMinFt, limitFt: maxLaterFt });
            if (wantFt !== 0) {
              if (perceivedLeaders.length === 1) {
                leader = perceivedLeaders[0];
              } else {
                leader = perceivedLeaders[0];
                let maxSingle = -1;
                for (const l of perceivedLeaders) {
                  const single = spacingExtensionFt({ ...pAsk, leaders: [l], minSpacingFt: perceivedMinFt, limitFt: maxLaterFt });
                  const score = single === null ? Infinity : single;
                  if (score > maxSingle) { maxSingle = score; leader = l; }
                }
              }
            }
          } else {
            const spOpt = baseSpacingFt === EVADE.finalSpacingFt ? {} : { minSpacingFt: baseSpacingFt };
            wantFt = spacingExtensionFt({ ...ask, ...spOpt, limitFt: maxLaterFt });
            if (wantFt !== 0) {
              // BUG-27 & BUG-04: pick actual constraining downwind leader (largest individual later-break demand).
              if (oodaOn && leaders.length === 1) {
                leader = leaders[0];
              } else {
                leader = leaders[0];
                let maxSingle = -1;
                for (const l of leaders) {
                  const single = spacingExtensionFt({ ...ask, ...spOpt, leaders: [l], limitFt: maxLaterFt });
                  const score = single === null ? Infinity : single;
                  if (score > maxSingle) { maxSingle = score; leader = l; }
                }
              }
            }
          }
        }
      } else if (!doPilotBreak) {
        continue;
      }
      if (leader && (wantFt === null || !(wantFt > 0))) {
        if (doPilotBreak) f.pilot.pilotBreakDone = 1;
        ctx.startFlyThrough(f);
        fpCache.tracks.delete(f.id);
        const rule = 'spacing on initial: past departure end, fly-through';
        ctx.setDeconflictTag(f, { move: 'fly_through', layer: 'rules', rule, with: leader.a.id });
        if (hotSpotLog) hotSpotLog.onDeconflict(ctx.t, f, leader.a, { move: 'fly_through', layer: 'rules', rule, with: leader.a.id });
        continue;
      }
      if (leader && wantFt > 0) {
        const targetBreakFt = doPilotBreak
          ? Math.min(latestBreakFt, Math.max(intendedBreakFt, built.breakAlongFt + wantFt))
          : (built.breakAlongFt + wantFt);
        const actualLaterFt = doPilotBreak ? (targetBreakFt - built.breakAlongFt) : wantFt;
        const points = p1
          ? buildLaterBreak(fp.points, ctx.stateOf(f), wind.windFromDeg, wind.windKt, built.perch, targetBreakFt, built.downwindJoin.alongFt, built.numbers)
          : buildAstraLaterBreak(astraFor(fp).points, ctx.stateOf(f), wind.windFromDeg, wind.windKt, built.perch, targetBreakFt, built.numbers ?? astraFor(fp).numbers, built.downwindJoin?.alongFt ?? Infinity);
        if (doPilotBreak) f.pilot.pilotBreakDone = 1;
        if (!points.some((q) => q.tag === 'break_rollout')) {
          ctx.startFlyThrough(f);
          fpCache.tracks.delete(f.id);
          const rule = 'spacing on initial: past departure end, fly-through';
          ctx.setDeconflictTag(f, { move: 'fly_through', layer: 'rules', rule, with: leader.a.id });
          if (hotSpotLog) hotSpotLog.onDeconflict(ctx.t, f, leader.a, { move: 'fly_through', layer: 'rules', rule, with: leader.a.id });
          continue;
        }
        ctx.beginManoeuvre(f, FLOWN_ID.BREAK_LATER, 'Later break', points, { then: 'join', joinId: fp.id, phase: 'initial' });
        fpCache.tracks.delete(f.id);
        ctx.setDeconflictTag(f, {
          move: 'break_later',
          layer: 'rules',
          rule: 'spacing on the circuit downwind: break later',
          with: leader.a.id,
          breakLaterFt: actualLaterFt,
        });
        if (hotSpotLog) {
          hotSpotLog.onSpacing(ctx.t, f, leader.a, 'break_later', {
            rule: 'spacing on the circuit downwind: break later',
            meta: {
              breakLaterFt: Math.round(actualLaterFt),
              ...(oodaOn && f.pilot ? { perceivedMinFt: Math.round(perceivedMinFt) } : {}),
            },
          });
        }
        continue;
      }
      if (!doPilotBreak) continue;
      const breakDeltaFt = intendedBreakFt - built.breakAlongFt;
      if (Math.abs(breakDeltaFt) >= 100) {
        if (here.alongFt < Math.min(built.breakAlongFt, intendedBreakFt) - 1000) continue;
        const points = p1
          ? buildLaterBreak(fp.points, ctx.stateOf(f), wind.windFromDeg, wind.windKt, built.perch, intendedBreakFt, built.downwindJoin.alongFt, built.numbers)
          : buildAstraLaterBreak(astraFor(fp).points, ctx.stateOf(f), wind.windFromDeg, wind.windKt, built.perch, intendedBreakFt, built.numbers ?? astraFor(fp).numbers, built.downwindJoin?.alongFt ?? Infinity);
        f.pilot.pilotBreakDone = 1;
        if (points.some((q) => q.tag === 'break_rollout')) {
          ctx.beginManoeuvre(f, FLOWN_ID.BREAK_LATER, 'Pilot break variation', points, { then: 'join', joinId: fp.id, phase: 'initial' });
          fpCache.tracks.delete(f.id);
          ctx.setDeconflictTag(f, {
            move: 'pilot_variation',
            layer: 'pilot',
            rule: 'pilot break variation',
            with: null,
            breakLaterFt: breakDeltaFt,
          });
        }
      } else if (here.alongFt >= built.breakAlongFt - 1000) {
        f.pilot.pilotBreakDone = 1;
      }
    }
  }

  /** The path an aircraft is following now, for the deconfliction's prediction, or null when it has none. */
  function pathOf(a) {
    // TR-284 (the review P2 #18, plan Lane 2): free-flying formPhys ships are predicted straight on (no phantom path beam);
    // a coupled #2 rides Lead's path at Lead's distance, given as `distFt` so #2's own routeId/distFt never change.
    if (isCoupledWingman(a)) {
      const lead = ctx.formationPartner(a);
      if (!lead || lead === a || isCoupledWingman(lead) || ctx.isFreeFlyingFormPhys(lead) || !Number.isFinite(lead.distFt)) return null;
      const lp = pathOf(lead);
      return lp ? { ...lp, distFt: lead.distFt } : null;
    }
    if (ctx.isFreeFlyingFormPhys(a)) return null;
    if (a.flown) return { route: a.flown.route, options: flownRouteOptions };
    const route = ctx.routeOf(a);
    return route ? { route, options: ctx.routeOptions() } : null;
  }

  /**
   * Automatic deconfliction (deconflict.js; the owner's ruling): every 0.5 s, decided from all the
   * aircraft as they were before anyone moves this step, then each move started the way its button starts it.
   * A finished move clears its tag. Off unless the setup turns it on (setup.deconflict).
   */
  /**
   * Before a Harvard turns crosswind it looks left: with an aircraft there still flying upwind that the turn would take it into,
   * it holds upwind and turns behind (sim-manoeuvres.js extendUpwind). Both are otherwise climbing out with no give-way move of
   * their own. Uses the same predicted tracks as the conflict checks. CROSSWIND_LOOK holds the estimates.
   */
  function crosswindHoldTick(frozen) {
    const rwy = ctx.circuitRunway();
    if (!rwy) return;
    const opt = ctx.routeOptions();
    for (const f of frozen) {
      if (f.phase !== 'climb' || f.engineFailed || !Number.isFinite(f.rwyAlongFt) || f.rwyAlongFt < rwy.len || Math.abs(f.bankDeg) > 10) continue;
      const a = ctx.aircraft.find((ac) => ac.id === f.id);
      if (!a || !ctx.fliesPattern1(a) || a.formation?.coupled || a.formPhys || a.sideStep) continue;
      const route = flownOf(a, 'move')?.route ?? ctx.routeOf(a);
      if (!route || !Number.isFinite(a.distFt)) continue;
      if (posOnRoute(route, a.distFt + f.gsFtps * CROSSWIND_LOOK.beforeTurnSec, opt).phase !== 'crosswind') continue;
      const inTheWay = frozen.some((q) => {
        if (q === f || q.onGround || !Number.isFinite(q.rwyCrossFt) || q.rwyCrossFt > f.rwyCrossFt - 100) return false;
        if (Math.abs(wrapDeg180(q.trackDeg - f.trackDeg)) > 45 || isFormationProtectedPair(f, q, ctx.t)) return false;
        const n = Math.min(f.track.length, q.track.length);
        for (let i = 0; i < n; i++) {
          const p = f.track[i], r = q.track[i];
          if (Math.abs(p.z - r.z) < CROSSWIND_LOOK.vertFt && Math.hypot(p.x - r.x, p.y - r.y) < CROSSWIND_LOOK.latFt) return true;
        }
        return false;
      });
      if (inTheWay) ctx.extendUpwind(a);
    }
  }

  function deconflictTick() {
    const BREAKING_OUT = new Set(['breakout', 'flinch', 'climb_breakout', 'breakout_row']);
    const rwyForTags = ctx.circuitRunway();
    for (const a of ctx.aircraft) {
      if (a.hitlTag && ctx.t > a.hitlTag.untilT) delete a.hitlTag;
      if (a.landing?.siApproval && (a.phase === 'climb' || ctx.t > a.landing.siApproval.untilT)) delete a.landing.siApproval;
      const d = a.spacing?.deconflict;
      if (!d) continue;
      const flying = BREAKING_OUT.has(d.move) ? a.command === 'breakout' || Boolean(flownOf(a, 'move'))
        : d.move === 'parachute_sidestep' ? Boolean(a.sideStep)
          : d.move === 'bank_away' ? Boolean(a.sideStep) || flownOf(a, 'move')?.route?.id === FLOWN_ID.BREAKOUT
            : Boolean(flownOf(a, 'move'));
      const isOffsetPass = Math.abs(a.flown?.sideFt ?? 0) >= 250;
      const crossFt = rwyForTags && Number.isFinite(a.x) && Number.isFinite(a.y)
        ? legOffsetsFt(rwyForTags.th, rwyForTags.up, a).crossFt : NaN;
      let expiredTag = false;
      if (d.move === 'go_around' || d.move === 'unstable_go_around' || (d.move === 'low_approach' && !isOffsetPass)) {
        if (a.phase !== 'go_around') expiredTag = true;
      } else if (d.move === 'move_over' || d.move === 'move_over_left' || (d.move === 'low_approach' && isOffsetPass)) {
        const holdBack = Number.isFinite(a.flown?.holdOffsetUntilAlongFt) && (a.distFt ?? 0) < 2000;
        if (a.phase === 'crosswind' || a.phase === 'outer_downwind'
          || (a.phase === 'climb' && !holdBack && Number.isFinite(crossFt) && Math.abs(crossFt) <= 150)) {
          expiredTag = true;
        }
      } else if (d.move === 'fly_through') {
        if (a.phase === 'crosswind' || a.phase === 'outer_downwind') expiredTag = true;
      } else if (d.move === 'breakout' || d.move === 'climb_breakout') {
        if (a.phase === 'rejoin') expiredTag = true;
      } else if (d.move === 'breakout_row' || (d.move === 'bank_away' && flownOf(a, 'move')?.route?.id === FLOWN_ID.BREAKOUT)) {
        if (Number.isFinite(d.untilT) && ctx.t > d.untilT) expiredTag = true;
      } else if (d.move === 'tower_offset_rejoin') {
        if (a.phase === 'crosswind' || a.phase === 'outer_downwind') {
          expiredTag = true;
        } else if (rwyForTags && Number.isFinite(d.holdUntilAlongFt) && Number.isFinite(a.x) && Number.isFinite(a.y)) {
          if (legOffsetsFt(rwyForTags.th, rwyForTags.up, a).alongFt >= d.holdUntilAlongFt) expiredTag = true;
        }
        if (!expiredTag && d.with) {
          const other = ctx.aircraft.find((ac) => ac.id === d.with);
          if (!other || !other.active || other.landed || other.taxi || other.phase === 'crosswind' || other.phase === 'outer_downwind' || other.phase === 'downwind') {
            expiredTag = true;
          }
        }
      }
      if (!a.active || a.landed || !flying || expiredTag) delete a.spacing.deconflict; // d is set, so a.spacing exists
    }
    ctx.towerStackedBreakTick(); // TR-222: Tower ON fly-through preventing stacked Harvard-over-Grob break/perch
    ctx.towerOffsetRejoinTick(); // Stage 0.5 Q3: Tower ON holds offset climb-out past departure end when centerline traffic conflicts
    spacingTick();
    pilotPerchVariationTick();
    breakLaterTick(); // breaking later for spacing: the Grob (TR-186 (26, 27)), and the CT-156 (TR-212, setup.harvardLaterBreak)
    const limits = setup.conflictLimits ?? DEFAULT_CONFLICT_LIMITS;
    const reactionDelaySec = (!isPilotProfileActive(setup.pilotProfile) && Number.isFinite(setup.reactionDelaySec)) ? setup.reactionDelaySec : 0;
    const deconflictOpt = {
      plannedStackNoMove: setup.plannedStackNoMove !== false,
      grobInitialMoveOver: setup.grobInitialMoveOver !== false,
      siCatchUpLowApproach: setup.siCatchUpLowApproach !== false,
      climbOutRuleBankAway: setup.climbOutRuleBankAway !== false,
      grobExtendUnderHarvardFinal: setup.grobExtendUnderHarvardFinal ?? POLICY_DEFAULTS.grobExtendUnderHarvardFinal,
      lowWingBlindSpot: ctx.legacyBlindSpotOn(),
      reactionDelaySec,
      simTime: ctx.t,
      wind: ctx.windNow(),
    };
    const oodaOn = ctx.oodaPerceptionActive();
    let awareness = null;
    if (oodaOn) {
      const acById = new Map();
      for (let i = 0; i < ctx.aircraft.length; i++) {
        const ac = ctx.aircraft[i];
        if (ac.active && !ac.landed && !ac.taxi && ctx.t >= ac.startsAt) acById.set(ac.id, ac);
      }
      awareness = {
        acById,
        isTracked: (actorId, otherId) => {
          const actor = acById.get(actorId);
          if (!actor) return false;
          if (!actor.pilot) return true;
          return isPilotTracked(actor, otherId, ctx.t);
        },
        canActL1: (actorId, otherId) => {
          const actor = acById.get(actorId);
          if (!actor) return false;
          if (!actor.pilot) return true;
          return isPilotAwareL1(actor, otherId, ctx.t);
        },
        canActL2: (actorId, otherId) => {
          const actor = acById.get(actorId);
          if (!actor) return false;
          if (!actor.pilot) return true;
          return isPilotAwareL2(actor, otherId, ctx.t);
        },
      };
      deconflictOpt.oodaPerception = true;
      deconflictOpt.awareness = awareness;
    }
    const frozen = freeze(ctx.aircraft.filter((a) => ctx.t >= a.startsAt), pathOf, ctx.routeOf, ctx.patternFor, deconflictOpt);
    // Tower Cab Eyes (`FPO-D5`): when Tower ON & oodaPerception ON, point out imminent unaware Layer 1 conflicts
    // on the shared CYMJ VHF bus and bill as Purple Tier 2a `tower_traffic_call` (never silent free awareness).
    // Tower Cab Eyes (`FPO-D5`, upgraded with Annex J phraseology when `annexJRadio` is ON per TR-263).
    const radioForTower = oodaOn || ctx.annexJRadioActive();
    if (radioForTower && !setup.proceduresOnly && awareness) {
      const globalCd = PILOT_SHARED.towerCallGlobalCooldownSec ?? 5.0;
      const pairCd = PILOT_SHARED.towerCallPairCooldownSec ?? 20.0;
      if (ctx.t >= ctx.radio.busyUntilT && (ctx.radio.towerLastT < 0 || (ctx.t - ctx.radio.towerLastT) >= globalCd)) {
        const unaware = findUnawareConflictsForTower(frozen, limits, deconflictOpt);
        for (let i = 0; i < unaware.length; i++) {
          const c = unaware[i];
          const pairKey = `${c.giverId}|${c.holderId}`;
          const lastPairT = ctx.towerPairLastT[pairKey];
          if (lastPairT !== undefined && (ctx.t - lastPairT) < pairCd) continue;
          const giverAc = awareness.acById.get(c.giverId);
          const holderAc = awareness.acById.get(c.holderId);
          if (!giverAc || !holderAc || !giverAc.pilot || isFormationProtectedPair(giverAc, holderAc, ctx.t)) continue;
          stampPilotCue(giverAc, c.holderId, ctx.t);
          ctx.radio.towerLastT = ctx.t;
          ctx.towerPairLastT[pairKey] = ctx.t;
          for (const k of Object.keys(ctx.towerPairLastT)) {
            if ((ctx.t - ctx.towerPairLastT[k]) > 60) delete ctx.towerPairLastT[k];
          }
          if (ctx.annexJRadioActive()) {
            const locText = locationDescriptor(holderAc);
            ctx.emitAnnexJExchange(formatTowerTrafficExchange({
              id: c.giverId,
              otherId: c.holderId,
              location: locText,
            }), giverAc, { cueTargetId: c.holderId });
          } else {
            const txSec = PILOT_SHARED.radioTxDurationSec ?? 3.0;
            const text = `${c.giverId}, traffic ${c.holderId} (${holderAc.phase ?? 'pattern'})`;
            ctx.radio.busyUntilT = ctx.t + txSec;
            ctx.radio.txId = 'TOWER';
            ctx.radio.txRole = 'tower';
            ctx.radio.txText = text;
            ctx.radio.busySec += txSec;
            ctx.radio.callCount++;
            ctx.pushCommsLog({ t: ctx.t, untilT: ctx.t + txSec, speaker: 'TOWER', role: 'tower', kind: 'tower_traffic_call', text, steppedOn: false });
          }
          if (hotSpotLog?.onTowerDecision) {
            hotSpotLog.onTowerDecision(ctx.t, giverAc, holderAc, {
              decision: 'tower_traffic_call',
              minGapFt: Math.round(Math.hypot(giverAc.x - holderAc.x, giverAc.y - holderAc.y)),
              inSec: Math.round(c.tCaution),
              conflictSource: 'ooda_unaware_traffic',
              rule: c.rule,
            });
          }
          break;
        }
      }
    }
    crosswindHoldTick(frozen);
    const activeDecisions = decide(frozen, limits, deconflictOpt);
    // Zero-overhead fast path when no parachutes are airborne (TR-247).
    let chuteDecisions = [];
    let hasEjected = false;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (a.status === 'ejected' && a.ejectAt && Number.isFinite(a.ejectAt.t) && ctx.t >= a.ejectAt.t) {
        hasEjected = true;
        break;
      }
    }
    if (hasEjected) {
      const env = deconflictOpt.wind;
      const airborneChutes = [];
      const steps = Math.round(PARACHUTE_AVOID.lookAheadSec / DECONFLICT.sampleSec);
      for (const ejAc of ctx.aircraft) {
        if (ejAc.status !== 'ejected' || !ejAc.ejectAt || !Number.isFinite(ejAc.ejectAt.t) || ctx.t < ejAc.ejectAt.t) continue;
        const since = ctx.t - ejAc.ejectAt.t;
        const st0 = ejectionAt(ejAc.ejectAt, since, env, FIELD_ELEV_FT);
        if (st0.down) continue;
        const track = [{ x: st0.person.x, y: st0.person.y, z: st0.person.alt }];
        let lastPos = st0.person;
        let landed = false;
        let maxStepFt = 0;
        for (let s = 1; s <= steps; s++) {
          if (!landed) {
            const stS = ejectionAt(ejAc.ejectAt, since + s * DECONFLICT.sampleSec, env, FIELD_ELEV_FT);
            lastPos = stS.person;
            if (stS.down) landed = true;
          }
          maxStepFt = Math.max(maxStepFt, Math.hypot(lastPos.x - track[s - 1].x, lastPos.y - track[s - 1].y));
          track.push({ x: lastPos.x, y: lastPos.y, z: lastPos.alt });
        }
        airborneChutes.push({
          id: ejAc.id,
          x: st0.person.x,
          y: st0.person.y,
          alt: st0.person.alt,
          track,
          gsFtps: maxStepFt / DECONFLICT.sampleSec,
        });
      }
      if (airborneChutes.length > 0) {
        chuteDecisions = decideParachuteAvoidance(frozen, airborneChutes, deconflictOpt);
      }
    }
    const chuteById = chuteDecisions.length ? new Map(chuteDecisions.map((d) => [d.id, d])) : null;
    const rwy = ctx.circuitRunway();
    const rwyTrack = rwy ? compassDegFromVector(rwy.up.x - rwy.th.x, rwy.up.y - rwy.th.y) : RUNWAY_29L_HDG_DEG;
    const frozenById = new Map(frozen.map((f) => [f.id, f]));
    const brokeOutThisTick = new Set();
    const actedIds = new Set();
    const heldOffsetIds = new Set();
    // BUG-04 & BUG-30: run detectAdHocHitlDemands unconditionally so live 2D/3D/card tags show UI-only hitlTag
    // (never mutating spacing.deconflict) AND headless/live state stays 100% bit-exact.
    for (const demand of detectAdHocHitlDemands(frozen, limits, deconflictOpt)) {
      const a = ctx.aircraft.find((ac) => ac.id === demand.actorId);
      const other = ctx.aircraft.find((ac) => ac.id === demand.otherId);
      if (!a || !other) continue;
      a.hitlTag = Object.freeze({ kind: demand.kind, with: other.id, label: deconflictLabel(demand.kind, 'hitl', other.id), untilT: ctx.t + 5 });
      if (hotSpotLog?.onTowerHitlDemand) hotSpotLog.onTowerHitlDemand(ctx.t, a, other, demand.kind, { rule: demand.rule });
      // TR-275 Policy 5: opt-in climb-out overtake offset climb right behind slower Grob.
      if (
        setup.climbOutOvertakePolicy === 'offset_climb_right'
        && demand.kind === 'climb_out_overtake'
        && ctx.fliesPattern1(a)
        && !ctx.fliesPattern1(other)
        && a.alt >= THRESHOLD_DATA_ELEV_FT + 100
        && !a.flown
        && !a.sideStep
        && !isCoupledWingman(a)
        && !actedIds.has(a.id)
      ) {
        ctx.startDepartureMoveOver(a, other, frozen, limits);
        actedIds.add(a.id);
        const move = flownOf(a, 'move')?.route?.id === FLOWN_ID.LOW_APPROACH ? 'low_approach' : 'move_over';
        const dOvertake = { move, layer: 'rules', rule: 'offset climb-out behind slower traffic', with: other.id };
        ctx.setDeconflictTag(a, dOvertake);
        if (hotSpotLog) hotSpotLog.onDeconflict(ctx.t, a, other, dOvertake);
      }
    }
    for (const d of activeDecisions) {
      if (actedIds.has(d.id)) continue;
      if (chuteById?.get(d.id)?.move === 'go_around') continue;
      const a = ctx.aircraft.find((ac) => ac.id === d.id);
      if (!a || isCoupledWingman(a)) continue;
      const other = ctx.aircraft.find((ac) => ac.id === d.with) ?? a;
      if (other !== a && isFormationProtectedPair(a, other, ctx.t)) continue;
      // TR-260 Catch D: suppress issuing a second downwind breakout/flinch against a partner breaking out this tick or <= 3.0 s ago.
      if ((d.move === 'breakout' || d.move === 'flinch' || d.move === 'climb_breakout')
        && (a.phase === 'downwind' || a.phase === 'outer_downwind') && other !== a) {
        const otherRecentBo = brokeOutThisTick.has(other.id)
          || (Number.isFinite(other.spacing?.breakoutStartedAtT) && (ctx.t - other.spacing.breakoutStartedAtT) >= 0 && (ctx.t - other.spacing.breakoutStartedAtT) <= 3.0);
        if (otherRecentBo) continue;
      }
      // TR-242 (the owner's ruling): centerline climb-out has right of way over offset move-over returning to centerline;
      // extend the offset aircraft's parallel hold (Tower ON bills tower_offset_rejoin once; Tower OFF holds visually without Yellow abort).
      if (d.move === 'hold_offset') {
        ctx.applyOffsetHold(a, other, { towerCall: !setup.proceduresOnly });
        heldOffsetIds.add(a.id);
        actedIds.add(a.id);
        continue;
      }
      // BUG-01: TR-209 move_over_break fallback when not settled on initial is fly_through (NOT go_around!).
      if (d.move === 'move_over_break' && !ctx.startAstraMoveOverBreak(a)) d.move = 'fly_through';
      const wasBreakoutBankAway = d.move === 'bank_away' && flownOf(a, 'move')?.route?.id === FLOWN_ID.BREAKOUT;
      let extraTagExtendFt;
      if (d.move === 'extend_past_clear') {
        let extended = false;
        const pat = ctx.patternFor(a);
        const pat1 = ctx.routeById('PAT1');
        if (!a.flown?.extendedPastClear && pat && ctx.isAstraPattern(pat) && pat1?.points?.[0] && pat1?.points?.[1]) {
          const opt = ctx.routeOptions();
          const aBuilt = flownBuildOf(pat, opt);
          const aPerch = aBuilt?.perch;
          if (aPerch) {
            const astra = astraFor(pat);
            const numbers = aBuilt.numbers ?? astra.numbers;
            const prevExtendFt = Number.isFinite(a.spacing?.deconflict?.extendFt) ? a.spacing.deconflict.extendFt : 0;
            const th = rwy?.th ?? pat1.points[0];
            const up = rwy?.up ?? pat1.points[1];
            const rLen = rwy?.len ?? Math.hypot(up.x - th.x, up.y - th.y);
            const rUx = (up.x - th.x) / (rLen || 1), rUy = (up.y - th.y) / (rLen || 1);
            const alongOf = (p) => -runwayFrameFt(p.x, p.y, th, rUx, rUy).alongFt;
            const curPastPerchFt = Math.max(0, alongOf(a) - alongOf(aPerch));
            const nextExtendFt = Math.max(prevExtendFt, curPastPerchFt) + 1500;
            const wb = numbers?.wayBack;
            const limitsList = [extendLimitFt(pat1.points, aPerch, numbers)];
            if (wb) {
              for (const [idx, line] of [[6, wb.square], [7, wb.leg45]]) {
                const pts = [pat1.points[0], pat1.points[1]];
                pts[idx] = line.a; pts[idx + 1] = line.b;
                limitsList.push(extendLimitFt(pts, aPerch, numbers));
              }
            }
            const limFt = Math.min(...limitsList);
            if (nextExtendFt <= limFt) {
              const wind = ctx.windNow();
              const flight = buildAstraExtendedDownwind(astra.points, ctx.stateOf(a), wind.windFromDeg, wind.windKt, aPerch, nextExtendFt, undefined, numbers);
              if (flight?.track?.length >= 2 && flight.rolloutSec != null) {
                ctx.beginManoeuvre(a, FLOWN_ID.EXTEND, 'Extended downwind (clear final)', flight.track, { then: 'final', phase: 'downwind', extendedPastClear: true });
                d.move = 'extend_downwind';
                extraTagExtendFt = nextExtendFt;
                extended = true;
              }
            }
          }
        }
        if (!extended) {
          d.move = 'breakout';
          ctx.breakoutByRule(a, false);
        }
      } else if (d.move === 'breakout') ctx.breakoutByRule(a, d.layer === 'skill');
      else if (d.move === 'flinch') ctx.startFlinch(a, other);
      else if (d.move === 'climb_breakout') {
        // RULE-04a & BUG-10: Harvard climbs straight ahead to patternAlt+500 (4,000 ft default); Grob climbs straight through to breakoutAltFt (4,000 ft default).
        const p1 = ctx.fliesPattern1(a);
        const pat = ctx.patternFor(a);
        const gNums = !p1 && pat && ctx.isAstraPattern(pat) ? astraFor(pat).numbers : null;
        const toAltFt = p1
          ? ((pat && isHarvardRoute(pat) ? harvardFor(pat).values.patternAltFt : PATTERN_ALT_FT) + EVADE.climbAboveFt)
          : (gNums?.breakoutAltFt ?? ASTRA_BREAKOUT_ALT_FT);
        const climbKias = p1 ? CIRCUIT.climbKias : (gNums?.climbKias ?? 100);
        ctx.beginManoeuvre(a, FLOWN_ID.CLIMB, 'Climb ahead', buildClimbAhead(ctx.stateOf(a), ctx.windNow(), toAltFt, perfFor(a.type), climbKias), { then: 'breakout', phase: 'breakout' });
      } else if (d.move === 'move_over') {
        const aFrozen = frozenById.get(a.id);
        if (aFrozen && aFrozen.inDepartureCorridor && (aFrozen.standing === 'climb_out' || aFrozen.standing === 'going_around') && !aFrozen.alreadyMovedOver) {
          ctx.startDepartureMoveOver(a, other, frozen, limits);
          if (flownOf(a, 'move')?.route?.id === FLOWN_ID.LOW_APPROACH) d.move = 'low_approach';
        } else {
          const lane = ctx.pickApproachMoveOverLane(a, frozen, limits);
          if (lane?.alreadyActive) continue;
          if (lane) {
            const isLeft = lane.sideFt < 0;
            const isPflTarget = Boolean(other && (other.engineFailed || flownOf(other, 'pfl')));
            const isFinalTurnTarget = Boolean(other && (other.phase === 'final_turn' || other.phase === 'final'));
            const shouldEmitMoveOverRadio = (isPflTarget || isFinalTurnTarget)
              && ctx.annexJRadioActive() && setup.proceduresOnly !== true && !a.radio?.rwyBusyClearanceSent;
            ctx.startMoveOver(a, lane.sideFt, { levelAltFt: lane.levelAltFt, holdKias: lane.holdKias, gulapClean: lane.gulapClean });
            if (isLeft) d.move = 'move_over_left';
            if (shouldEmitMoveOverRadio) {
              const isFormationLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
              const isWingLandingFlight = isFormationLead && a.formation.mode === 'si_wing_landing';
              const rr = groupOf(a, 'radio');
              rr.rwyBusyClearanceSent = 1;
              rr.continueIssued = 0;
              ctx.purgeQueuedExchangesFor(a.id);
              ctx.emitAnnexJExchange(formatLandingClearanceFollowupExchange({
                id: isFormationLead ? `${a.id} flight` : a.id,
                lowApproach: true,
                clearance: isLeft ? 'left_of_left' : 'move_over',
                gearPhrase: isWingLandingFlight ? 'six green' : 'three green',
                trafficReason: isPflTarget ? 'PFL traffic' : 'traffic turning final',
                windFromMagDeg: trueToMagnetic(setup.windFromDeg ?? 360),
                windKt: setup.windKt ?? 0,
                proceduresOnly: false,
              }), a);
            }
          } else {
            ctx.startGoAround(a);
            d.move = 'go_around';
          }
        }
      } else if (d.move === 'low_approach') {
        ctx.startLowApproach(a, 0);
      } else if (d.move === 'bank_away') {
        ctx.startBankAway(a, other);
      } else if (d.move === 'fly_through') {
        // BUG-01 & BUG-25: only fly through when lined up near the 29L initial/break corridor; off-centerline
        // square/45° legs (and synthetic routes without PAT1) fall back to breakout rather than dragging diagonally.
        const offRwy = rwy ? legOffsetsFt(rwy.th, rwy.up, a) : null;
        const hdgErr = Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack));
        if (offRwy && Math.abs(offRwy.crossFt) <= 1500 && hdgErr <= 60) {
          ctx.startFlyThrough(a, ctx.annexJRadioActive() ? {
            towerOrdered: d.layer === 'tower' && !setup.proceduresOnly,
            trafficLoc: locationDescriptor(other),
          } : undefined);
        } else { d.move = 'breakout'; ctx.breakoutByRule(a, d.layer === 'skill'); }
      } else if (d.move !== 'move_over_break') {
        ctx.startGoAround(a);
      }
      actedIds.add(a.id);
      const startedId = flownOf(a, 'move')?.route?.id;
      if (startedId === FLOWN_ID.BREAKOUT || startedId === FLOWN_ID.FLINCH || startedId === FLOWN_ID.CLIMB) brokeOutThisTick.add(a.id);
      // TR-223 Catch #1 & BUG-30: preserve underlying flown-move metadata (including break_later's breakLaterFt and
      // extend_downwind) when Layer 2 bank_away overlays a temporary sideStep, while attaching an ephemeral UI tag to
      // a.sideStep so 2D/3D/cards show "[EVASIVE: bank away for X]". (Breakout bank_away already set its tag via replanBreakoutOoda.)
      if (!wasBreakoutBankAway) {
        const keepUnderlying = d.move === 'bank_away' && a.flown?.kind === 'move' && a.spacing?.deconflict;
        if (keepUnderlying) {
          if (a.sideStep) a.sideStep.tag = deconflictLabel(d.move, d.layer, d.with);
        } else {
          ctx.setDeconflictTag(a, {
            move: d.move, layer: d.layer, rule: d.rule, with: d.with,
            ...(Number.isFinite(extraTagExtendFt) ? { extendFt: extraTagExtendFt } : {}),
          });
        }
      }
      if (hotSpotLog && other !== a) {
        if (d.move === 'extend_downwind') {
          hotSpotLog.onSpacing(ctx.t, a, other, 'extend_downwind', {
            rule: d.rule,
            meta: { extendFt: Math.round(extraTagExtendFt ?? 0), cause: 'extend_past_clear' },
          });
        } else {
          hotSpotLog.onDeconflict(ctx.t, a, other, d);
        }
      }
    }
    // TR-247: Airborne parachutes hold absolute right of way; never log parachute avoidance into Hot-Spot metrics.
    for (const d of chuteDecisions) {
      const a = ctx.aircraft.find((ac) => ac.id === d.id);
      if (!a || isCoupledWingman(a)) continue;
      actedIds.add(a.id);
      if (d.move === 'go_around') {
        ctx.startGoAround(a);
        ctx.setDeconflictTag(a, { move: 'go_around', layer: d.layer, rule: d.rule, with: d.with });
      } else if (d.move === 'parachute_sidestep') {
        if (a.sideStep?.withChute === d.with) continue;
        const gliding = Boolean(flownOf(a, 'pfl') || a.engineFailed);
        const tHit = Number.isFinite(d.t) ? d.t : 10;
        const outSec = Math.max(gliding ? 8 : 6.5, Math.min(gliding ? 12 : 11.5, tHit));
        const backSec = 25;
        const dirDeg = d.dirDeg ?? ((a.trackDeg ?? a.headingDeg ?? 0) + 90 * d.side);
        startSideStep(a, dirDeg, d.clearFt ?? PARACHUTE_AVOID.sideStepFt, outSec, backSec);
        if (a.sideStep) {
          a.sideStep.withChute = d.with;
          a.sideStep.tag = deconflictLabel('parachute_sidestep', 'rules', d.with);
        }
        const keepUnderlying = a.flown?.kind === 'move' && a.spacing?.deconflict;
        if (!keepUnderlying) {
          ctx.setDeconflictTag(a, { move: 'parachute_sidestep', layer: d.layer, rule: d.rule, with: d.with });
        }
      }
    }
    // TR-260 Catch C: circuit-wide non-elastic avoidance. Release held sideSteps only once the return corridor
    // onto the rail is clear; transition cleanly by standing if still blocked at a 90 deg turn/perch or maxHoldSec.
    const returningTracks = new Map();
    for (const f of frozen) {
      const a = ctx.aircraft.find((ac) => ac.id === f.id);
      if (!a || isCoupledWingman(a) || actedIds.has(a.id) || a.sideStep?.withChute) continue;
      const st = a.sideStep;
      if (!st?.holdUntilClear || st.returning || st.t < st.outSec) continue;
      const ret = checkSideStepReturnClear(f, a, frozen, limits, deconflictOpt, returningTracks);
      if (ret.clear) {
        st.returning = 1;
        st.t = st.outSec;
        returningTracks.set(a.id, ret.returnTrack);
        continue;
      }
      const pathA = pathOf(a);
      let nearTurnOrPerch = a.phase === 'final_turn' || a.phase === 'break';
      if (!nearTurnOrPerch && pathA && Number.isFinite(a.distFt)) {
        const trkNow = trackAt(pathA.route, a.distFt, pathA.options);
        const trkAhead = trackAt(pathA.route, a.distFt + 2600, pathA.options);
        if (Number.isFinite(trkNow) && Number.isFinite(trkAhead) && Math.abs(wrapDeg180(trkAhead - trkNow)) >= 25) {
          nearTurnOrPerch = true;
        }
      }
      if (nearTurnOrPerch || (st.heldSec ?? 0) >= (st.maxHoldSec ?? 14)) {
        const blocker = ret.blockedBy ? ctx.aircraft.find((ac) => ac.id === ret.blockedBy) : null;
        const blockedByRecentDwBo = Boolean(
          (a.phase === 'downwind' || a.phase === 'outer_downwind')
          && blocker
          && (brokeOutThisTick.has(blocker.id)
            || (Number.isFinite(blocker.spacing?.breakoutStartedAtT) && (ctx.t - blocker.spacing.breakoutStartedAtT) >= 0 && (ctx.t - blocker.spacing.breakoutStartedAtT) <= 3.0)),
        );
        if (blockedByRecentDwBo) continue;
        // Bug #4 & D-02 (TR-284): NEVER auto-breakout inside the forbidden zone (final / lined-up SI / low or pastWindow
        // final_turn / climb_out / going_around / crosswind / closed_pattern). Route by standing instead.
        if (isNoAutoBreakout(f)) {
          const onApproach = f.standing === 'final'
            || (f.standing === 'straight_in' && f.finalLeg !== false)
            || f.standing === 'final_turn';
          if (onApproach) {
            const lane = ctx.pickApproachMoveOverLane(a, frozen, limits);
            if (!lane?.alreadyActive) {
              if (lane) {
                const isLeft = lane.sideFt < 0;
                ctx.startMoveOver(a, lane.sideFt, { levelAltFt: lane.levelAltFt, holdKias: lane.holdKias, gulapClean: lane.gulapClean });
                const ev = { id: a.id, move: isLeft ? 'move_over_left' : 'move_over', layer: 'rules', rule: 'return onto final blocked: move over', with: ret.blockedBy ?? null };
                ctx.setDeconflictTag(a, ev);
                if (hotSpotLog && blocker && blocker !== a) hotSpotLog.onDeconflict(ctx.t, a, blocker, ev);
              } else {
                ctx.startGoAround(a);
                const ev = { id: a.id, move: 'go_around', layer: 'rules', rule: 'return onto final blocked: go around', with: ret.blockedBy ?? null };
                ctx.setDeconflictTag(a, ev);
                if (hotSpotLog && blocker && blocker !== a) hotSpotLog.onDeconflict(ctx.t, a, blocker, ev);
              }
              actedIds.add(a.id);
            }
          } else if (f.offsetClimb && blocker) {
            ctx.applyOffsetHold(a, blocker, { towerCall: !setup.proceduresOnly });
            actedIds.add(a.id);
          } else if (f.standing === 'climb_out' && f.inDepartureCorridor && !f.alreadyMovedOver && (a.alt ?? 0) >= THRESHOLD_DATA_ELEV_FT + DECONFLICT.higherByFt) {
            ctx.startDepartureMoveOver(a, blocker, frozen, limits);
            const mv = flownOf(a, 'move')?.route?.id === FLOWN_ID.LOW_APPROACH ? 'low_approach' : 'move_over';
            const ev = { id: a.id, move: mv, layer: 'rules', rule: 'return onto climb-out blocked: move over', with: ret.blockedBy ?? null };
            ctx.setDeconflictTag(a, ev);
            if (hotSpotLog && blocker && blocker !== a) hotSpotLog.onDeconflict(ctx.t, a, blocker, ev);
            actedIds.add(a.id);
          }
          // Otherwise (crosswind / closed_pattern / going_around / climb_out past corridor): keep holding sideStep clear until ret.clear.
        } else {
          ctx.breakoutByRule(a, true);
          brokeOutThisTick.add(a.id);
          const ev = { id: a.id, move: 'breakout', layer: 'rules', rule: 'return onto rail blocked: break out', with: ret.blockedBy ?? null };
          ctx.setDeconflictTag(a, ev);
          if (hotSpotLog && blocker && blocker !== a) hotSpotLog.onDeconflict(ctx.t, a, blocker, ev);
          actedIds.add(a.id);
        }
      }
    }
    // TR-260 Catch C: verify offset MOVE_OVER / LOW_APPROACH centerline rejoin clearance under BOTH Tower ON & Tower OFF.
    if (rwy) {
      for (const f of frozen) {
        if (actedIds.has(f.id) || heldOffsetIds.has(f.id)) continue;
        const a = ctx.aircraft.find((ac) => ac.id === f.id);
        if (!a || isCoupledWingman(a) || (a.phase !== 'go_around' && a.phase !== 'climb')) continue;
        const mv = flownOf(a, 'move');
        if (mv?.route?.id !== FLOWN_ID.MOVE_OVER && mv?.route?.id !== FLOWN_ID.LOW_APPROACH) continue;
        if (Math.abs(mv.sideFt ?? 0) < 250) continue;
        const clRet = checkCenterlineReturnClear(f, frozen, limits, rwy, deconflictOpt);
        if (!clRet.clear) {
          const blocker = ctx.aircraft.find((ac) => ac.id === clRet.blockedBy);
          if (blocker) ctx.applyOffsetHold(a, blocker, { towerCall: !setup.proceduresOnly, inSec: clRet.inSec });
        }
      }
    }
    // TR-241 & TR-242 (the owner, 4-5 Dec 2026): CAR 602.19 breakout-area & rejoin avoidance via lightweight human OODA
    // using Option A PFL-style re-plan off the old rail (zero rubber-band sideStep snap-back).
    const ooda = assessBreakoutOoda(ctx.aircraft.some((x) => x.ground || isCoupledWingman(x)) ? ctx.aircraft.filter((x) => !x.ground && !isCoupledWingman(x)) : ctx.aircraft, ctx.t, { lowWingBlindSpot: ctx.legacyBlindSpotOn(), patternOf: ctx.patternFor, oodaPerception: oodaOn });
    for (const a of ctx.aircraft) {
      if (oodaOn && a.pilot) {
        if (a.ooda) delete a.ooda;
      } else {
        const nextSeen = ooda.seenById.get(a.id);
        if (nextSeen && Object.keys(nextSeen).length > 0) a.ooda = Object.freeze(nextSeen);
        else if (a.ooda) delete a.ooda;
      }
    }
    for (const act of ooda.actions) {
      const a = ctx.aircraft.find((ac) => ac.id === act.actorId);
      const other = ctx.aircraft.find((ac) => ac.id === act.otherId);
      if (!a || !other || chuteById?.has(a.id) || a.sideStep?.withChute) continue;
      ctx.replanBreakoutOoda(a, other, {
        alterRightDeg: act.alterRightDeg,
        holdClearSec: act.holdClearSec,
        rule: act.rule,
        layer: 'rules',
        tagMove: 'breakout_row',
      });
      if (hotSpotLog) {
        hotSpotLog.onDeconflict(ctx.t, a, other, {
          id: a.id,
          move: 'breakout_row',
          layer: 'rules',
          rule: act.rule,
          with: other.id,
        });
      }
    }
  }

  /**
   * Mid-air collisions (Traffic spec 4.18, TR-116; 
   * the owner's ruling): two flying aircraft that pass within COLLISION_HITBOX_FT of each other during the step both
   * eject. Each moved in a straight line over the step from where it was (`before`). Aircraft on the ground are left out,
   * and so are two that were already inside the hitbox when the step began (two started on the same spot).
   */
  function collisionTick(before) {
    const nBefore = before.count;
    if (nBefore < 2) return;
    const fA = [], fX0 = [], fY0 = [], fZ0 = [];
    for (let k = 0; k < nBefore; k++) {
      const a = before.ac[k];
      if (a.active && !a.landed && !a.ground && Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.alt)) {
        fA.push(a); fX0.push(before.x[k]); fY0.push(before.y[k]); fZ0.push(before.alt[k]);
      }
    }
    const nf = fA.length;
    if (nf < 2) return;
    let hit = null;
    for (let i = 0; i < nf; i++) {
      const a = fA[i], ax0 = fX0[i], ay0 = fY0[i], az0 = fZ0[i];
      const ax1 = a.x, ay1 = a.y, az1 = a.alt;
      const aMinX = ax0 < ax1 ? ax0 : ax1, aMaxX = ax0 > ax1 ? ax0 : ax1;
      const aMinY = ay0 < ay1 ? ay0 : ay1, aMaxY = ay0 > ay1 ? ay0 : ay1;
      const aMinZ = az0 < az1 ? az0 : az1, aMaxZ = az0 > az1 ? az0 : az1;
      for (let j = i + 1; j < nf; j++) {
        const b = fA[j], bx0 = fX0[j], by0 = fY0[j], bz0 = fZ0[j];
        const coupledPair = isCoupledFlightPair(a, b);
        // A coupled pair on the ground (taxi, SI wing-landing rollout) is never a mid-air; airborne it gets the overlap guard below.
        if (coupledPair && (a.taxi || b.taxi || isCoupledWingLandingRolloutPair(a, b))) continue;
        const bx1 = b.x, by1 = b.y, bz1 = b.alt;
        if (coupledPair || isFormationClosePhysicsPair(a, b, ctx.t)) {
          // TR-272 / TR-284: coupled, rejoin/stationChange (#2 legitimately passes ~29.6 ft stepped down below Lead) and the
          // first 3.0 s after a GULAP midfield split (the owner's ruling): genuine airframe overlap (< 20 ft horiz AND
          // < 8 ft vert) instead of the solo 35 ft sphere.
          const horizEnd = Math.hypot(ax1 - bx1, ay1 - by1);
          const vertEnd = Math.abs(az1 - bz1);
          if (horizEnd < 20 && vertEnd < 8) {
            const closestFt = Math.hypot(horizEnd, vertEnd);
            if (!hit) hit = new Set();
            hit.add(a); hit.add(b); ctx.tally.collisions++;
            if (hotSpotLog) hotSpotLog.onCollision(ctx.t, a, b, closestFt);
          }
          continue;
        }
        // Exact 3D segment-vs-segment AABB reject: separated by >= COLLISION_HITBOX_FT on any axis cannot touch.
        const bMaxX = bx0 > bx1 ? bx0 : bx1;
        if (aMinX - bMaxX >= COLLISION_HITBOX_FT) continue;
        const bMinX = bx0 < bx1 ? bx0 : bx1;
        if (bMinX - aMaxX >= COLLISION_HITBOX_FT) continue;
        const bMaxY = by0 > by1 ? by0 : by1;
        if (aMinY - bMaxY >= COLLISION_HITBOX_FT) continue;
        const bMinY = by0 < by1 ? by0 : by1;
        if (bMinY - aMaxY >= COLLISION_HITBOX_FT) continue;
        const bMaxZ = bz0 > bz1 ? bz0 : bz1;
        if (aMinZ - bMaxZ >= COLLISION_HITBOX_FT) continue;
        const bMinZ = bz0 < bz1 ? bz0 : bz1;
        if (bMinZ - aMaxZ >= COLLISION_HITBOX_FT) continue;
        const cpa = closestApproach(
          { x: ax0, y: ay0, z: az0, vx: (ax1 - ax0) / STEP_SEC, vy: (ay1 - ay0) / STEP_SEC, vz: (az1 - az0) / STEP_SEC },
          { x: bx0, y: by0, z: bz0, vx: (bx1 - bx0) / STEP_SEC, vy: (by1 - by0) / STEP_SEC, vz: (bz1 - bz0) / STEP_SEC },
        );
        const endFt = Math.hypot(ax1 - bx1, ay1 - by1, az1 - bz1);
        const closestFt = cpa.closing && cpa.tcpaSec <= STEP_SEC ? cpa.missFt : Math.min(cpa.rangeFt, endFt);
        // Coming together: two already overlapping when the step began (started on the same spot) pass through.
        if (closestFt < COLLISION_HITBOX_FT && cpa.rangeFt >= COLLISION_HITBOX_FT) {
          if (!hit) hit = new Set();
          hit.add(a); hit.add(b); ctx.tally.collisions++; // counted per pair (TR-185)
          if (hotSpotLog) hotSpotLog.onCollision(ctx.t, a, b, closestFt);
        }
      }
    }
    if (hit && !(noEjectOnCollision || setup.noEjectOnCollision === true)) {
      for (const a of hit) {
        ctx.eject(a);
        a.collided = true;
      }
    }
  }

  /**
   * Stacked crossings (TR-192; glossary): two airborne aircraft within the stacked-crossing limits of each other
   * (setup.stackedLimits, about 1,500 ft sideways and 600 ft in height) but outside the caution limits, so only the
   * procedure's height, or the distance, keeps them apart. It only watches: nothing here moves an aircraft.
   *
   * One event per episode: a pair's episode opens when it comes inside the stacked-crossing or the caution limits and
   * ends when it is outside both (or one of them stops flying). If the pair was inside the caution or conflict limits at
   * any step of the episode, it is that caution or conflict and no stacked crossing is recorded. Otherwise one event goes
   * on the list when the episode ends, placed where the two were closest sideways (the middle of the two), with when,
   * who is above whom, and the sideways and height distances there. Checked every step, after the collisions.
   * The running count's conflicts (TR-185; map ticket 26) are counted here too, one for each encounter that comes inside
   * the conflict (red) limits, at its first step there; a caution is not counted.
   */
  function stackedTick() {
    const stacked = setup.stackedLimits ?? DEFAULT_STACKED_LIMITS;
    const limits = setup.conflictLimits ?? DEFAULT_CONFLICT_LIMITS;
    const lowest = FIELD_ELEV_FT + BEHAVIOUR.airborneFt; // airborne: off the ground by more than this (behaviour.js)
    // Closeness is watched on every flying aircraft, as the caution check does, so a caution in a flare is still that
    // encounter's; only the stacked crossing itself needs both aircraft airborne (the review of map ticket 36).
    const flying = [];
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (a.active && !a.landed && !a.taxi && !a.ground && ctx.t >= a.startsAt && Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.alt)) {
        flying.push(a);
      }
    }
    if (hotSpotLog) hotSpotLog.onStep(ctx.t, flying, limits, ctx.patternFor);
    const maxLat = Math.max(stacked.latFt, limits.cautionLatFt, limits.latFt);
    let seen = null;
    for (let i = 0; i < flying.length; i++) {
      const p = flying[i];
      const px = p.x, py = p.y, palt = p.alt;
      for (let j = i + 1; j < flying.length; j++) {
        const q = flying[j];
        if (isFormationProtectedPair(p, q, ctx.t)) continue;
        // Fast AABB reject: pairs >= maxLat apart on x or y cannot be close, inStacked, or held open (< stacked.latFt).
        const dx = px - q.x;
        if (dx >= maxLat || dx <= -maxLat) continue;
        const dy = py - q.y;
        if (dy >= maxLat || dy <= -maxLat) continue;
        const key = p.id < q.id ? `${p.id}\u0000${q.id}` : `${q.id}\u0000${p.id}`;
        const isOpen = ctx.stackedOpen.has(key);
        const vertFt = Math.abs(palt - q.alt);
        if (!isOpen && vertFt >= stacked.vertFt && vertFt >= limits.vertFt && vertFt >= limits.cautionVertFt) continue;
        const latFt = Math.hypot(dx, dy);
        // The same test as findConflicts, so the hand-over to a caution or conflict is exact.
        const close = (latFt < limits.latFt && vertFt < limits.vertFt) || (latFt < limits.cautionLatFt && vertFt < limits.cautionVertFt);
        const inStacked = latFt < stacked.latFt && vertFt < stacked.vertFt && palt > lowest && q.alt > lowest;
        // Once open, an encounter ends only when the two are beyond the stacked-crossing limit sideways (or one lands or
        // is removed), so a pair drifting across the vertical limit counts once (the owner's ruling, TR-192).
        if (!close && !inStacked) {
          if (isOpen && latFt < stacked.latFt) {
            if (!seen) seen = new Set();
            seen.add(key);
          }
          continue;
        }
        if (!seen) seen = new Set();
        seen.add(key);
        let ep = ctx.stackedOpen.get(key);
        if (!ep) ctx.stackedOpen.set(key, ep = { close: false, latFt: Infinity });
        if (close) {
          ep.close = true;
          // The running count's conflict (TR-185, map ticket 26): the pair's first step inside the red limits in this
          // encounter, so a pair that goes red, opens to a caution and goes red again before it is apart counts once.
          if (!ep.red && latFt < limits.latFt && vertFt < limits.vertFt) { ep.red = true; ctx.tally.conflicts++; }
          continue;
        }
        if (ep.close || latFt >= ep.latFt) continue;
        const [up, down] = palt >= q.alt ? [p, q] : [q, p];
        Object.assign(ep, {
          a: up.id, b: down.id, typeA: up.type, typeB: down.type, t: ctx.t,
          x: (px + q.x) / 2, y: (py + q.y) / 2, latFt, vertFt, altA: up.alt, altB: down.alt,
        });
      }
    }
    if (ctx.stackedOpen.size > 0) {
      for (const [key, ep] of ctx.stackedOpen) {
        if (seen && seen.has(key)) continue;
        ctx.stackedOpen.delete(key);
        if (!ep.close && Number.isFinite(ep.latFt)) {
          ctx.stackedLog.push(Object.freeze({ a: ep.a, b: ep.b, typeA: ep.typeA, typeB: ep.typeB, t: ep.t, x: ep.x, y: ep.y, latFt: ep.latFt, vertFt: ep.vertFt, altA: ep.altA, altB: ep.altB }));
          // An event is added when its episode ends but timed at its closest approach: keep the list in that time order.
          for (let k = ctx.stackedLog.length - 1; k > 0 && ctx.stackedLog[k - 1].t > ctx.stackedLog[k].t; k--) [ctx.stackedLog[k - 1], ctx.stackedLog[k]] = [ctx.stackedLog[k], ctx.stackedLog[k - 1]];
        }
      }
    }
  }

  return {
    clearPilotAwareness, syncPilotOnAircraft, syncPilotBrainState, clearPilotLateral,
    clearPilotFlightBiases, nominalKiasOf, unstableGoAroundTick, pilotBrainTick,
    pilotOodaAndRadioTick, leaderTrack, baseFinalSpacingFt, spacingTargetFor,
    spacingTick, pilotPerchVariationTick, latestBreakAlongFt, pattern1BuildOf,
    breakLaterTick, pathOf, deconflictTick, collisionTick,
    stackedTick,
  };
}
