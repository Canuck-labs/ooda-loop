// Cutting across Lead's turn to a place in the 4-ship (the owner's ruling: the Spread 4 turning rejoin keeps turning, but is
// quicker). A wingman thousands of feet out does not chase the place where it is now, round the outside of the turn: he points
// at where it will be when he gets there (lead pursuit), and close in he matches the place's own speed and direction, easing
// the closure off so he stops on it. The place is laid out along the track Lead has flown, not on a line behind his tail: a
// wingman 1,000 ft back turns, and rolls out, where Lead did, not when he does. four-rejoin.js flies #2's end and #3 and #4
// this way from Spread 4. Standard geometry; the numbers are estimates.
import { phase } from '../planner/tracker.js';
import { STEP_SEC } from '../flight.js';
import { wrapPi } from '../../../../core/angles.js';
import { turnRateFromBankRadPerSec, bankDegFromTurnRate } from '../../../../core/flight-math.js';
import { REJOIN, FOUR_FOLLOW, FOUR_CUT } from '../tuning.js';
import { place } from './four-legs.js';

const dist = Math.hypot;

/**
 * The place { back, left } ft off Lead `sec` from now (n: the step now): `left` across from the point `back` behind him on
 * his track. Behind now that is his recorded flight; ahead he is taken to turn on at `rate` (rad/s, + left). Before the
 * recording he flew straight. Returns where it is, the way it goes, its speed and its turn rate.
 */
function placeOnTrack(rec, n, p, rate, sec) {
  const L = rec.at(n);
  const at = sec - p.back / L.tasFtps;
  let q;
  let turn = rate;
  if (at >= 0) {
    const h = L.headingRad + rate * at;
    const r = L.tasFtps / rate;
    q = { x: L.xFt + r * (Math.sin(h) - Math.sin(L.headingRad)), y: L.yFt - r * (Math.cos(h) - Math.cos(L.headingRad)), h };
  } else {
    const back = n + at / STEP_SEC;
    const i = Math.max(0, Math.floor(back));
    const a = rec.at(i);
    const b = rec.at(i + 1);
    const go = (back - i) * STEP_SEC; // below zero: before the recording, straight back
    turn = back < 0 ? 0 : wrapPi(b.headingRad - a.headingRad) / STEP_SEC;
    q = { x: a.xFt + a.tasFtps * go * Math.cos(a.headingRad), y: a.yFt + a.tasFtps * go * Math.sin(a.headingRad), h: a.headingRad + turn * go };
  }
  return { x: q.x - p.left * Math.sin(q.h), y: q.y + p.left * Math.cos(q.h), h: q.h, speed: L.tasFtps - turn * p.left, turn };
}

/**
 * The cut as two tracker legs: to the place p (fwd, left, alt off Lead) with Lead turning on side s, at up to maxKias. The
 * first ends when he is on it (FOUR_CUT.doneFt, what Lead's roll-out waits for); the second holds him on it through Lead's
 * roll-out, to alt2 off Lead, until both are straight. rec: Lead's recorded flight. behind: he comes in from behind the place
 * (FOUR_CUT.behindFt), so he passes behind the one inside him.
 */
export function cutToPlace(c, rec, p, s, { maxKias = FOUR_CUT.maxKias, alt2 = p.alt, behind = false } = {}) {
  const C = FOUR_CUT;
  const behindFt = behind ? C.behindFt : 0;
  const at = { back: -p.fwd, left: p.left };
  const wide = { back: behindFt - p.fwd, left: p.left }; // what he points at from far out: a little behind it, so he comes up into it from behind
  let inTurn = false;
  let boards = false;
  const law = (on) => (L, W, t) => {
    const n = Math.round((t - rec.t0) / STEP_SEC);
    // Lead's turn as it will be once he is in it; from then on as he flies it, so his roll-out is read too.
    if (Math.abs(L.bankDeg) > REJOIN.leadBankDeg - 1) inTurn = true;
    const rate = s * Math.max(1e-5, Math.abs(turnRateFromBankRadPerSec(L.tasFtps, inTurn ? L.bankDeg : REJOIN.leadBankDeg)));
    const perKias = W.tasFtps / Math.max(W.kias, 1);
    const now = placeOnTrack(rec, n, at, rate, 0);
    const gap = dist(now.x - W.xFt, now.y - W.yFt);
    const vx = now.speed * Math.cos(now.h);
    const vy = now.speed * Math.sin(now.h);
    const rel = dist(W.tasFtps * Math.cos(W.headingRad) - vx, W.tasFtps * Math.sin(W.headingRad) - vy);
    if (on(L, now, gap, rel)) return { done: true, psiCmd: W.headingRad, kiasCmd: W.kias };
    // Far out: the first place he can reach, at the speed he makes on the way.
    const speed = (W.tasFtps + maxKias * perKias) / 2;
    const short = (sec) => { const q = placeOnTrack(rec, n, wide, rate, sec); return dist(q.x - W.xFt, q.y - W.yFt) - speed * sec; }; // ft he would still be short of it
    let sec = 0;
    if (gap > C.nearFt) while (sec < C.lookSec && short(sec + 1) > 0) sec += 1;
    const [a, b] = [short(sec), short(sec + 1)];
    if (b < a) sec += Math.max(0, Math.min(1, a / (a - b))); // between the two seconds, so the aim moves smoothly
    const aim = placeOnTrack(rec, n, wide, rate, sec);
    const far = Math.atan2(aim.y - W.yFt, aim.x - W.xFt);
    // Close in: the place's own speed and direction, plus a closure he can stop from the room left. While he still has room
    // to go across he comes in behind it, so he passes behind the one inside him and not under him.
    const across = Math.abs((now.y - W.yFt) * Math.cos(now.h) - (now.x - W.xFt) * Math.sin(now.h));
    const trail = Math.min(behindFt, C.behindShare * across);
    const ex = now.x - trail * Math.cos(now.h) - W.xFt;
    const ey = now.y - trail * Math.sin(now.h) - W.yFt;
    const room = Math.max(dist(ex, ey), 1);
    const close = Math.min(C.gain * room, Math.sqrt(2 * C.slowFtps2 * room));
    const nx = vx + (ex / room) * close;
    const ny = vy + (ey / room) * close;
    const share = Math.max(0, Math.min(1, (gap - C.nearFt) / (C.farFt - C.nearFt)));
    const psiCmd = Math.atan2(share * Math.sin(far) + ((1 - share) * ny) / dist(nx, ny), share * Math.cos(far) + ((1 - share) * nx) / dist(nx, ny));
    const kiasCmd = Math.min(maxKias, dist(nx, ny) / perKias);
    if (W.kias > kiasCmd + C.boardsOverKt) boards = true;
    else if (W.kias < kiasCmd + 1) boards = false;
    // The turn of the place, once he flies with it, plus what brings his nose onto the heading asked for.
    const turn = (1 - share) * now.turn + C.headingGain * wrapPi(psiCmd - W.headingRad);
    return { psiCmd, kiasCmd, bankDeg: bankDegFromTurnRate(W.tasFtps, turn), slowStage: boards ? 'boards' : 'power' };
  };
  const leg = (alt, on) => phase(place(c, p.fwd, p.left, alt), { track: 1, ...FOUR_FOLLOW, roll: { ...FOUR_FOLLOW.roll, fromHere: true }, bankCapDeg: C.bankDeg, pursuit: law(on), pursuitEnds: true, handOverHere: true, rejoin: true });
  return [
    leg(p.alt, (L, now, gap, rel) => gap < C.doneFt && rel < C.doneFtps),
    leg(alt2, (L, now, gap, rel) => L.bankDeg === 0 && Math.abs(now.turn) < 1e-6 && gap < C.settledFt && rel < C.settledFtps),
  ];
}
