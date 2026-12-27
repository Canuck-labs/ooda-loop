// The SOF's shared notes (the design notes, "SOF notes"; SOF-73, the co-author's ruling). One block of
// text that every member's SOF screen reads and writes, kept beside the sign-out log: the same unit code (the SIGNOUT_CODE secret) and the
// same D1 database (SIGNOUT_DB), in its own table.
//
//   GET  /notes   x-signout-code: <code>   { text, at }   (at: when it was last saved, ms, or null when nothing is saved yet)
//   PUT  /notes   x-signout-code: <code>   { text }       answers { text, at }; the last one saved wins
//
// The text is cleaned (control characters but new lines and tabs, and the bidirectional overrides, go) and cut to MAX_CHARS. Wrong code: 403;
// no code or no database: 503. The same allowed origins as every other answer (lib.js, never "allow all"). Nothing about who asked is logged.
import { allowedOrigins, reply, readCapped } from './lib.js';
import { codeMatches } from './signout.js';

/** The longest notes kept, characters (the SOF's box takes the same, sof-notes.js). */
export const MAX_CHARS = 4000;
/** The largest body taken, bytes (4,000 characters of UTF-8 and the JSON round them). */
export const MAX_BODY_BYTES = 17_000;

const METHODS = 'GET, PUT, OPTIONS';

/** The notes as sent, cleaned, or null when the body is not { text: string }. */
export function cleanNotesText(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.text !== 'string') return null;
  return raw.text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, '').slice(0, MAX_CHARS);
}

/**
 * Builds the handler. `openStore(env)` gives the store for one request, or null when it isn't set up: { get() -> { text, at } | null, put(text, at) }.
 * Returns async (request, env) => Response. Never throws.
 * @param {{ openStore: (env: any) => any, now?: () => number }} deps
 */
export function createNotesHandler({ openStore, now = Date.now }) {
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
      if (!['GET', 'PUT'].includes(request.method)) return reply(405, { error: 'GET or PUT only' }, { origin, extra: { allow: METHODS } });
      const url = new URL(request.url);
      if (url.pathname !== '/notes') return reply(404, { error: 'not found' }, { origin });
      if ([...url.searchParams.keys()].length) return reply(400, { error: 'nothing goes after /notes' }, { origin });

      const store = typeof env.SIGNOUT_CODE === 'string' && env.SIGNOUT_CODE ? openStore(env) : null;
      if (!store) return reply(503, { error: 'the shared notes are not set up on the relay' }, { origin });
      if (!(await codeMatches(request.headers.get('x-signout-code'), env.SIGNOUT_CODE))) return reply(403, { error: 'wrong sign-out code' }, { origin });

      if (request.method === 'GET') {
        const saved = await store.get();
        return reply(200, { text: saved?.text ?? '', at: saved?.at ?? null }, { origin });
      }
      let raw;
      try {
        raw = JSON.parse(await readCapped(request, MAX_BODY_BYTES));
      } catch {
        return reply(400, { error: `body must be a JSON object of at most ${MAX_BODY_BYTES} bytes` }, { origin });
      }
      const text = cleanNotesText(raw);
      if (text === null) return reply(400, { error: 'the body must be { "text": "..." }' }, { origin });
      const at = now();
      await store.put(text, at);
      return reply(200, { text, at }, { origin });
    } catch {
      return reply(500, { error: 'relay error' });
    }
  };
}

let tableReady = false;

/** The store on the sign-out log's D1 database (SIGNOUT_DB): one row. Null when there is no binding. */
export function d1NotesStore(env) {
  const db = env?.SIGNOUT_DB;
  if (!db || typeof db.prepare !== 'function') return null;
  const ready = async () => {
    if (tableReady) return;
    await db.prepare('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, text TEXT NOT NULL, at INTEGER NOT NULL)').run();
    tableReady = true;
  };
  return {
    async get() {
      await ready();
      const row = await db.prepare("SELECT text, at FROM notes WHERE id = 'desk'").first();
      return row ? { text: String(row.text), at: Number(row.at) } : null;
    },
    async put(text, at) {
      await ready();
      await db.prepare("INSERT INTO notes (id, text, at) VALUES ('desk', ?1, ?2) ON CONFLICT(id) DO UPDATE SET text = ?1, at = ?2").bind(text, at).run();
    },
  };
}

/** A store kept in memory, the same shape as the D1 one (for tests and a local stand-in). */
export function createMemoryNotesStore() {
  let saved = null;
  return {
    async get() {
      return saved ? { ...saved } : null;
    },
    async put(text, at) {
      saved = { text, at };
    },
  };
}
