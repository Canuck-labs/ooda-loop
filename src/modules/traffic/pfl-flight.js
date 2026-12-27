// The PFL flown (Traffic spec 4.5): the zoom or level slow-down, then the glide along the chain of the plan, re-planning
// at the keys and when the energy margin says so, the drag ladder, the square-off when high, the round-out and the flare.
// One run object carries the flight's state (the plan, where it is on the chain, the drag, the margin, the outcome) from
// one phase of the step to the next. Built on pfl-geometry.js and pfl-joins.js.

import { ktToFtps, KT_TO_FTPS, G_FTPS2, FT_PER_NM } from '../../core/units.js';
import { DEG, wrapDeg180 } from '../../core/angles.js';
import { dampedClimbG, easeValue } from '../../core/flight-math.js';
import { glideDragPerWeight } from '../../core/t6-performance.js';
import { windTriangle } from '../../core/wind.js';
import { iasToTasKt, heightFactor } from './weather.js';
import { legOffsetsFt } from '../../core/geo.js';
import { makePilot, bankFor, trackForLine, lineOf, HOLD_RADIUS_FT, PILOT_DT, PFL_ROLL } from './circuit.js';
import { RUNWAY_29L_HDG_DEG, THRESHOLD_DATA_ELEV_FT, PFL_KEY_ALT_FT, RUNWAY_WIDTH_FT } from './airfield.js';
import { DEFAULTS, LIMITS } from './defaults.js';
import {
  PFL, PFL_CONFIGS, PFL_CONFIG_LABELS, clamp, dist, bearing, stallG, glideKias, tradeFloorKias, speedTradeFt, speedAboveFt,
  flownGlideRatio, orbitRadiusFt, directTurnRadiusFt, pflMaxBankDeg, pflGeometry, startBlendedCircle,
  initialClimbRad, initZoomState, zoomPitchStep, zoomBank, flyZoomPlan, buildChain, chainLocate, chainBank, chainSum, chainFtTo, planAt, arcToAim,
  neededFt, minDragPlan, PFL_STEP,
} from './pfl-geometry.js';
import { chooseJoin, chooseDirect, squarePath, orbitPath } from './pfl-joins.js';

const MAX_STEPS = 25000;

/** The point a zoom turns toward: the join on the circle, the line-up point of a direct, or the plan's next point. */
function zoomAim(plan, from) {
  const p = plan?.path ?? [];
  return p.find((q) => q.theta !== undefined || q.key === 'lined_up') ?? p[1] ?? from;
}

// ── The run and its helpers ───────────────────────────────────────────────────

/** A new path to fly from here: its chain is built once, and the aircraft flies it from its start. */
function usePath(r, p) {
  r.path = p;
  r.chain = buildChain(r.path, directTurnRadiusFt(r.s.alt, r.wind?.windKt ?? 0));
  r.loc = chainLocate(r.chain, 0, r.s);
  r.seg = r.chain.pieces[r.loc.idx]?.owner ?? 0;
  r.planFromN = r.n;
}

function replan(r, next) {
  r.plan = next;
  usePath(r, next.path.map((p, i) => (i === 0 ? { ...p, x: r.s.x, y: r.s.y } : p)));
  r.lowKeyChecked = false; // a new plan below Low Key height is looked at again: can it make the runway? (TR-215)
}

/** Height needed from where the aircraft is on its own chain (the planned drag of `p`, which has the same points as path). */
function need(r, p, cfgNow, takeNext = false, stopAtKey = 'aim', maxPlan = 3) {
  const stop = p.findIndex((q) => q.key === stopAtKey);
  if (stop >= 0 && stop <= r.seg) return 0;
  const base = takeNext ? Math.min(3, cfgNow + 1) : cfgNow;
  return chainSum(r.chain, (o) => p[o]?.plan ?? 0, r.loc.idx, r.loc.along, r.s.alt, r.wind, {
    base, maxPlan, stopOwner: stop >= 0 ? stop : Infinity, kiasNow: r.s.ias, groundFt: r.ground,
  });
}

function ftTo(r, key) {
  const stop = r.path.findIndex((q) => q.key === key);
  return chainFtTo(r.chain, r.loc.idx, r.loc.along, stop >= 0 ? stop : Infinity);
}

const calcMarginTag = (m) => (m > 150 ? 'high' : m < -PFL.onProfileFt ? 'low' : 'on profile');

function getSegmentType(r) {
  if (r.state === 'zoom') return 'zoom';
  if (r.state === 'slow') return 'decel';
  if (r.roundOut?.flare) return 'flare';
  if (r.roundOut) return 'roundout';
  return r.chain.pieces[r.loc.idx]?.kind === 'arc' ? 'arc' : 'straight';
}

function setRec(r, decision, extra = {}) {
  r.s.rec = {
    tSec: Math.round(r.n * PILOT_DT * 100) / 100,
    decision,
    config: PFL_CONFIG_LABELS[r.cfg],
    cfgIndex: r.cfg,
    segmentType: extra.segmentType ?? getSegmentType(r),
    marginFt: extra.marginFt !== undefined ? extra.marginFt : (Number.isFinite(r.margin) ? Math.round(r.margin) : null),
    marginTag: extra.marginTag !== undefined ? extra.marginTag : (Number.isFinite(r.margin) ? calcMarginTag(r.margin) : null),
    pastLowKey: r.pastLowKey,
    lowKeyChecked: r.lowKeyChecked,
    ...extra,
  };
}

const tdKeyOf = (r) => (r.path.some((p) => p.key === 'touchdown') ? 'touchdown' : 'aim');

function marginNow(r) {
  const tdKey = tdKeyOf(r);
  return r.s.alt - r.ground - need(r, r.path, r.cfg, false, r.cfg >= 3 ? tdKey : 'aim', 3);
}

function onCircle(r) {
  const { path, seg } = r;
  return path[seg]?.theta !== undefined ||
    path[seg]?.falseCircle ||
    ['threshold', 'touchdown', 'aim', 'rollout'].includes(path[seg]?.key) ||
    r.plan.kind === 'direct';
}

/**
 * How the final is flown, from the settings (TR-214 / TR-215, ratified the owner's ruling):
 *  - hold120 (TR-214) holds 120 KIAS to the first-stage flare at firstStageFt AGL, with no speed trade before it;
 *  - ejectAtLowKey (TR-215) ejects at Low Key height when even a direct glide can't reach the threshold within
 *    the wind-accurate height stretch of the first-stage flare + flare (`ejectShortFt`).
 */
function flareRuleOf(settings = {}, ground = THRESHOLD_DATA_ELEV_FT, wind = { windFromDeg: 360, windKt: 0 }, geo = null) {
  const [lo, hi] = LIMITS.pflFirstStageFt;
  const ft = Number(settings.pflFirstStageFt);
  const hold120 = settings.pflHold120 !== false;
  const firstStageFt = Number.isFinite(ft) ? Math.min(hi, Math.max(lo, ft)) : DEFAULTS.pflFirstStageFt;

  // Wind-accurate ground/air ratio along the runway on final at 120 KIAS gear down.
  const tas = iasToTasKt(PFL.glideGearKias, ground);
  const wt = windTriangle(geo?.rwyDeg ?? RUNWAY_29L_HDG_DEG, tas, wind?.windFromDeg ?? 360, wind?.windKt ?? 0);
  const gs = wt.canHoldTrack ? Math.max(wt.groundSpeedKt, 20) : 20;
  const ratioGnd = flownGlideRatio(1, ground) * (gs / Math.max(tas, 1));

  const roundOutFt = hold120 ? firstStageFt : PFL.preFlareFt;
  const stageSpanFt = Math.max(0, roundOutFt - PFL.flareFromFt);
  const rawStretchFt = stageSpanFt * (1 / Math.tan(PFL.preFlareDeg * DEG) - ratioGnd) / Math.max(ratioGnd, 1);
  // First-stage flare trades airspeed energy down toward the shaker floor; cap stretch to usable kinetic energy (est.).
  const maxEnergyStretchFt = speedTradeFt(PFL.glideGearKias, ground, 1) * 0.75;
  const stretchFt = clamp(rawStretchFt, 0, maxEnergyStretchFt);
  const transitionLossFt = 25; // pitch transition loss pulling from glide path to -3° at 2 G/s (est.)
  const flareStretchFt = PFL.flareStretchFt; // ~45 ft realistic flare stretch from 15 ft AGL (est.)
  const tradeFt = hold120 ? 0 : speedTradeFt(PFL.glideGearKias, ground, 1);
  return {
    hold120,
    firstStageFt,
    ejectAtLowKey: settings.pflEjectAtLowKey !== false,
    ejectShortFt: Math.max(0, stretchFt - transitionLossFt + flareStretchFt + tradeFt),
  };
}

// ── The start: the first plan ─────────────────────────────────────────────────

function startRun(start, wind, options) {
  const practice = Boolean(options.practice);
  const geo = pflGeometry(wind.windFromDeg, wind.windKt, options.settings);
  const ground = THRESHOLD_DATA_ELEV_FT;
  const rule = flareRuleOf(options.settings, ground, wind, geo);
  const mid = options.midGlide ?? null;

  const pilot = makePilot(
    {
      x: start.x,
      y: start.y,
      alt: start.alt,
      ias: start.kias,
      hdg: start.headingDeg ?? RUNWAY_29L_HDG_DEG,
      src: 0,
      phase: 'pfl',
    },
    wind
  );

  const { s } = pilot;
  s.rollLimits = PFL_ROLL;
  s.bank = Number.isFinite(start.bankDeg) ? start.bankDeg : 0;
  s.rollRate = Number.isFinite(start.rollRateDps) ? start.rollRateDps : 0;
  s.rollAccel = Number.isFinite(start.rollAccelDps2) ? start.rollAccelDps2 : 0;
  // Gear and flap already down stay down: with the engine failed there is no hydraulic pressure to raise them
  // (the owner's ruling), so the glide starts in the aircraft's configuration and only ever adds drag.
  const cfg = clamp(Math.round((mid ? mid.cfgIndex : start.cfgIndex) ?? 0), 0, 3);
  s.configName = PFL_CONFIGS[cfg];
  s.rec = { decision: '', config: PFL_CONFIG_LABELS[cfg] };
  const notes = [];

  // The zoom / climb-bleed is planned first, so the join is chosen from where it really ends (spec 4.5 items 5, 6; the owner's ruling).
  const isArea = Boolean(options.fromArea) || dist(geo.th, start) > 3.5 * FT_PER_NM;
  const canSquare = mid ? Boolean(mid.patternPfl) : (!practice && !isArea);
  const startHdg = start.headingDeg ?? RUNWAY_29L_HDG_DEG;
  const startTrk = pilot.trackDeg();
  const hAgl0 = start.alt - ground;
  const climbFtps0 = Number.isFinite(start.climbFtps) ? start.climbFtps : 0;
  const isClimbing = !mid && climbFtps0 > PFL.climbingThresholdFtps;
  const tas0 = ktToFtps(iasToTasKt(start.kias, start.alt));
  const gamma0 = mid
    ? -Math.asin(clamp(glideDragPerWeight(PFL_CONFIGS[cfg], start.kias, start.alt, 1), 0, 1))
    : initialClimbRad(climbFtps0, tas0);
  // The pilot starts on the flight path the pitch model starts on, so the first steps don't snap to level (F-02).
  s.climb = tas0 * Math.sin(gamma0);
  const canClimbOut = isClimbing && start.kias > PFL.glideCleanKias + 2;
  const onShortFinal = !mid && cfg >= 1 && start.kias <= PFL.glideCleanKias + 2
    && Math.abs(wrapDeg180(startTrk - geo.rwyDeg)) <= 45 && dist(geo.th, start) <= 2 * FT_PER_NM;
  const lowImmediate = !mid && !canClimbOut && (hAgl0 <= PFL.lowAltImmediateEjectAglFt || onShortFinal);
  const zoomMode = mid ? null : (start.kias > PFL.zoomAboveKias && (!lowImmediate || canClimbOut)) ? 'zoom' : (canClimbOut ? 'climb_bleed' : null);
  const zooming = zoomMode !== null;
  s.phase = zooming ? 'pfl_zoom' : 'pfl';

  let zoomTrackDeg = null;
  let plan;
  let planFrom = { x: start.x, y: start.y, alt: start.alt, trackDeg: startTrk };
  if (mid?.plan) {
    plan = mid.plan;
  } else if (zooming) {
    const straight = flyZoomPlan(start, wind, startHdg, zoomMode);
    const joinAt = (top) => chooseJoin(geo, top, top.alt, top.trackDeg, wind, {
      canSquare, bankDeg: top.bankDeg, cfgNow: cfg, hold120: rule.hold120, kias: top.kias,
    });
    const first = joinAt(straight);
    if (first.kind !== 'none') {
      zoomTrackDeg = bearing(start, zoomAim(first, straight));
      if (Math.abs(wrapDeg180(zoomTrackDeg - startHdg)) < 5) zoomTrackDeg = startHdg;
      const top = zoomTrackDeg === startHdg ? straight : flyZoomPlan(start, wind, zoomTrackDeg, zoomMode);
      const turnedPlan = zoomTrackDeg === startHdg ? first : joinAt(top);
      if (turnedPlan.kind !== 'none') {
        plan = turnedPlan;
        planFrom = top;
      } else {
        // Turning toward zoomAim lost the join (e.g. tight crosswind turn circle): keep the straight zoom that found one.
        zoomTrackDeg = startHdg;
        plan = first;
        planFrom = straight;
      }
    } else {
      // Smart zoom turn aim: probe turning toward Low Key, High Key (upwind circle anchor in strong crosswinds), or Threshold.
      let adopted = null;
      let thProbe = null;
      for (const target of [geo.lowKey, geo.highKey, geo.th]) {
        if (dist(start, target) <= 10) continue;
        const trk = bearing(start, target);
        if (Math.abs(wrapDeg180(trk - startHdg)) < 5) continue;
        const probeTop = flyZoomPlan(start, wind, trk, zoomMode);
        const probePlan = joinAt(probeTop);
        if (target === geo.th) thProbe = { trk, top: probeTop, plan: probePlan };
        if (probePlan.kind !== 'none') {
          adopted = { trk, top: probeTop, plan: probePlan };
          break;
        }
      }
      if (adopted) {
        zoomTrackDeg = adopted.trk;
        plan = adopted.plan;
        planFrom = adopted.top;
      } else if (thProbe) {
        zoomTrackDeg = thProbe.trk;
        plan = thProbe.plan;
        planFrom = thProbe.top;
      } else {
        zoomTrackDeg = dist(start, geo.th) > 10 ? bearing(start, geo.th) : startHdg;
        const top = zoomTrackDeg === startHdg ? straight : flyZoomPlan(start, wind, zoomTrackDeg, zoomMode);
        plan = zoomTrackDeg === startHdg ? first : joinAt(top);
        planFrom = top;
      }
    }
  } else {
    // Slowing level to glide speed: the speed above it is height in hand (energy height, spec 4.5 item 6).
    const avail = start.alt + speedAboveFt(start.kias, glideKias(cfg), start.alt);
    plan = chooseJoin(geo, s, avail, startTrk, wind, {
      allowHighKey: !mid?.pastLowKey, canSquare, bankDeg: s.bank, cfgNow: cfg, hold120: rule.hold120, kias: glideKias(cfg),
    });
    planFrom = { x: s.x, y: s.y, alt: avail, trackDeg: startTrk };
  }

  // High Key arrival corridor (Pillar 12): accept either wind-shifted High Key or calm threshold reference;
  // smoothly blend any offset onto geo.lowKey via startBlendedCircle so there is zero dogleg or reversal.
  const nearHk = dist(s, geo.highKey) <= PFL.atHighKeyFt || dist(s, geo.th) <= PFL.atHighKeyFt;
  const hkMin = practice ? PFL.highKeyMinFt - 150 : PFL.highKeyMinFt;
  if (!mid?.plan && !mid?.pastLowKey && nearHk && s.alt >= hkMin) {
    const circleGeo = dist(s, geo.highKey) > 150 ? startBlendedCircle(geo, s, 0) : geo;
    const hkArc = { curveId: 'pfl_circle', r: circleGeo.radiusAt(0), side: -1 };
    plan = {
      kind: 'highKey',
      path: [
        { x: s.x, y: s.y, plan: 0, theta: 0, key: 'high_key', highKeyCheck: true, arc: hkArc },
        ...arcToAim(circleGeo, PFL.joinStepDeg),
      ],
      theta: 0,
      label: 'At High Key',
    };
    zoomTrackDeg = startHdg;
  }

  const patternPfl = mid ? Boolean(mid.patternPfl) : !practice && !isArea && plan.kind !== 'highKey';
  // A pattern PFL that starts high near the circle is squared off from the start (TR-113), rather than flown onto a high join first.
  if (!mid?.plan && patternPfl && plan.kind === 'circle' && plan.theta < PFL.squareBaseDeg && dist(geo.th, planFrom) <= PFL.squareWithinFt) {
    const sq = squarePath(geo, plan.path, 0, planFrom, planFrom.trackDeg, planFrom.alt, wind, 'aim', cfg, plan.theta);
    if (sq) {
      plan = { ...plan, path: sq, label: 'Square off' };
      notes.push(`squared off at ${Math.round(start.alt)} ft`);
    }
  }
  const path = plan.path;
  const initChain = buildChain(path, directTurnRadiusFt(s.alt, wind?.windKt ?? 0));
  const initLoc = chainLocate(initChain, 0, s);

  const r = {
    // Fixed for the run.
    practice, geo, ground, mid, wind, pilot, s, notes, planLog: [], startHdg, zooming, zoomMode, patternPfl,
    skipHoldBank: Boolean(mid?.skipHoldBank),
    // The plan and where the aircraft is on it.
    plan, path, chain: initChain, loc: initLoc, seg: initChain.pieces[initLoc.idx]?.owner ?? 0,
    zoomTrackDeg, state: mid ? 'glide' : zooming ? 'zoom' : 'slow', lastKey: undefined,
    pastLowKey: Boolean(mid?.pastLowKey),
    // The step count and the steps things last happened at.
    n: 0, planFromN: 0, lastConfigChangeN: -100, lastSquareN: -1e9, ejectAtN: null,
    // The drag, the margin and the round-out; the final's rule (TR-214, TR-215).
    cfg, margin: 0, roundOut: mid?.roundOut ? { ...mid.roundOut } : null, goingShort: false, rule,
    lowKeyChecked: Boolean(mid?.lowKeyChecked),
    // The pitch: flight path angle and G between steps.
    z: initZoomState(gamma0),
    // How it ends.
    outcome: null, touchdown: null, eject: null, gate: mid?.gate ? { ...mid.gate } : null,
  };

  r.margin = marginNow(r);
  const startLabel = mid
    ? (mid.decision || plan.label)
    : zooming
      ? (plan.kind === 'none' || plan.label === 'Eject'
          ? (zoomMode === 'climb_bleed' ? 'Climb to 125: assessing' : 'Zoom: assessing')
          : `${zoomMode === 'climb_bleed' ? 'Climb to 125' : 'Zoom'}: ${plan.label.toLowerCase()}`)
      : `Slow to ${glideKias(cfg)}: ${plan.label.toLowerCase()}`;
  setRec(r, startLabel);
  s.tag = undefined;
  pilot.record();

  // Never eject during zoom / climb-bleed: re-assess at the 125 KIAS apex (the owner's ruling).
  // Non-zoom unable flights: Practice goes around; low/dirty short-final ejects immediately; <= Low Key gets 5 s OODA; > Low Key glides to 3,700 ft MSL (TR-215).
  if (!zooming && (plan.kind === 'none' || plan.label === 'Eject')) {
    r.goingShort = true;
    notes.push(`can't make the runway (${Math.round(s.alt)} ft MSL)`);
    if (r.practice) {
      setRec(r, 'Short: go around');
    } else if (lowImmediate) {
      r.ejectAtN = 0;
      setRec(r, "Can't make it: ejecting");
    } else if (s.alt <= PFL_KEY_ALT_FT.lowKey) {
      r.ejectAtN = Math.round(PFL.ejectDecideSec / PILOT_DT);
      setRec(r, "Can't make it: ejecting");
    } else {
      r.ejectAtN = null;
      setRec(r, "Can't make it: ejecting");
    }
  }
  return r;
}

// ── The phases of one step ────────────────────────────────────────────────────

/** Passing a point of the path: the key tag, and at High Key the orbit, the false High Key or carrying on. */
function passPoint(r, segIdx = r.seg) {
  const { s, pilot, geo, ground, wind } = r;
  const passed = r.path[segIdx];
  if (r.state === 'zoom' || !passed || passed === r.lastKey) return false;
  r.lastKey = passed;
  if (passed.key && ['high_key', 'low_key', 'final_key'].includes(passed.key)) s.tag = passed.key;
  if (passed.key === 'low_key') r.pastLowKey = true;
  if (!passed.highKeyCheck) return false;
  const rest = r.path.slice(segIdx + 1);
  const circleGeo = dist(s, geo.highKey) > 40 ? startBlendedCircle(geo, s, 0) : geo;
  const anchor = circleGeo.at(0);
  const hkArc = { curveId: 'pfl_circle', r: circleGeo.radiusAt(0), side: -1 };
  const normalCircle = [{ x: anchor.x, y: anchor.y, theta: 0, plan: Math.max(r.cfg, 1), arc: hkArc }, ...arcToAim(circleGeo, PFL.joinStepDeg)];

  let lapPath = null, lapLoss = Infinity;
  if (s.alt > PFL.highKeyMaxFt) {
    const lap = orbitPath(s, pilot.trackDeg(), orbitRadiusFt(s.alt));
    // Attach highKeyCheck directly to the final orbit point while keeping its orbit arc so the last 5° stays curved.
    lapPath = lap.map((p, idx) => (idx === lap.length - 1
      ? { ...p, theta: 0, plan: r.cfg, key: 'high_key', highKeyCheck: true, orbit: undefined }
      : { ...p, plan: r.cfg }));
    lapLoss = neededFt(lapPath, 0, s, s.alt, r.cfg, wind, false, 'high_key', r.cfg, s.ias);
  }
  if (lapPath && s.alt - lapLoss >= PFL.highKeyMinFt) {
    if (s.alt - lapLoss > PFL.highKeyMaxFt && r.cfg < 1) {
      const lapGear = neededFt(lapPath, 0, s, s.alt, 1, wind, false, 'high_key', 1, s.ias);
      if (s.alt - lapGear >= PFL.highKeyMinFt) {
        r.cfg = 1;
        s.configName = PFL_CONFIGS[1];
        r.lastConfigChangeN = r.n;
        r.notes.push('gear early to make the High Key window');
      }
    }
    usePath(r, [...lapPath.map((p) => ({ ...p, plan: Math.max(p.plan, r.cfg) })), ...arcToAim(circleGeo, PFL.joinStepDeg)]);
    setRec(r, r.cfg ? 'Orbit at High Key, gear early' : 'Orbit at High Key');
  } else if (s.alt > PFL.highKeyMinFt) {
    if (lapPath && r.cfg < 1) {
      r.cfg = 1;
      s.configName = PFL_CONFIGS[1];
      r.lastConfigChangeN = r.n;
      r.notes.push('gear early: an orbit would end below the High Key window');
    }
    const cfgFk = Math.max(r.cfg, 1);
    const hkProfile = ground + neededFt(normalCircle, 0, anchor, s.alt, cfgFk, wind, false, 'aim', 3, s.ias);
    const excess = Math.max(0, s.alt - Math.max(PFL.highKeyMinFt, hkProfile));
    // Wind-aware extension `d`: outbound along runway (+u) plus return along downwind (-u).
    const tas = iasToTasKt(glideKias(cfgFk), s.alt);
    const wtOut = windTriangle(geo.rwyDeg, tas, wind.windFromDeg ?? 360, wind.windKt ?? 0);
    const wtBack = windTriangle((geo.rwyDeg + 180) % 360, tas, wind.windFromDeg ?? 360, wind.windKt ?? 0);
    const gsOut = wtOut.canHoldTrack ? Math.max(wtOut.groundSpeedKt, 20) : 20;
    const gsBack = wtBack.canHoldTrack ? Math.max(wtBack.groundSpeedKt, 20) : 20;
    const roundTripFactor = tas / gsOut + tas / gsBack;
    const d = clamp(excess * heightFactor(s.alt) * flownGlideRatio(cfgFk, s.alt) / Math.max(roundTripFactor, 1), 0, 20000);
    if (d <= 50) {
      usePath(r, normalCircle);
      setRec(r, decisionNow(r));
    } else {
      const off = { x: geo.u.x * d, y: geo.u.y * d };
      const fhk = { x: anchor.x + off.x, y: anchor.y + off.y };
      const semi = [];
      for (let th = PFL.joinStepDeg; th <= 180 + 1e-6; th += PFL.joinStepDeg) {
        const p = circleGeo.at(th);
        const arc = { curveId: 'false_circle', r: circleGeo.radiusAt(th), side: -1 };
        semi.push({
          x: p.x + off.x, y: p.y + off.y, plan: cfgFk, falseCircle: true, arc,
          ...(th >= 180 - 1e-6 ? { key: 'false_low_key' } : {}),
        });
      }
      const lk = circleGeo.at(180);
      const lkArc = { curveId: 'pfl_circle', r: circleGeo.radiusAt(180), side: -1 };
      usePath(r, [
        { x: s.x, y: s.y, plan: cfgFk },
        { ...fhk, plan: cfgFk, key: 'false_high_key', falseCircle: true, arc: { curveId: 'false_circle', r: circleGeo.radiusAt(0), side: -1 } },
        ...semi,
        { x: lk.x, y: lk.y, theta: 180, plan: planAt(180), key: 'low_key', arc: lkArc },
        ...arcToAim(circleGeo, 180 + PFL.joinStepDeg),
      ]);
      setRec(r, 'False High Key');
    }
  } else {
    usePath(r, [{ ...passed, x: s.x, y: s.y, plan: r.cfg, highKeyCheck: undefined }, ...rest]);
  }
  r.lastKey = r.path[r.seg];
  return true;
}

/** Bank: zoom turns onto planned track; glide flies its chain; once lined up on short final holds centerline wings level (Spec 4.5 item 13). */
function bankNow(r, bankMax) {
  const { s, pilot, geo, path, seg } = r;
  if (r.state === 'zoom') return zoomBank(pilot, r.n, r.zoomTrackDeg ?? r.startHdg);
  if (!r.skipHoldBank && r.n * PILOT_DT < PFL.holdBankSec) return s.bank;
  if (r.roundOut || path.slice(0, seg + 1).some((p) => p.key === 'lined_up' || p.key === 'threshold') || ['lined_up', 'threshold', 'aim', 'touchdown', 'rollout'].includes(path[seg]?.key)) {
    const runwayLine = lineOf(geo.th, geo.dep);
    const wantHdg = pilot.headingFor(trackForLine(runwayLine, s, HOLD_RADIUS_FT, 25));
    return bankFor(wantHdg, s, bankMax);
  }
  return chainBank(r.chain, r.loc, pilot, r.wind, bankMax);
}

/** Pitch and speed: the zoom's nose, or the glide at its speed with the round-out and flare. Returns climb and acceleration. */
function pitchNow(r, tas) {
  const { s, pilot, geo, z } = r;
  if (r.state === 'zoom') {
    const st = zoomPitchStep(z, s, tas, PILOT_DT, r.zoomMode ?? 'zoom');
    if (st.done) {
      r.state = 'glide';
      usePath(r, r.path.map((p, i) => (i === 0 ? { ...p, x: s.x, y: s.y } : p)));
    }
    return { climb: st.climb, accel: st.accel };
  }
  let want = glideKias(r.cfg);
  if (r.state === 'slow' && s.ias <= glideKias(r.cfg) + 0.5) r.state = 'glide';

  // The speed trade (spec 4.5 item 10, TR-52) only under the old rule: holding 120 KIAS, a short glide stays short
  // (it ejected at Low Key height if it could, TR-215) rather than levelling off to stretch (TR-214).
  if (!r.rule.hold120 && r.plan.kind === 'direct' && r.margin < 0 && !r.goingShort && (ftTo(r, 'aim') < FT_PER_NM || s.alt <= PFL.gateAltFt)) {
    const v2 = tas * tas - 2 * G_FTPS2 * -r.margin * heightFactor(s.alt);
    const vKt = Math.sqrt(Math.max(v2, 0)) / KT_TO_FTPS;
    want = Math.max(tradeFloorKias(r.cfg), Math.min(want, vKt * PFL.glideGearKias / Math.max(iasToTasKt(PFL.glideGearKias, s.alt), 1)));
  }

  const turnG = Math.tan(s.bank * DEG) * Math.cos(z.gamma);
  const dw = glideDragPerWeight(PFL_CONFIGS[r.cfg], s.ias, s.alt, Math.max(Math.hypot(z.nz, turnG), 0.5));
  const hAgl = s.alt - r.ground;
  // First-stage flare (TR-214) starts at its set height; below 100 ft AGL allow up to 45° track error so a late-finishing turn never dives un-flared.
  const firstStageFt = r.rule.hold120 ? r.rule.firstStageFt : PFL.preFlareFt;
  const maxRoundOutTrackDeg = hAgl <= 100 ? 45 : PFL.roundOutTrackDeg;
  const linedUp = hAgl <= firstStageFt && Math.abs(wrapDeg180(pilot.trackDeg() - geo.rwyDeg)) <= maxRoundOutTrackDeg;
  if (linedUp && !r.roundOut) {
    r.roundOut = { flare: false };
    s.rec.segmentType = getSegmentType(r);
    r.notes.push(r.rule.hold120 ? `first-stage flare at ${Math.round(hAgl)} ft, ${Math.round(s.ias)} KIAS` : `round-out at ${Math.round(s.ias)} KIAS`);
  }
  // Holding 120 KIAS (TR-214): the glide speed stays the target through the first stage, so the nose comes up to the
  // ground-referenced 3° path and speed bleeds off on it; only at the shaker floor does the floor become the target.
  const floorKias = tradeFloorKias(r.cfg);
  if (r.roundOut && !r.rule.hold120) want = Math.min(want, PFL.thresholdKias[r.cfg]);
  else if (r.roundOut && !r.roundOut.flare && s.ias <= floorKias + 1) want = floorKias;

  const wantTas = ktToFtps(iasToTasKt(want, s.alt));
  const wantAccel = clamp((wantTas - tas) / 3, -PFL.maxAccelG * G_FTPS2, PFL.maxAccelG * G_FTPS2);
  let wantGamma = r.state === 'slow' ? 0 : Math.asin(clamp(-dw - wantAccel / G_FTPS2, -1, 1));

  if (r.roundOut) {
    // Enter final flare only once exponential sink hAgl / flareTauSec <= current sink (or <= 15 ft AGL) so the nose never ducks down.
    const sinkNow = Math.max(0, -tas * Math.sin(z.gamma));
    if (!r.roundOut.flare && (hAgl <= PFL.flareFromFt || (z.gamma >= -5 * DEG && hAgl <= Math.min(35, sinkNow * PFL.flareTauSec)))) {
      r.roundOut.flare = true;
      s.rec.segmentType = getSegmentType(r);
      r.notes.push(`flare at ${Math.round(hAgl)} ft, ${Math.round(s.ias)} KIAS`);
    }
    if (r.roundOut.flare) {
      wantGamma = -Math.asin(clamp(Math.max(PFL.flareTouchSinkFtps, hAgl / PFL.flareTauSec) / tas, 0, 1));
    } else if (r.rule.hold120 ? s.ias > floorKias + 1 : s.ias > PFL.thresholdKias[r.cfg] + 0.5) {
      // Ground-referenced -3° path so headwind/tailwind first-stage flare holds true -3° over the ground (TR-214).
      const gs = pilot.groundSpeedFtps();
      const preFlareAirGamma = -Math.atan(Math.tan(PFL.preFlareDeg * DEG) * gs / Math.max(tas, 1));
      wantGamma = Math.max(wantGamma, preFlareAirGamma);
    }
  }

  const nzHigh = Math.sqrt(Math.max(0, Math.min(PFL.glideMaxG, stallG(s.ias, r.cfg)) ** 2 - turnG ** 2));
  const nzWant = clamp(dampedClimbG(z.gamma, wantGamma, tas), PFL.pushOverG, Math.max(nzHigh, Math.cos(z.gamma)));
  const eased = easeValue(z.nz, z.nzRate, nzWant, PILOT_DT, { maxRateDps: PFL.gOnsetGps, maxAccelDps2: PFL.gOnsetGps2 });
  z.nz = eased.bankDeg;
  z.nzRate = eased.rollRateDps;
  z.gamma += G_FTPS2 * (z.nz - Math.cos(z.gamma)) / tas * PILOT_DT;
  return { climb: tas * Math.sin(z.gamma), accel: -G_FTPS2 * (dw + Math.sin(z.gamma)) };
}

/** The margin, the re-plan, the drag ladder, the square-off and the decision: once a second (spec 4.5 item 7). */
function everySecond(r, onFinal) {
  const { s, pilot, geo, ground, wind, n } = r;
  const tdKey = tdKeyOf(r);
  r.margin = marginNow(r);
  // Never clamp r.cfg down: gear/flaps already extended stay extended (no hydraulic pressure).
  const marginMin = s.alt - ground - need(r, minDragPlan(r.path), r.cfg, false, r.cfg >= 3 ? tdKey : 'aim');
  const settled = (n - r.planFromN) * PILOT_DT >= PFL.planGraceSec;
  const inOrbit = Boolean(r.path[r.seg]?.orbit) || s.alt > PFL.highKeyMaxFt;
  const wantDirect = (settled && marginMin < -PFL.onProfileFt) || marginMin < -PFL.planGraceUnlessShortFt;
  if (!onFinal && !inOrbit && wantDirect && r.plan.kind !== 'direct') {
    const direct = chooseDirect(geo, s, s.alt, s.ias, wind, pilot.trackDeg(), r.cfg, r.rule.hold120);
    if (direct) { replan(r, direct); r.notes.push(`went direct at ${Math.round(s.alt)} ft`); }
  } else if (!onFinal && r.plan.kind === 'direct' && marginMin + (r.rule.hold120 ? 0 : speedTradeFt(s.ias, s.alt, r.cfg)) < 0) {
    const direct = chooseDirect(geo, s, s.alt, s.ias, wind, pilot.trackDeg(), r.cfg, r.rule.hold120);
    if (direct) {
      const directReach = s.alt - ground - neededFt(minDragPlan(direct.path), 0, s, s.alt, r.cfg, wind, false, 'aim', 3, s.ias);
      if (direct.aimAlongFt > (r.plan.aimAlongFt ?? 0) + 1 || directReach > marginMin + 100) replan(r, direct);
    }
  }

  // TR-215 (ratified the owner's ruling): at/below Low Key height (3,700 ft MSL), if current plan is short by more
  // than ejectShortFt, FIRST check if a direct path can still make the threshold; only eject if even direct can't.
  // Practice from High Key never ejects (goes around at 2,100 ft gate instead).
  if (!r.lowKeyChecked && settled && s.alt <= PFL_KEY_ALT_FT.lowKey && !r.goingShort && !inOrbit) {
    r.lowKeyChecked = true;
    let short = s.alt - ground - need(r, minDragPlan(r.path), r.cfg, false, r.cfg >= 3 ? tdKey : 'aim');
    if (r.rule.ejectAtLowKey && !r.practice && short < -r.rule.ejectShortFt) {
      const direct = chooseDirect(geo, s, s.alt, s.ias, wind, pilot.trackDeg(), r.cfg, r.rule.hold120);
      if (direct) {
        const directShort = s.alt - ground - neededFt(minDragPlan(direct.path), 0, s, s.alt, r.cfg, wind, false, 'aim', 3, s.ias);
        if (directShort >= -r.rule.ejectShortFt && directShort > short + 50) {
          replan(r, direct);
          r.notes.push(`went direct at Low Key check (${Math.round(s.alt)} ft)`);
          r.lowKeyMarginFt = directShort;
          short = directShort;
        }
      }
      if (short < -r.rule.ejectShortFt) {
        r.lowKeyMarginFt = short;
        r.ejectAtN = n;
        r.goingShort = true;
        r.notes.push(`can't make the runway at Low Key height (${Math.round(s.alt)} ft MSL, ${Math.round(-short)} ft short)`);
        setRec(r, "Can't make it: ejecting");
        return;
      }
    } else {
      r.lowKeyMarginFt = short;
    }
  }

  dragLadder(r, onFinal, marginMin, tdKey);

  // Still high with all the drag out: a pattern PFL squares off (TR-113). Area and High Key PFLs lose height before High Key.
  const nearCircle = dist(geo.th, s) <= PFL.squareWithinFt;
  const thNow = r.path[r.seg]?.theta ?? (r.plan.kind === 'circle' && nearCircle && !r.path.slice(0, r.seg + 1).some((p) => p.theta !== undefined) ? r.plan.theta : undefined);
  const canSquare = r.patternPfl && r.plan.kind !== 'direct' && thNow !== undefined && thNow < PFL.squareBaseDeg && Math.abs(s.bank) <= 30 && (n - r.lastSquareN) * PILOT_DT >= PFL.squareEverySec;
  if (canSquare && s.alt - ground - need(r, r.path, 3, false, tdKey) > PFL.widenAboveFt) {
    const sq = squarePath(geo, r.path, r.seg, s, pilot.trackDeg(), s.alt, wind, tdKey, r.cfg, thNow);
    if (sq) {
      usePath(r, sq);
      r.lastSquareN = n;
      r.notes.push(`squared off at ${Math.round(s.alt)} ft`);
      r.margin = marginNow(r);
    }
  }

  setRec(r, decisionNow(r));
}

/** The drag ladder: gear (0° HK), T/O flap (180° LK), landing flap (270° FK), one step at a time, >= 5 s apart (the review F6). */
function dragLadder(r, onFinal, marginMin, tdKey) {
  const { s, geo, ground, path, seg, plan, margin, n } = r;
  if (path[seg]?.orbit) return; // passPoint owns early gear during High Key orbits
  const directDragOk = plan.kind === 'direct' && (path[seg]?.key === 'lined_up' || onFinal || s.alt <= ground + 200 || dist(geo.th, s) <= 4 * FT_PER_NM);
  const circleDragOk = plan.kind !== 'direct' && onCircle(r);
  const dragOk = directDragOk || circleDragOk;
  const notLow = marginMin >= -PFL.dragBufferFt;
  const dragSpacingOk = (n - r.lastConfigChangeN) * PILOT_DT >= PFL.minConfigIntervalSec;
  if (!dragSpacingOk || !notLow) return;

  const trade = r.rule.hold120 ? 0 : speedTradeFt(s.ias, s.alt, 1);

  if (r.cfg < 1) {
    const gearFits = s.alt - ground - need(r, minDragPlan(path), 1) + trade >= 0;
    if (!gearFits) return; // never drop gear if it would make the glide short (land gear up, spec 4.5 item 10)
    const directOk = plan.kind === 'direct' && (
      path[seg]?.key === 'lined_up' || onFinal ||
      s.alt <= ground + 200 ||
      (dist(geo.th, s) <= 4 * FT_PER_NM && s.alt - ground - need(r, path, 1, false, 'aim', 3) >= PFL.dragBufferFt)
    );
    const circleOk = plan.kind !== 'direct' && (
      ((s.tag === 'high_key' || s.tag === 'low_key' || (path[seg]?.theta ?? -1) >= 0) && margin >= -PFL.onProfileFt) ||
      s.alt <= PFL.gateAltFt + 300 ||
      (dist(geo.th, s) <= PFL.earlyGearWithinFt && s.alt - ground - need(r, path, 1, false, 'aim', 3) >= PFL.dragBufferFt)
    );
    if (directOk || circleOk) {
      r.cfg = 1;
      s.configName = PFL_CONFIGS[1];
      r.lastConfigChangeN = n;
    }
  } else if (r.cfg === 1 && (dragOk || (r.patternPfl && dist(geo.th, s) <= PFL.squareWithinFt))) {
    // High pattern PFLs may take early T/O flap before joining the circle; Area/HK PFLs wait until on the circle/direct (pfl.test.js:105).
    const th = path[seg]?.theta;
    const due = (path[seg]?.plan ?? 0) > r.cfg || (plan.kind === 'direct' && (path[seg]?.key === 'lined_up' || onFinal));
    const earlyOk = (th !== undefined && th >= 180) || onFinal || margin > PFL.keysCarryHighFt;
    const toMargin = s.alt - ground - need(r, path, 2, false, 'aim', 3);
    if (due ? toMargin >= -PFL.onProfileFt : earlyOk && toMargin >= PFL.dragBufferFt) {
      r.cfg = 2;
      s.configName = PFL_CONFIGS[2];
      r.lastConfigChangeN = n;
    }
  } else if (dragOk && r.cfg === 2) {
    const th = path[seg]?.theta;
    const offRwy = legOffsetsFt(geo.th, geo.dep, s);
    const isSquareBase = Boolean(path[seg]?.square) && th !== undefined && th >= PFL.squareBaseDeg;
    const canLandingFlap = onFinal || isSquareBase || (th !== undefined && th >= 180) ||
      (plan.kind === 'direct' && path[seg]?.key === 'lined_up') ||
      (offRwy.alongFt <= -1000 && Math.abs(offRwy.crossFt) <= 500);
    const due = (path[seg]?.plan ?? 0) >= 3 || onFinal || (plan.kind === 'direct' && path[seg]?.key === 'lined_up');
    const landMargin = s.alt - ground - need(r, path, 3, false, tdKey);
    if (canLandingFlap && landMargin >= 0 && (due || landMargin >= PFL.keysCarryHighFt)) {
      r.cfg = 3;
      s.configName = PFL_CONFIGS[3];
      r.lastConfigChangeN = n;
    }
  }
}

/** What the pilot is doing, as the screen shows it. */
function decisionNow(r) {
  const { s, path, seg, plan } = r;
  if (plan.kind === 'direct') return (!r.rule.hold120 && s.alt <= PFL.gateAltFt && s.ias < PFL.glideGearKias - 2) ? 'Trading speed' : plan.label;
  if (path[seg]?.orbit) return r.cfg ? 'Orbit at High Key, gear early' : 'Orbit at High Key';
  if (path[seg]?.falseCircle) return path.slice(0, seg + 1).some((p) => p.key === 'false_low_key') ? 'False Low Key' : 'False High Key';
  if (!onCircle(r)) return plan.label;
  const word = calcMarginTag(r.margin);
  const th = path[seg]?.theta;
  const sq = path[seg]?.square;
  const leg = th === undefined || th >= 360 ? 'Final'
    : sq ? (th < 180 ? 'To wide Low Key' : th < PFL.squareBaseDeg ? 'Wide downwind' : th < 315 ? 'Base' : 'To threshold')
    : th < 180 ? 'To Low Key' : th < 270 ? 'To Final Key' : 'To threshold';
  return `${leg}, ${word}`;
}

/** The 2,100 ft gate (TR-R14, TR-271, SMM 13.14 WARNING p. 228): checked once; all 6 SMM items enforced for practice PFLs. Returns true to stop. */
function checkGate(r) {
  const { s, pilot, geo } = r;
  if (!(!r.gate && s.alt <= PFL.gateAltFt && r.state !== 'zoom')) return false;
  const trk = pilot.trackDeg();
  const offDeg = Math.abs(wrapDeg180(trk - geo.rwyDeg));
  const bankOk = Math.abs(s.bank) <= PFL.gateFlagBankDeg;
  const gearOk = r.cfg >= 1;
  const flapOk = r.cfg >= 2;
  const reachOk = !r.goingShort && (!Number.isFinite(r.margin) || r.margin >= -PFL.onProfileFt);
  const ok = offDeg <= PFL.gateTrackDeg && s.ias >= PFL.gateKias - 1 && bankOk && gearOk && flapOk && reachOk;
  r.gate = { ok, offDeg, kias: s.ias, flags: [] };
  if (!bankOk) r.gate.flags.push('bank over 45°');
  if (!gearOk) r.gate.flags.push('gear up');
  if (!flapOk) r.gate.flags.push('no T/O flap');
  if (!reachOk) r.gate.flags.push('short of runway');
  if (!ok && r.practice) {
    r.outcome = 'go_around';
    setRec(r, 'Gate missed: go around');
    pilot.record();
    return true;
  }
  return false;
}

/** After the move: eject (or go around if practice) when short, record, and land or eject on reaching the ground. Returns true to stop. */
function checkEnd(r) {
  const { s, pilot, geo, ground } = r;
  const hAgl = s.alt - ground;
  const lowCutoff = r.goingShort && hAgl <= PFL.lowAltImmediateEjectAglFt;
  const ejectTrigger = r.state !== 'zoom' && (
    lowCutoff || (r.ejectAtN !== null ? r.n >= r.ejectAtN : r.goingShort && (r.pastLowKey || s.alt <= PFL_KEY_ALT_FT.lowKey))
  );
  if (ejectTrigger) {
    if (r.practice) {
      r.outcome = 'go_around';
      setRec(r, 'Short: go around');
      pilot.record();
      return true;
    }
    r.outcome = 'eject';
    r.eject = { x: s.x, y: s.y, alt: s.alt };
    setRec(r, 'Eject');
    pilot.record();
    return true;
  }

  if (s.alt <= ground) {
    s.alt = ground;
    const o = legOffsetsFt(geo.th, geo.dep, s);
    const onRwy = o.alongFt >= 0 && o.alongFt <= geo.lenFt && Math.abs(o.crossFt) <= RUNWAY_WIDTH_FT['29L'] / 2;
    if (!onRwy && r.practice) {
      r.outcome = 'go_around';
      setRec(r, 'Short: go around');
      pilot.record();
      return true;
    }
    r.outcome = onRwy ? 'landed' : 'eject';
    if (onRwy) r.touchdown = { x: s.x, y: s.y, alongFt: o.alongFt, kias: s.ias };
    else r.eject = { x: s.x, y: s.y, alt: s.alt };
    setRec(r, onRwy ? (o.alongFt > geo.lenFt / 3 ? 'Touchdown past the first third' : 'Touchdown') : 'Eject');
    pilot.record();
    return true;
  }
  return false;
}

/** One step of the flight. Returns true when the flight has ended. */
function stepPfl(r) {
  const { s, pilot } = r;
  s.configName = PFL_CONFIGS[r.cfg];
  s.rec.tSec = Math.round(r.n * PILOT_DT * 100) / 100;
  s.rec.segmentType = getSegmentType(r);
  s.rec.pastLowKey = r.pastLowKey;
  s.rec.lowKeyChecked = r.lowKeyChecked;
  if (Number.isFinite(r.margin)) {
    s.rec.marginFt = Math.round(r.margin);
    s.rec.marginTag = calcMarginTag(r.margin);
  }
  if (r.planLog[r.planLog.length - 1]?.plan.path !== r.path) {
    r.planLog.push({ at: pilot.points.length, plan: { ...r.plan, path: r.path } });
  }

  const tas = ktToFtps(iasToTasKt(s.ias, s.alt));
  const prevSeg = r.seg;
  if (r.state !== 'zoom') {
    r.loc = chainLocate(r.chain, r.loc.idx, s);
    r.seg = r.chain.pieces[r.loc.idx]?.owner ?? r.seg;
  }

  for (let k = Math.max(prevSeg, 0); k <= r.seg; k++) {
    if (passPoint(r, k)) break;
  }

  const bankMax = pflMaxBankDeg(s.alt, r.ground, s.ias, r.cfg, r.state);

  const bank = bankNow(r, bankMax);
  const { climb, accel } = pitchNow(r, tas);

  if (r.state === 'glide' && s.phase === 'pfl_zoom') {
    s.phase = 'pfl';
    const apexPlan = chooseJoin(r.geo, s, s.alt, pilot.trackDeg(), r.wind, {
      canSquare: r.patternPfl,
      bankDeg: s.bank,
      cfgNow: r.cfg,
      hold120: r.rule.hold120,
      kias: s.ias,
    });
    if (apexPlan.kind !== 'none') {
      let nextPlan = apexPlan;
      if (r.patternPfl && nextPlan.kind === 'circle' && nextPlan.theta < PFL.squareBaseDeg && dist(r.geo.th, s) <= PFL.squareWithinFt) {
        const sq = squarePath(r.geo, nextPlan.path, 0, s, pilot.trackDeg(), s.alt, r.wind, 'aim', r.cfg, nextPlan.theta);
        if (sq) {
          nextPlan = { ...nextPlan, path: sq, label: 'Square off' };
          r.notes.push(`squared off at apex (${Math.round(s.alt)} ft)`);
        }
      }
      replan(r, nextPlan);
      r.goingShort = false;
      r.ejectAtN = null;
      r.margin = marginNow(r);
      setRec(r, decisionNow(r));
    } else if (r.practice) {
      r.goingShort = true;
      r.ejectAtN = r.n;
      setRec(r, 'Short: go around');
    } else {
      const tgt = dist(s, r.geo.th) > 50 ? r.geo.th : r.geo.dep;
      const safePath = (apexPlan.path?.length >= 2 && dist(apexPlan.path[0], apexPlan.path[1]) > 1)
        ? apexPlan.path
        : [{ x: s.x, y: s.y, plan: r.cfg, key: 'direct' }, { x: tgt.x, y: tgt.y, plan: r.cfg, key: 'aim' }];
      replan(r, { ...apexPlan, path: safePath });
      r.goingShort = true;
      r.ejectAtN = r.n + Math.round(PFL.ejectDecideSec / PILOT_DT);
      r.notes.push(`can't make it at apex (${Math.round(s.alt)} ft MSL)`);
      setRec(r, "Can't make it: ejecting");
    }
  }

  const onFinal = ['threshold', 'touchdown', 'aim', 'rollout', 'lined_up'].includes(r.path[r.seg]?.key) || r.path.slice(0, r.seg + 1).some((p) => p.key === 'threshold');
  if (!r.goingShort && r.state === 'glide' && r.n % 10 === 0) everySecond(r, onFinal);

  if (checkGate(r)) return true;

  s.configName = PFL_CONFIGS[r.cfg];
  pilot.step(bank, climb, accel, PFL_ROLL, PFL_STEP);

  return checkEnd(r);
}

/**
 * Flies a PFL from `start` and records it: the zoom (or the level slow-down), then the glide along the chain of the
 * plan, re-planning at the keys and when the energy margin says so, the drag ladder, the square-off when high, the
 * round-out and the flare (spec 4.5). Returns { points, outcome, touchdown, eject, gate, plan, patternPfl, planLog, notes, lowKeyMarginFt, pastLowKey, roundOut, lowKeyChecked }.
 */
export function flyPfl(start, wind = { windFromDeg: 360, windKt: 0 }, options = {}) {
  const r = startRun(start, wind, options);
  for (r.n = 0; r.n < MAX_STEPS; r.n++) {
    if (stepPfl(r)) break;
  }

  const { s } = r;
  if (!r.outcome) {
    r.outcome = 'eject';
    r.eject = { x: s.x, y: s.y, alt: s.alt };
    r.notes.push('ran out of steps');
  }

  const points = r.pilot.points.map((p) => ({
    ...p,
    phase: p.phase ?? 'pfl',
    kias: p.kt,
    segmentType: p.segmentType ?? (p.phase === 'pfl_zoom' ? 'zoom' : 'straight'),
    marginFt: p.marginFt ?? null,
    marginTag: p.marginTag ?? null,
  }));
  return {
    points, outcome: r.outcome, touchdown: r.touchdown, eject: r.eject, gate: r.gate,
    plan: r.plan.kind, patternPfl: r.patternPfl, planLog: r.planLog, notes: r.notes,
    lowKeyMarginFt: r.lowKeyMarginFt ?? null,
    pastLowKey: r.pastLowKey,
    roundOut: r.roundOut,
    lowKeyChecked: r.lowKeyChecked,
  };
}
