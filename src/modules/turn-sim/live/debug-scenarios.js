// The Debug card's scenarios (the owner's ruling & 11 Nov 2026, TS-252): interactive 5×5 cone-spot and 50 ft altitude
// launcher plus the 1–9 benchmark scenarios. Also the one copy of how the gauge puts #2 at a corner of the cone
// (tools/formation-gauge.mjs imports settleFormation, placeWing, setupFightingWing, IN_POSITION_SEC and DEBUG_SCENARIOS).
//
// Each scenario: a plain-English button label, the formation options it needs, a setup that is run instantly (the formation
// stepped in a loop, not in real time) and then events, each a function of the formation that fires `atSec` seconds after
// the setup ends (the first at 2 s, after the aircraft have flown 2 s in position). #2 starts on Lead's right, so a turn
// right (dir -1) is into him. The distances and bank angles are the owner's picks for the cone sweep (SMM 12.29 para 69,
// Fig 12.19; TS-251, TS-252); not flight law.
import { attitudeDegFromClimb, iasToTasKt, tasToIasKt } from '../../../core/t6-performance.js';
import { KT_TO_FTPS } from '../../../core/units.js';
import { STEP_SEC } from './flight.js';
import { relativeTo } from './manoeuvres.js';
import { POWER_BLOCK_FT, throttleAtTorque, throttleFor, torquePct, ktpsAtThrottle, powerFrom, withEngine } from './power.js';
import { FW_MOVE, fwConeHalfHeightFt } from './tuning.js';

const steps = (sec) => Math.round(sec / STEP_SEC);

/** Inner-edge placement clamp so a 500 ft spot starts 5 ft inside the 500 ft bubble without a t = 0 boundary bank jump (the owner's ruling, TS-252; estimate). */
const MIN_CONE_PLACE_FT = 505;
/** Minimum horizontal distance as a share of slant range at extreme ±500 ft dropdown heights so #2 never collapses onto Lead's tail (TS-252; estimate). */
const MIN_HORIZ_SHARE = 0.6;
/** Standard fighting-wing home 3D slant and vertical offset for natural "in position" settle checks (625 ft / -50 ft; wingman/numbers.js, estimate). */
const HOME_SLANT_FT = 625;
const HOME_HEIGHT_FT = -50;
const HOME_SETTLE_SLANT_TOL_FT = 35; // within 625 ± 35 ft (inside TS-252's ±40 ft window; estimate)
const HOME_SETTLE_ALT_TOL_FT = 15; // within -50 ± 15 ft (estimate)

/** Solves Lead's level-flight equilibrium indicated airspeed (KIAS) at `altFt` for `torquePct` % torque (TS-248: ~211.3 KIAS at 65% TQ, 8,000 ft). */
function solveLevelCruiseKias(altFt, wantTorquePct = FW_MOVE.cruiseTorquePct) {
  let lo = 140;
  let hi = 260;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi);
    const thr = throttleAtTorque(wantTorquePct, mid, altFt);
    if (ktpsAtThrottle(thr, mid, altFt, 1, 0) > 0) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/**
 * Trims Lead and #2 to Lead's 65%-torque level fighting-wing cruise equilibrium (TS-248, TS-252) with matched true airspeed
 * (KTAS -> ft/s) so initial 3D closure is zero and neither aircraft starts with a throttle surge or speed mismatch.
 */
function trimPairToFwCruise(L, two, blockFt = POWER_BLOCK_FT) {
  const baseFt = Number.isFinite(blockFt) ? blockFt : POWER_BLOCK_FT;
  const altL = baseFt + (L.altAboveFt ?? 0);
  const kiasL = solveLevelCruiseKias(altL, FW_MOVE.cruiseTorquePct);
  const ktasL = iasToTasKt(kiasL, altL);
  const tasFtps = ktasL * KT_TO_FTPS;
  const thrL = Math.max(0, Math.min(1, throttleAtTorque(FW_MOVE.cruiseTorquePct, kiasL, altL)));

  L.kias = kiasL;
  L.tasFtps = tasFtps;
  L.climbFtps = 0;
  L.bankDeg = 0;
  L.attitudeDeg = 0;
  L.rollRateDps = 0;
  L.rollAccelDps2 = 0;
  L.rollAccelForRateDps = 0;
  L.g = 1;
  L.nz = 1;
  L.pitchDeg = attitudeDegFromClimb(0, tasFtps, kiasL, 1);
  L.power = { ...withEngine(powerFrom(null, thrL, kiasL, altL), { thr: thrL, lowSec: 0, lagSec: 0 }), torquePct: Math.round(torquePct(thrL, kiasL, altL)) };
  if ('pmLead' in L) L.pmLead = null;

  const altW = baseFt + (two.altAboveFt ?? 0);
  const kiasW = tasToIasKt(ktasL, altW);
  const thrW = Math.max(0, Math.min(1, throttleFor(0, kiasW, altW, 1, 0)));
  two.headingRad = L.headingRad;
  two.kias = kiasW;
  two.tasFtps = tasFtps;
  two.climbFtps = 0;
  two.bankDeg = 0;
  two.attitudeDeg = 0;
  two.rollRateDps = 0;
  two.rollAccelDps2 = 0;
  two.rollAccelForRateDps = 0;
  two.g = 1;
  two.nz = 1;
  two.pitchDeg = attitudeDegFromClimb(0, tasFtps, kiasW, 1);
  two.power = { ...withEngine(powerFrom(null, thrW, kiasW, altW), { thr: thrW, lowSec: 0, lagSec: 0 }), torquePct: Math.round(torquePct(thrW, kiasW, altW)) };
}

/** Flies until the change or move in hand is finished (or capSec). */
export function settleFormation(f, capSec = 300) {
  for (let i = 0; i < steps(capSec) && f.state.current; i++) f.step();
}

/**
 * Puts #2 where a case needs him, trimmed in 65%-torque fighting-wing level cruise with Lead (TS-252):
 *  - { coneFt | rangeFt, sweepDeg, heightFt | upFt }: a spot in/above/below the cone, with R_eff = max(505, rangeFt) and
 *    continuous horizontal radius max(sqrt(max(0, R_eff² - h²)), 0.6 R_eff), holding that station during the 2 s lead-in.
 *  - { abeamFt, sweepDeg }: abeam Lead (T29m part 2 measuring case).
 *  - a number: that slant range along his current bearing from Lead.
 *  - null: when in fighting wing, settles cleanly near 625 ft / 45° / -50 ft in 65%-TQ cruise trim; outside fighting wing,
 *    leaves the pair untouched (for formation-gauge.mjs non-FW cases).
 */
export function placeWing(f, at) {
  const inFw = f.where?.().key === 'fw';
  const blockFt = f.options?.().blockFt ?? f.state?.altFt ?? POWER_BLOCK_FT;
  if (at && typeof at === 'object' && (at.coneFt != null || at.rangeFt != null)) {
    for (let i = 0; i < steps(5); i++) f.step();
    const [L, two] = f.state.aircraft;
    const nx = Math.cos(L.headingRad);
    const ny = Math.sin(L.headingRad);
    const left = Math.sign(-ny * (two.xFt - L.xFt) + nx * (two.yFt - L.yFt)) || -1;
    const rawRange = at.coneFt ?? at.rangeFt;
    const rEff = Math.max(MIN_CONE_PLACE_FT, rawRange);
    const upFt = at.heightFt ?? at.upFt ?? 0;
    const rHoriz = Math.max(Math.sqrt(Math.max(0, rEff * rEff - upFt * upFt)), MIN_HORIZ_SHARE * rEff);
    const a = (at.sweepDeg * Math.PI) / 180;
    two.xFt = L.xFt - nx * rHoriz * Math.sin(a) - ny * left * rHoriz * Math.cos(a);
    two.yFt = L.yFt - ny * rHoriz * Math.sin(a) + nx * left * rHoriz * Math.cos(a);
    two.altAboveFt = (L.altAboveFt ?? 0) + upFt;
    if (inFw) trimPairToFwCruise(L, two, blockFt);
    f.syncFwWing?.({ holdStation: true });
    return;
  }
  if (at && typeof at === 'object' && at.abeamFt != null) {
    // sweepDeg back from Lead's wing line: truly abeam (0-15° at 625 ft) the formation reads "other", not fighting wing,
    // and refuses the turn press, so the case sits at the most forward sweep it accepts (20°, found 14 Oct 2026)
    for (let i = 0; i < steps(5); i++) f.step();
    const [L, two] = f.state.aircraft;
    const nx = Math.cos(L.headingRad);
    const ny = Math.sin(L.headingRad);
    const left = Math.sign(-ny * (two.xFt - L.xFt) + nx * (two.yFt - L.yFt)) || -1;
    const a = ((at.sweepDeg ?? 0) * Math.PI) / 180;
    two.xFt = L.xFt - nx * at.abeamFt * Math.sin(a) - ny * left * at.abeamFt * Math.cos(a);
    two.yFt = L.yFt - ny * at.abeamFt * Math.sin(a) + nx * left * at.abeamFt * Math.cos(a);
    if (inFw) trimPairToFwCruise(L, two, blockFt);
    f.syncFwWing?.({ holdStation: true });
    return;
  }
  if (typeof at === 'number' && Number.isFinite(at)) {
    const [L, two] = f.state.aircraft;
    const dx = two.xFt - L.xFt;
    const dy = two.yFt - L.yFt;
    const rEff = Math.max(MIN_CONE_PLACE_FT, at);
    const k = rEff / Math.max(Math.hypot(dx, dy), 1e-6);
    two.xFt = L.xFt + dx * k;
    two.yFt = L.yFt + dy * k;
    if (inFw) trimPairToFwCruise(L, two, blockFt);
    f.syncFwWing?.({ holdStation: true });
    return;
  }
  if (!inFw) return;
  // "In position" fighting-wing start (at == null, e.g. Debug 5, 8, 9): step until #2 settles onto ~625 ft / -50 ft,
  // then trim both aircraft cleanly at 65%-TQ cruise equilibrium (never starting at MAX power, B10 / TS-252).
  for (let i = 0; i < steps(25); i++) {
    f.step();
    const [L, two] = f.state.aircraft;
    const rel = relativeTo(L, two);
    const up = (two.altAboveFt ?? 0) - (L.altAboveFt ?? 0);
    const slant = Math.hypot(rel.fwd, rel.left, up);
    if (
      Math.abs(slant - HOME_SLANT_FT) <= HOME_SETTLE_SLANT_TOL_FT &&
      Math.abs(up - HOME_HEIGHT_FT) <= HOME_SETTLE_ALT_TOL_FT &&
      Math.abs(two.bankDeg ?? 0) < 2 &&
      Math.abs(two.climbFtps ?? 0) < 2
    ) {
      break;
    }
  }
  const [L, two] = f.state.aircraft;
  trimPairToFwCruise(L, two, blockFt);
  f.syncFwWing?.({ holdStation: false });
}

/** The setup shared by every scenario: fighting wing, settled, then #2 placed (b5() in the gauge). */
export function setupFightingWing(f, at) {
  f.change('fw');
  settleFormation(f);
  placeWing(f, at);
}

export const IN_POSITION_SEC = 2; // flown in position before the event (the owner's ruling)
const INTO = -1; // #2 starts on Lead's right
const AWAY = 1;

const corner = (coneFt, sweepDeg, heightFt) => ({ coneFt, sweepDeg, heightFt });
const heightWords = (h) => (h === 0 ? 'level' : `${Math.abs(h)} ft ${h < 0 ? 'low' : 'high'}`);
const cornerWords = (c) => `${c.coneFt.toLocaleString('en-CA')} ft, ${c.sweepDeg}° swept, ${heightWords(c.heightFt)}`;
const turn = (dir) => (f) => f.pressFw('levelTurn', dir);
const wingsLevel = (f) => f.pressFw('wingsLevel');

/** A Lead turn at `atSec`, held `holdSec`, then wings level (the gauge's turn and Wings level pair). */
function turnScenario({ key, label, at, dir, options = {}, lead, holdSec }) {
  const where = at ? cornerWords(at) : 'in position';
  return {
    key,
    label,
    options: { fwWing: 'live', fluidBank: 'medium', ...options },
    position: `In position: ${where}`,
    setup: (f) => setupFightingWing(f, at),
    events: [
      { atSec: IN_POSITION_SEC, text: `Lead: ${lead}`, run: turn(dir) },
      { atSec: IN_POSITION_SEC + holdSec, text: 'Lead: wings level', run: wingsLevel },
    ],
  };
}

// ---- Interactive 5×5 Cone & 50 ft Altitude Debug Card presets (TS-252) ----------------------------------------------

/** Five fighting-wing cone horizontal spots: the four 500–1,000 ft / 30°–60° corners plus the 750 ft / 45° middle (SMM 12.29 para 69; TS-252). */
export const FW_DEBUG_CONE_SPOTS = Object.freeze([
  Object.freeze({ key: '500-30', label: '500 · 30°', rangeFt: 500, sweepDeg: 30 }),
  Object.freeze({ key: '500-60', label: '500 · 60°', rangeFt: 500, sweepDeg: 60 }),
  Object.freeze({ key: '750-45', label: '750 · 45° Mid', rangeFt: 750, sweepDeg: 45 }),
  Object.freeze({ key: '1000-30', label: '1,000 · 30°', rangeFt: 1000, sweepDeg: 30 }),
  Object.freeze({ key: '1000-60', label: '1,000 · 60°', rangeFt: 1000, sweepDeg: 60 }),
]);

/** Five vertical presets across the TS-251 ±0.4 × slant elevation wedge (±200 ft at 500, ±300 ft at 750, ±400 ft at 1,000). */
export const FW_DEBUG_HEIGHT_PRESETS = Object.freeze([
  Object.freeze({ key: 'bottom', label: 'Bottom', share: -1 }),
  Object.freeze({ key: 'half-down', label: '1/2 down', share: -0.5 }),
  Object.freeze({ key: 'co-alt', label: 'Co-alt', share: 0 }),
  Object.freeze({ key: 'half-up', label: '1/2 up', share: 0.5 }),
  Object.freeze({ key: 'top', label: 'Top', share: 1 }),
]);

/** Computes the exact cone-wedge height in feet for `rangeFt` and preset `share` ∈ {-1, -0.5, 0, +0.5, +1} (exact 50 ft multiples). */
export function fwDebugWedgeHeightFt(rangeFt, share) {
  return Math.round(fwConeHalfHeightFt(rangeFt) * share) || 0;
}

/** Direct relative altitude dropdown values from +500 ft down to -500 ft vs Lead in 50 ft increments (21 options; TS-252). */
export const FW_DEBUG_ALTITUDE_STEPS_FT = Object.freeze(
  Array.from({ length: 21 }, (_, i) => 500 - i * 50),
);

/** Launch manoeuvre buttons on the interactive Debug card (the owner's ruling, TS-252). */
export const FW_DEBUG_MANOEUVRES = Object.freeze([
  Object.freeze({ key: 'place', label: 'Place only', fluidBank: 'medium' }),
  Object.freeze({ key: '2g-into', label: '2 G Into', fluidBank: 'medium', dir: INTO, holdSec: 30, lead: 'level 2 G turn into #2' }),
  Object.freeze({ key: '3g-into', label: '3 G Into', fluidBank: 'steep', dir: INTO, holdSec: 20, lead: 'steep 3 G turn into #2' }),
  Object.freeze({ key: '4g-into', label: '4 G Into', fluidBank: 75.5, dir: INTO, holdSec: 15, lead: 'hard 4 G turn into #2' }),
  Object.freeze({ key: '2g-away', label: '2 G Away', fluidBank: 'medium', dir: AWAY, holdSec: 30, lead: 'level 2 G turn away from #2' }),
  Object.freeze({ key: '3g-away', label: '3 G Away', fluidBank: 'steep', dir: AWAY, holdSec: 20, lead: 'steep 3 G turn away from #2' }),
  Object.freeze({ key: '4g-away', label: '4 G Away', fluidBank: 75.5, dir: AWAY, holdSec: 15, lead: 'hard 4 G turn away from #2' }),
  Object.freeze({ key: 'reversal', label: 'Reversal', fluidBank: 'medium' }),
  Object.freeze({ key: 'sarj', label: 'SARJ', fluidBank: 'medium' }),
  Object.freeze({ key: 'trj', label: 'TRJ', fluidBank: 'medium' }),
]);

/** Builds a runnable Debug scenario from a selected cone spot, relative height (ft), and manoeuvre key (TS-252). */
export function buildCustomDebugScenario({ spotKey = '750-45', heightFt = 0, manoeuvreKey = 'place' } = {}) {
  const spot = FW_DEBUG_CONE_SPOTS.find((s) => s.key === spotKey) ?? FW_DEBUG_CONE_SPOTS[2];
  const mKey = manoeuvreKey === 'place-only' ? 'place' : manoeuvreKey;
  const man = FW_DEBUG_MANOEUVRES.find((m) => m.key === mKey) ?? FW_DEBUG_MANOEUVRES[0];
  const hFt = Math.max(-500, Math.min(500, Math.round(Number(heightFt) || 0)));
  const at = corner(spot.rangeFt, spot.sweepDeg, hFt);
  const where = cornerWords(at);
  const key = `custom-${spot.key}-${hFt >= 0 ? `p${hFt}` : `m${Math.abs(hFt)}`}-${man.key}`;
  const options = { fwWing: 'live', fluidBank: man.fluidBank ?? 'medium' };

  let events = [];
  if (man.dir != null) {
    events = [
      { atSec: IN_POSITION_SEC, text: `Lead: ${man.lead}`, run: turn(man.dir) },
      { atSec: IN_POSITION_SEC + man.holdSec, text: 'Lead: wings level', run: wingsLevel },
    ];
  } else if (man.key === 'reversal') {
    events = [
      { atSec: IN_POSITION_SEC, text: 'Lead: level turn away from #2', run: turn(AWAY) },
      { atSec: IN_POSITION_SEC + 12, text: 'Lead: reversal (now into #2)', run: (f) => f.pressFw('reversal') },
      { atSec: IN_POSITION_SEC + 32, text: 'Lead: wings level', run: wingsLevel },
    ];
  } else if (man.key === 'sarj') {
    events = [{ atSec: IN_POSITION_SEC, text: 'Lead: straight-ahead rejoin to echelon (SARJ)', run: (f) => f.change('echelon', { rejoin: 'straight' }) }];
  } else if (man.key === 'trj') {
    events = [{ atSec: IN_POSITION_SEC, text: 'Lead: turning rejoin to echelon (TRJ)', run: (f) => f.change('echelon', { rejoin: 'into' }) }];
  }

  return {
    key,
    label: `${man.label} — ${where}`,
    options,
    position: `In position: ${where}`,
    setup: (f) => setupFightingWing(f, at),
    events,
  };
}

export const DEBUG_SCENARIOS = Object.freeze([
  turnScenario({ key: 'hard4g-into-1000', label: 'Hard 4 G turn into #2, 1,000 ft, 30° swept, level', at: corner(1000, 30, 0), dir: INTO, options: { fluidBank: 75.5 }, lead: 'hard 4 G turn into #2', holdSec: 15 }),
  turnScenario({ key: 'hard4g-into-500', label: 'Hard 4 G turn into #2, 500 ft, 30° swept, level', at: corner(500, 30, 0), dir: INTO, options: { fluidBank: 75.5 }, lead: 'hard 4 G turn into #2', holdSec: 15 }),
  turnScenario({ key: 'steep3g-into-500-high', label: 'Steep 3 G turn into #2, 500 ft, 30° swept, 200 ft high', at: corner(500, 30, 200), dir: INTO, options: { fluidBank: 'steep' }, lead: 'steep 3 G turn into #2', holdSec: 20 }),
  turnScenario({ key: 'steep3g-away-1000', label: 'Steep 3 G turn away from #2, 1,000 ft, 30° swept, level', at: corner(1000, 30, 0), dir: AWAY, options: { fluidBank: 'steep' }, lead: 'steep 3 G turn away from #2', holdSec: 20 }),
  turnScenario({ key: 'level2g-into-inpos', label: 'Level 2 G turn into #2, in position', at: null, dir: INTO, options: { fluidBank: 'medium' }, lead: 'level 2 G turn into #2', holdSec: 30 }),
  turnScenario({ key: 'level2g-away-500-60-high', label: 'Level 2 G turn away from #2, 500 ft, 60° swept, 200 ft high', at: corner(500, 60, 200), dir: AWAY, options: { fluidBank: 'medium' }, lead: 'level 2 G turn away from #2', holdSec: 30 }),
  {
    key: 'reversal-1000-high',
    label: 'Reversal, 1,000 ft, 30° swept, 200 ft high',
    options: { fwWing: 'live', fluidBank: 'medium' },
    position: `In position: ${cornerWords(corner(1000, 30, 200))}`,
    setup: (f) => setupFightingWing(f, corner(1000, 30, 200)),
    // As the gauge's b5-x reversal: a level turn away for 12 s, then the reversal (now into #2), 20 s, then wings level.
    events: [
      { atSec: IN_POSITION_SEC, text: 'Lead: level turn away from #2', run: turn(AWAY) },
      { atSec: IN_POSITION_SEC + 12, text: 'Lead: reversal (now into #2)', run: (f) => f.pressFw('reversal') },
      { atSec: IN_POSITION_SEC + 32, text: 'Lead: wings level', run: wingsLevel },
    ],
  },
  {
    key: 'sarj-to-echelon',
    label: 'Straight-ahead rejoin (SARJ) to echelon, from fighting wing in position',
    options: { fwWing: 'live', fluidBank: 'medium' },
    position: 'In position: fighting wing',
    setup: (f) => setupFightingWing(f, null),
    events: [{ atSec: IN_POSITION_SEC, text: 'Lead: straight-ahead rejoin to echelon (SARJ)', run: (f) => f.change('echelon', { rejoin: 'straight' }) }],
  },
  {
    key: 'trj-to-echelon',
    label: 'Turning rejoin (TRJ) to echelon, from fighting wing in position',
    options: { fwWing: 'live', fluidBank: 'medium' },
    position: 'In position: fighting wing',
    setup: (f) => setupFightingWing(f, null),
    events: [{ atSec: IN_POSITION_SEC, text: 'Lead: turning rejoin to echelon (TRJ)', run: (f) => f.change('echelon') }],
  },
]);

/**
 * Headless scenario runner for verification scripts and gauges: resolves `scenarioOrKey` (a scenario object, key string, or
 * 1-based number), applies `sc.options`, runs `sc.setup(f)`, and steps `sec` seconds while firing `sc.events` on schedule.
 */
export function runDebugScenario(f, scenarioOrKey, { sec = 40, onStep = null } = {}) {
  const sc = typeof scenarioOrKey === 'object' && scenarioOrKey
    ? scenarioOrKey
    : typeof scenarioOrKey === 'number'
      ? DEBUG_SCENARIOS[scenarioOrKey - 1]
      : DEBUG_SCENARIOS.find((s) => s.key === scenarioOrKey);
  if (!sc) throw new Error(`Unknown debug scenario: ${scenarioOrKey}`);
  if (sc.options) f.setOptions?.(sc.options);
  sc.setup(f);
  const t0 = f.state.tSec;
  let next = 0;
  for (let i = 0; i < steps(sec); i++) {
    const elapsed = f.state.tSec - t0;
    while (next < sc.events.length && elapsed + 1e-9 >= sc.events[next].atSec) {
      sc.events[next].run(f);
      next++;
    }
    f.step();
    onStep?.(f, f.state.tSec - t0);
  }
  return f;
}

