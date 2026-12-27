// The behaviour tag on every aircraft (Traffic spec 4.14, TR-60; the owner's words approved 4 Oct 22:53Z, shortened
// 23:45Z, and again 4 Oct: round the lap only "[OHB]" or "[SI]"): the pattern it is flying, or the manoeuvre with what
// it does next and its configuration unless clean, in the PFL tag's style, for example "[CLOSED: downwind next]". A PFL's own tag and the deconfliction's tags win while they apply
// (map2d.js getPflBadge); the deconfliction's tags carry the configuration too.
//
// A type with a pattern of its own names its lap with its own word (types.js tagWord; the CT-102B Astra II's `[ASTRA]`,
// TR-160, a working answer not yet confirmed with the owner), and a type whose numbers are estimates ends its tag with
// " · est." (spec 4.19 item 5). The CT-156's tags are unchanged.
//
// Nothing here moves an aircraft or reads the page: it only names what the sim already flies.

import { FLOWN_ID, manoeuvreById } from './manoeuvres.js';
import { THRESHOLD_29L, DEPARTURE_END_29L } from './airfield.js';
import { legOffsetsFt } from '../../core/geo.js';

/** Mid-runway overshoot threshold on 29L (matches circuit.js overshootAlongFt = 0.5 * runwayLen; TR-241). */
const RUNWAY_29L_MID_FT = 0.5 * Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);

/** The configuration labels: the PFL's four (pfl.js PFL_CONFIG_LABELS), gear with take-off flap, and gear alone on taxi. */
export const CONFIG = Object.freeze({
  clean: 'Clean',
  takeOffFlap: 'T/O flap',
  gearOnly: 'Gear',
  gearTakeOffFlap: 'Gear + T/O flap',
  gearLandingFlap: 'Gear + landing flap',
});

/** Past the window, the tag is the landing behaviour (the owner's ruling); a low approach goes around. */
export const LANDING_TAGS = Object.freeze({ touch_and_go: 'T+GO', overhead: 'T+GO', full_stop: 'STOP', go_around: 'GO AROUND' });
const landingTag = (a) => (a.random?.lowApproach ? LANDING_TAGS.go_around : LANDING_TAGS[a.intent] ?? LANDING_TAGS.touch_and_go);

/** Every number the tag uses, each with its source. */
export const BEHAVIOUR = Object.freeze({
  /** Gear and take-off flap on the inner downwind once below this, KIAS (SMM 4.17 paras 40-41, EFIG p.185; the gear point is a guess). */
  downwindGearKias: 147,
  /** Flaps up after take-off or a go-around at this, KIAS (SMM 4.13 paras 30-31, 4.22 para 53). */
  flapsUpKias: 110,
  /** Above the field by this much the aircraft is safely airborne with positive rate and the gear comes up, ft (est.; TR-281). */
  airborneFt: 20,
});

/**
 * The tag for aircraft `a` (the sim's own state for it), or null when none shows (landed, not started, or in a PFL,
 * whose own tag shows instead). `a.siPattern` is true for an aircraft flying the SI pattern (sim.js). `ctx` = { route, fieldElevFt, onFinal, toThresholdFt, windowFt, tagWord }: the route it is on,
 * the field height, whether it is lined up on final, how far it is from the threshold and the window is, and the word
 * its type calls its lap (types.js tagWord; 'OHB', the CT-156's, unless given).
 */
export function behaviourOf(a, ctx = {}) {
  const what = patternOf(a, ctx);
  if (!what) return null;
  return { ...what, config: configOf(a, what.pattern, ctx) };
}

/**
 * The tag's words, "[PATTERN: next · configuration]" ("[OHB · configuration]" for OHB and SI, which name no next step),
 * or the deconfliction's tag with the configuration added. Clean is never shown: it is implied (the owner's ruling;
 * only a PFL's own tag says Clean).
 */
export function behaviourLabel(b, deconflictLabel = null, { estimate = false } = {}) {
  const label = labelOf(b, deconflictLabel);
  // A type flying on estimated numbers says so at the end of its tag (spec 4.19 item 5): "[ASTRA · est.]".
  return estimate && label ? label.replace(/]$/, ' · est.]') : label;
}

function labelOf(b, deconflictLabel) {
  const config = b?.config && b.config !== CONFIG.clean ? b.config : null;
  if (deconflictLabel) return config ? deconflictLabel.replace(/]$/, ` · ${config}]`) : deconflictLabel;
  if (!b) return null;
  // An aircraft flying the overhead, downwind, final turn, or SI pattern says only which (the owner: short
  // tags [OHB], [DW], [FT], [SI]; no configuration suffix in the tag); a type's own lap word likewise ([ASTRA]).
  if (b.short || b.pattern === 'OHB' || b.pattern === 'DW' || b.pattern === 'FT' || b.pattern === 'SI' || Object.values(LANDING_TAGS).includes(b.pattern)) return `[${b.pattern}]`;
  return `[${b.pattern}${b.next ? `: ${b.next}` : ''}${config ? ` · ${config}` : ''}]`;
}

/** Nominal indicated airspeed for UI labels: strips active Pilot Brain speed wander so tags never flicker near 147 KIAS (TR-259). */
function nominalSpeedKt(a) {
  const raw = a.kt ?? a.iasKt ?? 0;
  const bias = a.pilot?.appliedSpeedBiasKt;
  return Number.isFinite(bias) && bias !== 0 ? raw - bias : raw;
}

/** The pattern and next step, from the move it is flying (manoeuvres.js), then the route and phase. */
function patternOf(a, ctx) {
  if (!a.active || a.landed || a.flown?.kind === 'pfl' || a.engineFailed) return null;
  if (a.phase === 'hold_short') return { pattern: 'HOLD ALPHA', next: null, stage: 'hold_short' };
  if (a.phase === 'line_up') return { pattern: 'LINE UP 29L', next: null, stage: 'line_up' };
  if (a.phase === 'line_up_wait') return { pattern: 'LUAW 29L', next: null, stage: 'line_up_wait' };
  if (a.phase === 'takeoff_roll') return { pattern: 'TAKEOFF 29L', next: null, stage: 'takeoff_roll' };
  if (a.phase === 'gulap' || ctx.route?.id === 'ENT_GULAP'
    || (a.formation?.coupled && (a.formation.mode === 'gulap' || a.formation.mode === 'gulap_closed') && a.phase === 'go_around')) {
    return { pattern: a.formation?.mode === 'gulap_closed' ? 'GULAP CLOSED' : 'GULAP', next: null, stage: 'gulap' };
  }
  const flown = a.flown?.kind === 'move' ? a.flown.route.id : undefined;
  // Lined up on final and past the window: what it will do at the runway (the owner's ruling). Exclude ground/climb-out phases once past the numbers.
  const inApproach = a.phase !== 'touch_and_go' && a.phase !== 'climb' && a.phase !== 'climb_out' && a.phase !== 'rollout' && a.phase !== 'taxi' && a.phase !== 'parked' && a.phase !== 'hold_short' && a.phase !== 'line_up' && a.phase !== 'line_up_wait' && a.phase !== 'takeoff_roll';
  const pastWindow = inApproach && ctx.onFinal && Number.isFinite(ctx.toThresholdFt) && Number.isFinite(ctx.windowFt) && ctx.toThresholdFt <= ctx.windowFt;
  if (pastWindow && (!flown || flown === FLOWN_ID.EXTEND)) return { pattern: landingTag(a), next: null, stage: ctx.route?.kind === 'entry' ? 'final_straight_in' : 'final' };
  // A type's own lap word (the Astra's 'ASTRA'), or null for the CT-156's overhead ('OHB'), whose tags follow below.
  const own = ctx.tagWord && ctx.tagWord !== 'OHB' ? ctx.tagWord : null;
  const backOnCenterline = Number.isFinite(ctx.crossFt) && Math.abs(ctx.crossFt) <= 150;
  if (a.flown?.kind === 'high_key') return manoeuvreById(FLOWN_ID.HIGH_KEY).behaviour(a, { own, backOnCenterline });
  if (flown) {
    const def = manoeuvreById(flown);
    if (def) return def.behaviour(a, { own, backOnCenterline });
    return { pattern: 'BREAKOUT', next: 'rejoin next', stage: 'breakout' };
  }
  const route = ctx.route;
  if (!route) return null;
  if (route.kind === 'entry' || route.kind === 'split') {
    if (+route.mergeIndex > 0) return { pattern: 'OHB', next: null, stage: 'entry' };
    return { pattern: 'SI', next: null, stage: ctx.onFinal ? 'final_straight_in' : 'straight_in' };
  }
  // Round the lap the tag names the pattern or phase (OHB, DW, FT, or SI); the stage still sets the configuration.
  // A type with its own pattern names it the whole way round with its own word.
  if (own) {
    const stage = { climb: 'upwind', climb_out: 'upwind', touch_and_go: 'upwind', go_around: 'go_around', rollout: 'rollout', taxi: 'taxi', parked: 'parked', crosswind: 'outer', outer_downwind: 'outer', initial: 'initial', break: 'break', downwind: 'inner_downwind', final_turn: 'final', final: 'final' }[a.phase];
    return stage ? { pattern: own, next: null, stage, short: true } : null;
  }
  const lap = a.siPattern ? 'SI' : 'OHB';
  switch (a.phase) {
    case 'climb': case 'climb_out': case 'touch_and_go': return { pattern: lap, next: null, stage: 'upwind' };
    case 'go_around': return { pattern: lap, next: null, stage: 'go_around' };
    case 'rollout': return { pattern: 'STOP', next: null, stage: 'rollout', short: true };
    case 'taxi': case 'parked': return { pattern: 'TAXI', next: null, stage: a.phase, short: true };
    case 'crosswind': case 'outer_downwind': return { pattern: lap, next: null, stage: 'outer' };
    case 'initial': return { pattern: 'OHB', next: null, stage: 'initial' };
    case 'break': return { pattern: 'OHB', next: null, stage: 'break' };
    case 'downwind': {
      if (a.siPattern) return { pattern: 'SI', next: null, stage: 'inner_downwind' };
      const slowed = nominalSpeedKt(a) < BEHAVIOUR.downwindGearKias;
      return { pattern: slowed ? 'DW' : 'OHB', next: null, stage: 'inner_downwind' };
    }
    case 'final_turn': case 'final': {
      if (a.siPattern) return { pattern: 'SI', next: null, stage: 'final' };
      return { pattern: 'FT', next: null, stage: 'final' };
    }
    default: return null;
  }
}

/**
 * The configuration, from the owner's approved list (4 Oct 22:53Z, refined 5 Dec 2026 TR-243): Clean through the initial and
 * break, gear and take-off flap on the inner downwind below 147, gear and landing flap from the perch (SMM 4.17 paras
 * 38-41, 4.19 paras 43, 48); a straight-in clean until on base, gear and take-off flap on base, landing flap at the
 * window (SMM 4.16 para 36, 4.6 para 9, 4.8 para 13); after take-off or a go-around the gear comes up past 20 ft AGL (est.) and
 * the flaps at 110 KIAS (SMM 4.13 paras 30-31, 4.22 para 53); a low approach/move-over keeps gear + landing flap level
 * across the runway until climbing out (SMM 4.21 paras 50-51); full-stop rollout holds gear + landing flap until taxi
 * (flaps up, Gear only).
 */
function configOf(a, pattern, ctx) {
  if (a.phase === 'rollout') return CONFIG.gearLandingFlap;
  if (a.phase === 'taxi' || a.phase === 'parked') return CONFIG.gearOnly;
  if (a.phase === 'hold_short' || a.phase === 'line_up' || a.phase === 'line_up_wait' || a.phase === 'takeoff_roll') return CONFIG.gearTakeOffFlap;
  const kt = nominalSpeedKt(a);
  const stage = patternOf(a, ctx)?.stage;
  const afterTakeOff = () => {
    if ((a.alt ?? 0) <= (ctx.fieldElevFt ?? 0) + BEHAVIOUR.airborneFt && (stage === 'upwind' || stage === 'go_around')) {
      return CONFIG.gearTakeOffFlap;
    }
    return kt < BEHAVIOUR.flapsUpKias ? CONFIG.takeOffFlap : CONFIG.clean;
  };
  switch (stage) {
    case 'gulap': return CONFIG.clean;
    case 'rollout': return CONFIG.gearLandingFlap;
    case 'taxi': case 'parked': return CONFIG.gearOnly;
    case 'upwind': return afterTakeOff();
    case 'go_around': {
      if (Boolean(a.flown?.gulapClean) || (a.formation?.coupled && (a.formation.mode === 'gulap' || a.formation.mode === 'gulap_closed'))) {
        return CONFIG.clean;
      }
      const flownId = a.flown?.kind === 'move' ? a.flown.route?.id : undefined;
      if (flownId === FLOWN_ID.LOW_APPROACH || flownId === FLOWN_ID.MOVE_OVER) {
        // Hold Gear + landing flap until mid-runway overshoot (SMM 4.21 paras 50-51; circuit.js overshootAlongFt), zero flicker.
        const alongFt = Number.isFinite(a.x) && Number.isFinite(a.y)
          ? legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a).alongFt
          : 0;
        if (alongFt < RUNWAY_29L_MID_FT) return CONFIG.gearLandingFlap;
      }
      return afterTakeOff();
    }
    case 'inner_downwind': return kt < BEHAVIOUR.downwindGearKias ? CONFIG.gearTakeOffFlap : CONFIG.clean;
    case 'final': return CONFIG.gearLandingFlap;
    case 'final_straight_in': {
      const inWindow = Number.isFinite(ctx.toThresholdFt) && Number.isFinite(ctx.windowFt) && ctx.toThresholdFt <= ctx.windowFt;
      return inWindow ? CONFIG.gearLandingFlap : CONFIG.gearTakeOffFlap;
    }
    case 'straight_in': return ctx.route && (a.leg ?? 1) >= 2 ? CONFIG.gearTakeOffFlap : CONFIG.clean;
    default: return CONFIG.clean;
  }
}
