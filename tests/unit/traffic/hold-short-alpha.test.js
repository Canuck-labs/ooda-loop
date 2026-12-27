// Checks: Hold-Short Alpha F2 geometry, static 0 KIAS takeoff roll across CT-156/CT-102B/CT-157 and density-altitude/wind variations, smooth climb-out liftoff seam, Annex J 1.b calls (with proceduresOnly check), all onGround safety & runway-busy guards, 3D T/O flap/gear config, and snapshot/restore determinism.
// Serves: Traffic Pattern Sim Phase C Slice 4a (TR-265: Hold-Short Alpha on F2 connector & static 0 KIAS takeoff roll).
// Expected values: F2 Alpha hold bar at 250 ft north of RWY 29L centerline (runway-markings.js), 120 ft queue spacing clear of 29R hold bar (1,523 ft), hot > std > cold roll distance and headwind < calm roll distance from standard aerodynamics, and Annex J 1.b verbatim phraseology.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import {
  FIELD_ELEV_FT,
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  HOLD_FROM_CENTRELINE_FT,
  HOLD_ALPHA_SPACING_FT,
  RUNWAY_29L_TRUE_HDG_DEG,
  holdShortSlotPos,
  runwayFrameFt,
  magneticToTrue,
} from '../../../src/modules/traffic/airfield.js';
import { buildTaxiOutAlpha } from '../../../src/modules/traffic/taxi.js';
import { targetConfigFor } from '../../../src/modules/traffic/view3d.js';
import { wrapDeg180 } from '../../../src/core/angles.js';

const BASE_PROFILE = BUILT_IN[0].profile;

function makeSetup(aircraft = [], extra = {}) {
  return {
    name: 'Hold-Short Alpha Test',
    anchor: structuredClone(BASE_PROFILE.anchor),
    routes: structuredClone(BASE_PROFILE.routes),
    aircraft,
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    conflictLimits: { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 },
    stackedLimits: { latFt: 1500, vertFt: 600 },
    windFromDeg: magneticToTrue(289),
    windKt: 0,
    deconflict: true,
    randomize: false,
    annexJRadio: true,
    ...extra,
  };
}

function runSingleAlphaTakeoff(type, extra = {}) {
  const sim = createSim(makeSetup([], extra), { seed: 123, headless: true });
  const id = sim.spawnAtAlpha({ id: 'A1', type });
  const initAc = sim.state().aircraft.find((a) => a.id === id);
  assert.equal(initAc.onGround, true, `${type} starts onGround`);
  assert.equal(initAc.groundStage, 'hold_short', `${type} starts hold_short`);
  assert.equal(initAc.kt, 0, `${type} starts at 0 KIAS`);
  assert.equal(initAc.alt, FIELD_ELEV_FT, `${type} starts at field elevation`);

  const roster0 = sim.activeRoster();
  if (type === 'CT-102B') {
    assert.equal(roster0.grobsGround, 1);
    assert.equal(roster0.grobsAirborne, 0);
  } else {
    assert.equal(roster0.harvardsGround, 1);
    assert.equal(roster0.harvardsAirborne, 0);
  }

  let sawLineUp = false;
  let sawRoll = false;
  let rollStartAlongFt = null;
  let maxGroundPitchDeg = -999;
  let liftoffAlongFt = null;
  let liftoffKt = null;
  let prev = initAc;
  let climbedPast2000 = false;
  let maxJumpAfterLiftoffFt = 0;
  let postLiftoffMinAlt = Infinity;

  const ux = DEPARTURE_END_29L.x - THRESHOLD_29L.x;
  const uy = DEPARTURE_END_29L.y - THRESHOLD_29L.y;
  const rwyLen = Math.hypot(ux, uy);

  for (let i = 1; i <= 2400; i++) {
    sim.stepTo(i * 0.05);
    const ac = sim.state().aircraft.find((a) => a.id === id);
    assert.ok(ac, `${type} remains active at t=${sim.t}`);
    for (const k of ['x', 'y', 'alt', 'kt', 'groundSpeedKt', 'headingDeg', 'trackDeg', 'bankDeg', 'climbFtps']) {
      assert.ok(Number.isFinite(ac[k]), `${type} finite ${k} at t=${sim.t}: ${ac[k]}`);
    }
    const alongFt = runwayFrameFt(ac.x, ac.y, THRESHOLD_29L, ux / rwyLen, uy / rwyLen).alongFt;
    if (ac.groundStage === 'line_up') sawLineUp = true;
    if (ac.groundStage === 'takeoff_roll') {
      if (!sawRoll) rollStartAlongFt = alongFt;
      sawRoll = true;
      if (Number.isFinite(ac.pitchDeg)) maxGroundPitchDeg = Math.max(maxGroundPitchDeg, ac.pitchDeg);
      assert.ok(ac.alt >= FIELD_ELEV_FT - 0.1 && ac.alt <= FIELD_ELEV_FT + 0.1, `${type} stays on concrete during roll`);
    }
    if (liftoffAlongFt == null && !ac.onGround && sawRoll) {
      liftoffAlongFt = alongFt;
      liftoffKt = ac.kt;
      const stepDistFt = Math.hypot(ac.x - prev.x, ac.y - prev.y);
      maxJumpAfterLiftoffFt = stepDistFt;
      assert.ok(ac.alt >= prev.alt - 0.05, `${type} non-negative climb at liftoff step (${ac.alt.toFixed(2)} vs ${prev.alt.toFixed(2)})`);
      assert.ok(Math.abs(ac.bankDeg) < 2, `${type} wings level at liftoff (${ac.bankDeg.toFixed(2)} deg)`);
      assert.notEqual(ac.phase, 'touch_and_go', `${type} never regresses to touch_and_go at liftoff`);
      assert.notEqual(ac.phase, 'final', `${type} never wraps to final at liftoff`);
    } else if (liftoffAlongFt != null) {
      postLiftoffMinAlt = Math.min(postLiftoffMinAlt, ac.alt);
      assert.ok(ac.alt >= prev.alt - 0.05, `${type} strictly non-negative post-liftoff climb at t=${sim.t}: ${ac.alt.toFixed(2)} < ${prev.alt.toFixed(2)}`);
      assert.ok(ac.phase !== 'touch_and_go' && ac.phase !== 'final' && ac.phase !== 'flare', `${type} never regresses post-liftoff (${ac.phase})`);
      if (ac.alt < FIELD_ELEV_FT + 50) {
        assert.ok(Math.abs(ac.bankDeg) < 2, `${type} wings level below 50 ft AGL (${ac.bankDeg.toFixed(2)} deg)`);
      }
      if (ac.alt >= FIELD_ELEV_FT + 150) {
        climbedPast2000 = true;
        break;
      }
    }
    prev = ac;
  }

  assert.equal(sawLineUp, true, `${type} taxied via F2 line_up`);
  assert.equal(sawRoll, true, `${type} entered 0 KIAS takeoff_roll`);
  assert.ok(liftoffAlongFt != null, `${type} lifted off RWY 29L`);
  assert.ok(maxGroundPitchDeg > 3.5, `${type} rotated positively on ground roll (${maxGroundPitchDeg.toFixed(2)} deg)`);
  assert.ok(maxJumpAfterLiftoffFt < 25, `${type} smooth liftoff seam jump (${maxJumpAfterLiftoffFt.toFixed(1)} ft)`);
  assert.ok(postLiftoffMinAlt >= FIELD_ELEV_FT - 0.5, `${type} no concrete sink after liftoff (${postLiftoffMinAlt.toFixed(2)} ft)`);
  assert.equal(climbedPast2000, true, `${type} climbed cleanly onto departure pattern`);

  return {
    sim,
    comms: sim.comms(),
    rollDistFt: liftoffAlongFt - rollStartAlongFt,
    liftoffAlongFt,
    liftoffKt,
  };
}

test('Hold-Short Alpha F2 geometry, 0 KIAS static roll physics, Annex J 1.b calls, onGround safety guards, and rewind', () => {
  // 1. Alpha F2 queue geometry & rounded taxi-out plan onto 29L.
  const ux = DEPARTURE_END_29L.x - THRESHOLD_29L.x;
  const uy = DEPARTURE_END_29L.y - THRESHOLD_29L.y;
  const rwyLen = Math.hypot(ux, uy);
  const slot0 = holdShortSlotPos(0);
  const slot3 = holdShortSlotPos(3);
  const f0 = runwayFrameFt(slot0.x, slot0.y, THRESHOLD_29L, ux / rwyLen, uy / rwyLen);
  const f3 = runwayFrameFt(slot3.x, slot3.y, THRESHOLD_29L, ux / rwyLen, uy / rwyLen);
  assert.ok(Math.abs(f0.acrossFt - HOLD_FROM_CENTRELINE_FT) < 1, `slot 0 hold bar ~250 ft north of 29L (${f0.acrossFt.toFixed(1)} ft)`);
  assert.ok(Math.hypot(slot3.x - slot0.x, slot3.y - slot0.y) >= 3 * HOLD_ALPHA_SPACING_FT - 1);
  assert.ok(f3.acrossFt < 1200, `slot 3 well clear of 29R hold bar (${f3.acrossFt.toFixed(1)} ft)`);

  const taxiPlan = buildTaxiOutAlpha(0);
  const endPt = taxiPlan.path[taxiPlan.path.length - 1];
  const prevPt = taxiPlan.path[taxiPlan.path.length - 2];
  const endHdg = (Math.atan2(endPt.x - prevPt.x, endPt.y - prevPt.y) * 180 / Math.PI + 360) % 360;
  assert.ok(Math.abs(wrapDeg180(endHdg - RUNWAY_29L_TRUE_HDG_DEG)) < 1.0, `lineup aligns with 298.6° (${endHdg.toFixed(2)}°)`);

  // 2. 0 KIAS static takeoff roll physics: CT-156, CT-102B, CT-157 + density altitude & headwind trends.
  const stdT6 = runSingleAlphaTakeoff('CT-156', { fieldTempC: 15, windKt: 0 });
  const hotT6 = runSingleAlphaTakeoff('CT-156', { fieldTempC: 45, windKt: 0 });
  const coldT6 = runSingleAlphaTakeoff('CT-156', { fieldTempC: -15, windKt: 0 });
  const hwT6 = runSingleAlphaTakeoff('CT-156', { fieldTempC: 15, windFromDeg: RUNWAY_29L_TRUE_HDG_DEG, windKt: 15 });
  const stdGrob = runSingleAlphaTakeoff('CT-102B', { fieldTempC: 15, windKt: 0 });
  const stdCt157 = runSingleAlphaTakeoff('CT-157', { fieldTempC: 15, windKt: 0 });
  // Crosswind & hot strong-headwind liftoff seam checks for both CT-156 and CT-102B:
  runSingleAlphaTakeoff('CT-156', { fieldTempC: 15, windFromDeg: magneticToTrue(260), windKt: 15 });
  runSingleAlphaTakeoff('CT-102B', { fieldTempC: 15, windFromDeg: magneticToTrue(260), windKt: 15 });
  runSingleAlphaTakeoff('CT-156', { fieldTempC: 30, windFromDeg: 269, windKt: 25 });
  runSingleAlphaTakeoff('CT-102B', { fieldTempC: 30, windFromDeg: 269, windKt: 25 });

  assert.ok(stdT6.liftoffKt >= 75 && stdT6.liftoffKt <= 95, `CT-156 liftoff ~85 KIAS (${stdT6.liftoffKt.toFixed(1)})`);
  assert.ok(stdGrob.liftoffKt >= 60 && stdGrob.liftoffKt <= 80, `CT-102B liftoff ~70 KIAS (${stdGrob.liftoffKt.toFixed(1)})`);
  assert.ok(stdCt157.liftoffKt >= 75 && stdCt157.liftoffKt <= 95);
  assert.ok(hotT6.rollDistFt > stdT6.rollDistFt && stdT6.rollDistFt > coldT6.rollDistFt,
    `hot (${hotT6.rollDistFt.toFixed(0)}) > std (${stdT6.rollDistFt.toFixed(0)}) > cold (${coldT6.rollDistFt.toFixed(0)})`);
  assert.ok(hwT6.rollDistFt < stdT6.rollDistFt,
    `15 kt headwind (${hwT6.rollDistFt.toFixed(0)}) < calm (${stdT6.rollDistFt.toFixed(0)})`);
  assert.ok(hotT6.liftoffAlongFt < 3500 && stdGrob.liftoffAlongFt < 3000, 'lifts off well inside 7,250 ft 29L');

  // 3. Annex J 1.b verbatim calls + proceduresOnly Tower silence.
  assert.ok(stdT6.comms.some((c) => c.kind === 'pilot_takeoff_ready' && c.text === 'Tower, A1, at Alpha, ready for departure RWY 29L'));
  assert.ok(stdT6.comms.some((c) => c.kind === 'tower_takeoff_clearance' && /^A1, .*, cleared take-off RWY 29L$/.test(c.text)));
  assert.ok(stdT6.comms.some((c) => c.kind === 'pilot_takeoff_readback' && c.text === 'A1, cleared take-off RWY 29L'));

  const procOnly = runSingleAlphaTakeoff('CT-156', { proceduresOnly: true });
  assert.equal(procOnly.comms.some((c) => c.role === 'tower'), false, 'proceduresOnly emits no Tower calls');
  assert.ok(procOnly.comms.some((c) => c.kind === 'pilot_takeoff_ready'));

  // 4. Safety guards: hold_short does NOT block short-final landing & logs zero hot-spot NMAC/collision; line_up/takeoff_roll DOES occupy 29L.
  const log = createHotSpotLog({ warmupSec: 0 });
  const simHold = createSim(
    makeSetup([{ id: 'ARR1', type: 'CT-156', routeId: 'ENT2', startIndex: 0, startsAtSec: 0, backFt: 7200, intent: 'full_stop' }], { windKt: 0 }),
    { seed: 123, headless: true, hotSpotLog: log },
  );
  simHold.spawnAtAlpha({ id: 'ALP1', type: 'CT-156' });
  let alpHeldWhileArrLanded = false;
  let arrWentAroundForHoldShort = false;
  for (let i = 1; i <= 900; i++) {
    simHold.stepTo(i * 0.05);
    const st = simHold.state();
    assert.equal(st.conflicts.length, 0, 'hold_short/ground never creates UI airborne conflict pill');
    const arr = st.aircraft.find((a) => a.id === 'ARR1');
    const alp = st.aircraft.find((a) => a.id === 'ALP1');
    if (arr && (arr.phase === 'go_around' || arr.deconflict?.includes('Move over'))) arrWentAroundForHoldShort = true;
    if (arr?.phase === 'rollout' && alp?.groundStage === 'hold_short') alpHeldWhileArrLanded = true;
  }
  assert.equal(arrWentAroundForHoldShort, false, 'hold_short at 250 ft off centerline must NOT force arriving aircraft around');
  assert.equal(alpHeldWhileArrLanded, true, 'ALP1 held short while short-final ARR1 rolled out');
  assert.equal(log.getEvents().filter((e) => e.actor === 'ALP1' || e.other === 'ALP1').length, 0, 'zero false hot-spot encounters for ALP1 on ground');

  // Verify line_up / takeoff_roll occupies 29L so an arriving final ship executes runway-busy evasion.
  const simOcc = createSim(makeSetup([], { windKt: 0, proceduresOnly: false }), { seed: 123, headless: true });
  simOcc.spawnAtAlpha({ id: 'DEP1', type: 'CT-156' });
  // Advance until DEP1 starts takeoff_roll, then place ARR2 just outside the -1,500 ft runway-busy gate.
  for (let i = 1; i <= 400; i++) {
    simOcc.stepTo(i * 0.05);
    const dep = simOcc.state().aircraft.find((a) => a.id === 'DEP1');
    if (dep?.groundStage === 'takeoff_roll') break;
  }
  simOcc.spawn({ id: 'ARR2', type: 'CT-156', routeId: 'ENT2', startPoint: 1, backFt: 2500, intent: 'touch_and_go' });
  let arrEvadedActiveRwy = false;
  for (let i = 1; i <= 100; i++) {
    simOcc.stepTo(simOcc.t + 0.05);
    const arr = simOcc.state().aircraft.find((a) => a.id === 'ARR2');
    if (arr && (arr.phase === 'go_around' || arr.command === 'move_over' || arr.deconflict)) {
      arrEvadedActiveRwy = true;
      break;
    }
  }
  assert.equal(arrEvadedActiveRwy, true, 'active takeoff_roll on 29L causes arriving final ship to react to busy runway');

  // 5. view3d targetConfigFor & deterministic snapshot/restore mid-roll.
  for (const ph of ['hold_short', 'line_up', 'line_up_wait', 'takeoff_roll']) {
    const cfg = targetConfigFor({ phase: ph });
    assert.deepEqual({ gear: cfg.gear, flaps: cfg.flaps }, { gear: 1, flaps: 0.5 }, `3D config gear down + T/O flap on ${ph}`);
  }
  const simFwd = createSim(makeSetup([], { windKt: 8 }), { seed: 42 });
  simFwd.spawnAtAlpha({ id: 'R1', type: 'CT-156' });
  simFwd.stepTo(21); // ~21 s, mid takeoff roll
  const snap = simFwd.snapshot();
  simFwd.stepTo(29);
  const fwdEnd = simFwd.state().aircraft.find((a) => a.id === 'R1');

  const simRew = createSim(makeSetup([], { windKt: 8 }), { seed: 42 });
  simRew.restore(snap);
  simRew.stepTo(29);
  const rewEnd = simRew.state().aircraft.find((a) => a.id === 'R1');
  assert.equal(rewEnd.x, fwdEnd.x);
  assert.equal(rewEnd.y, fwdEnd.y);
  assert.equal(rewEnd.alt, fwdEnd.alt);
  assert.equal(rewEnd.kt, fwdEnd.kt);

  // 6. FIFO F2 tail-slot assignment while lead is early in line_up and #2 is hold_short.
  const simQ = createSim(makeSetup([], { windKt: 0 }), { seed: 9, headless: true });
  const s1 = simQ.spawnAtAlpha({ id: 'S1', type: 'CT-156' });
  const s2 = simQ.spawnAtAlpha({ id: 'S2', type: 'CT-156' });
  assert.equal(simQ.alphaSlotsFree(), 2);
  // Advance past 0.5 s clearance so S1 starts line_up (still inside < 120 ft) while S2 stays hold_short in slot 1.
  simQ.stepTo(1.5);
  const st1 = simQ.state().aircraft.find((a) => a.id === s1);
  const st2 = simQ.state().aircraft.find((a) => a.id === s2);
  assert.equal(st1.groundStage, 'line_up');
  assert.equal(st2.groundStage, 'hold_short');
  const s3 = simQ.spawnAtAlpha({ id: 'S3', type: 'CT-102B' });
  const st3 = simQ.state().aircraft.find((a) => a.id === s3);
  assert.equal(simQ.alphaSlotsFree(), 1);
  assert.ok(Math.hypot(st3.x - st1.x, st3.y - st1.y) >= 100, `S3 clears lining-up S1 (${Math.hypot(st3.x - st1.x, st3.y - st1.y).toFixed(1)} ft)`);
  assert.ok(Math.hypot(st3.x - st2.x, st3.y - st2.y) >= 100, `S3 queues behind S2 at slot >= 2 (${Math.hypot(st3.x - st2.x, st3.y - st2.y).toFixed(1)} ft)`);
});
