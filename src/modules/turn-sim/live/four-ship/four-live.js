// The 4-ship on the live wingman (Step 12.10; TS-54, TS-116, TS-120, TS-177, TS-179, TS-188, TS-208, TS-260): #2, #3 and #4 each
// fly their own shell (wingman/shell.js) every step, on the same two control laws as the 2-ship's #2. This file holds the
// four's state, steps it, and says which aircraft each wingman reads.
// Where it fits: formation.js starts it (startFourLive) when a planned move ends in a formation it flies, steps it with
// Lead (stepFourLive) and writes the three aircraft from it; four-live-moves.js gives the lists for a change of formation.
// Exports: FOUR_LIVE, FOUR_CLOSE, aheadIn, leadPlace, fourStates, startFourLive, withProgram, programDone, settledFour, formUp,
// stepFourLive.
// Does not: fly anything itself (the laws are wingman.js and fighting-wing.js), step Lead, or hold a formation's places
// (slots.js).
//
// Who flies off whom (the owner's ruling 6; TS-208): finger, route and box #2 and #3 off Lead and #4 off #3;
// echelon and line astern each off the one ahead; fighting wing each off the one ahead.
//
// Close formation, "flying through" the one ahead (SMM 16.37 para 103; AFM7 brief p.14 item 3b): his place is off the
// one ahead, his pitch and bank off Lead, and he averages out the one ahead's movements but always honours them. So the law reads
// Lead's motion, and his place in Lead's frame is his own place plus the averaged amount the one ahead is off his. Chaining the
// 2-ship law on the one ahead alone grows down the line: in a 60° turn in echelon #4 was thrown 137 ft off his place.
//
// Frames and signs as perception.js: feet and seconds; fwd, left and alt in Lead's frame (his nose, wing line and lift line).
import { DEG } from '../../../../core/angles.js';
import { STEP_SEC } from '../flight.js';
import { slotsFor, FW_BAND, WINGSPAN_FT, LENGTH_FT } from '../slots.js';
import { slotsInLead } from '../formation-turns.js';
import { CLOSE_WING } from '../wing-moves.js';
import { KT_TO_FTPS } from '../../../../core/units.js';
import { sub3, dot3 } from '../attitude.js';
import { createWingmanShell, stepWingmanShell, syncShellWithLaw } from '../wingman/shell.js';
import { settledInFwCone, withFwSide } from '../wingman/fighting-wing.js';
import { seenOf, frameOf, aimAt } from '../wingman/perception.js';

const D = CLOSE_WING.deconflict;
const O = CLOSE_WING.offStation;
const IDS = Object.freeze([2, 3, 4]);

/** The four-ship's own numbers (estimates, none from a manual). */
export const FOUR_LIVE = Object.freeze({
  averageSec: 3, // he averages the one ahead's movements over this long (SMM 16.37 para 103 "average out the movements of number three") ...
  honourSec: 0.4, // ... down to this once they are large ("you must always honour number three's movements")
  honourFromFt: 4, // the one ahead this far from where he has him averaged starts to count as large ...
  honourFullFt: 12, // ... and at this far he follows it at once
  columnAltFtps: 8, // down to his height in the column at up to this, the close moves' jogging pace
  goalRateSec: 0.6, // he reads how fast a moving place moves over this long
  insideEdgeDeg: 1, // #2's 60° place in fighting wing is the cone's edge: he flies this much inside it, so his tag does not flicker out of position
  noseClearFt: 5, // no sideways room kept from the one ahead once his nose is this far behind its tail
});

/** The four's close formations. */
export const FOUR_CLOSE = Object.freeze(['finger', 'echelon', 'box', 'trail', 'route']);

/** Who each wingman takes his place from: { 2: id, 3: id, 4: id } (ruling 6 of 13 Dec 2026: in the box #4 is off #3). */
export function aheadIn(key) {
  const slots = slotsFor(key, 1, { ships: 4 });
  return { 2: 1, 3: slots[3].ref, 4: key === 'box' ? 3 : slots[4].ref };
}

const FW_AHEAD = Object.freeze(aheadIn('fw'));

/** A wingman's place in formation `key` (#2 on side s) in Lead's frame: { fwd, left, alt }. */
export function leadPlace(key, s, id) {
  return slotsInLead(key, s || 1, true)[id];
}

/** Where aircraft b is in a's frame: { fwd, left, alt }. */
function relIn(a, b) {
  const f = frameOf(seenOf(a));
  const d = sub3(b.pm, a.pm);
  return { fwd: dot3(d, f.nose), left: dot3(d, f.left), alt: dot3(d, f.up) };
}

const add = (p, q) => ({ fwd: p.fwd + q.fwd, left: p.left + q.left, alt: p.alt + q.alt });
const less = (p, q) => ({ fwd: p.fwd - q.fwd, left: p.left - q.left, alt: p.alt - q.alt });
const size = (p) => Math.hypot(p.fwd, p.left, p.alt);
const ZERO = Object.freeze({ fwd: 0, left: 0, alt: 0 });

/** Every aircraft's point-mass state now: { 1: Lead's, 2, 3, 4 }. */
export function fourStates(four, leadSt) {
  return { 1: leadSt, 2: four.wings[2].shell.st, 3: four.wings[3].shell.st, 4: four.wings[4].shell.st };
}

/** His own place in fighting wing off the one ahead, from the table (slots.js: the owner's ruling): { sweptFt, sweptDeg, stackFt }. */
function fwHome(key, s, id) {
  const slots = slotsFor(key, s, { ships: 4, stacked: false });
  const p = slots[id];
  const above = slots[p.ref]?.alt ?? 0;
  return { sweptFt: Math.hypot(p.fwd, p.left), sweptDeg: Math.min(Math.atan2(-p.fwd, Math.abs(p.left)) / DEG, FW_BAND.sweepDeg[1] - FOUR_LIVE.insideEdgeDeg), stackFt: p.alt - above };
}

/** A shell in fighting wing given that place. */
function withHome(shell, home) {
  return { ...shell, fw: { ...shell.fw, home } };
}

/** One wingman of the four in a close formation, from his aircraft. */
function closeWing(id, aircraft, leadSt, key, s, blockFt) {
  const place = leadPlace(key, s, id);
  const side = Math.sign(place.left) || s || 1;
  let shell = createWingmanShell(aircraft, leadSt, { blockFt, mode: 'close', key: 'echelon', side });
  shell = syncShellWithLaw(shell, 'close', { ...shell.close, place, homePlace: place, per: aimAt(shell.close.per, place, side) });
  return { id, shell, place, avg: ZERO, legs: [], arrived: 0, began: false };
}

/**
 * The four on the live wingman from where they are, in formation `key` with #2 on side s. by: { 1..4: aircraft }.
 */
export function startFourLive(by, leadSt, { key, side, blockFt }) {
  const wings = {};
  const ahead = aheadIn(key);
  if (FOUR_CLOSE.includes(key)) {
    for (const id of IDS) wings[id] = closeWing(id, by[id], leadSt, key, side, blockFt);
  } else {
    const st = { 1: leadSt };
    const slots = slotsFor(key, side, { ships: 4, stacked: false });
    for (const id of IDS) {
      const shell = withHome(createWingmanShell(by[id], st[ahead[id]], { blockFt, mode: 'fw', targetSide: Math.sign(slots[id].left) }), fwHome(key, side, id));
      wings[id] = { id, shell, place: null, avg: ZERO, legs: [], arrived: 0, began: false };
      st[id] = shell.st;
    }
  }
  return { key, side, ahead, blockFt, wings, t: 0 };
}

/**
 * The one ahead's movement off his own place, averaged (SMM 16.37 para 103): a first-order average over averageSec, quicker the
 * further he is from it, so a small wander is averaged out and a real move is followed.
 */
function averaged(avg, off) {
  const gap = size(less(off, avg));
  const F = FOUR_LIVE;
  const u = Math.max(0, Math.min(1, (gap - F.honourFromFt) / (F.honourFullFt - F.honourFromFt)));
  const sec = F.averageSec + u * u * (3 - 2 * u) * (F.honourSec - F.averageSec);
  const k = Math.min(1, STEP_SEC / sec);
  return add(avg, { fwd: k * (off.fwd - avg.fwd), left: k * (off.left - avg.left), alt: k * (off.alt - avg.alt) });
}

/**
 * The place he aims at, kept clear of every aircraft numbered ahead of him, not only Lead (SMM 12.20 para 44 CAUTION, wings never
 * overlapping; para 45, nose 10 ft behind the tail): the less he is behind one, the further to his own side of it he
 * stays, from a wingspan and a bit level with it to nothing once his nose is noseClearFt behind its tail: short of the 10 ft he
 * holds in trail, so a small wander there does not push him sideways. One smooth line, so his aim never jumps as he passes behind (the 2-ship's own rule, supervisor.js deconflict, turns on and off). rel: where he is; at: { id:
 * where each other is }, all in Lead's frame.
 */
function clearOfAhead(id, place, rel, at) {
  let aim = place;
  const wide = WINGSPAN_FT + 2 * D.spanDeadFt;
  const long = LENGTH_FT + FOUR_LIVE.noseClearFt;
  for (const j of IDS) {
    if (j >= id) break;
    const me = less(rel, at[j]);
    const behind = Math.min(1, Math.max(0, -me.fwd / long));
    const keepFt = wide * (1 - behind * behind);
    if (keepFt < 1 || me.fwd > long || Math.abs(me.left) > 2 * wide) continue;
    const s = Math.sign(me.left) || Math.sign(aim.left - at[j].left) || 1;
    // His place is across it from him: back behind its tail first, then over.
    const across = Math.min(1, Math.max(0, (-s * (place.left - at[j].left)) / D.spanDeadFt));
    aim = { ...aim, fwd: aim.fwd + across * Math.min(0, at[j].fwd - long - aim.fwd) };
    if (s * (aim.left - at[j].left) < keepFt) aim = { ...aim, left: at[j].left + s * keepFt };
  }
  return aim;
}

/** A wingman's list of places to fly for a change (four-live-moves.js): each leg { at, paceFtps?, when? }. */
export function withProgram(four, { key, side, legs }) {
  const wings = {};
  for (const id of IDS) wings[id] = { ...four.wings[id], legs: legs[id] ?? [], arrived: 0, began: false };
  return { ...four, key, side, ahead: aheadIn(key), wings };
}

/** Whether every wingman has flown his list. */
export const programDone = (four) => IDS.every((id) => !four.wings[id].legs.length);

/** Whether every wingman is settled: in the cone in fighting wing, else within ft of his place and drifting under ftps. */
export function settledFour(four, ft = 1.5, ftps = 1.5) {
  return !four.rejoin && programDone(four) && IDS.every((id) => {
    const w = four.wings[id];
    if (w.shell.mode === 'fw') return settledInFwCone(w.shell.fw);
    return w.shell.mode === 'close' && (w.offFt ?? Infinity) <= ft && (w.moveFtps ?? Infinity) <= ftps;
  });
}

function stepClose(four, w, leadSt, at) {
  const { id } = w;
  const rel = at[id];
  let { legs, arrived } = w;
  const leg = legs[0] ?? null;
  const began = Boolean(leg && (w.began || !leg.when || leg.when(four)));
  // The one ahead's movement off the place he is flying to: averaged, and dropped while either is on a leg (a leg says
  // where he goes against Lead or against the others himself).
  const j = four.ahead[id];
  const lead = j === 1 ? null : four.wings[j];
  const steady = lead && !lead.legs.length && !(began && leg.own);
  const avg = averaged(w.avg, steady ? less(at[j], lead.place) : ZERO);
  let home = began ? leg.at(four, at) : w.place;
  // A place that moves (the column behind a crossing wingman): he aims ahead of it by what the pace law lags it, on its
  // smoothed motion, so he keeps up with it.
  const moving = began && leg.moving;
  let goalRate = moving ? w.goalRate ?? ZERO : null;
  if (moving && w.goal) {
    const k = STEP_SEC / FOUR_LIVE.goalRateSec;
    const d = less(home, w.goal);
    goalRate = add(goalRate, { fwd: k * (d.fwd / STEP_SEC - goalRate.fwd), left: k * (d.left / STEP_SEC - goalRate.left), alt: 0 });
  }
  // Down (or up) to a moving place's height no quicker than a gentle rate, not all at once.
  if (moving) {
    const from = w.goalAlt ?? rel.alt;
    const most = FOUR_LIVE.columnAltFtps * STEP_SEC;
    home = { ...home, alt: from + Math.max(-most, Math.min(most, home.alt - from)) };
  }
  const lagSec = 1 / CLOSE_WING.kPosPerSec;
  const target = add(add(home, avg), goalRate ? { fwd: goalRate.fwd * lagSec, left: goalRate.left * lagSec, alt: 0 } : ZERO);
  const place = clearOfAhead(id, target, rel, at);
  const side = Math.abs(place.left) > 5 ? Math.sign(place.left) : w.shell.close.side;
  let c = w.shell.close;
  c = { ...c, side, place, homePlace: place, per: aimAt(c.per, place, side), route: began ? { places: [{ key: null, side, ...place, paceFtps: leg.paceFtps ?? O.paceFtps }], i: 0 } : null };
  const r = stepWingmanShell({ ...w.shell, close: c }, leadSt);
  const law = r.shell.close;
  const rate = law.per.filt.rate;
  const moveFtps = Math.hypot(rate.plane, rate.line, rate.along);
  const offFt = size(less(rel, target));
  let nextBegan = began;
  if (began) {
    const last = legs.length === 1;
    if (leg.until ? leg.until(four) : last ? offFt <= O.doneFt && moveFtps <= O.doneFtps : offFt <= O.flowFt && moveFtps <= O.flowKt * KT_TO_FTPS) {
      legs = legs.slice(1);
      arrived = (arrived ?? 0) + 1;
      nextBegan = false;
    }
  }
  return { w: { ...w, shell: r.shell, avg, legs, arrived, began: nextBegan, place: began ? home : w.place, offFt, moveFtps, goal: moving ? home : null, goalAlt: moving ? home.alt : null, goalRate }, trace: r.trace };
}

/**
 * After a turn in fighting wing each wingman settles on the side of the one ahead he comes out on; once all three have rolled
 * out, whoever is not where the table has him (#2 on one side, #3 and #4 on the other) goes across its six (the 2-ship's side
 * swap, TS-244), one at a time from the front, because the one behind follows a crossing wingman like a turn. After a turn button
 * (`turned` is 'sameSide') #2 ends on the side he started; after Lead's own fighting wing moves either way round will do, whichever
 * is fewer crossings. Returns the four, `turned` until all are there.
 */
export function formUp(four) {
  const fw = (id) => four.wings[id].shell.fw;
  if (!IDS.every((id) => fw(id).job.phase === 'level' && !fw(id).picker?.activeId && !fw(id).sideSwap)) return four;
  const want = (id, side) => (id === 2 ? side : -side);
  const wrong = (side) => IDS.filter((id) => fw(id).lastSeen.levelSide !== want(id, side) || fw(id).job.side !== want(id, side));
  const side = four.turned === 'sameSide' || wrong(four.side).length <= 1 ? four.side : -four.side;
  const [id] = wrong(side);
  if (!id) return { ...four, side, turned: false };
  const shell = syncShellWithLaw(four.wings[id].shell, 'fw', withFwSide(fw(id), want(id, side)));
  return { ...four, side, wings: { ...four.wings, [id]: { ...four.wings[id], shell } } };
}

/**
 * One step of the four's wingmen. leadSt: Lead's point-mass state at the same moment as theirs (before he steps).
 * own: wingmen a rejoin has already stepped (four-live-rejoin.js), { id: { w, trace } }. Returns { four, traces: { 2, 3, 4 } };
 * four is never changed in place.
 */
export function stepFourLive(four, leadSt, own = {}) {
  const st = fourStates(four, leadSt);
  const at = { 1: ZERO, 2: relIn(leadSt, st[2]), 3: relIn(leadSt, st[3]), 4: relIn(leadSt, st[4]) };
  const wings = {};
  const traces = {};
  for (const id of IDS) {
    const w = four.wings[id];
    if (own[id]) {
      wings[id] = own[id].w;
      traces[id] = own[id].trace;
    } else if (w.shell.mode === 'close') {
      const r = stepClose(four, w, leadSt, at);
      wings[id] = r.w;
      traces[id] = r.trace;
    } else {
      // In a rejoin the ones still waiting keep fighting wing on the one ahead of them.
      const r = stepWingmanShell(w.shell, st[(four.rejoin ? FW_AHEAD : four.ahead)[id]]);
      wings[id] = { ...w, shell: r.shell };
      traces[id] = r.trace;
    }
  }
  return { four: { ...four, wings, t: four.t + STEP_SEC }, traces };
}
