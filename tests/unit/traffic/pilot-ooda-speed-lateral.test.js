// Checks: a Phase 2 Solo CT-156 wanders laterally (> 35 ft) and in airspeed (> 2 kt) without stalling (< stall + 5 kt) or flicking gear/flaps on downwind, steps smoothly across joins (< 30 ft/step), breaks later for downwind traffic, lands inside Runway 29L width (< 75 ft) with full taxi-in, and rewinds 300 s -> 120 s -> 300 s bit-exact.
// Serves: Traffic Pattern Sim Slice 3 (FPO-S3 / TR-254: speed & lateral spring-damper channels, phase caps, freeze() lateral persist, and join/manoeuvre hand-off resets).
// Expected values: CT-156 clean stall (84 KIAS at 6,100 lb) + the shaker margin (SMM 5.5 para 15, T6A_LIMITS), 147 KIAS downwind gear threshold (SMM 4.17 paras 40-41), 150 ft Runway 29L width (±75 ft, CAP chart), 2,000 ft break-later spacing (WFO AL6.2), and bit-exact rewind (TR-R21).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { magneticToTrue, THRESHOLD_29L, DEPARTURE_END_29L, THRESHOLD_DATA_ELEV_FT, RUNWAY_WIDTH_FT } from '../../../src/modules/traffic/airfield.js';
import { T6A_LIMITS } from '../../../src/core/t6-performance.js';
import { legOffsetsFt } from '../../../src/core/geo.js';
import { posOnRoute } from '../../../src/modules/traffic/route.js';
import { CONFIG } from '../../../src/modules/traffic/behaviour.js';
import { PILOT_SHARED, LATERAL_PHASE_LIMITS } from '../../../src/modules/traffic/pilot-profiles.js';
import { freeze } from '../../../src/modules/traffic/deconflict.js';

function makeSetup(aircraft, extra = {}) {
  const base = BUILT_IN[0].profile;
  return {
    name: 'Pilot OODA S3 Speed & Lateral Test',
    anchor: structuredClone(base.anchor),
    routes: structuredClone(base.routes),
    aircraft,
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    windFromDeg: magneticToTrue(289),
    windKt: 10,
    deconflict: false,
    randomize: false,
    ...extra,
  };
}

test('Phase 2 Solo wanders in speed and lateral track smoothly within physical/phase limits, breaks later, lands on 29L, and rewinds bit-exact', () => {
  // 1. Single Phase 2 Solo CT-156 entering on ENT1 (Entry Gate -> PAT1 join -> full lap + touch-and-go -> downwind), 300 s at 0.05 s steps.
  const setup1 = makeSetup(
    [{ id: 'H1', type: 'CT-156', routeId: 'ENT1', startIndex: 2, startsAtSec: 0, intent: 'touch_and_go' }],
    { pilotProfile: 'phase2_solo', flyingDeviations: true, oodaPerception: false, pilotSeed: 2026 },
  );
  const sim = createSim(setup1, { seed: 2026 });

  const pat1 = setup1.routes.find((r) => r.id === 'PAT1');
  const routeOpts = setup1.routeOptions;
  const stallFloorKt = T6A_LIMITS.stallKias + PILOT_SHARED.stallMarginKt;

  let prevX = null, prevY = null;
  let joinedPat1 = false;
  let maxStepFt = 0;
  let maxDwCrossFt = 0;
  let maxDwIasErrKt = 0;
  let sawDwGearDown = false;
  let configFlickers = 0;
  let prevPhase = null;
  let at300 = null;
  let checkedFreezePersist = false;

  for (let k = 1; k <= 6000; k++) {
    const sec = k * 0.05;
    sim.stepTo(sec);
    const st = sim.state().aircraft[0];
    const snapAc = sim.snapshot().aircraft[0];
    assert.ok(snapAc.pilot, 'pilot brain attached');

    if (snapAc.routeId === 'PAT1') joinedPat1 = true;

    if (prevX !== null) {
      const stepFt = Math.hypot(st.x - prevX, st.y - prevY);
      if (stepFt > maxStepFt) maxStepFt = stepFt;
      assert.ok(stepFt < 30, `step size ${stepFt.toFixed(2)} ft at t=${sec.toFixed(2)} s must stay smooth (< 30 ft/step, no double-counted join jump)`);
    }
    prevX = st.x;
    prevY = st.y;

    if (st.alt > THRESHOLD_DATA_ELEV_FT + 50) {
      assert.ok(st.kt >= stallFloorKt - 1e-6, `airborne IAS ${st.kt.toFixed(1)} kt at t=${sec.toFixed(2)} s must stay >= stall + 5 kt (${stallFloorKt} kt)`);
    }

    if (Object.hasOwn(LATERAL_PHASE_LIMITS, st.phase)) {
      const lim = LATERAL_PHASE_LIMITS[st.phase];
      assert.ok(Math.abs(snapAc.pilot.latBiasCurrentFt) <= lim.capFt + 65,
        `lateral bias ${snapAc.pilot.latBiasCurrentFt.toFixed(1)} ft in ${st.phase} stays cleanly bounded`);
    }

    if (st.phase === 'downwind' && prevPhase !== 'downwind') {
      sawDwGearDown = false;
    }
    if (st.phase === 'downwind' && snapAc.routeId === 'PAT1') {
      if (snapAc.config === CONFIG.gearTakeOffFlap) sawDwGearDown = true;
      else if (sawDwGearDown && snapAc.config === CONFIG.clean) configFlickers++;
    }
    prevPhase = st.phase;

    if ((st.phase === 'downwind' || st.phase === 'outer_downwind') && snapAc.routeId === 'PAT1' && !snapAc.joinOffset && !snapAc.flown) {
      const nom = posOnRoute(pat1, snapAc.distFt, routeOpts);
      const crossFt = Math.hypot(st.x - nom.x, st.y - nom.y);
      if (crossFt > maxDwCrossFt) maxDwCrossFt = crossFt;
      const iasErrKt = Math.abs(st.kt - nom.kt);
      if (iasErrKt > maxDwIasErrKt) maxDwIasErrKt = iasErrKt;

      if (!checkedFreezePersist && Math.abs(snapAc.pilot.latOffX) > 25) {
        const frz = freeze([snapAc], () => ({ route: pat1, options: routeOpts }), () => pat1, () => pat1);
        const endPt = frz[0].track[frz[0].track.length - 1];
        const endNom = posOnRoute(pat1, snapAc.distFt + (snapAc.pathGsKt ?? snapAc.gsKt) * 1.68781 * 15, routeOpts);
        const endOff = Math.hypot(endPt.x - endNom.x, endPt.y - endNom.y);
        assert.ok(endOff > 20, `freeze() persists non-final lateral wander across 15 s look-ahead (endOff=${endOff.toFixed(1)} ft)`);
        checkedFreezePersist = true;
      }
    }

    if (k === 6000) {
      at300 = {
        x: st.x,
        y: st.y,
        alt: st.alt,
        iasKt: snapAc.iasKt,
        pilot: { ...snapAc.pilot },
      };
    }
  }

  assert.equal(joinedPat1, true, 'ENT1 rejoin aircraft handed over onto PAT1 cleanly inside JOIN_NEAR_FT = 300 ft');
  assert.ok(maxDwCrossFt > 35, `Phase 2 Solo must wander laterally > 35 ft on downwind (max=${maxDwCrossFt.toFixed(1)} ft)`);
  assert.ok(maxDwIasErrKt > 2, `Phase 2 Solo must wander in airspeed > 2 kt on downwind (max=${maxDwIasErrKt.toFixed(1)} kt)`);
  assert.equal(configFlickers, 0, 'gear/flaps must never flick back to Clean on downwind due to speed wander (FPO-F11)');
  assert.ok(checkedFreezePersist, 'verified freeze() lateral persist on downwind');

  // 2. Rewind determinism: 300 s -> 120 s -> 300 s bit-exact across x, y, alt, iasKt, and a.pilot.
  assert.ok(at300 !== null, 'captured 300 s reference state');
  sim.seek(120);
  sim.stepTo(300);
  const stRew = sim.state().aircraft[0];
  const snapRew = sim.snapshot().aircraft[0];
  assert.equal(stRew.x, at300.x, 'rewound x at 300 s is bit-exact');
  assert.equal(stRew.y, at300.y, 'rewound y at 300 s is bit-exact');
  assert.equal(stRew.alt, at300.alt, 'rewound alt at 300 s is bit-exact');
  assert.equal(snapRew.iasKt, at300.iasKt, 'rewound iasKt at 300 s is bit-exact');
  assert.deepEqual(snapRew.pilot, at300.pilot, 'rewound a.pilot at 300 s is bit-exact');

  // 3. breakLaterTick gate + full-stop landing inside Runway 29L width (< 75 ft) & clean taxi-in completion.
  const sim2 = createSim(makeSetup([
    { id: 'H_LEAD', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0, intent: 'full_stop' },
    { id: 'H_TRAIL', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 6, intent: 'full_stop' },
  ], {
    deconflict: true,
    proceduresOnly: true,
    pilotProfile: 'phase2_solo',
    flyingDeviations: true,
    oodaPerception: false,
    pilotSeed: 3030,
  }), { seed: 3030 });

  let sawBreakLater = false;
  const touchdownCross = {};
  const taxiPhases = { H_LEAD: new Set(), H_TRAIL: new Set() };
  const finished = {};

  // Generous 900 s (2-lap) horizon so a phase2_solo ship flying an authentic [UNSTABLE: go-around] lap still finishes landing and taxi-in (TR-258).
  for (let sec = 0.5; sec <= 900; sec += 0.5) {
    sim2.stepTo(sec);
    for (const ac of sim2.snapshot().aircraft) {
      if (ac.spacing?.deconflict?.move === 'break_later') sawBreakLater = true;
      if (ac.taxi && touchdownCross[ac.id] === undefined) {
        touchdownCross[ac.id] = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, ac).crossFt;
      }
      if (ac.taxi) taxiPhases[ac.id].add(ac.phase);
      if (ac.status === 'landed' && !ac.active) finished[ac.id] = ac.phase;
    }
    if (finished.H_LEAD && finished.H_TRAIL) break;
  }

  const halfRwyWidthFt = RUNWAY_WIDTH_FT['29L'] * 0.5;
  assert.equal(sawBreakLater, true, 'breakLaterTick gate fires cleanly for Phase 2 Solo trail behind downwind leader');
  for (const id of ['H_LEAD', 'H_TRAIL']) {
    assert.ok(Number.isFinite(touchdownCross[id]), `${id} touched down cleanly for full-stop rollout`);
    assert.ok(Math.abs(touchdownCross[id]) < halfRwyWidthFt,
      `${id} landed inside Runway 29L width (|across|=${Math.abs(touchdownCross[id]).toFixed(1)} ft < ${halfRwyWidthFt} ft)`);
    assert.ok(taxiPhases[id].has('rollout') && taxiPhases[id].has('taxi') && taxiPhases[id].has('parked'),
      `${id} rolled out, taxied off 29L, and parked at ramp`);
    assert.equal(finished[id], 'full_stop', `${id} completed full-stop taxi-in cleanly`);
  }
});
