// Vetted CYMJ RWY 29L pattern design presets from the TR-277 clean 32-knob multi-objective study
// (the design notes). Results below: the same designs flown again on V2.680 (new aircraft numbers and Traffic fixes), 288 measured sim-hr
// (each design and the published pattern: 36 h Tower on, 36 h Tower off, blind Stage 3 baseSeed=5000). * = clear of chance (95%).
// The designs were picked on older aircraft numbers and are not re-optimised. All three miss the later 90-45 leg-room check.
// Pure data + lookup helpers (DOM-free): feeds both the nested "Pattern Designs (TR-277)" Scenario
// optgroup (setup-panel.js / index.js) and the interactive /i-have-adhd Briefing Slide dialog (design-briefing.js).
// Every candidate enforces TR-277 locks (20 bank/speed/break knobs locked to published CYMJ, >= 2,000 ft final
// spacing per WFO AL6.2, Stage 0 Gate A engine-out glide reachability, and Gate B window-vs-base clearance).

export const PATTERN_DESIGN_PREFIX = 'design:';

/** Shown above every briefing (the owner's ruling: the designs go out marked experimental). */
export const PATTERN_DESIGN_NOTE = Object.freeze({
  lead: 'Experimental, not approved procedures.',
  text: 'These designs were picked on older T-6 numbers. All three are short of room on the 90-45 legs, and no pilot has flown them. All rates below, near misses included, come from this simulator. They are not Moose Jaw\'s real record.',
});

const wrapInputs = (obj) => Object.freeze(
  Object.fromEntries(Object.entries(obj).map(([k, value]) => [k, Object.freeze({ value })])),
);

const ASTRA_BASE_MARKS = Object.freeze({
  upwindAlongFt: Object.freeze({ value: 9419 }),
  crosswindAlongFt: Object.freeze({ value: 21602 }),
  patternDownwindAlongFt: Object.freeze({ value: 7250 }),
});

function makeAstraDesign(name, overrides) {
  return Object.freeze({
    format: 'astra-design',
    version: 1,
    name,
    inputs: wrapInputs({
      runway: '29L',
      side: 'left',
      patternAltFt: 3000,
      initialKias: 180,
      breakRule: 'ct156-headwind',
      breakPastThresholdFt: 2000,
      breakBankDeg: 45,
      perchShortNm: 0.85,
      perchOutFt: 4200,
      finalTurnKias: 100,
      finalTurnRule: 'set-bank-searched-perch',
      finalTurnBankDeg: 30,
      finalRollOutNm: 0.75,
      thresholdKias: 80,
      climbKias: 100,
      climbOutLevel: 'level-until-departure-end',
      climbOutLevelSpeed: 'accelerate-to-pattern-speed',
      climbOutLevelAltFt: 2500,
      crosswindTurnRule: 'height-and-speed',
      crosswindTurnAlongFt: 16500,
      patternDownwindOutFt: 9114,
      patternDownwindKias: 180,
      outerTurnBankDeg: 45,
      wayBack: 'harvard-90-45',
      squareLegFt: 19550,
      fortyFiveLegMeetsFt: 15780,
      straightInBaseFt: 23660,
      straightInAltFt: 2700,
      straightInRejoinKias: 140,
      straightInGlideKias: 100,
      straightInThresholdKias: 80,
      breakoutAltFt: 4000,
      goAround: 'straight-ahead-then-lap',
      latestBreak: 'climb-out-or-departure-end',
      latestBreakFixedFt: 4300,
      climbingTurnBankDeg: 30,
      climbingTurnKias: 90,
      performance: 'CT-102B',
      ...overrides,
    }),
    marks: ASTRA_BASE_MARKS,
  });
}

function makeHarvardDesign(name, overrides) {
  return Object.freeze({
    format: 'harvard-design',
    version: 1,
    name,
    inputs: wrapInputs({
      breakPastThresholdFt: 2000,
      breakBankDeg: 60,
      downwindOutFt: 12152,
      squareLegFt: 19550,
      fortyFiveMeetsFt: 15780,
      finalTurnKias: 120,
      finalTurnBankDeg: 35,
      windowNm: 0.75,
      thresholdKias: 100,
      circuitDownwindRule: 'searched-perch',
      circuitDownwindOutFt: 4000,
      crosswindTurnRule: 'height-and-speed',
      crosswindTurnAlongFt: 24000,
      patternAltFt: 3500,
      straightInAltFt: 2700,
      straightInBaseFt: 23660,
      straightInLevelOutFt: 27977.96050338031,
      breakoutAltFt: 4500,
      ...overrides,
    }),
    marks: Object.freeze({}),
  });
}

/**
 * The three winning TR-277 pattern designs exposed inside Traffic's Scenario dropdown
 * ("Pattern Designs (TR-277)") with full /i-have-adhd briefing slide metadata.
 */
export const PATTERN_DESIGN_PRESETS = Object.freeze([
  Object.freeze({
    id: 'design:m2-f1',
    slug: 'm2-f1',
    label: 'M2 · F1 — Harvard-Locked (Grob + Rules)',
    shortLabel: 'M2 · F1 Harvard-Locked',
    studyTag: 'Mode 2 (22-knob · Harvard Locked)',
    stackLabel: '3,500 / 3,000 ft (500 ft)',
    guardrail: Object.freeze({ pass: true, badge: 'HARVARD NEAR MISSES OVER CAP (0.42 vs 0.32)', tone: 'warn' }),
    about: 'Harvard 100% published CYMJ; Grob climbs straight to 3,000 ft + 2.22 NM xwind + 2,500 ft dissimilar & RULE-07a SI gate · +1.8* ldg/hr · −1.0* breakouts/hr · near misses unchanged.',
    tldr: 'No change to how the Harvard flies. A new Grob climb-out and stricter Tower rules for Grob straight-ins add 1.8 landings/hr* and save 1 breakout/hr*. CH 3 is slightly busier (+0.7 points*). Total near misses are about the same (0.53 vs 0.56/hr), but Harvard-on-Harvard ones are over the study cap (0.42 vs 0.32/hr).',
    kpis: Object.freeze([
      Object.freeze({ label: 'True NMAC · Cols', value: '0.53/hr', delta: 'vs 0.56 (chance) · 0 cols', tone: 'neutral' }),
      Object.freeze({ label: 'Tower HITL · CH 3', value: '40.9/hr', delta: '+3.4 (chance) · 37.1% (+0.7%*)', tone: 'warn' }),
      Object.freeze({ label: 'Landings · Alpha', value: '49.3/hr', delta: '+1.8* ldg/hr · 255 s', tone: 'good' }),
      Object.freeze({ label: 'Tower-OFF NMAC', value: '0.67/hr', delta: 'vs 0.58 (chance)', tone: 'neutral' }),
    ]),
    ohbPerf: Object.freeze({
      harvard: Object.freeze({ lapSec: 416.9, lapPct: 0.0, fuelLb: 43.6, fuelPct: 0.0 }),
      grob: Object.freeze({ lapSec: 431.0, lapPct: -6.2, fuelLb: 20.2, fuelPct: -7.9 }),
    }),
    whyBullets: Object.freeze([
      'Leaves CT-156 Harvard 100% on published CYMJ lines, altitudes, and speeds (zero Harvard order changes).',
      'Grob climbs straight to 3,000 ft (no 2,500 ft flat spot) and turns crosswind early at a fixed 2.22 NM ground point, clearing upwind before faster Harvards catch up.',
      'Tighter Grob OHB square/45° (3.00 / 2.25 NM) and deeper 4.25 NM SI base at 2,800 ft spread out the south rejoin corner, but the Grob square misses the later 90-45 leg-room check (squeezed).',
      'Adds 2,500 ft dissimilar final spacing (WFO:S2.404) and RULE-07a Tower OHB-projection Grob SI gating (5,500 ft) to keep slow Grobs from cutting across perching Harvards.',
    ]),
    diffs: Object.freeze([
      Object.freeze({ scope: 'Harvard (CT-156)', param: 'All geometry & altitudes', baseline: 'Published CYMJ (3,500 ft)', candidate: '100% Unchanged', change: 'Locked' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Climb-out level rule', baseline: 'Level 2,500 ft to dep end', candidate: 'Climb straight to 3,000 ft', change: 'Rule changed' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Crosswind turn rule', baseline: 'At pattern alt & speed', candidate: 'Fixed ground point · 2.22 NM', change: '−0.49 NM' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'OHB square / 45° join', baseline: '3.22 / 2.60 NM', candidate: '3.00 / 2.25 NM', change: '−0.22 / −0.35 NM' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Straight-in base & alt', baseline: '3.89 NM · 2,700 ft', candidate: '4.25 NM · 2,800 ft', change: '+0.36 NM · +100 ft' }),
      Object.freeze({ scope: 'Orders / Tower', param: 'Dissimilar final spacing (WFO:S2.404)', baseline: '2,000 ft (same)', candidate: '2,500 ft', change: '+500 ft' }),
      Object.freeze({ scope: 'Orders / Tower', param: 'Grob SI approval & RULE-07a', baseline: '2,000 ft SI-only', candidate: '5,500 ft + OHB projection', change: '+3,500 ft · RULE-07a' }),
    ]),
    charts: Object.freeze({
      planUrl: './data/traffic-designs/m2-f1-plan.png',
      vertUrl: './data/traffic-designs/m2-f1-vert.png',
    }),
    astraDesign: makeAstraDesign('M2 F1 — Harvard-Locked — Grob', {
      climbOutLevel: 'straight-to-pattern-height',
      crosswindTurnRule: 'ground-point',
      crosswindTurnAlongFt: 13500,
      squareLegFt: 18228,
      fortyFiveLegMeetsFt: 13671,
      straightInBaseFt: 25823,
      straightInAltFt: 2800,
    }),
    harvardDesign: null,
    policy: Object.freeze({
      grobExtendUnderHarvardFinal: 'breakout_level',
      towerGrobSiPolicy: 'si_plus_ohb_predict',
      towerGrobSiCircuitCap: 3,
      towerEarlyPflHold: 'low_key',
      climbOutOvertakePolicy: 'none',
      finalSpacingFt: 2000,
      dissimilarFinalSpacingFt: 2500,
      grobStraightInSpacingFt: 5500,
      harvardLaterBreak: true,
    }),
  }),

  Object.freeze({
    id: 'design:m3-f3',
    slug: 'm3-f3',
    label: 'M3 · F3 — Balanced Knee (4,500 / 3,900 ft)',
    shortLabel: 'M3 · F3 Balanced Knee',
    studyTag: 'Mode 3 (32-knob · Joint H + G)',
    stackLabel: '4,500 / 3,900 ft (600 ft)',
    guardrail: Object.freeze({ pass: true, badge: 'KPI GUARDRAILS PASS · LEG ROOM TIGHT', tone: 'warn' }),
    about: 'Raises stack to 4,500 / 3,900 ft so Grob flies a glidable 2.50 NM downwind outside Harvard + right-offset climb-out · −6.3* HITL/hr · −3.1%* CH 3 · landings held.',
    tldr: 'Best all-round result of the three. Raises both patterns (Harvard 4,500 ft, Grob 3,900 ft) and puts the Grob on a 2.50 NM downwind outside the Harvard, within glide range. Cuts Tower calls by 6.3/hr* and CH 3 busy time by 3.1 points*, with landings about the same. Near misses were fewer (0.33 vs 0.56/hr), but that could be chance.',
    kpis: Object.freeze([
      Object.freeze({ label: 'True NMAC · Cols', value: '0.33/hr', delta: 'vs 0.56 (chance) · 0 cols', tone: 'neutral' }),
      Object.freeze({ label: 'Tower HITL · CH 3', value: '31.2/hr', delta: '−6.3* HITL · 33.3% (−3.1%*)', tone: 'good' }),
      Object.freeze({ label: 'Landings · Alpha', value: '47.3/hr', delta: '−0.3 (chance) · 220 s', tone: 'neutral' }),
      Object.freeze({ label: 'Tower-OFF NMAC', value: '0.47/hr', delta: 'vs 0.58 (chance)', tone: 'neutral' }),
    ]),
    ohbPerf: Object.freeze({
      harvard: Object.freeze({ lapSec: 457.5, lapPct: 9.7, fuelLb: 50.3, fuelPct: 15.2 }),
      grob: Object.freeze({ lapSec: 460.7, lapPct: 0.3, fuelLb: 22.4, fuelPct: 2.6 }),
    }),
    whyBullets: Object.freeze([
      'Higher 4,500 / 3,900 ft stack (600 ft separation; 5,000 / 4,500 ft breakouts) gives Grob full engine-out glide reach from a 2.50 NM downwind outside Harvard\'s 2.00 NM downwind.',
      'Harvard right-offset climb toward 29R when overtaking a climbing Grob eases the departure-corridor pinch; Hold-Short Alpha waits are unchanged.',
      'Fixed crosswind ground points (1.97 NM Grob, 3.95 NM Harvard) and staggered OHB square/45° legs keep both outer circuits from merging blindly.',
      '3,500 ft final spacing + 2,500 ft dissimilar spacing keeps Tower HITL down −6.3/hr* and CH 3 busy down −3.1%* above the landing-rate floor. It misses the later 90-45 leg-room check: both squares are squeezed.',
    ]),
    diffs: Object.freeze([
      Object.freeze({ scope: 'Harvard (CT-156)', param: 'Pattern / breakout alt', baseline: '3,500 / 4,500 ft', candidate: '4,500 / 5,000 ft', change: '+1,000 / +500 ft' }),
      Object.freeze({ scope: 'Harvard (CT-156)', param: 'Window & OHB square/45°', baseline: '0.75 · 3.22 / 2.60 NM', candidate: '0.625 · 4.75 / 3.25 NM', change: '−0.13 · +1.53 / +0.65 NM' }),
      Object.freeze({ scope: 'Harvard (CT-156)', param: 'Straight-in base & alt', baseline: '3.89 NM · 2,700 ft', candidate: '5.50 NM · 2,600 ft', change: '+1.61 NM · −100 ft' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Pattern / breakout alt', baseline: '3,000 / 4,000 ft', candidate: '3,900 / 4,500 ft', change: '+900 / +500 ft' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Outer downwind width', baseline: '1.50 NM (inside H)', candidate: '2.50 NM (outside H)', change: '+1.00 NM' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Crosswind & window', baseline: 'Alt/spd · 0.75 NM', candidate: 'Fixed 1.97 NM · 0.625 NM', change: '−0.74 · −0.13 NM' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'OHB square/45° & SI base', baseline: '3.22 / 2.60 · 3.89 NM', candidate: '3.75 / 1.75 · 4.75 NM', change: 'Staggered join' }),
      Object.freeze({ scope: 'Orders / Tower', param: 'Final / dissimilar spacing', baseline: '2,000 / 2,000 ft', candidate: '3,500 / 2,500 ft', change: '+1,500 / +500 ft' }),
      Object.freeze({ scope: 'Orders / Tower', param: 'Climb-out overtake', baseline: 'None (centerline)', candidate: 'Harvard right-offset toward 29R', change: 'Rule changed' }),
    ]),
    charts: Object.freeze({
      planUrl: './data/traffic-designs/m3-f3-plan.png',
      vertUrl: './data/traffic-designs/m3-f3-vert.png',
    }),
    astraDesign: makeAstraDesign('F3 — Balanced Knee (Utopia) — Grob', {
      patternAltFt: 3900,
      finalRollOutNm: 0.625,
      climbOutLevel: 'level-until-departure-end',
      climbOutLevelSpeed: 'hold-climb-speed',
      climbOutLevelAltFt: 2700,
      crosswindTurnRule: 'ground-point',
      crosswindTurnAlongFt: 12000,
      patternDownwindOutFt: 15190,
      squareLegFt: 22785,
      fortyFiveLegMeetsFt: 10633,
      straightInBaseFt: 28861,
      straightInAltFt: 2900,
      breakoutAltFt: 4500,
    }),
    harvardDesign: makeHarvardDesign('F3 — Balanced Knee (Utopia) — Harvard', {
      downwindOutFt: 12152,
      squareLegFt: 28861,
      fortyFiveMeetsFt: 19747,
      windowNm: 0.625,
      crosswindTurnRule: 'ground-point',
      crosswindTurnAlongFt: 24000,
      patternAltFt: 4500,
      straightInAltFt: 2600,
      straightInBaseFt: 33418,
      breakoutAltFt: 5000,
    }),
    policy: Object.freeze({
      grobExtendUnderHarvardFinal: 'breakout_level',
      towerGrobSiPolicy: 'si_only',
      towerGrobSiCircuitCap: 3,
      towerEarlyPflHold: 'low_key',
      climbOutOvertakePolicy: 'offset_climb_right',
      finalSpacingFt: 3500,
      dissimilarFinalSpacingFt: 2500,
      grobStraightInSpacingFt: 2000,
      harvardLaterBreak: true,
    }),
  }),

  Object.freeze({
    id: 'design:m3-f1',
    slug: 'm3-f1',
    label: 'M3 · F1 — Concentric Split',
    shortLabel: 'M3 · F1 Concentric',
    studyTag: 'Mode 3 (32-knob · Joint H + G)',
    stackLabel: '3,750 / 3,200 ft (550 ft)',
    guardrail: Object.freeze({ pass: false, badge: '40.7 vs 42.8 LDG/HR (−2.1)', tone: 'warn' }),
    about: 'Concentric split: Grob tight inside (0.625 NM window / 1.5 NM DW) & Harvard outside (1.25 NM window / 3.0 NM DW) · −8.5* HITL/hr · −5.6%* CH 3 · but −6.8* ldg/hr.',
    tldr: 'Lowest workload, fewest landings. Separates the two final turns (Grob window inside at 0.625 NM, Harvard outside at 1.25 NM). Cuts Tower calls by 8.5/hr* and CH 3 busy time by 5.6 points*, but loses 6.8 landings/hr* (40.7 vs 47.5), below the study floor of 42.8. Near misses were fewer (0.36 vs 0.56/hr), but that could be chance.',
    kpis: Object.freeze([
      Object.freeze({ label: 'True NMAC · Cols', value: '0.36/hr', delta: 'vs 0.56 (chance) · 0 cols', tone: 'neutral' }),
      Object.freeze({ label: 'Tower HITL · CH 3', value: '29.0/hr', delta: '−8.5* HITL · 30.8% (−5.6%*)', tone: 'good' }),
      Object.freeze({ label: 'Landings · Alpha', value: '40.7/hr', delta: '−2.1 vs 90% floor · 165 s (−57 s*)', tone: 'warn' }),
      Object.freeze({ label: 'Tower-OFF NMAC', value: '0.53/hr', delta: 'vs 0.58 (chance)', tone: 'neutral' }),
    ]),
    ohbPerf: Object.freeze({
      harvard: Object.freeze({ lapSec: 530.7, lapPct: 27.3, fuelLb: 55.3, fuelPct: 26.7 }),
      grob: Object.freeze({ lapSec: 503.7, lapPct: 9.6, fuelLb: 24.7, fuelPct: 13.1 }),
    }),
    whyBullets: Object.freeze([
      'Concentric window & downwind separation: Grob stays tight inside (0.625 NM window, 1.50 NM DW, 3,200 ft) while Harvard wraps cleanly outside (1.25 NM window, 3.00 NM DW, 3,750 ft).',
      'Separating the two windows by 0.625 NM keeps Grobs and Harvards from rolling out of final turns on the same patch of sky.',
      'Early RULE-06 High-Key Alpha PFL holds + 3,000 ft final spacing + 5,500 ft Grob SI spacing cut VHF workload (−5.6%* CH 3 busy) and Tower interventions (−8.5/hr*).',
      'Trade-off: Harvard\'s wider 3.00 NM downwind adds ~69 s per lap (40.7 vs 42.8 ldg/hr floor). It misses the later 90-45 leg-room check: both squares are squeezed.',
    ]),
    diffs: Object.freeze([
      Object.freeze({ scope: 'Harvard (CT-156)', param: 'Pattern alt & downwind', baseline: '3,500 ft · 2.00 NM', candidate: '3,750 ft · 3.00 NM', change: '+250 ft · +1.00 NM' }),
      Object.freeze({ scope: 'Harvard (CT-156)', param: 'Window distance', baseline: '0.75 NM', candidate: '1.25 NM (outside G)', change: '+0.50 NM' }),
      Object.freeze({ scope: 'Harvard (CT-156)', param: 'OHB square / 45° & SI base', baseline: '3.22 / 2.60 · 3.89 NM', candidate: '4.50 / 4.25 · 4.75 NM', change: '+1.28 / +1.65 · +0.86 NM' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Pattern / climb / SI alt', baseline: '3,000 / 2,500 / 2,700 ft', candidate: '3,200 / 2,700 / 3,000 ft', change: '+200 / +200 / +300 ft' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Window & OHB square/45°', baseline: '0.75 · 3.22 / 2.60 NM', candidate: '0.625 · 3.00 / 2.25 NM', change: '−0.13 · −0.22 / −0.35 NM' }),
      Object.freeze({ scope: 'Grob (CT-102B)', param: 'Crosswind & SI base', baseline: 'Alt/spd · 3.89 NM', candidate: 'Fixed 4.44 NM · 5.00 NM', change: '+1.73 · +1.11 NM' }),
      Object.freeze({ scope: 'Orders / Tower', param: 'Final / Grob SI spacing', baseline: '2,000 / 2,000 ft', candidate: '3,000 / 5,500 ft', change: '+1,000 / +3,500 ft' }),
      Object.freeze({ scope: 'Orders / Tower', param: 'Alpha PFL hold (RULE-06)', baseline: 'At Low Key', candidate: 'Early at High Key', change: 'Rule changed' }),
    ]),
    charts: Object.freeze({
      planUrl: './data/traffic-designs/m3-f1-plan.png',
      vertUrl: './data/traffic-designs/m3-f1-vert.png',
    }),
    astraDesign: makeAstraDesign('M3 F1 — Concentric Split — Grob', {
      patternAltFt: 3200,
      finalRollOutNm: 0.625,
      climbOutLevel: 'level-until-departure-end',
      climbOutLevelSpeed: 'accelerate-to-pattern-speed',
      climbOutLevelAltFt: 2700,
      crosswindTurnRule: 'ground-point',
      crosswindTurnAlongFt: 27000,
      patternDownwindOutFt: 9114,
      squareLegFt: 18228,
      fortyFiveLegMeetsFt: 13671,
      straightInBaseFt: 30380,
      straightInAltFt: 3000,
      breakoutAltFt: 4000,
    }),
    harvardDesign: makeHarvardDesign('M3 F1 — Concentric Split — Harvard', {
      downwindOutFt: 18228,
      squareLegFt: 27342,
      fortyFiveMeetsFt: 25823,
      windowNm: 1.25,
      crosswindTurnRule: 'height-and-speed',
      crosswindTurnAlongFt: 15000,
      patternAltFt: 3750,
      straightInAltFt: 2700,
      straightInBaseFt: 28861,
      breakoutAltFt: 4500,
    }),
    policy: Object.freeze({
      grobExtendUnderHarvardFinal: 'breakout_level',
      towerGrobSiPolicy: 'si_only',
      towerGrobSiCircuitCap: 3,
      towerEarlyPflHold: 'high_key',
      climbOutOvertakePolicy: 'none',
      finalSpacingFt: 3000,
      dissimilarFinalSpacingFt: 0,
      grobStraightInSpacingFt: 5500,
      harvardLaterBreak: true,
    }),
  }),
]);

/** True when `id` names one of the nested TR-277 pattern design scenarios. */
export function isPatternDesignId(id) {
  return typeof id === 'string' && id.startsWith(PATTERN_DESIGN_PREFIX);
}

/** Returns the frozen preset for `id`, or null when not found. */
export function patternDesignById(id) {
  if (!isPatternDesignId(id)) return null;
  return PATTERN_DESIGN_PRESETS.find((d) => d.id === id) ?? null;
}
