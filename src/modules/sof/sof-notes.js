// SOF notes (SOF-73, the co-author's ruling on the map, a box where the SOF types notes; then "it needs to have all computers see em").
// A small box over the top left of the map, in both the 2D map and the 3D view, that folds to its title line.
// Shared: once the unit's sign-out code is in (Sign-out > Sharing, SOF-74), every SOF screen reads and writes the same notes on the relay
// (relay/notes.js, beside the sign-out log), read again every POLL_MS while the page shows. The last one saved wins. A copy is always kept in the
// module's storage here too, so a relay failure still shows the notes, never an empty box. Without the code the notes stay on this computer.
// It checks nothing and raises no caution.
import { h } from '../../ui-kit/dom.js';

const NOTES_KEY = 'sofNotes';
/** The longest notes kept, characters (an estimate: room for a day's notes; the relay takes the same, relay/notes.js). */
export const MAX_CHARS = 4000;
const SAVE_MS = 1000; // wait this long after the last key before saving (an estimate)
/** How often the shared notes are read while the page shows, ms (the sign-out log's pace, signout-store.js). */
export const POLL_MS = 30_000;
const FETCH_TIMEOUT_MS = 15_000;

/** Reads stored notes: a string, cut to the limit; anything else is dropped, never guessed. */
export function cleanNotes(value) {
  return typeof value === 'string' ? value.slice(0, MAX_CHARS) : '';
}

const zulu = (ms) => `${new Date(ms).toISOString().slice(11, 16).replace(':', '')}Z`;

/** The status line under the box, in words. */
export function notesStatusWords({ shared, status, at }) {
  if (!shared) return 'On this computer only. Add the unit’s code under Sign-out › Sharing to share them.';
  if (status === 'live') return at ? `Shared with every SOF screen. Last saved ${zulu(at)}.` : 'Shared with every SOF screen.';
  if (status === 'loading') return 'Shared. Loading…';
  const why = status === 'wrong-code' ? 'the sign-out code was refused' : status === 'not-set-up' ? 'the relay’s shared notes are not set up yet' : 'the relay is not answering';
  return `Shared, but ${why}. Showing this computer’s copy.`;
}

/**
 * deps: store (the module's storage scope: get(key, fallback), set(key, value)), timers (the scheduler: every(ms, fn) and after(ms, fn), each
 * giving a cancel), relay() the relay's origin or null, code() the unit's sign-out code or '', fetch, hidden() whether the page is hidden.
 * Returns { element, refresh(), dispose() }.
 */
export function createSofNotes({ store, timers, relay = () => null, code = () => '', fetch = null, hidden = () => false }) {
  const text = h('textarea', {
    class: 'sof-notes-text',
    rows: '4',
    maxlength: String(MAX_CHARS),
    'aria-label': 'SOF notes',
    placeholder: 'Notes for the desk',
  });
  text.value = cleanNotes(store.get(NOTES_KEY, ''));
  const statusLine = h('p', { class: 'sof-notes-status' });
  const summary = h('summary', { class: 'sof-notes-summary' }, 'SOF notes');
  const element = h('details', { class: 'sof-notes', open: true }, summary, text, statusLine);

  const sharedOn = () => Boolean(fetch && relay() && code());
  let status = 'idle'; // 'idle' | 'loading' | 'live' | 'failed' | 'wrong-code' | 'not-set-up'
  let at = null; // when the shared notes were last saved (the relay's time)
  let dirty = false; // typed here and not yet saved to the relay
  let cancelSave = null;
  let busy = false;
  let disposed = false;

  const show = () => {
    const words = notesStatusWords({ shared: sharedOn(), status, at });
    if (statusLine.textContent !== words) statusLine.textContent = words;
    statusLine.classList.toggle('is-warn', sharedOn() && !['live', 'loading', 'idle'].includes(status));
  };
  const statusOf = (res) => (res.status === 403 ? 'wrong-code' : res.status === 503 ? 'not-set-up' : 'failed');

  async function ask(method, body) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS) : null;
    try {
      return await fetch(`${relay()}/notes`, {
        method,
        headers: { 'x-signout-code': code(), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl?.signal,
        cache: 'no-store',
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Puts the relay's notes in the box, unless something typed here is still waiting to be saved; keeps the caret where it was. */
  function apply(remote) {
    if (dirty || remote === text.value) return;
    const focused = text.ownerDocument?.activeElement === text;
    const { selectionStart, selectionEnd } = text;
    text.value = remote;
    if (focused) text.setSelectionRange(Math.min(selectionStart, remote.length), Math.min(selectionEnd, remote.length));
    store.set(NOTES_KEY, remote);
  }

  async function refresh() {
    show();
    if (!sharedOn() || busy || disposed) return;
    if (dirty && !cancelSave) return save(); // a save that failed: try it again before reading
    busy = true;
    if (status !== 'live') status = 'loading';
    show();
    try {
      const res = await ask('GET');
      if (!res.ok) status = statusOf(res);
      else {
        const data = await res.json();
        at = Number.isFinite(data?.at) ? data.at : null;
        status = 'live';
        // Nothing has ever been saved on the relay: this computer's notes start the shared copy, never wiped by its empty one.
        if (at === null && text.value) await save();
        else apply(cleanNotes(data?.text));
      }
    } catch {
      status = 'failed';
    } finally {
      busy = false;
      if (!disposed) show();
    }
  }

  async function save() {
    cancelSave = null;
    const value = cleanNotes(text.value);
    store.set(NOTES_KEY, value);
    if (!sharedOn()) {
      dirty = false;
      return;
    }
    try {
      const res = await ask('PUT', { text: value });
      if (!res.ok) status = statusOf(res);
      else {
        const data = await res.json();
        at = Number.isFinite(data?.at) ? data.at : at;
        status = 'live';
        if (text.value === value) dirty = false; // more typed while it went: that goes in the next save
      }
    } catch {
      status = 'failed';
    }
    if (!disposed) show();
  }

  text.addEventListener('input', () => {
    dirty = true;
    cancelSave?.();
    cancelSave = timers.after(SAVE_MS, save);
  });
  text.addEventListener('blur', () => {
    if (cancelSave) {
      cancelSave();
      save();
    }
  });
  // Keys typed in the box are for the box, not the map's camera or shortcuts.
  text.addEventListener('keydown', (event) => event.stopPropagation());

  const stopPoll = timers.every(POLL_MS, () => {
    if (!hidden()) refresh();
  });
  Promise.resolve().then(refresh);

  return {
    element,
    refresh,
    dispose() {
      disposed = true;
      stopPoll?.();
      if (cancelSave) {
        cancelSave();
        store.set(NOTES_KEY, cleanNotes(text.value)); // kept here; the relay gets it next time
      }
    },
  };
}
