// The close-formation wingman well out of position (step 12.10): how he gets back in. The close-formation technique
// (close-formation.js) works on small deviations in Lead's own frame at a jogging pace. Well out of position that fails: the
// place he aims at swings with Lead's turns faster than he can fly, so a #2 left 200 ft back while Lead side-stepped at 120 KIAS
// never got back in and fell miles behind (Traffic's half-hour days, December 2026). Out there he does what a pilot does:
// matches Lead's velocity, as he sees it, and adds closure straight at his place, more of it the further out he is, bled off early
// enough to arrive at the jogging pace. Between REGAIN.fromFt and fullFt of his place the two are blended.
//
// World frame, feet and seconds, as wingman.js. Sight is late as in close formation (perception.js), Lead carried on round the
// turn he is seen to be making. Numbers: wing-moves.js REGAIN.
import { G_FTPS2, KT_TO_FTPS } from '../../../../core/units.js';
import { iasToTasKt, stallLimitG } from '../../../../core/t6-performance.js';
import { add3, cross3, dot3, len3, perp3, scale3, sub3, unit3 } from '../attitude.js';
import { powerFor } from '../power.js';
import { REGAIN, CLOSE_SEE, CLOSE_WING } from '../wing-moves.js';
import { aheadOnTurn, turnOf } from './perception.js';
import { torqueFromThrottle } from './close-formation.js';

const U = REGAIN;
const Z = Object.freeze({ x: 0, y: 0, z: 1 });
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** How much of him is catching up, 0 (close formation) to 1, by how far he is from his place (ft). */
export function catchUpShare(offFt) {
  const u = clamp((offFt - U.fromFt) / (U.fullFt - U.fromFt), 0, 1);
  return u * u * (3 - 2 * u);
}

/** His place and the point he heads for, both off Lead: back and low on his own side first if the way in runs by Lead. */
function aimPoint(rel, place) {
  const d = { fwd: place.fwd - rel.fwd, left: place.left - rel.left };
  const len2 = d.fwd * d.fwd + d.left * d.left;
  const t = len2 > 1 ? clamp(-(rel.fwd * d.fwd + rel.left * d.left) / len2, 0, 1) : 0;
  const pass = Math.hypot(rel.fwd + t * d.fwd, rel.left + t * d.left);
  const clear = Math.min(Math.hypot(place.fwd, place.left), Math.hypot(rel.fwd, rel.left)) - 1;
  return pass >= clear ? place : { fwd: place.fwd - U.behindFt, left: place.left, alt: place.alt - U.belowFt };
}

/**
 * What he asks of his aircraft while catching up. refLate: the aircraft he flies off as he saw it CLOSE_SEE.delaySec ago
 * (perception.js seenOf); g: its G as he sees it; st: his own state; place: his place off it.
 * Returns { lift (G, world), torquePct }.
 */
export function catchUp({ refLate, g, st, place, config = null, altFt }) {
  const turn = turnOf(refLate, g);
  const lead = aheadOnTurn(refLate, turn, CLOSE_SEE.delaySec);
  const nose = unit3(lead.v);
  const left = unit3(cross3(Z, nose));
  const up = cross3(nose, left);
  // Lead's level frame, not his banked one: his place out here must not swing up and down as he rolls.
  const off = sub3(st.pm, lead.p);
  const aim = aimPoint({ fwd: dot3(off, nose), left: dot3(off, left) }, place);
  const goal = add3(lead.p, add3(add3(scale3(nose, aim.fwd), scale3(left, aim.left)), scale3(up, aim.alt)));
  const to = sub3(goal, st.pm);
  const dist = len3(to);
  const closeFtps = Math.min(U.maxCloseKt * KT_TO_FTPS, Math.sqrt(CLOSE_WING.paceFtps ** 2 + 2 * U.slowKtps * KT_TO_FTPS * Math.max(0, dist - U.fromFt)));
  const want = add3(lead.v, scale3(to, closeFtps / Math.max(dist, 1)));
  const err = sub3(want, st.vel);
  const own = unit3(st.vel);
  // Up: hold against gravity, Lead's own turn, and the velocity still to change across his path.
  const accel = add3(add3(scale3(Z, G_FTPS2), perp3(turn.aPerp, own)), scale3(perp3(err, own), 1 / U.turnSec));
  const most = Math.min(U.maxG, U.stallShare * stallLimitG(st.kias));
  let lift = scale3(perp3(accel, own), 1 / G_FTPS2);
  if (len3(lift) > most) {
    // Too much to ask: the turn gives way, never the G that holds him up.
    const flat = { x: lift.x, y: lift.y, z: 0 };
    const upG = clamp(lift.z, U.minUpG, most * 0.95);
    lift = add3(scale3(unit3(flat), Math.sqrt(most * most - upG * upG)), scale3(Z, upG));
  }
  if (lift.z < U.minUpG) lift = { ...lift, z: U.minUpG };
  const tasPerIas = iasToTasKt(st.kias, altFt) / st.kias;
  const ktps = clamp(dot3(err, own) / KT_TO_FTPS / tasPerIas / U.speedSec, -U.maxKtps, U.maxKtps);
  const power = powerFor(ktps, st.kias, altFt, len3(lift), st.vel.z, null, 0, config);
  return { lift, torquePct: clamp(power ? torqueFromThrottle(power.throttle, st.kias, altFt) : 0, CLOSE_WING.boardsBelowPct, 100) };
}
