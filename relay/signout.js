// The SOF's shared airspace sign-out log (the design notes, "Airspace sign-out log"; SOF-74, 
// the co-author's ruling). Every member's SOF screen reads and writes the same list of bookings here:
//
//   GET    /signout                 x-signout-code: <code>   { bookings: [...] }, the last KEEP_DAYS days and everything ahead
//   POST   /signout                 x-signout-code: <code>   adds one booking (a JSON object, at most MAX_BODY_BYTES); answers { booking }
//   DELETE /signout?id=<id>         x-signout-code: <code>   takes one booking off
//
// The code is the unit's shared sign-out code, kept as the Worker secret SIGNOUT_CODE (never in the repository); without it the answer is
// 403, and with no code or no database set up on the Worker it is 503 "not set up". The bookings are kept in a Cloudflare D1 database bound
// as SIGNOUT_DB (relay/README.md, "/signout"). Each booking is checked and rebuilt here: anything else in it is dropped, odd text is cleaned,
// and a booking that does not pass is refused, never guessed. The same allowed origins as every other answer (lib.js, never "allow all").
// Nothing about who asked is logged.
//
// The store is passed in (worker.js gives it D1), so the tests can give it a plain in-memory one.
import { allowedOrigins, reply, readCapped } from './lib.js';

/** Bookings older than this many days are dropped (an estimate for a useful history; the SOF keeps the same, signout-store.js KEEP_DAYS). */
export const KEEP_DAYS = 60;
/** The largest booking taken, in bytes (one is about 250 bytes). */
export const MAX_BODY_BYTES = 2048;
/** The most bookings kept; a new one past this is refused. */
export const MAX_BOOKINGS = 2000;

const METHODS = 'GET, POST, DELETE, OPTIONS';
const AREAS = ['WALRUS', 'SABLE', 'EAGLE'];
const BLOCKS = ['LOW', 'MID', 'HIGH'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID = /^s[0-9a-f]{16}$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, max) : '');
const clock = (v) => (typeof v === 'string' && CLOCK.test(v) ? v : '');

/** A booking as sent, checked and rebuilt with a new id and time, or null. */
export function checkBooking(raw, { id, made }) {
  if (!isObject(raw) || typeof raw.day !== 'string' || !DAY.test(raw.day)) return null;
  const base = { id, day: raw.day, member: text(raw.member, 24), note: text(raw.note, 60), made };
  if (raw.kind === 'area') {
    if (!AREAS.includes(raw.area) || !BLOCKS.includes(raw.block)) return null;
    const start = clock(raw.start);
    const end = clock(raw.end);
    if (!start || !end) return null;
    return { ...base, kind: 'area', area: raw.area, block: raw.block, start, end };
  }
  if (raw.kind === 'route') {
    const route = text(raw.route, 60);
    const takeoff = clock(raw.takeoff);
    const speedKt = Number(raw.speedKt);
    if (!route || !takeoff || !Number.isFinite(speedKt) || speedKt < 60 || speedKt > 400) return null;
    return { ...base, kind: 'route', route, takeoff, speedKt: Math.round(speedKt) };
  }
  return null;
}

async function sha256(textIn) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(textIn)));
}

/** Whether the code sent is the Worker's, compared by hash so the time taken says nothing about it. */
export async function codeMatches(sent, secret) {
  if (typeof sent !== 'string' || !sent || sent.length > 200) return false;
  const [a, b] = await Promise.all([sha256(sent), sha256(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const randomId = () => `s${[...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
const dayBefore = (now, days) => new Date(now - days * 86_400_000).toISOString().slice(0, 10);

/**
 * Builds the handler. `openStore(env)` gives the store for one request, or null when it isn't set up: { list(fromDay) -> bookings,
 * count() -> n, add(booking), remove(id) -> true if there was one, prune(beforeDay) }. `now` is the clock in ms.
 * Returns async (request, env) => Response. Never throws.
 * @param {{ openStore: (env: any) => any, now?: () => number }} deps
 */
export function createSignoutHandler({ openStore, now = Date.now }) {
  return async function handle(request, env = {}) {
    try {
      const sent = request.headers.get('origin');
      const origin = sent === null ? null : allowedOrigins(env).includes(sent) ? sent : undefined;
      if (origin === undefined) return reply(403, { error: 'origin not allowed' });
      if (request.method === 'OPTIONS') {
        return reply(204, null, {
          origin,
          extra: origin ? { 'access-control-allow-methods': METHODS, 'access-control-allow-headers': 'content-type, x-signout-code', 'access-control-max-age': '86400' } : {},
        });
      }
      if (!['GET', 'POST', 'DELETE'].includes(request.method)) return reply(405, { error: 'GET, POST or DELETE only' }, { origin, extra: { allow: METHODS } });
      const url = new URL(request.url);
      if (url.pathname !== '/signout') return reply(404, { error: 'not found' }, { origin });

      const store = typeof env.SIGNOUT_CODE === 'string' && env.SIGNOUT_CODE ? openStore(env) : null;
      if (!store) return reply(503, { error: 'the sign-out log is not set up on the relay' }, { origin });
      if (!(await codeMatches(request.headers.get('x-signout-code'), env.SIGNOUT_CODE))) return reply(403, { error: 'wrong sign-out code' }, { origin });

      const keepFrom = dayBefore(now(), KEEP_DAYS);
      if (request.method === 'GET') {
        if ([...url.searchParams.keys()].length) return reply(400, { error: 'nothing goes after /signout' }, { origin });
        return reply(200, { bookings: await store.list(keepFrom) }, { origin });
      }
      if (request.method === 'DELETE') {
        const keys = [...url.searchParams.keys()];
        const id = url.searchParams.get('id');
        if (keys.length !== 1 || keys[0] !== 'id' || !ID.test(id ?? '')) return reply(400, { error: 'id must be a booking id, and nothing else in the address' }, { origin });
        return (await store.remove(id)) ? reply(204, null, { origin }) : reply(404, { error: 'no such booking' }, { origin });
      }
      // POST: one booking.
      if ([...url.searchParams.keys()].length) return reply(400, { error: 'nothing goes after /signout' }, { origin });
      let raw;
      try {
        raw = JSON.parse(await readCapped(request, MAX_BODY_BYTES));
      } catch {
        return reply(400, { error: `body must be a JSON object of at most ${MAX_BODY_BYTES} bytes` }, { origin });
      }
      const booking = checkBooking(raw, { id: randomId(), made: now() });
      if (!booking) return reply(400, { error: 'that booking is missing an area and block with start and end times, or a route with a takeoff time and speed' }, { origin });
      if (booking.day < keepFrom) return reply(400, { error: 'that day is too long ago' }, { origin });
      await store.prune(keepFrom);
      if ((await store.count()) >= MAX_BOOKINGS) return reply(507, { error: 'the sign-out log is full' }, { origin });
      await store.add(booking);
      return reply(201, { booking }, { origin });
    } catch {
      return reply(500, { error: 'relay error' });
    }
  };
}

let tableReady = false;

/** The store on a Cloudflare D1 database bound as SIGNOUT_DB: one row per booking, its fields as JSON. Null when there is no binding. */
export function d1SignoutStore(env) {
  const db = env?.SIGNOUT_DB;
  if (!db || typeof db.prepare !== 'function') return null;
  const ready = async () => {
    if (tableReady) return;
    await db.prepare('CREATE TABLE IF NOT EXISTS bookings (id TEXT PRIMARY KEY, day TEXT NOT NULL, data TEXT NOT NULL)').run();
    tableReady = true;
  };
  return {
    async list(fromDay) {
      await ready();
      const { results } = await db.prepare('SELECT data FROM bookings WHERE day >= ?1 ORDER BY day, id').bind(fromDay).all();
      return (results ?? []).map((r) => JSON.parse(r.data));
    },
    async count() {
      await ready();
      const row = await db.prepare('SELECT COUNT(*) AS n FROM bookings').first();
      return Number(row?.n ?? 0);
    },
    async add(b) {
      await ready();
      await db.prepare('INSERT INTO bookings (id, day, data) VALUES (?1, ?2, ?3)').bind(b.id, b.day, JSON.stringify(b)).run();
    },
    async remove(id) {
      await ready();
      const res = await db.prepare('DELETE FROM bookings WHERE id = ?1').bind(id).run();
      return (res?.meta?.changes ?? 0) > 0;
    },
    async prune(beforeDay) {
      await ready();
      await db.prepare('DELETE FROM bookings WHERE day < ?1').bind(beforeDay).run();
    },
  };
}

/** A store kept in memory, the same shape as the D1 one (for tests and a local stand-in). */
export function createMemorySignoutStore() {
  const rows = new Map();
  return {
    async list(fromDay) {
      return [...rows.values()].filter((b) => b.day >= fromDay).sort((a, b) => (a.day === b.day ? (a.id < b.id ? -1 : 1) : a.day < b.day ? -1 : 1)).map((b) => ({ ...b }));
    },
    async count() {
      return rows.size;
    },
    async add(b) {
      rows.set(b.id, { ...b });
    },
    async remove(id) {
      return rows.delete(id);
    },
    async prune(beforeDay) {
      for (const [id, b] of rows) if (b.day < beforeDay) rows.delete(id);
    },
  };
}
