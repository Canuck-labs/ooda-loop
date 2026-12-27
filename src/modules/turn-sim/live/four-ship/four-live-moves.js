// The 4-ship's changes between close formations on the live wingman (Step 12.10): for each move, the short list of places
// each wingman flies, in Lead's frame, and what he waits for (SMM 16.32 paras 86-91; AFM7 brief pp.18-20). four-live.js
// flies the lists at the 2-ship's paces.
// The moves, their gates and their sizes are the ones the 4-ship already flew as plans (four-close.js): only who flies them
// is new. Every crossing goes behind and below, the higher number giving way and passing below (the owner's ruling 7).
// Exports: closeProgram. Does not: choose the route between two formations (four-plan.js) or fly anything.
//
// A leg is { at(four, at) -> place, paceFtps?, when?(four), until?(four) }: he starts it once `when` is true and is done with it when he
// is at the place, or when `until` is true. n(four, id): how many legs of this move wingman id has finished.
import { CLOSE_WING } from '../wing-moves.js';
import { leadPlace } from './four-live.js';
import { ech, ast } from './four-legs.js';
import { CROSS_LOW_FT, FOUR_LOWER_FT, MAKE_ROOM, TRIPLE_ACROSS_SHARE } from './four-close.js';

const O = CLOSE_WING.offStation;
const n = (four, id) => four.wings[id].arrived ?? 0;
const after = (id, k) => (four) => n(four, id) >= k;
/** A leg to a fixed place in Lead's frame. */
const go = (fwd, left, alt, over = {}) => ({ at: () => ({ fwd, left, alt }), ...over });
/** A leg up into his place in formation `key`, at the 2-ship's 5 ft/s from the corner (spec 7c.3). */
const into = (key, s, id, over = {}) => ({ at: () => leadPlace(key, s, id), paceFtps: O.intoEchelonFtps, ...over });

/**
 * In one column with Lead and the one ahead (the owner's ruling; four-close.js onTheLine): on the line from Lead
 * through wingman j, k echelon places further out, `alt` against Lead, until `until`. The place moves with j, so he keeps up
 * with it (four-live.js `moving`).
 */
function column(j, k, alt, until) {
  const outFt = k * Math.hypot(ech().fwd, ech().left);
  return {
    own: true,
    moving: true,
    paceFtps: 2 * O.paceFtps, // he has two or three times as far to go sideways as the one ahead (the owner's ruling: "4 has to move faster")
    until,
    at: (_four, at) => {
      const p = at[j];
      const r = Math.hypot(p.fwd, p.left) || 1;
      return { fwd: p.fwd + (p.fwd / r) * outFt, left: p.left + (p.left / r) * outFt, alt };
    },
  };
}

/** #3 and #4 change sides together behind and below #2 and Lead, #2 holding (SMM 16.32 para 88). */
function threeFourAcross(from, to, key) {
  const s = key === 'echelon' ? to : -to;
  const back3 = ast().fwd + ech().fwd; // behind #2 as well as Lead
  const low3 = -CROSS_LOW_FT - 5;
  const low4 = low3 - FOUR_LOWER_FT - 5;
  const out = (side, places) => side * places * ech().left;
  return {
    2: [],
    3: [
      go(back3, out(from, key === 'echelon' ? 1 : 2), low3),
      go(back3, out(to, key === 'echelon' ? 2 : 1), low3, { paceFtps: O.intoEchelonFtps }),
      into(key, s, 3),
    ],
    4: [
      column(3, 1, low4, after(3, 2)),
      // Out to his own corner, still low and behind, then up: he never climbs past the tail of the one ahead.
      go(back3, out(to, key === 'echelon' ? 3 : 2), low4, { paceFtps: 2 * O.paceFtps }),
      into(key, s, 4),
    ],
  };
}

const PROGRAMS = {
  // SMM 16.32 para 87; AFM7 brief p.19: #3 and #4 make room, #2 crosses behind and below Lead, then they close up.
  'finger>echelon': (s, e) => {
    if (e === s) return threeFourAcross(-s, s, 'echelon');
    const room = (id, k) => [
      go(k * ech().fwd - MAKE_ROOM.backFt, -s * (k * ech().left + MAKE_ROOM.outFt), k * ech().alt - MAKE_ROOM.downFt),
      into('echelon', e, id, { when: after(2, 3) }),
    ];
    return {
      2: [go(ast().fwd, s * ech().left, ast().alt), go(ast().fwd, -s * ech().left, ast().alt, { when: after(3, 1) }), into('echelon', e, 2)],
      3: room(3, 2),
      4: room(4, 3),
    };
  },
  // SMM 16.32 para 88. With #2 changing sides (implied, para 87's mirror) he crosses first, then #3 and #4 move in.
  'echelon>finger': (e, s) => {
    if (e === s) return threeFourAcross(s, -s, 'finger');
    return {
      2: [go(ast().fwd, e * ech().left, ast().alt), go(ast().fwd, s * ech().left, ast().alt), into('finger', s, 2)],
      3: [into('finger', s, 3, { when: after(2, 3) })],
      4: [into('finger', s, 4, { when: after(2, 3) })],
    };
  },
  // The triple station change (the owner's ruling): the four stay in one line as #2 crosses under Lead.
  'echelon>echelon': (e, to) => {
    const low = ast().alt;
    const step = FOUR_LOWER_FT + 5;
    return {
      2: [go(ast().fwd, e * ech().left, low), go(ast().fwd, to * ech().left, low, { paceFtps: O.paceFtps * TRIPLE_ACROSS_SHARE }), into('echelon', to, 2)],
      3: [column(2, 1, low - step, after(2, 2)), into('echelon', to, 3)],
      4: [column(2, 2, low - 2 * step, after(2, 2)), into('echelon', to, 4)],
    };
  },
  // SMM 16.32 para 91: #4 back and down behind #3, across, stabilise in a loose line astern, then up.
  'finger>box': (s) => {
    const back = ast().fwd + ech().fwd;
    return { 2: [], 3: [], 4: [go(back, -s * 2 * ech().left, -CROSS_LOW_FT - 5), go(back, 0, -CROSS_LOW_FT - 5), into('box', s, 4)] };
  },
  'box>finger': (s) => {
    const back = ast().fwd + ech().fwd;
    return { 2: [], 3: [], 4: [go(back, 0, -CROSS_LOW_FT - 5), go(back, -s * 2 * ech().left, -CROSS_LOW_FT - 5), into('finger', s, 4)] };
  },
  // SMM 16.32 paras 86, 89: #3 does not move across until #2 is in line astern; #4 moves in as #3 moves across.
  'finger>trail': (s) => {
    const back3 = 2 * ast().fwd - 15; // far enough back that #2's crossing passes ahead of him (estimate)
    const back4 = back3 + ast().fwd;
    return {
      2: [go(ast().fwd, s * ech().left, ast().alt), go(ast().fwd, 0, ast().alt, { when: after(3, 1) })],
      3: [go(back3, -s * ech().left, 2 * ast().alt), go(back3, 0, 2 * ast().alt, { when: after(2, 2) }), into('trail', 0, 3)],
      4: [go(back4, -s * 2 * ech().left, 3 * ast().alt), go(back4, -s * ech().left, 3 * ast().alt, { when: after(2, 2) }), go(back4, 0, 3 * ast().alt, { when: after(3, 2) }), into('trail', 0, 4)],
    };
  },
  // SMM 16.32 para 90: one at a time, each once the one ahead is out of line astern.
  'trail>finger': (_from, s) => ({
    2: [go(ast().fwd, s * ech().left, ast().alt), into('finger', s, 2)],
    3: [go(2 * ast().fwd, -s * ech().left, 2 * ast().alt, { when: after(2, 1) }), into('finger', s, 3)],
    4: [go(3 * ast().fwd, -s * 2 * ech().left, 3 * ast().alt, { when: after(3, 1) }), into('finger', s, 4)],
  }),
  // AFM8 brief p.9; AFM7 brief p.18 item 2c: a slide along the spinner-to-wingtip line, together.
  'finger>route': (s) => Object.fromEntries([2, 3, 4].map((id) => [id, [into('route', s, id, { paceFtps: O.paceFtps })]])),
  'route>finger': (s) => Object.fromEntries([2, 3, 4].map((id) => [id, [into('finger', s, id, { paceFtps: O.paceFtps })]])),
};

/**
 * The lists for one move between close formations: { 2: legs, 3: legs, 4: legs }, or null when there is no such move.
 * s: #2's side now (0 in line astern); sTo: his side at the end.
 */
export function closeProgram(from, s, to, sTo) {
  return PROGRAMS[`${from}>${to}`]?.(s, sTo) ?? null;
}
