// Every setting of the Traffic Pattern Sim and the value it starts at, so any
// box, menu or checkbox can be left alone (specs/SPEC-traffic.md: "Every setting
// starts filled in, and the first look stays simple", the Defaults table; and
// "Number boxes" for the limits). One flat frozen object of plain values, so
// the shared settings store can keep it as it is. A setting nothing reads is
// deleted, not kept (Traffic clean-up, 4 Oct).
//
// Rows that describe a rule rather than a number (which route the spawner
// starts on) are kept as short words; the code that does the work reads them.

import { VIEW_ALLOWED } from '../../ui-kit/controls.js';
import { PAINT_DEFAULT, PAINT_OPTIONS } from '../../ui-kit/ct156-model.js';
import { RUNWAY_29L_HDG_DEG, DOWNWIND_29L_HDG_DEG } from './airfield.js';
import { PILOT_PROFILE_IDS } from './pilot-profiles.js';

export const RUNWAYS = Object.freeze([
  { id: '29L', label: 'Runway 29L (Active)', headingDeg: RUNWAY_29L_HDG_DEG, active: true },
  { id: '11R', label: 'Runway 11R (Coming soon)', headingDeg: DOWNWIND_29L_HDG_DEG, disabled: true },
]);
export const DEFAULT_RUNWAY = '29L';

export const DEFAULTS = Object.freeze({
  // Active runway: CYMJ Moose Jaw Runway 29L (298°T, left-hand circuits).
  runway: DEFAULT_RUNWAY,

  // Playback speed: 1× (1x real-time speed, rebaselined from 8x).
  speed: 1,

  // 2D or 3D: 3D on Performance (the owner's ruling);
  // the other modules keep the ui-kit's 2D. Without WebGL it falls back to 2D with a note.
  view: '3d',
  // The 3D aircraft's paint: the Harvard scheme (the ui-kit's PAINT_DEFAULT), or plain ship colours.
  paint: PAINT_DEFAULT,
  // 3D graphics quality: 'high' (sharp 4-tier satellite and up to 24 full Harvards) or 'low' (performance).
  graphicsQuality: 'high', // High by default (the owner's ruling; was Performance); Performance is one click in the 3D bar

  // Wind: 260°M at 15 kt, the opening picture's wind (the owner's ruling; was calm). Set in true: 269°T with
  // Moose Jaw's 9° East (TR-65). The owner's ruling (it was 260°T, which reads 251°M).
  windFromDeg: 269,
  windKt: 15,
  // Weather (the owner's ruling; TR-77): the temperature at the field, which changes true
  // height and true airspeed. A standard day by default; "custom" uses fieldTempC.
  weather: 'standard',
  fieldTempC: 11,

  // Layers: the Clean Operational preset (the owner's ruling):
  // labels, the wind-adjusted track and the photo on, with the caution ring and the PFL glide circle (both shown only
  // round the selected aircraft) and the 3D height drop lines; trails, route points, bubbles, the SMM calm reference,
  // leg distances and turn data off. Pattern/route lines default off (TR-278, the owner's ruling) and can be toggled
  // individually in Display; the PFL ground circle is off too.
  // (Before 4 Oct: trails, points, bubbles, height lines, the SMM reference and the PFL circle were on.)
  layerTrails: false,
  layerLabels: true,
  layerPoints: false,
  layerBubbles: false,
  layerCautionRings: false, // off by default (the owner's ruling; TR-93)
  layerHeightLines: true, // in Clean Operational for the 3D view (the owner's ruling)
  layerPhoto: true,
  layerWindTrack: true,
  layerSmmReference: false,
  layerPflCircle: false,
  layerLegDistances: false,
  layerTurnData: false,
  layerEngineReach: true, // the PFL glide circle, behind this tick (the owner's ruling)
  layerPflPath: false, // PFL planned track: off by default, shown when selected or toggled
  layerWindow: true, // the window and the 3° intercept in 3D (the owner's ruling; TR-78)
  layerAimLine: true, // the selected aircraft's pink aim line in 3D (TR-78)
  layerStackedCrossings: true, // the stacked-crossing marks on the 2D map (TR-192): on at first

  // Photo (More in Layers): opacity 100 %, drawn above the grid, the setup's
  // own alignment (true scale since the routes were rebuilt in true feet, TR-67; no offset).
  photoOpacityPct: 100,
  photoAboveGrid: true,
  photoTrim: 1,
  photoEastFt: 0,
  photoNorthFt: 0,

  // Route options (flyRoundedTurns is V6's name): rounded turns on, radius from speed and G on, manual radius 1,800 ft.
  flyRoundedTurns: true,
  radiusFromG: true,
  manualRadiusFt: 1800,
  // The straight-in's turns planned for the wind (TR-201; the co-author's ruling, the owner told; issue log
  // G-25, G-42): the CT-156's turn from the outer downwind onto base and the SI Rejoin's Gate and final turns flown at a set
  // bank (45°; the Grob's onto final at its 30°), started where they roll out on the next line in the day's wind. On at
  // first; off flies today's: the base turn without the wind's drift and the fixed ground arcs. Marked "est." in Settings.
  straightInTurnsForWind: true,

  // Spawner: type CT-156, the first entry (or the first pattern if there are
  // no entries), start at point 1, delay 0 s.
  spawnType: 'CT-156',
  spawnRoute: 'first-entry',
  spawnStartPoint: 1,
  spawnDelayS: 0,

  // + Pair: 20 s apart, on the same route as the first (15 s leaves 2,536 ft on final at 100 kt, under 3,000 ft on final; about 18 s is needed).
  pairGapS: 20,

  // Conflict limits: 200 ft and 200 ft; caution 500 ft and 500 ft (T4).
  conflictLatFt: 200,
  conflictVertFt: 200,
  cautionLatFt: 500,
  cautionVertFt: 500,
  // Stacked crossing (TR-192): inside these and outside the caution limits, two aircraft kept apart only by the
  // procedure's height (or distance) make a hot-spot event, marked on the map; nothing gives way. 1,500 ft and 600 ft
  // are estimates (the review reviewer's, from the ticket 21 measurements), marked "est." in Settings.
  stackedLatFt: 1500,
  stackedVertFt: 600,
  // Approval by spacing (TR-184): a Grob gets its straight-in only if it stays this far from every CT-156 straight-in on
  // the shared base and final; otherwise it flies its overhead. 2,000 ft is the team's spacing target (TR-186 (26, 27)),
  // an estimate for this use, marked "est." in Settings.
  grobStraightInSpacingFt: 2000,

  // Automatic deconfliction (deconflict.js): on at the start (the owner's ruling, TR-50).
  autoDeconflict: true,
  // A planned height stack (TR-199; the co-author's ruling, the owner told): two aircraft each level at one of its
  // procedures' set heights (±50 ft), the heights differing, draw no give-way move from the caution; the red is still
  // acted on. On at first; off gives every caution coming its move, as before TR-199. Marked "est." in Settings.
  plannedStackNoMove: true,
  // The co-author's two rules of 2 Nov 2026 (the owner told), each held by a setting that keeps the move before it; on at first and
  // marked "est." in Settings (the 500 ft side step and the lined-up limits are estimates):
  // a Grob on its initial that a CT-156 perches on moves over between the runways and breaks from there (issue log G-54,
  // TR-209); off, it goes around as before.
  grobInitialMoveOver: true,
  // a CT-156 that catches up a Grob, both on final of a straight-in, moves over between the runways for a low approach
  // and goes around (the move-over, TR-56; issue log G-52, TR-210); off, it breaks out or goes around as before.
  siCatchUpLowApproach: true,
  // a following Grob at its break counts its leader as on the circuit downwind anywhere from the leader's break roll-out
  // to its perch, so it breaks later for its leader in a strong wind too (issue log G-48, TR-211); off, only near the
  // perch's distance out, as before.
  grobLaterBreakFromRollout: true,
  // The co-author's ruling (issue log G-57, TR-212; the owner told): a CT-156 on its initial breaks later for spacing
  // behind a CT-156 on its downwind, the same way the Grob does; off, it never does, as before.
  harvardLaterBreak: true,

  // "Procedures only" (TR-185, the owner's ruling; map ticket 26): off at the start. On, there is no tower: a Grob that
  // wants a straight-in descends at its point as the CT-156s do, with no approval by spacing (TR-184). Pilots still fly
  // their procedures, and automatic deconfliction is its own setting above. The switch is in the Grob pattern box.
  proceduresOnly: false,

  // How many Grobs the Busy circuit scenario adds on their own pattern (TR-186 (20), the busy-wave size a setting; map
  // ticket 26): 4 (the owner's ruling, TR-186 (20) note: "4 Grobs (as built)"). 0 gives the CT-156-only Busy circuit.
  busyGrobs: 4,

  // Randomize behaviour (randomize.js): off at the start; each aircraft may pick its own landing and pattern (the owner's ruling).
  randomizeBehaviour: false,
  // ...and how often an aircraft does something other than the normal circuit, percent (the owner's ruling; 40, an estimate).
  randomizeSharePct: 40,

  // Closed pattern maneuver: default 50° bank (selectable 45, 50, 60). The pitch comes from the climb and angle of attack.
  closedPatternBankDeg: 50,

  // The PFL's final (TR-214; ratified by the owner; pfl-flight.js): hold 120 KIAS to the first-stage flare,
  // with no speed trade before it; off flies TR-110's check to 3° at 200 ft, slowing to the threshold speed, as before.
  pflHold120: true,
  // ...the height of that first-stage flare above the runway, ft (TR-214, ratified by the owner; 100 ft is a
  // tuned estimate picked from dry runs so the wheels touch in the first 1,000 ft).
  pflFirstStageFt: 100,
  // ...and at Low Key height (3,700 ft MSL) a glide that can't make the runway ejects there (TR-215; ratified 
  // by the owner); off, it glides on and ejects on reaching the ground, as before.
  pflEjectAtLowKey: true,
  // Shift PFL keys into wind from 15 kt (~1,000 ft per 10 kt at High Key, half at Low Key; EFIG p.406, SMM 13.12 paras
  // 21-23; 15 kt threshold is an estimate, Traffic spec 4.5).
  pflKeysIntoWind: true,

  // Aircraft size on the map: 1 = realistic, the real length with a smallest size so it can be seen (the owner's ruling).
  aircraftScale: 1,

  // Unified Pilot OODA & stochastic flying deviations (TR-253 / TR-259; default Ideal [OFF] matches V2.601 bit-exact).
  pilotProfile: 'ideal',
  flyingDeviations: false,
  oodaPerception: false,
  // Verbatim WFO AL 6.2 Annex J CH 3 (310.8 MHz) radio engine & speech bubbles default ON (TR-263; zero flight-track delta when Ideal [OFF]).
  annexJRadio: true,
  // Active CH 3 priority saturation queue (P0-P3), stepped-on contention & WFO clearance consequences (TR-264; Slice 3b).
  vhfClearanceQueue: false,
  showSpeechBubbles: true,
});

// The values a setting may hold besides its type, for createSettings(store, DEFAULTS, { allowed: ALLOWED }).
// The 2D | 3D switch is the ui-kit's shared one, so its values come from there; so are the paints.
export const ALLOWED = /** @type {Record<string, any[]>} */ (/** @type {unknown} */ (Object.freeze({
  view: VIEW_ALLOWED,
  paint: PAINT_OPTIONS.map((o) => o.value),
  graphicsQuality: ['high', 'low'],
  closedPatternBankDeg: [45, 50, 60],
  weather: ['standard', 'hot', 'cold', 'custom'],
  pilotProfile: PILOT_PROFILE_IDS,
})));

// The playback speeds on offer (the spec's "0.25× to 8×"), and the speed the
// bar starts at.
export const SPEEDS = Object.freeze([0.25, 0.5, 1, 2, 4, 8]);

// What each number box accepts (the spec's "Number boxes"), as [min, max].
// Anything else is refused with a message and the last good value stays.
// Keys are settings, or the fields of a route point.
export const LIMITS = Object.freeze({
  windFromDeg: Object.freeze([1, 360]), // degrees true, as a METAR gives it
  windKt: Object.freeze([0, 60]),
  fieldTempC: Object.freeze([-50, 50]), // °C at the field: past the T-6's own operating range both ways
  conflictLatFt: Object.freeze([0, 20000]),
  conflictVertFt: Object.freeze([0, 20000]),
  cautionLatFt: Object.freeze([0, 20000]),
  cautionVertFt: Object.freeze([0, 20000]),
  stackedLatFt: Object.freeze([0, 20000]),
  stackedVertFt: Object.freeze([0, 20000]),
  grobStraightInSpacingFt: Object.freeze([0, 20000]),
  manualRadiusFt: Object.freeze([100, 20000]),
  spawnDelayS: Object.freeze([0, 86400]),
  pointAltFt: Object.freeze([-1000, 20000]),
  pointKias: Object.freeze([40, 400]),
  pointG: Object.freeze([1, 9]),
  closedPatternBankDeg: Object.freeze([30, 60]),
  aircraftScale: Object.freeze([1, 6]),
  randomizeSharePct: Object.freeze([0, 100]),
  busyGrobs: Object.freeze([0, 12]), // Grobs the Busy circuit adds (a dozen keeps the picture readable; an engineering choice)
  pflFirstStageFt: Object.freeze([30, 300]), // the first-stage flare's height, ft above the runway (TR-214): from a flare's height to above TR-110's 200 ft
  // Not in the spec's list; V6's own ranges where it had them.
  photoOpacityPct: Object.freeze([5, 100]),
  photoTrim: Object.freeze([0.8, 1.2]),
  photoEastFt: Object.freeze([-20000, 20000]),
  photoNorthFt: Object.freeze([-20000, 20000]),
});
