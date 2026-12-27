// The PFL's joins (Traffic spec 4.5 items 6-8): the paths onto the circle (a turn onto it, an intercept, High Key, an
// orbit, or a two-turn Dubins tangent join), the direct to the runway, the square-off when high, and the choosers that
// pick one. Built on pfl-geometry.js and high-key.js's shared Dubins solver.

import { DEG, wrapDeg180, wrapDeg360 } from '../../core/angles.js';
import { legOffsetsFt } from '../../core/geo.js';
import { THRESHOLD_DATA_ELEV_FT } from './airfield.js';
import { shortestTurnStraightTurn } from './high-key.js';
import {
  PFL, FILLET_MIN_DEG, clamp, dist, bearing, glideKias, speedTradeFt, flownGlideRatio,
  windTurnRadiusFt, directTurnRadiusFt, glideJoinMinRadiusFt, pflMaxBankDeg,
  buildChain, arcToAim, finalToAim, neededFt, neededTo, minDragPlan,
} from './pfl-geometry.js';

/** Sample a circular arc around `c` of radius `rt` starting on compass track `startTrk`, sweeping `sweepDeg` in `side` (+1 R, -1 L). */
function sampleTurnArc(c, rt, startTrk, sweepDeg, side, curveId) {
  if (!(sweepDeg >= FILLET_MIN_DEG)) return [];
  const turn = { curveId, cx: c.x, cy: c.y, r: rt, side };
  const out = [];
  for (let k = 0; k < sweepDeg - 1e-6; k += PFL.joinStepDeg) {
    const a = (startTrk + side * k) * DEG;
    out.push({ x: c.x - side * rt * Math.cos(a), y: c.y + side * rt * Math.sin(a), plan: 0, arc: turn });
  }
  const aEnd = (startTrk + side * sweepDeg) * DEG;
  out.push({ x: c.x - side * rt * Math.cos(aEnd), y: c.y + side * rt * Math.sin(aEnd), plan: 0, arc: turn });
  return out;
}

/** Build a smooth two-turn Dubins tangent path from `(from, trackDeg)` to `(target, targetTrackDeg)` at radius `rt`. */
function dubinsSegment(from, trackDeg, target, targetTrackDeg, rt, id1 = 'dubins_1', id2 = 'dubins_2') {
  if (!Number.isFinite(trackDeg)) return null;
  const d = shortestTurnStraightTurn(from, trackDeg, target, targetTrackDeg, rt);
  if (!d) return null;
  const s1 = d.first === 'R' ? 1 : -1;
  const s2 = d.second === 'R' ? 1 : -1;
  const arc1 = sampleTurnArc(d.c1, rt, trackDeg, d.firstTurnDeg, s1, id1);
  const arc2 = sampleTurnArc(d.c2, rt, d.straightTrackDeg, d.secondTurnDeg, s2, id2);
  const prefix = arc1.length ? arc1 : [{ x: from.x, y: from.y, plan: 0 }];
  return {
    pts: [...prefix, ...arc2],
    turnDeg: d.firstTurnDeg + d.secondTurnDeg,
    straightFt: d.straightFt,
    lengthFt: d.lengthFt,
  };
}

function joinPath(geo, from, theta, headingDeg = undefined, rt = directTurnRadiusFt(), minRt = rt, side = 1) {
  const p = geo.at(theta);
  const trk = geo.trackAt(theta);
  const t = { x: Math.sin(trk * DEG), y: Math.cos(trk * DEG) };
  if (!Number.isFinite(headingDeg)) {
    const q = { x: p.x - t.x * PFL.joinLeadFt, y: p.y - t.y * PFL.joinLeadFt };
    const o = legOffsetsFt(q, p, from);
    const lead = o.alongFt > 0 && Math.abs(o.crossFt) < PFL.joinLeadFt / 2 ? [] : [{ x: q.x, y: q.y, plan: 0 }];
    return [{ x: from.x, y: from.y, plan: 0 }, ...lead, ...arcToAim(geo, theta)];
  }
  const turnDeg = wrapDeg360(side * (trk - headingDeg));
  const h = { x: Math.sin(headingDeg * DEG), y: Math.cos(headingDeg * DEG) };
  const v1 = { x: side * (h.y - t.y), y: side * (t.x - h.x) };
  const n = { x: t.y, y: -t.x };
  const offFt = (from.x - p.x) * n.x + (from.y - p.y) * n.y;
  const rate = h.x * n.x + h.y * n.y;
  const per = v1.x * n.x + v1.y * n.y;
  const ht = h.x * t.x + h.y * t.y;
  const along0 = (from.x - p.x) * t.x + (from.y - p.y) * t.y;

  const fit = (r) => {
    let d;
    if (Math.abs(rate) < 0.02) {
      if (Math.abs(offFt + r * per) > 100) return null;
      d = ht < 0 ? Math.max(0, along0 + r * (v1.x * t.x + v1.y * t.y)) : 0;
    } else d = -(offFt + r * per) / rate;
    if (d < 0 || along0 + d * ht + r * (v1.x * t.x + v1.y * t.y) > 0) return null;
    return d;
  };

  const radii = [rt];
  for (let k = 1; k <= 20; k++) radii.push(rt - (rt - minRt) * k / 20);
  if (Math.abs(per) > 1e-6 && -offFt / per >= minRt && -offFt / per < rt) radii.push(-offFt / per);
  radii.sort((x, y) => y - x);
  let d = null;
  for (const r of radii) { d = fit(r); if (d !== null) { rt = r; break; } }
  if (d === null) return null;

  const v = { x: v1.x * rt, y: v1.y * rt };
  const s0 = { x: from.x + h.x * d, y: from.y + h.y * d };
  const e = { x: s0.x + v.x, y: s0.y + v.y };
  if ((e.x - p.x) * t.x + (e.y - p.y) * t.y > 0) return null;

  const c = { x: s0.x + side * rt * h.y, y: s0.y - side * rt * h.x };
  const turn = { curveId: 'join_turn', cx: c.x, cy: c.y, r: rt, side };
  const arc = [];
  for (let k = PFL.joinStepDeg; k < turnDeg - 1e-6; k += PFL.joinStepDeg) {
    const a = (headingDeg + side * k) * DEG;
    arc.push({ x: c.x - side * rt * Math.cos(a), y: c.y + side * rt * Math.sin(a), plan: 0, arc: turn });
  }
  const endTurn = turnDeg >= FILLET_MIN_DEG ? [{ x: e.x, y: e.y, plan: 0, arc: turn }] : (dist(e, p) > 1 ? [{ x: e.x, y: e.y, plan: 0 }] : []);
  const straight = d > 1 ? [{ x: s0.x, y: s0.y, plan: 0, arc: turn }] : [];
  const first = { x: from.x, y: from.y, plan: 0, ...(d > 1 ? {} : { arc: turn }) };
  return Object.assign([first, ...straight, ...arc, ...endTurn, ...arcToAim(geo, theta)], { turnDeg, turnRadiusFt: rt, straightFt: d });
}

function dubinsJoinPath(geo, from, theta, trackDeg, rt) {
  const seg = dubinsSegment(from, trackDeg, geo.at(theta), geo.trackAt(theta), rt, 'dubins_1', 'dubins_2');
  if (!seg) return null;
  return Object.assign([...seg.pts, ...arcToAim(geo, theta)], {
    turnDeg: seg.turnDeg,
    turnRadiusFt: rt,
    straightFt: seg.straightFt,
  });
}

function highKeyPath(geo, from, trackDeg = undefined, rt = directTurnRadiusFt()) {
  const hk = geo.highKey ?? geo.at(0);
  const trk = geo.trackAt(0);
  const u = { x: Math.sin(trk * DEG), y: Math.cos(trk * DEG) };
  const run = { x: hk.x - u.x * PFL.highKeyRunInFt, y: hk.y - u.y * PFL.highKeyRunInFt };
  const o = legOffsetsFt(run, hk, from);
  const onRunIn = o.alongFt > 0 && o.alongFt < PFL.highKeyRunInFt && Math.abs(o.crossFt) < 300;
  const hkPt = {
    x: hk.x, y: hk.y, plan: 0, theta: 0, key: 'high_key', highKeyCheck: true,
    arc: { curveId: 'pfl_circle', r: geo.radiusAt ? geo.radiusAt(0) : geo.r, side: -1 },
  };
  if (onRunIn) return [{ x: from.x, y: from.y, plan: 0 }, hkPt];
  const offRunAxis = Math.abs(wrapDeg180(bearing(from, run) - trk)) > 35;
  const lead = !offRunAxis && Number.isFinite(trackDeg) && dist(from, run) > 2 * rt ? leadTurn(from, trackDeg, run, rt) : [];
  if (Number.isFinite(trackDeg) && (offRunAxis || (!lead.length && Math.abs(wrapDeg180(bearing(from, run) - trackDeg)) > 20))) {
    const dub = dubinsSegment(from, trackDeg, run, trk, rt, 'hk_d1', 'hk_d2');
    if (dub && dub.turnDeg <= 360) return [...dub.pts, { x: run.x, y: run.y, plan: 0 }, hkPt];
  }
  const first = lead.length ? { x: from.x, y: from.y, plan: 0, arc: lead[0].arc } : { x: from.x, y: from.y, plan: 0 };
  return [first, ...lead, { x: run.x, y: run.y, plan: 0 }, hkPt];
}

export function orbitPath(from, trackDeg, r) {
  const h = { x: Math.sin(trackDeg * DEG), y: Math.cos(trackDeg * DEG) };
  const c = { x: from.x - r * h.y, y: from.y + r * h.x };
  const turn = { curveId: 'orbit', cx: c.x, cy: c.y, r, side: -1 };
  const pts = [{ x: from.x, y: from.y, plan: 0, orbit: true, arc: turn }];
  for (let k = PFL.joinStepDeg; k < 360 - 1e-6; k += PFL.joinStepDeg) {
    const a = (trackDeg - k) * DEG;
    pts.push({ x: c.x + r * Math.cos(a), y: c.y - r * Math.sin(a), plan: 0, orbit: true, arc: turn });
  }
  pts.push({ x: from.x, y: from.y, plan: 0, orbit: true, arc: turn });
  return pts;
}

function interceptPath(geo, from, theta, trackDeg, turnRadiusFt) {
  if (!Number.isFinite(trackDeg)) return null;
  const p = geo.at(theta);
  const lineTrk = bearing(from, p);
  const first = Math.abs(wrapDeg180(lineTrk - trackDeg));
  const onto = Math.abs(wrapDeg180(geo.trackAt(theta) - lineTrk));
  if (first > 120 || onto > PFL.interceptOntoDeg) return null;
  const rt = turnRadiusFt;
  const tp = geo.trackAt(theta);
  const c2 = { x: p.x + rt * Math.sin((tp - 90) * DEG), y: p.y + rt * Math.cos((tp - 90) * DEG) };
  const entryFrom = (e) => {
    const d = dist(e, c2);
    if (d <= rt * 1.02) return null;
    const trv = bearing(e, c2) + Math.asin(clamp(rt / d, -1, 1)) / DEG;
    const k = Math.sqrt(Math.max(0, d * d - rt * rt));
    return { x: e.x + k * Math.sin(trv * DEG), y: e.y + k * Math.cos(trv * DEG), trv };
  };
  let entry = entryFrom(from);
  const arc = leadTurn(from, trackDeg, entry ?? p, rt);
  if (entry && arc.length) entry = entryFrom(arc[arc.length - 1]) ?? entry;
  const exitArc = arc.length ? arc[arc.length - 1] : { x: from.x, y: from.y };
  const ontoPts = [];
  if (entry && wrapDeg180(tp - entry.trv) < -FILLET_MIN_DEG) {
    const turnC = { curveId: 'onto_circle', cx: c2.x, cy: c2.y, r: rt, side: -1 };
    const b0 = bearing(c2, entry), b1 = bearing(c2, p);
    const sweep = wrapDeg360(b0 - b1);
    ontoPts.push({ x: entry.x, y: entry.y, plan: 0, arc: turnC });
    for (let k = PFL.joinStepDeg; k < sweep - 1e-6; k += PFL.joinStepDeg) {
      const b = b0 - k;
      ontoPts.push({ x: c2.x + rt * Math.sin(b * DEG), y: c2.y + rt * Math.cos(b * DEG), plan: 0, arc: turnC });
    }
    ontoPts.push({ x: p.x, y: p.y, plan: 0, arc: turnC });
  }
  const legEnd = ontoPts[0] ?? p;
  if (!ontoPts.length && Math.abs(wrapDeg180(tp - bearing(exitArc, p))) > 15) return null;
  if (!arc.length && dist(from, legEnd) > 10 && Math.abs(wrapDeg180(bearing(from, legEnd) - trackDeg)) > 15) return null;
  const straightLeg = !arc.length && dist(exitArc, legEnd) > 10 ? [] : (arc.length && dist(exitArc, legEnd) > 10 ? [{ x: exitArc.x, y: exitArc.y, plan: 0 }] : []);
  const startPts = arc.length
    ? [{ x: from.x, y: from.y, plan: 0, arc: arc[0].arc }, ...arc, ...straightLeg, ...ontoPts]
    : [{ x: from.x, y: from.y, plan: 0 }, ...ontoPts];
  return Object.assign([...startPts, ...arcToAim(geo, theta)], { turnDeg: first + onto, straightFt: dist(from, p), turnRadiusFt: rt });
}

/** Analytic tangent lead turn from `(from, headingDeg)` aiming at `target` with wind-sized turn radius `rt`. */
function leadTurn(from, headingDeg, target, rt = directTurnRadiusFt()) {
  if (!Number.isFinite(headingDeg) || !target) return [];
  const off = wrapDeg180(bearing(from, target) - headingDeg);
  if (Math.abs(off) <= 8) return [];
  const prefSide = off > 0 ? 1 : -1;
  for (const side of [prefSide, -prefSide]) {
    const c = { x: from.x + rt * Math.sin((headingDeg + side * 90) * DEG), y: from.y + rt * Math.cos((headingDeg + side * 90) * DEG) };
    const d = dist(c, target);
    if (d <= rt * 1.02) continue;
    const bCT = bearing(c, target);
    const alpha = Math.acos(clamp(rt / d, -1, 1)) / DEG;
    const bE = wrapDeg360(bCT - side * alpha);
    const b0 = wrapDeg360(headingDeg - side * 90);
    const rawSweep = wrapDeg360(side * (bE - b0));
    const sweep = rawSweep > 359.99 ? 0 : rawSweep;
    if (sweep < FILLET_MIN_DEG || (side !== prefSide && sweep > 270)) continue;
    const turn = { curveId: 'lead_turn', cx: c.x, cy: c.y, r: rt, side };
    const arc = [];
    for (let k = PFL.joinStepDeg; k < sweep - 1e-6; k += PFL.joinStepDeg) {
      const b = b0 + side * k;
      arc.push({ x: c.x + rt * Math.sin(b * DEG), y: c.y + rt * Math.cos(b * DEG), plan: 0, arc: turn });
    }
    arc.push({ x: c.x + rt * Math.sin(bE * DEG), y: c.y + rt * Math.cos(bE * DEG), plan: 0, arc: turn });
    return arc;
  }
  return [];
}

/** Analytic tangent turn onto final line-up point `j` (no empty-arc hairpin fallback; returns null if inside both turn circles). */
function directPathFrom(geo, from, aimAlongFt, gearAtJoin, rt = directTurnRadiusFt(), finalFt = PFL.directFinalFt, headingDeg = undefined) {
  const oFrom = legOffsetsFt(geo.th, geo.dep, from);
  const rollAlong = Math.min(aimAlongFt - finalFt, -PFL.directPastRollOutFt);
  // Already lined up inside finalFt on short final: fly straight to aim point.
  if (oFrom.alongFt > rollAlong && oFrom.alongFt < aimAlongFt - 50 && Math.abs(oFrom.crossFt) < 300
      && (!Number.isFinite(headingDeg) || Math.abs(wrapDeg180(headingDeg - geo.rwyDeg)) < 35)) {
    return [{ x: from.x, y: from.y, plan: gearAtJoin ? 1 : 0, key: 'direct' }, ...finalToAim(geo, aimAlongFt)];
  }
  const j = geo.along(rollAlong);
  let best = null;
  for (const side of [-1, 1]) {
    // Center `rt` to the `side` (+1 right, -1 left) of runway vector `geo.u` at `j`.
    const c = { x: j.x + side * geo.u.y * rt, y: j.y - side * geo.u.x * rt };
    const d = dist(from, c);
    if (d <= rt * 1.02) continue; // inside turn circle: never emit an empty-arc hairpin
    const bJ = wrapDeg360(geo.rwyDeg - side * 90);
    const alpha = (Math.PI / 2 - Math.asin(clamp(rt / d, -1, 1))) / DEG;
    const bE = wrapDeg360(bearing(c, from) + side * alpha);
    const rawTurn = wrapDeg360(side * (bJ - bE));
    const turnDeg = rawTurn > 359.99 ? 0 : rawTurn;
    const turn = { curveId: 'direct_turn', cx: c.x, cy: c.y, r: rt, side };
    const arc = [];
    if (turnDeg >= FILLET_MIN_DEG) {
      for (let k = 0; k < turnDeg - 1e-6; k += PFL.joinStepDeg) {
        const bb = bE + side * k;
        arc.push({ x: c.x + rt * Math.sin(bb * DEG), y: c.y + rt * Math.cos(bb * DEG), plan: 0, arc: turn });
      }
      arc.push({ x: j.x, y: j.y, plan: gearAtJoin ? 1 : 0, key: 'lined_up', arc: turn });
    } else {
      arc.push({ x: j.x, y: j.y, plan: gearAtJoin ? 1 : 0, key: 'lined_up' });
    }
    const len = Math.sqrt(Math.max(0, d * d - rt * rt)) + rt * turnDeg * DEG;
    if (!best || len < best.len) best = { len, arc };
  }
  if (!best) return null;
  return [{ x: from.x, y: from.y, plan: 0, key: 'direct' }, ...best.arc, ...finalToAim(geo, aimAlongFt)];
}

function directPath(geo, from, aimAlongFt, gearAtJoin = true, headingDeg = undefined, rt = directTurnRadiusFt(), finalFt = PFL.directFinalFt) {
  const oFrom = legOffsetsFt(geo.th, geo.dep, from);
  const rollAlong = Math.min(aimAlongFt - finalFt, -PFL.directPastRollOutFt);
  if (oFrom.alongFt > rollAlong && oFrom.alongFt < aimAlongFt - 50 && Math.abs(oFrom.crossFt) < 300
      && (!Number.isFinite(headingDeg) || Math.abs(wrapDeg180(headingDeg - geo.rwyDeg)) < 35)) {
    return [{ x: from.x, y: from.y, plan: gearAtJoin ? 1 : 0, key: 'direct' }, ...finalToAim(geo, aimAlongFt)];
  }
  const straight = directPathFrom(geo, from, aimAlongFt, gearAtJoin, rt, finalFt, headingDeg);
  if (straight) {
    if (!Number.isFinite(headingDeg)) return straight;
    const needLead = Math.abs(wrapDeg180(bearing(from, straight[1]) - headingDeg)) > 15;
    if (!needLead) return straight;
    const arc = leadTurn(from, headingDeg, straight[1], rt);
    if (arc.length) {
      const endPt = arc[arc.length - 1];
      const prevPt = arc.length > 1 ? arc[arc.length - 2] : from;
      const exitTrk = bearing(prevPt, endPt);
      const after = directPathFrom(geo, endPt, aimAlongFt, gearAtJoin, rt, finalFt, exitTrk);
      if (after && Math.abs(wrapDeg180(bearing(endPt, after[1]) - exitTrk)) <= 15) {
        return [{ ...straight[0], arc: arc[0].arc }, ...arc, ...after.slice(1)];
      }
    }
  }
  if (Number.isFinite(headingDeg)) {
    const j = geo.along(rollAlong);
    const dub = dubinsSegment(from, headingDeg, j, geo.rwyDeg, rt, 'direct_d1', 'direct_d2');
    if (dub && dub.turnDeg <= 270) {
      const pts = dub.pts.map((p, i) => (i === 0 ? { ...p, key: 'direct' } : p));
      return [...pts, { x: j.x, y: j.y, plan: gearAtJoin ? 1 : 0, key: 'lined_up' }, ...finalToAim(geo, aimAlongFt)];
    }
  }
  return null;
}

/** Single-turn carry-on onto centerline rolled out wings level before threshold (rollAlong <= -300 ft). */
function turnOntoRunway(geo, from, trackDeg, kias, altFt, wind, cfgNow = 0) {
  if (!Number.isFinite(trackDeg)) return [];
  const ground = THRESHOLD_DATA_ELEV_FT;
  const windKt = wind?.windKt ?? 0;
  const h = { x: Math.sin(trackDeg * DEG), y: Math.cos(trackDeg * DEG) };
  const nl = { x: -geo.u.y, y: geo.u.x };
  const off = (from.x - geo.th.x) * nl.x + (from.y - geo.th.y) * nl.y;
  const bankMax = Math.max(PFL.directMinBankDeg, pflMaxBankDeg(altFt, ground, kias, cfgNow, 'glide'));
  const rMin = glideJoinMinRadiusFt(altFt, windKt, kias, cfgNow);
  const rNom = windTurnRadiusFt(kias, altFt, windKt, Math.min(bankMax, 38));
  const rMax = Math.max(rNom, windTurnRadiusFt(kias, altFt, windKt, PFL.directMinBankDeg));
  const out = [];
  for (const side of [1, -1]) {
    const hr = { x: side * h.y, y: -side * h.x };
    const k = hr.x * nl.x + hr.y * nl.y + side;
    if (Math.abs(k) < 1e-6) continue;
    const turnDeg = wrapDeg360(side * (geo.rwyDeg - trackDeg));
    if (turnDeg < 3 || turnDeg > 240) continue;
    let r = -off / k, d = 0;
    if (r > rMax) {
      r = Math.max(rMin, rNom);
      const conv = h.x * nl.x + h.y * nl.y;
      d = Math.abs(conv) < 1e-6 ? -1 : (-r * k - off) / conv;
    }
    if (!(r >= rMin && r <= rMax) || !(d >= 0)) continue;
    const dBase = d;
    const awayFromTh = h.x * geo.u.x + h.y * geo.u.y < -0.3;
    const dList = awayFromTh ? [dBase, dBase + 750, dBase + 1500, dBase + 2500, dBase + 4000, dBase + 5500] : [dBase];
    for (const dTry of dList) {
      const s0 = { x: from.x + h.x * dTry, y: from.y + h.y * dTry };
      const c = { x: s0.x + hr.x * r, y: s0.y + hr.y * r };
      const roll = { x: c.x - side * r * geo.u.y, y: c.y + side * r * geo.u.x };
      const rollAlong = (roll.x - geo.th.x) * geo.u.x + (roll.y - geo.th.y) * geo.u.y;
      // Spec 4.5 item 13: wings level on centerline BEFORE the threshold (rollAlong <= -300 ft).
      if (rollAlong > -PFL.directPastRollOutFt) continue;
      const turn = { curveId: 'runway_turn', cx: c.x, cy: c.y, r, side };
      const arc = [];
      for (let a = PFL.joinStepDeg; a < turnDeg - 1e-6; a += PFL.joinStepDeg) {
        const hd = (trackDeg + side * a) * DEG;
        arc.push({ x: c.x - side * r * Math.cos(hd), y: c.y + side * r * Math.sin(hd), plan: 0, arc: turn });
      }
      const start = dTry > 1
        ? [{ x: from.x, y: from.y, plan: 0, key: 'direct' }, { x: s0.x, y: s0.y, plan: 0, arc: turn }]
        : [{ x: from.x, y: from.y, plan: 0, key: 'direct', arc: turn }];
      const aimCandidates = [geo.aimAlongFt];
      if (dTry === dBase) {
        for (let along = 250; along <= PFL.touchdownFt + 1e-6; along += 250) {
          if (along > geo.aimAlongFt + 1) aimCandidates.push(along);
        }
      }
      for (const along of aimCandidates) {
        if (along > geo.lenFt - PFL.stopMarginFt) continue;
        const path = [...start, ...arc, { x: roll.x, y: roll.y, plan: 1, key: 'lined_up', arc: turn }, ...finalToAim(geo, along)];
        out.push({ path, aimAlongFt: along, carriesOnTurn: true, extended: dTry > dBase });
      }
    }
  }
  return out;
}

export function chooseDirect(geo, from, altFt, kias, wind, trackDeg = undefined, cfgNow = 0, hold120 = true) {
  const ground = THRESHOLD_DATA_ELEV_FT;
  const windKt = wind?.windKt ?? 0;
  const last = geo.lenFt - PFL.stopMarginFt;
  const firstThird = geo.lenFt / 3;
  const trade = hold120 ? 0 : speedTradeFt(kias, altFt, Math.max(cfgNow, 1));
  const bankCap = Math.max(PFL.directMinBankDeg, pflMaxBankDeg(altFt, ground, kias, cfgNow, 'glide'));
  const rt = windTurnRadiusFt(kias, altFt, windKt, Math.min(bankCap, 38));
  const minFlyableR = glideJoinMinRadiusFt(altFt, windKt, kias, cfgNow);
  const baseAlong = geo.aimAlongFt;
  const alongs = [];
  for (let d = 0; baseAlong + d <= last + 1e-6; d += 500) {
    alongs.push(baseAlong + d);
  }
  const label = (along) => (along > PFL.touchdownFt + 1 ? 'Turn early, land long' : 'Direct runway');
  const cands = turnOntoRunway(geo, from, trackDeg, kias, altFt, wind, cfgNow).map((c) => ({ ...c, label: label(c.aimAlongFt) }));
  const directTries = [[rt, PFL.directFinalFt]];
  if (minFlyableR < rt * 0.95) directTries.push([minFlyableR, PFL.directFinalFt]);
  directTries.push([Math.min(rt, minFlyableR), 1000], [Math.min(rt, minFlyableR), PFL.directPastRollOutFt]);
  for (const [rTry, finalFt] of directTries) {
    for (const along of alongs) {
      const p = directPath(geo, from, along, true, trackDeg, rTry, finalFt);
      if (p) cands.push({ path: p, aimAlongFt: along, label: label(along) });
    }
  }
  // Account for realistic drag-ladder ramp when ranking first-third landings, without rejecting the only reachable path.
  const rampFt = (3 - cfgNow) * 75;
  const evalCand = (c) => {
    if (buildChain(c.path, rt, minFlyableR).crushed) return null;
    const reach = altFt - neededFt(minDragPlan(c.path), 0, from, altFt, cfgNow, wind, false, 'aim', 3, kias) - ground;
    if (reach < (c.extended ? 200 : -trade)) return null;
    const most = neededFt(c.path.map((p) => ({ ...p, plan: 3 })), 0, from, altFt, Math.max(cfgNow, 3), wind, false, 'aim', 3, kias);
    const excessRaw = altFt - most - ground;
    const estTdRaw = c.aimAlongFt + (excessRaw > 0 ? excessRaw * flownGlideRatio(3, ground) : 0);
    if (estTdRaw > last) return null;
    const excess = excessRaw + rampFt;
    const estTd = c.aimAlongFt + (excess > 0 ? excess * flownGlideRatio(3, ground) : 0);
    return { c, reach, excess, estTd };
  };
  const scored = cands.map(evalCand).filter(Boolean);
  const pick = scored.find((e) => e.reach >= 0 && e.estTd <= firstThird)
    ?? scored.find((e) => e.reach >= 0)
    ?? (trade > 0 ? scored.find((e) => e.reach + trade >= 0 && e.estTd <= firstThird) ?? scored.find((e) => e.reach + trade >= 0) : null);
  return pick ? { kind: 'direct', ...pick.c } : null;
}

/**
 * The square-off when high (the owner's ruling; TR-113): a pattern PFL still high with all the drag out flies a wide
 * Low Key, then squares off its turns to Final Key and to the threshold: a straight downwind, about 90° onto base, a
 * straight base through Final Key, about 90° onto final. Final Key itself stays where it is (TR-48; 
 * the owner's card). The corners tighten first, from the circle's own radius to the wind-sized turn radius; after that the
 * downwind moves out, up to PFL.maxWidenFt. It is sized so that, with all the drag out, it arrives on profile.
 */
export function squarePath(geo, path, seg, s, trackDeg, altFt, wind, tdKey, cfgNow, th0 = path[seg]?.theta) {
  const ground = THRESHOLD_DATA_ELEV_FT;
  const windKt = wind?.windKt ?? 0;
  if (th0 === undefined || th0 >= PFL.squareBaseDeg) return null;
  const nl = { x: -geo.u.y, y: geo.u.x };
  const alongOf = (p) => (p.x - geo.th.x) * geo.u.x + (p.y - geo.th.y) * geo.u.y;
  const latOf = (p) => (p.x - geo.th.x) * nl.x + (p.y - geo.th.y) * nl.y;
  const P = (along, lat) => ({ x: geo.th.x + geo.u.x * along + nl.x * lat, y: geo.th.y + geo.u.y * along + nl.y * lat });
  const lk = geo.lowKey ?? geo.at(180), fk = geo.finalKey ?? geo.at(270);
  const rMin = directTurnRadiusFt(altFt, windKt);
  // Keep base-to-final corner `fc` at <= -rMin - 300 ft so rollout finishes wings level before threshold.
  const baseAlong = Math.min(alongOf(fk), -rMin - PFL.directPastRollOutFt);
  const out = Math.sign(latOf(lk)) || 1; // the pattern side: wider is further this way
  const fkLatAbs = Math.abs(latOf(fk));
  if (alongOf(s) < baseAlong + rMin) return null;
  const tail = [{ x: geo.th.x, y: geo.th.y, theta: 360, plan: 3, key: 'threshold' }, ...finalToAim(geo, geo.aimAlongFt)];
  const build = (x) => {
    const rBase = Math.max(rMin, geo.r - (geo.r - rMin) * Math.min(x, 1));
    const rFinal = Math.min(rBase, Math.max(rMin, -baseAlong - PFL.directPastRollOutFt));
    const wanted = out * latOf(lk) + Math.max(0, x - 1) * 1000;
    const toLk = alongOf(s) - alongOf(lk);
    const viaLk = toLk >= 2 * rMin;
    // When already at/past Low Key (!viaLk), angle directly toward the widened base corner `bc` (no pinched mid-vertex `w`).
    const maxDirectWide = Math.max(0, (alongOf(s) - baseAlong) * 1.1);
    const wide = viaLk ? wanted - out * latOf(s) : clamp(wanted - out * latOf(s), -maxDirectWide, maxDirectWide);
    const latAbs = out * latOf(s) + wide;
    // Enforce |lat| >= |latOf(fk)| so base never reverses 180° back out to Final Key.
    if (latAbs < fkLatAbs) return null;
    const lat = out * latAbs;
    const corner = { r: rBase };
    const finalCorner = { r: rFinal };
    const atLk = viaLk || th0 < 180;
    // The drag as planned: gear to the wide Low Key, T/O flap from it, landing flap rolling into base (the owner's ruling).
    const plan = Math.max(atLk ? 1 : 2, cfgNow), wPlan = Math.max(2, cfgNow);
    const w = P(alongOf(lk), lat), bc = P(baseAlong, lat), fc = P(baseAlong, 0);
    const useW = viaLk;
    const lead = leadTurn(s, trackDeg, useW ? w : bc, rMin).map((p) => ({ ...p, theta: th0, plan, square: true }));
    const pts = [{ x: s.x, y: s.y, theta: th0, plan, square: true, ...(lead.length ? { arc: lead[0].arc } : {}) }, ...lead];
    if (useW) pts.push({ ...w, theta: 180, plan: wPlan, key: 'low_key', square: true, arc: corner });
    pts.push({ ...bc, theta: PFL.squareBaseDeg, plan: 3, square: true, arc: corner });
    if (latAbs > fkLatAbs + 50) pts.push({ x: P(baseAlong, out * fkLatAbs).x, y: P(baseAlong, out * fkLatAbs).y, theta: 270, plan: 3, key: 'final_key', square: true });
    pts.push({ ...fc, theta: 315, plan: 3, square: true, arc: finalCorner });
    const full = [...pts, ...tail];
    if (buildChain(full, rMin, rMin * 0.85).crushed) return null;
    return full;
  };
  const spare = (x) => {
    const p = build(x);
    if (!p) return -Infinity;
    return altFt - ground - neededFt(p, 0, s, altFt, cfgNow, wind, false, tdKey) - PFL.onProfileFt;
  };
  const xMax = 1 + PFL.maxWidenFt / 1000;
  if (spare(0) <= 0) return null;
  if (spare(xMax) > 0) {
    // Can't burn it all: square off only if that loses more than the path it is on.
    const now = altFt - ground - neededFt(path, seg, s, altFt, cfgNow, wind, false, tdKey) - PFL.onProfileFt;
    return spare(xMax) < now - PFL.onProfileFt ? build(xMax) : null;
  }
  let lo = 0, hi = xMax;
  for (let i = 0; i < 14; i++) { const mid = (lo + hi) / 2; if (spare(mid) > 0) lo = mid; else hi = mid; }
  return lo > 0.02 ? build(lo) : null;
}

function joinLabel(theta) {
  if (Math.abs(theta) < 1e-6) return 'Join at High Key';
  if (Math.abs(theta - 180) < 1e-6) return 'Join at Low Key';
  if (Math.abs(theta - 270) < 1e-6) return 'Join at Final Key';
  return `Join at ${Math.round(theta)}°`;
}

// ── Choosing the join ─────────────────────────────────────────────────────────

export function chooseJoin(geo, from, availFt, trackDeg, wind, {
  allowHighKey = true,
  canSquare = true,
  turnRadiusFt = undefined,
  minTurnRadiusFt = undefined,
  bankDeg = 0,
  cfgNow = 0,
  hold120 = true,
  kias = glideKias(cfgNow),
} = {}) {
  const ground = THRESHOLD_DATA_ELEV_FT;
  const windKt = wind?.windKt ?? 0;
  const rNorm = turnRadiusFt ?? windTurnRadiusFt(kias, availFt, windKt, 38);
  const rMin = minTurnRadiusFt ?? glideJoinMinRadiusFt(availFt, windKt, kias, cfgNow);

  let hk = highKeyPath(geo, from, trackDeg, rNorm);
  let hkCrushed = buildChain(hk, rNorm, rMin).crushed;
  let atHk = hkCrushed ? -Infinity : availFt - neededFt(hk, 0, from, availFt, cfgNow, wind, false, 'high_key', 3, kias);
  if (allowHighKey && atHk < PFL.highKeyMinFt && rMin < rNorm * 0.95) {
    const hkTight = highKeyPath(geo, from, trackDeg, rMin);
    const tightCrushed = buildChain(hkTight, rNorm, rMin).crushed;
    const atHkTight = tightCrushed ? -Infinity : availFt - neededFt(hkTight, 0, from, availFt, cfgNow, wind, false, 'high_key', 3, kias);
    if (atHkTight > atHk) { hk = hkTight; hkCrushed = tightCrushed; atHk = atHkTight; }
  }
  if (allowHighKey && atHk >= PFL.highKeyMinFt) {
    return { kind: 'highKey', path: [...hk, ...arcToAim(geo, PFL.joinStepDeg)], theta: 0, label: 'Join at High Key' };
  }

  const leftMaxDeg = bankDeg <= -PFL.inTurnBankDeg ? 270 : 180;
  const isDownwindTrack = Number.isFinite(trackDeg) && Math.abs(wrapDeg180(trackDeg - (geo.rwyDeg - 180))) <= 35;
  const search = (oneTurn) => {
    let best = null, bestHigh = null;
    for (let th = 0; th <= PFL.lastJoinDeg + 1e-6; th += PFL.joinStepDeg) {
      if (th < 45 && !allowHighKey) continue;
      if (th === 0 && atHk < PFL.highKeyMinFt) continue;
      let tries;
      if (oneTurn) {
        tries = [-1, 1].map((side) => joinPath(geo, from, th, trackDeg, rNorm, rMin, side));
        tries.push(interceptPath(geo, from, th, trackDeg, rNorm));
      } else {
        tries = Number.isFinite(trackDeg)
          ? [dubinsJoinPath(geo, from, th, trackDeg, rNorm), ...(rMin < rNorm * 0.95 ? [dubinsJoinPath(geo, from, th, trackDeg, rMin)] : [])]
          : [joinPath(geo, from, th)];
      }
      const downwindPref = isDownwindTrack && th <= 180 ? -120 : 0;
      const score = (p) => (p.turnDeg ?? 0) + (p.straightFt ?? 0) / 1000 + 1000 * Math.max(0, rNorm - (p.turnRadiusFt ?? rNorm)) / rNorm + downwindPref;
      const valid = tries.filter((p, k) => {
        if (!p) return false;
        if (oneTurn && p.turnDeg > (k === 0 ? leftMaxDeg : 180)) return false;
        return !buildChain(p, rNorm, rMin).crushed;
      }).sort((x, y) => score(x) - score(y));
      for (const path of valid) {
        const toJoinIdx = path.findIndex((p) => p.theta === th);
        if (toJoinIdx < 0) continue;
        const toJoin = neededTo(path, toJoinIdx, from, availFt, wind, cfgNow, kias);
        const hAtJoin = availFt - toJoin;
        const least = neededFt(minDragPlan(path), toJoinIdx, path[toJoinIdx], hAtJoin, cfgNow, wind, false, 'aim', 3, glideKias(cfgNow));
        if (hAtJoin - least - ground < 0) continue;
        const most = neededFt(path.map((p) => ({ ...p, plan: 3 })), toJoinIdx, path[toJoinIdx], hAtJoin, Math.max(cfgNow, 3), wind, false, 'aim', 3, glideKias(cfgNow));
        const pick = { turn: score(path), turnDeg: path.turnDeg ?? 0, th, path };
        const excessFt = hAtJoin - most - ground;
        const longFt = excessFt * flownGlideRatio(3, ground);
        // Only accept a high join when square-off can actually burn it (pattern PFL, <= ~900 ft) or it still lands in the first third.
        const maxHighFt = canSquare && th <= PFL.highJoinRoomDeg ? 900 : 0;
        const landable = excessFt <= maxHighFt || geo.aimAlongFt + longFt <= geo.lenFt / 3;
        if (excessFt > 0 && !landable) continue;
        if (excessFt <= 0) {
          if (!best || pick.turn < best.turn - 1e-6) best = pick;
        } else if (!bestHigh || pick.turn < bestHigh.turn - 1e-6) {
          bestHigh = pick;
        }
        break;
      }
    }
    if (best && bestHigh && best.turnDeg > bestHigh.turnDeg + PFL.fitsExtraTurnDeg) best = null;
    const asJoin = (pick, high) => pick && { kind: 'circle', path: pick.path, theta: pick.th, label: joinLabel(pick.th), high };
    return { best: asJoin(best, false), high: asJoin(bestHigh, true) };
  };

  const one = search(true);
  const two = search(false);
  const join = one.best ?? one.high ?? two.best ?? two.high ?? chooseDirect(geo, from, availFt, kias, wind, trackDeg, cfgNow, hold120);
  if (join) return join;
  const fallbackTarget = dist(from, geo.th) > 50 ? geo.th : geo.dep;
  const rawFallback = directPath(geo, from, geo.aimAlongFt, true, trackDeg, rNorm)
    ?? [{ x: from.x, y: from.y, plan: 0, key: 'direct' }, ...finalToAim(geo, geo.aimAlongFt)];
  const fallback = (rawFallback.length >= 2 && dist(rawFallback[0], rawFallback[1]) > 1)
    ? rawFallback
    : [{ x: from.x, y: from.y, plan: 0, key: 'direct' }, { x: fallbackTarget.x, y: fallbackTarget.y, plan: 0, key: 'aim' }];
  return { kind: 'none', path: fallback, aimAlongFt: geo.aimAlongFt, label: 'Eject' };
}
