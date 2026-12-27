// The 4-ship on the live wingman, for formation.js (Step 12.10): when the four are on it, Lead flies his plan and #2, #3 and #4 fly
// themselves (four-live.js), with the path ahead flown ahead on copies at the press so the drawn path is the flown one
// (fw-live.js planFwMoveLive's pattern, spec 7b.6d item 9).
// Where it fits: formation.js holds state.fourLive (null when a planner flies the four) and calls these at a press, each step
// and at the end of a move. What is live: holding every close formation and fighting wing, the turns in them, Lead's fighting
// wing moves, the changes between the close formations, and the rejoins from fighting wing to finger, echelon and route. Lead turning
// away from #2, moving out to fighting wing and everything to or from the wide formations are planned (four-plan.js), and the four go live again where those end.
// Exports: createFourSession.
// Does not: plan Lead's turns (formation-turns.js) or the changes' legs (four-live-moves.js).
import { STEP_SEC, copyAircraft, planDone } from '../flight.js';
import { DEG } from '../../../../core/angles.js';
import { flyStep, recordFlight } from '../replay.js';
import { leadTurnInto } from '../planner/lead-turn-in.js';
import { leadTurnSegs } from '../manoeuvres.js';
import { leadPointMassOf } from '../lead-pilot.js';
import { applyTo } from '../wingman/wingman.js';
import { fourTurnPlan, fwLeadPlan, fwMoveWords, FW_MOVES } from '../formation-turns.js';
import { FW_LIVE } from '../fw-live.js';
import { FW_MOVE } from '../lead-moves.js';
import { KIAS_OUTSIDE_LAB, REJOIN, RATE_SETS, telegraphRoll } from '../tuning.js';
import { fourWords, refsFor, WINGSPAN_FT } from '../slots.js';
import { FOUR_CLOSE, startFourLive, stepFourLive, settledFour, programDone, withProgram, formUp } from './four-live.js';
import { closeProgram } from './four-live-moves.js';
import { startRejoin, stepRejoin, FOUR_REJOIN } from './four-live-rejoin.js';
import { routeFor } from './four-plan.js';

const IDS = Object.freeze([2, 3, 4]);
/** A turn ends once the four are settled, or this long after Lead's plan is done (the 2-ship's LIVE_TURN_SETTLE_CAP_SEC; estimate). */
const TURN_SETTLE_CAP_SEC = 15;
/** The same in fighting wing, where they also go back to their own sides after a turn, one at a time (estimate). A press need not wait for it (waiting). */
const FW_TURN_SETTLE_CAP_SEC = 240;
/** The longest a chain of station changes may take (about 50 s each, three at most; estimate). */
const CHANGE_CAP_SEC = 240;
/** An airspeed reading carried over from the planner fades into his own over this long (estimate). */
const READ_FADE_SEC = 1;
/** The formations they rejoin into live from fighting wing. */
const REJOIN_TO = Object.freeze(['finger', 'echelon', 'route']);
/** The formations the four fly live. */
const LIVE_IN = Object.freeze([...FOUR_CLOSE, 'fw']);

/** Lead's plan holding straight and level in formation `form`: 200 KIAS in the close ones, 65% torque in fighting wing (TS-248). */
const leadHold = (form) => (form === 'fw' ? { segments: [], cruiseTorquePct: FW_MOVE.cruiseTorquePct } : { segments: [], holdKias: KIAS_OUTSIDE_LAB });

/** state: formation.js's; options(): its settings now; where(): its classifier (whereNow). */
export function createFourSession({ state, options, where }) {
  const wanted = () => state.aircraft.length === 4 && options().fwWing === 'live' && state.closeWing === 'live';
  const lead = () => state.aircraft[0];
  const leadSt = (a = lead()) => leadPointMassOf(a, options().blockFt);
  const by = () => Object.fromEntries(state.aircraft.map((a) => [a.id, a]));
  const plansWith = (leadPlan) => ({ [lead().id]: leadPlan, 2: { segments: [] }, 3: { segments: [] }, 4: { segments: [] } });
  const setRefs = (form) => {
    const refs = refsFor(form);
    for (const a of state.aircraft) if (a.ref != null) a.ref = refs[a.id];
  };

  /** The four live from where they are in formation `form` with #2 on side s; the shells already flying it carry on. */
  function begin(form, s) {
    const side = s || state.lastSide || -1;
    // Lead on the point mass, as the 2-ship's always is (TS-225): the live laws read his real motion.
    lead().pointMassLead = true;
    if (state.fourLive && state.fourLive.form === form && (form === 'trail' || state.fourLive.side === side)) return;
    const four = startFourLive(by(), leadSt(), { key: form, side, blockFt: options().blockFt });
    // The planner reads every wingman's airspeed at Lead's height; live it is read at his own, 0.6 kt more for #4 some 180 ft
    // low, at the same true airspeed. So his airspeed reading does not jump, the difference fades over READ_FADE_SEC.
    const readFrom = Object.fromEntries(IDS.map((id) => [id, by()[id].kias - four.wings[id].shell.st.kias]));
    state.fourLive = { ...four, form, readFrom };
    setRefs(form);
  }

  /**
   * A planner takes the four (a rejoin, moving out, a wide formation), before it plans: its aircraft are where the live ones
   * were, and Lead goes back to flying his script exactly. Returns what takeBack needs if the planner then refuses.
   */
  function drop() {
    if (!state.fourLive) return null;
    const was = { four: state.fourLive, pmLead: lead().pmLead };
    state.fourLive = null;
    lead().pointMassLead = false;
    lead().pmLead = null;
    return was;
  }
  function takeBack(was) {
    if (!was) return;
    state.fourLive = was.four;
    lead().pointMassLead = true;
    lead().pmLead = was.pmLead;
  }

  /** Idle in a formation they fly live: they hold it from here, Lead straight and level. into: { key, side } a change just ended in. */
  function hold(into = null) {
    if (!wanted() || state.current || state.fluid) return;
    const { key: form, side } = into ?? where();
    if (!LIVE_IN.includes(form)) {
      drop();
      return;
    }
    begin(form, side);
    state.plans = plansWith(leadHold(form));
  }

  /** Lead's plan done, his height legs too (as pressFwLive reads it). */
  function leadDone(a, p, t) {
    if (!planDone(a, p)) return false;
    const legs = p.profile ?? [];
    if (!legs.length) return true;
    if (Math.abs(a.climbFtps ?? 0) >= 1) return false;
    if (a.pmLead?.plan === p) return legs.every((leg) => (!leg.table && !leg.dive && leg.toFt !== leg.fromFt ? a.pmLead.hold?.doneLeg === leg : t >= leg.t1)) && !a.pmLead.hold?.climb;
    return legs.every((leg) => t >= leg.t1) && !p.levelOff;
  }

  /**
   * What the four do next: the next list of a chain of changes once this one is flown and settled, or in a fighting wing turn, back
   * to their sides once Lead has rolled out. a, p, t: Lead, his plan and the time.
   */
  function onward(four, a, p, t) {
    if (four.todo?.length && settledFour(four)) {
      const [next, ...todo] = four.todo;
      return { ...withProgram(four, next), form: next.form, todo };
    }
    return four.turned && leadDone(a, p, t) ? formUp(four) : four;
  }

  /** One step of the four, in a rejoin or not. */
  const stepFour = (four, L) => (four.rejoin ? stepRejoin(four, L) : stepFourLive(four, L));

  /**
   * Lead's plan and the four flown ahead on copies: { endSec, planned, settled, leastFt: the closest any two came }. capSec: how long after Lead's plan is done
   * the move waits for them at most. leadFlies: false to stop once the four are settled, whatever Lead still has to fly.
   */
  function flyAhead(leadPlan, four0, capSec, limitSec, leadFlies = true) {
    const a = copyAircraft(lead());
    const p = { ...leadPlan, segments: leadPlan.segments.map((seg) => ({ ...seg })) };
    let four = four0;
    let t = state.tSec;
    let doneAt = null;
    let settled = false;
    let leastFt = Infinity;
    const planned = Object.fromEntries(state.aircraft.map((x) => [x.id, [[t, x.xFt, x.yFt, x.altAboveFt]]]));
    const keep = () => {
      planned[a.id].push([t, a.xFt, a.yFt, a.altAboveFt]);
      for (const id of IDS) {
        const { pm } = four.wings[id].shell.st;
        planned[id].push([t, pm.x, pm.y, pm.z - options().blockFt]);
      }
      const now = Object.values(planned).map((points) => points[points.length - 1]);
      now.forEach((p1, i) => now.slice(i + 1).forEach((p2) => { leastFt = Math.min(leastFt, Math.hypot(p1[1] - p2[1], p1[2] - p2[2], p1[3] - p2[3])); }));
    };
    const every = Math.round(0.25 / STEP_SEC);
    for (let i = 1; t - state.tSec < limitSec; i++) {
      const L = leadSt(a);
      flyStep(a, p, t);
      t += STEP_SEC;
      four = onward(stepFour(four, L).four, a, p, t);
      if (i % every === 0) keep();
      if (doneAt === null && leadDone(a, p, t)) doneAt = t;
      settled = (doneAt !== null || !leadFlies) && !four.todo?.length && !four.turned && settledFour(four);
      if (settled || (doneAt !== null && t - doneAt >= capSec)) break;
    }
    keep();
    return { endSec: t, planned, settled, leastFt };
  }

  /** A turn in the formation they are in, flown live: Lead's plan (start()'s, already in state.plans) and the four's own flying. */
  function turn(at) {
    const c = state.current;
    if (!c || !at || !wanted()) return;
    const { key: form, side } = at;
    if (!LIVE_IN.includes(form)) return;
    begin(form, side);
    const lp = state.plans[lead().id];
    const plan = form === 'fw'
      ? { segments: lp.segments, profile: lp.profile, roll: lp.roll, cruiseTorquePct: FW_MOVE.cruiseTorquePct }
      : { segments: lp.segments, profile: lp.profile, holdKias: KIAS_OUTSIDE_LAB };
    state.plans = plansWith(plan);
    if (form === 'fw') state.fourLive = { ...state.fourLive, turned: 'sameSide' };
    const ahead = flyAhead(plan, state.fourLive, form === 'fw' ? FW_TURN_SETTLE_CAP_SEC : TURN_SETTLE_CAP_SEC, 600);
    state.planned = ahead.planned;
    c.endSec = ahead.endSec;
    c.liveFour = true;
  }

  /** One of Lead's fighting wing moves, the four live (as the 2-ship's pressFwLive). Returns the new state.current, { refused }, or null. */
  function fwMove(move, dir, bankDeg) {
    if (!wanted()) return null;
    begin('fw', state.fourLive?.form === 'fw' ? state.fourLive.side : where().side);
    const lp = fwLeadPlan(lead(), move, dir, state.tSec, bankDeg, options().blockFt);
    if (!lp.ok) return { refused: lp.reason };
    const plan = { segments: lp.segments.map((x) => ({ ...x })), profile: lp.profile, roll: lp.roll, cruiseTorquePct: lp.cruiseTorquePct };
    state.fourLive = { ...state.fourLive, turned: Boolean(plan.segments.length) };
    const ahead = flyAhead(plan, state.fourLive, FW_TURN_SETTLE_CAP_SEC, FW_LIVE.maxSec);
    state.plans = plansWith(plan);
    state.planned = ahead.planned;
    const { label, sided } = FW_MOVES[move];
    return {
      key: `fw:${move}`,
      dir: sided ? dir : 0,
      label: `${label}${sided ? (dir > 0 ? ' left' : ' right') : ''}`,
      note: `Fighting wing: Lead flies ${fwMoveWords(move, dir, bankDeg)}. #2, #3 and #4 fly it live, each off the one ahead.`,
      firstId: null, shape: 'formation', formationTurn: { key: 'fw', side: state.fourLive.side }, fwMove: true, fwLive: null, liveFour: true,
      flag: null, startSec: state.tSec, endSec: ahead.endSec, errorRun: null, gWarm: null,
    };
  }

  /**
   * A change between the close formations, flown live: the ratified table's moves one after another (four-plan.js routeFor),
   * each a list of places per wingman (four-live-moves.js). Returns null when a planner has to fly it, { refused }, or the new
   * state.current.
   */
  function change(to, changeOptions) {
    const from = where();
    const { key: fromForm } = from;
    if (!wanted() || !FOUR_CLOSE.includes(fromForm) || !FOUR_CLOSE.includes(to)) return null;
    const { sNow, sTo, path, refusal } = routeFor(from, to, { rejoin: 'into', ...changeOptions, lastSide: state.lastSide });
    if (refusal) return { refused: refusal };
    const lists = path.map((leg) => {
      const s = leg.s === 0 ? leg.sTo || sNow : leg.s;
      return { key: leg.move.to, form: leg.move.to, side: leg.sTo, legs: closeProgram(leg.move.from, s, leg.move.to, leg.sTo) };
    });
    if (lists.some((l) => !l.legs)) return null;
    begin(fromForm, sNow);
    const four = { ...withProgram(state.fourLive, lists[0]), form: lists[0].form, todo: lists.slice(1) };
    const plan = leadHold(to);
    const ahead = flyAhead(plan, four, CHANGE_CAP_SEC, CHANGE_CAP_SEC);
    if (!ahead.settled) return { refused: 'No safe change from here: the four do not settle in it.' };
    state.fourLive = four;
    state.plans = plansWith(plan);
    state.planned = ahead.planned;
    setRefs(to);
    const words = fourWords({ key: to, side: sTo });
    const flying = `${fourWords(from)} to ${words} (${path.map((leg) => leg.move.how).join(', then ')}, live)`;
    return {
      key: `change:${to}`,
      change: { to, side: sTo, from: fromForm, live: true, liveHand: false, holdsPlan: true, rejoining: false, rejoinKind: 'none', flying, maxBankDeg: null, four: true, offStandard: null, chooser: null, options: changeOptions },
      dir: 0,
      label: words,
      note: `${flying}: each wingman flies it himself, below and behind the ones ahead of him, waiting where the manual has him wait.`,
      firstId: null, shape: 'abreast', startSec: state.tSec, endSec: ahead.endSec, errorRun: null, liveFour: true,
    };
  }

  /**
   * A rejoin from fighting wing, flown live (four-live-rejoin.js): straight ahead, or with Lead turning into #2 at the rejoin's
   * bank until the last one is in. The same returns as change(). Turning away from #2 is still planned (TS-179).
   */
  function rejoin(to, changeOptions) {
    const from = where();
    const { key: fromForm } = from;
    if (!wanted() || fromForm !== 'fw' || !REJOIN_TO.includes(to)) return null;
    const o = { rejoin: 'into', ...changeOptions, lastSide: state.lastSide };
    if (o.rejoin !== 'straight' && o.turn === 'away') return null;
    const { sNow, sTo, refusal } = routeFor(from, to, o);
    if (refusal) return { refused: refusal };
    const kind = o.rejoin === 'straight' ? 'sarj' : 'trj';
    begin('fw', sNow);
    const four = { ...startRejoin(state.fourLive, { to, side: sTo, kind, turnSide: sNow, decisionFt: options().trjDecisionFt }), form: to };
    const noWay = { refused: `No safe ${kind === 'sarj' ? 'straight-ahead' : 'turning'} rejoin from here: the four do not settle in it.` };
    let plan = leadHold(to);
    if (kind === 'trj') {
      const into = leadTurnInto({ lead: lead(), s: sNow, bankDeg: REJOIN.leadBankDeg, t0: state.tSec, record: recordFlight, holdSpeed: false, holdKias: KIAS_OUTSIDE_LAB });
      const turning = { ...plan, segments: leadTurnSegs(lead().headingRad, sNow, 4 * 170 * DEG, REJOIN.leadBankDeg, false) };
      const first = flyAhead(turning, four, 0, FOUR_REJOIN.capSec, false);
      if (!first.settled) return noWay;
      const tRoll = telegraphRoll(REJOIN.leadBankDeg);
      const soft = RATE_SETS.close.routeRoll;
      const roll = to === 'route' ? { maxRateDps: Math.min(tRoll.maxRateDps, soft.maxRateDps), maxAccelDps2: Math.min(tRoll.maxAccelDps2, soft.maxAccelDps2) } : tRoll;
      plan = { ...plan, segments: into.planTo(Math.round((first.endSec - state.tSec) / STEP_SEC), roll).segments };
    }
    const ahead = flyAhead(plan, four, FOUR_REJOIN.capSec, FOUR_REJOIN.capSec);
    if (!ahead.settled || ahead.leastFt < WINGSPAN_FT) return noWay;
    state.fourLive = four;
    state.plans = plansWith(plan);
    state.planned = ahead.planned;
    setRefs(to);
    const words = fourWords({ key: to, side: sTo });
    const flying = `${fourWords(from)} to ${words} (${kind === 'sarj' ? 'straight-ahead rejoin' : 'turning rejoin, Lead into #2'}, live)`;
    return {
      key: `change:${to}`,
      change: { to, side: sTo, from: fromForm, live: true, liveHand: false, holdsPlan: true, rejoining: false, rejoinKind: 'none', flying, maxBankDeg: null, four: true, offStandard: null, chooser: null, options: changeOptions },
      dir: 0,
      label: words,
      note: `${flying}: #2 first, then #3, then #4, each starting in once the one ahead is slowing on his route place.`,
      firstId: null, shape: 'abreast', startSec: state.tSec, endSec: ahead.endSec, errorRun: null, liveFour: true,
    };
  }

  /** One step: Lead flies his plan, the four fly off what they saw before it. */
  function step(ctx) {
    const L = leadSt();
    flyStep(lead(), state.plans[lead().id], state.tSec, ctx);
    const r = stepFour(state.fourLive, L);
    state.fourLive = onward(r.four, lead(), state.plans[lead().id], state.tSec + STEP_SEC);
    state.fourTraces = r.traces;
    for (const a of state.aircraft.slice(1)) {
      const { close, fw } = state.fourLive.wings[a.id].shell;
      applyTo(a, close ?? fw);
      const { t, readFrom } = state.fourLive;
      if (t < READ_FADE_SEC) a.kias += readFrom[a.id] * (1 - t / READ_FADE_SEC);
    }
  }

  /** Whether the live move being flown is over: the time flown ahead is up and every list is flown. */
  function done() {
    return Boolean(state.current?.liveFour) && state.tSec >= state.current.endSec - STEP_SEC / 2 && !state.fourLive.rejoin && programDone(state.fourLive) && !state.fourLive.todo?.length;
  }

  /** Lead's plan for a turn the four fly live in the formation they are in, or null when a planner flies it. */
  function turnPlan(here, turnKey, dir) {
    const { key: form } = here ?? {};
    return wanted() && LIVE_IN.includes(form) ? fourTurnPlan(lead(), here, turnKey, dir) : null;
  }
  /** The formation they hold live, { key, side }, or null: a turn may take them out of its band for a while. */
  const at = () => (state.fourLive ? { key: state.fourLive.form, side: state.fourLive.side } : null);

  /** In fighting wing with Lead's own flying done: only the wingmen are still coming back, so Lead may turn again now. */
  const waiting = () => Boolean(state.current?.liveFour && state.fourLive?.form === 'fw' && leadDone(lead(), state.plans[lead().id], state.tSec));

  return { hold, drop, takeBack, turnPlan, turn, fwMove, change, rejoin, step, done, at, waiting };
}
