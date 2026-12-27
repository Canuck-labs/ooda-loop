// Single source of truth for Traffic Sim manoeuvres, standing, authority and tags (Lean Option B, TR-228).
//
// Zero-import leaf module (out-degree 0, cycle-free like types.js): every flown manoeuvre declares its ID,
// command, right-of-way standing by phase, Layer 1/2 participation, behaviour-card wording, callsign tag
// formatting (`BUG-04`), and Pilot-Visual vs. Tower-HITL authority default in one frozen table.
// Nothing here flies an aircraft, imports another module, or touches the DOM.

/** Authority layer for Phase 2 procedural vs. Tower HITL separation (TR-228; PR #1137 boundary). */
export const AUTHORITY = Object.freeze({
  /** Repeatable pilot procedural action — may only react to traffic the pilot can visually acquire (TR-222 blind cone). */
  PILOT_VISUAL: 'pilot_visual',
  /** Active Tower intervention — full airfield sight, explicitly billed to Purple HITL workload. */
  TOWER_HITL: 'tower_hitl',
  /** Last-second collision avoidance (Layer 2 skill bank-away / flinch / move-over). */
  PILOT_SKILL: 'pilot_skill',
});

/**
 * Active baseline policy knobs (TR-228, expanded opt-in by TR-275 Phase 2 optimizer).
 * Every knob defaults to exact V2.635 behavior (`verify.mjs` 5/5 bit-exact SHA-1 parity).
 */
export const POLICY_DEFAULTS = Object.freeze({
  /** RULE-05 baseline: Grob on EXTEND_FLOWN breaks out level at 3,000 ft (TR-193 (1) holdLevel) when Harvard final_turn penetrates 500x500 ft. */
  grobExtendUnderHarvardFinal: 'breakout_level',
  /** RULE-07a baseline: realistic human Tower checks traffic already on/turning onto Straight-In only (no 4-min OHB crystal ball). */
  towerGrobSiPolicy: 'si_only',
  /** RULE-07a opt-in circuit cap (est., int 2..8): refuse Grob SI when active inner-circuit/final/SI count >= cap under 'si_plus_circuit_cap'. */
  towerGrobSiCircuitCap: 3,
  /** RULE-06 baseline: Hold-Short Alpha holds for active PFL at/below Low Key ('low_key') vs. High Key ('high_key'). */
  towerEarlyPflHold: 'low_key',
  /** Opt-in climb-out overtake policy: 'none' (baseline) vs. 'offset_climb_right' (faster Harvard >= 100 ft AGL offsets right behind slower Grob). */
  climbOutOvertakePolicy: 'none',
  /** WFO day minimum spacing on final / downwind (ft, range 1500..4000; TR-R18). */
  finalSpacingFt: 2000,
  /** WFO:S2.404 dissimilar final spacing when faster CT-156 trails slower CT-102B (0 = same as finalSpacingFt, or 2000..5000 ft). */
  dissimilarFinalSpacingFt: 0,
  /** TR-184 Grob straight-in approval spacing minimum (ft, range 1000..8000). */
  grobStraightInSpacingFt: 2000,
  /** TR-212 Harvard later-break spacing on initial (boolean, default true). */
  harvardLaterBreak: true,
  /** RULE-07b (est.): aligned final gap threshold for logging a tight Grob SI approval as Purple HITL (si_approved_busy), ft. */
  siApprovedBusyMaxGapFt: 3500,
  /** RULE-07b (est.): threshold-arrival delta for logging a tight Grob SI approval as Purple HITL (si_approved_busy), s. */
  siApprovedBusyMaxArrivalDeltaSec: 25,
});

/** Allowed categorical values for Phase 2 opt-in policy knobs (TR-275). */
export const POLICY_ENUMS = Object.freeze({
  grobExtendUnderHarvardFinal: Object.freeze(['breakout_level', 'extend_past_clear']),
  towerGrobSiPolicy: Object.freeze(['si_only', 'si_plus_circuit_cap', 'si_plus_ohb_predict']),
  towerEarlyPflHold: Object.freeze(['low_key', 'high_key']),
  climbOutOvertakePolicy: Object.freeze(['none', 'offset_climb_right']),
});

const POLICY_HAS_OWN = Object.prototype.hasOwnProperty;
const POLICY_FORBIDDEN_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

/**
 * Validates and normalizes an untrusted policy override object against `POLICY_DEFAULTS` and `POLICY_ENUMS` (TR-275).
 * Safely rejects prototype-pollution keys, clamps/validates numeric ranges, falls back to `POLICY_DEFAULTS` for
 * invalid/missing values, and returns a clean frozen plain object with all 9 tunable policy keys.
 */
export function normalizePolicy(raw) {
  const isPlain = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  const readOwn = (key) => {
    if (!isPlain || POLICY_FORBIDDEN_KEYS.has(key) || !POLICY_HAS_OWN.call(raw, key)) return undefined;
    return raw[key];
  };
  const pickEnum = (key) => {
    const v = readOwn(key);
    return typeof v === 'string' && POLICY_ENUMS[key].includes(v) ? v : POLICY_DEFAULTS[key];
  };
  const rawCap = readOwn('towerGrobSiCircuitCap');
  const towerGrobSiCircuitCap = typeof rawCap === 'number' && Number.isInteger(rawCap) && rawCap >= 2 && rawCap <= 8
    ? rawCap
    : POLICY_DEFAULTS.towerGrobSiCircuitCap;
  const rawFinal = readOwn('finalSpacingFt');
  const finalSpacingFt = typeof rawFinal === 'number' && Number.isFinite(rawFinal) && rawFinal >= 1500 && rawFinal <= 4000
    ? rawFinal
    : POLICY_DEFAULTS.finalSpacingFt;
  const rawDiss = readOwn('dissimilarFinalSpacingFt');
  const dissimilarFinalSpacingFt = typeof rawDiss === 'number' && Number.isFinite(rawDiss) && (rawDiss === 0 || (rawDiss >= 2000 && rawDiss <= 5000))
    ? rawDiss
    : POLICY_DEFAULTS.dissimilarFinalSpacingFt;
  const rawGrobSi = readOwn('grobStraightInSpacingFt');
  const grobStraightInSpacingFt = typeof rawGrobSi === 'number' && Number.isFinite(rawGrobSi) && rawGrobSi >= 1000 && rawGrobSi <= 8000
    ? rawGrobSi
    : POLICY_DEFAULTS.grobStraightInSpacingFt;
  const rawLaterBreak = readOwn('harvardLaterBreak');
  const harvardLaterBreak = typeof rawLaterBreak === 'boolean' ? rawLaterBreak : POLICY_DEFAULTS.harvardLaterBreak;

  return Object.freeze({
    grobExtendUnderHarvardFinal: pickEnum('grobExtendUnderHarvardFinal'),
    towerGrobSiPolicy: pickEnum('towerGrobSiPolicy'),
    towerGrobSiCircuitCap,
    towerEarlyPflHold: pickEnum('towerEarlyPflHold'),
    climbOutOvertakePolicy: pickEnum('climbOutOvertakePolicy'),
    finalSpacingFt,
    dissimilarFinalSpacingFt,
    grobStraightInSpacingFt,
    harvardLaterBreak,
  });
}

/** True when every tunable key in `policy` equals `POLICY_DEFAULTS` (or when `policy` is null/empty). */
export function isDefaultPolicy(policy) {
  if (!policy || typeof policy !== 'object') return true;
  const p = normalizePolicy(policy);
  return (
    p.grobExtendUnderHarvardFinal === POLICY_DEFAULTS.grobExtendUnderHarvardFinal
    && p.towerGrobSiPolicy === POLICY_DEFAULTS.towerGrobSiPolicy
    && p.towerGrobSiCircuitCap === POLICY_DEFAULTS.towerGrobSiCircuitCap
    && p.towerEarlyPflHold === POLICY_DEFAULTS.towerEarlyPflHold
    && p.climbOutOvertakePolicy === POLICY_DEFAULTS.climbOutOvertakePolicy
    && p.finalSpacingFt === POLICY_DEFAULTS.finalSpacingFt
    && p.dissimilarFinalSpacingFt === POLICY_DEFAULTS.dissimilarFinalSpacingFt
    && p.grobStraightInSpacingFt === POLICY_DEFAULTS.grobStraightInSpacingFt
    && p.harvardLaterBreak === POLICY_DEFAULTS.harvardLaterBreak
  );
}

/** Canonical flown-route IDs across the Traffic Sim. */
export const FLOWN_ID = Object.freeze({
  FLY_THROUGH: 'FLY_THROUGH_FLOWN',
  GO_AROUND: 'GO_AROUND_FLOWN',
  LOW_APPROACH: 'LOW_APPROACH_FLOWN',
  MOVE_OVER: 'MOVE_OVER_FLOWN',
  BREAKOUT: 'BREAKOUT_FLOWN',
  CLIMB: 'CLIMB_FLOWN',
  FLINCH: 'FLINCH_FLOWN',
  EXTEND: 'EXTEND_FLOWN',
  BREAK_LATER: 'BREAK_LATER_FLOWN',
  MOVE_OVER_BREAK: 'MOVE_OVER_BREAK_FLOWN',
  STRAIGHT_IN: 'STRAIGHT_IN_FLOWN',
  CLOSED: 'CLOSED_FLOWN',
  ASTRA_OVERHEAD: 'ASTRA_OVERHEAD_FLOWN',
  HIGH_KEY: 'HIGH_KEY_FLOWN',
});

/**
 * A pattern phase's right-of-way standing (BUG-13: explicit 'crosswind' and 'closed_pattern' so neither falls
 * through into 'climb_out', reserving 'climb_out' strictly for climb / touch-and-go).
 */
export function phaseStanding(phase) {
  switch (phase) {
    case 'initial': return 'initial';
    case 'break': return 'break';
    case 'downwind': return 'inner_downwind';
    case 'final_turn': return 'final_turn';
    case 'final': return 'final';
    case 'gulap': return 'straight_in';
    case 'outer_downwind':
    case 'rejoin':
      return 'outer_downwind';
    case 'crosswind': return 'crosswind';
    case 'closed_pattern': return 'closed_pattern';
    case 'climb':
    case 'climb_out':
    case 'touch_and_go':
      return 'climb_out';
    default: return 'climb_out';
  }
}

/**
 * Q4 (the owner's ruling): during the runway pass ('go_around'), stay 'going_around' (BANK_AWAY_ONLY);
 * once climbing/turning past the departure end ('climb' / 'crosswind' / 'outer_downwind'), return to normal pattern standing!
 */
const runwayPassStanding = (phase) => (phase === 'climb' || phase === 'crosswind' || phase === 'outer_downwind'
  ? phaseStanding(phase) : 'going_around');

/** Right-of-way standing sets shared across deconflict.js and sim.js. */
export const ON_FINAL = Object.freeze(new Set(['final', 'final_turn', 'straight_in']));
export const IN_PATTERN = Object.freeze(new Set([
  'initial', 'break', 'inner_downwind', 'final_turn', 'final',
  'outer_downwind', 'crosswind', 'closed_pattern', 'climb_out',
]));

/** Level pattern/SI/breakout phases eligible for student altitude-hold wander (TR-225, est.; single copy shared by path-follower.js and deconflict.js). */
export const LEVEL_WANDER_PHASES = Object.freeze(new Set([
  'initial', 'break', 'downwind', 'outer_downwind', 'crosswind', 'route', 'breakout', 'straight_in',
]));
/** Only these standings may be assigned a Layer 1 give-way move. */
export const CAN_MOVE = Object.freeze(new Set([...IN_PATTERN, 'joining', 'straight_in', 'fly_through']));
/** Never assigned a Layer 1 move, but keep Layer 2 bank-away collision avoidance active (TR-159, TR-219, TR-223, BUG-14). */
export const BANK_AWAY_ONLY = Object.freeze(new Set([
  'pfl', 'going_around', 'move_over_break', 'breakout', 'climb_high_key',
]));
/**
 * Standings that represent an active Layer 1 separation manoeuvre already underway (BUG-16):
 * byType() must NOT swap a Layer 1 move onto the right-of-way holder when the giver is already
 * separating, eliminating 0.5 s mutual-breakout swaps.
 */
export const ACTIVE_SEPARATION_STANDINGS = Object.freeze(new Set([
  'breakout', 'going_around', 'move_over_break', 'fly_through',
]));

/**
 * Frozen manoeuvre table: every flown manoeuvre's command, standing(phase), behaviour descriptor, and authority.
 * Keyed by FLOWN_ID.
 */
export const MANOEUVRES = Object.freeze({
  [FLOWN_ID.FLY_THROUGH]: Object.freeze({
    flownId: FLOWN_ID.FLY_THROUGH,
    kind: 'move',
    command: 'fly_through',
    // BUG-01 & BUG-10: keep 'fly_through' standing straight ahead AND through the 90 deg left crosswind turn
    // until established on outer_downwind, so Rule R2 (downwind over fly-through) fires cleanly.
    standing: (phase) => (phase === 'outer_downwind' ? 'outer_downwind' : 'fly_through'),
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    // TR-241 (the owner's ruling): clear fly-through tag back to normal pattern on turning crosswind.
    behaviour: (a, { own } = {}) => (
      a.phase === 'crosswind' || a.phase === 'outer_downwind'
        ? { pattern: own ?? (a.siPattern ? 'SI' : 'OHB'), next: null, stage: 'outer', short: true }
        : { pattern: 'FLY-THROUGH', next: 'outer downwind next', stage: 'outer' }
    ),
  }),
  [FLOWN_ID.GO_AROUND]: Object.freeze({
    flownId: FLOWN_ID.GO_AROUND,
    kind: 'move',
    command: 'go_around',
    standing: runwayPassStanding,
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    // TR-241 (the owner's ruling): clear go-around tag past departure end (climbing normally on pattern).
    behaviour: (a, { own } = {}) => (
      a.phase !== 'go_around'
        ? { pattern: own ?? (a.siPattern ? 'SI' : 'OHB'), next: null, stage: a.phase === 'climb' ? 'upwind' : 'outer', short: true }
        : { pattern: 'GO-AROUND', next: 'outer downwind next', stage: 'go_around' }
    ),
  }),
  [FLOWN_ID.LOW_APPROACH]: Object.freeze({
    flownId: FLOWN_ID.LOW_APPROACH,
    kind: 'move',
    command: 'low_approach',
    standing: runwayPassStanding,
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    // TR-241 & TR-260: centerline low approach clears at departure end (or end of departure level-hold); offset low approach clears once back on centerline or crosswind.
    behaviour: (a, { own, backOnCenterline } = {}) => {
      const isOffset = Math.abs(a.flown?.sideFt ?? 0) >= 250;
      const depHolding = Boolean(a.flown?.depHold && (a.distFt ?? 0) < (a.flown?.depHoldEndFt ?? 0));
      const holdBack = Number.isFinite(a.flown?.holdOffsetUntilAlongFt) && (a.distFt ?? 0) < 2000;
      const done = !depHolding && (isOffset
        ? (a.phase === 'crosswind' || a.phase === 'outer_downwind' || (a.phase === 'climb' && !holdBack && Boolean(backOnCenterline) && a.spacing?.deconflict?.move !== 'tower_offset_rejoin'))
        : (a.phase !== 'go_around'));
      return done
        ? { pattern: own ?? (a.siPattern ? 'SI' : 'OHB'), next: null, stage: a.phase === 'climb' ? 'upwind' : 'outer', short: true }
        : { pattern: 'LOW APPROACH', next: 'outer downwind next', stage: 'go_around' };
    },
  }),
  [FLOWN_ID.MOVE_OVER]: Object.freeze({
    flownId: FLOWN_ID.MOVE_OVER,
    kind: 'move',
    command: 'move_over',
    standing: runwayPassStanding,
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    // TR-241 & TR-260: move-over clears once back on centerline past departure end (after sliding offset, and not held offset by Tower) or on crosswind.
    behaviour: (a, { own, backOnCenterline } = {}) => {
      const holdBack = Number.isFinite(a.flown?.holdOffsetUntilAlongFt) && (a.distFt ?? 0) < 2000;
      const done = a.phase === 'crosswind' || a.phase === 'outer_downwind'
        || (a.phase === 'climb' && !holdBack && Boolean(backOnCenterline) && a.spacing?.deconflict?.move !== 'tower_offset_rejoin');
      return done
        ? { pattern: own ?? (a.siPattern ? 'SI' : 'OHB'), next: null, stage: a.phase === 'climb' ? 'upwind' : 'outer', short: true }
        : { pattern: 'MOVE OVER', next: 'outer downwind next', stage: 'go_around' };
    },
  }),
  [FLOWN_ID.BREAKOUT]: Object.freeze({
    flownId: FLOWN_ID.BREAKOUT,
    kind: 'move',
    command: 'breakout',
    // TR-242 (the owner's ruling): once turning back on the rejoin line (phase === 'rejoin'), standing becomes 'joining'
    // so pattern traffic has right of way over returning breakout aircraft (refined by Outer Downwind T-intersection in deconflict.js).
    standing: (phase) => (phase === 'rejoin' ? 'joining' : 'breakout'),
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    // TR-241 (the owner's ruling): once in the breakout area turning back (phase === 'rejoin'), show [REJOINING].
    behaviour: (a) => (
      a.phase === 'rejoin'
        ? { pattern: 'REJOINING', next: null, stage: 'outer', short: true }
        : { pattern: 'BREAKOUT', next: 'rejoin next', stage: 'breakout' }
    ),
  }),
  [FLOWN_ID.CLIMB]: Object.freeze({
    flownId: FLOWN_ID.CLIMB,
    kind: 'move',
    command: 'breakout',
    standing: () => 'manoeuvring',
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    behaviour: () => ({ pattern: 'BREAKOUT', next: 'rejoin next', stage: 'breakout' }),
  }),
  [FLOWN_ID.FLINCH]: Object.freeze({
    flownId: FLOWN_ID.FLINCH,
    kind: 'move',
    command: 'breakout',
    standing: () => 'manoeuvring',
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_SKILL,
    behaviour: () => ({ pattern: 'BREAKOUT', next: 'rejoin next', stage: 'breakout' }),
  }),
  [FLOWN_ID.EXTEND]: Object.freeze({
    flownId: FLOWN_ID.EXTEND,
    kind: 'move',
    command: null,
    standing: (phase) => phaseStanding(phase),
    isSpacing: true,
    activeSeparation: false,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    behaviour: (a, { own }) => {
      const isFt = a.phase === 'final_turn' || a.phase === 'final';
      if (own) return { pattern: own, next: null, stage: isFt ? 'final' : 'inner_downwind', short: true };
      const tag = a.siPattern ? 'SI' : (isFt ? 'FT' : 'DW');
      return { pattern: tag, next: null, stage: isFt ? 'final' : 'inner_downwind' };
    },
  }),
  [FLOWN_ID.BREAK_LATER]: Object.freeze({
    flownId: FLOWN_ID.BREAK_LATER,
    kind: 'move',
    command: null,
    standing: (phase) => phaseStanding(phase),
    isSpacing: true,
    activeSeparation: false,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    // BUG-30: explicit behaviour branch so BREAK_LATER_FLOWN never falls through to 'BREAKOUT'.
    behaviour: (a, { own }) => {
      const stage = a.phase === 'break' ? 'break' : a.phase === 'downwind' ? 'inner_downwind' : 'initial';
      return { pattern: own ?? 'OHB', next: null, stage, short: true };
    },
  }),
  [FLOWN_ID.MOVE_OVER_BREAK]: Object.freeze({
    flownId: FLOWN_ID.MOVE_OVER_BREAK,
    kind: 'move',
    command: null,
    standing: () => 'move_over_break',
    isSpacing: false,
    activeSeparation: true,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    // BUG-30: explicit behaviour branch so MOVE_OVER_BREAK_FLOWN keeps proper pattern stage/config instead of 'BREAKOUT'.
    behaviour: (a, { own }) => {
      const stage = a.phase === 'break' ? 'break' : a.phase === 'downwind' ? 'inner_downwind' : 'initial';
      return { pattern: own ?? 'OHB', next: null, stage, short: true };
    },
  }),
  [FLOWN_ID.STRAIGHT_IN]: Object.freeze({
    flownId: FLOWN_ID.STRAIGHT_IN,
    kind: 'move',
    // BUG-14: routine outer-downwind descent to straight-in is NOT a 'breakout' command.
    command: null,
    standing: () => 'straight_in',
    isSpacing: false,
    activeSeparation: false,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    behaviour: () => ({ pattern: 'SI', next: null, stage: 'straight_in_downwind' }),
  }),
  [FLOWN_ID.CLOSED]: Object.freeze({
    flownId: FLOWN_ID.CLOSED,
    kind: 'move',
    command: 'closed_pattern',
    standing: (phase) => phaseStanding(phase),
    isSpacing: false,
    activeSeparation: false,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    behaviour: () => ({ pattern: 'CLOSED', next: 'downwind next', stage: 'closed' }),
  }),
  [FLOWN_ID.ASTRA_OVERHEAD]: Object.freeze({
    flownId: FLOWN_ID.ASTRA_OVERHEAD,
    kind: 'move',
    command: null,
    standing: (phase) => phaseStanding(phase),
    isSpacing: false,
    activeSeparation: false,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    behaviour: (a, { own }) => ({
      pattern: own ?? 'OHB',
      next: null,
      stage: a.phase === 'break' ? 'break' : a.phase === 'downwind' ? 'inner_downwind' : 'initial',
      short: true,
    }),
  }),
  [FLOWN_ID.HIGH_KEY]: Object.freeze({
    flownId: FLOWN_ID.HIGH_KEY,
    kind: 'high_key',
    command: 'climb_high_key',
    // BUG-14: High Key climb joins BANK_AWAY_ONLY so climbing to 5,000 ft is never blind to Layer 2 collision avoidance.
    standing: () => 'climb_high_key',
    isSpacing: false,
    activeSeparation: false,
    authorityDefault: AUTHORITY.PILOT_VISUAL,
    behaviour: () => ({ pattern: 'CLOSED TO HIGH KEY', next: 'PFL next', stage: 'climb' }),
  }),
});

/** Look up a manoeuvre definition by its flown route ID, or null if unknown. */
export function manoeuvreById(id) {
  return id ? (MANOEUVRES[id] ?? null) : null;
}

/**
 * Single source of truth for right-of-way standing (called by deconflict.js standingOf).
 * Keyed strictly on flown manoeuvre table, route kind, and phase — never on route names.
 */
export function manoeuvreStandingOf(a, route, ownMoves = false) {
  if (a.flown?.kind === 'pfl') return 'pfl';
  if (a.flown?.kind === 'high_key') return MANOEUVRES[FLOWN_ID.HIGH_KEY].standing(a.phase);
  if (a.flown?.kind === 'move') {
    const fid = a.flown.route?.id;
    const def = manoeuvreById(fid);
    if (def) {
      if (fid === FLOWN_ID.ASTRA_OVERHEAD && !ownMoves) return 'manoeuvring';
      return def.standing(a.phase);
    }
    if (a.spacing?.deconflict?.move === 'fly_through') return a.phase === 'outer_downwind' ? 'outer_downwind' : 'fly_through';
    if (a.command === 'go_around' || a.command === 'low_approach' || a.command === 'move_over') return runwayPassStanding(a.phase);
    return 'manoeuvring';
  }
  if (a.command === 'closed_pattern') return phaseStanding(a.phase);
  if (a.flown) return 'manoeuvring';
  if (a.command === 'breakout') return 'breakout';
  if (route && (route.kind === 'entry' || route.kind === 'split')) {
    return +route.mergeIndex > 0 || route.kind === 'split' ? 'joining' : 'straight_in';
  }
  return phaseStanding(a.phase);
}

const DECONFLICT_WORDS = Object.freeze({
  fly_through: 'fly-through',
  go_around: 'go-around',
  low_approach: 'low approach',
  move_over: 'move over',
  move_over_left: 'low approach left of left',
  move_over_break: 'move over, break',
  tower_offset_rejoin: 'hold offset',
  hold_offset: 'hold offset',
  flinch: 'flinch',
  bank_away: 'bank away',
  parachute_sidestep: 'bank away',
  breakout_row: 'right of way',
  extend_downwind: 'extend downwind',
  break_later: 'break later',
  climb_breakout: 'break out',
  breakout: 'break out',
});

const HITL_WORDS = Object.freeze({
  climb_out_overtake: 'climb-out overtake',
  mixed_final_catchup: 'final catch-up',
  stacked_downwind_tie: 'downwind tie',
});

/**
 * Single choke point for all action/deconfliction/Tower/spacing/HITL tag wording (BUG-04, TR-228, Stage 0.5 Q1-Q3, TR-240/TR-241).
 * Backward-compatible when `withId` is omitted; appends ` for ${withId}` whenever a target callsign is supplied.
 */
export function labelForDeconflict(move, layer, withId = null, rule = null) {
  if (move === 'pilot_variation') return '';
  if (move === 'unstable_go_around') return '[UNSTABLE: go-around]';
  const who = withId ? ` for ${withId}` : '';
  if (move === 'parachute_sidestep' || rule === 'parachute_avoidance') {
    if (move === 'go_around') return `[AVOID CHUTE: go around${who}]`;
    return `[AVOID CHUTE: bank away${who}]`;
  }
  if (layer === 'hitl') return `[HITL: ${HITL_WORDS[move] ?? move}${who}]`;
  if (layer === 'tower') {
    if (move === 'fly_through') return `[TOWER: fly-through${who}]`;
    if (move === 'move_over') return `[TOWER: move over${who}]`;
    if (move === 'low_approach') return `[TOWER: low approach${who}]`;
    if (move === 'move_over_left') return `[TOWER: low approach left of left${who}]`;
    if (move === 'tower_offset_rejoin') return `[TOWER: hold offset${who}]`;
    if (move === 'tower_traffic_call') return `[TOWER: traffic call${who}]`;
    if (move === 'si_refused') return `[TOWER: SI refused${who}]`;
    if (move === 'si_cleared') return withId ? `[TOWER: SI cleared vs ${withId}]` : '[TOWER: SI cleared]';
  }
  if (move === 'extend_downwind') return `[SPACING: extend downwind${who}]`;
  if (move === 'break_later') return `[SPACING: break later${who}]`;
  if (move === 'low_approach') return `[LOW APPROACH${who}]`;
  if (move === 'move_over_left') return `[TOWER: low approach left of left${who}]`;
  if (move === 'tower_offset_rejoin') return `[TOWER: hold offset${who}]`;
  if (layer === 'spacing' && move === 'go_around') return `[SPACING: go-around${who}]`;
  if (layer === 'spacing' && move === 'move_over') return `[SPACING: move over${who}]`;
  const what = DECONFLICT_WORDS[move] ?? 'break out';
  return layer === 'skill' ? `[EVASIVE: ${what}${who}]` : `[GIVING WAY: ${what}${who}]`;
}
