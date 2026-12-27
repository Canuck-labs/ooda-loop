// Ground rollout/taxi, Hold-Short Alpha (F2) FIFO queue & takeoff roll, runway-busy gating,
// Grob CT-102B straight-in approval/conflict lookahead, and Tower HITL stacked-break/offset holds.
// Per-instance factory (`createSimTower(ctx)`); holds zero module-level mutable state.
import { ktToFtps, ftpsToKt, FT_PER_NM, G_FTPS2 } from '../../core/units.js';
import { isaDensityRatio, densityRatio } from '../../core/atmosphere.js';
import { isClosedRoute, routeLengthFt, pointDistFt, posOnRoute, posOnResolvedPath, closestDistFt, routePath } from './route.js';
import { startJoin, flownOf, groupOf, clearPfl, ownKiasAt } from './path-follower.js';
import { PFL } from './pfl.js';
import { CIRCUIT } from './circuit.js';
import { ASTRA_SI_BASE_TAG } from './astra-circuit.js';
import { astraFor, ASTRA_TOUCHDOWN_KIAS, ASTRA_TG_ROTATE_KIAS } from './astra-design.js';
import { harvardFor, isHarvardRoute } from './harvard-design.js';
import { clearSpacingPassDraws, advancePilotLap } from './pilot-brain.js';
import { FLOWN_ID, POLICY_DEFAULTS } from './manoeuvres.js';
import { EVADE } from './evade.js';
import { RANDOM, buildDownwindStraightIn, straightInTurnsFor } from './randomize.js';
import { CONFIG } from './behaviour.js';
import { buildTaxiIn, taxiStep, taxiPosition, TAXI, buildTaxiOutAlpha, taxiOutStep } from './taxi.js';
import {
  PATTERN_ALT_FT,
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  FIELD_ELEV_FT,
  THRESHOLD_DATA_ELEV_FT,
  NUMBER_BASE_PAST_THRESHOLD_FT,
  TOUCHDOWN_PAST_NUMBERS_FT,
  RUNWAY_WIDTH_FT,
  HOLD_ALPHA_SPACING_FT,
  trueToMagnetic,
  runwayFrameFt,
  linedUp,
  holdShortSlotPos,
} from './airfield.js';
import { legOffsetsFt } from '../../core/geo.js';
import { iasToTasKt, tasToIasKt } from './weather.js';
import { typeProfile, perfFor } from './types.js';
import { windTriangle, windVectorFtps } from '../../core/wind.js';
import { degToRad, wrapDeg180, compassDegFromVector } from '../../core/angles.js';
import { locationDescriptor, formatFinalTurn90Exchange, formatTakeoffExchange } from './annex-j-radio.js';
import {
  FORMATION_DEFAULTS,
  isCoupledWingman,
  isCoupledWingLandingRolloutPair,
  isFormationProtectedPair,
  buildWingLandingTaxiRoute,
} from './formation-recovery.js';

/**
 * A Grob gets its straight-in only when it would stay at least this far, ft, from every CT-156 straight-in on the shared
 * base and final (TR-184's approval by spacing), when a setup gives none: 2,000 ft, the team's spacing target (TR-186 (26,
 * 27)), an estimate for this use. The screen's own comes from defaults.js through glue.js (setup.grobStraightInSpacingFt).
 */
const DEFAULT_GROB_SI_SPACING_FT = 2000;
/** How far behind to look for a faster aircraft already in the lane before moving over into it, ft (an estimate). */
const LANE_LOOK_BACK_FT = 8000;

/** The approval looks this far ahead, s: past the Grob's landing from abeam the departure end (about 4 minutes in the runs). */
const SI_APPROVAL_AHEAD_SEC = 400;

/** Hold-Short Alpha F2 queue geometry along F2 (from hold0 toward hold1..hold3, TR-265/TR-266). */
const HOLD_F2_P0 = holdShortSlotPos(0);

const HOLD_F2_P1 = holdShortSlotPos(1);

export const HOLD_F2_STEP_FT = Math.hypot(HOLD_F2_P0.x - HOLD_F2_P1.x, HOLD_F2_P0.y - HOLD_F2_P1.y);

const HOLD_F2_UX = (HOLD_F2_P0.x - HOLD_F2_P1.x) / HOLD_F2_STEP_FT; // points forward along F2 toward 29L

const HOLD_F2_UY = (HOLD_F2_P0.y - HOLD_F2_P1.y) / HOLD_F2_STEP_FT;

const HOLD_F2_ADVANCE_KT = 14; // ~12-15 kt taxi advance speed along F2 FIFO queue (est., TR-266)

const HOLD_F2_ACCEL_FTPS2 = 4; // smooth start from stop (matches taxiOutStep, est.)

const HOLD_F2_DECEL_FTPS2 = TAXI.stopDecelFtps2; // smooth 3 ft/s^2 stop at target slot (taxi.js)

export function createSimTower(ctx) {
  const { STEP_SEC, setup, noRunwayBusy, hotSpotLog, flownRouteOptions, DEFAULT_STACKED_LIMITS } = ctx;

  /**
   * A landing for the stop (Traffic spec 4.17, TR-115; the owner's ruling): on 29L it rolls out to 20 kt by the
   * runway's end and taxis in to the Bandit hangar (taxi.js), where it is removed; anywhere else (a made-up route
   * that lands off the runway) it is removed at touchdown, as before.
   */
  function landForTheStop(a) {
    const ux = DEPARTURE_END_29L.x - THRESHOLD_29L.x, uy = DEPARTURE_END_29L.y - THRESHOLD_29L.y, len = Math.hypot(ux, uy);
    const rwyTax = ctx.circuitRunway();
    const isSiWingLead = Boolean(a.formation?.coupled && a.formation.mode === 'si_wing_landing' && a.formation.role === 'lead');
    const isSiWingFollow = Boolean(a.formation?.coupled && a.formation.mode === 'si_wing_landing' && a.formation.role === 'wing');
    let taxiRoute;
    if (isSiWingLead && rwyTax) {
      const leadOffFt = a.formation.leadLatOffFt ?? -FORMATION_DEFAULTS.wingLandHalfWidthFt;
      const rnx = uy / len, rny = -ux / len;
      const actualRightFt = Number.isFinite(a.x) && Number.isFinite(a.y)
        ? (a.x - THRESHOLD_29L.x) * rnx + (a.y - THRESHOLD_29L.y) * rny
        : (a.formation.appliedLeadLatFt ?? 0);
      const deltaOff = Math.max(-30, Math.min(30, leadOffFt - actualRightFt));
      a.x += rnx * deltaOff;
      a.y += rny * deltaOff;
      a.formation.appliedLeadLatFt = 0;
      a.formation.prevAppliedLeadLatFt = 0;
      a.formation.wingLandingRollout = true;
      delete a.formPhys;
      taxiRoute = buildWingLandingTaxiRoute(rwyTax, leadOffFt);
    } else if (isSiWingFollow && rwyTax) {
      const rnx = uy / len, rny = -ux / len;
      const actualRightFt = Number.isFinite(a.x) && Number.isFinite(a.y)
        ? (a.x - THRESHOLD_29L.x) * rnx + (a.y - THRESHOLD_29L.y) * rny
        : (a.formation.wingLatOffFt ?? FORMATION_DEFAULTS.wingLandHalfWidthFt);
      const wingOffFt = Math.max(-45, Math.min(45, actualRightFt));
      a.formation.wingLandingRollout = true;
      delete a.formPhys;
      taxiRoute = buildWingLandingTaxiRoute(rwyTax, wingOffFt);
    }
    const frame = runwayFrameFt(a.x ?? NaN, a.y ?? NaN, THRESHOLD_29L, ux, uy);
    const along = frame.alongFt / len, across = frame.acrossFt / len;
    a.landed = true;
    a.alt = THRESHOLD_DATA_ELEV_FT;
    a.command = null;
    ctx.clearDeconflictTag(a);
    if (a.spacing) {
      delete a.spacing.breakoutStartedAtT;
      delete a.spacing.offsetHeld;
      delete a.spacing.holdOffsetUntilAlongFt;
      delete a.spacing.offsetHoldLoggedFor;
      delete a.spacing.oodaReplanUntilT;
    }
    delete a.sideStep;
    if (a.pilot) {
      ctx.clearPilotFlightBiases(a.pilot);
      clearSpacingPassDraws(a.pilot);
      advancePilotLap(a.pilot);
      if (a.pilot.lastRadioPhase !== undefined) delete a.pilot.lastRadioPhase;
    }
    ctx.clearPilotAwareness(a);
    if (a.radio) {
      ctx.resetPerLapRadioFlags(a);
      ctx.resetPflRadioFlags(a);
    }
    ctx.purgeQueuedExchangesFor(a.id);
    delete a.hitlTag;
    delete a.ooda;
    if (a.landing) {
      delete a.landing.perchRoll;
      delete a.landing.shortExtRoll;
      delete a.landing.siApproval;
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
      delete a.landing.intentLocked;
    }
    if (!(along >= -50 && along < len - 1000 && across < RUNWAY_WIDTH_FT['29L'])) {
      a.active = false;
      a.status = 'landed';
      a.phase = 'full_stop';
      return;
    }
    a.taxi = buildTaxiIn({ x: a.x, y: a.y }, ktToFtps(a.gsKt ?? a.iasKt ?? CIRCUIT.thresholdKias), taxiRoute);
    a.taxiS = 0;
    a.taxiHeldSec = 0;
    a.phase = 'rollout';
    const onGearDeg = perfFor(a.type).pitch?.onGearDeg ?? 2.5;
    const tdPitch = Number.isFinite(a.pitchDeg) ? Math.max(onGearDeg, a.pitchDeg) : 6.0;
    Object.assign(a, { bankDeg: 0, pitchDeg: tdPitch, pitchRateDps: 0, climbFtps: 0, crabDeg: 0 });
    a.config = CONFIG.gearLandingFlap;
    delete a.joinOffset;
    // TR-272: Physical SI Wing Landing — do NOT snap/teleport #2 onto touchdown here.
    // stepCoupledWingmanPhysics flies #2 naturally down through flare until #2's own wheels touch RWY 29L.
  }

  /** One step of the rollout and taxi-in; stopped at the hangar for TAXI.holdSec, the aircraft is removed. Speeds on the ground are ground speed. */
  function taxiTick(a) {
    const r = taxiStep(a.taxi, a.taxiS, STEP_SEC);
    let nextS = r.s;
    let nextFtps = r.ftps;
    let done = r.done;
    // TR-268: coupled SI Wing Landing pair stays exempt from 250 ft rollout clamp ONLY until turn-off (nextS >= turnS),
    // then decouples onto single-file 250 ft taxi spacing along the taxiways.
    if (a.formation?.wingLandingRollout && nextS >= a.taxi.turnS) {
      ctx.decoupleFormation(a, { splitCleared: true });
    }
    // TR-242 (the owner's ruling): with 2,000 ft STOP-behind-STOP landing separation, keep trailing rolling/taxiing
    // aircraft >= 250 ft (est.) behind any slower aircraft ahead on the rollout/taxi path (measured in actual 2D distance
    // so differing touchdown spots never cause overlap).
    let p = taxiPosition(a.taxi, nextS);
    for (const b of ctx.aircraft) {
      if (b === a || !b.active || !b.taxi || !Number.isFinite(b.taxiS) || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      if (isCoupledWingLandingRolloutPair(a, b) && nextS < a.taxi.turnS) continue;
      const bRem = b.taxi.lengthFt - b.taxiS;
      const aRem = a.taxi.lengthFt - nextS;
      if (bRem < aRem && Math.hypot(b.x - p.x, b.y - p.y) < 250) {
        const clampedS = Math.max(a.taxiS, a.taxi.lengthFt - (bRem + 250));
        if (clampedS < nextS) {
          nextS = clampedS;
          p = taxiPosition(a.taxi, nextS);
        }
        nextFtps = Math.min(nextFtps, ktToFtps(b.gsKt ?? TAXI.kt));
        done = false;
      }
    }
    a.taxiS = nextS;
    Object.assign(a, { x: p.x, y: p.y, headingDeg: p.headingDeg, trackDeg: p.headingDeg, gsKt: ftpsToKt(nextFtps), iasKt: ftpsToKt(nextFtps) });
    a.phase = done ? 'parked' : nextS < a.taxi.turnS ? 'rollout' : 'taxi';
    // Derotate nosewheel gently from touchdown attitude down to on-gear pitch (1.5 deg/s, est.).
    const onGearDeg = perfFor(a.type).pitch?.onGearDeg ?? 2.5;
    a.pitchDeg = Number.isFinite(a.pitchDeg)
      ? Math.max(onGearDeg, a.pitchDeg - 1.5 * STEP_SEC)
      : onGearDeg;
    a.config = a.phase === 'rollout' ? CONFIG.gearLandingFlap : CONFIG.gearOnly;
    if (!done) return;
    a.taxiHeldSec += STEP_SEC;
    if (a.taxiHeldSec < TAXI.holdSec) return;
    a.active = false;
    a.status = 'landed';
    a.phase = 'full_stop';
    delete a.taxi;
    delete a.taxiS;
    delete a.taxiHeldSec;
  }

  /** Inverts `isaDensityRatio(da) === densityRatio(altFt, tempDevC)` so core 3-arg perf reflects density altitude. */
  function densityAltitudeFt(altFt, tempDevC) {
    if (!tempDevC) return altFt;
    const target = densityRatio(altFt, tempDevC);
    let lo = -10000, hi = 25000;
    for (let i = 0; i < 20; i++) {
      const mid = 0.5 * (lo + hi);
      if (isaDensityRatio(mid) > target) lo = mid;
      else hi = mid;
    }
    return 0.5 * (lo + hi);
  }

  /** Highest physically occupied Hold-Short Alpha queue slot index (`-1` when queue is empty). */
  function maxOccupiedAlphaSlot() {
    let maxOccupied = -1;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const ac = ctx.aircraft[i];
      const g = ac.ground;
      if (!ac.active || !g) continue;
      if (g.stage === 'hold_short') {
        const posSlot = Number.isFinite(g.slotPosFt)
          ? Math.ceil(Math.max(0, g.slotPosFt - 0.5) / HOLD_F2_STEP_FT)
          : g.slotIdx;
        const occ = Math.max(g.slotIdx, posSlot);
        if (occ > maxOccupied) maxOccupied = occ;
      } else if (g.stage === 'line_up' && (g.taxiOutS ?? 0) < HOLD_ALPHA_SPACING_FT) {
        if (g.slotIdx > maxOccupied) maxOccupied = g.slotIdx;
      }
    }
    return maxOccupied;
  }

  /**
   * Advances Hold-Short Alpha FIFO queue smoothly along connector F2 whenever the slot ahead frees
   * (lead cleared slot 0 by >= HOLD_ALPHA_SPACING_FT, entered takeoff_roll, departed, or was removed).
   */
  function updateAlphaQueueSlots() {
    let leadBlocking = false;
    const holding = [];
    const reservedDelayedSlots = new Set();
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const ac = ctx.aircraft[i];
      const g = ac.ground;
      if (!ac.active || ac.landed || !g) continue;
      if (ctx.t < ac.startsAt) {
        if (g.stage === 'hold_short') reservedDelayedSlots.add(g.slotIdx);
        continue;
      }
      if (g.stage === 'hold_short') {
        holding.push(ac);
      } else if (g.stage === 'line_up' && (g.taxiOutS ?? 0) < HOLD_ALPHA_SPACING_FT) {
        leadBlocking = true;
      }
    }
    if (holding.length === 0) return;

    holding.sort((p, q) =>
      (p.ground.slotIdx - q.ground.slotIdx)
      || ((p.ground.waitStartT ?? 0) - (q.ground.waitStartT ?? 0))
      || (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));

    let lowestReserved = Infinity;
    for (const s of reservedDelayedSlots) {
      if (s < lowestReserved) lowestReserved = s;
    }
    let nextSlot = leadBlocking ? 1 : 0;
    const vMax = ktToFtps(HOLD_F2_ADVANCE_KT);
    for (let i = 0; i < holding.length; i++) {
      const ac = holding[i];
      const g = ac.ground;
      if (Number.isFinite(lowestReserved) && g.slotIdx > lowestReserved) {
        nextSlot = Math.max(nextSlot, lowestReserved + 1);
      }
      while (reservedDelayedSlots.has(nextSlot) && nextSlot < g.slotIdx) nextSlot++;
      const targetSlot = Math.min(g.slotIdx, nextSlot);
      g.slotIdx = targetSlot;
      const targetPosFt = targetSlot * HOLD_F2_STEP_FT;
      if (!Number.isFinite(g.slotPosFt)) g.slotPosFt = targetPosFt;
      const aheadPosFt = i > 0 ? holding[i - 1].ground.slotPosFt : -Infinity;
      const floorPosFt = Math.max(targetPosFt, aheadPosFt + HOLD_F2_STEP_FT);
      const remToTarget = g.slotPosFt - targetPosFt;
      const roomBehindAhead = g.slotPosFt - floorPosFt;

      if (remToTarget > 0.05 && roomBehindAhead > 0.01) {
        const vBrake = Math.sqrt(2 * HOLD_F2_DECEL_FTPS2 * remToTarget);
        const curV = Number.isFinite(g.advanceGsFtps) ? g.advanceGsFtps : 0;
        const nextV = Math.min(vMax, vBrake, curV + HOLD_F2_ACCEL_FTPS2 * STEP_SEC);
        const effV = Math.max(nextV, Math.min(remToTarget / STEP_SEC, 2));
        const avgV = 0.5 * (curV + effV);
        const maxStep = i > 0 ? Math.min(roomBehindAhead, remToTarget) : remToTarget;
        const moved = Math.min(maxStep, Math.max(effV, avgV) * STEP_SEC);
        g.slotPosFt -= moved;
        const newRem = g.slotPosFt - targetPosFt;
        if (newRem <= 0.05) {
          g.slotPosFt = targetPosFt;
          g.advancing = false;
          g.advanceDistFt = 0;
          g.advanceGsFtps = 0;
        } else {
          g.advancing = true;
          g.advanceDistFt = newRem;
          g.advanceGsFtps = effV;
        }
      } else if (remToTarget <= 0.05) {
        g.slotPosFt = targetPosFt;
        g.advancing = false;
        g.advanceDistFt = 0;
        g.advanceGsFtps = 0;
      } else {
        g.advancing = true;
        g.advanceDistFt = remToTarget;
        g.advanceGsFtps = 0;
      }
      nextSlot = targetSlot + 1;
    }
  }

  /**
   * Hold-Short Alpha departure & static 0 KIAS takeoff roll on RWY 29L (TR-265, Spec 4.22):
   *  - `hold_short`: holds at F2 slot (250 + 120*slot ft from 29L centreline) facing threshold; advances smoothly in FIFO order.
   *  - `line_up`: taxis cleanly round F2 fillet onto 29L at `alongFt = 150 ft` aligned to `298.6°` true.
   *  - `line_up_wait`: holds on 29L at `alongFt = 150 ft` waiting for departure clearance.
   *  - `takeoff_roll`: accelerates from 0 KIAS with static thrust ceiling + 2.5 s throttle ramp + 0.02 rolling
   *    resistance + density-altitude perf (`Math.max(40, iasKt)` avoids the v = 0 induced-drag NaN singularity),
   *    rotates smoothly approaching `liftoffKias`, and hands off onto climb-out with zero jump.
   */
  function groundTick(a, wind, opt) {
    const g = a.ground;
    if (!g) return;
    const profile = typeProfile(a.type);
    const perf = perfFor(a.type);
    const onGearDeg = perf.pitch?.onGearDeg ?? 2.5;
    const wv = windVectorFtps(wind.windFromDeg ?? 360, wind.windKt ?? 0);

    if (g.stage === 'hold_short') {
      const slotPosFt = Number.isFinite(g.slotPosFt) ? g.slotPosFt : (g.slotIdx * HOLD_F2_STEP_FT);
      const gsFtps = (g.advancing && Number.isFinite(g.advanceGsFtps)) ? g.advanceGsFtps : 0;
      const axialWindFtps = wv.x * HOLD_F2_UX + wv.y * HOLD_F2_UY;
      const tasKt = gsFtps > 0.1 ? Math.max(0, ftpsToKt(gsFtps - axialWindFtps)) : 0;
      a.x = HOLD_F2_P0.x - HOLD_F2_UX * slotPosFt;
      a.y = HOLD_F2_P0.y - HOLD_F2_UY * slotPosFt;
      a.alt = FIELD_ELEV_FT;
      a.headingDeg = HOLD_F2_P0.headingDeg;
      a.trackDeg = HOLD_F2_P0.headingDeg;
      a.iasKt = gsFtps > 0.1 ? tasToIasKt(tasKt, FIELD_ELEV_FT) : 0;
      a.gsKt = ftpsToKt(gsFtps);
      a.bankDeg = 0;
      a.climbFtps = 0;
      a.crabDeg = 0;
      a.pitchDeg = onGearDeg;
      a.pitchRateDps = 0;
      a.phase = 'hold_short';
      a.tag = 'hold_short';
      a.config = CONFIG.gearTakeOffFlap;
      return;
    }

    if (g.stage === 'line_up') {
      const plan = (a.taxiOut && a.taxiOut.slotIdx === g.slotIdx)
        ? a.taxiOut
        : (a.taxiOut = buildTaxiOutAlpha(g.slotIdx));
      const stepRes = taxiOutStep(plan, g.taxiOutS, STEP_SEC);
      g.taxiOutS = stepRes.s;
      const pos = taxiPosition(plan, g.taxiOutS);
      const hdgDeg = stepRes.done ? plan.lineupHeadingDeg : pos.headingDeg;
      const hRad = degToRad(hdgDeg);
      const hx = Math.sin(hRad), hy = Math.cos(hRad);
      const axialWindFtps = wv.x * hx + wv.y * hy;
      const tasKt = Math.max(0, ftpsToKt(stepRes.ftps - axialWindFtps));
      Object.assign(a, {
        x: pos.x,
        y: pos.y,
        alt: FIELD_ELEV_FT,
        headingDeg: hdgDeg,
        trackDeg: hdgDeg,
        gsKt: ftpsToKt(stepRes.ftps),
        iasKt: tasToIasKt(tasKt, FIELD_ELEV_FT),
        bankDeg: 0,
        climbFtps: 0,
        crabDeg: 0,
        pitchDeg: onGearDeg,
        pitchRateDps: 0,
        config: CONFIG.gearTakeOffFlap,
      });
      if (stepRes.done) {
        g.rollAlongFt = plan.lineupAlongFt;
        g.rollTimeSec = 0;
        g.rollGsFtps = 0;
        if (g.waitAfterLineUp && !g.clearedCalled) {
          g.stage = 'line_up_wait';
          a.phase = 'line_up_wait';
          if (!g.luawCounted) {
            g.luawCounted = true;
            ctx.groundStats.lineUpWaitCount += 1;
          }
        } else {
          g.stage = 'takeoff_roll';
          a.phase = 'takeoff_roll';
          if (!Number.isFinite(g.clearedT)) g.clearedT = ctx.t;
        }
      } else {
        a.phase = 'line_up';
      }
      return;
    }

    const rwy = ctx.circuitRunway();
    const th = rwy?.th ?? THRESHOLD_29L;
    const up = rwy?.up ?? DEPARTURE_END_29L;
    const rwyLen = rwy?.len ?? Math.hypot(up.x - th.x, up.y - th.y);
    const ux = (up.x - th.x) / rwyLen, uy = (up.y - th.y) / rwyLen;
    const rwyHdgDeg = compassDegFromVector(ux, uy);
    const axialWindFtps = wv.x * ux + wv.y * uy;

    if (g.stage === 'line_up_wait') {
      const alongFt = g.rollAlongFt ?? a.taxiOut?.lineupAlongFt ?? 150;
      const tasKt = Math.max(0, ftpsToKt(-axialWindFtps));
      Object.assign(a, {
        x: th.x + ux * alongFt,
        y: th.y + uy * alongFt,
        alt: FIELD_ELEV_FT,
        headingDeg: rwyHdgDeg,
        trackDeg: rwyHdgDeg,
        gsKt: 0,
        iasKt: tasToIasKt(tasKt, FIELD_ELEV_FT),
        bankDeg: 0,
        climbFtps: 0,
        crabDeg: 0,
        pitchDeg: onGearDeg,
        pitchRateDps: 0,
        phase: 'line_up_wait',
        config: CONFIG.gearTakeOffFlap,
      });
      return;
    }

    // stage === 'takeoff_roll'
    g.rollTimeSec += STEP_SEC;
    const curTasKt = Math.max(0, ftpsToKt(g.rollGsFtps - axialWindFtps));
    const curIasKt = tasToIasKt(curTasKt, FIELD_ELEV_FT);
    const daFt = densityAltitudeFt(FIELD_ELEV_FT, ctx.expectedTempDevC);
    const rawEx = perf.excessThrustPerWeight(Math.max(40, curIasKt), daFt, 0);
    const staticCap = profile.id === 'CT-102B' ? 0.34 : 0.45; // static thrust/weight cap (est., TR-265)
    const effEx = Number.isFinite(rawEx) ? Math.min(staticCap, Math.max(0.05, rawEx)) : staticCap;
    const throttle = Math.min(1, g.rollTimeSec / 2.5); // 2.5 s power-application ramp (est.)
    const ROLLING_RES = 0.02; // paved dry runway rolling friction mu_r (est.)
    const netThrustW = Math.max(0.015, throttle * effEx - ROLLING_RES);
    const accelFtps2 = Math.max(0.5, netThrustW * G_FTPS2);

    const nextGsFtps = g.rollGsFtps + accelFtps2 * STEP_SEC;
    const avgGsFtps = 0.5 * (g.rollGsFtps + nextGsFtps);
    g.rollGsFtps = nextGsFtps;
    g.rollAlongFt += avgGsFtps * STEP_SEC;

    const nextTasKt = Math.max(0, ftpsToKt(nextGsFtps - axialWindFtps));
    const nextIasKt = tasToIasKt(nextTasKt, FIELD_ELEV_FT);

    const liftoffKias = g.liftoffKias ?? (profile.id === 'CT-102B' ? 70 : 85);
    const rotateStartKias = liftoffKias - 12;
    const toAttitudeDeg = profile.id === 'CT-102B' ? 6.5 : CIRCUIT.takeoffPitchDeg;
    const rotFrac = Math.max(0, Math.min(1, (nextIasKt - rotateStartKias) / Math.max(1, liftoffKias - rotateStartKias)));

    Object.assign(a, {
      x: th.x + ux * g.rollAlongFt,
      y: th.y + uy * g.rollAlongFt,
      alt: FIELD_ELEV_FT,
      headingDeg: rwyHdgDeg,
      trackDeg: rwyHdgDeg,
      gsKt: ftpsToKt(nextGsFtps),
      iasKt: nextIasKt,
      bankDeg: 0,
      climbFtps: 0,
      crabDeg: 0,
      pitchDeg: onGearDeg + (toAttitudeDeg - onGearDeg) * rotFrac,
      pitchRateDps: rotFrac > 0 && rotFrac < 1 ? (toAttitudeDeg - onGearDeg) / 2.0 : 0,
      phase: 'takeoff_roll',
      config: CONFIG.gearTakeOffFlap,
    });

    if (nextIasKt >= liftoffKias || g.rollAlongFt >= rwyLen - 500) {
      const pat = ctx.routeById(g.targetRouteId) ?? ctx.patternFor(a, true) ?? (ctx.fliesPattern1(a) ? setup.routes[0] : null);
      if (!pat) {
        a.active = false;
        delete a.ground;
        delete a.taxiOut;
        return;
      }
      a.routeId = pat.id;
      a.pitchDeg = toAttitudeDeg;
      a.pitchRateDps = 0;
      const rPath = routePath(pat, opt);
      const firstClimbIdx = rPath.points.findIndex((q) => q.phase === 'climb' || q.phase === 'climb_out');
      const minClimbDist = firstClimbIdx >= 0 ? ((rPath.startFt?.[firstClimbIdx] ?? pointDistFt(pat, 0, opt)) + 0.5) : pointDistFt(pat, 0, opt);
      const nearDist = closestDistFt(pat, a, opt, {
        phases: ['climb', 'climb_out'],
        byHeight: true,
        minDistFt: minClimbDist,
        trackDeg: rwyHdgDeg,
      });
      const targetDist = Math.max(nearDist, minClimbDist);
      const pAt = posOnResolvedPath(rPath, pat.points, targetDist);
      const pAhead = posOnResolvedPath(rPath, pat.points, Math.min(rPath.lengthFt, targetDist + 100));
      const legSlope = ((pAhead.alt ?? FIELD_ELEV_FT) - (pAt.alt ?? FIELD_ELEV_FT)) / 100;
      a.climbFtps = Math.max(6, legSlope * Math.max(80, nextGsFtps));
      startJoin(a, pat, targetDist, wind, opt);
      if (a.joinOffset) a.joinOffset.alphaLiftoff = true;
      a.lastLap = 0;
      a.phase = pAt.phase || 'climb';
      a.tag = (firstClimbIdx >= 0 ? rPath.points[firstClimbIdx]?.tag : null) ?? 'climb';
      a.config = CONFIG.gearTakeOffFlap;
      a.command = null;
      ctx.groundStats.groundDepartureCount += 1;
      delete a.ground;
      delete a.taxiOut;
    }
  }

  /** Hold-Short Alpha FIFO release gate + Annex J 1.b calls (TR-265 Slice 4a, TR-266 Slice 4b). */
  function processHoldShortAlphaTick() {
    let hasGround = false;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const ac = ctx.aircraft[i];
      if (ac.active && !ac.landed && ac.ground && ctx.t >= ac.startsAt) { hasGround = true; break; }
    }
    if (!hasGround) return;

    const rwy = ctx.circuitRunway();
    const th = rwy?.th ?? THRESHOLD_29L;
    const up = rwy?.up ?? DEPARTURE_END_29L;
    const rwyLen = rwy?.len ?? Math.hypot(up.x - th.x, up.y - th.y);
    const ux = (up.x - th.x) / rwyLen, uy = (up.y - th.y) / rwyLen;
    const proceduresOnly = setup.proceduresOnly === true;
    const windFromMagDeg = trueToMagnetic(setup.windFromDeg ?? 360);
    const windKt = setup.windKt ?? 0;

    let surfaceBusy = false;
    let nonLuawSurfaceBusy = false;
    let depCorridorBusy = false;
    let pflBlocking = false;
    let pflLuawPreBlocking = false;
    let pflShortFinalCommitted = false;
    let imminentFinal = false;
    let luawImminentFinal = false;
    let perchApproaching = false;
    let shortFinalCommitted = false;
    const pat1 = ctx.routeById('PAT1');
    const pat1Perch = pat1 ? (ctx.innerDownwind(pat1)?.perch ?? pat1.points?.[11] ?? null) : null;

    for (let i = 0; i < ctx.aircraft.length; i++) {
      const b = ctx.aircraft[i];
      if (!b.active || ctx.t < b.startsAt) continue;
      if (b.taxi && b.taxiS < b.taxi.clearS) {
        surfaceBusy = true;
        nonLuawSurfaceBusy = true;
        continue;
      }
      if (b.landed) continue;
      if (b.ground) {
        if (b.ground.stage !== 'hold_short') {
          surfaceBusy = true;
          if (b.ground.stage !== 'line_up_wait') nonLuawSurfaceBusy = true;
        }
        continue;
      }
      if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      const bf = runwayFrameFt(b.x, b.y, th, ux, uy);
      const distToThFt = Math.hypot(b.x - th.x, b.y - th.y);
      const moveId = flownOf(b, 'move')?.route?.id;
      const isOffset = Math.abs(flownOf(b, 'move')?.sideFt ?? 0) >= 250;

      // Condition 3: Active PFL gates:
      //  - Low Key or below (<= 3,900 ft MSL) blocks hold_short release.
      //  - High-Key-to-Low-Key descent also blocks entering line_up_wait from hold_short.
      //  - Already on 29L (line_up_wait) rolls immediately UNLESS PFL is committed on final (pfl_final/roundout/flare or < 0.5 NM).
      const isPfl = Boolean(b.engineFailed || flownOf(b, 'pfl'));
      if (isPfl && !b.pfl?.done) {
        const pflDec = String(b.pfl?.decision ?? '');
        const atOrBelowLk = b.tag === 'low_key' || b.tag === 'final_key' || b.tag === 'false_low_key'
          || b.phase === 'low_key' || b.phase === 'final_key' || b.phase === 'pfl_final'
          || b.pfl?.segment === 'low_key' || b.pfl?.segment === 'final_key' || b.pfl?.segment === 'pfl_final'
          || b.pfl?.segment === 'roundout' || b.pfl?.segment === 'flare'
          || Boolean(b.radio?.pflLkCalled)
          || Boolean(flownOf(b, 'pfl')?.pastLowKey)
          || /^(To Final Key|Wide downwind|False Low Key|To threshold|Final)/i.test(pflDec)
          || (b.alt ?? 9999) <= 3900;
        if (atOrBelowLk) pflBlocking = true;
        const atOrBelowHk = atOrBelowLk
          || b.tag === 'high_key' || b.phase === 'high_key' || b.tag === 'false_high_key'
          || b.pfl?.segment === 'high_key' || b.pfl?.segment === 'false_high_key'
          || Boolean(b.radio?.pflHkCalled)
          || (b.alt ?? 9999) <= FIELD_ELEV_FT + 3100;
        if (atOrBelowHk) {
          pflLuawPreBlocking = true;
          if (setup.towerEarlyPflHold === 'high_key' && setup.proceduresOnly !== true) pflBlocking = true;
        }
        const pflCommitted = b.phase === 'pfl_final'
          || b.pfl?.segment === 'pfl_final' || b.pfl?.segment === 'roundout' || b.pfl?.segment === 'flare'
          || Boolean(b.pfl?.roundOut)
          || (distToThFt < 0.5 * FT_PER_NM && bf.alongFt <= 1500 && (b.alt ?? 9999) <= 3900);
        if (pflCommitted) pflShortFinalCommitted = true;
      }

      // Condition 1: 29L concrete surface occupancy (tg_roll, flare, rollout, or low on-runway approach).
      if (b.phase === 'tg_roll' || b.phase === 'flare' || b.phase === 'rollout') {
        surfaceBusy = true;
        nonLuawSurfaceBusy = true;
      } else if (!isOffset && moveId !== FLOWN_ID.FLY_THROUGH && moveId !== FLOWN_ID.MOVE_OVER_BREAK
        && Math.abs(bf.acrossFt) < 350 && bf.alongFt >= -200 && bf.alongFt <= rwyLen
        && (b.alt ?? 9999) <= FIELD_ELEV_FT + 100
        && (b.phase === 'final' || b.phase === 'straight_in' || moveId === FLOWN_ID.LOW_APPROACH)) {
        surfaceBusy = true;
        nonLuawSurfaceBusy = true;
      }

      // Condition 2: Low departure corridor (< 2,500 ft past departure end / below 2,500 ft MSL or < 600 ft AGL).
      if (!isOffset && moveId !== FLOWN_ID.FLY_THROUGH && moveId !== FLOWN_ID.MOVE_OVER_BREAK
        && Math.abs(bf.acrossFt) < 350 && bf.alongFt >= -200 && bf.alongFt < rwyLen + 2500
        && (b.alt ?? 9999) < FIELD_ELEV_FT + 600
        && (b.phase === 'climb' || b.phase === 'climb_out' || b.phase === 'upwind'
          || b.phase === 'go_around' || moveId === FLOWN_ID.GO_AROUND || moveId === FLOWN_ID.LOW_APPROACH)) {
        depCorridorBusy = true;
      }

      // Condition 4: Arrival corridor gates (including WFO:S2.406 Snowbird-style priority for cleared GULAP inside 5 DME, TR-271):
      //  - Direct hold_short -> takeoff: nearest arriving final/SI/final_turn >= 2.0 NM (or cleared GULAP inside 5.2 NM).
      //  - Entering LUAW from hold_short (~20 s taxi): requires >= 2.5 NM AND no downwind ship <= 1,500 ft of Perch.
      //  - Already in line_up_wait on 29L: expedite takeoff UNLESS arrival is already committed < 0.5 NM (or cleared GULAP < 2.0 NM).
      const isClearedGulap = Boolean(
        b.formation?.coupled && b.formation.role === 'lead'
        && (b.formation.mode === 'gulap' || b.formation.mode === 'gulap_closed')
        && !b.formation.splitDone && !b.formation.gulapBrokeOff
        && (b.formation.gulapCleared || distToThFt <= 5.2 * FT_PER_NM)
        && bf.alongFt <= rwyLen,
      );
      if (isClearedGulap) {
        imminentFinal = true;
        luawImminentFinal = true;
        if (distToThFt < 2.0 * FT_PER_NM) shortFinalCommitted = true;
      }
      const isBreakingOrGoingAround = moveId === FLOWN_ID.BREAKOUT || moveId === FLOWN_ID.CLIMB
        || moveId === FLOWN_ID.GO_AROUND || moveId === FLOWN_ID.FLY_THROUGH
        || moveId === FLOWN_ID.MOVE_OVER || moveId === FLOWN_ID.MOVE_OVER_BREAK;
      const isArriving = !isOffset && !isBreakingOrGoingAround && (
        b.phase === 'final'
        || b.phase === 'straight_in'
        || b.phase === 'final_turn'
        || b.phase === 'flare'
        || b.phase === 'touch_and_go'
      );
      // D-03 (TR-284): derive arrival corridor ceiling from active pattern alt (4,000 ft Published, 5,000 ft on M3·F3).
      const bPatAltFt = pat1 && isHarvardRoute(pat1) ? (harvardFor(pat1).values.patternAltFt ?? PATTERN_ALT_FT) : PATTERN_ALT_FT;
      if (isArriving && bf.alongFt <= 1500 && (b.alt ?? 9999) <= Math.max(PATTERN_ALT_FT, bPatAltFt) + 500) {
        const inLatCorridor = b.phase === 'final_turn' || Math.abs(bf.acrossFt) < 2000;
        if (inLatCorridor && distToThFt < 2.0 * FT_PER_NM) imminentFinal = true;
        if ((b.phase === 'final_turn' || Math.abs(bf.acrossFt) < 2500) && distToThFt < 2.5 * FT_PER_NM) {
          luawImminentFinal = true;
        }
        if (Math.abs(bf.acrossFt) < 1500 && distToThFt < 0.5 * FT_PER_NM) {
          shortFinalCommitted = true;
        }
      }
      if (!isOffset && !isBreakingOrGoingAround && moveId !== FLOWN_ID.EXTEND && b.phase === 'downwind') {
        const bPat = ctx.patternFor(b, true);
        const perchPt = ctx.fliesPattern1(b) ? pat1Perch : (bPat ? ctx.astraPerchOf(bPat) : null);
        if (perchPt && Math.hypot(b.x - perchPt.x, b.y - perchPt.y) <= 1500) {
          perchApproaching = true;
        }
      }
    }

    const waiting = [];
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (a.active && !a.landed && a.ground && ctx.t >= a.startsAt) waiting.push(a);
    }
    waiting.sort((p, q) =>
      (p.ground.slotIdx - q.ground.slotIdx)
      || ((p.ground.waitStartT ?? 0) - (q.ground.waitStartT ?? 0))
      || (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));

    const luawShips = waiting.filter((a) => a.ground.stage === 'line_up_wait');
    const luawShip = luawShips.length === 1 ? luawShips[0] : null;
    if (luawShips.length > 1) nonLuawSurfaceBusy = true;
    // Once ALREADY on 29L (line_up_wait), clear expeditiously as soon as 29L & < 2,500 ft corridor are clear,
    // UNLESS an arrival (< 0.5 NM) or PFL (pfl_final/roundout/flare or < 0.5 NM) is already on committed short final.
    if (luawShip && !nonLuawSurfaceBusy && !depCorridorBusy && !shortFinalCommitted && !pflShortFinalCommitted) {
      const g = luawShip.ground;
      g.stage = 'takeoff_roll';
      g.rollTimeSec = 0;
      g.rollGsFtps = 0;
      g.waitAfterLineUp = false;
      g.clearedT = ctx.t;
      g.clearedCalled = true;
      luawShip.phase = 'takeoff_roll';
      if (ctx.annexJRadioActive()) {
        const ex = formatTakeoffExchange({ id: luawShip.id, windFromMagDeg, windKt, cleared: true, proceduresOnly });
        ctx.emitAnnexJExchange({ parts: g.readyCalled ? ex.parts.slice(1) : ex.parts, isTowerExchange: true }, luawShip);
        g.readyCalled = true;
      }
    }

    let releasedOne = false;
    for (let i = 0; i < waiting.length; i++) {
      const a = waiting[i];
      const g = a.ground;
      if (g.stage !== 'hold_short') continue;
      const eligibleAtBar = g.slotIdx === 0 && !g.advancing && (g.slotPosFt ?? 0) <= 0.5;
      const canRollDirect = !surfaceBusy && !depCorridorBusy && !imminentFinal && !pflBlocking;
      const canLineUpAndWait = !surfaceBusy && depCorridorBusy && !luawImminentFinal && !perchApproaching && !pflLuawPreBlocking;
      if (!releasedOne && eligibleAtBar && (canRollDirect || canLineUpAndWait)) {
        releasedOne = true;
        const canRollNow = canRollDirect;
        if (!g.waitRecorded) {
          g.waitRecorded = true;
          const waitSec = Math.max(0, ctx.t - (Number.isFinite(g.waitStartT) ? g.waitStartT : ctx.t));
          ctx.groundStats.holdShortWaitSumSec += waitSec;
          ctx.groundStats.holdShortWaitSamples += 1;
          if (waitSec > ctx.groundStats.holdShortMaxWaitSec) ctx.groundStats.holdShortMaxWaitSec = waitSec;
        }
        g.stage = 'line_up';
        a.phase = 'line_up';
        g.slotPosFt = 0;
        g.advancing = false;
        g.advanceDistFt = 0;
        g.advanceGsFtps = 0;
        g.taxiOutS = 0;
        a.taxiOut = buildTaxiOutAlpha(0);
        g.waitAfterLineUp = !canRollNow;
        if (canRollNow) {
          g.clearedT = ctx.t;
          g.clearedCalled = true;
        } else {
          g.luawCalled = true;
        }
        if (ctx.annexJRadioActive()) {
          const ex = formatTakeoffExchange({ id: a.id, windFromMagDeg, windKt, cleared: canRollNow, proceduresOnly });
          ctx.emitAnnexJExchange({ parts: g.readyCalled ? ex.parts.slice(1) : ex.parts, isTowerExchange: true }, a);
        }
        g.readyCalled = true;
      } else if (!g.readyCalled && eligibleAtBar) {
        g.readyCalled = true;
        if (ctx.annexJRadioActive()) {
          const ex = formatTakeoffExchange({ id: a.id, windFromMagDeg, windKt, cleared: true, proceduresOnly });
          ctx.emitAnnexJExchange({ parts: ex.parts.slice(0, 1), isTowerExchange: false }, a);
        }
      }
    }
  }

  /**
   * Runway occupancy & 2×2 landing sequence matrix at the low-approach gate (TR-115, TR-234, TR-242, TR-249; the owner 5–6 Dec 2026):
   *  1. 2×2 Landing Sequence Matrix:
   *     - T&G behind STOP: FORBIDDEN whenever any full-stop is rolling on 29L (`b.taxiS < b.taxi.clearS`) or ahead on short final/flare.
   *     - STOP behind STOP: ALLOWED once every rolling full-stop on 29L is >= EVADE.fullStopSpacingFt (2,000 ft WFO AL6.2 day min) past touchdown
   *       and no short-final full-stop is within < 2,000 ft.
   *     - STOP behind T&G and T&G behind T&G (TR-249, the owner's ruling):
   *       ALLOWED once the preceding aircraft is airborne off 29L by the time the trailer crosses the threshold (`tLiftoff <= tToThresh`)
   *       and horizontal separation stays >= 500 ft (`MIN_AIRBORNE_TG_GAP_FT`, est.) now and at projected touchdown (`spacingTick` downwind target stays 2,000 ft).
   *  2. 3-Tier Runway-Only Lane Priority (only low airborne traffic actively over/approaching 29L: < departure end & <= 2,392 ft, est.):
   *     - Rolling full-stop with clear runway air -> Centerline 2,100 ft Low Approach (Tower ON, `tower_low_approach`) / 2,500 ft Go-Around (Tower OFF).
   *     - Low airborne/T&G blocker over 29L -> Move-Over (+897 ft right) if right lane over 29L is clear, else Tower ON Left-of-Left
   *       (-897 ft left, `tower_left_of_left`) ONLY if right lane over 29L is occupied, else 2,500 ft Go-Around.
   */
  function runwayBusyTick() {
    if (noRunwayBusy || setup.noRunwayBusy === true) return;
    const pat = ctx.routeById('PAT1');
    const rwy = ctx.circuitRunway();
    if (!pat || !rwy) return;
    const th = rwy.th, up = rwy.up, ux = (up.x - th.x) / rwy.len, uy = (up.y - th.y) / rwy.len;
    const rwyTrack = compassDegFromVector(ux, uy);
    const touchdownFt = NUMBER_BASE_PAST_THRESHOLD_FT + TOUCHDOWN_PAST_NUMBERS_FT;
    const RWY_LOW_ALT_FT = THRESHOLD_DATA_ELEV_FT + 500; // <= ~2,392 ft MSL (est.): strictly low runway corridor, never high departures
    const fullStopsOnRwy = ctx.aircraft.filter((b) => b.taxi && b.active && b.taxiS < b.taxi.clearS)
      .sort((p, q) => p.taxiS - q.taxiS);
    const towerOn = setup.proceduresOnly !== true;
    const opt = ctx.routeOptions();
    const tdAlongOf = (ac) => {
      const rt = ctx.routeOf(ac);
      const tdRt = rt && ctx.isStraightIn(rt) ? rt : (ctx.patternFor(ac) ?? rt);
      const last = tdRt ? routePath(tdRt, opt).points.at(-1) : null;
      return last && Number.isFinite(last.x) && Number.isFinite(last.y)
        ? Math.max(0, Math.min(touchdownFt, legOffsetsFt(th, up, last).alongFt))
        : touchdownFt;
    };

    for (const a of ctx.aircraft) {
      if (!a.active || a.landed || a.taxi || a.ground || ctx.t < a.startsAt || !Number.isFinite(a.x) || !Number.isFinite(a.y) || isCoupledWingman(a)) continue;
      const extending = a.flown?.route?.id === FLOWN_ID.EXTEND;
      const spacingMove = a.spacing?.deconflict?.move;
      const isPracticePfl = Boolean(flownOf(a, 'pfl')?.practice);
      if ((a.flown && !extending && !isPracticePfl) || (a.engineFailed && !isPracticePfl) || (spacingMove && spacingMove !== 'extend_downwind' && spacingMove !== 'pilot_variation')) continue;
      const { alongFt: along, acrossFt: across } = runwayFrameFt(a.x, a.y, th, ux, uy);
      const off = Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack));
      const route = ctx.routeOf(a);
      const onFinal = (a.phase === 'final' && (extending || (route && route.id === ctx.patternFor(a)?.id)))
        || (ctx.isStraightIn(route) && linedUp(across, off, { maxAcrossFt: 2000, maxOffDeg: 30 }))
        || (isPracticePfl && linedUp(across, off, { maxAcrossFt: 1000, maxOffDeg: 30 }) && (a.alt ?? 9999) <= PFL.gateAltFt + 60);
      if (!onFinal || along <= -RANDOM.lowApproachFt || along >= touchdownFt || (a.alt ?? 0) > 2750) continue;

      const aTdAlongFt = tdAlongOf(a);
      const aGsFtps = ktToFtps(a.gsKt ?? a.iasKt ?? 100);
      const aTdKias = ctx.fliesPattern1(a) ? CIRCUIT.touchdownKias : ASTRA_TOUCHDOWN_KIAS;
      const aPat = ctx.patternFor(a);
      const aThreshKias = ctx.fliesPattern1(a)
        ? (aPat ? harvardFor(aPat).numbers.thresholdKias : CIRCUIT.thresholdKias)
        : (aPat ? astraFor(aPat).numbers.thresholdKias : 80);
      const aWindShiftFtps = aGsFtps - ktToFtps(a.iasKt ?? 100);
      const aThreshGsFtps = Math.max(60, ktToFtps(Math.min(a.iasKt ?? aThreshKias, aThreshKias)) + aWindShiftFtps);
      const aTdGsFtps = Math.max(60, ktToFtps(aTdKias) + aWindShiftFtps);
      const aFlareAlongFt = 0; // matches circuit.js alongNow >= 0 flare gate (TR-243)
      const aAppGsFtps = Math.max(60, 0.5 * (aGsFtps + aThreshGsFtps));
      const aFlareGsFtps = Math.max(60, 0.4 * aThreshGsFtps + 0.6 * aTdGsFtps);
      const toFlareFt = Math.max(0, aFlareAlongFt - along);
      const inFlareFt = Math.max(0, aTdAlongFt - Math.max(along, aFlareAlongFt));
      const tToThresh = toFlareFt / aAppGsFtps;
      const tToTd = tToThresh + inFlareFt / aFlareGsFtps;

      // 1. Check rolling full-stop blockers on 29L (TR-242): trailing STOP needs >= 2,000 ft projected rollout clearance
      //    by touchdown (projecting lead rollout forward over tToTd via taxiStep); T&G needs empty runway.
      const projRolloutS = (b) => {
        let sProj = b.taxiS;
        for (let rem = tToTd; rem > 0; rem -= 0.5) sProj = taxiStep(b.taxi, sProj, Math.min(0.5, rem)).s;
        return sProj;
      };
      const fullStopBlocker = a.intent === 'full_stop'
        ? (fullStopsOnRwy.find((b) => b !== a && !isFormationProtectedPair(a, b, ctx.t) && projRolloutS(b) < EVADE.fullStopSpacingFt) ?? null)
        : (fullStopsOnRwy.find((b) => b !== a && !isFormationProtectedPair(a, b, ctx.t)) ?? null);

      // 2. Check strictly low airborne traffic actively over/approaching 29L (< departure end & <= RWY_LOW_ALT_FT, TR-242).
      let shortFinalFullStopBlocker = null, shortFinalFullStopAlong = Infinity;
      let tgBlocker = null, tgBlockerAlong = Infinity;
      let centrelineAirBlocker = null, centrelineAirAlong = Infinity;
      let rightLaneOccupied = false;
      let leftLaneOccupied = false;

      for (const b of ctx.aircraft) {
        if (b === a || !b.active || b.landed || b.taxi || ctx.t < b.startsAt || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
        if (isFormationProtectedPair(a, b, ctx.t)) continue;
        const bMove = flownOf(b, 'move');
        const bMoveId = bMove?.route?.id;
        if (bMoveId === FLOWN_ID.FLY_THROUGH || bMoveId === FLOWN_ID.MOVE_OVER_BREAK) continue;
        const bSideFt = bMove?.sideFt ?? 0;
        const bIsOffset = bMoveId === FLOWN_ID.MOVE_OVER || (bMoveId === FLOWN_ID.LOW_APPROACH && Math.abs(bSideFt) >= 250);
        const bf = legOffsetsFt(th, up, b);
        // A faster aircraft already sent to the lane, still high and well back, that would run this one down in it.
        const bRunsDown = bIsOffset && !b.ground && bf.alongFt <= along && bf.alongFt > along - LANE_LOOK_BACK_FT
          && ctx.wouldRunDownInLane(a, { alongFt: along }, b, bf);
        if (!bRunsDown && (b.alt ?? 0) > RWY_LOW_ALT_FT) continue;
        if (b.ground) {
          if (b.ground.stage === 'hold_short') continue;
          if (bf.alongFt > along - 500 && bf.alongFt < rwy.len && Math.abs(bf.crossFt) <= 260) {
            if (bf.alongFt < centrelineAirAlong) {
              centrelineAirBlocker = b;
              centrelineAirAlong = bf.alongFt;
            }
            if (bf.alongFt < tgBlockerAlong) {
              tgBlocker = b;
              tgBlockerAlong = bf.alongFt;
            }
          }
          continue;
        }
        if (bf.alongFt < rwy.len && (bRunsDown || bf.alongFt > along - 1500)) {
          if ((bf.crossFt >= 250 && bf.crossFt <= EVADE.moveOverFt + 450)
            || (bIsOffset && bSideFt > 250)) {
            rightLaneOccupied = true;
          }
          if ((bf.crossFt <= -250 && bf.crossFt >= -(EVADE.moveOverFt + 450))
            || (bIsOffset && bSideFt < -250)) {
            leftLaneOccupied = true;
          }
        }
        const bAhead = bf.alongFt > along;
        const bGoAroundAbeam = bf.alongFt > along - 500 && b.phase !== 'final' && b.phase !== 'straight_in';
        if (!bIsOffset && (bAhead || bGoAroundAbeam) && bf.alongFt < rwy.len && Math.abs(bf.crossFt) < 250) {
          if (bf.alongFt < centrelineAirAlong) {
            centrelineAirBlocker = b;
            centrelineAirAlong = bf.alongFt;
          }
        }
        const bOff = Math.abs(wrapDeg180((b.trackDeg ?? b.headingDeg ?? rwyTrack) - rwyTrack));
        if (!bIsOffset && Math.abs(bf.crossFt) < 250 && bf.alongFt > along && bf.alongFt < rwy.len && bOff < 60) {
          // Trailing T&G is forbidden behind an imminent short-final/flare full stop on 29L (TR-242).
          if (a.intent !== 'full_stop' && b.intent === 'full_stop' && (b.phase === 'final' || b.phase === 'straight_in')) {
            if (bf.alongFt < shortFinalFullStopAlong) {
              shortFinalFullStopBlocker = b;
              shortFinalFullStopAlong = bf.alongFt;
            }
          }
          const bGsFtps = ktToFtps(b.gsKt ?? b.iasKt ?? 85);
          const gapNowFt = bf.alongFt - along;
          if (b.intent === 'full_stop') {
            const bAlongAtTd = bf.alongFt + bGsFtps * tToTd;
            const gapAtTdFt = bAlongAtTd - aTdAlongFt;
            if (gapAtTdFt < EVADE.fullStopSpacingFt || (along >= 0 && gapNowFt < EVADE.fullStopSpacingFt)) {
              if (bf.alongFt < tgBlockerAlong) {
                tgBlocker = b;
                tgBlockerAlong = bf.alongFt;
              }
            }
          } else {
            // TR-249 (the owner's ruling): "as soon as the other aircraft is airborne its good to go"
            // Clear to land once `b` is airborne off 29L by the time `a` crosses the threshold (`tLiftoff <= tToThresh`)
            // and maintains >= 500 ft horizontal separation now and through touchdown.
            const bIsClimbPhase = b.phase === 'climb' || b.phase === 'climb_out' || b.phase === 'go_around';
            const bAirborneOffRwy = bIsClimbPhase && (b.alt ?? 0) > THRESHOLD_DATA_ELEV_FT + 5;
            const bAccelFtps2 = ctx.fliesPattern1(b) ? 7.4 : 3.5; // full-power T&G climb-out accel (~7.4 ft/s² CT-156, ~3.5 ft/s² CT-102B, est.)
            const bClimbKias = ctx.fliesPattern1(b) ? CIRCUIT.climbKias : 100;
            const windShiftFtps = bGsFtps - ktToFtps(b.iasKt ?? 85);
            const bMaxGsFtps = Math.max(bGsFtps, ktToFtps(bClimbKias) + windShiftFtps);
            const bTdAlongFt = tdAlongOf(b);
            const bTdKias = ctx.fliesPattern1(b) ? CIRCUIT.touchdownKias : ASTRA_TOUCHDOWN_KIAS;
            const bRotKias = ctx.fliesPattern1(b) ? CIRCUIT.tgRotateKias : ASTRA_TG_ROTATE_KIAS;
            const bTgRollSec = CIRCUIT.tgRollSec;
            const bRollAvgGsFtps = Math.max(60, ktToFtps(0.5 * (bTdKias + bRotKias)) + windShiftFtps);
            const bAlreadyOnOrPastRwy = bIsClimbPhase || b.phase === 'touch_and_go';
            const tBeforeTd = bAlreadyOnOrPastRwy ? 0 : Math.max(0, (bTdAlongFt - bf.alongFt) / Math.max(80, bGsFtps));
            let tLiftoff;
            if (bAirborneOffRwy) {
              tLiftoff = 0;
            } else if (bIsClimbPhase) {
              // Just rotated (0..5 ft AGL): remaining climb to +5 ft AGL, never a fresh full ground roll.
              tLiftoff = Math.max(0.05, (THRESHOLD_DATA_ELEV_FT + 5 - (b.alt ?? THRESHOLD_DATA_ELEV_FT)) / Math.max(8, b.climbFtps ?? 12));
            } else if (b.phase === 'touch_and_go') {
              const bLiftoffAlongFt = bTdAlongFt + bRollAvgGsFtps * bTgRollSec;
              tLiftoff = Math.max(0.25, Math.min(bTgRollSec, (bLiftoffAlongFt - bf.alongFt) / Math.max(60, bGsFtps)));
            } else {
              tLiftoff = tBeforeTd + bTgRollSec;
            }
            const bRt = ctx.routeOf(b);
            const bRailKt = bIsClimbPhase && b.joinOffset && bRt && !b.flown
              ? (posOnRoute(bRt, b.distFt ?? 0, opt)?.kt ?? b.iasKt ?? 85)
              : (b.iasKt ?? 85);
            const bClimbStartGsFtps = bIsClimbPhase
              ? Math.min(bMaxGsFtps, Math.max(bGsFtps, ktToFtps(bRailKt) + windShiftFtps))
              : Math.min(bMaxGsFtps, Math.max(bRollAvgGsFtps, ktToFtps(bRotKias) + windShiftFtps));
            const tApp = Math.min(tToTd, tBeforeTd);
            const tRoll = bIsClimbPhase ? 0 : Math.max(0, Math.min(tToTd, tLiftoff) - tBeforeTd);
            const tClimb = bIsClimbPhase ? tToTd : Math.max(0, tToTd - Math.max(tBeforeTd, tLiftoff));
            const tToMax = Math.min(tClimb, Math.max(0, bMaxGsFtps - bClimbStartGsFtps) / bAccelFtps2);
            const tCruise = tClimb - tToMax;
            const bAdvanceFt = bGsFtps * tApp
              + bRollAvgGsFtps * tRoll
              + bClimbStartGsFtps * tToMax + 0.5 * bAccelFtps2 * tToMax * tToMax
              + bMaxGsFtps * tCruise;
            const MIN_AIRBORNE_TG_GAP_FT = 500; // horizontal NMAC safety floor (TR-Q11, est.)
            const bAlongAtTd = bf.alongFt + bAdvanceFt;
            const gapAtTdFt = bAlongAtTd - aTdAlongFt;
            if (tLiftoff > tToThresh || gapNowFt < MIN_AIRBORNE_TG_GAP_FT || gapAtTdFt < MIN_AIRBORNE_TG_GAP_FT) {
              if (bf.alongFt < tgBlockerAlong) {
                tgBlocker = b;
                tgBlockerAlong = bf.alongFt;
              }
            }
          }
        }
      }

      const effectiveFullStopBlocker = fullStopBlocker ?? shortFinalFullStopBlocker;
      if (!effectiveFullStopBlocker && !tgBlocker) continue;
      if (a.random) a.random.lowApproach = false;
      const isFormationLead = Boolean(a.formation?.coupled && a.formation.role === 'lead');
      const isWingLandingFlight = isFormationLead && a.formation.mode === 'si_wing_landing';
      const busyRadioId = isFormationLead ? `${a.id} flight` : a.id;
      const busyGearPhrase = isWingLandingFlight ? 'six green' : 'three green';
      if (isPracticePfl) {
        clearPfl(a);
        a.config = undefined;
        a.tag = undefined;
      }

      // Case A: Low airborne/T&G traffic actively over 29L (< departure end & <= RWY_LOW_ALT_FT) -> Move-Over (+897 ft) / Left-of-Left (-897 ft, Tower ON) / Go-Around.
      if (tgBlocker || centrelineAirBlocker) {
        const blocker = tgBlocker ?? centrelineAirBlocker ?? effectiveFullStopBlocker;
        if (!rightLaneOccupied) {
          ctx.startMoveOver(a, EVADE.moveOverFt);
          if (towerOn) {
            ctx.setDeconflictTag(a, { move: 'move_over', layer: 'tower', rule: 'tower move over between runways (runway busy)', with: blocker.id });
            if (ctx.annexJRadioActive() && !a.radio?.rwyBusyClearanceSent) {
              const rr = groupOf(a, 'radio');
              rr.rwyBusyClearanceSent = 1;
              rr.continueIssued = 0;
              ctx.purgeQueuedExchangesFor(a.id);
              const ex = formatFinalTurn90Exchange({ id: busyRadioId, lowApproach: true, clearance: 'move_over', gearPhrase: busyGearPhrase, windFromMagDeg: trueToMagnetic(setup.windFromDeg ?? 360), windKt: setup.windKt ?? 0, proceduresOnly: false });
              ctx.emitAnnexJExchange({ parts: ex.parts.slice(1), isTowerExchange: true }, a);
            }
            if (hotSpotLog?.onTowerDecision) {
              hotSpotLog.onTowerDecision(ctx.t, a, blocker, {
                decision: 'tower_move_over',
                minGapFt: Math.round(Math.hypot(a.x - blocker.x, a.y - blocker.y)),
                conflictSource: 'runway_busy',
              });
            }
          } else {
            ctx.setDeconflictTag(a, { move: 'move_over', layer: 'spacing', rule: 'runway busy (move over)', with: blocker.id });
            if (hotSpotLog) hotSpotLog.onSpacing(ctx.t, a, blocker, 'runway_busy', { rule: 'runway busy (move over)', meta: { moveOver: true, manoeuvre: 'move_over' } });
          }
        } else if (towerOn && !leftLaneOccupied) {
          ctx.startLowApproach(a, -EVADE.moveOverFt);
          ctx.setDeconflictTag(a, { move: 'move_over_left', layer: 'tower', rule: 'tower low approach left of left (runway busy)', with: blocker.id });
          if (ctx.annexJRadioActive() && !a.radio?.rwyBusyClearanceSent) {
            const rr = groupOf(a, 'radio');
            rr.rwyBusyClearanceSent = 1;
            rr.continueIssued = 0;
            ctx.purgeQueuedExchangesFor(a.id);
            const ex = formatFinalTurn90Exchange({ id: busyRadioId, lowApproach: true, clearance: 'left_of_left', gearPhrase: busyGearPhrase, windFromMagDeg: trueToMagnetic(setup.windFromDeg ?? 360), windKt: setup.windKt ?? 0, proceduresOnly: false });
            ctx.emitAnnexJExchange({ parts: ex.parts.slice(1), isTowerExchange: true }, a);
          }
          if (hotSpotLog?.onTowerDecision) {
            hotSpotLog.onTowerDecision(ctx.t, a, blocker, {
              decision: 'tower_left_of_left',
              minGapFt: Math.round(Math.hypot(a.x - blocker.x, a.y - blocker.y)),
              conflictSource: 'runway_busy',
            });
          }
        } else {
          ctx.startGoAround(a);
          ctx.setDeconflictTag(a, { move: 'go_around', layer: 'spacing', rule: 'runway busy (go-around)', with: blocker.id });
          if (hotSpotLog) hotSpotLog.onSpacing(ctx.t, a, blocker, 'runway_busy', { rule: 'runway busy (go-around)', meta: { manoeuvre: 'go_around' } });
        }
        continue;
      }

      // Case B: Blocked ONLY by full-stop on 29L (runway air is clear) -> Tower ON: 2,100 ft centerline Low Approach (TR-240 Tier 2a); Tower OFF: 2,500 ft Go-Around.
      if (towerOn) {
        ctx.startLowApproach(a, 0);
        ctx.setDeconflictTag(a, { move: 'low_approach', layer: 'tower', rule: 'tower low approach (runway busy)', with: effectiveFullStopBlocker.id });
        if (ctx.annexJRadioActive() && !a.radio?.rwyBusyClearanceSent) {
          const rr = groupOf(a, 'radio');
          rr.rwyBusyClearanceSent = 1;
          rr.continueIssued = 0;
          ctx.purgeQueuedExchangesFor(a.id);
          const ex = formatFinalTurn90Exchange({ id: busyRadioId, lowApproach: true, clearance: 'low_approach', gearPhrase: busyGearPhrase, windFromMagDeg: trueToMagnetic(setup.windFromDeg ?? 360), windKt: setup.windKt ?? 0, proceduresOnly: false });
          ctx.emitAnnexJExchange({ parts: ex.parts.slice(1), isTowerExchange: true }, a);
        }
        if (hotSpotLog?.onTowerDecision) {
          hotSpotLog.onTowerDecision(ctx.t, a, effectiveFullStopBlocker, {
            decision: 'tower_low_approach',
            minGapFt: Math.round(Math.hypot(a.x - effectiveFullStopBlocker.x, a.y - effectiveFullStopBlocker.y)),
            conflictSource: 'runway_busy',
          });
        }
      } else {
        ctx.startGoAround(a);
        ctx.setDeconflictTag(a, { move: 'go_around', layer: 'spacing', rule: 'runway busy (go-around)', with: effectiveFullStopBlocker.id });
        if (hotSpotLog) hotSpotLog.onSpacing(ctx.t, a, effectiveFullStopBlocker, 'runway_busy', { rule: 'runway busy (go-around)', meta: { manoeuvre: 'go_around', towerCalled: false } });
      }
    }
  }

  /**
   * The Grob's speeds along its straight-in route `route`, joined `fromFt` along it at `fromKias` (TR-186 (N1), TR-183).
   */
  function astraSpeedsOn(route, fromFt, fromKias, si) {
    const opt = ctx.routeOptions();
    const at = [[fromFt, fromKias]];
    const add = (d, kias) => { if (Number.isFinite(d) && d > at[at.length - 1][0] + 1) at.push([d, kias]); };
    const index = (label) => route.points.findIndex((p) => p?.label === label);
    const midIdx = index('Entry Mid');
    if (midIdx > 0) {
      const midDist = pointDistFt(route, midIdx, opt);
      if (fromFt < midDist - 1) add(midDist, route.points[midIdx]?.kt ?? fromKias);
    }
    if (index('Glide path') > 0) add(pointDistFt(route, index('Glide path'), opt), si.glideKias);
    if (index('Window') > 0) add(pointDistFt(route, index('Window'), opt), si.glideKias);
    const tdKias = si.touchdownKias ?? ASTRA_TOUCHDOWN_KIAS;
    const roIdx = index('Round-out');
    const flIdx = index('Flare');
    if (roIdx > 0) add(pointDistFt(route, roIdx, opt), si.thresholdKias);
    else add(closestDistFt(route, THRESHOLD_29L, opt), si.thresholdKias);
    if (flIdx > 0) add(pointDistFt(route, flIdx, opt), Math.round((si.thresholdKias + tdKias) / 2));
    add(routeLengthFt(route, opt), tdKias);
    return Object.freeze({ routeId: route.id, at: Object.freeze(at.map((q) => Object.freeze(q))) });
  }

  /** On joining `route` at `fromFt`: a Grob joining a straight-in flies its own speeds there (astraSpeedsOn); otherwise none. */
  function setOwnSpeeds(a, route, fromFt) {
    const pat = ctx.patternFor(a);
    if (ctx.isAstraPattern(pat) && ctx.isStraightIn(route)) a.ownSpeeds = astraSpeedsOn(route, fromFt, a.iasKt ?? a.kt ?? 120, astraFor(pat).numbers.straightIn);
    else if (a.ownSpeeds) delete a.ownSpeeds;
  }

  /**
   * Where an aircraft will be each second, `secs` seconds on, along `legs` in turn.
   */
  function aheadEachSecond(legs, secs) {
    const wind = ctx.windNow();
    const out = [];
    let i = 0, d = legs[0].fromFt(null);
    while (out.length <= secs) {
      const leg = legs[i];
      const p = posOnRoute(leg.route, d, leg.options);
      out.push({ x: p.x, y: p.y, shared: Boolean(leg.shared(p, d)) });
      const wt = windTriangle(p.headingDeg ?? 0, iasToTasKt(leg.kias?.(d) ?? p.kt ?? 120, p.alt ?? PATTERN_ALT_FT), wind.windFromDeg, wind.windKt);
      d += ktToFtps(Math.max(40, wt.groundSpeedKt));
      const endFt = routeLengthFt(leg.route, leg.options);
      if (d < endFt) continue;
      if (i + 1 >= legs.length) break;
      const e = posOnRoute(leg.route, endFt, leg.options);
      i++;
      d = legs[i].fromFt(e) + (d - endFt);
    }
    return out;
  }

  /**
   * A CT-156 straight-in's legs ahead for the approval (TR-184: "an aircraft on ENT2 or flying the straight-in"): one on
   * its straight-in route, or flying the straight-in from its outer downwind and then joining it; on the shared base or
   * final from its base leg ("Entry Mid") to the threshold. Null for anyone else.
   */
  function harvardStraightInLegs(h) {
    const opt = ctx.routeOptions();
    const sharedOn = (r) => {
      const fromFt = pointDistFt(r, Math.max(1, r.points.findIndex((p) => p?.label === 'Entry Mid')), opt);
      const thFt = closestDistFt(r, THRESHOLD_29L, opt);
      return (p, d) => d >= fromFt && d < thFt;
    };
    const move = flownOf(h, 'move');
    if (move?.route?.id === FLOWN_ID.STRAIGHT_IN) {
      const to = ctx.routeById(move.joinId);
      return [
        { route: move.route, options: flownRouteOptions, fromFt: () => h.distFt ?? 0, shared: () => false },
        ...(ctx.isStraightIn(to) ? [{ route: to, options: opt, fromFt: (e) => closestDistFt(to, e, opt), shared: sharedOn(to) }] : []),
      ];
    }
    const r = ctx.routeOf(h);
    if (h.flown || !ctx.isStraightIn(r)) return null;
    return [{ route: r, options: opt, fromFt: () => h.distFt ?? 0, shared: sharedOn(r) }];
  }

  /**
   * Projected merge-window legs for Grob SI ATC approval (TR-184, RULE-07a, BUG-26):
   * Realistic human Tower default (`checkOhb = false`, `towerCheckOhbForGrobSi` off): checks traffic already on or
   * turning/committed onto the Straight-In (`harvard_si`, `onSiPattern` Harvard on outer downwind, and other `grob_si`) —
   * never a 4-minute OHB crystal-ball projection. When opt-in `checkOhb === true` (Phase 2 `'si_plus_ohb_predict'`),
   * also projects Harvard OHB/ENT1/EXTEND_FLOWN and active flown paths (`h.flown`, BUG-26).
   */
  function grobSiConflictLegs(h, checkOhb) {
    const opt = ctx.routeOptions();
    if (ctx.fliesPattern1(h)) {
      const siLegs = harvardStraightInLegs(h);
      if (siLegs) return { legs: siLegs, source: 'harvard_si' };
      const pat = ctx.routeById('PAT1');
      if (!pat) return null;
      const r = ctx.routeOf(h);
      // RULE-07a & BUG-26 (d): a Harvard committed to the SI pattern on outer_downwind projects onto ENT2, not OHB.
      if (!h.flown && ctx.onSiPattern(h) && r?.id === pat.id && h.phase === 'outer_downwind') {
        const ent2 = ctx.routeById('ENT2');
        if (ent2 && ctx.isStraightIn(ent2)) {
          const descent = buildDownwindStraightIn(pat.points, ctx.stateOf(h), ctx.windNow(), ent2, { plannedTurn: straightInTurnsFor(opt) });
          if (descent?.length) {
            const fromFt = pointDistFt(ent2, Math.max(1, ent2.points.findIndex((p) => p?.label === 'Entry Mid')), opt);
            const thFt = closestDistFt(ent2, THRESHOLD_29L, opt);
            return {
              source: 'harvard_si',
              legs: [
                { route: { id: FLOWN_ID.STRAIGHT_IN, kind: 'flown', points: descent }, options: flownRouteOptions, fromFt: () => 0, shared: () => false },
                { route: ent2, options: opt, fromFt: (e) => closestDistFt(ent2, e, opt), shared: (p, d) => d >= fromFt && d < thFt },
              ],
            };
          }
        }
      }
      if (!checkOhb) return null;
      const patLenFt = routeLengthFt(pat, opt);
      if (!(patLenFt > 0)) return null;
      const sharedFinal = (p) => p.phase === 'final_turn' || p.phase === 'final';
      const move = flownOf(h, 'move');
      if (move?.route?.id === FLOWN_ID.EXTEND) {
        return {
          source: 'harvard_extend',
          legs: [
            { route: move.route, options: flownRouteOptions, fromFt: () => h.distFt ?? 0, shared: sharedFinal },
            { route: pat, options: opt, fromFt: (e) => closestDistFt(pat, e, opt, { byHeight: true }), shared: sharedFinal },
          ],
        };
      }
      // BUG-26 (d) & Q1: under opt-in OHB prediction, project flown moves (fly-through, go-around, low approach, move-over, closed) onto PAT1.
      if (move?.route && (move.route.id === FLOWN_ID.FLY_THROUGH || move.route.id === FLOWN_ID.GO_AROUND || move.route.id === FLOWN_ID.LOW_APPROACH || move.route.id === FLOWN_ID.MOVE_OVER || move.route.id === FLOWN_ID.CLOSED)) {
        return {
          source: 'harvard_ohb',
          legs: [
            { route: move.route, options: flownRouteOptions, fromFt: () => h.distFt ?? 0, shared: () => false },
            { route: pat, options: opt, fromFt: (e) => closestDistFt(pat, e, opt, { byHeight: true }), shared: sharedFinal },
          ],
        };
      }
      if (h.flown) return null;
      if (r && r.kind === 'entry' && +r.mergeIndex > 0) {
        return {
          source: 'harvard_ent1',
          legs: [
            { route: r, options: opt, fromFt: () => h.distFt ?? 0, shared: () => false },
            { route: pat, options: opt, fromFt: (e) => closestDistFt(pat, e, opt), shared: sharedFinal },
          ],
        };
      }
      if (r?.id === pat.id && (h.phase === 'outer_downwind' || h.phase === 'crosswind')) {
        const curMod = ((h.distFt ?? 0) % patLenFt + patLenFt) % patLenFt;
        return {
          source: 'harvard_ohb',
          legs: [{ route: pat, options: opt, fromFt: () => curMod, shared: sharedFinal }],
        };
      }
      return null;
    }
    // RULE-07a: ALWAYS check other Grobs already on or turning onto Straight-In (even under SI-only default!).
    const gPat = ctx.patternFor(h);
    const gDesign = ctx.isAstraPattern(gPat) ? astraFor(gPat) : null;
    const sharedGrobSi = (r) => {
      const fromFt = pointDistFt(r, Math.max(1, r.points.findIndex((p) => p?.label === 'Entry Mid')), opt);
      const thFt = closestDistFt(r, THRESHOLD_29L, opt);
      return (p, d) => d >= fromFt && d < thFt;
    };
    const move = flownOf(h, 'move');
    if (move?.route?.id === FLOWN_ID.STRAIGHT_IN) {
      const to = ctx.routeById(move.joinId);
      const endPt = move.route.points?.[move.route.points.length - 1];
      const joinFt = ctx.isStraightIn(to) && endPt ? closestDistFt(to, endPt, opt) : 0;
      const own = ctx.isStraightIn(to) && endPt && gDesign
        ? { ownSpeeds: astraSpeedsOn(to, joinFt, endPt.kt ?? gDesign.numbers.outerKias, gDesign.numbers.straightIn) }
        : null;
      return {
        source: 'grob_si',
        legs: [
          { route: move.route, options: flownRouteOptions, fromFt: () => h.distFt ?? 0, shared: (p) => p.tag === ASTRA_SI_BASE_TAG },
          ...(ctx.isStraightIn(to) ? [{ route: to, options: opt, fromFt: (e) => closestDistFt(to, e, opt), kias: own ? (d) => ownKiasAt(own, to, d) : undefined, shared: sharedGrobSi(to) }] : []),
        ],
      };
    }
    const r = ctx.routeOf(h);
    if (h.flown || !ctx.isStraightIn(r)) return null;
    return {
      source: 'grob_si',
      legs: [{ route: r, options: opt, fromFt: () => h.distFt ?? 0, kias: h.ownSpeeds ? (d) => ownKiasAt(h, r, d) : undefined, shared: sharedGrobSi(r) }],
    };
  }

  /**
   * Approval by spacing (TR-184; AIF 26-02 Amdt 2 para 3h.ii; RULE-07a, RULE-07b, BUG-26): the sim plays a realistic
   * human Tower at the Grob's descent decision. Defaults to SI-only (`towerCheckOhbForGrobSi = false`), preserving
   * unconditional Harvard SI priority and tightening `si_approved_busy` to <= 3,500 ft OR <= 25 s arrival delta OR
   * shared Straight-In traffic within 1 NM (est.).
   */
  function astraStraightInApproval(a, si, flight) {
    // "Procedures only" (TR-185; map ticket 26): no tower, so the Grob descends at its point as the CT-156s do.
    if (setup.proceduresOnly === true) return { approved: true, proceduresOnly: true };
    const spacingFt = setup.grobStraightInSpacingFt ?? DEFAULT_GROB_SI_SPACING_FT;
    const siPolicy = setup.towerGrobSiPolicy ?? (setup.towerCheckOhbForGrobSi === true ? 'si_plus_ohb_predict' : 'si_only');
    const checkOhb = siPolicy === 'si_plus_ohb_predict' || setup.towerCheckOhbForGrobSi === true;
    if (siPolicy === 'si_plus_circuit_cap') {
      const cap = (Number.isInteger(setup.towerGrobSiCircuitCap) && setup.towerGrobSiCircuitCap >= 1)
        ? setup.towerGrobSiCircuitCap
        : POLICY_DEFAULTS.towerGrobSiCircuitCap;
      let count = 0;
      let nearestShipId = null;
      let nearestDist = Infinity;
      for (const h of ctx.aircraft) {
        if (h === a || !h.active || h.landed || h.ground || h.onGround || h.taxi || ctx.t < h.startsAt) continue;
        const mId = flownOf(h, 'move')?.route?.id;
        if (mId === FLOWN_ID.BREAKOUT || mId === FLOWN_ID.FLY_THROUGH) continue;
        const ph = h.phase;
        if (ph === 'break' || ph === 'downwind' || ph === 'final_turn' || ph === 'final' || ph === 'straight_in') {
          count++;
          if (Number.isFinite(h.x) && Number.isFinite(h.y) && Number.isFinite(a.x) && Number.isFinite(a.y)) {
            const dFt = Math.hypot(h.x - a.x, h.y - a.y);
            if (dFt < nearestDist) { nearestDist = dFt; nearestShipId = h.id; }
          } else if (!nearestShipId) {
            nearestShipId = h.id;
          }
        }
      }
      if (count >= cap) {
        return {
          approved: false,
          with: nearestShipId,
          gapFt: 0,
          inSec: 0,
          conflictSource: 'circuit_cap',
          conflictingTrafficCount: count,
        };
      }
    }
    const others = [];
    for (const h of ctx.aircraft) {
      if (h === a || !h.active || h.landed || ctx.t < h.startsAt || !Number.isFinite(h.x) || !Number.isFinite(h.y)) continue;
      const spec = grobSiConflictLegs(h, checkOhb);
      if (spec?.legs) others.push({ h, legs: spec.legs, source: spec.source });
    }
    if (!others.length || !(spacingFt > 0)) return { approved: true };
    const opt = ctx.routeOptions();
    const end = flight[flight.length - 1];
    const joinFt = closestDistFt(si, end, opt);
    const thFt = closestDistFt(si, THRESHOLD_29L, opt);
    const own = { ownSpeeds: astraSpeedsOn(si, joinFt, end.kt, astraFor(ctx.patternFor(a)).numbers.straightIn) };
    const grob = aheadEachSecond([
      { route: { id: FLOWN_ID.STRAIGHT_IN, kind: 'flown', points: flight }, options: flownRouteOptions, fromFt: () => 0, shared: (p) => p.tag === ASTRA_SI_BASE_TAG },
      { route: si, options: opt, fromFt: () => joinFt, kias: (d) => ownKiasAt(own, si, d), shared: (p, d) => d < thFt },
    ], SI_APPROVAL_AHEAD_SEC);
    let grobThSec = -1;
    for (let k = grob.length - 1; k >= 0; k--) { if (grob[k].shared) { grobThSec = k; break; } }
    let bestRefusal = null;
    let refusalCount = 0;
    let bestTraffic = null;
    let judgedCount = 0;
    for (const { h, legs, source } of others) {
      const ahead = aheadEachSecond(legs, SI_APPROVAL_AHEAD_SEC);
      let shipMinGap = Infinity;
      let shipMinK = -1;
      let lastSharedK = -1;
      let aheadThSec = -1;
      for (let k = ahead.length - 1; k >= 0; k--) { if (ahead[k].shared) { aheadThSec = k; break; } }
      for (let k = 0; k < grob.length && k < ahead.length; k++) {
        if (!grob[k].shared || !ahead[k].shared) continue;
        lastSharedK = k;
        const gapFt = Math.hypot(grob[k].x - ahead[k].x, grob[k].y - ahead[k].y);
        if (gapFt < shipMinGap) { shipMinGap = gapFt; shipMinK = k; }
      }
      // BUG-26 (e): faster Harvard rolling out ahead of slower Grob and opening to >= spacingFt at threshold (P06)
      // is an opening gap, not a conflict refusal (requires >= 1,500 ft at rollout so immediate NMAC is still refused).
      let fasterAheadOpening = false;
      if (shipMinGap < spacingFt && shipMinGap >= 1500 && ctx.fliesPattern1(h) && shipMinK >= 0 && lastSharedK > shipMinK) {
        const hDistMin = Math.hypot(ahead[shipMinK].x - THRESHOLD_29L.x, ahead[shipMinK].y - THRESHOLD_29L.y);
        const gDistMin = Math.hypot(grob[shipMinK].x - THRESHOLD_29L.x, grob[shipMinK].y - THRESHOLD_29L.y);
        const hDistEnd = Math.hypot(ahead[lastSharedK].x - THRESHOLD_29L.x, ahead[lastSharedK].y - THRESHOLD_29L.y);
        const gDistEnd = Math.hypot(grob[lastSharedK].x - THRESHOLD_29L.x, grob[lastSharedK].y - THRESHOLD_29L.y);
        const endGapFt = Math.hypot(grob[lastSharedK].x - ahead[lastSharedK].x, grob[lastSharedK].y - ahead[lastSharedK].y);
        if (hDistMin < gDistMin && hDistEnd < gDistEnd && endGapFt >= spacingFt) fasterAheadOpening = true;
      }
      if (shipMinGap < spacingFt && !fasterAheadOpening) {
        refusalCount++;
        if (!bestRefusal || shipMinGap < bestRefusal.gapFt || (shipMinGap === bestRefusal.gapFt && shipMinK < bestRefusal.inSec)) {
          bestRefusal = { id: h.id, gapFt: shipMinGap, inSec: shipMinK, source };
        }
      } else {
        // RULE-07b (the owner's ruling): tightened si_approved_busy (<= 3,500 ft aligned final OR <= 25 s arrival delta
        // OR another aircraft sharing the Straight-In base/final within 1 NM, est.).
        const thDeltaSec = (grobThSec >= 0 && aheadThSec >= 0) ? Math.abs(grobThSec - aheadThSec) : Infinity;
        const otherOnSi = source === 'harvard_si' || source === 'grob_si';
        const busyMerge = (Number.isFinite(shipMinGap) && shipMinGap <= POLICY_DEFAULTS.siApprovedBusyMaxGapFt)
          || thDeltaSec <= POLICY_DEFAULTS.siApprovedBusyMaxArrivalDeltaSec
          || (otherOnSi && Number.isFinite(shipMinGap) && shipMinGap <= 6000);
        if (busyMerge) {
          judgedCount++;
          const metricGap = Number.isFinite(shipMinGap) ? shipMinGap : Math.round(thDeltaSec * 150);
          const metricSec = shipMinK >= 0 ? shipMinK : Math.min(grobThSec, aheadThSec);
          if (!bestTraffic || metricGap < bestTraffic.gapFt) {
            bestTraffic = { id: h.id, gapFt: metricGap, inSec: metricSec, source };
          }
        }
      }
    }
    if (bestRefusal) {
      return {
        approved: false,
        with: bestRefusal.id,
        gapFt: Math.round(bestRefusal.gapFt),
        inSec: bestRefusal.inSec,
        conflictSource: bestRefusal.source,
        conflictingTrafficCount: refusalCount,
      };
    }
    if (bestTraffic) {
      return {
        approved: true,
        judgedTraffic: true,
        with: bestTraffic.id,
        gapFt: Math.round(bestTraffic.gapFt),
        inSec: bestTraffic.inSec,
        conflictSource: bestTraffic.source,
        conflictingTrafficCount: judgedCount,
      };
    }
    return { approved: true };
  }

  /**
   * Tower ON stacked Harvard-over-Grob fly-through (TR-222; the owner's ruling):
   * When a CT-156 on Pattern 1 initial enters the pre-break Tower gate (~10 s before break, est.) and its projected
   * circuit downwind/perch/final would stack over a circuit Grob (break/downwind/final_turn, or settled on initial
   * centerline), Tower calls `fly_through` (`startGoAround`, holding 3,500 ft / 220 KIAS straight ahead onto outer
   * downwind) and logs Tier 2a Active Tower HITL (`tower_fly_through`). Opt-in via `setup.towerFlyThroughStackedBreak`
   * and disabled under `setup.proceduresOnly === true`.
   */
  function towerStackedBreakTick() {
    if (setup.proceduresOnly === true || setup.towerFlyThroughStackedBreak !== true) return;
    const pat1 = ctx.routeById('PAT1');
    const built = ctx.pattern1BuildOf(pat1);
    if (!pat1 || !built || !Number.isFinite(built.breakAlongFt)) return;
    const th = pat1.points?.[0], dep = pat1.points?.[1];
    if (!th || !dep) return;
    const opt = ctx.routeOptions();
    const pat1Len = routeLengthFt(pat1, opt);
    if (!(pat1Len > 0)) return;
    const rwyTrack = compassDegFromVector(dep.x - th.x, dep.y - th.y);

    const harvards = [];
    for (const f of ctx.aircraft) {
      if (!ctx.fliesPattern1(f) || !f.active || f.landed || ctx.t < f.startsAt || f.phase !== 'initial' || f.engineFailed || isCoupledWingman(f)) continue;
      // BUG-26 (c): include Harvards flying BREAK_LATER_FLOWN on initial so Tower sees them too.
      const fMove = flownOf(f, 'move');
      const breakingLater = fMove?.route?.id === FLOWN_ID.BREAK_LATER;
      if ((f.flown && !breakingLater) || f.sideStep) continue;
      if (f.spacing?.deconflict && f.spacing.deconflict.move !== 'break_later' && f.spacing.deconflict.move !== 'pilot_variation') continue;
      if (!breakingLater && f.routeId !== pat1.id) continue;
      if (!Number.isFinite(f.x) || !Number.isFinite(f.y) || !Number.isFinite(f.distFt)) continue;
      const here = legOffsetsFt(th, dep, f);
      if (Math.abs(here.crossFt) > 300 || Math.abs(wrapDeg180((f.trackDeg ?? f.headingDeg ?? rwyTrack) - rwyTrack)) > 15) continue;
      const breakTargetAlongFt = built.breakAlongFt + (breakingLater ? (f.spacing?.deconflict?.breakLaterFt ?? 0) : 0);
      if (here.alongFt < breakTargetAlongFt - 4000 || here.alongFt > breakTargetAlongFt - 200) continue;
      harvards.push({ f, breakingLater, fMove });
    }
    if (!harvards.length) return;

    const grobs = [];
    for (const g of ctx.aircraft) {
      if (ctx.fliesPattern1(g) || !g.active || g.landed || ctx.t < g.startsAt || g.engineFailed) continue;
      if (!Number.isFinite(g.x) || !Number.isFinite(g.y) || !Number.isFinite(g.distFt)) continue;
      if (ctx.isStraightIn(ctx.routeOf(g)) || flownOf(g, 'move')?.route?.id === FLOWN_ID.STRAIGHT_IN) continue;
      const ph = g.phase;
      if (ph === 'break' || ph === 'downwind' || ph === 'final_turn') {
        grobs.push(g);
      } else if (ph === 'initial') {
        const gHere = legOffsetsFt(th, dep, g);
        if (Math.abs(gHere.crossFt) <= 300 && gHere.alongFt >= -3 * FT_PER_NM) grobs.push(g);
      }
    }
    if (!grobs.length) return;

    const wind = ctx.windNow();
    const STEP_PROJ_SEC = 2;
    const MAX_PROJ_SEC = 140;
    const projectTrack = (legs) => {
      const out = [];
      let i = 0;
      let d = legs[0].fromFt(null);
      let endFt = routeLengthFt(legs[0].route, legs[0].options);
      if (!(endFt > 0)) return out;
      for (let sec = 0; sec <= MAX_PROJ_SEC; sec += STEP_PROJ_SEC) {
        const leg = legs[i];
        const p = posOnRoute(leg.route, d, leg.options);
        const phase = p.phase ?? leg.route.points?.[Math.min(p.seg ?? 0, leg.route.points.length - 1)]?.phase ?? null;
        out.push({ sec, x: p.x, y: p.y, phase });
        const wt = windTriangle(p.headingDeg ?? 0, iasToTasKt(p.kt ?? 120, p.alt ?? PATTERN_ALT_FT), wind.windFromDeg, wind.windKt);
        const gsKt = wt.canHoldTrack ? Math.max(40, wt.groundSpeedKt) : 40;
        d += ktToFtps(gsKt) * STEP_PROJ_SEC;
        if (d < endFt) continue;
        if (i + 1 >= legs.length) break;
        const e = posOnRoute(leg.route, endFt, leg.options);
        const over = d - endFt;
        i++;
        endFt = routeLengthFt(legs[i].route, legs[i].options);
        if (!(endFt > 0)) break;
        d = legs[i].fromFt(e) + over;
        if (d >= endFt) break;
      }
      return out;
    };

    const grobTracks = [];
    for (const g of grobs) {
      const curPath = ctx.pathOf(g);
      if (!curPath) continue;
      const gPat = ctx.patternFor(g);
      let legs;
      if (g.flown || !isClosedRoute(curPath.route)) {
        legs = [{ route: curPath.route, options: curPath.options, fromFt: () => g.distFt ?? 0 }];
        if (gPat && curPath.route !== gPat) {
          legs.push({ route: gPat, options: opt, fromFt: (endPt) => closestDistFt(gPat, endPt, opt, { byHeight: true }) });
        }
      } else {
        const gLen = routeLengthFt(curPath.route, curPath.options);
        if (!(gLen > 0)) continue;
        legs = [{ route: curPath.route, options: curPath.options, fromFt: () => ((g.distFt % gLen) + gLen) % gLen }];
      }
      const track = projectTrack(legs);
      if (!track.length) continue;
      let tPerchG = g.phase === 'final_turn' ? 0 : null;
      if (tPerchG === null) {
        for (let k = 0; k < track.length; k++) {
          if (track[k].phase === 'final_turn') { tPerchG = track[k].sec; break; }
        }
      }
      if (tPerchG !== null) grobTracks.push({ g, track, tPerchG });
    }
    if (!grobTracks.length) return;

    for (const { f, breakingLater, fMove } of harvards) {
      const hLegs = breakingLater
        ? [
          { route: fMove.route, options: flownRouteOptions, fromFt: () => f.distFt ?? 0 },
          { route: pat1, options: opt, fromFt: (e) => closestDistFt(pat1, e, opt, { byHeight: true, phases: ['downwind'] }) },
        ]
        : [{ route: pat1, options: opt, fromFt: () => ((f.distFt % pat1Len) + pat1Len) % pat1Len }];
      const hTrack = projectTrack(hLegs);
      if (!hTrack.length) continue;
      let tPerchH = null;
      for (let k = 0; k < hTrack.length; k++) {
        if (hTrack[k].phase === 'final_turn') { tPerchH = hTrack[k].sec; break; }
      }
      if (tPerchH === null) continue;

      let best = null;
      let conflictingTrafficCount = 0;
      for (const { g, track: gTrack, tPerchG } of grobTracks) {
        // BUG-26 (a): allow tight-in undercut check down to tPerchG - 10 (catching P03 H10 vs G3), while still
        // skipping cleanly ahead #1 Harvards (tPerchH < tPerchG - 14).
        if (tPerchH < tPerchG - 14) continue;
        const n = Math.min(hTrack.length, gTrack.length);
        let minSimLatFt = Infinity, minSimSec = null;
        let minFinalLatFt = Infinity, minFinalSec = null;
        for (let k = 0; k < n; k++) {
          const ph = hTrack[k].phase, pg = gTrack[k].phase;
          if ((ph === 'downwind' || ph === 'final_turn') && (pg === 'downwind' || pg === 'final_turn')) {
            const distFt = Math.hypot(hTrack[k].x - gTrack[k].x, hTrack[k].y - gTrack[k].y);
            if (distFt < minSimLatFt) { minSimLatFt = distFt; minSimSec = hTrack[k].sec; }
          } else if (ph === 'final' && pg === 'final') {
            const distFt = Math.hypot(hTrack[k].x - gTrack[k].x, hTrack[k].y - gTrack[k].y);
            if (distFt < minFinalLatFt) { minFinalLatFt = distFt; minFinalSec = hTrack[k].sec; }
          }
        }
        // BUG-26 (a, b): stackedOverlap catches genuine blind-cone / undercut stacks; tightPerchFinal only fires
        // when the Harvard cannot trivially space on downwind (excluding trailing H2 6,300 ft back in P02).
        const stackedOverlap = minSimLatFt < DEFAULT_STACKED_LIMITS.latFt && tPerchH >= tPerchG - 10 && tPerchH <= tPerchG + 14;
        const finalCatchUp = minFinalLatFt < ctx.baseFinalSpacingFt() && tPerchH >= tPerchG - 10 && tPerchH <= tPerchG + 16 && minSimLatFt < 3000;
        if (!stackedOverlap && !finalCatchUp) continue;
        conflictingTrafficCount++;
        const minGapFt = stackedOverlap && finalCatchUp
          ? (minFinalLatFt < minSimLatFt ? minFinalLatFt : minSimLatFt)
          : stackedOverlap ? minSimLatFt : minFinalLatFt;
        const inSec = stackedOverlap && finalCatchUp
          ? (minFinalLatFt < minSimLatFt ? minFinalSec : minSimSec)
          : stackedOverlap ? minSimSec : minFinalSec;
        if (!best || minGapFt < best.minGapFt || (minGapFt === best.minGapFt && inSec < best.inSec)) {
          best = { g, minGapFt, inSec };
        }
      }
      if (!best) continue;
      hotSpotLog?.onTowerDecision?.(ctx.t, f, best.g, {
        decision: 'tower_fly_through',
        minGapFt: Math.round(best.minGapFt),
        inSec: best.inSec,
        conflictSource: 'grob_circuit_stack',
        conflictingTrafficCount,
      });
      // BUG-01 & BUG-04: execute dedicated FLY_THROUGH_FLOWN (90° left at departure end) tagged "for <callsign>".
      ctx.startFlyThrough(f, ctx.annexJRadioActive() ? {
        towerOrdered: !setup.proceduresOnly,
        trafficLoc: locationDescriptor(best.g),
      } : undefined);
      ctx.setDeconflictTag(f, {
        move: 'fly_through',
        layer: 'tower',
        rule: 'tower fly-through: prevent stacked break/perch over Grob',
        with: best.g.id,
      });
    }
  }

  /**
   * TR-242 (the owner's ruling): shared offset-hold helper for both proactive Tower ON offset-rejoin holds
   * (`towerOffsetRejoinTick`) and continuous centerline-ROW holds (`deconflictTick` `hold_offset`, Tower ON & OFF).
   * Holds the aircraft on its parallel +897 / -897 ft offset past the departure end (all the way to crosswind if needed;
   * `readyCrosswind` is never blocked), billing Purple Tier 2a `tower_offset_rejoin` at most once per `(a, blocker)` pass
   * under Tower ON and keeping a clean visual hold under Tower OFF.
   */
  function applyOffsetHold(a, blocker, { towerCall = false, minHoldUntilAlongFt = null, inSec = null } = {}) {
    const rwy = ctx.circuitRunway();
    if (!rwy || !a || !blocker) return;
    const move = flownOf(a, 'move');
    const moveId = move?.route?.id;
    if (moveId !== FLOWN_ID.MOVE_OVER && moveId !== FLOWN_ID.LOW_APPROACH) return;
    const sideFt = move.sideFt ?? 0;
    if (Math.abs(sideFt) < 250) return;
    const af = legOffsetsFt(rwy.th, rwy.up, a);
    const nextHoldUntil = Math.max(minHoldUntilAlongFt ?? (rwy.len + 3000), af.alongFt + 4500);
    const curHoldUntil = a.spacing?.holdOffsetUntilAlongFt ?? 0;
    if (curHoldUntil < nextHoldUntil - 500) {
      const gulapClean = ctx.isActiveGulapClean(a);
      const passOpts = {
        holdOffsetUntilAlongFt: nextHoldUntil,
        preservePhase: true,
        ...(gulapClean ? {
          levelAltFt: Math.max(THRESHOLD_DATA_ELEV_FT + FORMATION_DEFAULTS.gulapTargetAglFt, Math.min(2500, a.alt ?? 2200)),
          holdKias: FORMATION_DEFAULTS.gulapKias,
          gulapClean: true,
        } : {}),
      };
      if (moveId === FLOWN_ID.MOVE_OVER) {
        ctx.startMoveOver(a, sideFt, passOpts);
      } else {
        ctx.startLowApproach(a, sideFt, passOpts);
      }
    }
    const sp = groupOf(a, 'spacing');
    sp.offsetHeld = true;
    sp.holdOffsetUntilAlongFt = Math.max(curHoldUntil, nextHoldUntil);
    if (towerCall) {
      ctx.setDeconflictTag(a, {
        move: 'tower_offset_rejoin',
        layer: 'tower',
        rule: 'tower held offset past departure end',
        with: blocker.id,
        holdUntilAlongFt: sp.holdOffsetUntilAlongFt,
      });
      if (sp.offsetHoldLoggedFor !== blocker.id) {
        sp.offsetHoldLoggedFor = blocker.id;
        if (hotSpotLog?.onTowerDecision) {
          hotSpotLog.onTowerDecision(ctx.t, a, blocker, {
            decision: 'tower_offset_rejoin',
            minGapFt: Math.round(Math.hypot(a.x - blocker.x, a.y - blocker.y)),
            inSec: Number.isFinite(inSec) ? Math.round(inSec) : null,
            conflictSource: 'offset_rejoin',
          });
        }
      }
    }
  }

  /**
   * Tower ON offset rejoin hold (Stage 0.5 Q3, TR-237, TR-242):
   * When an aircraft flying an offset MOVE_OVER_FLOWN (+897 ft) or LOW_APPROACH_FLOWN (-897 ft) approaches the
   * departure end and another airborne aircraft is climbing out / departing along 29L centerline in a closing or
   * overlapping window, Tower holds the offset aircraft on its offset climb-out line past the overtaking point
   * (`holdOffsetUntilAlongFt`) instead of letting it turn back onto centerline at the departure end (TR-94).
   * Continuous post-departure extensions (both Tower ON and Tower OFF) are also driven by `deconflictTick` `hold_offset`.
   */
  function towerOffsetRejoinTick() {
    if (setup.proceduresOnly === true) return;
    const rwy = ctx.circuitRunway();
    if (!rwy) return;
    const th = rwy.th, up = rwy.up;
    const rwyTrack = compassDegFromVector(up.x - th.x, up.y - th.y);
    for (const a of ctx.aircraft) {
      if (!a.active || a.landed || a.taxi || a.ground || ctx.t < a.startsAt || !Number.isFinite(a.x) || !Number.isFinite(a.y) || isCoupledWingman(a)) continue;
      if (a.spacing?.offsetHeld) continue;
      if (a.phase === 'crosswind' || a.phase === 'outer_downwind') continue;
      const move = flownOf(a, 'move');
      const moveId = move?.route?.id;
      if (moveId !== FLOWN_ID.MOVE_OVER && moveId !== FLOWN_ID.LOW_APPROACH) continue;
      const sideFt = move.sideFt ?? 0;
      if (Math.abs(sideFt) < 250) continue;
      const af = legOffsetsFt(th, up, a);
      if (af.alongFt < rwy.len - 2000 || af.alongFt > rwy.len + 200) continue;
      const aGs = ktToFtps(a.gsKt ?? a.iasKt ?? 120);

      let best = null;
      for (const b of ctx.aircraft) {
        if (b === a || !b.active || b.landed || b.taxi || b.ground || ctx.t < b.startsAt || !Number.isFinite(b.x) || !Number.isFinite(b.y) || isFormationProtectedPair(a, b, ctx.t)) continue;
        const bMoveId = flownOf(b, 'move')?.route?.id;
        // Skip traffic leaving centerline (initial/break/fly-through/breakout/crosswind/downwind).
        if (bMoveId === FLOWN_ID.FLY_THROUGH || bMoveId === FLOWN_ID.MOVE_OVER_BREAK || bMoveId === FLOWN_ID.BREAKOUT) continue;
        const bOff = Math.abs(wrapDeg180((b.trackDeg ?? b.headingDeg ?? rwyTrack) - rwyTrack));
        if (bOff >= 35) continue;
        const bf = legOffsetsFt(th, up, b);
        if (Math.abs(bf.crossFt) >= 350) continue;
        const bInDepartureCorridor = b.phase === 'climb' || b.phase === 'climb_out' || b.phase === 'touch_and_go'
          || b.phase === 'go_around' || (b.phase === 'final' && bf.alongFt > 0 && (b.alt ?? 0) < 2500);
        if (!bInDepartureCorridor) continue;
        // D-03 (TR-284): Grob climb-release derives from its own pattern alt - 250 ft (2,750 ft Published, 3,650 ft on M3·F3, est.).
        if (!ctx.fliesPattern1(b)) {
          const bPat = ctx.patternFor(b);
          const bPatAltFt = bPat && ctx.isAstraPattern(bPat) ? (astraFor(bPat).values.patternAltFt ?? 3000) : 3000;
          if ((b.alt ?? 0) >= bPatAltFt - 250 || bf.alongFt >= rwy.len + 2500) continue;
        }
        // Immediate departure-corridor window ([-3,000, +2,500] ft along, ±600 ft vertical, 12 s look-ahead, est.).
        if (bf.alongFt <= af.alongFt - 3000 || bf.alongFt >= af.alongFt + 2500) continue;
        if (Math.abs((b.alt ?? 0) - (a.alt ?? 0)) >= 600) continue;

        const bGs = ktToFtps(b.gsKt ?? b.iasKt ?? 120);
        const relAlong0 = bf.alongFt - af.alongFt;
        const relV = bGs - aGs;
        const tStar = Math.abs(relV) > 1 ? Math.max(0, Math.min(12, -relAlong0 / relV)) : 0;
        const minLongGap = Math.abs(relAlong0 + relV * tStar);
        if (minLongGap >= 1500 && Math.abs(relAlong0) >= 1500) continue;

        if (!best || minLongGap < best.minLongGap) {
          best = { b, relAlong0, relV, tStar, minLongGap };
        }
      }
      if (!best) continue;

      let holdUntil = rwy.len + 3000;
      if (best.relAlong0 < 0 && best.relV > 15) {
        const tPass = Math.min(20, (-best.relAlong0 + 1500) / best.relV);
        holdUntil = Math.max(holdUntil, af.alongFt + aGs * tPass);
      } else if (best.relAlong0 > 0 && best.relV < -15) {
        const tPass = Math.min(20, (best.relAlong0 + 1500) / (-best.relV));
        holdUntil = Math.max(holdUntil, af.alongFt + aGs * tPass);
      }
      applyOffsetHold(a, best.b, { towerCall: true, minHoldUntilAlongFt: Math.max(rwy.len + 2500, holdUntil), inSec: best.tStar });
    }
  }

  return {
    landForTheStop, taxiTick, densityAltitudeFt, maxOccupiedAlphaSlot,
    updateAlphaQueueSlots, groundTick, processHoldShortAlphaTick, runwayBusyTick,
    astraSpeedsOn, setOwnSpeeds, aheadEachSecond, harvardStraightInLegs,
    grobSiConflictLegs, astraStraightInApproval, towerStackedBreakTick, applyOffsetHold,
    towerOffsetRejoinTick,
  };
}
