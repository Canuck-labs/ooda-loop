// Saved Grob designs, and the Harvard's (TR-213, kept apart under their own key: HARVARD_DESIGNS): a named list kept in this browser, Reset to the starting design, and a design turned into a file's
// text and read back (TR-177; grob-pattern-plan.md "Designs are kept"; map ticket 27). The Grob editor's box (grob-editor.js,
// map ticket 29) calls it.
//
// A design is ticket 06's definition (astra-design.js). Every design that comes from storage or a file is untrusted: it is
// parsed with JSON.parse only, cut down to the definition's known keys and their `value`s (numbers and short strings),
// then checked with checkAstraDesign. A design with any number outside its range or name, or one the builder cannot fly,
// is refused with a message that says which input and why. Nothing here throws: every call returns { ok, message?, ... }.
// An input a design does not carry at all (for example a file saved before a later version added it) is not a reason to
// refuse it (the owner, TR-189, map ticket 30): it takes the starting design's value and is named in `fromStart`, so the
// editor can mark it "from the starting design". So does a choice the definition no longer offers (its `retired` names,
// such as the go-around's "straight-ahead-then-circuit-downwind", retired by TR-186 (18); TR-189's note, 30 Oct 2026); a
// name that never existed is still refused. A design with none of the Grob's inputs is not a Grob design and is
// refused. A saved entry that no longer passes the check is kept as it was, never erased by a later save or delete, and
// is listed by unreadable() with its reason. A file without the `format`/`version` tag is accepted on purpose; a wrong
// tag is refused.
//
// Storage uses the app's safe store (src/storage/store.js): keys are `ooda:v1:traffic:astra-designs`. If the browser
// blocks or fills its storage the list is kept for the visit only (`persistent` is false) and nothing is thrown. Sizes
// are capped (below) so a hostile file or damaged storage cannot grow without limit.
import { createStore, browserStorage } from '../../storage/store.js';
import { ASTRA_START_DESIGN, checkAstraDesign } from './astra-design.js';
import { HARVARD_START_DESIGN, checkHarvardDesign } from './harvard-design.js';

export const MAX_DESIGNS = 50; // saved designs in the list (engineering choice)
export const MAX_NAME_CHARS = 60;
export const MAX_FILE_CHARS = 100000; // a design file is about 3 kB; this is generous
const MAX_STRING_CHARS = 60; // a named choice such as 'ct156-headwind'
const VERSION = 1;

/**
 * Which aircraft's designs: the starting design and its checker, the file's `format` tag, the storage key and the noun the
 * messages use. The Grob's (GROB_DESIGNS) is the default everywhere, so its list, files and messages are as before; the
 * Harvard's (HARVARD_DESIGNS; harvard-design.js, TR-213) is kept apart under its own key and format.
 */
export const GROB_DESIGNS = Object.freeze({ start: ASTRA_START_DESIGN, check: checkAstraDesign, format: 'astra-design', key: 'astra-designs', noun: 'Grob' });
export const HARVARD_DESIGNS = Object.freeze({ start: HARVARD_START_DESIGN, check: checkHarvardDesign, format: 'harvard-design', key: 'harvard-designs', noun: 'Harvard' });

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (message) => ({ ok: false, message });

/** A name safe to show and keep: control and text-direction characters removed, spaces tidied, cut to MAX_NAME_CHARS
 * characters (whole characters, never half an emoji). '' if nothing is left. The editor shows names as text only. */
export function cleanName(name) {
  const tidy = String(name ?? '').replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(tidy).slice(0, MAX_NAME_CHARS).join('').trim();
}

/** The checker's flag for a value it replaced, turned into a reason for refusing a design: without its "the starting
 * design's ... is flown" tail, and saying "is not a number" when a number came as text. */
function refusalReason(flag) {
  const text = String(flag).replace(/; the starting design's .*? is flown\.$/, '.');
  // The range may hold a decimal ("0.2 to 2 NM"), so the match runs to the end of the sentence, not to the first full stop.
  return text.replace(/: "(-?\d[\d.,]*)" is outside .*\.$/, ': "$1" is not a number.');
}

/**
 * Keeps only the definition's known keys, each as { value } with a finite number or a short string; anything else is
 * dropped. `absent` lists the inputs the design does not carry at all (no such key: one present but unusable is not
 * absent, so the check still refuses it) or carries as a choice the definition no longer offers (its `retired` names,
 * TR-189's note), both taken from the starting design; `any` is how many of the definition's inputs it names.
 */
function pickKnown(raw, kind = GROB_DESIGNS) {
  const out = { inputs: {}, marks: {}, absent: [], any: 0 };
  for (const section of ['inputs', 'marks']) {
    const given = isPlain(raw) && isPlain(raw[section]) ? raw[section] : {};
    for (const key of Object.keys(kind.start[section])) {
      if (!Object.prototype.hasOwnProperty.call(given, key)) {
        if (section === 'inputs') out.absent.push(key);
        continue;
      }
      if (section === 'inputs') out.any++;
      const entry = given[key];
      const v = isPlain(entry) ? entry.value : undefined;
      if (section === 'inputs' && kind.start[section][key].retired?.includes(v)) { out.absent.push(key); continue; }
      if ((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= MAX_STRING_CHARS)) out[section][key] = { value: v };
    }
  }
  return out;
}

/** The starting design's labels, units and sources with the checked values put in: what the editor shows. A fresh copy. */
function fullDesign(name, values, marks, kind = GROB_DESIGNS) {
  const copy = JSON.parse(JSON.stringify(kind.start));
  copy.name = name;
  for (const k of Object.keys(copy.inputs)) copy.inputs[k].value = values[k];
  for (const k of Object.keys(copy.marks)) copy.marks[k].value = marks[k];
  return copy;
}

/**
 * Cuts down and checks an untrusted design. Returns { ok: true, design, check, fromStart } (design a full copy, check the
 * checker's result, fromStart the keys of the inputs it did not carry and took from the starting design, TR-189) or
 * { ok: false, message } naming each input that is out of range or not built, and why, or saying it is not a Grob design.
 */
export function vetDesign(raw, fallbackName = 'Saved design', kind = GROB_DESIGNS) {
  try {
    if (!isPlain(raw)) return fail(`That is not a ${kind.noun} design.`);
    const name = cleanName(raw.name) || cleanName(fallbackName) || 'Saved design';
    const known = pickKnown(raw, kind);
    if (!known.any) return fail(`That is not a ${kind.noun} design: it has none of the ${kind.noun}'s inputs.`);
    // An input the design does not carry, or carries as a retired choice, takes the starting design's value (TR-189 and
    // its note); the checker then sees a full design.
    for (const key of known.absent) known.inputs[key] = { value: kind.start.inputs[key].value };
    const check = kind.check(known);
    const reasons = check.flagged.map(refusalReason);
    if (check.problem) reasons.push(check.problem);
    if (reasons.length) return fail(`The design "${name}" was refused: ${reasons.join(' ')}`);
    return { ok: true, design: fullDesign(name, check.values, check.marks, kind), check, fromStart: known.absent };
  } catch {
    return fail('That design could not be read.');
  }
}

/** A design as a file's text (JSON): its name and each input's and mark's value only. Returns { ok, text } or { ok: false, message }. */
export function designToText(design, kind = GROB_DESIGNS) {
  try {
    const v = vetDesign(design, isPlain(design) ? design.name : undefined, kind);
    if (!v.ok) return v;
    const section = (s) => Object.fromEntries(Object.keys(kind.start[s]).map((k) => [k, { value: v.design[s][k].value }]));
    const text = JSON.stringify({ format: kind.format, version: VERSION, name: v.design.name, inputs: section('inputs'), marks: section('marks') }, null, 2);
    return { ok: true, text, name: v.design.name };
  } catch {
    return fail('That design could not be read.');
  }
}

/** Reads a design back from a file's text: JSON.parse only, size capped, then vetted. Returns { ok, design, check, fromStart } or { ok: false, message }. */
export function designFromText(text, fallbackName = 'Opened design', kind = GROB_DESIGNS) {
  if (typeof text !== 'string') return fail('That file is not text.');
  if (text.length > MAX_FILE_CHARS) return fail(`That file is too big to be a ${kind.noun} design.`);
  let raw;
  try { raw = JSON.parse(text); } catch { return fail(`That file is not a ${kind.noun} design (it is not valid JSON).`); }
  if (isPlain(raw) && raw.format !== undefined && raw.format !== kind.format) return fail(`That file is not a ${kind.noun} design (wrong format).`);
  if (isPlain(raw) && raw.version !== undefined && raw.version !== VERSION) return fail(`That ${kind.noun} design file is from a version this tool does not know.`);
  return vetDesign(raw, fallbackName, kind);
}

/**
 * The saved-designs list over a storage `source` (a browser-storage-like object or a function returning one; default the
 * browser's). Functions: names(), save(name, design), load(name), remove(name), reset(), persistent.
 */
export function createAstraDesigns(source = browserStorage, kind = GROB_DESIGNS) {
  let scope = null;
  try { scope = createStore(source).scope('traffic'); } catch { scope = null; }
  let fallback = []; // the list for this visit if the store itself cannot be used

  // The stored list exactly as kept (raw entries, damaged ones included), capped.
  function readStored() {
    try {
      const stored = scope ? scope.get(kind.key, []) : fallback;
      return Array.isArray(stored) ? stored.slice(0, MAX_DESIGNS) : [];
    } catch { return []; }
  }
  // Each stored entry with its name and whether it still passes the check; the first of a repeated name wins.
  function readAll() {
    const seen = new Set();
    return readStored().map((item) => {
      const v = vetDesign(item, undefined, kind);
      const name = v.ok ? v.design.name : cleanName(isPlain(item) ? item.name : '') || '(no name)';
      const first = !seen.has(name);
      seen.add(name);
      return { name, item, ok: v.ok && first, reason: v.ok ? (first ? null : 'a second design with this name') : v.message };
    });
  }
  // Writes the list; returns whether it reached the browser's storage (false: kept for this visit only).
  function writeAll(list) {
    try {
      if (!scope) { fallback = list; return false; }
      return scope.set(kind.key, list) !== false && !!scope.persistent;
    } catch { return false; }
  }
  const startValues = (section) => Object.fromEntries(Object.entries(kind.start[section]).map(([k, d]) => [k, d.value]));

  return {
    /** True while new saves reach the browser; false when storage is blocked or full (the list then lasts this visit). */
    get persistent() { try { return !!scope?.persistent; } catch { return false; } },
    /** The names of the saved designs that can be opened, in the order saved. */
    names() { return readAll().filter((d) => d.ok).map((d) => d.name); },
    /** Saved entries that can no longer be opened, each with its reason; kept as they are, never erased by save or remove. */
    unreadable() { return readAll().filter((d) => !d.ok).map((d) => ({ name: d.name, reason: d.reason })); },
    /** Saves `design` under `name` (replacing one of that name). Returns { ok, name, persisted } or { ok: false, message }. */
    save(name, design) {
      try {
        const clean = cleanName(name);
        if (!clean) return fail('Give the design a name to save it.');
        const v = vetDesign(isPlain(design) ? { ...design, name: clean } : null, clean, kind);
        if (!v.ok) return v;
        const known = pickKnown(v.design, kind);
        const entry = { name: clean, inputs: known.inputs, marks: known.marks };
        const stored = readStored();
        const at = stored.findIndex((item) => isPlain(item) && cleanName(item.name) === clean);
        if (at >= 0) stored[at] = entry;
        else if (stored.length >= MAX_DESIGNS) return fail(`The list holds ${MAX_DESIGNS} designs; delete one to save another.`);
        else stored.push(entry);
        return { ok: true, name: clean, persisted: writeAll(stored) };
      } catch {
        return fail('That design could not be saved.');
      }
    },
    /** The saved design called `name`, checked again: { ok, design, check, fromStart } or { ok: false, message }. */
    load(name) {
      const hit = readAll().find((d) => d.name === cleanName(name));
      if (!hit) return fail(`No saved design is called "${cleanName(name)}".`);
      return hit.ok ? vetDesign(hit.item, undefined, kind) : fail(`The saved design "${hit.name}" can't be opened: ${hit.reason}`);
    },
    /** Deletes the saved design called `name` (one that can't be opened too). Returns { ok, persisted } or { ok: false, message }. */
    remove(name) {
      const clean = cleanName(name);
      const stored = readStored();
      const rest = stored.filter((item) => !(isPlain(item) && cleanName(item.name) === clean));
      if (rest.length === stored.length) return fail(`No saved design is called "${clean}".`);
      return { ok: true, persisted: writeAll(rest) };
    },
    /** A fresh copy of the starting design (nothing saved is touched). */
    reset() { return { ok: true, design: fullDesign(kind.start.name, startValues('inputs'), startValues('marks'), kind) }; },
  };
}

/** The shared list over the browser's storage (made on first use, so a blocked storage cannot throw at load). */
let shared = null;
export const astraDesigns = () => (shared ??= createAstraDesigns());
/** The Harvard's list, kept apart from the Grob's (TR-213). */
let sharedHarvard = null;
export const harvardDesigns = () => (sharedHarvard ??= createAstraDesigns(browserStorage, HARVARD_DESIGNS));
