// The SOF's airspace sign-out log, decided without a page (SPEC-sof, "Airspace sign-out log", SOF-74, the co-author's ruling): members sign out a
// Harvard area and block, or a nav route with a takeoff time, and the log says where two bookings conflict. Pure: bookings, the home field and
// a time zone go in, plain data comes out. It keeps nothing and raises no SOF caution; signout-store.js keeps the bookings.
//
// the co-author's words (18 Dec 2026): "I want there to be a persistent airspace sign out log. So if a member takes SABLE WALRUS or EAGLE HIGH LOW OR MID
// it shows if theres a conflict or if a member flys a nav route if theres a conflict with them anywhere on the route. members put in their
// takeoff times for nav routes".
//
// Area against area: the same area and the same block, with times that overlap (a booking that ends as another starts does not overlap).
// Route against route: each route is flown from home to its first point, along its lines in order and back home at the booking's planned ground
// speed (an estimate the member can change), starting at the takeoff time. Two routes conflict when the aircraft could be within CONFLICT_NM of
// each other at times no more than CONFLICT_MIN apart, away from home (inside HOME_NM everyone is in the circuit or the departure, which tower
// sorts out). Heights are not checked for routes: the routes carry none, so any two that cross in time are shown.
// Route against area: never a conflict (the co-author's ruling).
//
// Failure behaviour: a booking with a time or name that can't be read is left out of the conflict check and listed with its reason, never guessed.
// With no readable home zone, times can't be placed and nothing is checked; the view says why.
import { distanceNm } from './airspace-occupancy.js';
import { localToUtc, parseClock } from './waves.js';

/** The Harvard areas (Gen Book p.12, MTCA map box, read from the image; the design notes). */
export const AREAS = Object.freeze(['WALRUS', 'SABLE', 'EAGLE']);

/** The Harvard blocks, feet above sea level (Gen Book p.12, MTCA map box; the same source). */
export const BLOCKS = Object.freeze({
  LOW: Object.freeze({ name: 'Low', floorFt: 6000, ceilingFt: 10000 }),
  MID: Object.freeze({ name: 'Mid', floorFt: 10500, ceilingFt: 15500 }),
  HIGH: Object.freeze({ name: 'High', floorFt: 16000, ceilingFt: 19000 }),
});

/** Two routes closer than this are a conflict (an estimate for a first look, the co-author to confirm; a setting). */
export const CONFLICT_NM = 5;
/** Two route points this many minutes apart or less count as "the same time", for takeoff slips and speed error (an estimate, a setting). */
export const CONFLICT_MIN = 5;
/** Inside this distance of home, route points are not compared (circuit and departure; an estimate, a setting). */
export const HOME_NM = 10;
/** The planned ground speed a new route booking starts with, knots (an estimate; the member changes it per booking). */
export const DEFAULT_ROUTE_KT = 240;
/** A route is placed in time every this many seconds for the check. */
const STEP_S = 20;

const MINUTE_MS = 60_000;
const two = (n) => String(n).padStart(2, '0');

/** A time as "0932L (1532Z)". */
export function clockWords(t, timeZone) {
  const d = new Date(t);
  const z = `${two(d.getUTCHours())}${two(d.getUTCMinutes())}Z`;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
    const get = (k) => parts.find((p) => p.type === k)?.value ?? '00';
    return `${get('hour')}${get('minute')}L (${z})`;
  } catch {
    return z;
  }
}

/** "WALRUS Mid" */
export const areaWords = (b) => `${b.area} ${BLOCKS[b.block]?.name ?? b.block}`;
/** What a booking is, in words: "WALRUS Mid" or "route TACNAV 1". */
export const bookingWhat = (b) => (b.kind === 'area' ? areaWords(b) : `route ${b.route}`);

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const dateOf = (day) => {
  const m = typeof day === 'string' ? DAY.exec(day) : null;
  return m ? { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) } : null;
};

/** The great-circle bearing from A to B, degrees true. */
function bearing(latA, lonA, latB, lonB) {
  const r = Math.PI / 180;
  const y = Math.sin((lonB - lonA) * r) * Math.cos(latB * r);
  const x = Math.cos(latA * r) * Math.sin(latB * r) - Math.sin(latA * r) * Math.cos(latB * r) * Math.cos((lonB - lonA) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
}
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

/** Where a point is from home, in words: "40 NM NW of CYMJ". */
export function fromHomeWords(home, lat, lon) {
  const nm = distanceNm(home.lat, home.lon, lat, lon);
  if (nm < 1) return `over ${home.icao}`;
  return `${Math.round(nm)} NM ${COMPASS[Math.round(bearing(home.lat, home.lon, lat, lon) / 22.5) % 16]} of ${home.icao}`;
}

/** A route's lines as one flown order of [lat, lon] points, home first and last. `route` is the Debrief's ({ name, paths: [[[lon, lat], ...]] }). */
export function routePoints(route, home) {
  const pts = [[home.lat, home.lon]];
  for (const path of route?.paths ?? []) for (const [lon, lat] of path) if (Number.isFinite(lat) && Number.isFinite(lon)) pts.push([lat, lon]);
  pts.push([home.lat, home.lon]);
  return pts;
}

/**
 * A route booking placed in time: [{ t (ms), lat, lon }] every STEP_S seconds from takeoff, flying the points at `speedKt` ground speed along
 * great circles (taken as straight between the points; the legs are short enough that the difference is well under a mile).
 */
export function routeTrack(points, takeoffMs, speedKt) {
  const out = [];
  const stepNm = (speedKt * STEP_S) / 3600;
  let t = takeoffMs;
  out.push({ t, lat: points[0][0], lon: points[0][1] });
  for (let i = 1; i < points.length; i++) {
    const [la, lo] = points[i - 1];
    const [lb, lob] = points[i];
    const legNm = distanceNm(la, lo, lb, lob);
    const n = Math.max(1, Math.ceil(legNm / stepNm));
    for (let k = 1; k <= n; k++) {
      const f = k / n;
      t += ((legNm / n) / speedKt) * 3600_000;
      out.push({ t, lat: la + (lb - la) * f, lon: lo + (lob - lo) * f });
    }
  }
  return out;
}

/**
 * A booking placed in time, or the reason it can't be: { ok: true, start, end, track? } or { ok: false, reason }.
 * routes: the Debrief's ROUTES. home: { icao, lat, lon }.
 */
export function placeBooking(b, { timeZone, routes, home }) {
  const date = dateOf(b.day);
  if (!date) return { ok: false, reason: 'no date' };
  if (b.kind === 'area') {
    const s = parseClock(b.start);
    const e = parseClock(b.end);
    if (s == null || e == null) return { ok: false, reason: 'start or end time missing' };
    const start = localToUtc(date, s, timeZone);
    let end = localToUtc(date, e, timeZone);
    if (!start || !end) return { ok: false, reason: 'home time zone unknown' };
    if (+end <= +start) end = new Date(+end + 24 * 60 * MINUTE_MS); // an end before the start is the next day, as the waves' landing (V6 line 1442)
    return { ok: true, start: +start, end: +end };
  }
  const tk = parseClock(b.takeoff);
  if (tk == null) return { ok: false, reason: 'takeoff time missing' };
  const route = routes.find((r) => r.name === b.route);
  if (!route) return { ok: false, reason: `route "${b.route}" not in the list` };
  if (!home || !Number.isFinite(home.lat) || !Number.isFinite(home.lon)) return { ok: false, reason: 'home field position unknown' };
  if (!(b.speedKt > 0)) return { ok: false, reason: 'ground speed missing' };
  const start = localToUtc(date, tk, timeZone);
  if (!start) return { ok: false, reason: 'home time zone unknown' };
  const track = routeTrack(routePoints(route, home), +start, b.speedKt);
  return { ok: true, start: +start, end: track[track.length - 1].t, track };
}

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

/** The closest the two tracks come within `bufferMin` of each other in time, away from home: { nm, a, b } or null. */
function closestRoutes(ta, tb, home, bufferMin) {
  const buf = bufferMin * MINUTE_MS;
  let best = null;
  let j0 = 0;
  for (const p of ta) {
    if (distanceNm(home.lat, home.lon, p.lat, p.lon) < HOME_NM) continue;
    while (j0 < tb.length && tb[j0].t < p.t - buf) j0++;
    for (let j = j0; j < tb.length && tb[j].t <= p.t + buf; j++) {
      const q = tb[j];
      if (distanceNm(home.lat, home.lon, q.lat, q.lon) < HOME_NM) continue;
      const nm = distanceNm(p.lat, p.lon, q.lat, q.lon);
      if (!best || nm < best.nm) best = { nm, a: p, b: q };
    }
  }
  return best;
}

/**
 * The log's conflicts. bookings: the store's list. options: { timeZone, routes, home: { icao, lat, lon }, conflictNm, conflictMin, homeNm }.
 * Returns { placed: Map(id -> placed), unplaced: [{ id, reason }], conflicts: [{ key, ids: [a, b], text, at }] }, the conflicts in time order.
 */
export function findConflicts(bookings, { timeZone, routes = [], home, conflictNm = CONFLICT_NM, conflictMin = CONFLICT_MIN } = /** @type {any} */ ({})) {
  const placed = new Map();
  const unplaced = [];
  for (const b of bookings) {
    const p = placeBooking(b, { timeZone, routes, home });
    if (p.ok) placed.set(b.id, p);
    else unplaced.push({ id: b.id, reason: p.reason });
  }
  const conflicts = [];
  const list = bookings.filter((b) => placed.has(b.id));
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      const pa = placed.get(a.id);
      const pb = placed.get(b.id);
      const key = `${a.id}|${b.id}`;
      const names = `${a.member || 'No name'} (${bookingWhat(a)}) and ${b.member || 'No name'} (${bookingWhat(b)})`;
      if (a.kind === 'area' && b.kind === 'area') {
        if (a.area === b.area && a.block === b.block && overlaps(pa, pb)) {
          const from = Math.max(pa.start, pb.start);
          const to = Math.min(pa.end, pb.end);
          conflicts.push({ key, ids: [a.id, b.id], at: from, text: `${names}: both in ${areaWords(a)} from ${clockWords(from, timeZone)} to ${clockWords(to, timeZone)}.` });
        }
      } else if (a.kind === 'route' && b.kind === 'route') {
        const buf = conflictMin * MINUTE_MS;
        if (pa.start > pb.end + buf || pb.start > pa.end + buf) continue;
        const c = closestRoutes(pa.track, pb.track, home, conflictMin);
        if (c && c.nm <= conflictNm) {
          conflicts.push({
            key, ids: [a.id, b.id], at: Math.min(c.a.t, c.b.t),
            text: `${names}: ${c.nm < 0.5 ? 'over the same point' : `${c.nm.toFixed(1)} NM apart`} ${fromHomeWords(home, c.a.lat, c.a.lon)}, ${a.member || 'No name'} there about ${clockWords(c.a.t, timeZone)}, ${b.member || 'No name'} about ${clockWords(c.b.t, timeZone)}.`,
          });
        }
      }
    }
  }
  conflicts.sort((x, y) => x.at - y.at);
  return { placed, unplaced, conflicts };
}

/** "0930L" from a booking's local clock "09:30". */
const localClock = (c) => `${c.replace(':', '')}L`;

/**
 * What the sign-out drop-down shows (signout-view.js). bookings: the store's; mode 'shared' | 'local'; state: the store's state(); day: the day
 * shown; today: home's day; code: the sharing code; plus findConflicts' options. Conflicts are worked out over every booking kept, so one that
 * runs past midnight is still checked, and those touching the day shown are listed. The button shows today's.
 */
export function buildSignoutView({ bookings, mode, state, day, today, code = '', timeZone, routes, home }) {
  const result = findConflicts(bookings, { timeZone, routes, home });
  const byId = new Map(bookings.map((b) => [b.id, b]));
  const touches = (c, d) => c.ids.some((id) => byId.get(id)?.day === d);
  const shown = result.conflicts.filter((c) => touches(c, day));
  const todays = result.conflicts.filter((c) => touches(c, today)).length;
  const inConflict = new Set(shown.flatMap((c) => c.ids));
  const reasons = new Map(result.unplaced.map((u) => [u.id, u.reason]));
  const sortKey = (b) => (b.kind === 'area' ? b.start : b.takeoff) || '99:99';
  const rows = bookings.filter((b) => b.day === day).sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0)).map((b) => {
    const who = b.member || 'No name';
    const p = result.placed.get(b.id);
    let text;
    if (b.kind === 'area') text = `${b.start ? localClock(b.start) : '?'}–${b.end ? localClock(b.end) : '?'} ${areaWords(b)}: ${who}`;
    else text = `Takeoff ${b.takeoff ? localClock(b.takeoff) : '?'} ${b.route} at ${b.speedKt} kt${p ? `, home about ${clockWords(p.end, timeZone).split(' ')[0]}` : ''}: ${who}`;
    if (reasons.has(b.id)) text += ` (not checked: ${reasons.get(b.id)})`;
    return { id: b.id, text, alert: inConflict.has(b.id), title: b.kind === 'area' ? `${BLOCKS[b.block].name} block ${BLOCKS[b.block].floorFt}–${BLOCKS[b.block].ceilingFt} ft ASL (Gen Book p.12)` : 'Home to the route and back at the planned ground speed (an estimate)' };
  });
  const at = state?.at ? clockWords(state.at, timeZone).split(' ')[0] : null;
  let statusWords;
  let statusTone = 'ok';
  if (mode !== 'shared') {
    statusWords = state?.persistent === false ? 'On this computer only, and this browser is not saving: the log goes when the page closes.' : 'On this computer only. Add the unit’s code under Sharing to share it.';
    statusTone = state?.persistent === false ? 'warn' : 'ok';
  } else if (state.status === 'live') statusWords = `Shared with every SOF screen. Updated ${at}.`;
  else if (state.status === 'loading' || state.status === 'idle') statusWords = 'Shared. Loading the log…';
  else {
    statusTone = 'warn';
    const why = state.status === 'wrong-code' ? 'the sign-out code was refused (check it under Sharing)' : state.status === 'not-set-up' ? 'the relay’s sign-out log is not set up yet' : 'the relay is not answering';
    statusWords = `Shared, but ${why}. ${at ? `Showing the copy from ${at}; new bookings may be missing.` : 'No copy yet.'}`;
  }
  return {
    buttonWords: todays > 0 ? `Sign-out ⚠ ${todays}` : 'Sign-out',
    alert: todays > 0,
    statusWords,
    statusTone,
    day,
    code,
    error: state?.error ?? null,
    conflicts: shown.map((c) => ({ key: c.key, text: c.text })),
    rows,
  };
}
