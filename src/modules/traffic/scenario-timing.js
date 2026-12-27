// Times a scenario's straight-in so it meets an overhead aircraft in its final turn, in today's wind (Busy circuit,
// the owner's ruling). Each aircraft is flown once on its own, with no deconfliction, and their tracks are
// compared: the straight-in's start is the delay that brings it closest to the other while that one is in its
// final turn, within the caution height (500 ft, TR-Q11). Nothing here changes how anything flies.
import { createSim } from './sim.js';
import { pointDistFt, DEFAULT_ROUTE_OPTIONS, simRouteOptions } from './route.js';
import { FT_PER_NM } from '../../core/units.js';

/** How often the tracks are sampled, s. */
const SAMPLE_SEC = 0.5;
/** How long each aircraft is flown alone, s: long enough for either to reach the final turn from its start. */
const FLY_SEC = 240;
/** Only closer than this in height counts as meeting, ft (the caution height and distance, TR-Q11). */
const HEIGHT_FT = 500;

function trackOf(setup, spec, flySec = FLY_SEC) {
  const sim = createSim({ ...setup, deconflict: false, aircraft: [{ ...spec, id: 'T1', startsAtSec: 0 }] }, { seed: 1 });
  const out = [];
  for (let t = SAMPLE_SEC; t <= flySec; t += SAMPLE_SEC) {
    sim.stepTo(t);
    const a = sim.state().aircraft[0];
    out.push(a?.status === 'flying' ? { x: a.x, y: a.y, alt: a.alt, phase: a.phase, leg: a.leg, routeId: a.routeId, distFt: a.distFt } : null);
  }
  return out;
}

/**
 * The start delay, s (0 to `mostSec`, in SAMPLE_SEC steps), that brings `straightIn` closest to `overhead` in its
 * final turn. `setup` is the sim's setup (routes, wind); the two specs are setup.aircraft entries.
 * Returns { delaySec, closestFt } (closestFt is Infinity when they never come within HEIGHT_FT of each other's height).
 */
export function straightInDelaySec(setup, overhead, straightIn, mostSec = 120) {
  const over = trackOf(setup, overhead);
  const inbound = trackOf(setup, straightIn);
  let best = { delaySec: straightIn.startsAtSec ?? 0, closestFt: Infinity };
  for (let k = 0; k * SAMPLE_SEC <= mostSec; k++) {
    for (let i = k; i < over.length; i++) {
      const a = over[i], b = inbound[i - k];
      if (!a || !b || a.phase !== 'final_turn' || Math.abs(a.alt - b.alt) >= HEIGHT_FT) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < best.closestFt) best = { delaySec: k * SAMPLE_SEC, closestFt: d };
    }
  }
  return best;
}

/** "Spawn a conflict" only counts a meeting this far ahead or more, s, so it can be seen coming (an estimate). */
const CONFLICT_LEAD_SEC = 20;
/**
 * How far ahead it looks for the meeting, s (an estimate; the co-author's ruling, issue log G-43): 3 minutes was too short for,
 * say, the OHB Rejoin to reach A1; 5 minutes finds it. The run is flown ahead only as far as the search needs (it stops at
 * the first meeting it can use), so a plan found early costs less than the old fixed 3 minutes.
 */
const CONFLICT_AHEAD_SEC = 300;
/** How long the new aircraft's route is flown once, s: a full Pattern 1 circuit and the look ahead (an estimate). */
const CONFLICT_LAP_SEC = 600;
/**
 * The new aircraft never appears closer than this to the aircraft it is to meet, ft (1 NM, as Random's spacing)...
 * the owner's ruling had it 1 NM from everyone; in a 14-aircraft circuit that blocked about three starts in four and Spawn a
 * conflict almost never found one, so it is now 1 NM from the target only (the co-author's ruling, issue log G-24/G-43, TR-205).
 */
const CONFLICT_SPAWN_GAP_FT = FT_PER_NM;
/**
 * ...counting it only within this height, ft (an estimate). Without it a PFL gliding in 5,000 ft overhead blocked every
 * start on final, and Spawn a conflict found nothing (the owner's ruling).
 */
const CONFLICT_SPAWN_GAP_HEIGHT_FT = 1000;
// Everyone else: it never appears inside their caution bubble, HEIGHT_FT across and in height (TR-Q11): a plain safety
// check (an estimate, TR-205).

/**
 * "Spawn a conflict" (the owner's ruling; any spot, soonest, 4 Oct): where on `routeId` a new aircraft should start,
 * and after what delay, so that it meets aircraft `targetId` of the running `sim` and one of them has to manage it.
 * Everyone is flown on from now on a copy of the run with no deconfliction (the run itself is not touched), and the
 * route once from its first point; a start anywhere along it is that same flight from when it was there (every
 * SAMPLE_SEC of it, finer than 0.1 NM), placed with the start partway along a route (sim.spawn backFt, TR-66). The pick
 * is the meeting that comes soonest, inside the caution distance (500 ft and 500 ft, TR-Q11), from CONFLICT_LEAD_SEC to
 * CONFLICT_AHEAD_SEC ahead, starting now if any start now works, else after a delay of up to `mostSec`; it appears at
 * least 1 NM from the target and outside everyone else's caution bubble (TR-205). Meeting someone else first is allowed
 * (the owner's ruling).
 * The copy of the run is flown ahead only as far as the search needs: it stops at the first meeting it can use (TR-205).
 * Returns { backFt, startPoint (the spot it starts after, from 1), delaySec, inSec, closestFt } or null.
 */
export function conflictSpawnPlan(sim, setup, targetId, routeId, { type = 'CT-156', mostSec = 120 } = {}) {
  const fork = createSim({ ...setup, deconflict: false, aircraft: [] }, { seed: 1 });
  fork.restore(structuredClone(sim.snapshot()));
  if (!fork.state().aircraft.some((a) => a.id === targetId && a.status === 'flying')) return null;
  const t0 = fork.t;
  // The run flown ahead sample by sample, only as far as asked: targetAt[i] and others[i] are at t0 + (i + 1) * SAMPLE_SEC.
  const targetAt = [], others = [];
  const most = Math.round(CONFLICT_AHEAD_SEC / SAMPLE_SEC);
  const ahead = (n) => {
    while (targetAt.length < Math.min(n, most)) {
      fork.stepTo(t0 + (targetAt.length + 1) * SAMPLE_SEC);
      const flying = fork.state().aircraft.filter((a) => a.status === 'flying');
      const target = flying.find((a) => a.id === targetId) ?? null;
      targetAt.push(target && { x: target.x, y: target.y, alt: target.alt });
      others.push(flying.filter((a) => a.id !== targetId).map((a) => ({ x: a.x, y: a.y, alt: a.alt })));
    }
    return targetAt.length;
  };
  const route = (setup.routes ?? []).find((r) => r.id === routeId);
  if (!route?.points?.length) return null;
  // The route's length in today's wind, with the options the sim flies it with (sim.js routeOptions): a route the pilot
  // flies (the Astra pattern, route.js `flown`) is built for the wind, so its length changes with it, and `backFt` is
  // measured back from its end by the sim the same way (plan Step 5c Phase 4; before, the calm-air length was used,
  // which put an Astra spawned in wind somewhere else along its lap than the plan had flown).
  const opt = simRouteOptions(setup);
  const endFt = pointDistFt(route, route.points.length - 1, opt);
  // A route the pilot flies is started by distance back (the whole route back: its start), as the spawn it plans is, so
  // both fly the same lap: the Astra's one way back, the Harvard's 90-45 (TR-176; sim.js toStart; spec 4.19 item 11).
  const lap = trackOf(setup, { type, routeId, startIndex: 0, ...(route.flown ? { backFt: endFt } : {}) }, CONFLICT_LAP_SEC);
  const lead = Math.ceil(CONFLICT_LEAD_SEC / SAMPLE_SEC) - 1;
  const meets = (o, b) => o && b && Math.abs(o.alt - b.alt) < HEIGHT_FT && Math.hypot(o.x - b.x, o.y - b.y) < HEIGHT_FT;
  // The starts on the route's first lap: while it is still on this route, before its end.
  const starts = [];
  for (let j = 0; j < lap.length; j++) {
    const q = lap[j];
    if (!q || q.routeId !== routeId || !Number.isFinite(q.distFt) || q.distFt > endFt) continue;
    if (j > 0 && lap[j - 1] && lap[j - 1].routeId === routeId && lap[j - 1].distFt > q.distFt) break; // round again
    starts.push(j);
  }
  if (!starts.length) return null;
  const stride = Math.round(2 / SAMPLE_SEC); // delays in 2 s steps, once nothing starting now works
  for (const k of [0, ...Array.from({ length: Math.floor(mostSec / 2) }, (_, n) => (n + 1) * stride)]) {
    if (k >= ahead(k + 1)) break;
    // Where it may appear then: 1 NM from the target (within 1,000 ft of its height), outside everyone else's bubble.
    const t = targetAt[k];
    const clear = starts.filter((j) => {
      const p = lap[j];
      if (t && Math.abs(t.alt - p.alt) < CONFLICT_SPAWN_GAP_HEIGHT_FT && Math.hypot(t.x - p.x, t.y - p.y) < CONFLICT_SPAWN_GAP_FT) return false;
      return !others[k].some((o) => meets(o, p));
    });
    if (!clear.length) continue;
    // The soonest meeting for this delay, time outermost, so the run is flown ahead no further than the first one found.
    for (let i = Math.max(k, lead); i < ahead(i + 1); i++) {
      const o = targetAt[i];
      if (!o) continue;
      for (const j of clear) {
        // Started at lap[j] after a delay of k samples, it has flown i + 1 - k samples by targetAt[i] (both are
        // sampled from SAMPLE_SEC after their start).
        const b = lap[j + i + 1 - k];
        if (!meets(o, b)) continue;
        const q = lap[j];
        const startPoint = Math.max(1, Math.min(route.points.length, q.leg ?? 1));
        return { backFt: Math.max(0, endFt - q.distFt), startPoint, delaySec: k * SAMPLE_SEC, inSec: (i + 1) * SAMPLE_SEC, closestFt: Math.hypot(o.x - b.x, o.y - b.y) };
      }
    }
  }
  return null;
}
