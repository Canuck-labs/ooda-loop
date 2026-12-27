// Pure 4-tier + dual-NMAC hot-spot encounter logger for the Traffic Pattern Sim (Rev 3, the owner's ruling).
// DOM-free and Node-free so both the CLI Monte Carlo runner and browser Web Workers share one exact logger.
//
// 4-Color OODA Orthogonal Taxonomy (Rev 2 Q2/Q5 + Rev 3 TR-224/TR-225):
//   Every encounter carries BOTH:
//     - `maxTier` (0|1|2|3 -> `tier`: 'routine_smm' | 'pilot_abort' | 'tower_hitl' | 'nmac_critical')
//       for mutually exclusive total rollups (zero double-counting), with `runway_busy` and `short_extend`
//       aligned to Green Tier 0 (`routine_smm`), AND
//     - orthogonal boolean flags (`hasRoutineSpacing`, `hasPilotAbort`, `hasTowerHitl`, `towerHitlKinds[]`,
//       `hasImmediateRisk`, `hasRunwayBusy`, `hasPilotError`, `nmac`, `collision`) so an encounter that begins
//       as Tower HITL or pilot error and escalates to Tier 3 NMAC stays visible across every relevant lens.
//   Backward compatibility: `severity` stays 'red' for Tier 3 and 'amber' for Tiers 0-2; `runway_busy` keeps
//   `primaryKind: 'go_around'`, `cause: 'runway_busy'`, and `runwayBusyOnly: true`.

import { typeProfile } from './types.js';
import { plannedStackInfo, LEVEL_STACK_RIPPLE_FT } from './deconflict.js';
import { isCoupledFlightPair, isFormationProtectedPair } from './formation-recovery.js';
import {
  HOTSPOT_CLOSE_LAT_FT,
  TIER_NAMES,
  NMAC_LAT_FT,
  NMAC_VERT_FT,
  ACTOR_POSITION_KINDS,
  PASSIVE_REPEATING_KINDS,
  tierOfSpacingKind,
} from './hotspot-schema.js';

export { HOTSPOT_CLOSE_LAT_FT, TIER_NAMES, NMAC_LAT_FT, NMAC_VERT_FT, tierOfSpacingKind };

/** Hard safety cap (s) after last trigger/activity so a pair that never closes still flushes. */
const HOTSPOT_STALE_SEC = 180;

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r0 = (v) => (Number.isFinite(v) ? Math.round(v) : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** Unordered pair key for two aircraft callsigns. */
export const pairKeyOf = (idA, idB) => (idA < idB ? `${idA}\u0000${idB}` : `${idB}\u0000${idA}`);

/** True when an aircraft type flies Pattern 1 (CT-156 Harvard II or any type without its own pattern). */
const isHarvardType = (type) => typeProfile(type).patternRouteId === 'PAT1';

/**
 * Classifies an aircraft pair by fleet mix:
 *   - 'grob_harvard': one Pattern-1 aircraft (CT-156) and one own-pattern aircraft (CT-102B Grob)
 *   - 'harvard_harvard': two Pattern-1 aircraft
 *   - 'grob_grob': two own-pattern aircraft
 */
export function pairClassOf(typeA, typeB) {
  const ha = isHarvardType(typeA), hb = isHarvardType(typeB);
  if (ha !== hb) return 'grob_harvard';
  return ha ? 'harvard_harvard' : 'grob_grob';
}

/** Classifies the root cause of a deconfliction go-around from `deconflict.js` rule text. */
export function goAroundCauseOf(rule) {
  const s = String(rule || '');
  if (/runway\s*busy/i.test(s)) return 'runway_busy';
  if (/PFL/i.test(s)) return 'pfl';
  if (/same final/i.test(s)) return 'same_final';
  if (/through the other pattern|past the perch|established in its own pattern/i.test(s)) return 'across_patterns';
  return 'other';
}

/** Maps a `deconflict.js` decision `{ move, layer, rule }` to its hot-spot event `{ kind, severity, tier, cause }`. */
export function classifyDeconflictMove(move, layer, rule) {
  if (layer === 'skill') {
    if (move === 'flinch') return { kind: 'flinch', severity: 'red', tier: 3, immediateRisk: true, cause: null };
    if (move === 'bank_away') return { kind: 'skill_bank_away', severity: 'red', tier: 3, immediateRisk: true, cause: null };
    if (move === 'breakout') return { kind: 'skill_breakout', severity: 'red', tier: 3, immediateRisk: true, cause: null };
    return { kind: 'skill_go_around', severity: 'red', tier: 3, immediateRisk: true, cause: goAroundCauseOf(rule) };
  }
  switch (move) {
    case 'breakout': return { kind: 'planned_breakout', severity: 'amber', tier: 1, cause: null };
    case 'breakout_row': return { kind: 'breakout_row', severity: 'amber', tier: 1, cause: null };
    case 'low_approach': return { kind: 'low_approach', severity: 'amber', tier: 1, cause: goAroundCauseOf(rule) };
    case 'move_over': return { kind: 'move_over', severity: 'amber', tier: 1, cause: goAroundCauseOf(rule) };
    case 'move_over_break': return { kind: 'move_over_break', severity: 'amber', tier: 1, cause: 'across_patterns' };
    case 'fly_through': return { kind: 'fly_through', severity: 'amber', tier: 1, cause: null };
    case 'bank_away': return { kind: 'rules_bank_away', severity: 'amber', tier: 1, cause: null };
    case 'climb_breakout': return { kind: 'rules_climb_breakout', severity: 'amber', tier: 1, cause: null };
    case 'go_around':
    default:
      return { kind: 'go_around', severity: 'amber', tier: 1, cause: goAroundCauseOf(rule) };
  }
}

/**
 * Creates a pure hot-spot encounter logger attached to `createSim(..., { hotSpotLog })`.
 * @param {{ warmupSec?: number, mode?: 'operational' | 'geometric' }} [opts]
 */
export function createHotSpotLog({ warmupSec = 450, mode = 'operational' } = {}) {
  const open = new Map();
  const events = [];
  let warmupDiscarded = 0;

  function applyFlags(ep, info) {
    const tTier = Number.isFinite(info.tier) ? info.tier : (info.severity === 'red' ? 3 : 1);
    const prevTier = ep.maxTier;
    const wasNmac = ep.nmac;
    if (tTier > ep.maxTier) {
      ep.maxTier = tTier;
      ep.tier = TIER_NAMES[tTier] ?? 'pilot_abort';
      ep.primaryKind = info.kind;
    } else if (info.collision || (info.nmac && !wasNmac && !ep.collision)) {
      ep.primaryKind = info.kind;
    }
    if (tTier === 3 || info.severity === 'red') ep.severity = 'red';
    if (tTier === 0) ep.hasRoutineSpacing = true;
    if (tTier === 1) ep.hasPilotAbort = true;
    if (tTier === 2 || info.hitlKind) {
      ep.hasTowerHitl = true;
      const hk = info.hitlKind ?? info.kind;
      if (hk && !ep.towerHitlKinds.includes(hk)) ep.towerHitlKinds.push(hk);
    }
    if (info.immediateRisk || info.collision || info.layer === 'skill') ep.hasImmediateRisk = true;
    if (info.kind === 'runway_busy' || info.cause === 'runway_busy') ep.hasRunwayBusy = true;
    if (info.meta?.pilotError || info.kind === 'perch_anyway' || info.kind === 'short_extend' || info.cause === 'short_extend') {
      ep.hasPilotError = true;
    }
    if (info.nmac || info.collision) ep.nmac = true;
    if (info.collision) ep.collision = true;
    if (info.layer === 'skill') ep.layer = 'skill';
    else if (!ep.layer && info.layer) ep.layer = info.layer;
    if ((tTier > prevTier || !ep.rule) && info.rule) ep.rule = info.rule;
    if ((tTier > prevTier || !ep.cause) && info.cause) ep.cause = info.cause;
    if (info.kind !== 'si_refused' && info.kind !== 'si_approved_busy') ep.siRefusedOnly = false;
    if (info.kind !== 'runway_busy' && !(tTier === 0 && info.kind === 'go_around' && info.cause === 'runway_busy')) {
      ep.runwayBusyOnly = false;
    }
    if (info.kind === 'perch_anyway') ep.hasPerchAnyway = true;
    if (info.kind === 'short_extend' || info.cause === 'short_extend') ep.hasShortExtend = true;
  }

  function makeEncounter(key, t, a, b, triggerPoint, info) {
    const [p, q] = a.id < b.id ? [a, b] : [b, a];
    const latFt = Number.isFinite(a.x) && Number.isFinite(b.x) ? Math.hypot(a.x - b.x, a.y - b.y) : null;
    const vertFt = Number.isFinite(a.alt) && Number.isFinite(b.alt) ? Math.abs(a.alt - b.alt) : null;
    const tTier = Number.isFinite(info.tier) ? info.tier : (info.severity === 'red' ? 3 : 1);
    const isSiRefusedOnly = info.kind === 'si_refused' || info.kind === 'si_approved_busy';
    const isRunwayBusy = info.kind === 'runway_busy';
    const ep = {
      key,
      idA: p.id,
      idB: q.id,
      typeA: p.type,
      typeB: q.type,
      pairClass: pairClassOf(p.type, q.type),
      severity: tTier === 3 || info.severity === 'red' ? 'red' : 'amber',
      maxTier: tTier,
      tier: TIER_NAMES[tTier] ?? 'pilot_abort',
      primaryKind: info.kind,
      layer: info.layer ?? null,
      rule: info.rule ?? null,
      cause: info.cause ?? null,
      hasRoutineSpacing: tTier === 0,
      hasPilotAbort: tTier === 1,
      hasTowerHitl: tTier === 2 || Boolean(info.hitlKind),
      towerHitlKinds: tTier === 2 || info.hitlKind ? [info.hitlKind ?? info.kind] : [],
      hasImmediateRisk: Boolean(info.immediateRisk || info.collision || info.layer === 'skill'),
      hasRunwayBusy: Boolean(info.kind === 'runway_busy' || info.cause === 'runway_busy'),
      hasPilotError: Boolean(info.meta?.pilotError || info.kind === 'perch_anyway' || info.kind === 'short_extend' || info.cause === 'short_extend'),
      nmac: Boolean(info.nmac || info.collision),
      collision: Boolean(info.collision),
      moves: [info.kind],
      hasPerchAnyway: info.kind === 'perch_anyway',
      hasShortExtend: info.kind === 'short_extend' || info.cause === 'short_extend',
      siRefusedOnly: isSiRefusedOnly,
      runwayBusyOnly: isRunwayBusy,
      lastActiveT: t,
      lastDemandT: info.layer === 'tower_demand' ? t : null,
      trigger: {
        t: r2(t),
        x: r1(triggerPoint.x),
        y: r1(triggerPoint.y),
        alt: r0(triggerPoint.alt),
        altA: r0(p.alt),
        altB: r0(q.alt),
        latFt: r0(latFt),
        vertFt: r0(vertFt),
        kind: info.kind,
        actorId: a.id,
        actorX: r1(a.x),
        actorY: r1(a.y),
        actorAlt: r0(a.alt),
        phaseA: p.phase ?? 'unknown',
        phaseB: q.phase ?? 'unknown',
        routeA: p.routeId ?? null,
        routeB: q.routeId ?? null,
        ...(info.meta ? { meta: info.meta } : {}),
      },
      min3dFt: Infinity,
      minLatFt: Infinity,
      minVertFt: Infinity,
      minNmacNorm: Infinity,
      cpa: null,
      nmacCpa: null,
      cpaWithin1500: false,
    };
    if (!isSiRefusedOnly && !isRunwayBusy && Number.isFinite(latFt) && Number.isFinite(vertFt)) {
      updateCpa(ep, t, p, q, latFt, vertFt);
    }
    open.set(key, ep);
    return ep;
  }

  function updateCpa(ep, t, p, q, latFt, vertFt) {
    const d3 = Math.hypot(latFt, vertFt);
    if (latFt < HOTSPOT_CLOSE_LAT_FT) ep.cpaWithin1500 = true;
    if (ep.siRefusedOnly && latFt >= HOTSPOT_CLOSE_LAT_FT) return;
    const makeCpa = () => ({
      t: r2(t),
      x: r1((p.x + q.x) / 2),
      y: r1((p.y + q.y) / 2),
      alt: r0((p.alt + q.alt) / 2),
      altA: r0(p.alt),
      altB: r0(q.alt),
      latFt: r0(latFt),
      vertFt: r0(vertFt),
      dist3dFt: r0(d3),
      phaseA: p.phase ?? 'unknown',
      phaseB: q.phase ?? 'unknown',
    });
    // BUG-29: track dedicated normalized NMAC CPA (max(lat/500, vert/100)) whenever inside the NMAC box so a later
    // vertically safe stack (e.g. lat=148, vert=375 ft) never overwrites a true Aviation NMAC pin (vert < 100 ft).
    if (latFt < NMAC_LAT_FT && vertFt < NMAC_VERT_FT) {
      const nmacNorm = Math.max(latFt / NMAC_LAT_FT, vertFt / NMAC_VERT_FT);
      if (nmacNorm < ep.minNmacNorm) {
        ep.minNmacNorm = nmacNorm;
        ep.nmacCpa = makeCpa();
      }
    }
    if (d3 < ep.min3dFt) {
      ep.min3dFt = d3;
      ep.minLatFt = latFt;
      ep.minVertFt = vertFt;
      ep.cpa = makeCpa();
    }
  }

  function closeEncounter(ep) {
    open.delete(ep.key);
    if (ep.trigger.t < warmupSec) {
      warmupDiscarded++;
      return;
    }
    events.push({
      idA: ep.idA,
      idB: ep.idB,
      typeA: ep.typeA,
      typeB: ep.typeB,
      pairClass: ep.pairClass,
      severity: ep.severity,
      maxTier: ep.maxTier,
      tier: ep.tier,
      primaryKind: ep.primaryKind,
      moves: ep.moves,
      layer: ep.layer,
      rule: ep.rule,
      cause: ep.cause,
      hasRoutineSpacing: ep.hasRoutineSpacing,
      hasPilotAbort: ep.hasPilotAbort,
      hasTowerHitl: ep.hasTowerHitl,
      towerHitlKinds: ep.towerHitlKinds,
      hasImmediateRisk: ep.hasImmediateRisk,
      hasRunwayBusy: ep.hasRunwayBusy,
      hasPilotError: ep.hasPilotError,
      nmac: ep.nmac,
      collision: ep.collision,
      cpaWithin1500: ep.cpaWithin1500,
      trigger: ep.trigger,
      cpa: (ep.nmac && ep.nmacCpa) ? ep.nmacCpa : ep.cpa,
    });
  }

  function appendMove(ep, kind) {
    if (PASSIVE_REPEATING_KINDS.has(kind) && ep.moves.includes(kind)) return;
    if (ep.moves[ep.moves.length - 1] === kind) return;
    if (ep.moves.length < 16) {
      ep.moves.push(kind);
    } else if (!PASSIVE_REPEATING_KINDS.has(kind) && !ep.moves.includes(kind)) {
      const idx = ep.moves.findLastIndex((m) => PASSIVE_REPEATING_KINDS.has(m));
      if (idx >= 0) ep.moves[idx] = kind;
    }
  }

  function recordEvent(t, actor, other, info) {
    if (!actor || !other || actor.id === other.id) return;
    if (info.collision ? isCoupledFlightPair(actor, other) : isFormationProtectedPair(actor, other, t)) return;
    const key = pairKeyOf(actor.id, other.id);
    const useActor = ACTOR_POSITION_KINDS.has(info.kind) || !Number.isFinite(other.x) || !Number.isFinite(other.y);
    const triggerPt = useActor
      ? { x: actor.x, y: actor.y, alt: actor.alt }
      : { x: (actor.x + other.x) / 2, y: (actor.y + other.y) / 2, alt: (actor.alt + other.alt) / 2 };
    let ep = open.get(key);
    if (!ep) {
      ep = makeEncounter(key, t, actor, other, triggerPt, info);
      return;
    }
    ep.lastActiveT = t;
    if (info.layer === 'tower_demand') ep.lastDemandT = t;
    appendMove(ep, info.kind);
    applyFlags(ep, info);
    if (Number.isFinite(actor.x) && Number.isFinite(other.x)
      && !other.taxi && !actor.taxi
      && !other.ground && !actor.ground
      && !other.onGround && !actor.onGround) {
      const [p, q] = actor.id < other.id ? [actor, other] : [other, actor];
      const latFt = Math.hypot(p.x - q.x, p.y - q.y);
      const vertFt = Math.abs(p.alt - q.alt);
      updateCpa(ep, t, p, q, latFt, vertFt);
    }
  }

  return {
    mode,
    warmupSec,

    /**
     * Tier 2a Active Tower Judgement (Rev 2 Aim 2 / G1 + Rev 3 TR-222 + Stage 0.5 Q2/Q3 + TR-240 + TR-255): immediate-close
     * actor-position event emitted once per Tower call (`si_refused`, `si_approved_busy`, `tower_fly_through`,
     * `tower_offset_rejoin`, `tower_left_of_left`, `tower_move_over`, `tower_low_approach`, or `tower_traffic_call`).
     */
    onTowerDecision(t, actor, other, optsOrDecision = {}, extra = {}) {
      if (mode === 'geometric' || !actor) return;
      if (other && isFormationProtectedPair(actor, other, t)) return;
      if (t < warmupSec) {
        warmupDiscarded++;
        return;
      }
      const opts = typeof optsOrDecision === 'string'
        ? { ...(extra ?? {}), decision: optsOrDecision }
        : (optsOrDecision ?? {});
      const {
        decision = 'si_refused',
        minGapFt = null,
        inSec = null,
        conflictSource = null,
        conflictingTrafficCount = 1,
        rule: customRule = null,
      } = opts;
      const otherObj = other ?? { id: 'TOWER_TRAFFIC', type: 'CT-156', x: actor.x, y: actor.y, alt: actor.alt, phase: 'unknown' };
      const [p, q] = actor.id < otherObj.id ? [actor, otherObj] : [otherObj, actor];
      const latFt = Number.isFinite(actor.x) && Number.isFinite(otherObj.x) ? Math.hypot(actor.x - otherObj.x, actor.y - otherObj.y) : null;
      const vertFt = Number.isFinite(actor.alt) && Number.isFinite(otherObj.alt) ? Math.abs(actor.alt - otherObj.alt) : null;
      let rule;
      let cause;
      if (decision === 'tower_fly_through') {
        rule = 'tower ordered Harvard fly-through (prevent stacked break/perch over Grob)';
        cause = conflictSource ?? 'grob_circuit_stack';
      } else if (decision === 'tower_offset_rejoin') {
        rule = 'tower held offset past departure end until centerline clear';
        cause = conflictSource ?? 'offset_rejoin';
      } else if (decision === 'tower_left_of_left') {
        rule = 'tower called low approach left of left to deconflict runway';
        cause = conflictSource ?? 'runway_busy';
      } else if (decision === 'tower_move_over') {
        rule = 'tower ordered move-over between runways to deconflict runway';
        cause = conflictSource ?? 'runway_busy';
      } else if (decision === 'tower_low_approach') {
        rule = 'tower ordered centerline low approach over occupied runway';
        cause = conflictSource ?? 'runway_busy';
      } else if (decision === 'tower_traffic_call') {
        rule = customRule ?? 'tower issued traffic point-out call to unaware pilot';
        cause = conflictSource ?? 'ooda_unaware_traffic';
      } else if (decision === 'tower_closed_extend') {
        rule = customRule ?? 'tower held closed pattern pull-up upwind for initial traffic';
        cause = conflictSource ?? 'initial_traffic';
      } else if (decision === 'tower_closed_unable') {
        rule = customRule ?? 'tower refused closed pattern rejoin past 1.5 NM departure end';
        cause = conflictSource ?? 'initial_traffic';
      } else if (decision === 'si_refused') {
        rule = `tower refused Grob straight-in (${conflictSource ?? 'traffic'} priority)`;
        cause = conflictSource ?? 'tower_si';
      } else {
        rule = `tower cleared Grob straight-in with ${conflictSource ?? 'traffic'} in merge window`;
        cause = conflictSource ?? 'tower_si';
      }
      events.push({
        idA: p.id,
        idB: q.id,
        typeA: p.type,
        typeB: q.type,
        pairClass: pairClassOf(p.type, q.type),
        severity: 'amber',
        maxTier: 2,
        tier: 'tower_hitl',
        primaryKind: decision,
        moves: [decision],
        layer: 'tower',
        rule,
        cause,
        hasRoutineSpacing: false,
        hasPilotAbort: false,
        hasTowerHitl: true,
        towerHitlKinds: [decision],
        hasImmediateRisk: false,
        hasRunwayBusy: cause === 'runway_busy',
        hasPilotError: false,
        nmac: false,
        collision: false,
        cpaWithin1500: false,
        trigger: {
          t: r2(t),
          x: r1(actor.x),
          y: r1(actor.y),
          alt: r0(actor.alt),
          altA: r0(p.alt),
          altB: r0(q.alt),
          latFt: r0(latFt),
          vertFt: r0(vertFt),
          kind: decision,
          actorId: actor.id,
          actorX: r1(actor.x),
          actorY: r1(actor.y),
          actorAlt: r0(actor.alt),
          phaseA: p.phase ?? 'unknown',
          phaseB: q.phase ?? 'unknown',
          routeA: p.routeId ?? null,
          routeB: q.routeId ?? null,
          meta: { minGapFt: r0(minGapFt), inSec: r0(inSec), conflictSource, conflictingTrafficCount },
        },
        cpa: null,
      });
    },

    /**
     * Tier 1 Pilot Abort induced by CH 3 VHF queue saturation (`vhf_unseq_fly_through` or `vhf_uncleared_go_around`, TR-264).
     * Emits an immediate-close actor-position event compatible with `hotspot-worker.js` validation.
     */
    onVhfAbort(t, actor, { kind = 'vhf_uncleared_go_around', rule = null, cause = 'vhf_saturation', meta = null } = {}) {
      if (mode === 'geometric' || !actor) return;
      if (!Number.isFinite(actor.x) || !Number.isFinite(actor.y) || !Number.isFinite(actor.alt)) return;
      if (t < warmupSec) {
        warmupDiscarded++;
        return;
      }
      const pt = {
        t: r2(t),
        x: r1(actor.x),
        y: r1(actor.y),
        alt: r0(actor.alt),
        altA: r0(actor.alt),
        altB: r0(actor.alt),
        latFt: 0,
        vertFt: 0,
        phaseA: actor.phase ?? 'unknown',
        phaseB: actor.phase ?? 'unknown',
      };
      events.push({
        idA: actor.id,
        idB: 'CH3_VHF',
        typeA: actor.type,
        typeB: actor.type,
        pairClass: pairClassOf(actor.type, actor.type),
        severity: 'amber',
        maxTier: 1,
        tier: 'pilot_abort',
        primaryKind: kind,
        moves: [kind],
        layer: 'rules',
        rule: rule ?? kind,
        cause,
        hasRoutineSpacing: false,
        hasPilotAbort: true,
        hasTowerHitl: false,
        towerHitlKinds: [],
        hasImmediateRisk: false,
        hasRunwayBusy: false,
        hasPilotError: false,
        nmac: false,
        collision: false,
        cpaWithin1500: false,
        trigger: {
          ...pt,
          kind,
          actorId: actor.id,
          actorX: pt.x,
          actorY: pt.y,
          actorAlt: pt.alt,
          routeA: actor.routeId ?? null,
          routeB: null,
          ...(meta ? { meta } : {}),
        },
        cpa: null,
      });
    },

    /**
     * Tier 2b Ad-Hoc Tower HITL Demand (Rev 2 Aim 2 / Q3 / G2): non-procedural conflict requiring controller
     * intervention (`climb_out_overtake`, `stacked_downwind_tie`, `mixed_final_catchup`). Preserves `hasTowerHitl`
     * even if the pair later escalates to Tier 3 NMAC/skill evasion (Trap 1A).
     */
    onTowerHitlDemand(t, actor, other, kind, { rule = null, meta = null } = {}) {
      if (mode === 'geometric' || !actor || !other || actor.id === other.id) return;
      if (isFormationProtectedPair(actor, other, t)) return;
      if (actor.taxi || actor.ground || actor.onGround || other.taxi || other.ground || other.onGround) return;
      const key = pairKeyOf(actor.id, other.id);
      const existing = open.get(key);
      if (existing && existing.towerHitlKinds.includes(kind) && existing.lastDemandT != null && (t - existing.lastDemandT) < 2.0) {
        existing.lastActiveT = t;
        existing.lastDemandT = t;
        return;
      }
      recordEvent(t, actor, other, {
        kind,
        tier: 2,
        severity: 'amber',
        layer: 'tower_demand',
        rule: rule ?? kind,
        cause: kind,
        hitlKind: kind,
        meta,
      });
    },

    /** Procedural spacing / runway-busy event (`extend_downwind`, `break_later`, `perch_anyway`, `si_refused`, `runway_busy`, `short_extend`). */
    onSpacing(t, actor, other, kind, { rule = null, cause = null, meta = null } = {}) {
      if (mode === 'geometric' && kind !== 'runway_busy') return;
      if (other && isFormationProtectedPair(actor, other, t)) return;
      const mappedKind = kind === 'runway_busy' ? 'go_around' : kind;
      const resolvedCause = kind === 'runway_busy'
        ? 'runway_busy'
        : (kind === 'short_extend' ? (cause ?? 'short_extend') : cause);
      const tier = tierOfSpacingKind(kind);
      const key = other ? pairKeyOf(actor.id, other.id) : `${actor.id}\u0000RWY_BUSY`;
      const otherObj = other ?? { id: 'RWY_BUSY', type: 'CT-156', x: actor.x, y: actor.y, alt: actor.alt, phase: 'rollout', taxi: true };
      const useActor = ACTOR_POSITION_KINDS.has(kind);
      const triggerPt = useActor
        ? { x: actor.x, y: actor.y, alt: actor.alt }
        : { x: (actor.x + otherObj.x) / 2, y: (actor.y + otherObj.y) / 2, alt: (actor.alt + otherObj.alt) / 2 };
      const info = {
        kind: mappedKind,
        tier,
        severity: 'amber',
        layer: tier === 2 ? 'tower' : 'rules',
        rule: rule ?? (kind === 'runway_busy' ? 'runway busy' : kind),
        cause: resolvedCause,
        hitlKind: tier === 2 ? kind : null,
        meta,
      };
      let ep = open.get(key);
      if (!ep) {
        ep = makeEncounter(key, t, actor, otherObj, triggerPt, { ...info, kind });
        if (kind === 'runway_busy') {
          ep.primaryKind = 'go_around';
          ep.moves[0] = 'go_around';
          ep.trigger.kind = 'go_around';
          ep.runwayBusyOnly = true;
        }
        return;
      }
      ep.lastActiveT = t;
      appendMove(ep, mappedKind);
      applyFlags(ep, info);
    },

    /** Deconfliction move recorded AFTER `sim.js` fallback (excludes avoidanceBreakout recovery and flinch->breakout continuation). */
    onDeconflict(t, actor, other, decision) {
      if (mode === 'geometric') return;
      if (!actor || !other || actor.id === other.id) return;
      if (isFormationProtectedPair(actor, other, t)) return;
      if (actor.taxi || actor.ground || actor.onGround || other.taxi || other.ground || other.onGround) return;
      const cls = classifyDeconflictMove(decision.move, decision.layer, decision.rule);
      recordEvent(t, actor, other, {
        kind: cls.kind,
        tier: cls.tier,
        severity: cls.severity,
        immediateRisk: cls.immediateRisk,
        layer: decision.layer,
        rule: decision.rule,
        cause: cls.cause,
      });
    },

    /** Mid-air collision (< 35 ft 3D hitbox in `collisionTick`). Always Tier 3 + immediateRisk + nmac + collision. */
    onCollision(t, a, b, closestFt) {
      if (!a || !b || a.taxi || a.ground || a.onGround || b.taxi || b.ground || b.onGround) return;
      if (isCoupledFlightPair(a, b)) return;
      const kind = mode === 'geometric' ? 'geo_collision' : 'collision';
      recordEvent(t, a, b, {
        kind,
        tier: 3,
        severity: 'red',
        layer: 'collision',
        rule: 'mid-air collision (< 35 ft)',
        cause: null,
        immediateRisk: true,
        nmac: true,
        collision: true,
        meta: { closestFt: r1(closestFt) },
      });
    },

    /**
     * Per-step proximity & encounter-lifecycle update (called right after `collisionTick` with the airborne `flying` list).
     * Trap 1B order: checks Aviation NMAC (< 500 ft lat AND < 100 ft vert, never planned-stack exempt) BEFORE
     * Red (< 200 x 200 ft, with ±15 ft level-off ripple guard on 200 ft planned stacks) BEFORE Caution (< 500 x 500 ft,
     * exempt if strictly level planned stack).
     */
    onStep(t, flying, limits, patternForFn) {
      const cautionLat = limits.cautionLatFt;
      const cautionVert = limits.cautionVertFt;
      const redLat = limits.latFt;
      const redVert = limits.vertFt;
      const maxVert = Math.max(cautionVert, redVert, NMAC_VERT_FT);
      const maxLat = Math.max(cautionLat, redLat, NMAC_LAT_FT);

      for (let i = 0; i < flying.length; i++) {
        const p = flying[i];
        if (p.taxi || p.ground || p.onGround) continue;
        const px = p.x, py = p.y, palt = p.alt;
        for (let j = i + 1; j < flying.length; j++) {
          const q = flying[j];
          if (q.taxi || q.ground || q.onGround) continue;
          if (isFormationProtectedPair(p, q, t)) continue;
          const vertFt = Math.abs(palt - q.alt);
          if (vertFt >= maxVert) continue;
          const dx = px - q.x;
          if (dx >= maxLat || dx <= -maxLat) continue;
          const dy = py - q.y;
          if (dy >= maxLat || dy <= -maxLat) continue;
          const latFt = Math.hypot(dx, dy);
          const inNmac = latFt < NMAC_LAT_FT && vertFt < NMAC_VERT_FT;
          const inRed = latFt < redLat && vertFt < redVert;
          const inCaution = !inNmac && !inRed && latFt < cautionLat && vertFt < cautionVert;
          if (!inNmac && !inRed && !inCaution) continue;

          if (inNmac) {
            // Standard Aviation NMAC (< 500 ft lat AND < 100 ft vert): NEVER masked by planned stacks.
            recordEvent(t, p, q, {
              kind: mode === 'geometric' ? 'geo_nmac' : 'aviation_nmac',
              tier: 3,
              severity: 'red',
              layer: 'proximity',
              rule: 'aviation NMAC (< 500 ft lat and < 100 ft vert)',
              nmac: true,
              immediateRisk: inRed,
            });
          } else if (inRed) {
            // Planned 200 ft vertical stack ripple guard (Rev 2 Q5): strictly level 2,700 ft SI over 2,500 ft level
            // climb-out dipping to 185-199 ft (within ±15 ft ripple) is not an unplanned Red breach.
            const stack = plannedStackInfo(p, q, patternForFn(p), patternForFn(q), { includeClimbOutLevel: true });
            const isLevelStackRipple = stack.planned && stack.nominalSepFt >= 200
              && vertFt >= stack.nominalSepFt - LEVEL_STACK_RIPPLE_FT;
            if (isLevelStackRipple) {
              const ep = open.get(pairKeyOf(p.id, q.id));
              if (ep) {
                const [a, b] = p.id < q.id ? [p, q] : [q, p];
                updateCpa(ep, t, a, b, latFt, vertFt);
              }
            } else {
              recordEvent(t, p, q, {
                kind: mode === 'geometric' ? 'geo_red' : 'red_bubble',
                tier: 3,
                severity: 'red',
                layer: 'proximity',
                rule: 'red conflict bubble (< 200 x 200 ft)',
                immediateRisk: true,
              });
            }
          } else {
            const key = pairKeyOf(p.id, q.id);
            const stack = plannedStackInfo(p, q, patternForFn(p), patternForFn(q), { includeClimbOutLevel: true });
            if (stack.planned) {
              const ep = open.get(key);
              if (ep) {
                const [a, b] = p.id < q.id ? [p, q] : [q, p];
                updateCpa(ep, t, a, b, latFt, vertFt);
              }
            } else {
              recordEvent(t, p, q, {
                kind: mode === 'geometric' ? 'geo_caution' : 'unplanned_caution',
                tier: 1,
                severity: 'amber',
                layer: 'proximity',
                rule: 'unplanned caution (< 500 x 500 ft)',
              });
            }
          }
        }
      }

      if (open.size === 0) return;
      const byId = new Map();
      for (let i = 0; i < flying.length; i++) {
        const ac = flying[i];
        if (!ac.taxi && !ac.ground && !ac.onGround) byId.set(ac.id, ac);
      }

      // Update CPA and close finished encounters.
      for (const ep of [...open.values()]) {
        const a = byId.get(ep.idA);
        const b = byId.get(ep.idB);
        if (!a || !b) {
          closeEncounter(ep);
          continue;
        }
        const latFt = Math.hypot(a.x - b.x, a.y - b.y);
        const vertFt = Math.abs(a.alt - b.alt);
        updateCpa(ep, t, a, b, latFt, vertFt);
        const holdingSpacing = (a.spacing?.deconflict?.with === b.id) || (b.spacing?.deconflict?.with === a.id);
        const holdingPerch = ep.hasPerchAnyway && (a.landing?.perchRoll === 'perch' || b.landing?.perchRoll === 'perch');
        const holdingShortExt = ep.hasShortExtend && (a.landing?.shortExtRoll === 'short' || b.landing?.shortExtRoll === 'short');
        const holdingDemand = ep.lastDemandT != null && (t - ep.lastDemandT) <= 2.5;
        if (holdingSpacing || holdingPerch || holdingShortExt || holdingDemand || latFt < HOTSPOT_CLOSE_LAT_FT) {
          ep.lastActiveT = t;
          continue;
        }
        if (ep.siRefusedOnly || ep.runwayBusyOnly || latFt >= HOTSPOT_CLOSE_LAT_FT || (t - ep.lastActiveT) > HOTSPOT_STALE_SEC) {
          closeEncounter(ep);
        }
      }
    },

    /** Closes all open encounters at end of run. */
    flush() {
      for (const ep of [...open.values()]) closeEncounter(ep);
    },

    /** Resets all state (e.g. if sim.reset() is called). */
    reset() {
      open.clear();
      events.length = 0;
      warmupDiscarded = 0;
    },

    /** Returns closed post-warmup encounters. */
    getEvents() {
      return events;
    },

    /** Returns summary diagnostics of the logger. */
    getStats() {
      return { totalEvents: events.length, openCount: open.size, warmupDiscarded };
    },
  };
}
