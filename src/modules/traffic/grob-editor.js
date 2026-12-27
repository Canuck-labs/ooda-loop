// The Grob editor's box and number panel (Traffic plan Step 5e item 10; grob-pattern-plan.md Step 2; map ticket 29;
// the owner's rulings TR-170, TR-171, TR-177, TR-178, TR-187, TR-188, TR-189, TR-190, 29 Oct 2026).
//
// The box sits under Setup, closed at first. It changes the Grob only (the CT-156's pattern stays locked, TR-170). Its
// number panel is the truth (TR-187): every input of the Grob's definition (astra-design.js ASTRA_START_DESIGN.inputs),
// built from the definition, so an input a later ticket adds appears without editing this file; each with its unit, its
// source and an " · est." mark where it is an estimate. This file owns only how the inputs are grouped and which are
// shown at first (GROUPS and ESSENTIAL below, keyed by input name): an input it does not list goes behind "More"
// (TR-R27). Each number box keeps to the input's range, and the definition's own checker (checkAstraDesign) is the judge:
// nothing here re-works a range or an order.
//
// Typed edits wait (the owner, Q3; TR-178). The box says "edited, not flown yet" until "Fly this design (restarts the
// run)", with "Undo edits" beside it. Flying hands the design to the screen (index.js), which sets it on the Grob route
// and restarts the run from 0:00 with the same traffic, spawn times and seeds, as the playback bar's Reset does. Loading
// a saved design or opening a file is an edit like any other.
//
// The saved designs are ticket 27's (astra-designs.js): the starting design, then the named list kept in this browser,
// each removable; Save as, Reset (back to the starting design), Save to file and Open file, with its refusal messages
// shown in the box. A design that did not carry some inputs opens with each missing one taken from the starting design and
// marked "from the starting design" (TR-189).
//
// What the build says about the flown design shows as a short note on that leg's group, read from the same place the
// route row reads it (scene.js designNotesOf, passed in as `read`): a replaced number, a leg too tight to fly ("TOO
// TIGHT", TR-171) and a final turn that misses the window ("MISSES WINDOW", TR-190). Never a pop-up. The two read-only
// results (the circuit downwind's distance out, the final turn's bank) are the current build's.
//
// The map's drag handles (ticket 31; the owner, ticket 28 Q1) are this box's too: while it is open, `handles()` gives the map a
// round handle for each of the five inputs that sit on a line of the Grob's pattern (HANDLES below), placed from the draft
// by the same point maths the route's points use (astra-design.js astraPointsOf), and `set` on each writes the draft's
// number as a typed edit does (so the panel stays the truth and the change waits for "Fly this design"). The map draws and
// drags them (map2d.js) and knows nothing of the design. Mouse and touch only: a keyboard types the numbers in the panel.
//
// The "Procedures only" switch (TR-185; map ticket 26; the owner's Q4 put it in this box) sits here as the settings' own
// checkbox (`controls`, the setting `proceduresOnly`): the screen (index.js) restarts the run when it flips (TR-178). The
// running count it goes with is under the playback bar (playback-bar.js).
// Everything on screen is put in as text (h, textContent), never as HTML; a file's contents are untrusted and reach the
// screen only through astra-designs.js's check.
import { h, clear } from '../../ui-kit/dom.js';
import { createPanel } from '../../ui-kit/panel.js';
import { ASTRA_START_DESIGN, ASTRA_POINT, checkAstraDesign, astraPointsOf } from './astra-design.js';
import { FT_PER_NM } from '../../core/units.js';
import { PATTERN_ALT_FT } from './airfield.js';
import { astraDesigns, harvardDesigns, designToText, designFromText, cleanName, MAX_NAME_CHARS, MAX_FILE_CHARS, GROB_DESIGNS, HARVARD_DESIGNS } from './astra-designs.js';
import { HARVARD_START_DESIGN, HARVARD_POINT, checkHarvardDesign, harvardPointsOf } from './harvard-design.js';

/**
 * The pattern's parts, in order (the owner's prototype, ticket 28): each group's inputs by name, and `legs`, the names of the
 * build's `tightLegs` that belong to it (astra-circuit.js tightSetTurns). 'result:' names are the read-only results from
 * the build. An input of the definition that no group lists goes behind More in "Other inputs".
 */
const GROB_GROUPS = Object.freeze([
  { id: 'initial', title: 'Initial and break', keys: ['patternAltFt', 'initialKias', 'breakRule', 'breakBankDeg'], legs: ['break'] },
  { id: 'perch', title: 'Circuit downwind and perch', keys: ['result:circuitDownwindOutFt', 'perchShortNm', 'perchOutFt', 'finalTurnKias'], legs: [] },
  { id: 'final', title: 'Final turn and window', keys: ['finalTurnRule', 'finalTurnBankDeg', 'result:finalTurnBankDeg', 'finalRollOutNm', 'thresholdKias'], legs: ['final_turn'] },
  { id: 'crosswind', title: 'The lap: climb-out and crosswind', keys: ['climbKias', 'crosswindTurnRule', 'crosswindTurnAlongFt'], legs: ['crosswind_turn'] },
  { id: 'downwind', title: 'The lap: pattern downwind', keys: ['patternDownwindOutFt', 'patternDownwindKias', 'outerTurnBankDeg'], legs: ['lap_turns'] },
  { id: 'wayback', title: 'The lap: the way back to the initial', keys: ['wayBack', 'squareLegFt', 'fortyFiveLegMeetsFt'], legs: [] },
  { id: 'straightin', title: 'Straight-in', keys: ['straightInBaseFt', 'straightInAltFt', 'straightInGlideKias', 'straightInThresholdKias'], legs: [] }, // TR-187 (2), (3); built in map ticket 24; its speeds TR-186 (N1), map ticket 13 (behind More)
  { id: 'goaround', title: 'Go-around', keys: ['goAround', 'climbingTurnBankDeg', 'climbingTurnKias'], legs: ['climbing_turn'] },
  { id: 'performance', title: 'Performance', keys: ['performance'], legs: [] },
  { id: 'runway', title: 'Runway', keys: ['runway', 'side'], legs: [] },
]);

/** What shows at first (the owner, TR-187, TR-188); everything else is behind More. The crosswind point shows with its rule's ground-point choice. */
const GROB_ESSENTIAL = Object.freeze(new Set([
  'patternAltFt', 'initialKias', 'breakBankDeg',
  'result:circuitDownwindOutFt', 'finalTurnKias',
  'finalTurnBankDeg', 'result:finalTurnBankDeg', 'finalRollOutNm', 'thresholdKias',
  'crosswindTurnRule', 'crosswindTurnAlongFt',
  'patternDownwindOutFt', 'patternDownwindKias',
  'wayBack', 'squareLegFt', 'fortyFiveLegMeetsFt',
  'straightInBaseFt', 'straightInAltFt',
]));

/** The read-only results: what the build gave for the design flying now (astra-circuit.js resultsOf). */
const GROB_RESULTS = Object.freeze({
  circuitDownwindOutFt: {
    label: 'Perch: how far out it lies (a result)',
    unit: 'ft',
    kind: 'across the centreline',
    source: 'A result, not an input: where the perch sits in the day\'s wind',
    show: (v) => `about ${Math.round(v).toLocaleString('en-US')} ft`,
  },
  finalTurnBankDeg: {
    label: 'Final turn: the bank it is flown at',
    unit: '°',
    kind: 'bank',
    source: 'A result: the bank set above, or the bank that rolls out at the window',
    show: (v) => `${v}°`,
  },
});

/** The words for a named choice's values, as a pilot would say them; a name not listed here shows as it is. */
const CHOICE_WORDS = Object.freeze({
  '29L': '29L',
  left: 'Left-hand',
  'ct156-headwind': 'As the CT-156 (its headwind rule)',
  'height-and-speed': 'On reaching pattern height and speed',
  'ground-point': 'At a point along the upwind',
  'harvard-90-45': 'The Harvard\'s 90-45',
  'straight-ahead-then-circuit-downwind': 'Straight ahead, then onto the circuit downwind',
  'straight-ahead-then-lap': 'Straight ahead to pattern height, then round the lap',
  'CT-102B': 'The CT-102B set',
  'set-bank-searched-perch': 'Set bank, perch searched (as the Harvard)',
  'solved-from-break-rollout': 'Solved from the break\'s roll-out (as built)',
  'searched-perch': 'Perch searched (as published)',
  'set-distance': 'Set distance, final-turn bank solved',
});
const wordsFor = (v) => CHOICE_WORDS[v] ?? String(v);

/**
 * The inputs that have a handle on the map (the owner, ticket 28 Q1; ticket 31), each on the Grob's own line: `point` is the
 * route point (ASTRA_POINT) the handle sits on, `axis` the one way it moves ('across' the runway, to its side; 'along' the
 * runway, a bigger number being further before the threshold), `perFt` how much the number changes for a foot of drag, and
 * `words` how the number reads beside the handle. The straight-in's base turn (ticket 24) sits where the pattern downwind
 * meets its base leg (astra-design.js astraPointsOf's `siBase`, not a route point); its height has no handle (a height
 * does not move along the ground): the panel's box sets it.
 */
const GROB_HANDLES = Object.freeze([
  { key: 'patternDownwindOutFt', label: 'distance out', point: ASTRA_POINT.outerDownwind, axis: 'across', perFt: 1, words: (v) => `${group(Math.round(v))} ft out`, place: [-16, 18] },
  { key: 'fortyFiveLegMeetsFt', label: 'initial start', point: ASTRA_POINT.initial, axis: 'along', perFt: 1, words: (v) => `${group(Math.round(v))} ft before the threshold`, place: [16, 18] },
  { key: 'finalRollOutNm', label: 'window', point: ASTRA_POINT.window, axis: 'along', perFt: 1 / FT_PER_NM, words: (v) => `${(Math.round(v * 100) / 100).toFixed(2)} NM before the numbers`, place: [16, -16] },
  { key: 'squareLegFt', label: 'square leg', point: ASTRA_POINT.ninetyToInitial, axis: 'along', perFt: 1, words: (v) => `${group(Math.round(v))} ft before the threshold`, place: [-16, -16] },
  { key: 'straightInBaseFt', label: 'SI base', point: 'siBase', axis: 'along', perFt: 1, words: (v) => `${group(Math.round(v))} ft before the threshold`, place: [16, -16] },
  // The co-author's ruling: the crosswind point (with its ground-point rule) and the perch search.
  { key: 'crosswindTurnAlongFt', label: 'crosswind point', point: 'xwind', axis: 'past', perFt: 1, words: (v) => `${group(Math.round(v))} ft past the threshold`, place: [16, 18] },
  { key: 'perchOutFt', label: 'circuit downwind', point: ASTRA_POINT.perch, axis: 'across', perFt: 1, words: (v) => `${group(Math.round(v))} ft out`, place: [-16, 18] },
]);

const FIRST_UP = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

const group = (n) => n.toLocaleString('en-US');
/** A number as the box shows it: feet to the foot, anything else to three places (the design keeps its exact value). */
function fmt(v, def) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v === undefined ? '' : String(v);
  return def.unit === 'ft' ? String(Math.round(v)) : String(Math.round(v * 1000) / 1000);
}
/** The range as words, for a box's title and its message: "2,400 to 6,000 ft". */
function rangeText(def) {
  if (!def.range) return '';
  const unit = def.unit === '°' ? '°' : def.unit ? ` ${def.unit}` : '';
  return `${group(def.range[0])} to ${group(def.range[1])}${unit}`;
}
const stepFor = (def) => (def.unit === 'NM' ? 0.05 : def.unit === 'ft' ? 100 : 1);

let nextId = 1;

/**
 * Which pattern a box edits (TR-213: the Harvard's as well as the Grob's, with the same box). Each kind gives its starting
 * design and checker, its saved list and file kind (astra-designs.js), its groups, essentials, results and map handles,
 * where a design puts the handles' points (`pointsOf`, which also says which side of the runway "out" is, `toSide`: 1 for
 * left of the runway direction), which input a rule leaves unused, its own notes, and its words.
 */
const GROB_EDITOR = Object.freeze({
  noun: 'Grob',
  title: 'Grob pattern',
  start: ASTRA_START_DESIGN,
  check: checkAstraDesign,
  files: GROB_DESIGNS,
  designs: () => astraDesigns(),
  groups: GROB_GROUPS,
  essential: GROB_ESSENTIAL,
  results: GROB_RESULTS,
  handles: GROB_HANDLES,
  handleHint: 'The round handles on the map move five of these numbers (distance out, initial start, window, square leg, SI base); the numbers here stay the truth (a keyboard types them here). They show while the Astra pattern is switched on under Routes on the map.',
  pointsOf: (values, marks, th, dep) => ({ points: astraPointsOf(values, marks, th, dep), toSide: values.side === 'left' ? 1 : -1 }), // astraPointsOf: left of the runway direction is (-uy, ux)
  // The crosswind turn's ground point is not used (and its box is hidden) unless that rule is chosen (the review of map ticket 29).
  unusedKey: (k, values) => k === 'crosswindTurnAlongFt' && values.crosswindTurnRule !== 'ground-point',
  lockText: (def) => `Changes the Grob only; the Harvard pattern has its own box. ${def.runway && def.side ? `Runway ${wordsFor(def.runway?.value)}, ${wordsFor(def.side?.value).toLowerCase()} (locked).` : ''}`.trim(),
  extraNotes: (values, notes) => {
    // The give-way rules assume the Grob flies 500 ft under the CT-156 (TR-176, TR-193); a higher design still flies, but
    // who gives way may stop making sense (ticket 38, issue log G-37). Flagged, never a wall (the co-author's ruling).
    const altFt = values.patternAltFt;
    if (Number.isFinite(altFt) && altFt > PATTERN_ALT_FT - 500) notes.get('initial')?.push({ tag: 'ABOVE THE STACK', text: `Pattern height ${group(altFt)} ft: the give-way rules assume the Grob flies at least 500 ft under the CT-156's ${group(PATTERN_ALT_FT)} ft, so at this height who gives way may not make sense. The design still flies.` });
  },
});

/**
 * The Harvard's box (TR-213; harvard-design.js): Pattern 1's lines and the numbers its break, final turn and final are
 * flown with. Its handles sit on Pattern 1's own points (HARVARD_POINT), placed from the draft as placeHarvardPoints will
 * put them. "past" is a handle moving along the runway toward the departure end (the break), "along" away from it.
 */
const HARVARD_EDITOR = Object.freeze({
  noun: 'Harvard',
  title: 'Harvard pattern',
  start: HARVARD_START_DESIGN,
  check: checkHarvardDesign,
  files: HARVARD_DESIGNS,
  designs: () => harvardDesigns(),
  groups: Object.freeze([
    { id: 'break', title: 'Initial and break', keys: ['patternAltFt', 'breakPastThresholdFt', 'breakBankDeg'], legs: [] },
    { id: 'perch', title: 'Circuit downwind', keys: ['circuitDownwindRule', 'circuitDownwindOutFt'], legs: [] },
    { id: 'final', title: 'Final turn and window', keys: ['finalTurnKias', 'finalTurnBankDeg', 'windowNm', 'thresholdKias'], legs: ['final_turn'] },
    { id: 'crosswind', title: 'Climb-out and crosswind', keys: ['crosswindTurnRule', 'crosswindTurnAlongFt'], legs: [] },
    { id: 'downwind', title: 'The outer pattern: downwind', keys: ['downwindOutFt'], legs: [] },
    { id: 'wayback', title: 'The way back: square leg and 45 to initial (the OHB base)', keys: ['squareLegFt', 'fortyFiveMeetsFt'], legs: [] },
    { id: 'straightin', title: 'Straight-in', keys: ['straightInAltFt', 'straightInBaseFt', 'straightInLevelOutFt'], legs: [] },
  ]),
  essential: Object.freeze(new Set(['patternAltFt', 'breakPastThresholdFt', 'circuitDownwindRule', 'circuitDownwindOutFt', 'finalTurnKias', 'finalTurnBankDeg', 'windowNm', 'crosswindTurnRule', 'crosswindTurnAlongFt', 'downwindOutFt', 'squareLegFt', 'fortyFiveMeetsFt', 'straightInAltFt', 'straightInBaseFt', 'straightInLevelOutFt'])),
  results: Object.freeze({}),
  handles: Object.freeze([
    { key: 'downwindOutFt', label: 'distance out', point: HARVARD_POINT.abeamDeparture, axis: 'across', perFt: 1, words: (v) => `${group(Math.round(v))} ft out`, place: [-16, 18] },
    { key: 'squareLegFt', label: 'square leg', point: HARVARD_POINT.corner, axis: 'along', perFt: 1, words: (v) => `${group(Math.round(v))} ft before the threshold`, place: [-16, -16] },
    { key: 'fortyFiveMeetsFt', label: 'initial start', point: HARVARD_POINT.finalEntry, axis: 'along', perFt: 1, words: (v) => `${group(Math.round(v))} ft before the threshold`, place: [16, 18] },
    { key: 'windowNm', label: 'window', point: HARVARD_POINT.window, axis: 'along', perFt: 1 / FT_PER_NM, words: (v) => `${(Math.round(v * 100) / 100).toFixed(2)} NM before the numbers`, place: [16, -16] },
    { key: 'breakPastThresholdFt', label: 'break', point: HARVARD_POINT.break, axis: 'past', perFt: 1, words: (v) => `${group(Math.round(v))} ft past the threshold (10 kt headwind)`, place: [-16, -16] },
    { key: 'circuitDownwindOutFt', label: 'circuit downwind', point: HARVARD_POINT.perch, axis: 'across', perFt: 1, words: (v) => `${group(Math.round(v))} ft out`, place: [-16, 18] },
    { key: 'straightInBaseFt', label: 'SI base', point: 'siBase', axis: 'along', perFt: 1, words: (v) => `${group(Math.round(v))} ft before the threshold`, place: [16, -16] },
    { key: 'straightInLevelOutFt', label: 'SI level', point: 'siLevel', axis: 'across', perFt: 1, words: (v) => `level ${group(Math.round(v))} ft out`, place: [16, 18] },
    { key: 'crosswindTurnAlongFt', label: 'crosswind point', point: 'xwind', axis: 'past', perFt: 1, words: (v) => `${group(Math.round(v))} ft past the threshold`, place: [16, 18] },
  ]),
  handleHint: 'The round handles on the map move these numbers: distance out, square leg, initial start, window, break, circuit downwind (with "set distance"), SI base and SI level. The numbers here stay the truth (a keyboard types them here). They show while Pattern 1 is switched on under Routes on the map.',
  pointsOf: (values, marks, th, dep, pts) => {
    const made = harvardPointsOf(values, pts ?? [th, dep]);
    return made ? { points: made.points, toSide: -made.side } : { points: {}, toSide: 1 }; // legOffsetsFt's cross is to the right
  },
  // A rule's number is not used (and its box and handle are hidden) unless that rule is chosen.
  unusedKey: (k, values) => (k === 'crosswindTurnAlongFt' && values.crosswindTurnRule !== 'ground-point') || (k === 'circuitDownwindOutFt' && values.circuitDownwindRule !== 'set-distance'),
  lockText: () => 'Changes the Harvards\' Pattern 1, and the OHB and SI rejoins where they join it. The Grob keeps its own lines. The 2,500 ft level-off after a straight-in, pattern speed and climb speed stay as published.',
  extraNotes: (values, notes) => {
    // The Grob keeps its own lines and heights (map ticket 48): a Harvard pattern height within 500 ft of the Grob's starting
    // 3,000 ft leaves the give-way rules' stack (TR-176, TR-193) thin. Flagged, never a wall.
    const altFt = values.patternAltFt, grobFt = ASTRA_START_DESIGN.inputs.patternAltFt?.value;
    if (Number.isFinite(altFt) && Number.isFinite(grobFt) && altFt < grobFt + 500) notes.get('break')?.push({ tag: 'STACK', text: `Pattern height ${group(altFt)} ft: the give-way rules assume the Harvards fly at least 500 ft over the Grob's ${group(grobFt)} ft, so at this height who gives way may not make sense. The design still flies.` });
  },
});

/** The Grob pattern box (below). */
/** The Harvard box's inputs for its straight-in (the SI rejoin): "Edit pattern: Harvard SI" shows only their handles. */
export const HARVARD_SI_KEYS = Object.freeze(['straightInAltFt', 'straightInBaseFt', 'straightInLevelOutFt']);

export function createGrobEditor(options) {
  return createPatternEditor(GROB_EDITOR, options);
}

/** The Harvard pattern box: the same box for Pattern 1 (TR-213). `read` and `fly` are the screen's for Pattern 1; no "Procedures only" switch (it sits in the Grob's box). */
export function createHarvardEditor(options) {
  return createPatternEditor(HARVARD_EDITOR, { ...options, controls: null });
}

/**
 * The Grob pattern box.
 * read(): what the screen knows of the Grob route now: null when the setup has none (the box then stays out of the way),
 *   else { notes, built } where `notes` is scene.js designNotesOf's answer (or null) and `built` the flown build
 *   (route.js flownBuildOf) for the results (either may be worked out only when read, so a closed box costs nothing).
 * fly(design): sets the design on the Grob route and restarts the run (index.js); returns true when it did.
 * designs: the saved-designs list (astra-designs.js; default the browser's). timers: the scheduler's, for the file download.
 * onChange(): the box's draft, its open state or what it shows changed, so the map's handles may have moved (never called while the editor is being made).
 * controls: the ui-kit controls bound to the traffic settings, for the "Procedures only" switch (left out without them).
 * @param {{ read: () => (null | { notes: any, built: any }), fly: (design: any) => boolean, designs?: any, timers?: { after: (ms: number, fn: () => void) => any }, onChange?: () => void, controls?: any }} options
 */
function createPatternEditor(kind, { read, fly, designs = kind.designs(), timers = null, onChange = () => {}, controls = null }) {
  const DEFINITION = kind.start.inputs;
  const START_NAME = kind.start.name;
  const GROUPS = kind.groups, ESSENTIAL = kind.essential, RESULTS = kind.results, HANDLES = kind.handles;
  const startValues = () => Object.fromEntries(Object.entries(DEFINITION).map(([k, d]) => [k, d.value]));
  const marksOf = () => Object.fromEntries(Object.entries(kind.start.marks ?? {}).map(([k, d]) => [k, d.value]));
  // ---- what the editor holds ---------------------------------------------------------------------------------------
  // `draft` is what the boxes show: a name, one value per input (undefined while a box is empty), where it came from
  // (the starting design, a saved name or a file) and the inputs taken from the starting design (TR-189). `flown` is the
  // design the Grob is flying now (the starting design until one is flown).
  // `base` is the numbers the draft was taken from (the starting design, a saved one or a file), so a flown draft whose
  // numbers differ is named "… (edited)" rather than keeping a name its numbers no longer match (ticket 31's QA).
  const startDraft = () => ({ name: START_NAME, values: startValues(), source: { kind: 'start' }, fromStart: new Set(), base: startValues() });
  const copyOf = (d) => ({ name: d.name, values: { ...d.values }, source: d.source, fromStart: new Set(d.fromStart), base: { ...d.base } });
  let draft = startDraft();
  let flown = copyOf(draft);
  let showMore = false;
  let message = null; // { text, bad } under the buttons: a refusal, or what a save or open did
  let confirmingSave = false;

  const edited = () => draft.name !== flown.name || Object.keys(DEFINITION).some((k) => !Object.is(draft.values[k], flown.values[k]));
  /** The draft as a design the checker and the route read: only each input's value (and the marks, which are not edited). */
  // The crosswind turn's ground point is not used (and its box is hidden) unless that rule is chosen: a value left in it
  // then never blocks Fly, and the design carries the starting design's (the review of map ticket 29).
  const unusedKey = kind.unusedKey;
  const designOf = (d) => ({
    name: d.name,
    inputs: Object.fromEntries(Object.keys(DEFINITION).map((k) => [k, { value: unusedKey(k, d.values) ? DEFINITION[k].value : d.values[k] }])),
    marks: Object.fromEntries(Object.entries(marksOf()).map(([k, v]) => [k, { value: v }])),
  });
  const fromDesign = (design, source, fromStart = []) => {
    const values = Object.fromEntries(Object.keys(DEFINITION).map((k) => [k, design.inputs[k].value]));
    return { name: design.name, values, source, fromStart: new Set(fromStart), base: { ...values } };
  };

  // ---- the box -------------------------------------------------------------------------------------------------------
  const panel = createPanel({ title: kind.title, collapsed: true, onToggle: () => refresh() });
  const summary = h('span', { class: 'grob-summary' });
  panel.button.append(summary);
  const lock = h('p', { class: 'grob-lock' });
  const handleHint = h('p', { class: 'grob-muted' }, kind.handleHint);
  const list = h('div', { class: 'grob-designs', role: 'group', 'aria-label': `${kind.noun} designs` });

  const saveName = h('input', { type: 'text', class: 'grob-save-name', maxlength: String(MAX_NAME_CHARS), 'aria-label': 'Name for this design', placeholder: 'Name for this design', autocomplete: 'off' });
  const saveGo = h('button', { type: 'button', class: 'button grob-small' }, 'Save');
  const saveCancel = h('button', { type: 'button', class: 'button grob-small' }, 'Cancel');
  const saveRow = h('div', { class: 'grob-save-row', hidden: true }, saveName, saveGo, saveCancel);
  const saveAsBtn = h('button', { type: 'button', class: 'button grob-small' }, 'Save as…');
  const resetBtn = h('button', { type: 'button', class: 'button grob-small', title: 'Back to the starting design (waits for "Fly this design")' }, 'Reset');
  const toFileBtn = h('button', { type: 'button', class: 'button grob-small' }, 'Save to file');
  const openFileBtn = h('button', { type: 'button', class: 'button grob-small' }, 'Open file');
  const fileInput = h('input', { type: 'file', accept: '.json,application/json', class: 'visually-hidden', tabIndex: -1, 'aria-label': `Open a ${kind.noun} design file` });
  const buttons = h('div', { class: 'grob-buttons' }, saveAsBtn, resetBtn, toFileBtn, openFileBtn, fileInput);
  const savedNote = h('p', { class: 'grob-muted' }, 'Saved in this browser only. A file carries a design elsewhere.');
  const messageLine = h('p', { class: 'grob-message', role: 'status', hidden: true });

  const stateLine = h('p', { class: 'grob-state', role: 'status' });
  const flyBtn = h('button', { type: 'button', class: 'button grob-fly', disabled: true }, 'Fly this design (restarts the run)'); // enabled by refresh() once there is an edit
  const undoBtn = h('button', { type: 'button', class: 'button grob-small' }, 'Undo edits');
  const apply = h('div', { class: 'grob-apply' },
    stateLine,
    h('p', { class: 'grob-muted' }, 'A change restarts the run from 0:00 with the same traffic and seeds (the run in progress is lost).'),
    h('div', { class: 'grob-buttons' }, flyBtn, undoBtn),
  );
  const general = h('div', { class: 'grob-general', role: 'note', hidden: true });
  // "Procedures only" (TR-185), off at first: the prototype's words (ticket 28).
  const procedures = controls
    ? h('div', { class: 'grob-procedures' },
      controls.checkbox('proceduresOnly', { label: 'Procedures only' }),
      h('p', { class: 'grob-muted' }, 'No tower: everyone flies the published procedure; the sim counts what happens. A change restarts the run.'))
    : null;

  // The groups and their rows, built once from the definition.
  const rows = new Map(); // input key -> { def, row, ... }
  const groups = [];
  const listed = new Set(GROUPS.flatMap((g) => g.keys));
  const unlisted = Object.keys(DEFINITION).filter((k) => !listed.has(k));
  for (const g of [...GROUPS, ...(unlisted.length ? [{ id: 'other', title: 'Other inputs', keys: unlisted, legs: [] }] : [])]) {
    const keys = g.keys.filter((k) => (k.startsWith('result:') ? RESULTS[k.slice(7)] : DEFINITION[k]));
    if (!keys.length) continue;
    const badges = h('span', { class: 'grob-badges' });
    const notes = h('div', { class: 'grob-notes', role: 'note', hidden: true });
    const title = h('h3', { class: 'grob-group-title' }, h('span', {}, g.title), badges);
    const element = h('section', { class: 'grob-group', dataset: { group: g.id } }, title, notes);
    groups.push({ g, keys, element, notes, badges });
    for (const key of keys) {
      const built = key.startsWith('result:') ? resultRow(key.slice(7)) : inputRow(key, DEFINITION[key]);
      rows.set(key, built);
      element.append(built.row);
    }
  }
  const moreBtn = h('button', { type: 'button', class: 'button grob-more', 'aria-expanded': 'false' });
  const groupsBox = h('div', { class: 'grob-groups' }, groups.map((x) => x.element));

  panel.body.append(lock, handleHint, list, buttons, saveRow, savedNote, messageLine, ...(procedures ? [procedures] : []), apply, general, groupsBox, moreBtn);
  const element = h('div', { class: 'grob-editor', hidden: true }, panel.element);

  // ---- one row of the number panel -------------------------------------------------------------------------------
  function sourceLine(def) {
    const text = `${def.kind ? `${def.kind} · ` : ''}${def.source}`;
    const est = def.est ? h('span', { class: 'grob-est' }, ' · est.') : null;
    const btn = h('button', { type: 'button', class: 'grob-src', 'aria-expanded': 'false', title: 'Show or hide the whole source' }, text, est);
    btn.addEventListener('click', () => {
      const open = btn.classList.toggle('is-open');
      btn.setAttribute('aria-expanded', String(open));
    });
    return btn;
  }

  function inputRow(key, def) {
    const id = `grob-in-${nextId++}`;
    const mark = h('span', { class: 'grob-mark', hidden: true });
    const msg = h('p', { class: 'grob-msg', hidden: true, id: `${id}-msg` });
    let control;
    let unit = null;
    if (def.allowed && def.allowed.length > 1) {
      control = h('select', { id, 'aria-describedby': `${id}-msg` }, (def.flown ?? def.allowed).map((v) => h('option', { value: v }, wordsFor(v))));
      control.addEventListener('change', () => edit(key, control.value));
    } else if (def.allowed) {
      control = h('span', { class: 'grob-fixed', id }, wordsFor(def.value)); // one name only: shown, not editable
    } else {
      control = h('input', { id, type: 'number', min: String(def.range[0]), max: String(def.range[1]), step: String(stepFor(def)), inputmode: 'decimal', title: `Range ${rangeText(def)}`, 'aria-describedby': `${id}-msg` });
      control.addEventListener('input', () => {
        const text = control.value.trim();
        const n = Number(text);
        edit(key, text === '' || !Number.isFinite(n) ? undefined : n);
      });
      unit = def.unit ? h('span', { class: 'grob-unit' }, def.unit) : null;
    }
    const row = h('div', { class: 'grob-input', dataset: { key } },
      h('label', { for: id, class: 'grob-label' }, def.label),
      h('div', { class: 'grob-value' }, control, unit, mark),
      msg,
      sourceLine(def),
    );
    return { def, row, control, mark, msg, fixed: Boolean(def.allowed) && !(def.allowed.length > 1), essential: ESSENTIAL.has(key) };
  }

  function resultRow(key) {
    const r = RESULTS[key];
    const id = `grob-in-${nextId++}`;
    const out = h('output', { class: 'grob-result', id }, '–');
    const sub = h('span', { class: 'grob-mark', hidden: true });
    const row = h('div', { class: 'grob-input grob-result-row', dataset: { key: `result:${key}` } },
      h('label', { for: id, class: 'grob-label' }, r.label),
      h('div', { class: 'grob-value' }, out, sub),
      sourceLine({ kind: r.kind, source: r.source }),
    );
    return { result: key, row, out, sub, essential: ESSENTIAL.has(`result:${key}`) };
  }

  // ---- what the person does ------------------------------------------------------------------------------------------
  function say(text, bad = false) {
    message = text ? { text, bad } : null;
  }

  function edit(key, value) {
    draft.values[key] = value;
    draft.fromStart.delete(key); // a number typed over is no longer "from the starting design"
    say(null);
    refresh();
  }

  function take(design, source, fromStart, note) {
    draft = fromDesign(design, source, fromStart);
    confirmingSave = false;
    say(note, false);
    refresh();
  }

  function pickStart() {
    const r = designs.reset();
    if (!r.ok) return say(r.message, true), refresh();
    take(r.design, { kind: 'start' }, [], null);
  }

  function pickSaved(name) {
    const r = designs.load(name);
    if (!r.ok) return say(r.message, true), refresh();
    take(r.design, { kind: 'saved', name }, r.fromStart ?? [], filledNote(r.fromStart));
  }

  const filledNote = (keys = []) => (keys.length
    ? `${keys.length === 1 ? '1 input was' : `${keys.length} inputs were`} missing from this design or no longer offered: the starting design's ${keys.length === 1 ? 'is' : 'are'} used and marked "from the starting design".`
    : null);

  function removeSaved(name) {
    const r = designs.remove(name);
    if (!r.ok) say(r.message, true);
    else {
      if (draft.source.kind === 'saved' && draft.source.name === name) draft.source = { kind: 'file-or-edited' };
      say(`Removed "${name}" from this browser's list.${r.persisted ? '' : ' (This browser is not keeping saved designs.)'}`, false);
    }
    refresh();
  }

  function saveAs() {
    const name = cleanName(saveName.value);
    if (!name) return say('Give the design a name to save it.', true), refresh();
    const replacing = designs.names().includes(name);
    const r = designs.save(name, designOf({ ...draft, name }));
    if (!r.ok) return say(r.message, true), refresh();
    draft.name = name;
    draft.source = { kind: 'saved', name };
    confirmingSave = false;
    say(`Saved "${name}"${replacing ? ' (replacing the earlier one of that name)' : ''}.${r.persisted ? '' : ' This browser is not keeping saved designs, so it lasts this visit only.'}`, false);
    refresh();
  }

  function toFile() {
    const r = designToText(designOf(draft), kind.files);
    if (!r.ok) return say(r.message, true), refresh();
    const slug = r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'design';
    try {
      const url = URL.createObjectURL(new Blob([r.text], { type: 'application/json' }));
      const link = h('a', { href: url, download: `${kind.noun.toLowerCase()}-design-${slug}.json` });
      document.body.append(link);
      link.click();
      link.remove();
      if (timers) timers.after(1000, () => URL.revokeObjectURL(url));
      say(`Saved "${r.name}" to a file.`, false);
    } catch {
      say('This browser would not make the file.', true);
    }
    refresh();
  }

  async function openFile(file) {
    if (!file) return;
    if (file.size > MAX_FILE_CHARS * 4) return say(`That file is too big to be a ${kind.noun} design.`, true), refresh();
    let text;
    try { text = await file.text(); } catch { return say('That file could not be read.', true), refresh(); }
    const base = cleanName(String(file.name).replace(/\.[^.]*$/, '')) || 'Opened design';
    const r = designFromText(text, base, kind.files);
    if (!r.ok) return say(r.message, true), refresh();
    take(r.design, { kind: 'file' }, r.fromStart ?? [], filledNote(r.fromStart) ?? `Opened "${r.design.name}" from a file.`);
  }

  saveAsBtn.addEventListener('click', () => {
    confirmingSave = !confirmingSave;
    if (confirmingSave && !saveName.value) saveName.value = draft.source.kind === 'start' ? '' : draft.name;
    refresh();
    if (confirmingSave) saveName.focus();
  });
  saveGo.addEventListener('click', saveAs);
  saveCancel.addEventListener('click', () => { confirmingSave = false; refresh(); });
  saveName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveAs(); }
    else if (e.key === 'Escape') { e.preventDefault(); confirmingSave = false; refresh(); }
  });
  resetBtn.addEventListener('click', pickStart);
  toFileBtn.addEventListener('click', toFile);
  openFileBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = ''; // the same file can be opened again
    openFile(file);
  });
  undoBtn.addEventListener('click', () => {
    draft = copyOf(flown);
    say(null);
    refresh();
  });
  flyBtn.addEventListener('click', () => {
    if (flyBtn.disabled) return;
    const changed = Object.keys(DEFINITION).some((k) => !Object.is(draft.values[k], draft.base[k]));
    if (changed && !draft.name.endsWith(' (edited)')) {
      draft.name = `${draft.name} (edited)`;
      draft.source = { kind: 'file-or-edited' };
    }
    if (fly(designOf(draft))) {
      flown = copyOf(draft);
      say(null);
    } else say(`The ${kind.noun} route is not in this setup, so there is nothing to fly.`, true);
    refresh();
  });
  moreBtn.addEventListener('click', () => { showMore = !showMore; refresh(); });

  // ---- showing it ----------------------------------------------------------------------------------------------------
  function renderList() {
    clear(list);
    const picked = (source) => draft.source.kind === source.kind && (source.kind !== 'saved' || draft.source.name === source.name);
    const flying = (source) => flown.source.kind === source.kind && (source.kind !== 'saved' || flown.source.name === source.name);
    const dirty = edited();
    const entry = (source, name, removable) => {
      const isDraft = picked(source);
      const detail = isDraft ? (dirty ? 'edited, not flown yet' : '') : (dirty && flying(source) ? 'flying' : '');
      const pick = h('button', { type: 'button', class: 'grob-design-pick', 'aria-pressed': String(isDraft), title: `Open ${name} in the panel (waits for "Fly this design")` },
        h('span', { class: 'grob-design-name' }, name), h('span', { class: 'grob-design-detail' }, detail));
      pick.addEventListener('click', () => (source.kind === 'start' ? pickStart() : pickSaved(source.name)));
      const del = removable ? h('button', { type: 'button', class: 'grob-design-x', 'aria-label': `Remove the saved design "${name}"`, title: 'Remove from this browser\'s list' }, '✕') : null;
      del?.addEventListener('click', () => removeSaved(name));
      list.append(h('div', { class: `grob-design${isDraft ? ' is-picked' : ''}` }, pick, del));
    };
    entry({ kind: 'start' }, START_NAME, false);
    for (const name of designs.names()) entry({ kind: 'saved', name }, name, true);
    if (draft.source.kind === 'file' || draft.source.kind === 'file-or-edited') {
      const label = draft.source.kind === 'file' ? `${draft.name} (from a file, not saved here)` : `${draft.name} (not saved here)`;
      list.append(h('div', { class: 'grob-design is-picked' }, h('span', { class: 'grob-design-pick', 'aria-current': 'true' },
        h('span', { class: 'grob-design-name' }, label), h('span', { class: 'grob-design-detail' }, dirty ? 'edited, not flown yet' : ''))));
    }
    for (const bad of designs.unreadable()) {
      const del = h('button', { type: 'button', class: 'grob-design-x', 'aria-label': `Remove the saved design "${bad.name}" that can't be opened`, title: 'Remove from this browser\'s list' }, '✕');
      del.addEventListener('click', () => removeSaved(bad.name));
      list.append(h('div', { class: 'grob-design is-bad' }, h('span', { class: 'grob-design-pick', title: bad.reason ?? '' },
        h('span', { class: 'grob-design-name' }, `${bad.name}: can't be opened`), h('span', { class: 'grob-design-detail' }, bad.reason ?? '')), del));
    }
  }

  /** Shows the box from the draft and the build, then tells the map its handles may have moved. */
  function refresh() {
    render();
    onChange();
  }

  function render() {
    const view = read();
    element.hidden = !view;
    const dirty = edited();
    summary.textContent = `${draft.name}${dirty ? ' · edited' : ''}`;
    if (!view || panel.collapsed) return;
    const designSays = view.notes, flownBuild = view.built; // read once: the screen may work each out when asked

    lock.textContent = kind.lockText(DEFINITION);

    renderList();
    saveRow.hidden = !confirmingSave;
    savedNote.textContent = designs.persistent ? 'Saved in this browser only. A file carries a design elsewhere.' : 'This browser is not keeping saved designs (its storage is blocked): the list lasts this visit only. A file carries a design elsewhere.';
    messageLine.hidden = !message;
    messageLine.textContent = message?.text ?? '';
    messageLine.classList.toggle('is-bad', Boolean(message?.bad));

    // The definition's own check is the judge of the draft: a number it would replace is marked, and Fly waits for it.
    const check = dirty ? kind.check(designOf(draft)) : null;
    const sentences = check ? check.flagged : designSays?.flagged ?? [];
    const labelOf = (s) => Object.keys(DEFINITION).find((k) => s.startsWith(`${DEFINITION[k].label}: `));
    const badKeys = new Set(check ? check.flagged.map(labelOf).filter(Boolean) : []);

    // Rows: values, marks, messages, and what More hides.
    const notFlown = (k) => dirty && !Object.is(draft.values[k], flown.values[k]);
    for (const [key, r] of rows) {
      if (r.result) {
        const v = flownBuild?.[r.result];
        r.out.textContent = Number.isFinite(v) ? RESULTS[r.result].show(v) : 'not built';
        r.sub.hidden = !dirty;
        r.sub.textContent = dirty ? 'of the design flying now' : '';
        r.row.hidden = !(r.essential || showMore);
        continue;
      }
      const v = draft.values[key];
      if (r.control instanceof HTMLInputElement) {
        if (document.activeElement !== r.control) r.control.value = fmt(v, r.def);
        r.control.setAttribute('aria-invalid', String(badKeys.has(key)));
      } else if (r.control instanceof HTMLSelectElement) r.control.value = typeof v === 'string' ? v : '';
      const fromStart = draft.fromStart.has(key);
      r.mark.hidden = !(fromStart || notFlown(key));
      r.mark.textContent = fromStart ? 'from the starting design' : '● changed';
      r.mark.classList.toggle('is-start', fromStart);
      r.msg.hidden = !badKeys.has(key);
      r.msg.textContent = badKeys.has(key) ? (v === undefined ? `Needs a number from ${rangeText(r.def)}.` : `Outside ${rangeText(r.def) || 'what is allowed'}.`) : '';
      r.row.hidden = unusedKey(key, draft.values) || !(r.essential || showMore);
    }

    // Notes on each leg's group, from the build and the check as the route row reads them (TR-171, TR-190).
    const notes = new Map(groups.map((x) => [x.g.id, []]));
    const generalItems = [];
    const flying = dirty ? 'Flying now: ' : '';
    for (const leg of designSays?.tightLegs ?? []) {
      const into = groups.find((x) => x.g.legs.includes(leg.leg));
      // At or below its stall speed the stall line allows no bank at all: say that, not "it can fly 0°" (the review).
      const most = leg.mostBankDeg > 0 ? `the ${kind.noun} can fly ${leg.mostBankDeg}° there (its stall line)` : `${leg.kias} kt is at or below the ${kind.noun}'s stall speed, so it cannot bank there`;
      const item = { tag: 'TOO TIGHT', text: `${flying}${FIRST_UP(leg.words)} needs ${leg.neededBankDeg}° of bank at ${leg.kias} kt; ${most}. It turns as tight as it can, overshoots and rejoins its line; it does not slow down.` };
      (into ? notes.get(into.g.id) : generalItems).push(item);
    }
    kind.extraNotes(draft.values, notes); // the Grob's: ABOVE THE STACK
    // On a route saved before the lap (V2.490) it names the path that missed, so a good overhead does not read as bad (G-49).
    const whichTurn = { lap: 'The lap\'s final turn', overhead: 'The overhead\'s final turn', both: 'The final turn (the lap\'s or the overhead\'s)' }[designSays?.windowMissBy] ?? 'The final turn';
    if (designSays?.windowMissFt) notes.get('final')?.push({ tag: designSays.windowMissBy === 'lap' ? 'LAP MISSES WINDOW' : designSays.windowMissBy === 'overhead' ? 'OVERHEAD MISSES WINDOW' : 'MISSES WINDOW', text: `${flying}${whichTurn} rolls out about ${designSays.windowMissFt} ft from the window; the design still flies.` });
    for (const s of sentences) {
      const key = labelOf(s);
      if (key && check) continue; // a draft's own number out of range: marked on its box
      // A sentence about the square leg and the 45 together (the corner outside the pattern downwind) names no one input: it belongs to the way back's group.
      const into = key ? groups.find((x) => x.keys.includes(key)) : /square leg/.test(s) ? groups.find((x) => x.g.id === 'wayback') : null;
      const item = { tag: '', text: `${check ? 'As typed: ' : ''}${s}` };
      (into ? notes.get(into.g.id) : generalItems).push(item);
    }
    if (designSays?.problem) generalItems.push({ tag: 'NOT OFFERED', bad: true, text: `${kind.noun} design: ${designSays.problem}` });
    const showNotes = (box, items) => {
      clear(box);
      box.hidden = !items.length;
      box.classList.toggle('is-bad', items.some((i) => i.bad));
      for (const i of items) box.append(h('p', {}, i.tag ? h('b', { class: 'grob-tag' }, `${i.tag} `) : null, i.text));
    };
    showNotes(general, generalItems);
    for (const x of groups) {
      const items = notes.get(x.g.id);
      showNotes(x.notes, items);
      clear(x.badges);
      for (const t of new Set(items.map((i) => i.tag).filter((t) => t && t !== 'NOT OFFERED'))) x.badges.append(h('span', { class: 'grob-flag' }, t));
      x.element.hidden = !items.length && x.keys.every((k) => rows.get(k).row.hidden); // a group with a note always shows
    }

    // The apply line and buttons.
    stateLine.textContent = dirty ? 'edited, not flown yet' : `Flying: ${flown.name}`;
    stateLine.classList.toggle('is-edited', dirty);
    const blocked = [...badKeys].some((k) => !unusedKey(k, draft.values));
    flyBtn.disabled = !dirty || blocked;
    flyBtn.title = !dirty ? 'Nothing is edited: this design is already flying.' : blocked ? 'A number is outside its range: fix it, or Undo edits.' : 'Fly this design: the run restarts from 0:00 with the same traffic and seeds.';
    undoBtn.disabled = !dirty;
    const hidden = [...rows.values()].filter((r) => !r.essential).length;
    moreBtn.textContent = showMore ? 'Fewer numbers ▾' : `More (${hidden} numbers) ▸`;
    moreBtn.setAttribute('aria-expanded', String(showMore));
  }

  render(); // not refresh(): the screen is not finished yet, so there is no map to tell

  /** A drag moved the handle of `key`: the number goes into the draft as a typed edit does, kept inside its range and to the foot (the range is the definition's). */
  function setFromHandle(key, value) {
    const def = DEFINITION[key];
    if (!def?.range || typeof value !== 'number' || !Number.isFinite(value)) return;
    const kept = Math.min(def.range[1], Math.max(def.range[0], value));
    const next = def.unit === 'NM' ? Math.round(kept * 100) / 100 : Math.round(kept);
    // A box being typed in keeps its own text (refresh skips a focused box): let it go, so it shows the handle's number (ticket 31's QA).
    const box = rows.get(key)?.control;
    if (box && document.activeElement === box) box.blur();
    if (!Object.is(draft.values[key], next)) edit(key, next);
  }

  /** The draft's numbers as the handles place themselves: an empty or non-number box keeps the number flying, and each number stays inside its range. */
  function placingValues() {
    return Object.fromEntries(Object.entries(DEFINITION).map(([k, def]) => {
      if (typeof def.value !== 'number') return [k, draft.values[k] ?? def.value];
      let v = Number.isFinite(draft.values[k]) ? draft.values[k] : (Number.isFinite(flown.values[k]) ? flown.values[k] : def.value);
      if (def.range) v = Math.min(def.range[1], Math.max(def.range[0], v));
      return [k, v];
    }));
  }

  /**
   * The map's handles while the box is open: [{ key, label, x, y, ux, uy, perFt, value, text, atLimit, place, set }], the
   * place in map feet, (ux, uy) the way the number grows (a unit vector in map feet) and perFt how much it grows for a foot
   * of drag that way, so the map can move a handle without knowing the design. `th` and `dep` are the Grob route's first two
   * points (the runway); none while the box is closed or hidden, or the runway is missing.
   */
  function handles(th, dep, routePoints = null, { only = null, big = false } = {}) {
    if (element.hidden || panel.collapsed || !th || !dep) return [];
    const len = Math.hypot(dep.x - th.x, dep.y - th.y);
    if (!(len > 0)) return [];
    const values = placingValues();
    const { points, toSide } = kind.pointsOf(values, marksOf(), th, dep, routePoints);
    const [ux, uy] = [(dep.x - th.x) / len, (dep.y - th.y) / len];
    const out = [];
    for (const hd of HANDLES) {
      if (unusedKey(hd.key, values)) continue; // a rule's number not flown: no handle
      if (only && !only(hd.key)) continue; // "Edit pattern" on the map shows one pattern's handles (the co-author's ruling)
      const def = DEFINITION[hd.key], p = points[hd.point];
      if (!def || !p || !Number.isFinite(p.x + p.y)) continue;
      const value = values[hd.key];
      const [ax, ay] = hd.axis === 'across' ? [-uy * toSide, ux * toSide] : hd.axis === 'past' ? [ux, uy] : [-ux, -uy];
      // The Grob's keys and labels as before; the Harvard's named apart, so two open boxes' handles never share a key.
      const own = kind === GROB_EDITOR;
      out.push({
        key: own ? hd.key : `${kind.noun}:${hd.key}`, label: `drag: ${own ? '' : `${kind.noun} `}${hd.label}`, x: p.x, y: p.y, ux: ax, uy: ay, perFt: hd.perFt,
        value, text: hd.words(value), atLimit: Boolean(def.range) && (value <= def.range[0] || value >= def.range[1]), place: hd.place,
        set: (v) => setFromHandle(hd.key, v), big,
      });
    }
    return out;
  }

  return {
    element,
    handles,
    /** Opens the box and brings it into view ("Edit pattern" on the map, the co-author's ruling). */
    open() {
      if (element.hidden) return;
      if (panel.collapsed) { panel.setCollapsed(false); refresh(); }
      element.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    },
    /** Shows the box again from the build: after the wind changes (the results and the flags follow the day) and after a flight of a design. */
    refresh,
    /** The design the box's aircraft is flying, as the editor knows it: { name, values }. For the screen's tests in the browser. */
    flying: () => ({ name: flown.name, values: { ...flown.values } }),
  };
}
