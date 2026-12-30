// The 4-ship opening out (refactor PR 8, the four rebuilt on the 2-ship's planners; the review's plan, chooser/plan.md section 20;
// the agreed moves table, the owner's ruling):
// fighting wing or finger to Spread 4 (M13), fighting wing to Fluid 4 and back (M18), and Fluid 4 to the offset box (M19).
// Speeds (Q6, estimates): 220 KIAS in Spread 4 and the offset box, 200 in fighting wing and Fluid 4.
//
// Each wingman flies tracker legs off the aircraft he flies off on the 2-ship's power profile (four-legs.js), every step
// through the one envelope gate (flight.js gateRoll, TS-93). Until V2.100 these were four-ship-moves.js's, with a kinematic
// line in front of each long leg: its replayed poses were where the 8-12 G and 80-100 G/s of these moves came from.
import { turnSeg, wholeDegree, relativeTo, onStep, TURN_BANK_DEG } from '../manoeuvres.js';
import { rejoinTo, openOut, flyOut, OPEN_OUT_HELD } from '../planner/recipes.js';
import { onClosure, fromStep } from '../planner/closures.js';
import { trackPhases } from '../planner/tracker.js';
import { STEP_SEC, stepAircraft, copyAircraft, planDone } from '../flight.js';
import { REJOIN, TURNING_REJOIN, FOUR_OPEN, FOUR_CALM, FOUR_FOLLOW, OPEN_OUT, LEAD_ROLL } from '../tuning.js';
import { slotsFor } from '../slots.js';
import { legsInTurn, place, hold, toSlot, inLeadFrame, toSpeed, inCone, FOUR_CHANGE_LIMIT_SEC } from './four-legs.js';

/** #3 starts opening out this long after #4 when finger goes to Spread 4 ("#3 waits for #4 to begin moving out first", SMM 16.42 para 114): an estimate. */
const THREE_WAITS_SEC = 10;

/**
 * Opening out to a wide place: the kick-out at 60° of bank (the owner's ruling; until V2.103
 * the G rule alone, 5 Oct 06:16Z item 12, TS-66 (4)).
 */
const outTo = (c, slot, over = {}) => toSlot(c, openOut, slot, { heldBankDeg: FOUR_OPEN.bankDeg, ...over });

/**
 * One wingman opening out to his Spread 4 place as the 2-ship's held commands (open-out.js flyOut, TS-88): MAX from the
 * press, a full power dive to OPEN_OUT.diveFt below his place, away from Lead at FOUR_OPEN's 60° to a held heading off his
 * (the one that settles soonest), falling back by geometry only, climbing back as he turns back parallel at his distance
 * out; then the tracker settles him in the band off the aircraft he flies off. Flown against Lead's recorded flight (Lead
 * holds his speed meanwhile), with his place taken in Lead's frame. Returns a four-legs.js part, or null (the tracker
 * legs fly it instead).
 */
function heldOut(c, { wing, recs, t0, blockFt }, slots, id) {
  const H = OPEN_OUT_HELD;
  const dt = STEP_SEC;
  const rec = recs[1];
  const lf = inLeadFrame(slots, id);
  const s = Math.sign(lf.left);
  const outAimFt = Math.abs(lf.left);
  const upFt = c.leadAlt + lf.alt;
  const downFt = Math.min(upFt, wing.altAboveFt) - OPEN_OUT.diveFt;
  const diveSec = Math.max(H.diveSec, Math.abs(wing.altAboveFt - downFt) / OPEN_OUT.verticalFtps);
  const dive = { t0, t1: t0 + diveSec, fromFt: wing.altAboveFt, toFt: downFt };
  const climbSec = H.climbSec; // the climb back from the dive, before the turn back
  const profileFor = (part) => {
    if (!part) return [dive];
    const t1 = t0 + part.turnBackStep * dt;
    return [dive, { t0: t1 - climbSec, t1, fromFt: downFt, toFt: upFt }];
  };
  const bankDeg = FOUR_OPEN.bankDeg;
  let best = null;
  for (const offDeg of FOUR_OPEN.offHeadingsDeg) {
    const args = { wing, rec, s, outAimFt, slotFwd: lf.fwd, bankDeg, offDeg, blockFt, t0 };
    const first = flyOut({ ...args, profile: profileFor(null) });
    if (!first) continue;
    // A turn back that comes before the dive and the climb back both fit is not flown: until 12 Oct 2026 the climb was
    // squeezed into what was left (400 ft in 1.25 s on the 4-ship tour's Spread 4, 45° off), and paying for that climb
    // with full power ran his speed down without end in the plan's search (it was never flown).
    if (t0 + first.turnBackStep * dt - climbSec < dive.t1 - 1e-9) continue;
    const profile = profileFor(first);
    const part = flyOut({ ...args, profile });
    if (!part) continue;
    const n1 = part.steps;
    const refs = Object.fromEntries(Object.entries(recs).map(([k, r]) => [k, fromStep(r, n1)]));
    const settle = onClosure([outTo(c, slots[id])]).map((p) => ({ ...p, bankCapDeg: bankDeg }));
    const W1 = { ...part.end, altAboveFt: upFt, climbFtps: 0 };
    const { run, profile: runProfile } = trackPhases({ refs, wing0: W1, t0: t0 + n1 * dt, phases: settle, blockFt, init: { accelKtps: part.accelKtps }, maxSec: FOUR_CHANGE_LIMIT_SEC });
    const durationSec = (n1 + run.points.length) * dt;
    if (!run.ok || durationSec > FOUR_CHANGE_LIMIT_SEC) continue;
    if (!best || durationSec < best.durationSec - 0.5) best = { part, run, profile: [...profile, ...(runProfile ?? [])], durationSec };
  }
  if (!best) return null;
  const { part, run, profile, durationSec } = best;
  return {
    plan: { segments: [{ kind: 'bankTrack', points: [...part.points, ...run.points] }], profile },
    durationSec,
    inSec: t0 + durationSec,
    times: run.times,
    maxBankDeg: Math.max(part.maxBankDeg, run.maxBankDeg),
  };
}


/**
 * Fighting wing (or finger) to Spread 4: the entry to line abreast (AFM7 brief p.15, AFM8 brief p.15; SMM 16.18 para 51,
 * 16.42 paras 114-115). Lead speeds up to 220 KIAS; the wingmen open out to one spacing each, the stack going on as they get
 * there. From finger, #3 waits for #4 to begin moving out first.
 */
export function entryToSpread(start, t0, opts, s, fromFinger) {
  const wide = (c) => slotsFor('spread4', s, { ships: 4, spacingFt: c.spacingFt });
  return legsInTurn(start, t0, opts, [
    (c) => {
      const slots = wide(c);
      return {
        lead: [],
        wings: [
          { id: 2, fly: (ctx) => heldOut(c, ctx, slots, 2), phases: () => [outTo(c, slots[2])] },
          fromFinger
            ? { id: 3, phases: () => [hold(c, 3, 1, { holdUntil: c.t0 + THREE_WAITS_SEC }), outTo(c, slots[3])] }
            : { id: 3, fly: (ctx) => heldOut(c, ctx, slots, 3), phases: () => [outTo(c, slots[3])] },
          { id: 4, fly: (ctx) => heldOut(c, ctx, slots, 4), phases: () => [outTo(c, slots[4])] },
        ],
      };
    },
    (c) => {
      const slots = wide(c);
      return {
        lead: toSpeed(c, 'spread4'),
        wings: [2, 3, 4].map((id) => ({ id, phases: () => [outTo(c, slots[id])] })),
      };
    },
  ]);
}

/**
 * Fighting wing to Fluid 4, "FLUID 4, GO" (M18; AFM8 brief p.20): Lead flies straight at 200 KIAS; #3 diverges to line
 * abreast on Lead at the spacing (Q1), while #2 and #4 stay in fighting wing on the outside, #4 off #3; the stack goes on
 * once in position. Back to fighting wing is the reverse (not in the manuals: an estimate), #3 rejoining at a medium bank.
 */
export function fwFluid(start, t0, opts, s, toFluid) {
  return legsInTurn(start, t0, opts, [(c) => {
    if (toFluid) {
      const f4 = slotsFor('fluid4', s, { ships: 4, spacingFt: c.spacingFt });
      return {
        lead: toSpeed(c, 'fluid4'),
        wings: [
          { id: 2, phases: () => [inCone(c, f4[2], s, FOUR_FOLLOW)] },
          { id: 3, phases: () => [outTo(c, f4[3], FOUR_CALM)] },
          { id: 4, phases: () => [inCone(c, f4[4], -s, FOUR_FOLLOW)] },
        ],
      };
    }
    const fw = slotsFor('fw', s, { ships: 4, stacked: true });
    return {
      lead: toSpeed(c, 'fw'),
      wings: [
        { id: 2, phases: () => [inCone(c, fw[2], s)] },
        { id: 3, phases: () => [rejoinTo(place(c, ...Object.values(inLeadFrame(fw, 3))), { track: 1, advanceTol: 60, overtakeKias: REJOIN.overtakeKias, bankCapDeg: TURNING_REJOIN.bankCapDeg }), inCone(c, fw[3], -s)] },
        { id: 4, phases: () => [inCone(c, fw[4], -s)] },
      ],
    };
  }]);
}

/**
 * A wingman's own turn, flown on his own segments with nobody to follow, then straight and level until formation time
 * `untilSec`: recorded step by step as a four-legs.js part, so the next leg follows on from it.
 */
function ownTurn(wing, segments, t0, untilSec = t0) {
  const a = copyAircraft(wing);
  const plan = { segments: segments.map((seg) => ({ ...seg })) };
  const points = [];
  let t = t0;
  while ((!planDone(a, plan) || t < untilSec - 1e-9) && t - t0 < FOUR_CHANGE_LIMIT_SEC) {
    stepAircraft(a, plan, t);
    points.push([a.bankDeg, a.kias, a.power ? { ...a.power } : null, null]);
    t += STEP_SEC;
  }
  return { plan: { segments: [{ kind: 'bankTrack', points }] }, durationSec: t - t0, inSec: t };
}

/**
 * Fluid 4 to the offset box, "FOR OFFSET BOX, IN PLACE 90" (M19; AFM8 brief pp.21-22; SMM 16.41 paras 109-110): everyone
 * turns 90 toward the side #2 is on (s) in place at Lead's 3 G and roll, each flying his own turn. #3 and #4 turn with Lead;
 * #2, on the inside, flies straight until Lead has passed ahead of him, then turns, so he ends in fighting wing on the other
 * side. That leaves the pairs in trail. Then Lead speeds up to 220 KIAS and the elements spread to line abreast, #3 in the
 * slot between Lead and #2 and #4 outside #2, the second element 7,000 ft back (TS-18). The box may be on either side (sTo,
 * the side #2 spreads to). With #2 on the right both boxes turn right, as the brief calls them (the owner's ruling): that
 * puts #3 behind Lead, where a left turn would put him ahead. With #2 on the left it is the mirror.
 * The spread is on the calm steering (FOUR_CALM). They used to steer for their fighting wing places through the turn, which
 * swung round with Lead's nose and rocked them.
 */
export function fluidToBox(start, t0, opts, s, sTo = s) {
  return legsInTurn(start, t0, opts, [
    (c) => {
      const lead = c.start[0];
      const turn = { ...turnSeg(wholeDegree(lead.headingRad + (s * Math.PI) / 2), s, TURN_BANK_DEG), roll: LEAD_ROLL };
      // On the inside of the turn he waits for his distance across plus his distance back, which swaps the two: he rolls out
      // as far back and as far to the side as he was. On the outside he turns at once, and they swap by themselves.
      const waitSec = (id, ref) => {
        const at = relativeTo(ref, c.by.get(id));
        return at.left * s > 0 ? onStep((Math.abs(at.fwd) + Math.abs(at.left)) / ref.tasFtps) : 0;
      };
      const waits = { 2: waitSec(2, lead), 3: 0, 4: waitSec(4, c.by.get(3)) };
      const doneSec = ownTurn(lead, [turn], c.t0).inSec + Math.max(...Object.values(waits)); // the last one round: all start the spread together
      const own = (id) => ({ id, fly: ({ wing }) => ownTurn(wing, [{ kind: 'hold', untilSec: c.t0 + waits[id] }, turn], c.t0, doneSec) });
      return { lead: [turn], wings: [own(2), own(3), own(4)] };
    },
    (c) => {
      const box = slotsFor('offsetBox', sTo, { ships: 4, spacingFt: c.spacingFt });
      return {
        lead: toSpeed(c, 'offsetBox'),
        wings: [
          { id: 2, phases: () => [outTo(c, box[2], FOUR_CALM)] },
          { id: 3, phases: () => [outTo(c, box[3], { fwdRate: 40, ...FOUR_CALM })] },
          { id: 4, phases: () => [outTo(c, box[4], FOUR_CALM)] },
        ],
      };
    },
  ]);
}
