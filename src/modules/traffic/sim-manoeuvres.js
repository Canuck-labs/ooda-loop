// Aircraft manoeuvre starters, route-end / flown-path handoffs, breakouts, evade moves, Randomize,
// SI pattern laps, Grob straight-in / OHB rejoin builders, High Key climb, PFL completion, and ejection.
// Per-instance factory (`createSimManoeuvres(ctx)`); holds zero module-level mutable state.
import { ktToFtps } from '../../core/units.js';
import { routeLengthFt, pointDistFt, posOnRoute, closestDistFt, routePath, flownBuildOf } from './route.js';
import { startJoin, startSideStep, setFlown, flownOf, groupOf, clearPfl } from './path-follower.js';
import { startPflFlight, PFL } from './pfl.js';
import {
  buildGoAround,
  buildFlyThrough,
  PILOT_DT,
  CIRCUIT,
  makePilot,
  bankFor,
  trackForLine,
  lineOf,
  accelFor,
  idleDecel,
  HOLD_RADIUS_FT,
  LEVEL_OFF_SEC,
  ROUTINE_ROLL,
} from './circuit.js';
import {
  buildAstraGoAround,
  buildAstraFlyThrough,
  buildAstraLaterBreak,
  squareLegJoinOf,
  buildAstraStraightIn,
  astraStraightInRouteFor,
  astraOhbRejoinRouteFor,
  ASTRA_POINT,
} from './astra-circuit.js';
import { astraFor } from './astra-design.js';
import { harvardFor, isHarvardRoute } from './harvard-design.js';
import { buildHighKeyClimb, HIGH_KEY_PT, highKeyPointForWind } from './high-key.js';
import { buildClosedPattern } from './closed-pattern.js';
import { deconflictLabel } from './deconflict.js';
import { BREAKOUT_OODA } from './pilot-ooda.js';
import { clearSpacingPassDraws, advancePilotLap } from './pilot-brain.js';
import { FLOWN_ID, manoeuvreById } from './manoeuvres.js';
import { buildFlinch, EVADE } from './evade.js';
import { buildBreakout, gateLegOf, ENT1_ROUTE, BREAKOUT_NUMBERS, BREAKOUT_TRAFFIC_BANK_DEG } from './breakout.js';
import { RANDOM, rollFor, pick, oddsFor, buildDownwindStraightIn, straightInTurnsFor } from './randomize.js';
import { CONFIG } from './behaviour.js';
import { PATTERN_ALT_FT, RUNWAY_29L_HDG_DEG, THRESHOLD_DATA_ELEV_FT, runwayFrameFt, linedUp } from './airfield.js';
import { legOffsetsFt } from '../../core/geo.js';
import { gFromBankDeg } from '../../core/flight-math.js';
import { iasToTasKt, windowOf as routeWindowOf } from './weather.js';
import { perfFor } from './types.js';
import { wrapDeg180, compassDegFromVector } from '../../core/angles.js';
import {
  formatStraightInBaseExchange,
  formatPflDownwindReqExchange,
  formatBreakoutExchange,
  formatFlyThroughExchange,
  formatGoAroundExchange,
} from './annex-j-radio.js';
import { FORMATION_DEFAULTS, isCoupledWingman, isFormationProtectedPair } from './formation-recovery.js';
import { initCoupledLeadPhysics, initCoupledClimbLeadPhysics } from './formation-physics.js';

/** The id of a Grob design's own straight-in route (astra-circuit.js astraStraightInRoute) is its pattern's id and this. */
const OWN_SI_SUFFIX = ':SI';

/** The id of a Grob design's own OHB rejoin route (astra-circuit.js astraOhbRejoinRouteFor) is its pattern's id and this. */
const OWN_OHB_SUFFIX = ':OHB';

/** An entry hands over to its pattern where it passes closest to it, if within this, ft (an estimate). */
const JOIN_NEAR_FT = 300;

/** A CT-156 going around stays behind another one climbing out within this distance ahead, ft (an estimate). */
const CLIMB_OUT_AHEAD_FT = 8000;
/** Closest one aircraft may come up behind another in the same offset lane before the departure end, ft (an estimate). */
const LANE_RUN_DOWN_FT = 1500;
/** How long each hold upwind lasts before the crosswind turn is looked at again, s, and the farthest past the departure end (both estimates). */
const EXTEND_UPWIND_SEC = 6;
const EXTEND_UPWIND_MOST_FT = 5 * 6076;

/** An Astra flying the overhead joins its lap this many pilot steps (circuit.js PILOT_DT each) after the break's roll-out. */
const ASTRA_JOIN_POINTS = 40;

/**
 * Has the aircraft's distance along a pattern gone past `target` between two steps
 * (V6 `crossedProg`, line 380)? A step longer than a whole lap counts as crossing.
 */
function crossed(oldDist, newDist, target, total) {
  const oldMod = ((oldDist % total) + total) % total, newMod = ((newDist % total) + total) % total;
  if (newDist - oldDist >= total) return true;
  return oldMod <= newMod ? (target > oldMod && target <= newMod) : (target > oldMod || target <= newMod);
}

export function createSimManoeuvres(ctx) {
  const { setup, DEFAULT_CONFLICT_LIMITS, DEFAULT_STACKED_LIMITS, headless, hotSpotLog } = ctx;

  const ownSiMemo = new Map(); // pattern id -> { key, route }: astraStraightInOf's

  const ownOhbMemo = new Map(); // pattern id -> { key, route }: astraOhbRejoinOf's

  /**
   * Unified flown-manoeuvre choke point (Lean Option B, TR-228; BUG-14, BUG-25, BUG-30, TR-284):
   * sets a.flown, resets distFt/phase, sets a.command from manoeuvres.js (null for STRAIGHT_IN_FLOWN),
   * hands off/aborts off-rail Formation Sim formPhys cleanly, and clears joinOffset/sideStep.
   */
  function beginManoeuvre(a, flownId, name, points, extra = undefined) {
    const def = manoeuvreById(flownId);
    const kind = def?.kind ?? 'move';
    setFlown(a, kind, { id: flownId, kind: 'flown', name, points }, extra);
    a.distFt = 0;
    a.phase = extra?.phase ?? points[0]?.phase ?? (flownId === FLOWN_ID.BREAKOUT ? 'breakout' : 'go_around');
    a.command = def ? def.command : null;
    a.landed = false;
    a.active = true;
    delete a.joinOffset;
    delete a.sideStep;
    if (a.formation?.pendingPullUp) a.formation.pendingPullUp = false;
    // TR-284 G-05: off-rail Formation Sim physics must yield cleanly when a flown manoeuvre takes control.
    const fpKind = a.formPhys?.kind;
    if (fpKind === 'rejoin_lead' || fpKind === 'rejoin_wing') {
      const partner = ctx.formationPartner(a);
      const partnerOffRail = Boolean(partner && partner !== a && partner.formPhys?.kind === 'rejoin_wing');
      ctx.decoupleFormation(a, { splitCleared: true, keepSplitTime: true });
      if (partnerOffRail && partner.active && !partner.landed && !partner.taxi && !partner.ground && Number.isFinite(partner.x) && Number.isFinite(partner.y)) {
        const pat = ctx.patternFor(partner, true) ?? ctx.routeById('PAT1');
        if (pat) {
          const opt = ctx.routeOptions();
          partner.routeId = pat.id;
          const jDist = closestDistFt(pat, partner, opt, { byHeight: true, trackDeg: partner.trackDeg ?? partner.headingDeg });
          startJoin(partner, pat, jDist, ctx.windNow(), opt);
          partner.phase = posOnRoute(pat, partner.distFt, opt).phase || partner.phase;
        }
      }
    } else if (fpKind === 'coupled_climb_lead') {
      const prevSt = a.formPhys.leadSt ?? null;
      const prevShift = a.formPhys.windShift ?? null;
      if (ctx.isCoupledLeadPhysicsEligible(a) && prevSt) {
        initCoupledLeadPhysics(a, ctx.routeOf(a), ctx.circuitRunway(), ctx.formationEnv(), ctx.routeOptions(), { leadSt: prevSt, windShift: prevShift });
      } else {
        delete a.formPhys;
      }
    } else if (fpKind === 'coupled_lead' && !ctx.isCoupledLeadPhysicsEligible(a)) {
      delete a.formPhys;
    }
    if (a.pilot) ctx.clearPilotLateral(a.pilot);
    if (flownId === FLOWN_ID.BREAKOUT || flownId === FLOWN_ID.FLINCH || flownId === FLOWN_ID.CLIMB) {
      if (!Number.isFinite(a.spacing?.breakoutStartedAtT)) groupOf(a, 'spacing').breakoutStartedAtT = ctx.t;
    } else if (a.spacing?.breakoutStartedAtT !== undefined) {
      delete a.spacing.breakoutStartedAtT;
    }
    if (a.spacing?.oodaReplanUntilT && flownId !== FLOWN_ID.BREAKOUT) delete a.spacing.oodaReplanUntilT;
    if (flownId !== FLOWN_ID.MOVE_OVER && flownId !== FLOWN_ID.LOW_APPROACH) {
      if (a.spacing?.offsetHeld) delete a.spacing.offsetHeld;
      if (a.spacing?.holdOffsetUntilAlongFt) delete a.spacing.holdOffsetUntilAlongFt;
      if (a.spacing?.offsetHoldLoggedFor) delete a.spacing.offsetHoldLoggedFor;
    }
    if (a.ooda && flownId !== FLOWN_ID.BREAKOUT) delete a.ooda;
    if (a.landing && !extra?.extendUpwind && flownId !== FLOWN_ID.LOW_APPROACH && flownId !== FLOWN_ID.MOVE_OVER && flownId !== FLOWN_ID.EXTEND) {
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
    }
  }

  /** Lowest unused stagger slot (0..3) among active same-fleet BREAKOUT_FLOWN aircraft (RULE-03 + TR-241 free-slot fix). */
  function breakoutStaggerSlotFor(a) {
    const p1 = ctx.fliesPattern1(a);
    const used = new Set();
    for (const o of ctx.aircraft) {
      if (o === a || !o.active || o.landed || ctx.t < o.startsAt) continue;
      if (ctx.fliesPattern1(o) !== p1) continue;
      const mv = flownOf(o, 'move');
      if (mv?.route?.id === FLOWN_ID.BREAKOUT) used.add(mv.staggerSlot ?? 0);
    }
    for (let slot = 0; slot <= 3; slot++) {
      if (!used.has(slot)) return slot;
    }
    return 3;
  }

  /**
   * The closed pattern from where the aircraft is (Traffic spec 1a item 19, TR-R33; closed-pattern.js flies
   * it): one climbing left turn onto the inner downwind, followed by the path follower like the go-around;
   * at its end Pattern 1 carries on from the downwind (goAroundEnded).
   */
  function startClosedPattern(a) {
    if (a.landing) {
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
      if (a.landing.intentLocked) delete a.landing.intentLocked;
    }
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(a);
      groupOf(a, 'radio').wasClosed = 1;
    }
    const pat = ctx.routeById('PAT1') ?? setup.routes.find((r) => r.kind === 'pattern');
    const downwind = pat && ctx.innerDownwind(pat);
    if (!downwind) return;
    const bankDeg = ctx.closedBankOf(a);
    const closedOpts = a.formation?.gulapClosedGate ? { carryOnSec: 0 } : undefined;
    const points = buildClosedPattern(ctx.stateOf(a), ctx.windNow(), { ...downwind, altFt: harvardFor(pat).values.patternAltFt }, bankDeg, closedOpts); // Pattern 1's height (TR-213)
    beginManoeuvre(a, FLOWN_ID.CLOSED, 'Closed pattern', points, { phase: 'closed_pattern', joinByHeight: true, joinPhases: ['downwind'] });
  }

  /**
   * An Astra started at its Initial or its Break (spec 4.19 item 2; plan Step 5c Phase 3): it flies the overhead the
   * Astra pattern's builder flew in today's wind (astra-circuit.js buildAstraCircuit `fromInitial`: the initial at
   * 180 KIAS, the 45° break onto the downwind line (TR-186)), from the initial or from where the break starts, followed by the
   * path follower like a go-around. Its downwind is the lap's own line, so a little after the break's roll-out it joins
   * the lap there (goAroundEnded, 'join'); the lap's downwind, final turn and landing follow. With no overhead built
   * (the route drawn with rounded corners), it starts on the lap as any other spot.
   */
  function startAstraOverhead(a, route) {
    const all = flownBuildOf(route, ctx.routeOptions())?.fromInitial;
    if (!all?.length) return;
    const from = +a.startIndex === ASTRA_POINT.break ? Math.max(0, all.findIndex((q) => q.phase === 'break')) : 0;
    const rollout = all.findIndex((q, i) => i > from && q.tag === 'break_rollout');
    // Joined a few seconds after the roll-out, wings level on the line (ASTRA_JOIN_POINTS pilot steps, an engineering choice).
    const points = all.slice(from, rollout > from ? Math.min(all.length, rollout + ASTRA_JOIN_POINTS) : all.length);
    if (points.length < 2) return;
    const q = points[0];
    beginManoeuvre(a, FLOWN_ID.ASTRA_OVERHEAD, 'Overhead', points, { then: 'join', joinId: route.id, phase: q.phase ?? 'initial' });
    Object.assign(a, { x: q.x, y: q.y, alt: q.alt, iasKt: q.kt, headingDeg: q.headingDeg ?? a.headingDeg, tag: q.tag ?? 'initial' });
  }

  /** Land or stay, and take a split or not, as an aircraft flies along a pattern (V6 `checkDecisions`, line 385). */
  function checkDecisions(a, oldDist, newDist) {
    const route = ctx.routeOf(a);
    if (!route || route.kind !== 'pattern') return;
    const lengthFt = routeLengthFt(route, ctx.routeOptions());
    if (!lengthFt) return;
    const oldLap = Math.floor(oldDist / lengthFt), newLap = Math.floor(newDist / lengthFt);
    const wrapped = newLap > oldLap || (newDist % lengthFt) < (oldDist % lengthFt);
    if (wrapped && a.lastLap !== newLap) {
      a.lastLap = newLap;
      if (a.intent === 'full_stop' || (route.landOdds === 1.0 && a.intent !== 'go_around')) {
        ctx.recordLanding(a, true);
        ctx.landForTheStop(a);
        return;
      } else {
        ctx.recordLanding(a, false);
        a.phase = 'touch_and_go';
        if (a.formation?.coupled && a.formation.role === 'lead' && a.formation.mode === 'si_wing_landing') {
          const p = ctx.formationPartner(a);
          if (p && p.active) ctx.recordLanding(p, false);
          const pat = ctx.patternFor(a, true) ?? ctx.routeById('PAT1');
          initCoupledClimbLeadPhysics(a, ctx.circuitRunway(), ctx.formationEnv(), {
            targetAltFt: pat ? harvardFor(pat).values.patternAltFt : PATTERN_ALT_FT,
            windShift: a.formPhys?.windShift ?? p?.formPhys?.windShift ?? null,
            leadSt: a.formPhys?.leadSt ?? null,
          });
          delete a.flown;
          delete a.joinOffset;
        } else if (a.formation?.role === 'lead' && !a.formation.coupled && a.formation.splitDone) {
          ctx.startPostTgFormationRejoin(a);
        }
      }
    }
    // Each split from this pattern rolls in turn, and a later one can override an earlier one (V6 bug #47, kept for now).
    for (const split of setup.routes) {
      if (split.kind !== 'split' || split.sourceRoute !== route.id) continue;
      const triggerIndex = Math.max(0, Math.min(+split.sourceIndex || 0, route.points.length - 1));
      const triggerDist = pointDistFt(route, triggerIndex, ctx.routeOptions());
      const key = split.id + '_' + newLap + '_' + triggerIndex;
      if (a.splitTaken[key]) continue;
      if (crossed(oldDist, newDist, triggerDist, lengthFt)) {
        a.splitTaken[key] = true;
        if (ctx.dice() < (split.splitOdds ?? 0.5)) {
          a.routeId = split.id;
          a.distFt = 0;
          a.phase = 'route';
          if (Number.isFinite(a.x)) startJoin(a, split, 0, ctx.windNow(), ctx.routeOptions());
        }
      }
    }
  }

  /**
   * An entry that merges part-way round its pattern hands over on its last leg where it passes closest
   * to the pattern's path, before the pattern rounds the corner at the merge point. Waiting for the
   * entry's last point would put the aircraft into the pattern mid-turn, well off its track (the owner's ruling: the vector lines up with the track at the hand-over); startJoin then carries the
   * aircraft's own track and speed smoothly onto the pattern's. Returns true when it handed over.
   */
  function joinWhenAligned(a, route, opt) {
    if (route.kind !== 'entry' || !(+route.mergeIndex > 0) || route.points.length < 2) return false;
    const target = ctx.routeById(route.attachTo);
    if (!target || target.kind !== 'pattern') return false;
    if (a.distFt < pointDistFt(route, route.points.length - 2, opt)) { delete a._mergeGapFt; return false; }
    const here = { x: a.x ?? ctx.whereIs(a, route).x, y: a.y ?? ctx.whereIs(a, route).y };
    const d = closestDistFt(target, here, opt);
    const p = posOnRoute(target, d, opt);
    const gapFt = Math.hypot(here.x - p.x, here.y - p.y);
    const lastGapFt = a._mergeGapFt;
    a._mergeGapFt = gapFt;
    if (gapFt > JOIN_NEAR_FT || !(gapFt > lastGapFt)) return false; // still closing, or not near yet
    delete a._mergeGapFt;
    a.routeId = target.id;
    startJoin(a, target, d, ctx.windNow(), opt);
    a.lastLap = 0; // BUG-14: reset lap counter on entry-to-pattern handoff
    a.phase = p.phase || 'initial';
    return true;
  }

  /**
   * Shared builder for runway-pass overshoots (Stage 0.5 Q1 & Q3, the owner's ruling):
   *  - GO_AROUND_FLOWN: full-power climb, 2,500 ft level-off to departure end, then pattern alt.
   *  - LOW_APPROACH_FLOWN: levels at 2,100 ft (120 KIAS CT-156 / 100 KIAS CT-102B est.) on centerline or offset sideFt
   *    to departure end, then climbs out onto outer downwind.
   *  - MOVE_OVER_FLOWN: offsets to sideFt (+897 ft right toward 29R or -897 ft left of left) at 2,100 ft (120 / 100 KIAS)
   *    to departure end, then climbs out onto outer downwind.
   */
  function startRunwayPass(a, flownId, name, { sideFt = 0, levelAltFt = null, holdKias = null, holdOffsetUntilAlongFt = null, preservePhase = false, gulapClean = false } = {}) {
    const pat = ctx.patternFor(a, true);
    if (!pat) return;
    const wind = ctx.windNow();
    // F-05 (TR-284): forward full stateOf(a) (climbFtps, rollRateDps, rollAccelDps2) for smooth vertical/roll handoff.
    const from = { ...ctx.stateOf(a), kias: ctx.nominalKiasOf(a, 110) };
    const astra = ctx.isAstraPattern(pat) ? astraFor(pat) : null;
    const rwy = ctx.circuitRunway();
    const startAlong = rwy ? legOffsetsFt(rwy.th, rwy.up, a).alongFt : 0;
    const startPhase = preservePhase && (a.phase === 'climb' || a.phase === 'go_around')
      ? a.phase
      : (rwy && startAlong >= rwy.len ? 'climb' : 'go_around');
    const points = astra
      ? buildAstraGoAround(astra.points, from, wind.windFromDeg, wind.windKt, ctx.astraPerchOf(pat), astra.numbers, sideFt, { levelAltFt, holdKias, holdOffsetUntilAlongFt, phase: startPhase })
      : buildGoAround(pat.points, from, wind.windFromDeg, wind.windKt, sideFt, levelAltFt, holdKias, harvardFor(pat).numbers, { holdOffsetUntilAlongFt, phase: startPhase });
    beginManoeuvre(a, flownId, name, points, {
      phase: startPhase,
      joinByHeight: true,
      joinPhases: ['outer_downwind'],
      sideFt,
      ...(Number.isFinite(holdOffsetUntilAlongFt) ? { holdOffsetUntilAlongFt } : {}),
      ...(gulapClean ? { gulapClean: true } : {}),
    });
    a.engineFailed = false;
    if (a.landing?.intentLocked) delete a.landing.intentLocked;
    if (a.random) {
      a.random.final = false;
      a.random.lowApproach = false;
    }
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(a);
      if (flownId === FLOWN_ID.GO_AROUND) {
        const isFormationLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
        ctx.emitAnnexJExchange(formatGoAroundExchange({ id: isFormationLead ? `${a.id} flight` : a.id, proceduresOnly: setup.proceduresOnly === true }), a);
      }
    }
  }

  /**
   * A go-around from where the aircraft is (Traffic spec 4.10; the owner's ruling & 2 Dec 2026 Q1):
   * full power straight ahead to 2,500 ft level-off until past the departure end, then climbing to pattern altitude.
   * Legacy sideFt/levelAltFt calls delegate cleanly to startMoveOver / startLowApproach.
   */
  function startGoAround(a, sideFt = 0, levelAltFt = null, holdKias = null) {
    ctx.purgeQueuedExchangesFor(a.id);
    if (sideFt) {
      startMoveOver(a, sideFt, { levelAltFt: levelAltFt ?? EVADE.moveOverLevelAltFt, holdKias });
      return;
    }
    if (levelAltFt != null) {
      startLowApproach(a, 0, { levelAltFt, holdKias });
      return;
    }
    startRunwayPass(a, FLOWN_ID.GO_AROUND, 'Go-around', { holdKias: climbingOutAhead(a) ? CIRCUIT.climbKias : null });
  }

  /**
   * Whether a CT-156 going around has another one ahead on final, the runway or its climb-out (within CLIMB_OUT_AHEAD_FT). He then
   * stays behind it at the climb speed, rather than speeding up toward pattern speed and arriving beside it at the crosswind turn.
   */
  function climbingOutAhead(a) {
    const rwy = ctx.circuitRunway();
    if (!rwy || !ctx.fliesPattern1(a)) return false;
    const af = legOffsetsFt(rwy.th, rwy.up, a);
    return ctx.aircraft.some((o) => {
      if (o === a || !o.active || o.landed || o.taxi || ctx.t < o.startsAt || !ctx.fliesPattern1(o)) return false;
      if (o.phase !== 'final' && o.phase !== 'touch_and_go' && o.phase !== 'climb' && o.phase !== 'go_around') return false;
      if (isFormationProtectedPair(a, o, ctx.t)) return false;
      const of = legOffsetsFt(rwy.th, rwy.up, o);
      const aheadFt = of.alongFt - af.alongFt;
      return aheadFt > 0 && aheadFt < CLIMB_OUT_AHEAD_FT && Math.abs(of.crossFt) < 500;
    });
  }

  /** Q1 (the owner's ruling): Low Approach levelling at 2,100 ft (120 KIAS CT-156 / 100 KIAS CT-102B est.) to departure end. */
  function startLowApproach(a, sideFt = 0, { levelAltFt = EVADE.moveOverLevelAltFt, holdKias = null, holdOffsetUntilAlongFt = null, preservePhase = false, gulapClean = false } = {}) {
    const kias = holdKias ?? (ctx.fliesPattern1(a) ? EVADE.moveOverKias : EVADE.moveOverGrobKias);
    startRunwayPass(a, FLOWN_ID.LOW_APPROACH, 'Low approach', { sideFt, levelAltFt, holdKias: kias, holdOffsetUntilAlongFt, preservePhase, gulapClean });
  }

  /** Q1 (the owner's ruling): Move-Over (+897 ft right toward 29R or -897 ft left of left) levelling at 2,100 ft (120 / 100 KIAS) to departure end. */
  function startMoveOver(a, sideFt = EVADE.moveOverFt, { levelAltFt = EVADE.moveOverLevelAltFt, holdKias = null, holdOffsetUntilAlongFt = null, preservePhase = false, gulapClean = false } = {}) {
    const kias = holdKias === false ? null : (holdKias ?? (ctx.fliesPattern1(a) ? EVADE.moveOverKias : EVADE.moveOverGrobKias));
    startRunwayPass(a, FLOWN_ID.MOVE_OVER, 'Move-over', { sideFt, levelAltFt, holdKias: kias, holdOffsetUntilAlongFt, preservePhase, gulapClean });
  }

  /**
   * A Harvard climbing out holds upwind a few seconds more, so that it turns crosswind behind an aircraft on its left that is
   * still flying upwind, not through it. Asked again as the turn comes up; EXTEND_UPWIND_MOST_FT past the departure end is the most.
   */
  function extendUpwind(a) {
    const pat = ctx.patternFor(a, true), rwy = ctx.circuitRunway();
    if (!pat || !rwy || ctx.isAstraPattern(pat)) return;
    const alongFt = legOffsetsFt(rwy.th, rwy.up, a).alongFt;
    if (alongFt > rwy.len + EXTEND_UPWIND_MOST_FT) return;
    const move = flownOf(a, 'move');
    const wind = ctx.windNow();
    const from = { ...ctx.stateOf(a), kias: ctx.nominalKiasOf(a, CIRCUIT.patternKias) };
    const crosswindAfterAlongFt = alongFt + ktToFtps(a.gsKt ?? a.iasKt ?? CIRCUIT.patternKias) * EXTEND_UPWIND_SEC;
    const points = buildGoAround(pat.points, from, wind.windFromDeg, wind.windKt, 0, null, null, harvardFor(pat).numbers, { phase: 'climb', crosswindAfterAlongFt });
    const { route, kind, ...kept } = move ?? {};
    beginManoeuvre(a, route?.id ?? FLOWN_ID.GO_AROUND, route?.name ?? 'Upwind extended', points, { ...kept, phase: 'climb', joinByHeight: true, joinPhases: ['outer_downwind'], sideFt: 0 });
  }

  /** True while an active coupled/unsplit GULAP flight must stay clean at 251 KIAS / >= 2,200 ft (Decision #5b, WFO:S2.406). */
  function isActiveGulapClean(a) {
    const f = a?.formation;
    if (!f) return false;
    if (f.mode !== 'gulap' && f.mode !== 'gulap_closed') return false;
    if (f.gulapBrokeOff || f.splitDone) return false;
    return a.routeId === 'ENT_GULAP' || a.phase === 'gulap' || Boolean(flownOf(a, 'move')?.gulapClean);
  }

  /**
   * Whether the one behind of two aircraft in the same offset lane would run the one ahead down before he reaches the departure
   * end (within LANE_RUN_DOWN_FT). `af` and `of` are their places along the runway. An offset pass is flown at its own holding
   * speed, so that is the speed used, with today's wind along the runway; the one ahead may be slower than his, the one behind
   * faster, and is then taken to stay so.
   */
  function wouldRunDownInLane(a, af, o, of) {
    const rwy = ctx.circuitRunway();
    const wind = ctx.windNow();
    const rwyTrackDeg = rwy ? compassDegFromVector(rwy.up.x - rwy.th.x, rwy.up.y - rwy.th.y) : RUNWAY_29L_HDG_DEG;
    const headKt = (wind.windKt ?? 0) * Math.cos(((wind.windFromDeg ?? 0) - rwyTrackDeg) * Math.PI / 180);
    const laneFtps = (ac, isAhead) => {
      const oMove = flownOf(ac, 'move')?.route?.id;
      const inLane = ac === a || oMove === FLOWN_ID.MOVE_OVER || oMove === FLOWN_ID.LOW_APPROACH;
      const now = ac.iasKt ?? CIRCUIT.patternKias;
      let kias = now;
      if (inLane && !isActiveGulapClean(ac)) {
        const hold = ctx.fliesPattern1(ac) ? EVADE.moveOverKias : EVADE.moveOverGrobKias;
        kias = isAhead ? Math.min(hold, now) : Math.max(hold, now);
      }
      return ktToFtps(Math.max(40, iasToTasKt(kias, ac.alt ?? 2100) - headKt));
    };
    const aAhead = af.alongFt > of.alongFt;
    const ahead = laneFtps(aAhead ? a : o, true), behind = laneFtps(aAhead ? o : a, false);
    const sec = Math.max(0, ((rwy?.len ?? 8343) - Math.max(af.alongFt, of.alongFt)) / ahead);
    return behind > ahead && Math.abs(of.alongFt - af.alongFt) - (behind - ahead) * sec < LANE_RUN_DOWN_FT;
  }

  /**
   * TR-260 Catch B: checks whether parallel departure lane `sideFt` (+897 ft right toward 29R, or -897 ft left of left)
   * is clear of conflicting traffic over the next ~12 s so a lower climbing/going-around aircraft can safely move over.
   */
  function isDepartureLaneClear(a, sideFt, frozen, limits) {
    const rwy = ctx.circuitRunway();
    if (!rwy || !Number.isFinite(a.x) || !Number.isFinite(a.y)) return true;
    const af = legOffsetsFt(rwy.th, rwy.up, a);
    const aGs = ktToFtps(a.gsKt ?? a.iasKt ?? 120);
    const latMargin = limits?.cautionLatFt ?? DEFAULT_CONFLICT_LIMITS.cautionLatFt;
    const vertMargin = limits?.cautionVertFt ?? DEFAULT_CONFLICT_LIMITS.cautionVertFt;
    const pat = ctx.patternFor(a);
    const targetAlt = pat ? (ctx.isAstraPattern(pat) ? astraFor(pat).values.patternAltFt : harvardFor(pat).values.patternAltFt) : PATTERN_ALT_FT;
    const lowAlt = (a.alt ?? 2000) - vertMargin;
    const highAlt = Math.max(a.alt ?? 2000, targetAlt) + vertMargin;
    for (const o of ctx.aircraft) {
      if (o === a || !o.active || o.landed || o.taxi || ctx.t < o.startsAt || !Number.isFinite(o.x) || !Number.isFinite(o.y)) continue;
      if (isFormationProtectedPair(a, o, ctx.t)) continue;
      if (o.phase === 'crosswind' || o.phase === 'outer_downwind' || o.phase === 'downwind') continue;
      const of = legOffsetsFt(rwy.th, rwy.up, o);
      // In the lane already, or sent to it and still sliding across.
      const headingFor = of.alongFt < rwy.len ? flownOf(o, 'move')?.sideFt ?? 0 : 0;
      if (Math.abs(of.crossFt - sideFt) >= latMargin && !(headingFor && Math.abs(headingFor - sideFt) < latMargin)) continue;
      const oAlt = o.alt ?? 0;
      if (oAlt < lowAlt || oAlt > highAlt) continue;
      const relAlong0 = of.alongFt - af.alongFt;
      const oGs = ktToFtps(o.gsKt ?? o.iasKt ?? 120);
      const relV = oGs - aGs;
      const tStar = Math.abs(relV) > 1 ? Math.max(0, Math.min(12, -relAlong0 / relV)) : 0;
      const minGap = Math.abs(relAlong0 + relV * tStar);
      if (minGap < 2500 || Math.abs(relAlong0) < 2500 || wouldRunDownInLane(a, af, o, of)) return false;
    }
    if (frozen?.length) {
      const aFrozen = frozen.find((f) => f.id === a.id);
      if (aFrozen?.track?.length) {
        for (const q of frozen) {
          if (q.id === a.id || !q.track?.length || isFormationProtectedPair(a, q, ctx.t)) continue;
          const n = Math.min(aFrozen.track.length, q.track.length);
          for (let i = 0; i < n; i++) {
            const qOff = legOffsetsFt(rwy.th, rwy.up, q.track[i]);
            if (Math.abs(qOff.crossFt - sideFt) >= latMargin) continue;
            const aOff = legOffsetsFt(rwy.th, rwy.up, aFrozen.track[i]);
            if (Math.abs(qOff.alongFt - aOff.alongFt) < 2000 && Math.abs(q.track[i].z - aFrozen.track[i].z) < vertMargin) {
              return false;
            }
          }
        }
      }
    }
    return true;
  }

  /**
   * Shared 3-tier approach move-over lane picker (TR-284 D-02, Decision #4 & #5b, the review P3 §3.4):
   *  - Never restarts an already-active FLOWN_ID.MOVE_OVER (returns `{ alreadyActive: true }`).
   *  - Tier 1: +897 ft right toward 29R if clear.
   *  - Tier 2: -897 ft left of 29L (Tower ON only) if clear.
   *  - Tier 3: null -> caller flies a 2,500 ft centreline go-around instead of stacking into an occupied lane.
   * Preserves clean 251 KIAS / >= 2,200 ft (300 ft AGL) for active GULAP flights.
   */
  function pickApproachMoveOverLane(a, frozen = null, limits = null) {
    if (flownOf(a, 'move')?.route?.id === FLOWN_ID.MOVE_OVER) return { alreadyActive: true };
    const gulapClean = isActiveGulapClean(a);
    const levelAltFt = gulapClean
      ? Math.max(THRESHOLD_DATA_ELEV_FT + FORMATION_DEFAULTS.gulapTargetAglFt, Math.min(2500, a.alt ?? 2200))
      : EVADE.moveOverLevelAltFt;
    const holdKias = gulapClean ? FORMATION_DEFAULTS.gulapKias : null;
    const towerOn = setup.proceduresOnly !== true;
    if (isDepartureLaneClear(a, EVADE.moveOverFt, frozen, limits)) {
      return { sideFt: EVADE.moveOverFt, levelAltFt, holdKias, gulapClean };
    }
    if (towerOn && isDepartureLaneClear(a, -EVADE.moveOverFt, frozen, limits)) {
      return { sideFt: -EVADE.moveOverFt, levelAltFt, holdKias, gulapClean };
    }
    return null;
  }

  /**
   * TR-260 Catch B fallback (Case 3): when BOTH +897 ft and -897 ft departure lanes are occupied, smoothly hold
   * current altitude capped >= 300 ft below the upper ship along centerline for ~8 s, then resume normal climb-out.
   */
  function startDepartureLevelHold(a, other, { holdKias: optHoldKias = null, holdSec = 8 } = {}) {
    const rwy = ctx.circuitRunway();
    const pat = ctx.patternFor(a, true);
    if (!rwy || !pat) {
      startLowApproach(a, 0);
      return;
    }
    const wind = ctx.windNow();
    const nomAlt = a.alt - (a.altBiasCurrentFt ?? 0);
    const otherAlt = other ? (other.alt - (other.altBiasCurrentFt ?? 0)) : nomAlt + 400;
    const capAltFt = Math.max(THRESHOLD_DATA_ELEV_FT + 150, Math.min(nomAlt, otherAlt - 300));
    const astra = ctx.isAstraPattern(pat) ? astraFor(pat) : null;
    const perf = perfFor(a.type);
    const climbKias = astra ? astra.numbers.climbKias : CIRCUIT.climbKias;
    const holdKias = optHoldKias !== null ? optHoldKias : Math.max(ctx.nominalKiasOf(a, 110), climbKias);
    // F-05 (TR-284): forward full stateOf(a) rates into makePilot for smooth handoff.
    const from = { ...ctx.stateOf(a), alt: nomAlt, kias: ctx.nominalKiasOf(a, 110) };
    const pilot = makePilot({
      x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg,
      bank: from.bankDeg, climb: from.climbFtps, rollRate: from.rollRateDps, rollAccel: from.rollAccelDps2,
      phase: 'go_around', perf, rollLimits: ROUTINE_ROLL,
    }, wind);
    const centre = lineOf(rwy.th, rwy.up);
    const holdSteps = Math.round(holdSec / PILOT_DT);
    const { s } = pilot;
    pilot.record();
    for (let i = 0; i < holdSteps; i++) {
      const g = gFromBankDeg(s.bank);
      const tasFtps = ktToFtps(pilot.tasKt());
      const maxClimb = Math.max(0, perf?.excessThrustPerWeight ? perf.excessThrustPerWeight(s.ias, s.alt, g) : 0) * tasFtps;
      const rawClimb = (capAltFt - s.alt) / LEVEL_OFF_SEC;
      const climb = Math.max(-5, Math.min(maxClimb, rawClimb));
      const toTarget = (ktToFtps(iasToTasKt(holdKias, s.alt)) - tasFtps) / PILOT_DT;
      const accel = Math.max(Math.min(0, idleDecel(s.ias, s.alt, g, perf)), Math.min(Math.max(0, accelFor(s.ias, s.alt, g, Math.max(0, climb), perf)), toTarget));
      const bank = bankFor(pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT)), s, 30);
      pilot.step(bank, climb, accel);
    }
    const lastPt = pilot.points[pilot.points.length - 1];
    if (!lastPt || Math.hypot(lastPt.x - s.x, lastPt.y - s.y) > 0.5) pilot.record();
    const holdEndFt = routeLengthFt({ points: pilot.points });
    const afterFrom = { x: s.x, y: s.y, alt: s.alt, kias: s.ias, headingDeg: s.hdg, bankDeg: s.bank, climbFtps: s.climb ?? 0, rollRateDps: s.rollRate ?? 0, rollAccelDps2: s.rollAccel ?? 0 };
    const restPoints = astra
      ? buildAstraGoAround(astra.points, afterFrom, wind.windFromDeg, wind.windKt, ctx.astraPerchOf(pat), astra.numbers, 0, { levelAltFt: null, holdKias: null })
      : buildGoAround(pat.points, afterFrom, wind.windFromDeg, wind.windKt, 0, null, null, harvardFor(pat).numbers);
    const points = pilot.points.concat(restPoints.slice(1));
    beginManoeuvre(a, FLOWN_ID.LOW_APPROACH, 'Low approach', points, {
      phase: 'go_around', joinByHeight: true, joinPhases: ['outer_downwind'], sideFt: 0, depHold: true, depHoldEndFt: holdEndFt,
    });
    a.engineFailed = false;
  }

  /** TR-260 Catch B: right (+897 ft) -> left-of-left (-897 ft) -> lower level-hold fallback beneath blind upper ship. */
  function startDepartureMoveOver(a, other, frozen, limits) {
    const rwy = ctx.circuitRunway();
    const af = rwy ? legOffsetsFt(rwy.th, rwy.up, a) : { alongFt: 0 };
    const holdUntil = Math.max((rwy?.len ?? 8343) + 3000, af.alongFt + 4500);
    if (isDepartureLaneClear(a, EVADE.moveOverFt, frozen, limits)) {
      startMoveOver(a, EVADE.moveOverFt, { levelAltFt: null, holdKias: false, holdOffsetUntilAlongFt: holdUntil, preservePhase: true });
      groupOf(a, 'spacing').holdOffsetUntilAlongFt = holdUntil;
      return;
    }
    if (isDepartureLaneClear(a, -EVADE.moveOverFt, frozen, limits)) {
      startMoveOver(a, -EVADE.moveOverFt, { levelAltFt: null, holdKias: false, holdOffsetUntilAlongFt: holdUntil, preservePhase: true });
      groupOf(a, 'spacing').holdOffsetUntilAlongFt = holdUntil;
      return;
    }
    startDepartureLevelHold(a, other);
  }

  /**
   * A fly-through from initial / break (BUG-01, 
   * the owner's ruling): dedicated FLY_THROUGH_FLOWN manoeuvre for both CT-156 and CT-102B, holding pattern height
   * (never descending onto the 2,500 ft climb-out ramp) straight to the departure end, turning 90° left immediately
   * onto crosswind, and joining the pattern settled on outer_downwind.
   */
  function startFlyThrough(a, { towerOrdered = false, trafficLoc = null, skipRadio = false } = {}) {
    const pat = ctx.patternFor(a, true);
    if (!pat) return;
    ctx.purgeQueuedExchangesFor(a.id);
    const wind = ctx.windNow();
    const from = ctx.stateOf(a);
    const astra = ctx.isAstraPattern(pat) ? astraFor(pat) : null;
    const points = astra
      ? buildAstraFlyThrough(astra.points, from, wind.windFromDeg, wind.windKt, astra.numbers)
      : buildFlyThrough(pat.points, from, wind.windFromDeg, wind.windKt, harvardFor(pat).numbers);
    beginManoeuvre(a, FLOWN_ID.FLY_THROUGH, 'Fly-through', points, { phase: 'go_around', joinByHeight: true, joinPhases: ['outer_downwind'] });
    a.engineFailed = false;
    if (a.landing?.intentLocked) delete a.landing.intentLocked;
    if (a.random) {
      a.random.final = false;
      a.random.lowApproach = false;
    }
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(a);
      if (!skipRadio) {
        const isFormationLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
        ctx.emitAnnexJExchange(formatFlyThroughExchange({
          id: isFormationLead ? `${a.id} flight` : a.id,
          towerOrdered,
          trafficLoc: trafficLoc ?? 'traffic in the break',
          proceduresOnly: setup.proceduresOnly === true,
        }), a);
      }
    }
  }

  /** Which way is away from Pattern 1 for an aircraft: 'right' when the pattern's middle is on its left, else 'left'. */
  function awayFromPattern(a) {
    const pat = ctx.routeById('PAT1') ?? setup.routes.find((r) => r.kind === 'pattern');
    if (!pat?.points?.length || !Number.isFinite(a.x)) return null;
    const cx = pat.points.reduce((t, p) => t + p.x, 0) / pat.points.length, cy = pat.points.reduce((t, p) => t + p.y, 0) / pat.points.length;
    const h = (a.headingDeg ?? 0) * Math.PI / 180;
    // Cross product of the heading (x east, y north) with the line to the middle: positive means the middle is on the left.
    const cross = Math.sin(h) * (cy - a.y) - Math.cos(h) * (cx - a.x);
    return cross > 0 ? 'right' : 'left';
  }

  /** A straight-in: an entry or split that ends on the runway rather than merging into the pattern (excludes high-speed ENT_GULAP, TR-271). */
  const isStraightIn = (r) => Boolean(r) && r.id !== 'ENT_GULAP' && (r.kind === 'entry' || r.kind === 'split') && !(+r.mergeIndex > 0) && r.points?.length >= 2;

  /**
   * The breakout from where the aircraft is (TR-R34; breakout.js flies it once, then the path follower):
   * the button and the deconfliction. A straight-in rejoins as a straight-in, anyone else on the overhead
   * entry's line into the Entry Gate (the owner's card, Q7); at the end it joins that route (goAroundEnded).
   */
  function startBreakout(a, toAvoidCollision = false) {
    ctx.purgeQueuedExchangesFor(a.id);
    // A type with its own pattern (the Grob) breaks out by the same procedure with its own numbers and rejoins its own
    // lap (TR-182; map ticket 23): startAstraBreakout. Everything below is the CT-156's, unchanged (TR-R37).
    if (!ctx.fliesPattern1(a)) { startAstraBreakout(a, toAvoidCollision); return; }
    // BUG-22: preserve SI rejoin target if breaking out while descending on STRAIGHT_IN_FLOWN (TR-50 Q7).
    const activeMove = flownOf(a, 'move');
    const siTarget = activeMove?.route?.id === FLOWN_ID.STRAIGHT_IN ? ctx.routeById(activeMove.joinId) : null;
    const from = isStraightIn(siTarget) ? siTarget : ctx.routeOf(a);
    // With no ENT1 in the setup it flies ENT1's line all the same and then joins Pattern 1 where it is nearest.
    const joinTo = isStraightIn(from) ? from : ctx.routeById('ENT1');
    const rejoin = joinTo ?? ENT1_ROUTE;
    const leg = rejoin === from ? 0 : gateLegOf(rejoin);
    // A breakout needed so as not to collide (the deconfliction's last-moment, skill layer) may bank up to 80° (the owner's ruling); otherwise, and for the button, the closed-pattern bank.
    const bankDeg = toAvoidCollision ? BREAKOUT_TRAFFIC_BANK_DEG : ctx.closedBankOf(a);
    // Off any rejoin line (entry route or returning breakout in phase 'rejoin'), turn away from the pattern (the owner's ruling & TR-242).
    const onRejoinLine = a.phase === 'rejoin' || (!activeMove && from && (from.kind === 'entry' || from.kind === 'split'));
    const turnDir = onRejoinLine ? awayFromPattern(a) : null;
    const staggerSlot = breakoutStaggerSlotFor(a); // RULE-03: ~1 NM south / +1 NM rejoin stagger per active same-fleet breakout
    const pat = ctx.routeById('PAT1');
    const hBreakoutAltFt = pat && isHarvardRoute(pat)
      ? (harvardFor(pat).numbers.breakoutAltFt ?? BREAKOUT_NUMBERS.altFt)
      : BREAKOUT_NUMBERS.altFt;
    const breakoutNumbers = (staggerSlot > 0 || hBreakoutAltFt !== BREAKOUT_NUMBERS.altFt)
      ? { ...(staggerSlot > 0 ? { staggerSlot } : {}), ...(hBreakoutAltFt !== BREAKOUT_NUMBERS.altFt ? { altFt: hBreakoutAltFt } : {}) }
      : undefined;
    const points = buildBreakout(ctx.stateOf(a), ctx.windNow(), rejoin, leg, bankDeg, turnDir, breakoutNumbers);
    beginManoeuvre(a, FLOWN_ID.BREAKOUT, 'Breakout', points, { then: joinTo ? 'join' : null, joinId: joinTo?.id ?? null, phase: 'breakout', staggerSlot });
    delete a.rejoinRouteId;
    if (a.landing?.intentLocked) delete a.landing.intentLocked;
    if (a.random) {
      a.random.final = false;
      a.random.lowApproach = false;
    }
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(a);
      const isFormationLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
      ctx.emitAnnexJExchange(formatBreakoutExchange({ id: isFormationLead ? `${a.id} flight` : a.id, proceduresOnly: setup.proceduresOnly === true }), a);
    }
  }

  /**
   * A breakout the sim's own rules start (TR-185's "someone has to break out"; map ticket 26): the deconfliction's
   * breakout, the extension limit's (TR-181: no room to extend), and the one that ends a flinch or a climb ahead. Flown
   * exactly as startBreakout flies it; it is counted only here, so the card's Breakout button (sim.command) never is. A
   * Grob with no lap to rejoin goes around instead (startAstraBreakout), and that is not counted as a breakout.
   */
  function breakoutByRule(a, toAvoidCollision = false) {
    startBreakout(a, toAvoidCollision);
    if (flownOf(a, 'move')?.route?.id === 'BREAKOUT_FLOWN') ctx.tally.breakouts++;
  }

  /**
   * The CT-156's way back to its initial and the initial itself: Pattern 1's square leg, 45 and initial (its points 6 to
   * 7, 7 to 8 and 8 to 9, "Downwind", "45° leg", "Final Entry", "Break"), the lines the Grob's starting design flies 500 ft
   * below (TR-176), as [{ a, b }]; null with no Pattern 1 in the setup. The initial is in the list because the 45 rolls
   * out onto it: a Grob told to break out at the end of its 45 is 1,500 ft clear of the 45's end within seconds while
   * still beside the CT-156's initial (the review checkpoint of 6f0dc927: a climb through 3,350 ft 150 to 280 ft from a
   * CT-156 on initial).
   */
  function wayBackOfPattern1() {
    const p = ctx.routeById('PAT1')?.points;
    if (!p?.[6] || !p[7] || !p[8] || !p[9]) return null;
    return [{ a: p[6], b: p[7] }, { a: p[7], b: p[8] }, { a: p[8], b: p[9] }];
  }

  /** Pattern 1's outer downwind and square-leg corner (points 4 -> 5 -> 6 -> 7) for Grob outer_downwind breakout holdLevel (D-04). */
  function outerDownwindOfPattern1() {
    const p = ctx.routeById('PAT1')?.points;
    if (!p?.[4] || !p[5] || !p[6] || !p[7]) return null;
    return [{ a: p[4], b: p[5] }, { a: p[5], b: p[6] }, { a: p[6], b: p[7] }];
  }

  /**
   * Pattern 1's inner circuit lines (initial, inner downwind, and 4 segments along Pattern 1's actual curved Perch-to-Window
   * final_turn arc) used by Grob TR-193 (1) holdLevel (BUG-24, RULE-05 baseline, Stage 0.5 holdLevel fix): keeps a Grob
   * breaking out from circuit downwind/final_turn/EXTEND_FLOWN/break/initial/low runway pass level at or below 3,000 ft
   * until 1,500 ft laterally clear of Pattern 1's inner circuit before climbing to 4,000 ft.
   */
  function innerCircuitOfPattern1() {
    const pat = ctx.routeById('PAT1');
    const p = pat?.points;
    if (!p?.[8] || !p[9] || !p[10] || !p[11] || !p[12]) return null;
    const opt = ctx.routeOptions();
    const dw = ctx.innerDownwind(pat) ?? { rollout: p[10], perch: p[11] };
    const lines = [{ a: p[8], b: p[9] }, { a: dw.rollout, b: dw.perch }];
    const dPerch = pointDistFt(pat, 11, opt);
    const dWin = pointDistFt(pat, 12, opt);
    if (Number.isFinite(dPerch) && Number.isFinite(dWin) && dWin > dPerch + 100) {
      const segs = 4;
      let prev = posOnRoute(pat, dPerch, opt);
      for (let i = 1; i <= segs; i++) {
        const cur = posOnRoute(pat, dPerch + (dWin - dPerch) * (i / segs), opt);
        lines.push({ a: prev, b: cur });
        prev = cur;
      }
    } else {
      lines.push({ a: dw.perch, b: p[12] });
    }
    return lines;
  }

  /**
   * The Grob's breakout (TR-182, "Grob breakouts work just like Harvard breakouts"; spec 4.19 item 11; map ticket 23): the
   * CT-156's own procedure flown from where it is (breakout.js buildBreakout: near the runway the climb straight ahead to
   * 2,500 ft past the departure end first; the climbing turn toward the breakout point 2 NM south, up to 4,000 ft, in the
   * outer breakout area, AIF 26-02 Amdt 2 para 3i, TR-193 below; then the rejoin), with the
   * Grob's own numbers from its design (astra-design.js): its climb speed (climbKias, 100 KIAS, est.), its performance
   * set's climb and stall line (est.), and its pattern height and speed (patternAltFt and patternDownwindKias, 3,000 ft
   * and 180 KIAS). It rejoins on the OHB rejoin line, ENT1's leg into the Entry Gate (breakout.js ENT1_ROUTE), 2 NM
   * before the gate at 3,000 ft and 180 KIAS, holds the line on past the gate to where its own lap rolls out of its 90
   * onto the square leg, which lies on that line (TR-176; astra-circuit.js squareLegJoinOf), and joins its lap there
   * (goAroundEnded, 'join'): the 45, its initial, the break and the landing follow. A design whose square leg is moved
   * (TR-188) moves the line along the runway with it, so the rejoin still leads onto its own square leg; the starting
   * design's is ENT1's line exactly. With no lap built (a route with only the inner pattern's points, or one drawn, not
   * flown) it goes around in its own pattern instead, as before ticket 23.
   * TR-193 (the owner, from the ticket 23 checks): it levels at 4,000 ft (astra-design.js ASTRA_BREAKOUT_ALT_FT), 500 ft
   * under the CT-156's breakout, aiming at the same breakout point; and told to break out on its way-back legs (the
   * square leg and the 45, its route points 10 and 11, 500 ft under the CT-156's same track, TR-176) OR on its inner
   * circuit (downwind, final_turn, EXTEND_FLOWN, break, initial, low runway pass: BUG-24 / Stage 0.5) it turns away as
   * before but holds its level height until 1,500 ft sideways clear of Pattern 1's track above (DEFAULT_STACKED_LIMITS, TR-192), then climbs.
   */
  function startAstraBreakout(a, toAvoidCollision) {
    const pat = ctx.patternFor(a);
    const activeMove = flownOf(a, 'move');
    // BUG-22: preserve SI rejoin target if breaking out while descending on STRAIGHT_IN_FLOWN (TR-50 Q7).
    const siTarget = activeMove?.route?.id === FLOWN_ID.STRAIGHT_IN ? ctx.routeById(activeMove.joinId) : null;
    const siRoute = isStraightIn(siTarget) ? siTarget : (isStraightIn(ctx.routeOf(a)) ? ctx.routeOf(a) : null);
    // From its straight-in it comes back the way a CT-156 does from its own (startBreakout: the straight-in's first leg),
    // at its own heights and speeds (map ticket 24; the review reviewer's ticket 23 checkpoint).
    if (siRoute && ctx.isAstraPattern(pat)) { startAstraStraightInBreakout(a, siRoute, astraFor(pat).numbers, toAvoidCollision); return; }
    const join = squareLegJoinOf(ctx.astraOuterOf(pat)?.track);
    const k = pat ? astraFor(pat).numbers : null;
    const square = k?.wayBack?.square;
    if (!join || !square) { startGoAround(a); return; }
    const leg = gateLegOf(ENT1_ROUTE);
    const mid = ENT1_ROUTE.points[leg], gate = ENT1_ROUTE.points[leg + 1];
    // The starting design's square leg starts at the Entry Gate (Pattern 1's "Downwind" point), so this moves nothing.
    const dx = square.a.x - gate.x, dy = square.a.y - gate.y;
    const on = (p) => ({ label: p.label, x: p.x + dx, y: p.y + dy, alt: k.patternAltFt, kt: k.outerKias, phase: p.phase, tag: p.tag });
    const line = { id: 'ASTRA_REJOIN', kind: 'entry', points: [on(mid), on(gate)] };
    const holdToAlongFt = legOffsetsFt(line.points[0], line.points[1], join).alongFt;
    const bankDeg = toAvoidCollision ? BREAKOUT_TRAFFIC_BANK_DEG : ctx.closedBankOf(a);
    const staggerSlot = breakoutStaggerSlotFor(a); // RULE-03 lateral/rejoin stagger
    const numbers = {
      altFt: k.breakoutAltFt, climbKias: k.climbKias, patternKias: k.outerKias, perf: k.perf,
      rejoin: { kias: k.outerKias, holdToAlongFt }, staggerSlot,
    };
    const from = ctx.routeOf(a);
    const onRejoinLine = a.phase === 'rejoin' || (!activeMove && from && (from.kind === 'entry' || from.kind === 'split'));
    const turnDir = onRejoinLine ? awayFromPattern(a) : null;
    const onWayBack = !a.flown && a.routeId === pat.id && [ASTRA_POINT.ninetyToInitial, ASTRA_POINT.fortyFiveToInitial].includes(ctx.whereIs(a).seg);
    const onOuterDownwind = !a.flown && a.routeId === pat.id && a.phase === 'outer_downwind';
    const moveId = activeMove?.route?.id;
    const pat1Route = ctx.routeById('PAT1');
    const pat1AltFt = pat1Route && isHarvardRoute(pat1Route) ? harvardFor(pat1Route).values.patternAltFt : PATTERN_ALT_FT;
    const onRunwayPassLow = (moveId === FLOWN_ID.LOW_APPROACH || moveId === FLOWN_ID.MOVE_OVER || moveId === FLOWN_ID.GO_AROUND)
      && ctx.stateOf(a).alt < pat1AltFt;
    const onInnerCircuit = moveId === FLOWN_ID.EXTEND || moveId === FLOWN_ID.ASTRA_OVERHEAD
      || moveId === FLOWN_ID.BREAK_LATER || moveId === FLOWN_ID.MOVE_OVER_BREAK
      || onRunwayPassLow
      || (!a.flown && a.routeId === pat.id && (a.phase === 'initial' || a.phase === 'break' || a.phase === 'downwind' || a.phase === 'final_turn'));
    const holdLines = k.patternAltFt < pat1AltFt
      ? (onWayBack ? wayBackOfPattern1() : (onOuterDownwind ? outerDownwindOfPattern1() : (onInnerCircuit ? innerCircuitOfPattern1() : null)))
      : null;
    if (holdLines) {
      const holdAltFt = (onWayBack || onOuterDownwind) ? k.patternAltFt : Math.min(k.patternAltFt, Math.max(2500, ctx.stateOf(a).alt));
      numbers.holdLevel = { altFt: holdAltFt, clearFt: DEFAULT_STACKED_LIMITS.latFt, lines: holdLines };
    }
    const points = buildBreakout(ctx.stateOf(a), ctx.windNow(), line, 0, bankDeg, turnDir, numbers);
    beginManoeuvre(a, FLOWN_ID.BREAKOUT, 'Breakout', points, { then: 'join', joinId: pat.id, phase: 'breakout', staggerSlot, holdLevel: numbers.holdLevel ?? null });
    delete a.rejoinRouteId;
    if (a.landing?.intentLocked) delete a.landing.intentLocked;
    if (a.random) {
      a.random.final = false;
      a.random.lowApproach = false;
    }
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(a);
      const isFormationLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
      ctx.emitAnnexJExchange(formatBreakoutExchange({ id: isFormationLead ? `${a.id} flight` : a.id, proceduresOnly: setup.proceduresOnly === true }), a);
    }
  }

  /**
   * The Grob's breakout from its straight-in (map ticket 24): the CT-156's procedure as startAstraBreakout flies it (its
   * climb, up to 4,000 ft, TR-193), rejoining as a CT-156 on a straight-in does, on the straight-in's own first leg (the
   * SI rejoin line, "Entry Start" to "Entry Mid", which carries on as its base leg; the owner's card, Q7), but at the Grob's
   * own height and speed there (its straight-in height, 2,700 ft, and its pattern speed, 180 KIAS), held to its base
   * ("Entry Mid"); then it joins its straight-in route on base (goAroundEnded 'join', with its own speeds) and lands.
   */
  function startAstraStraightInBreakout(a, si, k, toAvoidCollision) {
    const at = (label, i) => si.points.find((p) => p?.label === label) ?? si.points[i];
    const p0 = at('Entry Start', 0), p1 = at('Entry Mid', 1);
    const on = (p) => ({ label: p.label, x: p.x, y: p.y, alt: k.straightIn.altFt, kt: k.outerKias, phase: p.phase, tag: p.tag });
    const line = { id: 'ASTRA_SI_REJOIN', kind: 'entry', points: [on(p0), on(p1)] };
    const bankDeg = toAvoidCollision ? BREAKOUT_TRAFFIC_BANK_DEG : ctx.closedBankOf(a);
    const staggerSlot = breakoutStaggerSlotFor(a); // RULE-03 lateral/rejoin stagger
    const numbers = {
      altFt: k.breakoutAltFt, climbKias: k.climbKias, patternKias: k.outerKias, perf: k.perf,
      rejoin: { kias: k.outerKias, holdToAlongFt: Math.hypot(p1.x - p0.x, p1.y - p0.y) }, staggerSlot,
    };
    // TR-284 D-04: hold level beneath PAT1's way-back and inner circuit until 1,500 ft clear before climbing to breakout alt.
    const pat1Route = ctx.routeById('PAT1');
    const pat1AltFt = pat1Route && isHarvardRoute(pat1Route) ? harvardFor(pat1Route).values.patternAltFt : PATTERN_ALT_FT;
    if (k.patternAltFt < pat1AltFt) {
      const holdLines = [...(wayBackOfPattern1() ?? []), ...(innerCircuitOfPattern1() ?? [])];
      if (holdLines.length) {
        const holdAltFt = Math.min(k.patternAltFt, Math.max(2500, ctx.stateOf(a).alt));
        numbers.holdLevel = { altFt: holdAltFt, clearFt: DEFAULT_STACKED_LIMITS.latFt, lines: holdLines };
      }
    }
    const turnDir = awayFromPattern(a);
    const points = buildBreakout(ctx.stateOf(a), ctx.windNow(), line, 0, bankDeg, turnDir, numbers);
    beginManoeuvre(a, FLOWN_ID.BREAKOUT, 'Breakout', points, { then: 'join', joinId: si.id, phase: 'breakout', staggerSlot, holdLevel: numbers.holdLevel ?? null });
    delete a.rejoinRouteId;
    if (a.landing?.intentLocked) delete a.landing.intentLocked;
    if (a.random) {
      a.random.final = false;
      a.random.lowApproach = false;
    }
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(a);
      const isFormationLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
      ctx.emitAnnexJExchange(formatBreakoutExchange({ id: isFormationLead ? `${a.id} flight` : a.id, proceduresOnly: setup.proceduresOnly === true }), a);
    }
  }

  /**
   * TR-242 (the owner's ruling; Option A): PFL-style event-driven re-plan off the old rail inside the breakout area
   * and rejoin lines. Discards the old breakout rail (zero elastic `sideStep` snap-back), smoothly alters heading clear
   * (`alterRightDeg`, held for `holdClearSec`), and builds a fresh `flyRejoin` curve from the new open-sky position.
   */
  function replanBreakoutOoda(a, other, { alterRightDeg = BREAKOUT_OODA.alterRightDeg, holdClearSec = BREAKOUT_OODA.holdClearSec, rule = 'CAR 602.19: right of way', layer = 'rules', tagMove = 'breakout_row' } = {}) {
    if (!a || !a.active || a.landed || !Number.isFinite(a.x) || !Number.isFinite(a.y)) return;
    const activeMove = flownOf(a, 'move');
    const wasRejoin = a.phase === 'rejoin';
    const curSlot = activeMove?.staggerSlot ?? breakoutStaggerSlotFor(a);
    const nextSlot = wasRejoin ? 0 : Math.min(3, curSlot + 1);
    const bankDeg = layer === 'skill' ? Math.min(60, BREAKOUT_TRAFFIC_BANK_DEG) : ctx.closedBankOf(a);
    const fromState = ctx.stateOf(a);
    const wind = ctx.windNow();
    const initialPhase = wasRejoin ? 'rejoin' : 'breakout';
    const alterHoldSec = wasRejoin ? Math.min(holdClearSec, 8) : holdClearSec;

    let points = null;
    let joinId = null;
    if (ctx.fliesPattern1(a)) {
      const siJoinId = activeMove?.joinId === 'ENT2' ? 'ENT2' : (isStraightIn(ctx.routeOf(a)) ? ctx.routeOf(a).id : null);
      const joinTo = siJoinId ? ctx.routeById(siJoinId) : ctx.routeById('ENT1');
      const rejoin = joinTo ?? ENT1_ROUTE;
      const leg = rejoin === ctx.routeById(siJoinId) ? 0 : gateLegOf(rejoin);
      const hPat = ctx.routeById('PAT1');
      const hVals = hPat && isHarvardRoute(hPat) ? harvardFor(hPat).values : null;
      const hBoAlt = hVals?.breakoutAltFt ?? BREAKOUT_NUMBERS.altFt;
      const patAltFt = hVals?.patternAltFt ?? PATTERN_ALT_FT;
      const altFt = (wasRejoin && fromState.alt < hBoAlt - 200)
        ? Math.min(hBoAlt, Math.max(patAltFt, fromState.alt))
        : hBoAlt;
      points = buildBreakout(fromState, wind, rejoin, leg, bankDeg, null, {
        altFt,
        staggerSlot: nextSlot,
        alterHeadingDeg: alterRightDeg,
        holdAlterSec: alterHoldSec,
        initialPhase,
        ...(wasRejoin ? { rejoin: { interceptAhead: true } } : {}),
      });
      joinId = joinTo?.id ?? null;
    } else {
      const pat = ctx.patternFor(a);
      const k = pat ? astraFor(pat).numbers : null;
      if (!pat || !k) return;
      const activeJoin = activeMove?.joinId ? ctx.routeById(activeMove.joinId) : null;
      const siRoute = isStraightIn(activeJoin) ? activeJoin : (isStraightIn(ctx.routeOf(a)) ? ctx.routeOf(a) : null);
      const altFt = (wasRejoin && fromState.alt < k.breakoutAltFt - 200)
        ? Math.min(k.breakoutAltFt, Math.max(siRoute ? k.straightIn.altFt : k.patternAltFt, fromState.alt))
        : k.breakoutAltFt;
      const holdLevel = activeMove?.holdLevel ?? undefined;
      if (siRoute && ctx.isAstraPattern(pat)) {
        const at = (label, i) => siRoute.points.find((p) => p?.label === label) ?? siRoute.points[i];
        const p0 = at('Entry Start', 0), p1 = at('Entry Mid', 1);
        const on = (p) => ({ label: p.label, x: p.x, y: p.y, alt: k.straightIn.altFt, kt: k.outerKias, phase: p.phase, tag: p.tag });
        const line = { id: 'ASTRA_SI_REJOIN', kind: 'entry', points: [on(p0), on(p1)] };
        points = buildBreakout(fromState, wind, line, 0, bankDeg, null, {
          altFt, climbKias: k.climbKias, patternKias: k.outerKias, perf: k.perf, holdLevel,
          rejoin: { kias: k.outerKias, holdToAlongFt: Math.hypot(p1.x - p0.x, p1.y - p0.y), ...(wasRejoin ? { interceptAhead: true } : {}) },
          staggerSlot: nextSlot, alterHeadingDeg: alterRightDeg, holdAlterSec: alterHoldSec, initialPhase,
        });
        joinId = siRoute.id;
      } else {
        const join = squareLegJoinOf(ctx.astraOuterOf(pat)?.track);
        const square = k?.wayBack?.square;
        if (!join || !square) return;
        const leg = gateLegOf(ENT1_ROUTE);
        const mid = ENT1_ROUTE.points[leg], gate = ENT1_ROUTE.points[leg + 1];
        const dx = square.a.x - gate.x, dy = square.a.y - gate.y;
        const on = (p) => ({ label: p.label, x: p.x + dx, y: p.y + dy, alt: k.patternAltFt, kt: k.outerKias, phase: p.phase, tag: p.tag });
        const line = { id: 'ASTRA_REJOIN', kind: 'entry', points: [on(mid), on(gate)] };
        const holdToAlongFt = legOffsetsFt(line.points[0], line.points[1], join).alongFt;
        points = buildBreakout(fromState, wind, line, 0, bankDeg, null, {
          altFt, climbKias: k.climbKias, patternKias: k.outerKias, perf: k.perf, holdLevel,
          rejoin: { kias: k.outerKias, holdToAlongFt, ...(wasRejoin ? { interceptAhead: true } : {}) },
          staggerSlot: nextSlot, alterHeadingDeg: alterRightDeg, holdAlterSec: alterHoldSec, initialPhase,
        });
        joinId = pat.id;
      }
    }
    if (!points?.length) return;
    beginManoeuvre(a, FLOWN_ID.BREAKOUT, 'Breakout', points, {
      then: joinId ? 'join' : null,
      joinId,
      phase: initialPhase,
      staggerSlot: nextSlot,
      holdLevel: activeMove?.holdLevel ?? null,
    });
    groupOf(a, 'spacing').oodaReplanUntilT = ctx.t + BREAKOUT_OODA.replanCooldownSec;
    ctx.setDeconflictTag(a, { move: tagMove, layer, rule, with: other?.id ?? null, untilT: ctx.t + 14 });
  }

  /**
   * A short move flown from where the aircraft is (evade.js), followed by the path follower like the go-around.
   * `then` says what follows at its end: 'breakout', or 'join' onto the route `joinId`.
   */
  function startFlown(a, points, id, name, then, joinId = null) {
    beginManoeuvre(a, id, name, points, { then, joinId });
  }

  /**
   * The deconfliction's last-moment moves, worked out from where the other aircraft is now: the flinch (up
   * if this one is above, or level with it and first by callsign; else a bank away from it) and a PFL's bank
   * away (the owner's card, Q3; design section 2.5). Nose-on head-on, both go right; same-direction collinear
   * overtake splits opposite (lead LEFT, trail RIGHT, BUG-23) so aircraft never bank right in lockstep.
   */
  function awayFrom(a, other) {
    const aTrack = a.trackDeg ?? a.headingDeg ?? 0;
    const rel = wrapDeg180(compassDegFromVector(other.x - a.x, other.y - a.y) - aTrack);
    if (Math.abs(rel) < 3) return 1; // other straight ahead (head-on or trail behind lead): go right
    if (Math.abs(rel) > 177) {
      const otherTrack = other.trackDeg ?? other.headingDeg ?? aTrack;
      if (Math.abs(wrapDeg180(aTrack - otherTrack)) < 90) return -1; // same-direction lead: split left vs trail right (BUG-23)
      return 1;
    }
    return rel > 0 ? -1 : 1;
  }

  function startFlinch(a, other) {
    const dz = a.alt - other.alt;
    const mode = dz > 0 || (dz === 0 && a.id < other.id) ? 'climb' : 'bank';
    const p1 = ctx.fliesPattern1(a);
    const pat = ctx.patternFor(a);
    const climbKias = p1 ? CIRCUIT.climbKias : (pat && ctx.isAstraPattern(pat) ? astraFor(pat).numbers.climbKias : 100);
    startFlown(a, buildFlinch(ctx.stateOf(a), ctx.windNow(), { mode, side: awayFrom(a, other), perf: perfFor(a.type), climbKias }), FLOWN_ID.FLINCH, 'Flinch', 'breakout');
  }

  function startBankAway(a, other) {
    // TR-242 (the owner's ruling; Option A): never attach an elastic rubber-band `sideStep` onto a breakout aircraft;
    // re-plan off the old rail (turn away, hold clear, fresh rejoin) so two breakout ships never spring back into each other.
    if (flownOf(a, 'move')?.route?.id === FLOWN_ID.BREAKOUT) {
      replanBreakoutOoda(a, other, {
        alterRightDeg: 40 * awayFrom(a, other),
        holdClearSec: 14,
        rule: 'evasive turn away in breakout area',
        layer: 'skill',
        tagMove: 'bank_away',
      });
      return;
    }
    const dirDeg = (a.trackDeg ?? a.headingDeg ?? 0) + 90 * awayFrom(a, other);
    // RULE-02 (the owner's ruling) & TR-260 Catch C: gliding PFLs keep gentle 12 s / 20 s ramp;
    // powered circuit legs hold smoothly off the rail until return corridor is clear (maxHoldSec 14 s est.).
    const gliding = Boolean(flownOf(a, 'pfl') || a.engineFailed);
    if (gliding) {
      startSideStep(a, dirDeg, EVADE.flinchFt, EVADE.bankAwayOutSec, EVADE.bankAwayBackSec);
    } else {
      startSideStep(a, dirDeg, EVADE.flinchFt, EVADE.poweredBankAwayOutSec, EVADE.poweredBankAwayBackSec, {
        holdUntilClear: true,
        maxHoldSec: 14,
      });
    }
  }

  /**
   * A Grob on its initial that a CT-156 perches on moves over between the runways and breaks from there (the co-author's ruling, issue log G-54, the owner told; TR-209; RULE-01: EVADE.moveOverFt = ~897 ft measured half-gap between 29L & 29R).
   * Returns false when not settled on initial, and the caller issues a fly-through (BUG-01).
   */
  function startAstraMoveOverBreak(a) {
    if (ctx.fliesPattern1(a) || !Number.isFinite(a.x) || !Number.isFinite(a.y)) return false;
    const fp = ctx.patternFor(a);
    const built = ctx.astraOuterOf(fp);
    if (!built?.perch || !Number.isFinite(built.breakAlongFt)) return false;
    const th = fp.points[ASTRA_POINT.threshold], dep = fp.points[ASTRA_POINT.departureEnd];
    const rwyTrack = compassDegFromVector(dep.x - th.x, dep.y - th.y);
    const here = legOffsetsFt(th, dep, a);
    if (Math.abs(here.crossFt) > 300 || Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack)) > 15) return false;
    if (here.alongFt > built.breakAlongFt - 200) return false;
    const astra = astraFor(fp);
    const wind = ctx.windNow();
    const points = buildAstraLaterBreak(astra.points, ctx.stateOf(a), wind.windFromDeg, wind.windKt, built.perch, built.breakAlongFt, built.numbers ?? astra.numbers, built.downwindJoin?.alongFt ?? Infinity, EVADE.moveOverFt);
    if (!points.some((q) => q.tag === 'break_rollout')) return false;
    beginManoeuvre(a, FLOWN_ID.MOVE_OVER_BREAK, 'Move over and break', points, { then: 'join', joinId: fp.id, phase: 'initial' });
    return true;
  }

  /**
   * Randomize behaviour (Traffic spec 4.13; the owner's ruling): every 0.5 s, an aircraft at one of the
   * three points rolls once (randomize.js): on the upwind from the departure end to 3/4 mile past it, abeam the
   * departure end on the outer downwind, and about a mile out on final. Each roll is seeded by the run's seed, the
   * callsign and its count, and the flags are plain fields on the aircraft, so a rewind replays the same choices.
   */
  function randomizeTick() {
    const pat = ctx.routeById('PAT1');
    const rwy = ctx.circuitRunway();
    if (!pat || !rwy) return;
    const th = rwy.th, ux = (rwy.up.x - th.x) / rwy.len, uy = (rwy.up.y - th.y) / rwy.len;
    const rwyTrack = compassDegFromVector(ux, uy);
    const baseOdds = oddsFor(setup.randomizeSharePct);
    const odds = setup.randomizeOdds ? { ...baseOdds, ...setup.randomizeOdds } : baseOdds;
    const roll = (a, table) => { const rnd = groupOf(a, 'random'); return pick(table, rollFor(ctx.seed, a.id, rnd.count = (rnd.count ?? 0) + 1)); };
    // WFO S2 art 403 para 1d (BUG-14, RULE-06): never launch a second simultaneous PFL / High-Key climb while one is active.
    const anyPflActive = () => ctx.aircraft.some((o) => o.active && !o.landed && ctx.t >= o.startsAt && (flownOf(o, 'pfl') || flownOf(o, 'high_key') || o.engineFailed || o.landing?.pendingClosedToHighKey));
    for (const a of ctx.aircraft) {
      if (!a.active || a.landed || a.taxi || a.ground || ctx.t < a.startsAt || !Number.isFinite(a.x) || !Number.isFinite(a.y) || a.formation?.coupled || a.formation?.role === 'wing' || a.formation?.phase === 'rejoining' || a.formation?.phase === 'station_change' || ctx.isFreeFlyingFormPhys(a)) continue;
      if (flownOf(a, 'pfl') || flownOf(a, 'high_key') || a.engineFailed || a.spacing?.deconflict) continue;
      const { alongFt: along, acrossFt: across } = runwayFrameFt(a.x, a.y, th, ux, uy);
      const off = Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack));
      const route = ctx.routeOf(a);
      // A low approach chosen on final levels at 2,100 ft over the runway (Q1, the owner's ruling).
      if (a.random?.lowApproach && !flownOf(a, 'move')) {
        if (along > -RANDOM.lowApproachFt && off < 30) { a.random.lowApproach = false; startLowApproach(a, 0); }
        continue;
      }
      if (flownOf(a, 'move')) continue;
      if (!ctx.fliesPattern1(a)) {
        if (odds.grobFinal) {
          const gPat = ctx.patternFor(a);
          const gOnFinal = (gPat && route?.id === gPat.id && a.phase === 'final') || (isStraightIn(route) && linedUp(across, off, { maxAcrossFt: 2000, maxOffDeg: 30 }));
          if (gOnFinal && !a.random?.final && !a.landing?.pendingClosed && !a.landing?.intentLocked && along < 0 && -along <= RANDOM.finalRollFt) {
            Object.assign(groupOf(a, 'random'), { final: true, downwind: false });
            const choice = roll(a, odds.grobFinal);
            if (choice === 'low_approach') { a.random.lowApproach = true; a.intent = 'touch_and_go'; }
            else a.intent = choice;
            continue;
          }
          if ((a.phase === 'climb' || a.phase === 'crosswind' || a.phase === 'outer_downwind') && a.random?.final) a.random.final = false;
        }
        if ((a.phase === 'climb' || a.phase === 'go_around' || a.phase === 'crosswind') && a.random?.downwind) a.random.downwind = false;
        if (a.random?.downwind || onSiPattern(a) || !astraDescentDue(a)) continue;
        groupOf(a, 'random').downwind = true;
        if (roll(a, odds.grobDownwind ?? odds.downwind) === 'straight_in') startAstraStraightIn(a);
        continue;
      }
      // On final, about a mile out: touch-and-go, full stop or low approach.
      const onFinal = (route?.id === pat.id && a.phase === 'final') || (isStraightIn(route) && linedUp(across, off, { maxAcrossFt: 2000, maxOffDeg: 30 }));
      if (onFinal && !a.random?.final && !a.landing?.pendingClosed && !a.landing?.intentLocked && along < 0 && -along <= RANDOM.finalRollFt) {
        Object.assign(groupOf(a, 'random'), { final: true, upwind: false, downwind: false });
        const choice = roll(a, odds.final);
        if (choice === 'low_approach') { a.random.lowApproach = true; a.intent = 'touch_and_go'; }
        else a.intent = choice;
        if (a.formation?.role === 'lead') {
          const wp = ctx.formationPartner(a);
          if (wp && wp.active && !wp.landed) {
            wp.intent = a.intent;
            if (choice === 'low_approach') groupOf(wp, 'random').lowApproach = true;
            else if (wp.random) wp.random.lowApproach = false;
          }
        }
        continue;
      }
      if (route?.id !== pat.id) continue;
      // On the upwind after take-off, from the departure end to 3/4 mile past it (before the crosswind turn).
      if (!a.random?.upwind && !a.landing?.pendingClosed && off < 30 && across < 2000 && along >= rwy.len && along <= rwy.len + RANDOM.upwindWindowFt) {
        Object.assign(groupOf(a, 'random'), { upwind: true, final: false });
        const choice = roll(a, odds.upwind);
        if (choice === 'closed_pattern') {
          if (ctx.annexJRadioActive()) ctx.processClosedPatternGate(a, { toHighKey: false });
          else startClosedPattern(a);
        } else if (choice === 'closed_high_key' && !anyPflActive()) {
          if (ctx.annexJRadioActive()) ctx.processClosedPatternGate(a, { toHighKey: true });
          else startHighKeyClimb(a);
        }
        continue;
      }
      // Abeam the departure end on the outer downwind (an SI-pattern aircraft always flies its straight-in: siPatternTick).
      if (!a.random?.downwind && !onSiPattern(a) && a.phase === 'outer_downwind' && pat.points[5] && pat.points[6]) {
        const o = legOffsetsFt(pat.points[5], pat.points[6], a);
        if (o.alongFt < 0 || o.alongFt > RANDOM.downwindWindowFt) continue;
        Object.assign(groupOf(a, 'random'), { downwind: true, final: false });
        const choice = roll(a, odds.downwind);
        const ent2 = ctx.routeById('ENT2');
        if (choice === 'straight_in' && ent2) startStraightInFromDownwind(a, pat, ent2);
        else if (choice === 'high_key' && !anyPflActive()) {
          if (ctx.annexJRadioActive()) {
            ctx.resetPerLapRadioFlags(a);
            ctx.emitAnnexJExchange(formatPflDownwindReqExchange({ id: a.id, proceduresOnly: setup.proceduresOnly === true }), a);
          }
          startHighKeyClimb(a);
        }
      }
    }
  }

  /** The straight-in from the outer downwind (randomize.js buildDownwindStraightIn), flown once and then joining ENT2. */
  function startStraightInFromDownwind(a, pat, ent2) {
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(a);
      groupOf(a, 'radio').siBaseCalled = 1;
      ctx.emitAnnexJExchange(formatStraightInBaseExchange({
        id: a.id,
        fullStop: a.intent === 'full_stop',
        approved: true,
        fromDownwind: true,
        proceduresOnly: setup.proceduresOnly === true,
      }), a);
    }
    beginManoeuvre(a, FLOWN_ID.STRAIGHT_IN, 'Straight-in', buildDownwindStraightIn(pat.points, ctx.stateOf(a), ctx.windNow(), ent2, { plannedTurn: straightInTurnsFor(ctx.routeOptions()) }), { then: 'join', joinId: ent2.id, phase: 'straight_in' });
  }

  // ── The Grob's straight-in and OHB rejoin (map ticket 24; TR-183, TR-184, TR-186 (N1), TR-187; the owner's ruling) ──

  /**
   * The straight-in a Grob pattern `pat` flies from Entry Start or base to the runway (TR-183, TR-187, TR-201; 
   * the owner's ruling): always returns the Grob's own copy (`PAT_ASTRA:SI`, type 'CT-102B', level at 2,700 ft / 140 KIAS from
   * Entry Start, slowing to 100 KIAS at Glide path -> Window and 80 KIAS at threshold), never mutating ENT2 (TR-R37).
   */
  function astraStraightInOf(pat) {
    if (!ctx.isAstraPattern(pat)) return null;
    const memo = ownSiMemo.get(pat.id);
    if (headless && memo) return memo.route;
    const ent2 = setup.routes.find((r) => r.id === 'ENT2');
    if (!ent2 || !isStraightIn(ent2)) return null;
    const k = astraFor(pat).numbers, si = k.straightIn;
    const planned = straightInTurnsFor(ctx.routeOptions());
    const pat1 = setup.routes.find((r) => r.id === 'PAT1') ?? null;
    const gWinOutFt = routeWindowOf(pat).outFt;
    const key = [si.altFt, si.shiftFt, planned, k.finalTurnBankDeg, si.glideKias, si.thresholdKias, gWinOutFt, ...ent2.points.flatMap((p) => [p.x, p.y, p.alt, p.kt, p.g]), ...(pat1?.points?.[12] ? [pat1.points[12].x, pat1.points[12].y, pat1.points[12].alt] : [])].join(',');
    if (memo?.key === key) return memo.route;
    const route = astraStraightInRouteFor(ent2, pat1, k, `${pat.id}${OWN_SI_SUFFIX}`, pat.id, planned, pat);
    ownSiMemo.set(pat.id, { key, route });
    return route;
  }

  /** A Grob design's own straight-in by its id (routeById's fallback), else undefined. */
  function ownStraightInById(id) {
    if (typeof id !== 'string' || !id.endsWith(OWN_SI_SUFFIX)) return undefined;
    const pat = setup.routes.find((r) => ctx.isAstraPattern(r) && `${r.id}${OWN_SI_SUFFIX}` === id);
    const route = pat ? astraStraightInOf(pat) : null;
    return route?.id === id ? route : undefined;
  }

  /**
   * The OHB Rejoin route a Grob pattern `pat` flies (the owner's ruling; AIF 26-02 Amdt 2 para 2c & 3f.ii):
   * mirrors ENT1's ground line shifted with the Grob design's square leg at patternAltFt (3,000 ft) and outerKias
   * (180 KIAS), merging onto PAT_ASTRA's 45° leg. Never mutates ENT1 (TR-R37).
   */
  function astraOhbRejoinOf(pat) {
    if (!ctx.isAstraPattern(pat)) return null;
    const memo = ownOhbMemo.get(pat.id);
    if (headless && memo) return memo.route;
    const ent1 = setup.routes.find((r) => r.id === 'ENT1');
    if (!ent1) return null;
    const pat1 = setup.routes.find((r) => r.id === 'PAT1') ?? null;
    const k = astraFor(pat).numbers;
    const sq = k?.wayBack?.square?.b;
    const key = [k.patternAltFt, k.outerKias, k.outerTurnBankDeg, sq?.x, sq?.y, ...ent1.points.flatMap((p) => [p.x, p.y, p.alt, p.kt, p.g])].join(',');
    if (memo?.key === key) return memo.route;
    const route = astraOhbRejoinRouteFor(ent1, pat, pat1, k, `${pat.id}${OWN_OHB_SUFFIX}`);
    ownOhbMemo.set(pat.id, { key, route });
    return route;
  }

  /** A Grob design's own OHB rejoin by its id (routeById's fallback), else undefined. */
  function ownOhbRejoinById(id) {
    if (typeof id !== 'string' || !id.endsWith(OWN_OHB_SUFFIX)) return undefined;
    const pat = setup.routes.find((r) => ctx.isAstraPattern(r) && `${r.id}${OWN_OHB_SUFFIX}` === id);
    const route = pat ? astraOhbRejoinOf(pat) : null;
    return route?.id === id ? route : undefined;
  }

  /**
   * A Grob abeam its departure end on its own pattern downwind (TR-183: it "starts down at the same point as for the OHB,
   * abeam the departure end"): on its lap, phase 'outer_downwind', not flying a move, from abeam the departure end to
   * RANDOM.downwindWindowFt past it (the CT-156's window, an engineering choice).
   */
  function astraDescentDue(a) {
    const pat = ctx.patternFor(a);
    if (!ctx.isAstraPattern(pat) || a.routeId !== pat.id || a.phase !== 'outer_downwind' || a.flown || a.sideStep) return false;
    const th = pat.points[ASTRA_POINT.threshold], dep = pat.points[ASTRA_POINT.departureEnd];
    if (!th || !dep) return false;
    const len = Math.hypot(dep.x - th.x, dep.y - th.y);
    const along = legOffsetsFt(th, dep, a).alongFt;
    return along <= len && along >= len - RANDOM.downwindWindowFt;
  }

  /**
   * The Grob's straight-in (TR-183, TR-186 (N1)): flown once from where it is (astra-circuit.js buildAstraStraightIn: down
   * to its straight-in height at 180 KIAS, slowing, the turn onto base), approved by spacing (TR-184; astraStraightInApproval,
   * the one place it is decided), then joining its straight-in route on base (goAroundEnded 'join', which gives it its own
   * speeds there: setOwnSpeeds). Refused, it carries on round its overhead. Returns true when it started down.
   */
  function startAstraStraightIn(a) {
    const r = ctx.annexJRadioActive() ? groupOf(a, 'radio') : null;
    if (ctx.vhfQueueActive() && !setup.proceduresOnly && r?.siLatched) return Boolean(r.siPendingApproved);
    const pat = ctx.patternFor(a);
    const si = astraStraightInOf(pat);
    if (!si) return false;
    const design = astraFor(pat);
    const flight = buildAstraStraightIn(design.points, ctx.stateOf(a), ctx.windNow(), design.numbers, si);
    if (!flight?.length) return false;
    const approval = ctx.astraStraightInApproval(a, si, flight);
    // BUG-04 & BUG-30: timed Tower badge (15 s TTL, cleared on climb) so live 2D/3D/cards show "[TOWER: SI refused for H5]" / "[TOWER: SI cleared vs H5]".
    groupOf(a, 'landing').siApproval = Object.freeze({ ...approval, t: ctx.t, untilT: ctx.t + 15 });
    if (hotSpotLog && !approval.proceduresOnly) {
      const other = approval.with ? ctx.aircraft.find((ac) => ac.id === approval.with) ?? null : null;
      if (!approval.approved) {
        if (hotSpotLog.onTowerDecision) {
          hotSpotLog.onTowerDecision(ctx.t, a, other, {
            decision: 'si_refused',
            minGapFt: approval.gapFt,
            inSec: approval.inSec,
            conflictSource: approval.conflictSource ?? 'harvard_si',
            conflictingTrafficCount: approval.conflictingTrafficCount ?? 1,
          });
        } else if (other) {
          hotSpotLog.onSpacing(ctx.t, a, other, 'si_refused', { rule: 'tower refused Grob straight-in (Harvard priority)', meta: { gapFt: approval.gapFt, inSec: approval.inSec } });
        }
      } else if (approval.judgedTraffic && hotSpotLog.onTowerDecision) {
        hotSpotLog.onTowerDecision(ctx.t, a, other, {
          decision: 'si_approved_busy',
          minGapFt: approval.gapFt,
          inSec: approval.inSec,
          conflictSource: approval.conflictSource ?? 'harvard_si',
          conflictingTrafficCount: approval.conflictingTrafficCount ?? 1,
        });
      }
    }
    if (ctx.annexJRadioActive()) {
      const queueActive = ctx.vhfQueueActive() && !approval.proceduresOnly;
      if (queueActive) {
        r.siLatched = 1;
        r.siPendingApproved = approval.approved ? 1 : 0;
        r.siApprovedAtT = 0;
        r.siRefusedAtT = 0;
        r.siBaseCalled = 1;
      } else if (approval.approved) {
        ctx.resetPerLapRadioFlags(a);
        groupOf(a, 'radio').siBaseCalled = 1;
      }
      ctx.emitAnnexJExchange(formatStraightInBaseExchange({
        id: a.id,
        fullStop: a.intent === 'full_stop',
        approved: approval.approved,
        fromDownwind: true,
        proceduresOnly: approval.proceduresOnly,
      }), a);
      if (queueActive) return Boolean(approval.approved);
    }
    if (!approval.approved) return false;
    beginManoeuvre(a, FLOWN_ID.STRAIGHT_IN, 'Straight-in', flight, { then: 'join', joinId: si.id, phase: 'straight_in' });
    return true;
  }

  /**
   * An aircraft flies the SI pattern lap after lap when its card's Pattern menu says SI, or, until it is set, when it
   * started on a straight-in (ENT2) (the owner's ruling; TR-61, TR-62).
   */
  const onSiPattern = (a) => (a.patternChoice ? a.patternChoice === 'si' : isStraightIn(ctx.routeById(a.startRouteId)));

  /**
   * The SI pattern (Traffic spec 4.15, TR-61): after its touch-and-go an aircraft that started on a straight-in flies
   * Pattern 1's climb-out, crosswind and outer downwind, and abeam the departure end flies the straight-in from the
   * outer downwind (down to 2,700 ft at 220 KIAS, slowing level and in the turn, onto ENT2's base), as the OHB pattern
   * flies its laps. Once a lap: the flag clears on the next upwind.
   */
  function siPatternTick() {
    const pat = ctx.routeById('PAT1'), ent2 = ctx.routeById('ENT2');
    if (!pat || !ent2 || !pat.points[5] || !pat.points[6]) return;
    for (const a of ctx.aircraft) {
      if (!onSiPattern(a) || isCoupledWingman(a)) continue;
      if (a.formation?.coupled && a.formation.mode === 'ohb_stream') continue;
      if (a.formation?.phase === 'rejoining' || a.formation?.phase === 'station_change' || ctx.isFreeFlyingFormPhys(a)) continue;
      if (a.phase === 'climb' || a.phase === 'go_around' || a.phase === 'crosswind') { if (a.landing) a.landing.siLap = false; continue; }
      if (a.landing?.siLap || !a.active || a.landed || ctx.t < a.startsAt || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      // The Grob's SI pattern (map ticket 24): abeam its departure end on its own pattern downwind, its straight-in, if
      // approved (TR-184); refused, it flies its overhead this lap. One decision a lap.
      if (!ctx.fliesPattern1(a)) {
        if (a.engineFailed || a.spacing?.deconflict || !astraDescentDue(a)) continue;
        groupOf(a, 'landing').siLap = true;
        startAstraStraightIn(a);
        continue;
      }
      if (a.routeId !== pat.id || a.phase !== 'outer_downwind') continue;
      if (a.flown || a.engineFailed || a.spacing?.deconflict) continue;
      const o = legOffsetsFt(pat.points[5], pat.points[6], a);
      if (o.alongFt < 0 || o.alongFt > RANDOM.downwindWindowFt) continue;
      groupOf(a, 'landing').siLap = true;
      startStraightInFromDownwind(a, pat, ent2);
    }
  }

  /**
   * The climb to High Key from where the aircraft is (the High Key button, and Randomize's closed pattern to High Key
   * and PFL): already at High Key, the practice PFL starts at once (TR-R31).
   */
  function startHighKeyClimb(a) {
    if (a.landing) {
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
      delete a.landing.intentLocked;
    }
    if (a.radio) ctx.resetPerLapRadioFlags(a);
    if (!(a.engineFailed || flownOf(a, 'pfl') || flownOf(a, 'high_key'))) ctx.pflStats.pflStarted++;
    const env = ctx.windNow();
    const settings = ctx.pflSettings();
    const hkPt = highKeyPointForWind(env, settings);
    const distToHk = Math.min(
      Math.hypot(hkPt.x - (a.x ?? 0), hkPt.y - (a.y ?? 0)),
      Math.hypot(HIGH_KEY_PT.x - (a.x ?? 0), HIGH_KEY_PT.y - (a.y ?? 0)),
    );
    const alt = a.alt ?? 3500;
    ctx.clearDeconflictTag(a);
    if (a.pilot) {
      clearSpacingPassDraws(a.pilot);
      advancePilotLap(a.pilot);
    }
    if (distToHk <= PFL.atHighKeyFt && alt >= PFL.highKeyMinFt - 150) {
      // Already at High Key: power off now and glide the PFL, as practice (TR-R31; Pillar 12 corridor).
      if (a.altBiasCurrentFt) a.altBiasCurrentFt = 0;
      if (a.pilot) ctx.clearPilotFlightBiases(a.pilot);
      startPflFlight(a, env, { practice: true, settings });
      a.command = 'climb_high_key';
      a.routeId = 'PFL_HIGH_KEY';
      return;
    }
    // The climb to High Key, flown once from where the aircraft is (Traffic spec 1a item 23): a full-power
    // climbing turn onto the 760 ft run-in, followed by the path follower; at High Key the PFL takes over (tick-aircraft.js).
    const bankDeg = ctx.closedBankOf(a);
    const flown = buildHighKeyClimb({
      x: a.x,
      y: a.y,
      alt: alt - (a.altBiasCurrentFt ?? 0),
      kias: ctx.nominalKiasOf(a, 140),
      headingDeg: a.headingDeg ?? RUNWAY_29L_HDG_DEG,
      bankDeg: a.bankDeg ?? 0,
      climbFtps: (Number.isFinite(a.climbFtps) ? a.climbFtps : 0) - (a.altBiasCurrentFt ? a.pilot?.appliedAltRateFtps ?? 0 : 0),
      rollRateDps: a.rollRateDps ?? 0,
      rollAccelDps2: a.rollAccelDps2 ?? 0,
    }, env, bankDeg, settings);
    beginManoeuvre(a, FLOWN_ID.HIGH_KEY, 'Climb to High Key', flown.points, { settings, phase: 'climb_high_key' });
    a.engineFailed = false;
    a.routeId = 'PFL_HIGH_KEY';
    a.config = 'Clean';
    clearPfl(a);
  }

  /** The end of a flown manoeuvre: joins the target route cleanly and clears stale manoeuvre/deconfliction state (BUG-02, BUG-14, BUG-25, BUG-30). */
  function goAroundEnded(a) {
    delete a.goAroundDone;
    const move = flownOf(a, 'move');
    const flownId = move?.route?.id ?? null;
    const then = move?.then, joinId = move?.joinId, joinByHeight = Boolean(move?.joinByHeight), joinPhases = move?.joinPhases ?? null;
    if (move) delete a.flown;
    if (a.spacing) {
      if (then !== 'breakout') delete a.spacing.breakoutStartedAtT;
      delete a.spacing.offsetHeld;
      delete a.spacing.holdOffsetUntilAlongFt;
      delete a.spacing.offsetHoldLoggedFor;
      delete a.spacing.oodaReplanUntilT;
    }
    if (a.ooda) delete a.ooda;
    // The deconfliction's short moves: the breakout follows, or the straight-in is joined again.
    if (then === 'breakout') {
      const prevDec = a.spacing?.deconflict ?? null;
      breakoutByRule(a, prevDec?.layer === 'skill');
      if (prevDec) {
        // BUG-30: replace with a fresh frozen object (never mutate spacing.deconflict in place!).
        ctx.setDeconflictTag(a, { ...prevDec, move: 'breakout', label: deconflictLabel('breakout', prevDec.layer, prevDec.with) });
      }
      return;
    }
    if (then === 'final') {
      // An extended downwind ends on its pattern's own straight final, inside the window: join it there, never on
      // the initial above it (same centreline). BUG-25: use signed alongFt instead of unsigned Math.hypot.
      const pat = ctx.patternFor(a);
      if (!pat) { a.active = false; return; }
      const opt = ctx.routeOptions();
      const winIndex = ctx.isAstraPattern(pat) ? ASTRA_POINT.window : 12;
      const th = pat.points[0], dep = pat.points[1], win = ctx.windowOf(pat);
      const toGo = dep ? -legOffsetsFt(th, dep, a).alongFt : Math.hypot(a.x - th.x, a.y - th.y);
      a.routeId = pat.id;
      ctx.clearDeconflictTag(a);
      delete a.sideStep;
      startJoin(a, pat, pointDistFt(pat, winIndex, opt) + Math.max(0, Math.hypot(win.x - th.x, win.y - th.y) - toGo), ctx.windNow(), opt);
      a.lastLap = 0;
      a.phase = 'final';
      a.command = null;
      return;
    }
    if (then === 'join') {
      const route = ctx.routeById(joinId);
      delete a.rejoinRouteId;
      a.command = null;
      ctx.clearDeconflictTag(a);
      if (!route) { a.active = false; return; }
      const opt = ctx.routeOptions();
      a.routeId = route.id;
      const joinFt = closestDistFt(route, a, opt, { byHeight: joinByHeight, phases: joinPhases, trackDeg: a.trackDeg ?? a.headingDeg });
      // A Grob joining its straight-in flies its own speeds along it (map ticket 24); a CT-156 never has them.
      if (!ctx.fliesPattern1(a)) ctx.setOwnSpeeds(a, route, joinFt);
      else if (a.ownSpeeds) delete a.ownSpeeds;
      delete a.sideStep;
      startJoin(a, route, joinFt, ctx.windNow(), opt);
      if (route.kind === 'pattern') a.lastLap = 0;
      a.phase = posOnRoute(route, a.distFt, opt).phase || 'route';
      return;
    }
    const pat = ctx.patternFor(a, true);
    if (!pat) { a.active = false; return; }
    const opt = ctx.routeOptions();
    a.routeId = pat.id;
    if (a.ownSpeeds) delete a.ownSpeeds; // BUG-14: never retain stale SI speeds when returning to pattern
    ctx.clearDeconflictTag(a);
    delete a.sideStep;
    // BUG-01, BUG-02, BUG-06, BUG-25 & Q1: join pattern on the intended phase & altitude (outer_downwind for
    // go-around/low-approach/move-over/fly-through, downwind for closed pattern), with closestDistFt safe fallback.
    const isOuterJoin = flownId === FLOWN_ID.GO_AROUND || flownId === FLOWN_ID.LOW_APPROACH || flownId === FLOWN_ID.MOVE_OVER || flownId === FLOWN_ID.FLY_THROUGH;
    const phases = joinPhases ?? (flownId === FLOWN_ID.CLOSED ? ['downwind'] : (isOuterJoin ? ['outer_downwind'] : null));
    startJoin(a, pat, closestDistFt(pat, a, opt, { byHeight: true, phases, trackDeg: a.trackDeg ?? a.headingDeg }), ctx.windNow(), opt);
    a.lastLap = 0;
    a.phase = posOnRoute(pat, a.distFt, opt).phase || 'downwind';
    if (a.command === 'go_around' || a.command === 'low_approach' || a.command === 'move_over' || a.command === 'fly_through' || a.command === 'closed_pattern' || a.command === 'breakout') a.command = null;
  }

  /** The end of an entry or split: join the pattern it is linked to, or finish (V6 `handleRouteEnd`, line 365). */
  function handleRouteEnd(a, overshootFt) {
    const route = ctx.routeOf(a);
    if (route.kind === 'pattern') { a.distFt = overshootFt; return; }
    // WFO:S2.406 (TR-271): ENT_GULAP ends at Departure End at 300 ft AGL clean -> stay coupled and climb into PAT1 OHB stream.
    if (route.id === 'ENT_GULAP') {
      if (a.formation) {
        a.formation.mode = 'ohb_stream';
        const partner = ctx.formationPartner(a);
        if (partner?.formation) partner.formation.mode = 'ohb_stream';
      }
      startRunwayPass(a, FLOWN_ID.LOW_APPROACH, 'GULAP climb-out', {
        sideFt: a.formation?.gulapOffsetSideFt ?? 0,
        levelAltFt: null,
        holdKias: null,
      });
      a.command = null;
      return;
    }
    const isPfl = route.id === 'ENT4' || route.id === 'PFL' || route.id === 'PFL_HIGH_KEY' || route.kind === 'pfl' || /pfl/i.test(route.name);
    if (isPfl) {
      a.active = false;
      a.landed = true;
      a.phase = 'landing';
      return;
    }
    // At the end of a straight-in a type with its own pattern goes on round its own lap (the Grob, map ticket 24; TR-186
    // (13)), never onto the pattern the route is tied to (ENT2's is Pattern 1).
    const ownLap = !ctx.fliesPattern1(a) && isStraightIn(route);
    if (ownLap && a.ownSpeeds) delete a.ownSpeeds;
    const target = ownLap ? ctx.patternFor(a) : ctx.routeById(route.attachTo);
    if (target && target.kind === 'pattern') {
      const mergeIndex = Math.max(0, Math.min(+route.mergeIndex || 0, target.points.length - 1));
      const curPos = { x: a.x ?? ctx.whereIs(a, route).x, y: a.y ?? ctx.whereIs(a, route).y, alt: a.alt ?? ctx.whereIs(a, route).alt };
      a.routeId = target.id;
      // The pattern's path passes close to, not exactly through, the entry's end: join it smoothly (spec item 13a).
      // Nearest by height too: at the threshold the initial passes overhead within a foot of the end of final.
      const opt = ctx.routeOptions();
      const targetLenFt = routeLengthFt(target, opt);
      let joinDistFt = closestDistFt(target, curPos, opt, { byHeight: true }) + Math.max(0, overshootFt);
      const isTgMerge = mergeIndex === 0 && !(a.intent === 'full_stop' || (target.landOdds === 1.0 && a.intent !== 'go_around'));
      if (isTgMerge && posOnRoute(target, joinDistFt, opt).alt > THRESHOLD_DATA_ELEV_FT + 2) {
        // Guard extreme headwinds where straight-in touchdown lands past the pattern's tg_roll rotation point:
        // keep the touch-and-go on the ground roll instead of jumping up onto an airborne climb segment.
        const rPath = routePath(target, opt);
        let lastGroundIdx = 0;
        for (let i = 0; i < Math.min(rPath.points.length, 40); i++) {
          if ((rPath.points[i].alt ?? THRESHOLD_DATA_ELEV_FT) <= THRESHOLD_DATA_ELEV_FT + 1) lastGroundIdx = i;
          else break;
        }
        joinDistFt = rPath.startFt[lastGroundIdx] ?? 0;
      }
      startJoin(a, target, joinDistFt, ctx.windNow(), opt);
      a.lastLap = 0;
      const nextP = ctx.whereIs(a, target);
      a.phase = nextP.phase || (target.kind === 'pattern' ? 'initial' : 'route');
      // TR-08: a straight-in joining at the threshold (first point) evaluates landing intent
      if (mergeIndex === 0) {
        // If closestDistFt landed a fraction of a foot short of targetLenFt, prevent checkDecisions from double-counting on next step.
        if (targetLenFt > 0 && a.distFt > targetLenFt * 0.5 && a.distFt < targetLenFt) a.lastLap = 1;
        if (a.intent === 'full_stop' || (target.landOdds === 1.0 && a.intent !== 'go_around')) {
          ctx.recordLanding(a, true);
          ctx.landForTheStop(a);
        } else {
          ctx.recordLanding(a, false);
          a.phase = 'touch_and_go';
          a.config = CONFIG.gearTakeOffFlap;
          if (a.formation?.coupled && a.formation.role === 'lead' && a.formation.mode === 'si_wing_landing') {
            const p = ctx.formationPartner(a);
            if (p && p.active) ctx.recordLanding(p, false);
            const pat = ctx.patternFor(a, true) ?? ctx.routeById('PAT1');
            initCoupledClimbLeadPhysics(a, ctx.circuitRunway(), ctx.formationEnv(), {
              targetAltFt: pat ? harvardFor(pat).values.patternAltFt : PATTERN_ALT_FT,
              windShift: a.formPhys?.windShift ?? p?.formPhys?.windShift ?? null,
              leadSt: a.formPhys?.leadSt ?? null,
            });
            delete a.flown;
            delete a.joinOffset;
          } else if (a.formation?.role === 'lead' && !a.formation.coupled && a.formation.splitDone) {
            ctx.startPostTgFormationRejoin(a);
          }
        }
      }
      return;
    }
    a.active = false;
  }

  /**
   * A touch-and-go from where the aircraft is on the runway (Traffic spec 1a item 21): it rolls on and flies
   * the circuit's climb-out, joined smoothly, with no jump back to the threshold.
   */
  function goFromRunway(a) {
    // Its own pattern's climb-out: Pattern 1's for a CT-156, the Astra pattern's for an Astra (both start at the same
    // touchdown point on 29L, points 0 and 1 the threshold and the departure end).
    const pat = ctx.patternFor(a, true) ?? (ctx.fliesPattern1(a) ? setup.routes[0] : null);
    if (!pat) { a.active = false; return; }
    const opt = ctx.routeOptions();
    a.routeId = pat.id;
    // On the circuit's first leg (threshold to departure end), not the initial above the same runway.
    const p0 = pat.points[0], p1 = pat.points[1] ?? p0;
    const d0 = pointDistFt(pat, 0, opt), d1 = pointDistFt(pat, 1, opt);
    const firstPt = routePath(pat, opt).points[0] ?? p0;
    const patStartAlong = legOffsetsFt(p0, p1, firstPt).alongFt;
    // The circuit's climb-out starts at its wind-adjusted touchdown point, not the threshold point (TR-93, TR-96, TR-243).
    const along = legOffsetsFt(p0, p1, a).alongFt - patStartAlong;
    // The circuit's climb-out passes close to, not exactly through, the touchdown point: join it smoothly.
    startJoin(a, pat, d0 + Math.max(0, Math.min(along, d1 - d0)), ctx.windNow(), opt);
    a.lastLap = 0;
    a.phase = 'touch_and_go';
    a.config = CONFIG.gearTakeOffFlap;
    a.command = null;
    if (a.landing) {
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
      delete a.landing.intentLocked;
      delete a.landing.siApproval;
    }
    if (a.radio) ctx.resetPerLapRadioFlags(a);
    ctx.purgeQueuedExchangesFor(a.id);
    if (a.formation?.role === 'wing' && !a.formation.coupled) {
      a.formation.tgDone = true;
    }
    if (a.formation?.role === 'lead' && !a.formation.coupled && a.formation.splitDone) {
      ctx.startPostTgFormationRejoin(a);
    }
  }

  /** The end of a flown path, by kind: a PFL that has flown its glide, then a move that has flown its path. */
  function flownEnded(a) {
    if (a.pfl?.done) pflEnded(a);
    if (a.goAroundDone) goAroundEnded(a);
  }

  /**
   * The end of a PFL (Traffic spec 4.5 items 10-13): on the runway it flies a
   * touch-and-go with power back on and carries on in the circuit (the owner's ruling);
   * a practice that missed the gate goes around; one that can't make the runway ejects.
   */
  function pflEnded(a) {
    const done = a.pfl?.done;
    if (a.pfl) delete a.pfl.done;
    if (flownOf(a, 'pfl')) delete a.flown;
    groupOf(a, 'pfl').endedThisStep = true;
    a.engineFailed = false;
    delete a.area;
    if (a.landing) {
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
      delete a.landing.intentLocked;
    }
    if (a.radio) ctx.resetPerLapRadioFlags(a);
    if (a.random) {
      a.random.upwind = false;
      a.random.downwind = false;
      a.random.final = false;
      a.random.lowApproach = false;
    }
    if (done === 'landed') {
      ctx.pflStats.pflLanded++;
      clearPfl(a);
      a.config = undefined;
      a.tag = undefined;
      if (a.intent === 'full_stop') {
        ctx.recordLanding(a, true);
        ctx.landForTheStop(a);
      } else {
        ctx.recordLanding(a, false);
        goFromRunway(a);
      }
    } else if (done === 'go_around') {
      ctx.pflStats.pflGoAround++;
      clearPfl(a);
      a.config = undefined;
      a.tag = undefined;
      startGoAround(a);
    } else {
      ctx.pflStats.pflEjected++;
      eject(a);
      groupOf(a, 'pfl').decision = 'Eject';
    }
  }

  /**
   * The pilot ejects where the aircraft is (TR-75): the seat, the parachute and the abandoned aircraft diving into the
   * ground are drawn from `a.ejectAt` (ejection.js).
   */
  function eject(a) {
    a.active = false;
    a.landed = false;
    a.status = 'ejected';
    a.command = null;
    // Where, when and how fast it was going, for the ejection and the abandoned aircraft on screen (ejection.js).
    a.ejectAt = { x: a.x, y: a.y, alt: a.alt, t: ctx.t, headingDeg: a.headingDeg ?? RUNWAY_29L_HDG_DEG, kias: a.iasKt ?? a.kt ?? 125 };
    clearPfl(a);
    a.config = undefined;
    delete a.flown;
    if (a.spacing) {
      delete a.spacing.deconflict;
      delete a.spacing.breakoutStartedAtT;
      delete a.spacing.offsetHeld;
      delete a.spacing.holdOffsetUntilAlongFt;
      delete a.spacing.offsetHoldLoggedFor;
      delete a.spacing.oodaReplanUntilT;
    }
    delete a.sideStep;
    ctx.clearPilotAwareness(a);
    if (a.pilot) {
      clearSpacingPassDraws(a.pilot);
      advancePilotLap(a.pilot);
      if (a.pilot.lastRadioPhase !== undefined) delete a.pilot.lastRadioPhase;
    }
    delete a.ooda;
    if (a.landing) {
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
      delete a.landing.intentLocked;
    }
    if (a.radio) ctx.resetPerLapRadioFlags(a);
    ctx.purgeQueuedExchangesFor(a.id);
    if (a.formation?.coupled) {
      const partner = ctx.formationPartner(a);
      if (partner && isCoupledWingman(partner)) ctx.handOffOrphanWingman(partner, a);
      else ctx.decoupleFormation(a, { splitAtT: ctx.t });
    }
  }

  return {
    beginManoeuvre, breakoutStaggerSlotFor, startClosedPattern, startAstraOverhead,
    checkDecisions, joinWhenAligned, startRunwayPass, startGoAround,
    startLowApproach, startMoveOver, isActiveGulapClean, isDepartureLaneClear,
    pickApproachMoveOverLane, startDepartureLevelHold, startDepartureMoveOver, extendUpwind, wouldRunDownInLane, startFlyThrough,
    awayFromPattern, isStraightIn, startBreakout, breakoutByRule,
    wayBackOfPattern1, outerDownwindOfPattern1, innerCircuitOfPattern1, startAstraBreakout,
    startAstraStraightInBreakout, replanBreakoutOoda, startFlown, awayFrom,
    startFlinch, startBankAway, startAstraMoveOverBreak, randomizeTick,
    startStraightInFromDownwind, astraStraightInOf, ownStraightInById, astraOhbRejoinOf,
    ownOhbRejoinById, astraDescentDue, startAstraStraightIn, onSiPattern,
    siPatternTick, startHighKeyClimb, goAroundEnded, handleRouteEnd,
    goFromRunway, flownEnded, pflEnded, eject,
  };
}
