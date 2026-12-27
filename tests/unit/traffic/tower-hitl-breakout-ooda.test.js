// Checks: Tower ON runway-busy move-overs and low approaches bill as Purple Tier 2a HITL (while Tower OFF stays Green Tier 0),
//   climb from mid-runway onto a pure 90-deg crosswind and clear tags cleanly on centerline/departure end; a Grob on initial does
//   not falsely move over when a perching Harvard crosses clear; and simultaneous breakouts stay within 3,500-4,500 ft, separate
//   via CAR 602.19 human OODA with zero collisions, show [REJOINING] in the breakout area, replay bit-exact across rewind;
//   and break-later spacing caps strictly at the departure end and transitions to fly-through past it (CT-156 & CT-102B).
// Serves: TR-240, TR-241, TR-251, ALL-R17.
// Expected values: the owner's 4 Dec 2026 & 6 Dec 2026 rulings (TR-240, TR-241, TR-251), CAR 602.19, and 15 Wing AIF 26-02 Amdt 2
//   para 2c / 3i (3,500 ft CT-156 / 3,000 ft CT-102B pattern height; 3,500-4,500 ft breakout area), using shared ±100 ft margins.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, RUNWAY_29L_HDG_DEG } from '../../../src/modules/traffic/airfield.js';
import { legOffsetsFt } from '../../../src/core/geo.js';
import { wrapDeg180 } from '../../../src/core/angles.js';

const MOOSE_JAW = BUILT_IN[0].profile;

test('TR-240 & TR-241: Tower runway-busy HITL, mid-runway 90-deg crosswind, Grob initial clearance, CAR 602.19 breakout OODA, and clean tags', () => {
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const crosswindTrackDeg = (RUNWAY_29L_HDG_DEG - 90 + 360) % 360;

  // 1. Tower ON move-over & low approach bill Purple Tier 2a; Tower OFF stays Green Tier 0; mid-runway overshoot climbs cleanly
  //    onto a pure 90-deg crosswind and clears tags on centerline / departure end.
  {
    const setupOn = structuredClone(MOOSE_JAW);
    Object.assign(setupOn, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setupOn.aircraft = [
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 0, intent: 'touch_and_go' },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 6, intent: 'touch_and_go' },
    ];
    const logOn = createHotSpotLog({ scenarioId: 'tr240_on', warmupSec: 0 });
    const simOn = createSim(setupOn, { seed: 43, headless: false, hotSpotLog: logOn });
    let sawTowerMoveOver = false;
    let clearedOnCenterline = false;
    let cwSamples = 0;
    let maxCwErrDeg = 0;
    let depAltFt = null;
    for (let s = 1; s <= 170; s++) {
      simOn.stepTo(s);
      const h2 = simOn.state().aircraft.find((a) => a.id === 'H2');
      if (!h2) continue;
      const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, h2);
      if (h2.behaviour?.includes('TOWER: move over')) sawTowerMoveOver = true;
      if (depAltFt == null && off.alongFt >= rwyLen) depAltFt = h2.alt;
      if (sawTowerMoveOver && h2.phase === 'climb' && Math.abs(off.crossFt) <= 150
        && !h2.behaviour?.includes('MOVE OVER') && !h2.behaviour?.includes('TOWER:')) {
        clearedOnCenterline = true;
      }
      if (h2.phase === 'crosswind' && Math.abs(h2.bankDeg ?? 0) < 3) {
        cwSamples++;
        maxCwErrDeg = Math.max(maxCwErrDeg, Math.abs(wrapDeg180((h2.trackDeg ?? 0) - crosswindTrackDeg)));
      }
    }
    logOn.flush(170);
    const moOn = logOn.getEvents().filter((e) => e.primaryKind === 'tower_move_over');
    assert.equal(sawTowerMoveOver, true, 'Tower ON move-over should display [TOWER: move over for ...]');
    assert.equal(clearedOnCenterline, true, 'Move-over tag should clear back to normal pattern once back on centerline');
    assert.ok(depAltFt > 2250, `Mid-runway overshoot should already be climbing past 2,250 ft by departure end (got ${Math.round(depAltFt)} ft)`);
    assert.ok(cwSamples > 0 && maxCwErrDeg <= 5, `Crosswind leg should fly pure 90 deg track within 5 deg (samples=${cwSamples}, err=${maxCwErrDeg.toFixed(1)} deg)`);
    assert.ok(moOn.length >= 1 && moOn[0].maxTier === 2 && moOn[0].hasTowerHitl && moOn[0].hasRunwayBusy,
      'Tower ON runway-busy move-over must bill as Purple Tier 2a with hasTowerHitl & hasRunwayBusy');

    // Tower OFF on the same runway-busy encounter stays pilot-only Green Tier 0.
    const setupOff = structuredClone(setupOn);
    setupOff.proceduresOnly = true;
    const logOff = createHotSpotLog({ scenarioId: 'tr240_off', warmupSec: 0 });
    const simOff = createSim(setupOff, { seed: 43, headless: true, hotSpotLog: logOff });
    simOff.stepTo(110);
    logOff.flush(110);
    const rbOff = logOff.getEvents().filter((e) => e.hasRunwayBusy);
    assert.ok(rbOff.length >= 1 && rbOff.every((e) => e.maxTier === 0 && !e.hasTowerHitl),
      'Tower OFF runway-busy must remain pilot-only Green Tier 0 (hasTowerHitl=false)');
  }

  // 2. Tower ON centerline low approach over a rolling full stop bills Purple Tier 2a and clears at departure end.
  {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setup.aircraft = [
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 0, intent: 'full_stop' },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 25, intent: 'touch_and_go' },
    ];
    const log = createHotSpotLog({ scenarioId: 'tr240_la', warmupSec: 0 });
    const sim = createSim(setup, { seed: 42, headless: false, hotSpotLog: log });
    let sawTowerLa = false;
    let clearedAtDep = false;
    for (let s = 1; s <= 150; s++) {
      sim.stepTo(s);
      const h2 = sim.state().aircraft.find((a) => a.id === 'H2');
      if (!h2) continue;
      if (h2.behaviour?.includes('TOWER: low approach')) sawTowerLa = true;
      if (sawTowerLa && h2.phase === 'climb' && !h2.behaviour?.includes('LOW APPROACH') && !h2.behaviour?.includes('TOWER:')) {
        clearedAtDep = true;
      }
    }
    log.flush(150);
    const laEvs = log.getEvents().filter((e) => e.primaryKind === 'tower_low_approach');
    assert.equal(sawTowerLa, true, 'Tower ON full-stop low approach should display [TOWER: low approach for ...]');
    assert.equal(clearedAtDep, true, 'Centerline low approach tag should clear at departure end into climb');
    assert.ok(laEvs.length >= 1 && laEvs[0].maxTier === 2 && laEvs[0].hasTowerHitl && laEvs[0].hasRunwayBusy,
      'Tower ON centerline low approach must bill as Purple Tier 2a');
  }

  // 3. Grob on initial at 3,000 ft does not falsely move over when a perching Harvard crosses clear (> 200 ft below or > 500 ft laterally).
  for (const dtH of [2, 4]) {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: true });
    setup.aircraft = [
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 10, startsAtSec: 10 + dtH },
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 11, startsAtSec: 10 },
    ];
    const sim = createSim(setup, { seed: 7, headless: true });
    let gMoved = null;
    for (let s = 1; s <= 85; s++) {
      sim.stepTo(s);
      const g = sim.state().aircraft.find((a) => a.id === 'G1');
      if (g?.deconflict) gMoved = g.deconflict;
    }
    assert.equal(gMoved, null, `Grob on initial must not falsely move over for clear perching Harvard at dtH=${dtH}s (got ${gMoved})`);
  }

  // 4. Simultaneous & staggered-wave breakouts stay inside 3,500-4,500 ft, separate via CAR 602.19 human OODA with
  //    zero collisions, switch badge to [REJOINING] once in the breakout area, and replay bit-exact across rewind.
  {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setup.aircraft = [
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 1, startsAtSec: 0 },
      { id: 'G2', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 3, startsAtSec: 0 },
      { id: 'G3', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 7, startsAtSec: 0 },
      { id: 'G4', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 10, startsAtSec: 0 },
      { id: 'G5', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 11, startsAtSec: 0 },
      { id: 'G6', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 1, startsAtSec: 25 },
      { id: 'G7', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 4, startsAtSec: 25 },
      { id: 'G8', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 7, startsAtSec: 25 },
      { id: 'G9', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 10, startsAtSec: 25 },
      { id: 'G10', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 11, startsAtSec: 25 },
    ];
    const log = createHotSpotLog({ scenarioId: 'tr241_ooda', warmupSec: 0 });
    const sim = createSim(setup, { seed: 77, headless: false, hotSpotLog: log });
    let maxAltFt = 0;
    let sawRejoining = false;
    let sawOodaRow = false;
    // Generous 240 s horizon (TR-281 / V2.656 smooth climb pull-ups shift converging right-of-way past s=200).
    for (let s = 1; s <= 240; s++) {
      sim.stepTo(s);
      if (s === 5) for (const id of ['G1', 'G2', 'G3', 'G4', 'G5']) sim.command(id, 'breakout');
      if (s === 30) for (const id of ['G6', 'G7', 'G8', 'G9', 'G10']) sim.command(id, 'breakout');
      for (const a of sim.state().aircraft) {
        if (Number.isFinite(a.alt)) maxAltFt = Math.max(maxAltFt, a.alt);
        if (a.phase === 'rejoin' && a.behaviour?.includes('REJOINING')) sawRejoining = true;
        if (a.behaviour?.includes('right of way')) sawOodaRow = true;
      }
    }
    log.flush(240);
    assert.equal(sim.throughput().collisions, 0, 'Two waves of simultaneous Grob breakouts must have zero mid-air collisions');
    assert.ok(maxAltFt <= 4550, `Breakouts must stay inside the orders 3,500-4,500 ft breakout area (max=${Math.round(maxAltFt)} ft)`);
    assert.equal(sawRejoining, true, 'Breakout aircraft should display [REJOINING] once reaching the breakout area');
    assert.equal(sawOodaRow, true, 'CAR 602.19 breakout OODA should activate on converging breakout traffic');

    // Rewind determinism across OODA sighting & re-plan window
    sim.seek(120);
    sim.stepTo(160);
    const snapA = sim.state().aircraft.map((a) => ({ id: a.id, x: a.x, y: a.y, alt: a.alt, beh: a.behaviour }));
    sim.stepTo(185);
    sim.seek(120);
    sim.stepTo(160);
    const snapB = sim.state().aircraft.map((a) => ({ id: a.id, x: a.x, y: a.y, alt: a.alt, beh: a.behaviour }));
    assert.deepEqual(snapA, snapB, 'Breakout OODA sightings and actions must replay bit-exact across rewind');
  }
});

test('TR-251: break-later never starts past the departure end and turns into a fly-through when the departure end is not enough', () => {
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const runScenario = (windKt, aircraft, endSec) => {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt, deconflict: true, randomize: false, proceduresOnly: true });
    setup.aircraft = aircraft;
    const sim = createSim(setup, { seed: 42, headless: false });
    const prevPhase = new Map();
    const breakStartAlong = new Map();
    const cwTurnAlong = new Map();
    const tracked = new Map();
    for (let step = 1; step <= Math.round(endSec / 0.1); step++) {
      sim.stepTo(step * 0.1);
      for (const a of sim.state().aircraft) {
        let info = tracked.get(a.id);
        if (!info) {
          info = { sawBreakLater: false, sawFlyThrough: false, sawCw: false, sawOuter: false, minFtAlt: Infinity, maxFtAlt: -Infinity };
          tracked.set(a.id, info);
        }
        const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a);
        const prev = prevPhase.get(a.id);
        if (a.behaviour?.includes('break later')) info.sawBreakLater = true;
        if (prev === 'initial' && a.phase === 'break' && !breakStartAlong.has(a.id)) breakStartAlong.set(a.id, off.alongFt);
        if (a.behaviour?.includes('fly-through')) info.sawFlyThrough = true;
        if (info.sawFlyThrough && !info.sawOuter) {
          info.minFtAlt = Math.min(info.minFtAlt, a.alt);
          info.maxFtAlt = Math.max(info.maxFtAlt, a.alt);
          if (prev === 'go_around' && a.phase === 'crosswind' && !cwTurnAlong.has(a.id)) cwTurnAlong.set(a.id, off.alongFt);
          if (a.phase === 'crosswind') info.sawCw = true;
          if (a.phase === 'outer_downwind') info.sawOuter = true;
        }
        prevPhase.set(a.id, a.phase);
      }
    }
    return { collisions: sim.throughput().collisions, breakStartAlong, cwTurnAlong, tracked };
  };

  for (const { type, routeId, startIndex, patAltFt, congestedWindKt, capWindKt } of [
    // CT-156 breaks at 220 KIAS vs CT-102B 180 KIAS, so 70 kt puts CT-156 A1's break (~6,760 ft) beside CT-102B at 60 kt (~6,652 ft).
    { type: 'CT-156', routeId: 'PAT1', startIndex: 8, patAltFt: 3500, congestedWindKt: 70, capWindKt: 75 },
    { type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 5, patAltFt: 3000, congestedWindKt: 60, capWindKt: 70 },
  ]) {
    // 1. Achievable downwind spacing: follower flies break_later with break start strictly <= departure end.
    const mod = runScenario(10, [
      { id: 'A1', type, routeId, startIndex, startsAtSec: 0 },
      { id: 'A2', type, routeId, startIndex, startsAtSec: 6 },
    ], 120);
    assert.equal(mod.collisions, 0, `${type} moderate break-later must have zero collisions`);
    assert.equal(mod.tracked.get('A2')?.sawBreakLater, true, `${type} follower should break later behind lead`);
    const modAlong = mod.breakStartAlong.get('A2');
    assert.ok(Number.isFinite(modAlong) && modAlong <= rwyLen, `${type} break-later start must stay <= departure end (${Math.round(modAlong)} vs ${Math.round(rwyLen)} ft)`);

    // 2. Congested queue reaching the departure-end cap: A2 breaks later <= departure end, A3 turns into fly-through.
    const congested = runScenario(congestedWindKt, [
      { id: 'A1', type, routeId, startIndex, startsAtSec: 0 },
      { id: 'A2', type, routeId, startIndex, startsAtSec: 5 },
      { id: 'A3', type, routeId, startIndex, startsAtSec: 10 },
    ], 160);
    assert.equal(congested.collisions, 0, `${type} departure-end cap + fly-through must have zero collisions`);
    assert.equal(congested.tracked.get('A2')?.sawBreakLater, true, `${type} A2 should break later before departure end`);
    const a2Along = congested.breakStartAlong.get('A2');
    assert.ok(Number.isFinite(a2Along) && a2Along <= rwyLen, `${type} capped break-later must start <= departure end (${Math.round(a2Along)} vs ${Math.round(rwyLen)} ft)`);
    const a3 = congested.tracked.get('A3');
    assert.equal(a3?.sawFlyThrough, true, `${type} A3 must transition to fly-through when departure end is not enough`);
    assert.ok(Math.abs(a3.minFtAlt - patAltFt) <= 100 && Math.abs(a3.maxFtAlt - patAltFt) <= 100,
      `${type} fly-through must hold ${patAltFt} ft pattern altitude ±100 ft (${Math.round(a3.minFtAlt)}..${Math.round(a3.maxFtAlt)} ft)`);
    assert.ok(congested.cwTurnAlong.get('A3') >= rwyLen, `${type} fly-through crosswind turn must occur at departure end`);
    assert.equal(a3?.sawCw && a3?.sawOuter, true, `${type} fly-through must turn crosswind onto outer downwind`);

    // 3. Strong headwind pushing built break right to departure end (maxLaterFt === 0): still checks spacing and flies through.
    const cap = runScenario(capWindKt, [
      { id: 'A1', type, routeId, startIndex, startsAtSec: 0 },
      { id: 'A2', type, routeId, startIndex, startsAtSec: 4 },
    ], 220);
    assert.equal(cap.collisions, 0, `${type} maxLaterFt=0 fly-through must have zero collisions`);
    const capA2 = cap.tracked.get('A2');
    assert.equal(capA2?.sawFlyThrough, true, `${type} trailing aircraft at departure-end headwind cap must fly through`);
    assert.ok(Math.abs(capA2.minFtAlt - patAltFt) <= 100 && Math.abs(capA2.maxFtAlt - patAltFt) <= 100,
      `${type} maxLaterFt=0 fly-through must hold ${patAltFt} ft pattern altitude ±100 ft`);
    assert.ok(cap.cwTurnAlong.get('A2') >= rwyLen, `${type} maxLaterFt=0 fly-through turn must occur at departure end`);
    assert.equal(capA2?.sawCw && capA2?.sawOuter, true, `${type} maxLaterFt=0 fly-through must turn crosswind onto outer downwind`);
  }
});
