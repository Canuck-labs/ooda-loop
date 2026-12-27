// Where the airspace sign-out log is kept (SPEC-sof, "Airspace sign-out log", SOF-74, the co-author's ruling): in the SOF's own storage on this
// computer, so it is still there after the page or the browser is closed ("persistent", the co-author). Pure reducers and a small store round them, as
// plan-store.js. What is read back is checked: anything wrong is dropped, never guessed. Bookings older than KEEP_DAYS are dropped when the log
// is read, and the log holds at most MAX_BOOKINGS.
import { AREAS, BLOCKS, DEFAULT_ROUTE_KT } from './signout-model.js';
import { parseClock } from './waves.js';

/** Where the log is kept, in the module's storage scope. */
export const SIGNOUT_KEY = 'signout';
const VERSION = 1;
/** How long a booking is kept, days (an estimate for a useful history). */
export const KEEP_DAYS = 60;
/** The most bookings kept. */
export const MAX_BOOKINGS = 500;
const MAX_NAME = 24;
const MAX_NOTE = 60;
const ID = /^(b\d{1,6}|s[0-9a-f]{16})$/; // b: made on this computer; s: made by the shared relay (relay/signout.js)
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const emptyLog = () => ({ version: VERSION, next: 1, bookings: [] });

// Control characters and the bidirectional overrides and isolates go, as plan-store.js: names are drawn as plain text.
const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, max) : '');
const clock = (v) => (parseClock(v) == null ? '' : v);
const speed = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 60 && n <= 400 ? Math.round(n) : DEFAULT_ROUTE_KT;
};

/** One booking checked, or null. */
export function cleanBooking(raw) {
  if (!raw || typeof raw !== 'object' || !ID.test(raw.id) || !DAY.test(raw.day)) return null;
  const base = { id: raw.id, day: raw.day, member: clean(raw.member, MAX_NAME), note: clean(raw.note, MAX_NOTE), made: Number.isFinite(raw.made) ? raw.made : 0 };
  if (raw.kind === 'area') {
    if (!AREAS.includes(raw.area) || !(raw.block in BLOCKS)) return null;
    return { ...base, kind: 'area', area: raw.area, block: raw.block, start: clock(raw.start), end: clock(raw.end) };
  }
  if (raw.kind === 'route') {
    const route = clean(raw.route, 60);
    if (!route) return null;
    return { ...base, kind: 'route', route, takeoff: clock(raw.takeoff), speedKt: speed(raw.speedKt) };
  }
  return null;
}

/** A stored log checked; bookings older than KEEP_DAYS before `today` ("YYYY-MM-DD") dropped. */
export function cleanLog(raw, today = null) {
  if (!raw || typeof raw !== 'object' || raw.version !== VERSION || !Array.isArray(raw.bookings)) return emptyLog();
  const oldest = today && DAY.test(today) ? new Date(Date.parse(`${today}T00:00:00Z`) - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10) : null;
  const seen = new Set();
  const bookings = [];
  for (const r of raw.bookings) {
    const b = cleanBooking(r);
    if (!b || seen.has(b.id) || (oldest && b.day < oldest)) continue;
    seen.add(b.id);
    bookings.push(b);
  }
  const top = bookings.reduce((m, b) => Math.max(m, Number(b.id.slice(1))), 0);
  const next = Number.isInteger(raw.next) && raw.next > top ? raw.next : top + 1;
  return { version: VERSION, next: next > 999_999 ? 1 : next, bookings: bookings.slice(-MAX_BOOKINGS) };
}

/** The log with one more booking (checked; the same log when it doesn't pass). */
export function addBooking(log, fields, made = 0) {
  const b = cleanBooking({ ...fields, id: `b${log.next}`, made });
  if (!b) return log;
  return { ...log, next: log.next + 1, bookings: [...log.bookings, b].slice(-MAX_BOOKINGS) };
}

/** The log without booking `id`. */
export const removeBooking = (log, id) => ({ ...log, bookings: log.bookings.filter((b) => b.id !== id) });

/** Where the shared mode's code and its last good copy of the shared log are kept. */
export const SIGNOUT_CODE_KEY = 'signout-code';
export const SIGNOUT_SHARED_KEY = 'signout-shared';
/** How often the shared log is read while the SOF is open and showing, ms (often enough to see a new booking within a minute). */
export const POLL_MS = 30_000;
const FETCH_TIMEOUT_MS = 15_000;

/**
 * The log. Two modes (SOF-74, the co-author's ruling):
 * - shared, when the relay address and the unit's sign-out code are both there: every member's SOF reads and writes the same list on the relay
 *   (relay/signout.js), read again every POLL_MS while the page shows. The last good copy is kept here too, so a relay failure still shows the
 *   bookings, with their age, and never an empty log.
 * - this computer only, with no code: the bookings are kept in this browser, as before.
 * deps: store (the module's storage scope), today() home's day "YYYY-MM-DD" or null, now(), fetch, timers (every(ms, fn) -> stop), relay() the
 * relay's origin or null, hidden() whether the page is hidden, onChange().
 * Returns { get, add, remove, mode, state, code, setCode, refresh, stop }.
 */
export function createSignoutStore({ store, today, now, fetch = null, timers = null, relay = () => null, hidden = () => false, onChange = () => {} }) {
  let local = cleanLog(store.get(SIGNOUT_KEY, null), today());
  const cached = store.get(SIGNOUT_SHARED_KEY, null);
  let shared = { bookings: cleanLog({ version: VERSION, bookings: cached?.bookings ?? [] }, today()).bookings, at: Number.isFinite(cached?.at) ? cached.at : null };
  let code = typeof store.get(SIGNOUT_CODE_KEY, '') === 'string' ? store.get(SIGNOUT_CODE_KEY, '') : '';
  let status = 'idle'; // 'idle' | 'loading' | 'live' | 'failed' | 'wrong-code' | 'not-set-up'
  let busy = false;
  let error = null;
  const sharedOn = () => Boolean(code && relay() && fetch);

  const changed = () => onChange();
  const keepLocal = (next) => {
    if (next === local) return;
    local = next;
    store.set(SIGNOUT_KEY, local);
    changed();
  };

  async function ask(method, query = '', body = undefined) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS) : null;
    try {
      const res = await fetch(`${relay()}/signout${query}`, {
        method,
        headers: { 'x-signout-code': code, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl?.signal,
        cache: 'no-store',
      });
      return res;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const statusOf = (res) => (res.status === 403 ? 'wrong-code' : res.status === 503 ? 'not-set-up' : 'failed');

  async function refresh() {
    if (!sharedOn() || busy) return;
    busy = true;
    if (status !== 'live') status = 'loading';
    changed();
    try {
      const res = await ask('GET');
      if (!res.ok) {
        status = statusOf(res);
      } else {
        const data = await res.json();
        const list = Array.isArray(data?.bookings) ? data.bookings : [];
        shared = { bookings: cleanLog({ version: VERSION, bookings: list }, today()).bookings, at: +now() };
        store.set(SIGNOUT_SHARED_KEY, shared);
        status = 'live';
        error = null;
      }
    } catch {
      status = 'failed';
    } finally {
      busy = false;
      changed();
    }
  }

  const stopPoll = timers?.every?.(POLL_MS, () => {
    if (!hidden()) refresh();
  });
  if (sharedOn()) Promise.resolve().then(refresh); // after the screen is built, as its first render reads this store

  return {
    /** The bookings now in use: the shared list in shared mode, else this computer's. */
    get: () => (sharedOn() ? shared.bookings : local.bookings),
    mode: () => (sharedOn() ? 'shared' : 'local'),
    /** { status, at (the shared copy's time), error (the last refused change, in words), persistent } */
    state: () => ({ status: sharedOn() ? status : 'idle', at: shared.at, error, persistent: store.persistent !== false }),
    code: () => code,
    setCode(next) {
      code = typeof next === 'string' ? next.trim().slice(0, 200) : '';
      store.set(SIGNOUT_CODE_KEY, code);
      status = 'idle';
      changed();
      refresh();
    },
    refresh,
    /** Adds a booking; in shared mode it goes to the relay and the list is read again. Resolves true when it was kept. */
    async add(fields) {
      if (!sharedOn()) {
        const before = local;
        keepLocal(addBooking(local, fields, +now()));
        return local !== before;
      }
      try {
        const res = await ask('POST', '', fields);
        if (!res.ok) {
          const words = await res.json().then((d) => d?.error, () => null);
          error = `Not booked: ${typeof words === 'string' ? words.slice(0, 160) : `the relay answered ${res.status}`}.`;
          if (res.status === 403 || res.status === 503) status = statusOf(res);
          changed();
          return false;
        }
        error = null;
        await refresh();
        return true;
      } catch {
        error = 'Not booked: the relay could not be reached. Try again.';
        changed();
        return false;
      }
    },
    async remove(id) {
      if (!sharedOn()) {
        keepLocal(removeBooking(local, id));
        return true;
      }
      try {
        const res = await ask('DELETE', `?id=${encodeURIComponent(id)}`);
        if (!res.ok && res.status !== 404) {
          error = `Not removed: the relay answered ${res.status}.`;
          changed();
          return false;
        }
        error = null;
        await refresh();
        return true;
      } catch {
        error = 'Not removed: the relay could not be reached. Try again.';
        changed();
        return false;
      }
    },
    stop: () => stopPoll?.(),
  };
}
