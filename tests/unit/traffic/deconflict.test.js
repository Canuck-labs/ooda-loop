// Checks: automatic deconfliction does what a pilot would expect, and its own moves (the flinch, the climb before a
// fly-through breaks out, the move-over, the straight-in rejoin, a PFL's bank away and the extended downwind) fly as the owner's answers say. Two aircraft on a collision course never get
// inside the red, one of them gives way by the rule and the other keeps its track, nothing happens far out,
// the right-of-way answer is the same whichever aircraft you ask, and a broken aircraft stops nothing.
// Serves: the owner's ruling (deconfliction asks and his nine answers); design D1, D2, D11, D13-D15.
// Expected values: geometry worked by hand (closing speeds and distances); the 200/200 ft red and 500/500 ft
// caution are the owner's (TR-Q11); the right-of-way rows are the Flying Orders and SMM paragraphs in deconflict.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closestApproach, firstEntry, firstEntrySampled } from '../../../src/core/closest-approach.js';
import { rightOfWay, freeze, decideParachuteAvoidance, PARACHUTE_AVOID } from '../../../src/modules/traffic/deconflict.js';
import { ejectionAt } from '../../../src/modules/traffic/ejection.js';
import { THRESHOLD_DATA_ELEV_FT, NUMBER_BASE_PAST_THRESHOLD_FT } from '../../../src/modules/traffic/airfield.js';
import { createSim, STEP_SEC } from '../../../src/modules/traffic/sim.js';
import { DEFAULTS } from '../../../src/modules/traffic/defaults.js';
import { readFileSync } from 'node:fs';
import { buildFlinch, buildClimbAhead, EVADE, spacingExtensionFt, extendLimitFt } from '../../../src/modules/traffic/evade.js';
import { buildGoAround, buildCircuit, buildExtendedDownwind } from '../../../src/modules/traffic/circuit.js';
import { buildAstraCircuit, buildAstraExtendedDownwind, ASTRA_POINT } from '../../../src/modules/traffic/astra-circuit.js';
import { astraFor } from '../../../src/modules/traffic/astra-design.js';
import { followRoute, startSideStep } from '../../../src/modules/traffic/path-follower.js';
import { legOffsetsFt } from '../../../src/core/geo.js';
import { gFromBankDeg } from '../../../src/core/flight-math.js';
import { wrapDeg180 } from '../../../src/core/angles.js';
import { placeStraightInDescent } from '../../../src/modules/traffic/weather.js';
import { straightInDelaySec, conflictSpawnPlan } from '../../../src/modules/traffic/scenario-timing.js';

const CAUTION = { latFt: 500, vertFt: 500 };

test('closest approach: head-on, crossing, diverging and stacked, worked by hand', () => {
  // Head-on along x, 10,000 ft apart, each at 400 ft/s: they meet at 12.5 s, and are 500 ft apart at 11.875 s.
  const a = { x: 0, y: 0, z: 3500, vx: 400, vy: 0, vz: 0 }, b = { x: 10000, y: 0, z: 3500, vx: -400, vy: 0, vz: 0 };
  const cpa = closestApproach(a, b);
  assert.ok(cpa.closing && Math.abs(cpa.tcpaSec - 12.5) < 0.01 && cpa.missFt < 1);
  assert.ok(Math.abs(firstEntry(a, b, CAUTION, 60) - 11.875) < 0.01);
  // Diverging: never.
  assert.equal(firstEntry(a, { ...b, vx: 400 }, CAUTION, 60), null);
  // Stacked 600 ft apart in height: never inside 500 ft vertical.
  assert.equal(firstEntry(a, { ...b, z: 4100 }, CAUTION, 60), null);
  // Crossing at right angles, both 400 ft/s, 8,000 ft from the crossing: inside 500 ft when 8,000 - 400 t = 500 / sqrt 2.
  const c = { x: -8000, y: 0, z: 3500, vx: 400, vy: 0, vz: 0 }, d = { x: 0, y: -8000, z: 3500, vx: 0, vy: 400, vz: 0 };
  assert.ok(Math.abs(firstEntry(c, d, CAUTION, 60) - (8000 - 500 / Math.SQRT2) / 400) < 0.01);
  // A straight track sampled each second gives the same answer as the exact one.
  const track = (p) => Array.from({ length: 31 }, (_, i) => ({ x: p.x + p.vx * i, y: p.y + p.vy * i, z: p.z }));
  assert.ok(Math.abs(firstEntrySampled(track(c), track(d), CAUTION, 1) - firstEntry(c, d, CAUTION, 30)) < 0.01);
});

// Two square circuits that cross at the origin at the same moment (200 KIAS, 20,000 ft from the crossing).
function crossingSim({ on, altB = 3500, delayB = 0 }) {
  const square = (id, pts, alt) => ({ id, name: id, kind: 'pattern', points: pts.map(([x, y]) => ({ x, y, alt, kt: 200, g: 2 })) });
  const routes = [
    square('C1', [[-20000, 0], [20000, 0], [20000, 40000], [-20000, 40000]], 3500),
    square('C2', [[0, -20000], [0, 20000], [-40000, 20000], [-40000, -20000]], altB),
  ];
  const aircraft = [
    { id: 'A1', type: 'CT-156', routeId: 'C1', startIndex: 0, startsAtSec: 0 },
    { id: 'A2', type: 'CT-156', routeId: 'C2', startIndex: 0, startsAtSec: delayB },
  ];
  return createSim({ routes, aircraft, deconflict: on, windKt: 0 }, { seed: 1 });
}

// Flies the pair for 2 minutes (the crossing is at about 1 minute) and reports the closest each way and the tags.
function fly(sim) {
  let closest = Infinity, inRed = false;
  const tagged = new Map(), alts = { A1: [], A2: [] };
  for (let t = 0.5; t <= 120; t += 0.5) {
    sim.stepTo(t);
    const [a, b] = sim.state().aircraft;
    const lat = Math.hypot(a.x - b.x, a.y - b.y), vert = Math.abs(a.alt - b.alt);
    if (lat < 200 && vert < 200) inRed = true;
    closest = Math.min(closest, lat);
    for (const ac of [a, b]) { alts[ac.id].push(ac.alt); if (ac.deconflict && !tagged.has(ac.id)) tagged.set(ac.id, ac.deconflict); }
  }
  return { closest, inRed, tagged, alts };
}

test('collision course at the same height: never inside the red with deconfliction on, and inside it with it off', () => {
  assert.equal(fly(crossingSim({ on: false })).inRed, true, 'the check can fail: with it off they meet');
  const r = fly(crossingSim({ on: true }));
  assert.equal(r.inRed, false, 'never inside 200 ft and 200 ft');
  // Same height, no rule between them: the one with the other on its right gives way (the owner's ruling). A1 flies
  // east and A2 comes up from the south, so A2 is on A1's right: A1 breaks out and A2 keeps its height.
  assert.deepEqual([...r.tagged.keys()], ['A1']);
  assert.match(r.tagged.get('A1'), /GIVING WAY/);
  assert.ok(r.alts.A2.every((z) => Math.abs(z - 3500) <= 100), 'the one with right of way stays at its height (±100 ft)');
});

test('collision course with one 200 ft higher: the higher aircraft is the one that moves', () => {
  const r = fly(crossingSim({ on: true, altB: 3700 }));
  assert.equal(r.inRed, false);
  assert.deepEqual([...r.tagged.keys()], ['A2']);
});

test('nothing happens far out: the same two crossing a minute apart are never moved', () => {
  const r = fly(crossingSim({ on: true, delayB: 60 }));
  assert.equal(r.tagged.size, 0);
});

const at = (id, standing, more = {}) => ({ id, standing, x: 0, y: 0, alt: 3500, trackDeg: 0, ...more });

test('right of way: the answer is the same whichever aircraft you ask, and only one gives way', () => {
  const standings = ['initial', 'break', 'inner_downwind', 'final_turn', 'final', 'outer_downwind', 'climb_out', 'joining', 'straight_in', 'pfl', 'fly_through', 'manoeuvring'];
  for (const s1 of standings) {
    for (const s2 of standings) {
      const p = at('A1', s1, { x: -1000, trackDeg: 90 }), q = at('A2', s2, { y: -1000 });
      const one = rightOfWay(p, q), two = rightOfWay(q, p);
      assert.deepEqual(one, two, `${s1} and ${s2}`);
      if (one.giver) assert.notEqual(one.giver, one.holder);
    }
  }
});

test('right of way follows the orders and the SMM', () => {
  // The PFL keeps right of way; an overhead aircraft at initial flies through (the owner's ruling; WFO S2 art 401 para 9).
  assert.deepEqual(rightOfWay(at('A1', 'pfl'), at('A2', 'initial')), { giver: 'A2', holder: 'A1', move: 'fly_through', rule: 'PFL has right of way' });
  // Established in the pattern over joining (SMM 4.15 para 35).
  assert.equal(rightOfWay(at('A1', 'outer_downwind'), at('A2', 'joining')).giver, 'A2');
  // The perch is the point of no return (the owner's card, Q1): before it the one about to perch breaks out ...
  assert.deepEqual(rightOfWay(at('A1', 'inner_downwind'), at('A2', 'straight_in')).giver, 'A1');
  // ... past it the straight-in moves over toward the inner runway and goes around (SMM 4.28 para 68, 4.21 paras 50-51).
  const past = rightOfWay(at('A1', 'final_turn'), at('A2', 'straight_in'));
  assert.equal(past.giver, 'A2');
  assert.equal(past.move, 'move_over');
  // On final, giving way to a PFL or to an aircraft that has perched: move over between the runways, then go around (the owner's ruling).
  assert.equal(rightOfWay(at('A1', 'pfl'), at('A2', 'final')).move, 'move_over');
  // A fly-through against downwind traffic climbs straight ahead, then breaks out (the owner's card, Q4).
  assert.equal(rightOfWay(at('A1', 'fly_through'), at('A2', 'outer_downwind')).move, 'climb_breakout');
  // Two PFLs never meet by rule (WFO S2 art 403 para 1d): no one is told to give way.
  assert.equal(rightOfWay(at('A1', 'pfl'), at('A2', 'pfl')).giver, null);
});

test('a broken aircraft stops nothing: one with no position is left out, the others are still checked', () => {
  const good = { id: 'A1', active: true, x: 0, y: 0, alt: 3500, gsKt: 200, trackDeg: 90, mode: 'RAIL' };
  const broken = { id: 'A2', active: true, x: NaN, y: 0, alt: 3500, gsKt: 200, trackDeg: 90, mode: 'RAIL' };
  const frozen = freeze([good, broken], () => null, () => null);
  assert.deepEqual(frozen.map((f) => f.id), ['A1']);
});

// The deconfliction's own moves (evade.js, circuit.js buildGoAround, path-follower.js side step), flown in three winds.
const WINDS = [{ windFromDeg: 360, windKt: 0 }, { windFromDeg: 298, windKt: 20 }, { windFromDeg: 200, windKt: 25 }];
const MJ = JSON.parse(readFileSync(new URL('../../../src/modules/traffic/data/moose-jaw.json', import.meta.url), 'utf8'));
const PAT = MJ.routes.find((r) => r.id === 'PAT1');

test('the flinch gets out of the way: a climb, or a bank away to the side asked, never past 60° or the stall line', () => {
  // No set height for the climb (the owner's ruling); the collision-course
  // tests above check that nobody gets inside the red. Bank up to 60° (SMM 4.14 para 33).
  const from = { x: 0, y: -20000, alt: 3500, kias: 220, headingDeg: 90, bankDeg: 0 };
  for (const w of WINDS) {
    const up = buildFlinch(from, w, { mode: 'climb', side: 1 });
    assert.ok(up.at(-1).alt > 3500 && up.every((p, i) => i === 0 || p.alt >= up[i - 1].alt), `climbs, and never sinks (${up.at(-1).alt})`);
    const left = buildFlinch(from, w, { mode: 'bank', side: -1 });
    assert.ok(left.at(-1).y > from.y + 200, 'heading east, a left bank moves it north');
    assert.ok(left.every((p) => Math.abs(p.alt - 3500) <= 1 && p.g <= gFromBankDeg(60) + 0.01), 'level, never past 60° of bank');
  }
});

test('a fly-through breaking out climbs straight ahead to about 500 ft above pattern height first (Q4)', () => {
  const from = { x: 0, y: 0, alt: 3500, kias: 220, headingDeg: 298, bankDeg: 0 };
  for (const w of WINDS) {
    const path = buildClimbAhead(from, w, 4000);
    assert.ok(Math.abs(path.at(-1).alt - 4000) <= 100);
    assert.ok(path.every((p) => Math.abs(wrapDeg180(p.headingDeg - 298)) <= 5), 'straight ahead (±5°)');
  }
});

test('the move-over flies up the runway about 500 ft toward the inner runway, levelling at 2,100 ft at 120 KIAS (Q5; the owner\'s ruling)', () => {
  const rwy = { a: PAT.points[0], b: PAT.points[1] };
  for (const w of WINDS) {
    const path = buildGoAround(PAT.points, { x: 25000, y: -13000, alt: 2600, kias: 140, headingDeg: 298, bankDeg: 0 }, w.windFromDeg, w.windKt, EVADE.moveOverFt, EVADE.moveOverLevelAltFt, EVADE.moveOverKias);
    const overRunway = path.filter((p) => { const o = legOffsetsFt(rwy.a, rwy.b, p); return o.alongFt > 1000 && o.alongFt < 4000; });
    assert.ok(overRunway.length > 0);
    // Right of runway 29L's track is north, toward 29R.
    assert.ok(overRunway.every((p) => Math.abs(legOffsetsFt(rwy.a, rwy.b, p).crossFt - EVADE.moveOverFt) <= 100));
    // Margin ±100 ft (the shared table).
    assert.ok(overRunway.every((p) => Math.abs(p.alt - EVADE.moveOverLevelAltFt) <= 100), 'level near 2,100 ft over the runway');
    assert.ok(path.every((p) => p.alt >= EVADE.moveOverLevelAltFt - 100), 'never below its level-off height');
    // Margin ±10 kt (the shared table): it holds the move-over speed to the overshoot, not pattern speed.
    assert.ok(overRunway.every((p) => Math.abs(p.kt - EVADE.moveOverKias) <= 10), 'about 120 KIAS over the runway');
  }
});

test('a broken-out straight-in rejoins as a straight-in: on its line, at its height, and lands (Q7)', () => {
  const setup = structuredClone(MJ);
  setup.windFromDeg = 298;
  setup.windKt = 15;
  setup.aircraft = [{ id: 'A1', type: 'CT-156', routeId: 'ENT2', startIndex: 0, startsAtSec: 0 }];
  const sim = createSim(setup, { seed: 1 });
  sim.stepTo(60);
  sim.command('A1', 'breakout');
  const seen = new Set();
  for (let t = 61; t <= 700; t += 1) {
    sim.stepTo(t);
    const a = sim.state().aircraft[0];
    seen.add(`${a.routeId}:${a.phase}`);
  }
  assert.ok(seen.has('ENT2:rejoin'), 'flies back toward the straight-in');
  assert.ok([...seen].some((k) => k.startsWith('PAT1:')), 'back on the straight-in and into the circuit');
  assert.ok(![...seen].some((k) => k.startsWith('ENT1')), 'not sent round the overhead entry');
});

test('a PFL banks away and comes back onto its path with no jump', () => {
  const route = { id: 'R', kind: 'flown', points: [{ x: 0, y: 0, alt: 3000, kt: 120 }, { x: 0, y: 40000, alt: 2000, kt: 120 }] };
  const a = { distFt: 0, x: 0, y: 0, alt: 3000, iasKt: 120, headingDeg: 0, bankDeg: 0 };
  followRoute(a, route, null, 0.05);
  startSideStep(a, 90, EVADE.flinchFt, EVADE.bankAwayOutSec, EVADE.bankAwayBackSec);
  let most = 0, prev = { x: a.x, y: a.y };
  for (let t = 0; t < EVADE.bankAwayOutSec + EVADE.bankAwayBackSec + 2; t += 0.05) {
    followRoute(a, route, null, 0.05);
    most = Math.max(most, a.x);
    assert.ok(Math.hypot(a.x - prev.x, a.y - prev.y) < 20, 'no jump between steps');
    assert.ok(Math.abs(a.bankDeg) <= 35, 'a gentle bank away (an estimate)');
    prev = { x: a.x, y: a.y };
  }
  assert.ok(Math.abs(most - EVADE.flinchFt) <= 10, 'out about 500 ft');
  assert.ok(Math.abs(a.x) < 1 && !a.sideStep, 'back on its path');
});

test('a gliding PFL pays for its bank away in height: a little lower than its path, never higher (TR-55)', () => {
  const route = { id: 'R', kind: 'flown', points: [{ x: 0, y: 0, alt: 5000, kt: 125 }, { x: 0, y: 60000, alt: 2000, kt: 125 }] };
  const a = { distFt: 0, x: 0, y: 0, alt: 5000, iasKt: 125, headingDeg: 0, bankDeg: 0 };
  followRoute(a, route, null, 0.05);
  startSideStep(a, 90, EVADE.flinchFt, EVADE.bankAwayOutSec, EVADE.bankAwayBackSec);
  let below = 0;
  for (let t = 0; t < EVADE.bankAwayOutSec + EVADE.bankAwayBackSec - 0.05; t += 0.05) {
    a.sideStep.glideConfig = 'clean';
    followRoute(a, route, null, 0.05);
    const pathAlt = 5000 - 3000 * a.distFt / 60000;
    assert.ok(a.alt <= pathAlt + 0.5, 'never above its glide path');
    below = pathAlt - a.alt;
  }
  // Standard aerodynamics on core's glide drag: tens of feet for a 500 ft bank away (the PFL thread's estimate is about 45 ft).
  assert.ok(below > 10 && below < 100, `a bank away costs some height (${below.toFixed(0)} ft)`);
});

test('spacing on final: the overhead aircraft extends its downwind to land about 2,000 ft behind a straight-in, and nobody moves over (TR-R18, TR-58)', () => {
  // The straight-in starts timed to meet the overhead aircraft (from the Final Entry) in its final turn (Busy circuit's
  // own timing, scenario-timing.js), so without spacing they meet on final. A fixed 30 s did that on the stretched
  // map; on the true-scale map (TR-67) the timing is worked out instead.
  const setup = structuredClone(MJ);
  setup.windFromDeg = 260;
  setup.windKt = 15;
  setup.deconflict = true;
  setup.aircraft = [
    { id: 'A1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    { id: 'A2', type: 'CT-156', routeId: 'ENT2', startIndex: 3, startsAtSec: 0 },
  ];
  setup.aircraft[1].startsAtSec = straightInDelaySec(setup, setup.aircraft[0], setup.aircraft[1]).delaySec;
  const sim = createSim(setup, { seed: 1 });
  const th = PAT.points[0], up = PAT.points[1];
  const out = (p) => -legOffsetsFt(th, up, p).alongFt;
  const tags = { A1: new Set(), A2: new Set() };
  let closestOnFinal = Infinity, lastAlt = null, steepest = 0, inRed = false, landed = false;
  for (let t = 0.5; t <= 260; t += 0.5) {
    sim.stepTo(t);
    const [a, b] = sim.state().aircraft;
    for (const ac of [a, b]) if (ac.deconflict) tags[ac.id].add(ac.deconflict);
    if (Math.hypot(a.x - b.x, a.y - b.y) < 200 && Math.abs(a.alt - b.alt) < 200) inRed = true;
    if (a.phase === 'final' && b.active && out(b) > 0) closestOnFinal = Math.min(closestOnFinal, out(a) - out(b));
    if (lastAlt !== null && a.active) steepest = Math.max(steepest, Math.abs(a.alt - lastAlt));
    lastAlt = a.alt;
    if (a.phase === 'final' && out(a) < 200) landed = true;
  }
  assert.ok([...tags.A1].some((w) => /extend downwind/.test(w)), 'the overhead aircraft extends its downwind');
  assert.equal(tags.A2.size, 0, 'the straight-in is never moved');
  assert.equal(inRed, false);
  // 2,000 ft is the Flying Orders' day minimum (TR-R18); 10 percent off it because the speeds down final are estimates.
  assert.ok(closestOnFinal >= 0.9 * EVADE.finalSpacingFt, `at least about 2,000 ft behind on final (${closestOnFinal.toFixed(0)} ft)`);
  // No snaps: under 50 ft of height in any half second (6,000 ft/min; the final turn comes down at about 2,000).
  assert.ok(steepest < 50, `no height jumps (${steepest.toFixed(0)} ft in 0.5 s)`);
  assert.ok(landed, 'it comes down final to the runway');
});

test('an extended downwind rolls out further out on the glide path, and breaks out when the extension would reach the overhead base leg (the owner\'s ruling)', () => {
  const windowFt = Math.hypot(PAT.points[12].x - PAT.points[0].x, PAT.points[12].y - PAT.points[0].y);
  const glideFt = (d) => THRESHOLD_DATA_ELEV_FT + (PAT.points[12].alt - THRESHOLD_DATA_ELEV_FT) / windowFt * d;
  for (const w of WINDS) {
    const c = buildCircuit(PAT.points, w.windFromDeg, w.windKt);
    const ro = c.track.find((p) => p.tag === 'break_rollout');
    const from = { x: ro.x, y: ro.y, alt: ro.alt, kias: ro.kt, headingDeg: ro.headingDeg, bankDeg: 0 };
    const plain = buildExtendedDownwind(PAT.points, from, w.windFromDeg, w.windKt, c.perch, 0);
    const ext = buildExtendedDownwind(PAT.points, from, w.windFromDeg, w.windKt, c.perch, 4000);
    const out = (p) => -legOffsetsFt(PAT.points[0], PAT.points[1], p).alongFt;
    // About 4,000 ft further out (10 percent: the final turn drifts), at the glide path's height there (±100 ft).
    assert.ok(Math.abs(out(ext.rollout) - out(plain.rollout) - 4000) <= 400, `${w.windKt} kt: rolls out about 4,000 ft further out`);
    const rollout = ext.track.find((p) => p.tag === 'window');
    assert.ok(Math.abs(rollout.alt - glideFt(out(rollout))) <= 100, `${w.windKt} kt: on the glide path at the rollout`);
    assert.ok(ext.track.every((p) => p.alt <= 3500 + 100), 'never climbs above pattern height');
  }
  // The overhead pattern's base and 45° leg are a few miles past the perch: there is room to extend, but not without end.
  const limit = extendLimitFt(PAT.points, PAT.points[11]);
  assert.ok(limit > 2 * EVADE.finalSpacingFt && limit < 6 * 6076, `room to extend (${limit.toFixed(0)} ft)`);
  // A straight-in 1,000 ft further out than the rollout when it would roll out, closing at 150 ft/s. Worked by hand:
  // extending by E rolls out E further out and E/250 s later, when the straight-in is 0.6 E closer in, so the gap is
  // 1.6 E - 1,000 ft; down final the aircraft (180 ft/s) gains 30 ft/s on it until it lands, (windowFt + 1,000 - 0.6 E)
  // / 150 s later. Keeping 2,000 ft until then needs 1.72 E >= 3,000 + 0.2 (windowFt + 1,000), about E >= 2,390 ft
  // with the Moose Jaw window; with less room than that it breaks out.
  const straightIn = { distAt: (sec) => windowFt + 1000 - 150 * (sec - 60) };
  const ask = { rolloutSec: 60, rolloutFt: windowFt, downwindGsFtps: 250, finalGsFtps: 180, leaders: [straightIn] };
  const need = (3000 + 0.2 * (windowFt + 1000)) / 1.72;
  const e = spacingExtensionFt({ ...ask, limitFt: limit });
  assert.ok(e >= need - 1 && e <= need + 100, `extends about ${need.toFixed(0)} ft to get behind it (${e} ft, in 100 ft steps)`);
  assert.equal(spacingExtensionFt({ ...ask, limitFt: 2000 }), null, 'no room: no extension (it breaks out)');
  assert.equal(spacingExtensionFt({ ...ask, leaders: [] }), 0, 'no traffic: no extension');
});

// Spawn a conflict across the two patterns (Traffic spec 4.19 item 6; TR-159; plan Step 5c Phase 4). A CT-156 on its
// Initial (Pattern 1's spot, 3,500 ft and 220 kt) is selected and the Astra pattern picked: the plan's start must bring
// the CT-102B Astra II it adds inside the caution distance of the CT-156 with deconfliction off, and with it on nobody
// gets inside the red and both land or are back in their own patterns. Expected values: 500 ft and 500 ft caution and
// 200 ft and 200 ft red are the owner's (TR-Q11); 3 minutes is the feature's own look-ahead (its message says "in the next
// 3 minutes"; scenario-timing.js), not a time to meet; the default wind is the setup's (defaults.js). 10 minutes is a
// safety stop only: about three Astra laps (a lap is about 3 1/4 minutes in calm air, spec 4.19 item 3) and well over
// what the CT-156 needs from its Initial to its touchdown (about 3 minutes), so only one that never lands reaches it.
test('a conflict spawned across the patterns is found, and with deconfliction on nobody gets inside the red', () => {
  const CAUTION_FT = 500, RED_FT = 200; // TR-Q11, lateral and vertical alike
  const LOOK_AHEAD_SEC = 180; // Spawn a conflict's own look-ahead, not a gate
  const SAFETY_STOP_SEC = 10 * 60; // a safety stop, not a time to meet
  const setupFor = (deconflict) => ({
    ...structuredClone(MJ),
    routes: structuredClone([...MJ.routes, ...MJ.routesForOtherTypes]),
    aircraft: [{ id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 }], // Pattern 1's Initial spot
    windFromDeg: DEFAULTS.windFromDeg,
    windKt: DEFAULTS.windKt,
    deconflict,
  });
  // A moment after the CT-156 appears, as a person would select it and press the button.
  const SELECTED_AT_SEC = 1;
  const asked = createSim(setupFor(false), { seed: 1 });
  asked.stepTo(SELECTED_AT_SEC);
  const plan = conflictSpawnPlan(asked, setupFor(false), 'H1', 'PAT_ASTRA', { type: 'CT-102B' });
  assert.ok(plan, 'Spawn a conflict finds a start on the Astra pattern that meets the CT-156');

  // Flies the two from the plan's start; reports when they first came inside the caution and the red, and whether each
  // landed (down on the runway after flying) or, moved by the deconfliction, is back on its own pattern with no move.
  const fly = (deconflict) => {
    const sim = createSim(setupFor(deconflict), { seed: 1 });
    sim.stepTo(SELECTED_AT_SEC);
    const id = sim.spawn({ type: 'CT-102B', routeId: 'PAT_ASTRA', startPoint: 1, backFt: plan.backFt, delaySec: plan.delaySec });
    const own = { H1: 'PAT1', [id]: 'PAT_ASTRA' };
    const seen = { H1: { airborne: false, done: false, moved: false }, [id]: { airborne: false, done: false, moved: false } };
    let cautionAt = null, redAt = null;
    for (let k = Math.round(SELECTED_AT_SEC / STEP_SEC) + 1; k * STEP_SEC <= SAFETY_STOP_SEC; k++) {
      sim.stepTo(k * STEP_SEC);
      const now = sim.state().aircraft;
      for (const a of now) {
        const s = seen[a.id];
        if (!s || a.status !== 'flying') continue;
        if (a.alt > THRESHOLD_DATA_ELEV_FT + 100) s.airborne = true;
        if (a.deconflict) s.moved = true;
        if (s.airborne && a.alt <= THRESHOLD_DATA_ELEV_FT + 1) s.done = true; // touched down
        if (s.moved && !a.deconflict && a.routeId === own[a.id]) s.done = true; // rejoined its own pattern
      }
      const a = now.find((x) => x.id === 'H1'), b = now.find((x) => x.id === id);
      if (a?.status === 'flying' && b?.status === 'flying') {
        const lat = Math.hypot(a.x - b.x, a.y - b.y), vert = Math.abs(a.alt - b.alt);
        if (lat < CAUTION_FT && vert < CAUTION_FT) cautionAt ??= k * STEP_SEC - SELECTED_AT_SEC;
        if (lat < RED_FT && vert < RED_FT) redAt ??= k * STEP_SEC - SELECTED_AT_SEC;
      }
      if (Object.values(seen).every((s) => s.done) && (deconflict || cautionAt !== null)) break;
    }
    return { id, cautionAt, redAt, seen };
  };

  const off = fly(false);
  assert.ok(off.cautionAt !== null && off.cautionAt <= LOOK_AHEAD_SEC,
    `with deconfliction off the ${off.id} it adds comes inside ${CAUTION_FT} ft and ${CAUTION_FT} ft of H1 within the ${LOOK_AHEAD_SEC / 60} minutes it looks ahead (${off.cautionAt} s)`);
  const on = fly(true);
  assert.equal(on.redAt, null, `with deconfliction on H1 and ${on.id} never come inside ${RED_FT} ft and ${RED_FT} ft (inside at ${on.redAt} s)`);
  for (const [id, s] of Object.entries(on.seen)) {
    assert.ok(s.done, `${id} lands or is back in its own pattern within the ${SAFETY_STOP_SEC / 60} minute safety stop`);
  }
});

test('airborne parachutes hold absolute right of way: circuit traffic banks away ~600 ft and rejoins, final goes around, and grounded chutes are ignored (TR-247)', () => {
  // (a) Circuit aircraft on PAT1 initial encountering an airborne parachute ahead banks away clear of the 500x500 ft bubble and rejoins.
  const setupA = structuredClone(MJ);
  setupA.windFromDeg = 298;
  setupA.windKt = 0;
  setupA.deconflict = true;
  // Place two dummy aircraft head-on ~150 ft apart on PAT1 initial (~6,500 ft ahead of Final Entry) so they collide and eject at 3,500 ft.
  const iniA = PAT.points[8], iniB = PAT.points[9];
  const ux = (iniB.x - iniA.x) / Math.hypot(iniB.x - iniA.x, iniB.y - iniA.y);
  const uy = (iniB.y - iniA.y) / Math.hypot(iniB.x - iniA.x, iniB.y - iniA.y);
  const cx = iniA.x + ux * 6500, cy = iniA.y + uy * 6500;
  setupA.routes.push(
    { id: 'HIT1', name: 'Hit 1', kind: 'pattern', points: [{ x: cx - ux * 80, y: cy - uy * 80, alt: 3500, kt: 200, g: 2 }, { x: cx + ux * 2000, y: cy + uy * 2000, alt: 3500, kt: 200, g: 2 }] },
    { id: 'HIT2', name: 'Hit 2', kind: 'pattern', points: [{ x: cx + ux * 80, y: cy + uy * 80, alt: 3500, kt: 200, g: 2 }, { x: cx - ux * 2000, y: cy - uy * 2000, alt: 3500, kt: 200, g: 2 }] },
  );
  setupA.aircraft = [
    { id: 'P1', type: 'CT-156', routeId: 'HIT1', startIndex: 0, startsAtSec: 0 },
    { id: 'P2', type: 'CT-156', routeId: 'HIT2', startIndex: 0, startsAtSec: 0 },
    { id: 'A1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
  ];
  const simA = createSim(setupA, { seed: 1 });
  let sawSidestepTag = false, enteredBubble = false, rejoined = false;
  for (let t = 0.05; t <= 45; t += 0.25) {
    simA.stepTo(t);
    const s = simA.state();
    const a1 = s.aircraft.find((ac) => ac.id === 'A1');
    if (a1?.deconflict && /AVOID CHUTE: bank away/.test(a1.deconflict)) sawSidestepTag = true;
    if (sawSidestepTag && a1 && !a1.deconflict && a1.routeId === 'PAT1') rejoined = true;
    for (const ch of s.aircraft.filter((ac) => ac.status === 'ejected' && ac.ejectAt)) {
      const st = ejectionAt(ch.ejectAt, s.t - ch.ejectAt.t, { windFromDeg: 298, windKt: 0 }, THRESHOLD_DATA_ELEV_FT);
      if (!st.down && a1?.status === 'flying') {
        const lat = Math.hypot(a1.x - st.person.x, a1.y - st.person.y);
        const vert = Math.abs(a1.alt - st.person.alt);
        if (lat < PARACHUTE_AVOID.latFt && vert < PARACHUTE_AVOID.vertFt) enteredBubble = true;
      }
    }
  }
  assert.ok(sawSidestepTag, 'circuit aircraft tags AVOID CHUTE bank away');
  assert.equal(enteredBubble, false, 'circuit aircraft stays clear of the 500x500 ft parachute bubble');
  assert.ok(rejoined, 'circuit aircraft smoothly rejoins PAT1 once clear');

  // (b) Powered aircraft on final encountering an airborne parachute on final goes around;
  // (c) Once the parachute is on the ground (down: true), a subsequent final aircraft does not dodge it.
  const setupB = structuredClone(MJ);
  setupB.windFromDeg = 298;
  setupB.windKt = 0;
  setupB.deconflict = true;
  const rwyTh = PAT.points[0], rwyDep = PAT.points[1];
  // A2 and A3 start at the straight-in's Window (0.75 NM), found by name: the sim adds points for the push-over onto the
  // 3 degree path before it (TR-284), so its number moves.
  placeStraightInDescent(setupB.routes);
  const windowIndex = setupB.routes.find((r) => r.id === 'ENT2').points.findIndex((p) => p.label === 'Window');
  assert.ok(windowIndex > 0, 'the straight-in has a Window');
  const rx = (rwyDep.x - rwyTh.x) / Math.hypot(rwyDep.x - rwyTh.x, rwyDep.y - rwyTh.y);
  const ry = (rwyDep.y - rwyTh.y) / Math.hypot(rwyDep.x - rwyTh.x, rwyDep.y - rwyTh.y);
  // Spawn P3 2,000 ft short of threshold at 2,150 ft MSL (258 ft AGL <= 500 ft AGL) pointing away from 29L so engine_fail ejects immediately.
  setupB.routes.push({
    id: 'OUT_LOW',
    name: 'Out low',
    kind: 'pattern',
    points: [
      { x: rwyTh.x - rx * 2000, y: rwyTh.y - ry * 2000, alt: 2150, kt: 100, g: 2 },
      { x: rwyTh.x - rx * 6000, y: rwyTh.y - ry * 6000, alt: 2150, kt: 100, g: 2 },
    ],
  });
  setupB.aircraft = [
    { id: 'P3', type: 'CT-156', routeId: 'OUT_LOW', startIndex: 0, startsAtSec: 0 },
    { id: 'A2', type: 'CT-156', routeId: 'ENT2', startIndex: windowIndex, startsAtSec: 0 },
    { id: 'A3', type: 'CT-156', routeId: 'ENT2', startIndex: windowIndex, startsAtSec: 25, intent: 'full_stop' },
  ];
  const simB = createSim(setupB, { seed: 1 });
  simB.stepTo(0.05);
  simB.command('P3', 'engine_fail');
  let sawGoAroundTag = false, a2GoAround = false, a3Dodged = false, a3Landed = false, chuteLandedAt = null;
  for (let t = 0.5; t <= 120; t += 0.5) {
    simB.stepTo(t);
    const s = simB.state();
    const p3 = s.aircraft.find((ac) => ac.id === 'P3');
    const a2 = s.aircraft.find((ac) => ac.id === 'A2');
    const a3 = s.aircraft.find((ac) => ac.id === 'A3');
    if (p3?.status === 'ejected' && p3.ejectAt && chuteLandedAt === null) {
      const st = ejectionAt(p3.ejectAt, s.t - p3.ejectAt.t, { windFromDeg: 298, windKt: 0 }, THRESHOLD_DATA_ELEV_FT);
      if (st.down) chuteLandedAt = s.t;
    }
    if (a2?.deconflict && /AVOID CHUTE: go around/.test(a2.deconflict)) sawGoAroundTag = true;
    if (a2?.phase === 'go_around') a2GoAround = true;
    if (chuteLandedAt !== null && s.t >= 25) {
      if (a3?.deconflict && /AVOID CHUTE/.test(a3.deconflict)) a3Dodged = true;
      if (a3?.onGround || a3?.landed) a3Landed = true;
    }
  }
  assert.ok(sawGoAroundTag && a2GoAround, 'powered aircraft on final goes around for an airborne parachute');
  assert.ok(chuteLandedAt !== null && chuteLandedAt < 25, `parachute reaches ground before A3 starts (${chuteLandedAt} s)`);
  assert.equal(a3Dodged, false, 'aircraft no longer dodge once parachute is on the ground');
  assert.ok(a3Landed, 'subsequent aircraft on final lands normally after parachute is down');

  // Direct pure-function check: grounded/empty parachute list yields no avoidance; PFL on final still sidesteps rather than going around.
  const pflOnFinal = freeze([{ id: 'F1', active: true, x: 0, y: 0, alt: 2500, gsKt: 120, trackDeg: 90, phase: 'final', engineFailed: true }], () => null, () => null);
  const chuteTrack = Array.from({ length: 16 }, (_, s) => ({ x: 1500, y: 0, z: 2500 - 20 * s }));
  const pflDec = decideParachuteAvoidance(pflOnFinal, [{ id: 'CH1', x: 1500, y: 0, alt: 2500, gsFtps: 0, track: chuteTrack }]);
  assert.equal(pflDec[0]?.move, 'parachute_sidestep', 'engine-failed aircraft on final side-steps rather than going around');
  assert.deepEqual(decideParachuteAvoidance(pflOnFinal, []), []);
});

test('TR-250: extended downwind adjusts bank and descent to roll out on centreline and on the 3° glide path without levelling off early', () => {
  const PAT_ASTRA = astraFor(MJ.routesForOtherTypes.find((r) => r.id === 'PAT_ASTRA'));
  const CROSSWINDS = [
    { windFromDeg: 260, windKt: 25 },
    { windFromDeg: 30, windKt: 20 },
    { windFromDeg: 298, windKt: 10 },
  ];
  const aimPoint = (th, dep) => {
    const len = Math.max(1, Math.hypot(dep.x - th.x, dep.y - th.y));
    const k = NUMBER_BASE_PAST_THRESHOLD_FT / len;
    return { x: th.x + (dep.x - th.x) * k, y: th.y + (dep.y - th.y) * k };
  };
  const cases = [
    {
      name: 'PAT1',
      points: PAT.points,
      win: PAT.points[12],
      build: (w) => {
        const c = buildCircuit(PAT.points, w.windFromDeg, w.windKt);
        return { base: c.track, perch: c.perch, numbers: c.numbers };
      },
      extend: (from, w, built, ext) => buildExtendedDownwind(PAT.points, from, w.windFromDeg, w.windKt, built.perch, ext, 1000, built.numbers),
    },
    {
      name: 'PAT_ASTRA',
      points: PAT_ASTRA.points,
      win: PAT_ASTRA.points[ASTRA_POINT.window],
      build: (w) => {
        const c = buildAstraCircuit(PAT_ASTRA.points, w.windFromDeg, w.windKt, PAT_ASTRA.numbers);
        return { base: c.fromInitial, perch: c.perch, numbers: c.numbers };
      },
      extend: (from, w, built, ext) => buildAstraExtendedDownwind(PAT_ASTRA.points, from, w.windFromDeg, w.windKt, built.perch, ext, 1000, built.numbers),
    },
  ];

  for (const cfg of cases) {
    const th = cfg.points[0], dep = cfg.points[1], aim = aimPoint(th, dep);
    const glideSlope = (cfg.win.alt - THRESHOLD_DATA_ELEV_FT) / Math.hypot(cfg.win.x - aim.x, cfg.win.y - aim.y);
    const glideAlt = (p) => THRESHOLD_DATA_ELEV_FT + glideSlope * Math.hypot(p.x - aim.x, p.y - aim.y);

    for (const w of CROSSWINDS) {
      const built = cfg.build(w);
      const ro0 = built.base.find((p) => p.tag === 'break_rollout');
      const from = { x: ro0.x, y: ro0.y, alt: ro0.alt, kias: ro0.kt, headingDeg: ro0.headingDeg, bankDeg: ro0.bankDeg ?? 0 };
      const results = {};
      for (const ext of [2000, 5000]) {
        const res = cfg.extend(from, w, built, ext);
        const crossFt = legOffsetsFt(th, dep, res.rollout).crossFt;
        const perchIdx = res.track.findIndex((p) => p.tag === 'perch');
        const winIdx = res.track.findIndex((p) => p.tag === 'window');
        assert.ok(perchIdx >= 0 && winIdx > perchIdx + 4, `${cfg.name} ${w.windFromDeg}/${w.windKt} ext=${ext}: valid final turn`);
        const maxRightOvershoot = Math.max(0, ...res.track.slice(perchIdx).map((p) => legOffsetsFt(th, dep, p).crossFt));
        assert.ok(Math.abs(crossFt) <= 20, `${cfg.name} ${w.windFromDeg}/${w.windKt} ext=${ext}: rollout on centreline (${crossFt.toFixed(1)} ft)`);
        assert.ok(maxRightOvershoot <= 30, `${cfg.name} ${w.windFromDeg}/${w.windKt} ext=${ext}: max right overshoot <= 30 ft (${maxRightOvershoot.toFixed(1)} ft)`);

        const roPt = res.track[winIdx];
        const expectedAlt = Math.min(from.alt, glideAlt(res.rollout));
        assert.ok(Math.abs(roPt.alt - expectedAlt) <= 25, `${cfg.name} ${w.windFromDeg}/${w.windKt} ext=${ext}: on 3° glide path at rollout (${roPt.alt.toFixed(1)} vs ${expectedAlt.toFixed(1)} ft)`);

        // Continuous descent right into rollout over last ~800-1,000 ft of final_turn ending at tag 'window'.
        let backIdx = winIdx - 1;
        let dist = Math.hypot(roPt.x - res.track[backIdx].x, roPt.y - res.track[backIdx].y);
        while (backIdx > perchIdx + 1 && dist < 800) {
          dist += Math.hypot(res.track[backIdx].x - res.track[backIdx - 1].x, res.track[backIdx].y - res.track[backIdx - 1].y);
          backIdx--;
        }
        const prevStepDist = Math.max(1, Math.hypot(res.track[winIdx - 1].x - res.track[winIdx - 2].x, res.track[winIdx - 1].y - res.track[winIdx - 2].y));
        const lastStepDist = Math.hypot(roPt.x - res.track[winIdx - 1].x, roPt.y - res.track[winIdx - 1].y);
        const preDtMin = ((winIdx - 1 - backIdx) * 0.4 + 0.4 * Math.min(1, lastStepDist / prevStepDist)) / 60;
        const preFpm = (roPt.alt - res.track[backIdx].alt) / preDtMin;
        assert.ok(preFpm < -250, `${cfg.name} ${w.windFromDeg}/${w.windKt} ext=${ext}: continuous pre-rollout descent (${preFpm.toFixed(0)} fpm)`);

        // Mid-turn descent rate (25%..75% inside final_turn, pure 0.4 s recorded steps).
        const iMidA = perchIdx + 1 + Math.floor((winIdx - 1 - perchIdx - 1) * 0.25);
        const iMidB = perchIdx + 1 + Math.floor((winIdx - 1 - perchIdx - 1) * 0.75);
        const midFpm = (res.track[iMidB].alt - res.track[iMidA].alt) / (((iMidB - iMidA) * 0.4) / 60);
        results[ext] = { roAlt: roPt.alt, midFpm };
      }
      assert.ok(results[5000].roAlt > results[2000].roAlt + 100, `${cfg.name} ${w.windFromDeg}/${w.windKt}: 5000 ft rolls out higher than 2000 ft`);
      assert.ok(results[5000].midFpm > results[2000].midFpm, `${cfg.name} ${w.windFromDeg}/${w.windKt}: 5000 ft has shallower mid-turn descent (${results[5000].midFpm.toFixed(0)} vs ${results[2000].midFpm.toFixed(0)} fpm)`);
    }
  }
});
