// The 4-ship's rejoins from fighting wing on the live wingman (Step 12.10; TS-176, TS-181, TS-182, TS-188, TS-239, TS-247): #2, #3 and
// #4 come in one after another, each on the 2-ship's own straight-ahead or turning rejoin (wingman/techniques sarj.js, trj.js),
// then its close capture (supervisor.js rejoinPlaces), onto the aircraft he joins on.
// Where it fits: four-session.js starts one (startRejoin) at a press and steps it (stepRejoin) in place of stepFourLive until
// everyone is in; then the four hold the close formation as four-live.js flies it.
// Exports: FOUR_REJOIN, startRejoin, stepRejoin.
// Does not: fly the techniques, plan Lead's turn or roll-out (four-session.js), or fly rejoins from the wide formations
// (four-rejoin.js still plans those).
//
// The order (SMM 16.34 paras 94-96; TS-188): each starts once the one ahead is slowing on his route place, and until then
// keeps fighting wing on the one ahead of him. On a turning rejoin all three fly the line inside Lead's turn; whoever's
// place is on the outside stops about two lengths behind and slightly low and crosses there (TS-188).
//
// Straight ahead, #3 and #4 rejoin on the PLACE of the aircraft they join on, not on it, because it is still sliding into
// that place as they come up the six: flown on the aircraft itself, #4 lost his line, flew past and ended 2,000 ft in front.
import { pairSlot, LENGTH_FT } from '../slots.js';
import { sub3, add3, scale3, dot3 } from '../attitude.js';
import { seenOf, frameOf } from '../wingman/perception.js';
import { handOver, stepWingmanShell, syncShellWithLaw } from '../wingman/shell.js';
import { withFwRejoin } from '../wingman/fighting-wing.js';
import { rejoinPlaces } from '../wingman/supervisor.js';
import { aheadIn, fourStates, leadPlace, stepFourLive } from './four-live.js';

const IDS = Object.freeze([2, 3, 4]);

/** The four's own rejoin numbers (estimates unless a source is named). */
export const FOUR_REJOIN = Object.freeze({
  capSec: 300, // the longest one is flown ahead for: three rejoins in turn
  nextFromFt: 90, // the next one starts once the one ahead is closer than this behind the aircraft he joins on: just inside his route place
  acrossBehindFt: 2 * LENGTH_FT + 28, // the crossing: two lengths behind (TS-188 "about two lengths behind Lead"), measured centre to centre
  acrossLowFt: { 2: 14, 3: 14, 4: 24 }, // "slightly low, #4 a little lower than #3" (TS-188)
  stopOutFt: 25, // he settles this far inside of the tail before he goes across
  acrossOutShare: 1.3, // across to this many echelon widths out on the far side, then up the line
  paceFtps: { stop: 16, across: 12, in: 8 }, // walking pace and under (10 kt true = 16.9 ft/s)
});

/** Where aircraft b is in a's frame, { fwd, left, up }. */
function relIn(a, b) {
  const f = frameOf(seenOf(a));
  const d = sub3(b.pm, a.pm);
  return { fwd: dot3(d, f.nose), left: dot3(d, f.left), up: dot3(d, f.up) };
}

/** What wingman `id` rejoins on: the aircraft he joins on, or straight ahead its place in the formation on Lead. */
function joinsOn(four, id, st) {
  const { kind, to, side } = four.rejoin;
  const j = four.ahead[id];
  if (kind !== 'sarj' || j === 1) return st[j];
  const L = st[1];
  const f = frameOf(seenOf(L));
  const p = leadPlace(to, side, j);
  const at = add3(L.pm, add3(scale3(f.nose, p.fwd), add3(scale3(f.left, p.left), scale3(f.up, p.alt))));
  return { ...L, pm: { ...L.pm, x: at.x, y: at.y, z: at.z } };
}

/** The side of the aircraft he joins on that wingman `id` ends on. */
const sideOf = ({ to, side }, id) => (to === 'echelon' || id === 2 ? side : -side);

/** Stops two lengths behind and slightly low, goes across behind the tail, then up the line into his place (TS-188). */
function crossBehind(fromSide, toSide, id, form) {
  const R = FOUR_REJOIN;
  const back = -R.acrossBehindFt;
  const alt = -R.acrossLowFt[id];
  const corner = { key: 'corner', side: toSide, ...pairSlot('corner', toSide), paceFtps: R.paceFtps.across, flowFt: 10, flowKt: 6 };
  return [
    { key: null, side: fromSide, fwd: back, left: fromSide * R.stopOutFt, alt, paceFtps: R.paceFtps.stop, flowFt: 25, flowKt: 12 },
    { key: null, side: toSide, fwd: back, left: R.acrossOutShare * pairSlot('echelon', toSide).left, alt, paceFtps: R.paceFtps.across, flowFt: 15, flowKt: 8 },
    ...(form === 'echelon' ? [corner] : []),
    { key: form, side: toSide, ...pairSlot(form, toSide), paceFtps: R.paceFtps.in },
  ];
}

/**
 * The four, in fighting wing, called in to `to` ('finger', 'echelon' or 'route') with #2 ending on `side`. kind: 'sarj' or 'trj';
 * turnSide: the side Lead turns toward on a turning rejoin; decisionFt: the 2-ship's decision point setting.
 */
export function startRejoin(four, { to, side, kind, turnSide, decisionFt }) {
  const wings = {};
  for (const id of IDS) wings[id] = { ...four.wings[id], legs: [], arrived: 0, began: false };
  return { ...four, key: to, side, ahead: aheadIn(to), turned: false, wings, rejoin: { to, side, kind, turnSide, decisionFt, phase: { 2: 'wait', 3: 'wait', 4: 'wait' } } };
}

/** He starts in: his rejoin technique, on the aircraft (or place) he joins on. */
function goIn(four, id, st) {
  const { kind, turnSide, decisionFt } = four.rejoin;
  const { shell } = four.wings[id];
  const side = sideOf(four.rejoin, id);
  const spec = { kind, to: 'echelon', sTo: side, turnSide: kind === 'sarj' ? side : turnSide, fromSide: shell.fw.job.side, away: false, trail: false, fromLab: false, decisionFt };
  const j = four.ahead[id];
  // Still on the aircraft he has been flying off: he carries on with what he has seen of it. Otherwise he looks afresh.
  if (j === aheadIn('fw')[id] && (j === 1 || kind !== 'sarj')) return syncShellWithLaw(shell, 'fw', withFwRejoin(shell.fw, spec));
  return handOver({ ...shell, mode: 'external', fw: null, close: null, sightBuf: [] }, 'fw', { refSt: joinsOn(four, id, st), targetSide: side, fwRejoin: spec });
}

/** At the decision point: from the technique to the close capture. */
function capture(four, id, st) {
  const { kind, to } = four.rejoin;
  const { shell } = four.wings[id];
  const refSt = joinsOn(four, id, st);
  const side = sideOf(four.rejoin, id);
  const from = shell.fw.rejoinCaptureSide ?? side;
  const form = to === 'route' ? 'route' : 'echelon';
  const places = from === side ? rejoinPlaces(form, from, side, kind, relIn(refSt, shell.st)) : crossBehind(from, side, id, form);
  return handOver(shell, 'close', { refSt, key: form, side, places, rejoin: true });
}

/** In: from here he holds his place as four-live.js flies it, off Lead's motion. */
function settleIn(four, id, leadSt) {
  const w = four.wings[id];
  const { to, side: s } = four.rejoin;
  const place = leadPlace(to, s, id);
  const side = Math.sign(place.left) || s;
  const shell = four.ahead[id] === 1
    ? w.shell
    : handOver({ ...w.shell, mode: 'external', close: null, sightBuf: [] }, 'close', { refSt: leadSt, key: 'echelon', side });
  return { ...w, shell: { ...shell, close: { ...shell.close, place, homePlace: place } }, place, avg: { fwd: 0, left: 0, alt: 0 }, offFt: undefined, moveFtps: undefined };
}

/** Whether the one ahead of `id` is far enough in for him to start. */
function clearToGo(four, id, st) {
  if (id === 2) return true;
  const { phase } = four.rejoin;
  const j = id - 1;
  if (phase[j] === 'in') return true;
  return phase[j] === 'capture' && relIn(joinsOn(four, j, st), st[j]).fwd > -FOUR_REJOIN.nextFromFt;
}

/** One step of the wingmen in a rejoin, as stepFourLive: { four, traces }. four.rejoin is null once all three are in. */
export function stepRejoin(four0, leadSt) {
  const st = fourStates(four0, leadSt);
  const phase = { ...four0.rejoin.phase };
  const wings = { ...four0.wings };
  for (const id of IDS) {
    if (phase[id] === 'wait' && clearToGo(four0, id, st)) {
      wings[id] = { ...wings[id], shell: goIn(four0, id, st) };
      phase[id] = 'rejoin';
    } else if (phase[id] === 'rejoin' && wings[id].shell.fw?.rejoinCaptureReady) {
      wings[id] = { ...wings[id], shell: capture(four0, id, st) };
      phase[id] = 'capture';
    } else if (phase[id] === 'capture' && !wings[id].shell.close.route && !wings[id].shell.close.rejoin) {
      wings[id] = settleIn(four0, id, leadSt);
      phase[id] = 'in';
    }
  }
  const four = { ...four0, wings, rejoin: { ...four0.rejoin, phase } };
  const own = {};
  for (const id of IDS) {
    if (phase[id] !== 'rejoin' && phase[id] !== 'capture') continue;
    const r = stepWingmanShell(wings[id].shell, joinsOn(four, id, st));
    own[id] = { w: { ...wings[id], shell: r.shell }, trace: r.trace };
  }
  const r = stepFourLive(four, leadSt, own);
  return IDS.every((id) => phase[id] === 'in') ? { ...r, four: { ...r.four, rejoin: null } } : r;
}
