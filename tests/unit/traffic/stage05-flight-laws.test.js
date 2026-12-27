// Checks: Stage 0.5 Traffic flight laws (TR-233 to TR-236): distinct Low Approach (2,100 ft), Move-Over (±897 ft at
//   2,100 ft), and Go-Around (2,500 ft) for CT-156 and CT-102B; post-departure climb returns to normal pattern
//   standing; same-fleet final-turn beats initial and initial never climbs out into traffic above; a touch-and-go
//   never lands while a full stop is on 29L (Tower ON low approach vs Tower OFF go-around); and 10 Mile Lake arrivals
//   never start below pattern altitude and converge smoothly onto the rejoin line.
// Serves: TR-233, TR-234, TR-235, TR-236.
// Expected values: the owner's 2–3 Dec 2026 rulings (2,100 ft low approach/move-over, 2,500 ft go-around, ±897 ft
//   measured half-gap TR-229, > 200 ft level-initial/descending-final-turn clearance, WFO S2 art 401 para 7 1 NM
//   rejoin stabilization) with shared ±100 ft / ±10 kt margins.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { decide, plannedStackInfo } from '../../../src/modules/traffic/deconflict.js';
import { manoeuvreStandingOf } from '../../../src/modules/traffic/manoeuvres.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, RUNWAY_29L_29R_HALF_GAP_FT } from '../../../src/modules/traffic/airfield.js';
import { legOffsetsFt } from '../../../src/core/geo.js';

const MOOSE_JAW = BUILT_IN[0].profile;

test('Stage 0.5 flight laws: distinct runway-pass manoeuvres, same-fleet right-of-way, 29L full-stop clearance, and above-pattern 10 Mile Lake rejoins', () => {
  // 1. Distinct Low Approach (2,100 ft centerline), Move-Over (2,100 ft +897 ft right), and Go-Around (2,500 ft)
  //    for both CT-156 and CT-102B, returning to normal pattern standing once climbing past the departure end.
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  for (const [type, routeId, startIndex] of [['CT-156', 'PAT1', 12], ['CT-102B', 'PAT_ASTRA', 4]]) {
    const runPass = (cmd) => {
      const setup = structuredClone(MOOSE_JAW);
      Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: false, randomize: false });
      setup.aircraft = [{ id: 'A1', type, routeId, startIndex, startsAtSec: 0 }];
      const sim = createSim(setup, { seed: 1, headless: true });
      sim.stepTo(5);
      sim.command('A1', cmd);
      let midAlt = null, midCross = null, climbStanding = null;
      for (let sec = 6; sec <= 90; sec++) {
        sim.stepTo(sec);
        const a = sim.state().aircraft.find((ac) => ac.id === 'A1');
        const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a);
        if (midAlt === null && off.alongFt >= rwyLen * 0.45 && off.alongFt <= rwyLen * 0.85) {
          midAlt = a.alt;
          midCross = off.crossFt;
        }
        if (climbStanding === null && a.phase === 'climb' && off.alongFt > rwyLen + 500) {
          climbStanding = manoeuvreStandingOf({ ...a, flown: { kind: 'move', route: { id: a.command === 'low_approach' ? 'LOW_APPROACH_FLOWN' : a.command === 'move_over' ? 'MOVE_OVER_FLOWN' : 'GO_AROUND_FLOWN' } } });
        }
      }
      return { midAlt, midCross, climbStanding };
    };
    const la = runPass('low_approach');
    const mo = runPass('move_over');
    const ga = runPass('go_around');
    assert.ok(la.midAlt !== null && Math.abs(la.midAlt - 2100) <= 100 && Math.abs(la.midCross) <= 120,
      `${type} low approach should level near 2,100 ft on centerline (got alt=${la.midAlt}, cross=${la.midCross})`);
    assert.ok(mo.midAlt !== null && Math.abs(mo.midAlt - 2100) <= 100 && Math.abs(mo.midCross - RUNWAY_29L_29R_HALF_GAP_FT) <= 150,
      `${type} move-over should level near 2,100 ft ~897 ft right (got alt=${mo.midAlt}, cross=${mo.midCross})`);
    assert.ok(ga.midAlt !== null && ga.midAlt >= 2350,
      `${type} go-around should climb toward 2,500 ft over the runway (got alt=${ga.midAlt})`);
    assert.equal(la.climbStanding, 'climb_out', `${type} low approach should return to normal pattern standing past departure end`);
    assert.equal(mo.climbStanding, 'climb_out', `${type} move-over should return to normal pattern standing past departure end`);
    assert.equal(ga.climbStanding, 'climb_out', `${type} go-around should return to normal pattern standing past departure end`);
  }

  // 2. Same-fleet pastPerch: G10 in final_turn holds right-of-way over G4 on initial, and initial never climbs out via breakout.
  const pairSetup = structuredClone(MOOSE_JAW);
  Object.assign(pairSetup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false });
  pairSetup.aircraft = [
    { id: 'G4', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 5, startsAtSec: 0 },
    { id: 'G10', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 3, startsAtSec: 4 },
  ];
  const pSim = createSim(pairSetup, { seed: 2, headless: true });
  let g4Breakout = false, g10GaveWay = false;
  for (let sec = 1; sec <= 45; sec++) {
    pSim.stepTo(sec);
    const g4 = pSim.state().aircraft.find((ac) => ac.id === 'G4');
    const g10 = pSim.state().aircraft.find((ac) => ac.id === 'G10');
    if (g4.command === 'breakout' || g4.deconflict?.move === 'breakout') g4Breakout = true;
    if (g10.deconflict?.with === 'G4' && (g10.deconflict.move === 'go_around' || g10.deconflict.move === 'breakout')) g10GaveWay = true;
  }
  assert.equal(g4Breakout, false, 'aircraft on initial must never climb out in a breakout');
  assert.equal(g10GaveWay, false, 'same-fleet final_turn should hold right-of-way over initial');
  const clearDesc = plannedStackInfo(
    { id: 'G4', type: 'CT-102B', phase: 'initial', alt: 3000, climbFtps: 0 },
    { id: 'G10', type: 'CT-102B', phase: 'final_turn', alt: 2740, climbFtps: -12 },
  );
  assert.equal(clearDesc.planned, true, 'descending final_turn > 200 ft beneath strictly level initial should be treated as clear/planned');

  // 3. 29L full-stop clearance: touch-and-go behind a full stop gets Tower low approach (ON) vs go-around (OFF).
  for (const [proceduresOnly, expectedCmd] of [[false, 'low_approach'], [true, 'go_around']]) {
    const rwSetup = structuredClone(MOOSE_JAW);
    Object.assign(rwSetup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly });
    rwSetup.aircraft = [
      { id: 'FS', type: 'CT-156', routeId: 'PAT1', startIndex: 9, startsAtSec: 0, intent: 'full_stop' },
      { id: 'TG', type: 'CT-156', routeId: 'PAT1', startIndex: 9, startsAtSec: 25, intent: 'touch_and_go' },
    ];
    const rwSim = createSim(rwSetup, { seed: 3, headless: true });
    let seenCmd = null;
    for (let sec = 1; sec <= 240; sec++) {
      rwSim.stepTo(sec);
      const tg = rwSim.state().aircraft.find((ac) => ac.id === 'TG');
      if (tg.command === 'low_approach' || tg.command === 'move_over' || tg.command === 'go_around') {
        seenCmd = tg.command;
        break;
      }
    }
    assert.equal(seenCmd, expectedCmd, `touch-and-go behind full stop with proceduresOnly=${proceduresOnly} should fly ${expectedCmd} (got ${seenCmd})`);
  }

  // 4. 10 Mile Lake arrivalSpread: starts strictly at or above pattern altitude (never below) and converges smoothly by settleSec.
  const arrSetup = structuredClone(MOOSE_JAW);
  Object.assign(arrSetup, { windFromDeg: 298, windKt: 10, deconflict: false, randomize: false });
  arrSetup.aircraft = [];
  const arrSim = createSim(arrSetup, { seed: 4, headless: true });
  arrSim.spawn({
    id: 'ARR1', type: 'CT-156', routeId: 'ENT1', startPoint: 1, backFt: 7 * 6076.12,
    arrivalSpread: { crossFt: 3000, altOffsetFt: 800, ktOffset: 15, settleSec: 60 },
  });
  let minAlt = Infinity, startAlt = null, endAlt = null;
  for (let sec = 0; sec <= 65; sec++) {
    arrSim.stepTo(sec);
    const a = arrSim.state().aircraft.find((ac) => ac.id === 'ARR1');
    if (sec === 0) startAlt = a.alt;
    if (a.alt < minAlt) minAlt = a.alt;
    if (sec === 62) endAlt = a.alt;
  }
  assert.ok(startAlt >= 4250, `10 Mile Lake OHB arrival should start above pattern alt (got ${startAlt})`);
  assert.ok(minAlt >= 3490, `10 Mile Lake arrival must never dip below pattern alt (minAlt=${minAlt})`);
  assert.ok(Math.abs(endAlt - 3500) <= 25, `10 Mile Lake arrival should converge to 3,500 ft by settleSec (got ${endAlt})`);
});
